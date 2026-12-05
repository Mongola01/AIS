"""Agent lifecycle: wiring, supervised tasks, and clean shutdown.

Per aircraft event the flow is:

    source event -> normaliser -> snapshot store -> (sampler) snapshot + status
                 -> display / JSONL recorder / structured logs
                 -> (Stage 4, only if backend.enabled) backend service via observer

The PX4 side stays read-only. The backend service is outbound-only HTTP; there is no
database, no inbound server and no command path.
"""

from __future__ import annotations

import asyncio
import sys
from typing import Any, Callable, TextIO

from app.adapters.mavsdk_source import MavsdkSource
from app.aircraft.display import render_jsonl, render_table
from app.aircraft.link_monitor import LinkChange, LinkMonitor
from app.aircraft.normaliser import Normaliser
from app.aircraft.recorder import JsonlRecorder
from app.aircraft.snapshot import SnapshotStore
from app.aircraft.source import (AircraftTelemetrySource, LinkReport, SourceNotice,
                                 StatusTextReport, StreamSample)
from app.aircraft.status_classifier import StatusClassifier
from app.core.clock import Clock, SystemClock
from app.core.config import Settings
from app.core.logging import get_logger
from app.core.supervisor import supervise
from app.domain.status import OperationalEvent, StateTransition, StatusSnapshot
from app.domain.telemetry import TelemetrySnapshot

log = get_logger("agent")

Observer = Callable[[str, Any], None]
_SHUTDOWN_TIMEOUT_S = 5.0


