"""Backend communication service: wires the client, the durable outbox, publishers and
mission sync into the Stage 3 agent through its observer hook. Created only when
``backend.enabled`` is true.

Start-up (blocking, before the event loop runs the agent): open the SQLite gateway
(integrity check, migrations), seed the telemetry sequence from the persisted maximum,
restore persisted keys and held missions. Shutdown: flush staging to disk, try one bounded
final delivery, then close the gateway. Undelivered records stay in the database and are
delivered after the next start.

The agent stays outbound-only: no listening socket is opened. The PX4 side is untouched
(the Stage 3 read-only guard still builds every MAVSDK plugin).
"""

from __future__ import annotations

import asyncio
import stat
from datetime import datetime, timezone
from typing import Any, Awaitable, Callable

import httpx

from app.communication.client import BackendClient
from app.communication.mapping import (TelemetryMapper, operational_event, status_payload,
                                       transition_event)
from app.communication.publisher import IngestPublisher, OutboxWriter, StatusPublisher
from app.communication.signing import DeviceSigner, decode_device_key
from app.core.config import ConfigError, Settings
from app.core.logging import get_logger, register_secret
from app.domain.status import OperationalEvent, StateTransition
from app.mission.keys import KeyStore
from app.commands.acks import AckPublisher
from app.commands.executor import Px4FlightExecutor
from app.commands.policy import VehicleState
from app.commands.processor import CommandProcessor
from app.domain.status import FlightPhase, LinkState
from app.mission.sync import MissionSync
from app.storage.commands import CommandStore
from app.storage.gateway import StorageError, StorageGateway
from app.storage.outbox import PRIORITY, Limits, Loss, Outbox, OutboxItem, now_ms

log = get_logger("backend.service")

_FINAL_FLUSH_TIMEOUT_S = 3.0
_SUMMARY_INTERVAL_S = 60.0


def load_device_key(settings: Settings) -> bytes:
    """Read and validate the device HMAC key. Raises ConfigError (never shows the key)."""
    try:
        return _load_device_key(settings)
    except OSError as exc:
        raise ConfigError(f"backend.device_key_file cannot be read: {exc.strerror}") from None
    except ValueError as exc:
        raise ConfigError(f"backend device key: {exc}") from None


def _load_device_key(settings: Settings) -> bytes:
    b = settings.backend
    if b.device_key_file is not None:
        path = b.device_key_file
        mode = path.stat().st_mode
        if mode & (stat.S_IRWXG | stat.S_IRWXO):
            log.warning("backend.key_file_permissions", path=str(path),
                        hint="restrict to the agent user (chmod 600)")
        text = path.read_text(encoding="utf-8").strip()
    else:
        assert b.device_key_base64 is not None
        text = b.device_key_base64.get_secret_value().strip()
    register_secret(text)
    key = decode_device_key(text)
    register_secret(key)
    return key


def vehicle_state(snap: Any, status: Any) -> VehicleState:
    """The facts the command safety policy relies on; unknown stays None."""
    def live(name: str):
        reading = snap.readings.get(name)
        return reading.value if reading is not None and reading.state.value == "value" else None

    armed = live("armed")
    mode = live("flight_mode")
    phase = status.flight_phase
    in_air = True if phase is FlightPhase.IN_AIR else (
        False if phase in (FlightPhase.ON_GROUND_ARMED, FlightPhase.ON_GROUND_DISARMED) else None)
    return VehicleState(at=snap.taken_at, link_connected=status.link is LinkState.CONNECTED,
                        armed=armed if isinstance(armed, bool) else None,
                        flight_mode=str(mode) if mode is not None else None, in_air=in_air,
                        failsafe_suspected=bool(status.failsafe_suspected))


def open_storage(settings: Settings) -> StorageGateway:
    st = settings.storage
    gateway = StorageGateway(st.path, synchronous=st.synchronous,
                             busy_timeout_ms=st.busy_timeout_ms, queue_max=st.queue_max,
                             integrity_check=st.integrity_check, on_corruption=st.on_corruption)
    report = gateway.start()
    log.info("storage.opened", path=report.path, created=report.created,
             schema_from=report.schema_from, schema_to=report.schema_to,
             integrity=report.integrity, quarantined_to=report.quarantined_to)
    return gateway


