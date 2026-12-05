"""MAVSDK (v4 native binding) telemetry source for PX4.

Read-only: it only subscribes to telemetry, requests reporting rates, and reads the SDK's
connection state. All MAVSDK plugin access goes through ``ReadOnlyAircraft``. Only when
``commands.execution_enabled`` is true does it also build the guarded two-action
capability (``build_flight_actions``: hold, return to launch) for the command executor.

Identity on the MAVLink network: the agent registers as a COMPANION_COMPUTER, which
MAVSDK sends as MAV_TYPE_ONBOARD_CONTROLLER (verified against PX4's ``telemetry_status``:
``heartbeat_type_onboard_controller`` true, ``heartbeat_type_gcs`` false). It must never
identify as a ground station: PX4 resets its GCS data-link-loss timer on any MAV_TYPE_GCS
heartbeat, so a GCS-typed agent would mask a genuine GCS link loss.

Reconnection: the SDK reports connection state from heartbeats. When the link comes back
the streams are re-subscribed and the requested rates re-applied, so state-type streams
(armed, flight mode, ...) deliver their current value again.
"""

from __future__ import annotations

import asyncio
from typing import Any, AsyncIterator

from app.aircraft.readonly_guard import FlightActions, ReadOnlyAircraft, build_flight_actions
from app.aircraft.source import (LinkReport, SourceEvent, SourceNotice, StatusTextReport,
                                 StreamSample)
from app.core.clock import Clock
from app.core.config import Px4Settings
from app.core.logging import get_logger
from app.domain.telemetry import STREAMS

log = get_logger("mavsdk_source")

_CLOSED = object()
_STREAMS = tuple(STREAMS) + ("status_text",)
_DROP_REPORT_INTERVAL_S = 5.0