class Agent:
    def __init__(self, settings: Settings, source: AircraftTelemetrySource | None = None,
                 clock: Clock | None = None, out: TextIO | None = None,
                 backend: Any = None) -> None:
        self.settings = settings
        self.clock = clock or SystemClock()
        self.source = source or MavsdkSource(
            settings.px4, self.clock,
            flight_actions_enabled=settings.backend.enabled and settings.commands.execution_enabled)
        self.normaliser = Normaliser()
        self.store = SnapshotStore(settings.aircraft_id, self.clock,
                                   settings.telemetry.expected_rate_hz,
                                   settings.telemetry.stale_factor)
        ls = settings.link
        self.link = LinkMonitor(ls.connect_confirm_s, ls.disconnect_confirm_s, ls.data_silence_s)
        self.classifier = StatusClassifier(self.clock, settings.status.battery_low_pct,
                                           settings.status.battery_critical_pct)
        self.recorder: JsonlRecorder | None = None
        if settings.recording.enabled and settings.recording.path is not None:
            self.recorder = JsonlRecorder(settings.recording.path,
                                          int(settings.recording.max_mb * 1024 * 1024))
        self._out = out if out is not None else sys.stdout
        self._stop = asyncio.Event()
        self.observers: list[Observer] = []
        self.latest_snapshot: TelemetrySnapshot | None = None
        self.latest_status: StatusSnapshot | None = None
        self.backend: Any = backend
        if self.backend is None and settings.backend.enabled:
            from app.communication.service import BackendService
            self.backend = BackendService(settings)
        if self.backend is not None:
            self.observers.append(self.backend.observe)
            attach = getattr(self.backend, "attach_source", None)
            if callable(attach):
                attach(self.source)

    # ---- control ---------------------------------------------------------------------
    def request_stop(self) -> None:
        self._stop.set()

    async def run(self, duration_s: float | None = None) -> int:
        log.info("agent.starting", environment=self.settings.environment,
                 source=self.source.name, uri=self.settings.px4.connection_uri,
                 mode="read-only")
        tasks = [
            asyncio.create_task(supervise("ingest", self._ingest, self._stop), name="ingest"),
            asyncio.create_task(supervise("link", self._link_ticker, self._stop), name="link"),
            asyncio.create_task(supervise("sampler", self._sampler, self._stop), name="sampler"),
        ]
        if self.backend is not None:
            log.info("backend.enabled", **self.backend.describe())
            for name, factory in self.backend.task_factories():
                tasks.append(asyncio.create_task(supervise(name, factory, self._stop), name=name))
        if duration_s is not None:
            tasks.append(asyncio.create_task(self._deadline(duration_s), name="deadline"))
        try:
            await self._stop.wait()
        finally:
            await self._shutdown(tasks)
        return 0

    async def _shutdown(self, tasks: list[asyncio.Task[Any]]) -> None:
        log.info("agent.stopping")
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        try:
            await asyncio.wait_for(self.source.close(), timeout=_SHUTDOWN_TIMEOUT_S)
        except Exception as exc:  # noqa: BLE001 - shutdown must finish
            log.warning("agent.source_close_failed", error=f"{type(exc).__name__}: {exc}")
        if self.backend is not None:
            try:
                await self.backend.close()
            except Exception as exc:  # noqa: BLE001 - shutdown must finish
                log.warning("agent.backend_close_failed", error=f"{type(exc).__name__}: {exc}")
        if self.recorder is not None:
            self.recorder.close()
        log.info("agent.stopped")

    async def _deadline(self, seconds: float) -> None:
        await asyncio.sleep(seconds)
        self.request_stop()

    # ---- tasks -----------------------------------------------------------------------
    async def _ingest(self) -> None:
        async for event in self.source.events():
            if isinstance(event, LinkReport):
                self._on_link_changes(
                    self.link.report_sdk_connection(event.connected, event.at_mono))
            elif isinstance(event, StreamSample):
                self._on_sample(event)
            elif isinstance(event, StatusTextReport):
                self.classifier.note_status_text(event.severity, event.text)
                self._on_event(OperationalEvent(
                    t=event.at_utc, level=event.severity.lower(), code="px4.status_text",
                    detail=event.text))
            elif isinstance(event, SourceNotice):
                self._on_event(OperationalEvent(t=event.at_utc, level=event.level,
                                                code=event.code, detail=event.detail))

    def _on_sample(self, event: StreamSample) -> None:
        try:
            fields = self.normaliser.normalise(event.stream, event.payload)
        except Exception as exc:  # noqa: BLE001 - a bad payload must not stop ingest
            log.error("normalise.failed", stream=event.stream,
                      error=f"{type(exc).__name__}: {exc}")
            return
        self.store.note_stream(event.stream, event.at_mono)
        for nf in fields:
            self.store.update(nf, event.at_mono, event.at_utc)
        self._on_link_changes(self.link.note_data(event.at_mono))

    async def _link_ticker(self) -> None:
        while True:
            await asyncio.sleep(self.settings.link.tick_s)
            self._on_link_changes(self.link.tick(self.clock.monotonic()))

    async def _sampler(self) -> None:
        while True:
            await asyncio.sleep(self.settings.telemetry.sampler_interval_s)
            self._emit_snapshot()

    # ---- outputs ---------------------------------------------------------------------
    def _on_link_changes(self, changes: list[LinkChange]) -> None:
        for change in changes:
            transition = StateTransition(
                t=self.clock.utc_now(), subject="link", from_state=change.from_state.value,
                to_state=change.to_state.value, reason=change.reason)
            self._log_transition(transition)
            self._emit_snapshot()  # make the link change visible immediately

    def _emit_snapshot(self) -> None:
        snap = self.store.build(self.link.state)
        status, transitions = self.classifier.classify(snap, self.link.reason)
        for transition in transitions:
            self._log_transition(transition)
        self.latest_snapshot, self.latest_status = snap, status
        self._notify("snapshot", (snap, status))
        self._render(snap, status)
        if self.recorder is not None:
            self.recorder.write("telemetry", snap)
            self.recorder.write("status", status)

    def _render(self, snap: TelemetrySnapshot, status: StatusSnapshot) -> None:
        mode = self.settings.display.mode
        if mode == "off":
            return
        if mode == "jsonl":
            self._out.write(render_jsonl(snap, status) + "\n")
        else:
            prefix = "\x1b[H\x1b[J" if getattr(self._out, "isatty", lambda: False)() else "\n"
            self._out.write(prefix + render_table(snap, status) + "\n")
        self._out.flush()

    def _log_transition(self, t: StateTransition) -> None:
        log.info("state.transition", transition_id=t.transition_id, subject=t.subject,
                 from_state=t.from_state, to_state=t.to_state, reason=t.reason,
                 at=t.t.isoformat())
        if self.recorder is not None:
            self.recorder.write("transition", t)
        self._notify("transition", t)

    def _on_event(self, event: OperationalEvent) -> None:
        level = event.level if event.level in ("debug", "info", "warning", "error") else "info"
        getattr(log, level)("event", event_id=event.event_id, code=event.code,
                            detail=event.detail)
        if self.recorder is not None:
            self.recorder.write("event", event)
        self._notify("event", event)

    def _notify(self, kind: str, payload: Any) -> None:
        for observer in self.observers:
            observer(kind, payload)