def storage_limits(settings: Settings) -> Limits:
    st = settings.storage
    return Limits(max_records=st.max_outbox_records, max_db_bytes=int(st.max_db_mb * 1024 * 1024),
                  min_free_disk_bytes=int(st.min_free_disk_mb * 1024 * 1024),
                  retention_ms=int(st.retention_s * 1000),
                  finished_retention_ms=int(st.finished_retention_s * 1000),
                  ledger_max_rows=st.ledger_max_rows, max_record_attempts=st.max_record_attempts)


class BackendService:
    def __init__(self, settings: Settings, *, transport: httpx.AsyncBaseTransport | None = None,
                 now: Callable[[], datetime] | None = None) -> None:
        self.settings = settings
        b, p, m, st = settings.backend, settings.publish, settings.mission, settings.storage
        device_id = b.device_id or settings.aircraft_id
        self.signer = DeviceSigner(device_id, load_device_key(settings))
        c = settings.commands
        try:
            keys = KeyStore(m.trusted_key_ids, m.pinned_public_keys,
                            revoked_key_ids=m.revoked_key_ids)
        except ValueError as exc:
            raise ConfigError(f"mission.pinned_public_keys: {exc}") from None
        try:
            command_keys = KeyStore(c.trusted_key_ids, c.pinned_public_keys, purpose="command",
                                    revoked_key_ids=c.revoked_key_ids)
        except ValueError as exc:
            raise ConfigError(f"commands.pinned_public_keys: {exc}") from None
        self.gateway = open_storage(settings)
        try:
            self.outbox = Outbox(self.gateway, device_id, storage_limits(settings))
            if self.gateway.report and self.gateway.report.quarantined_to:
                # The number of records in the corrupt file is unknown (count 0).
                self.outbox.record_losses_blocking([Loss(
                    "database_corrupt_quarantined", None, 0,
                    detail=f"moved to {self.gateway.report.quarantined_to}")])
            self.client = BackendClient(b, self.signer, transport=transport)
            self.mapper = TelemetryMapper(p.altitude_preference)
            last_seq = self.outbox.get_state_blocking("telemetry.last_seq")
            if last_seq is not None:
                self.mapper.seed(int(last_seq))
            self.writer = OutboxWriter(self.outbox, staging_max=st.staging_max)
            self.ingest = IngestPublisher(self.client, self.outbox, self.writer,
                                          batch_max=p.telemetry_batch_max,
                                          auth_pause_s=b.auth_failure_pause_s,
                                          retry_initial_s=st.retry_initial_s,
                                          retry_max_s=st.retry_max_s,
                                          recovered_after_s=st.recovered_after_s)
            self.status = StatusPublisher(self.client, interval_s=p.status_interval_s)
            self._now = now or (lambda: datetime.now(timezone.utc))
            self.keys = keys
            self.missions = MissionSync(self.client, m, self.keys, self._now, device_id,
                                        self.outbox)
            self.command_keys = command_keys
            self.missions.key_stores.append(command_keys)
            self.missions.restore_blocking()
            # ---- Stage 6: commands --------------------------------------------------
            self._source: Any = None
            self.vehicle_state: VehicleState | None = None
            self.acks = AckPublisher(self.client, self.outbox, interval_s=c.ack_interval_s,
                                     retry_initial_s=st.retry_initial_s,
                                     retry_max_s=st.retry_max_s)
            self.executor = Px4FlightExecutor(
                lambda: getattr(self._source, "flight_actions", None),
                lambda: self.vehicle_state, execution_timeout_s=c.execution_timeout_s,
                confirm_timeout_s=c.confirm_timeout_s, max_state_age_s=c.max_state_age_s)
            self.commands = CommandProcessor(
                store=CommandStore(self.gateway, device_id), keys=command_keys, settings=c,
                aircraft_id=device_id, executor=self.executor,
                state_provider=lambda: self.vehicle_state,
                now=lambda: datetime.fromtimestamp(self.client.server_now(), timezone.utc),
                held_missions=lambda: set(self.missions.held),
                abort_mission=self.missions.abort_mission, wake_acks=self.acks.wake)
            self.commands.recover_blocking()
            self.missions.command_handler = self.commands.submit
        except BaseException:
            self.gateway.close(timeout=st.shutdown_timeout_s)
            raise

    def attach_source(self, source: Any) -> None:
        """The PX4 source; its guarded ``flight_actions`` exist only with execution enabled."""
        self._source = source

    def set_executor(self, executor: Any) -> None:
        """Replace the PX4 executor (tests and simulation without PX4)."""
        self.executor = executor
        self.commands.executor = executor

    # ---- observer (called synchronously by the agent) --------------------------------
    def observe(self, kind: str, payload: Any) -> None:
        """Never raises: a publishing problem must not disturb the Stage 3 monitor."""
        try:
            self._observe(kind, payload)
        except Exception as exc:  # noqa: BLE001
            log.error("backend.observe_failed", kind=kind, error=type(exc).__name__)

    def _mission_tag(self) -> str | None:
        if not self.settings.publish.tag_active_mission or self.missions is None:
            return None
        return self.missions.active_mission_id

    def _event(self, event: dict) -> None:
        self.writer.add(OutboxItem(kind="event", record_id=event["id"], created_at_ms=event["t"],
                                   payload=event, priority=PRIORITY.get(event["level"], 40),
                                   mission_id=self._mission_tag()))

    def _observe(self, kind: str, payload: Any) -> None:
        p = self.settings.publish
        if kind == "snapshot":
            snap, status = payload
            self.vehicle_state = vehicle_state(snap, status)
            if p.telemetry:
                record = self.mapper.to_record(snap)
                if record is not None:
                    self.writer.add(OutboxItem(kind="telemetry", record_id=str(record["seq"]),
                                               created_at_ms=record["t"], payload=record,
                                               priority=PRIORITY["telemetry"],
                                               mission_id=self._mission_tag()))
            if p.status:
                self.status.update(status_payload(snap, status))
        elif kind == "transition" and p.events and isinstance(payload, StateTransition):
            self._event(transition_event(payload))
            if payload.subject == "link" and p.status:
                # The agent emits a fresh snapshot right after every link transition, so
                # waking the sender is enough: it will send that newer status.
                self.status.wake()
        elif kind == "event" and p.events and isinstance(payload, OperationalEvent):
            event = operational_event(payload, p.event_min_level)
            if event is not None:
                self._event(event)

    # ---- tasks -----------------------------------------------------------------------
    def task_factories(self) -> list[tuple[str, Callable[[], Awaitable[None]]]]:
        p, m, st = self.settings.publish, self.settings.mission, self.settings.storage
        tasks: list[tuple[str, Callable[[], Awaitable[None]]]] = [
            ("storage.writer", lambda: self.writer.run(st.enqueue_flush_interval_s)),
            ("storage.housekeeping", self._housekeeping_loop),
        ]
        if p.telemetry or p.events:
            tasks.append(("backend.ingest", lambda: self.ingest.run(p.telemetry_interval_s)))
        if p.status:
            tasks.append(("backend.status", self.status.run))
        if m.sync:
            tasks.append(("backend.missions", self.missions.run))
        tasks.append(("commands.processor", self.commands.run))
        tasks.append(("commands.acks", self.acks.run))
        tasks.append(("backend.summary", self._summary_loop))
        return tasks

    def describe(self) -> dict[str, Any]:
        return {"base_url": self.settings.backend.base_url, "device_id": self.signer.device_id,
                "telemetry": self.settings.publish.telemetry,
                "status": self.settings.publish.status,
                "events": self.settings.publish.events,
                "mission_sync": self.settings.mission.sync,
                "command_execution": self.settings.commands.execution_enabled,
                "command_key_ids": sorted(set(self.settings.commands.trusted_key_ids)
                                          | set(self.settings.commands.pinned_public_keys)),
                "storage": str(self.settings.storage.path),
                "trusted_key_ids": sorted(set(self.settings.mission.trusted_key_ids)
                                          | set(self.settings.mission.pinned_public_keys))}

    async def summary(self) -> dict[str, Any]:
        t, e, c, w = (self.ingest.telemetry_stats, self.ingest.event_stats, self.client.stats,
                      self.writer.stats)
        try:
            stored = await self.outbox.counts()
        except StorageError as exc:
            stored = {"error": exc.code}
        return {
            "telemetry": {"accepted": t.accepted, "duplicate": t.duplicate, "rejected": t.rejected,
                          "reject_reasons": dict(t.reject_reasons)},
            "events": {"accepted": e.accepted, "duplicate": e.duplicate, "rejected": e.rejected},
            "staging": {"staged": w.staged, "persisted": w.persisted, "duplicates": w.duplicates,
                        "refused": w.refused, "evicted": w.evicted,
                        "dropped_staging_full": w.dropped_staging_full,
                        "storage_errors": w.storage_errors, "in_memory": len(self.writer)},
            "storage": stored,
            "status": {"sent": self.status.sent, "failed": self.status.failed},
            "missions_held": sorted(self.missions.held),
            "commands": dict(vars(self.commands.stats), acks_sent=self.acks.sent,
                             execution_enabled=self.settings.commands.execution_enabled),
            "http": {"requests": c.requests, "ok": c.successes, "auth_failures": c.auth_failures,
                     "rate_limited": c.rate_limited, "transient": c.transient_failures,
                     "clock_corrections": c.clock_corrections},
            "mapping": {"records": self.mapper.stats.records,
                        "skipped_no_position": self.mapper.stats.skipped_no_position,
                        "skipped_no_altitude": self.mapper.stats.skipped_no_altitude,
                        "out_of_range_nulled": dict(self.mapper.stats.out_of_range_nulled)},
        }

    async def _summary_loop(self) -> None:
        while True:
            await asyncio.sleep(_SUMMARY_INTERVAL_S)
            log.info("backend.summary", **await self.summary())

    async def _housekeeping_loop(self) -> None:
        while True:
            try:
                result = await self.outbox.housekeeping()
                # Finished command records are kept finished_retention_s (30 days) for
                # replay protection: far longer than any command can stay valid (backend
                # TTL 30 s, local max age <= 600 s), so purging can never re-admit one.
                result["command_records_purged"] = await self.commands.store.purge_finished(
                    now_ms() - int(self.settings.storage.finished_retention_s * 1000))
                if any(result.values()):
                    log.warning("storage.housekeeping", **result)
            except StorageError as exc:
                log.error("storage.housekeeping_failed", error=exc.code, reason=str(exc))
            await asyncio.sleep(self.settings.storage.housekeeping_interval_s)

    async def close(self) -> None:
        """Persist staged records, try one bounded final delivery, close everything.
        Undelivered records remain in the database for the next start."""
        await self.writer.flush()
        try:
            await asyncio.wait_for(self._final_flush(), timeout=_FINAL_FLUSH_TIMEOUT_S)
        except (TimeoutError, Exception) as exc:  # noqa: BLE001 - shutdown must finish
            log.warning("backend.final_flush_incomplete", error=type(exc).__name__)
        await self.writer.flush()
        summary = await self.summary()
        retained = {k: v.get("pending", 0) for k, v in summary["storage"].get("outbox", {}).items()} \
            if isinstance(summary.get("storage"), dict) else {}
        if any(retained.values()) or len(self.writer):
            log.warning("backend.undelivered_retained", stored=retained,
                        not_persisted=len(self.writer),
                        note="stored records are delivered after the next start")
        log.info("backend.summary", **summary)
        await self.client.close()
        finished = await asyncio.to_thread(self.gateway.close,
                                           self.settings.storage.shutdown_timeout_s)
        if not finished:
            log.error("storage.close_incomplete")

    async def _final_flush(self) -> None:
        if self.settings.publish.status:
            await self.status.send_latest()
        await self.acks.flush()
        await self.ingest.flush()