class MavsdkSource:
    name = "mavsdk"

    def __init__(self, settings: Px4Settings, clock: Clock, *,
                 flight_actions_enabled: bool = False) -> None:
        self._settings = settings
        self._flight_actions_enabled = flight_actions_enabled
        self.flight_actions: FlightActions | None = None
        self._clock = clock
        self._queue: asyncio.Queue[Any] = asyncio.Queue(maxsize=settings.event_queue_size)
        self._runner: asyncio.Task[None] | None = None
        self._closing = False
        self._closed = False
        self._dropped = 0
        self._last_drop_report = 0.0
        self._mavsdk: Any = None

    # ---- public protocol -------------------------------------------------------------
    async def events(self) -> AsyncIterator[SourceEvent]:
        if self._runner is None:
            self._runner = asyncio.create_task(self._run(), name="mavsdk-source")
        while True:
            event = await self._queue.get()
            if event is _CLOSED:
                return
            yield event
            now = self._clock.monotonic()
            if self._dropped and now - self._last_drop_report >= _DROP_REPORT_INTERVAL_S:
                dropped, self._dropped = self._dropped, 0
                self._last_drop_report = now
                yield self._notice("warning", "source.queue_overflow",
                                   f"{dropped} telemetry messages dropped (consumer too slow)")

    async def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        self._closing = True
        if self._runner is not None:
            self._runner.cancel()
            await asyncio.gather(self._runner, return_exceptions=True)
        try:
            self._queue.put_nowait(_CLOSED)
        except asyncio.QueueFull:
            pass

    # ---- internals -------------------------------------------------------------------
    def _emit(self, event: SourceEvent) -> None:
        try:
            self._queue.put_nowait(event)
        except asyncio.QueueFull:
            self._dropped += 1

    def _notice(self, level: str, code: str, detail: str) -> SourceNotice:
        return SourceNotice(level, code, detail, self._clock.utc_now())

    async def _sleep(self, seconds: float) -> None:
        await asyncio.sleep(seconds)

    async def _run(self) -> None:
        from mavsdk import ComponentType
        from mavsdk.asyncio import Configuration, Mavsdk

        config = Configuration.create_with_component_type(ComponentType.COMPANION_COMPUTER)
        self._mavsdk = Mavsdk(config)
        connection = None
        try:
            while connection is None:
                try:
                    connection = await self._mavsdk.add_any_connection(
                        self._settings.connection_uri)
                    log.info("px4.connecting", uri=self._settings.connection_uri,
                             mavsdk_version=await self._mavsdk.version(),
                             system_id=config.system_id, component_id=config.component_id)
                except Exception as exc:  # noqa: BLE001
                    self._emit(self._notice("error", "px4.connection_failed",
                                            f"{type(exc).__name__}: {exc}"))
                    await self._sleep(self._settings.retry_backoff_s)

            system = None
            while system is None:
                system = await self._mavsdk.first_autopilot(
                    timeout_s=self._settings.connect_attempt_timeout_s)
            log.info("px4.autopilot_found", system_id=await system.get_system_id())
            await self._monitor(system)
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001
            log.error("source.crashed", error=f"{type(exc).__name__}: {exc}")
            self._emit(self._notice("error", "source.crashed", f"{type(exc).__name__}: {exc}"))
            raise
        finally:
            await self._cleanup()

    async def _monitor(self, system: Any) -> None:
        aircraft = ReadOnlyAircraft(system)
        tasks: list[asyncio.Task[None]] = []
        if self._flight_actions_enabled:
            self.flight_actions = build_flight_actions(system)
            log.warning("px4.flight_actions_enabled", allowed="hold,return_to_launch")

        async def start_streams() -> None:
            await self._apply_rates(aircraft)
            for stream in _STREAMS:
                tasks.append(asyncio.create_task(self._pump(aircraft, stream),
                                                 name=f"mavsdk-stream-{stream}"))

        async def stop_streams() -> None:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            tasks.clear()

        try:
            initially_connected = await aircraft.is_connected()
            self._emit(LinkReport(initially_connected, self._clock.monotonic(),
                                  self._clock.utc_now()))
            await start_streams()
            previous: bool | None = initially_connected
            async for connected in aircraft.is_connected_state():
                self._emit(LinkReport(connected, self._clock.monotonic(), self._clock.utc_now()))
                if connected and previous is False:
                    self._emit(self._notice("info", "source.resubscribe",
                                            "link restored: re-subscribing telemetry streams"))
                    await stop_streams()
                    await start_streams()
                previous = connected
        finally:
            await stop_streams()
            actions, self.flight_actions = self.flight_actions, None
            if actions is not None:
                actions.close()
            aircraft.close()

    async def _apply_rates(self, aircraft: ReadOnlyAircraft) -> None:
        for stream, hz in self._settings.stream_rates.items():
            try:
                await getattr(aircraft.telemetry, f"set_rate_{stream}")(hz)
            except Exception as exc:  # noqa: BLE001
                self._emit(self._notice("warning", "source.rate_failed",
                                        f"set_rate_{stream}({hz}): {type(exc).__name__}: {exc}"))

    async def _pump(self, aircraft: ReadOnlyAircraft, stream: str) -> None:
        backoff = 0.5
        while True:
            generator = getattr(aircraft.telemetry, f"subscribe_{stream}")()
            try:
                async for payload in generator:
                    mono, utc = self._clock.monotonic(), self._clock.utc_now()
                    if stream == "status_text":
                        severity = getattr(getattr(payload, "type", None), "name", "INFO")
                        self._emit(StatusTextReport(severity, str(getattr(payload, "text", "")),
                                                    mono, utc))
                    else:
                        self._emit(StreamSample(stream, payload, mono, utc))
                return  # generator ended normally
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001
                self._emit(self._notice("error", "source.stream_failed",
                                        f"{stream}: {type(exc).__name__}: {exc}"))
                await self._sleep(backoff)
                backoff = min(backoff * 2, 10.0)
            finally:
                try:
                    await generator.aclose()
                except Exception:  # noqa: BLE001
                    pass

    async def _cleanup(self) -> None:
        mavsdk, self._mavsdk = self._mavsdk, None
        if mavsdk is not None:
            try:
                await asyncio.to_thread(mavsdk.destroy)
            except Exception as exc:  # noqa: BLE001
                log.warning("source.destroy_failed", error=f"{type(exc).__name__}: {exc}")
