"""Mission synchronisation against ``GET /api/v1/missions/sync`` (device-authenticated).

Verified contract (MissionController.sync, DEVICE_API.md):

* Response ``{missions, missionUpdates, commands}`` with a strong ``ETag``; sending it as
  ``If-None-Match`` returns ``304`` when nothing changed.
* ``missions``: at most 10 *submitted* missions assigned to this aircraft, each a signed
  envelope with a signed ``assignment`` binding it to this aircraft, its version and an
  expiry (see ``verifier.py``). Submitted content is immutable; a route change is a new
  mission. ``version`` increases on every mission status change.
* ``missionUpdates``: assigned missions that are no longer submitted, with their
  terminal ``status`` (``cancelled``, ``completed``, ``aborted``) and ``version``.
* ``commands``: queued/delivered commands, each with a signed ``authorization`` (command
  key). They are handed to the Stage 6 command processor (``app/commands``), which
  verifies, applies the local safety policy, executes only when enabled, and acknowledges
  every command durably. The backend marks queued commands ``delivered`` on any sync and
  keeps returning them until they are acknowledged or rejected.

Agent behaviour:

* A mission is *held* only after it passes every verification check.
* A held mission is dropped when: its update says it ended (cancelled/completed/aborted);
  it disappears from ``missions`` while the list is below the backend page limit
  (reassigned to another aircraft, or unassigned); a newer version fails verification;
  or it reaches the earlier of its signed assignment expiry and the local age limit.
* Verification failures are reported per (mission, version, reason) through
  ``POST /drone/ack`` ``failedMissions``. Reports go through the durable outbox
  (kind ``mission_report``, key ``mission:version:reason``): they survive restarts, are
  retried with backoff until the backend answers (it de-duplicates repeats), and a
  delivered report is remembered so it is not sent again. ``key_unavailable`` is a local
  condition and is not reported; it also clears the ETag so the next sync re-delivers it.
* Nothing is acknowledged as *loaded*: Stage 4 does not upload missions to the flight
  controller, so a "loaded" acknowledgement would be false (and would block reassignment).

Held missions are persisted (``held_missions``) with their envelopes and re-verified on
start-up, so a verified mission survives a restart while the backend is unreachable; one
that no longer verifies (for example, expired) is dropped. Fetched public keys are kept in
``agent_state`` so that re-verification works offline; trust is still decided by the
pinned ``trusted_key_ids``. After a restart the first sync (no ETag) re-delivers
everything.
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
from datetime import datetime
from typing import Callable

import json
import random

from app.communication.client import BackendClient, BackendError, RejectedError
from app.core.config import MissionSettings
from app.core.logging import get_logger
from app.mission.keys import KeyError_, KeyStore
from app.storage.gateway import StorageError
from app.storage.outbox import PRIORITY, Outbox, OutboxItem, now_ms
from app.mission.verifier import (ASSIGNMENT_EXPIRED, KEY_UNAVAILABLE, MANIFEST_EXPIRED,
                                  Rejection, VerifiedMission, envelope_identity,
                                  verify_envelope)

log = get_logger("mission.sync")

SYNC_PATH = "/api/v1/missions/sync"
ACK_PATH = "/api/v1/drone/ack"
KEYS_PATH = "/api/v1/signing/keys"
SYNC_PAGE_LIMIT = 10  # MissionController.sync: "... ORDER BY a.assigned_at LIMIT 10"
TERMINAL_STATUSES = {"cancelled", "completed", "aborted"}
ACK_FAILED_MAX = 100  # AircraftAckRequest.failedMissions @Size(max = 100)
_NOT_REPORTED = {KEY_UNAVAILABLE}
_KEY_STATE_PREFIX = "mission.key."
REPORT_RETRY_INITIAL_S = 5.0
REPORT_RETRY_MAX_S = 300.0


@dataclass
class SyncResult:
    not_modified: bool = False
    accepted: list[str] = field(default_factory=list)
    rejected: list[Rejection] = field(default_factory=list)
    ended: list[tuple[str, str]] = field(default_factory=list)  # (id, status)
    unassigned: list[str] = field(default_factory=list)
    expired: list[str] = field(default_factory=list)
    commands_seen: int = 0


class MissionSync:
    def __init__(self, client: BackendClient, settings: MissionSettings, keys: KeyStore,
                 now: Callable[[], datetime], aircraft_id: str, outbox: Outbox) -> None:
        self.client = client
        self.outbox = outbox
        self.aircraft_id = aircraft_id
        self.settings = settings
        self.keys = keys
        self._now = now
        self.held: dict[str, VerifiedMission] = {}
        self.etag: str | None = None
        self._reported: set[str] = set()       # report keys already handed to the outbox
        self._new_reports: dict[str, OutboxItem] = {}
        self._envelopes: dict[str, dict] = {}   # raw envelopes of held missions
        self._held_dirty: dict[str, int | None] = {}  # mission -> version to save / None to delete
        self._seen_commands: set[str] = set()
        self.report_failures_in_a_row = 0
        self.key_stores: list[KeyStore] = [keys]
        self.command_handler: Callable[[dict], None] | None = None
        self._aborted: set[str] = set()

    # ---- restart recovery ------------------------------------------------------------
    def restore_blocking(self) -> list[str]:
        """Load persisted keys and held missions; re-verify each mission (call before the
        event loop uses the storage gateway concurrently)."""
        for key, text in self.outbox.states_with_prefix_blocking(_KEY_STATE_PREFIX).items():
            for store in self.key_stores:
                try:
                    store.offer_response(json.loads(text))
                except (KeyError_, ValueError) as exc:
                    log.warning("mission.persisted_key_refused", key=key, purpose=store.purpose,
                                reason=str(exc))
        restored, now = [], self._now()
        for envelope in self.outbox.load_held_blocking():
            mid, _ = envelope_identity(envelope)
            if mid in self._aborted:
                continue  # aborted by an executed command; never held again
            outcome = self._verify(envelope, now)
            if isinstance(outcome, VerifiedMission):
                self.held[outcome.mission_id] = outcome
                self._envelopes[outcome.mission_id] = envelope
                restored.append(outcome.mission_id)
            elif mid is not None:
                self._held_dirty[mid] = None
                log.warning("mission.restore_rejected", mission_id=mid, reason=outcome.reason)
                if outcome.reason in (MANIFEST_EXPIRED, ASSIGNMENT_EXPIRED):
                    self._queue_report(outcome)
        if restored:
            log.info("mission.restored", missions=restored)
        return restored

    def _verify(self, envelope: object, now: datetime) -> VerifiedMission | Rejection:
        return verify_envelope(envelope, self.keys, now, aircraft_id=self.aircraft_id,
                               max_age_s=self.settings.max_manifest_age_s,
                               future_tolerance_s=self.settings.issued_at_future_tolerance_s,
                               require_assignment=self.settings.require_signed_assignment)

    @property
    def active_mission_id(self) -> str | None:
        """The held mission whose signed assignment is most recent (None if none is held).
        Telemetry measured while it is active is attributed to it."""
        if not self.held:
            return None

        def assigned(m: VerifiedMission):
            return m.assignment.assignedAt if m.assignment is not None else m.manifest.issuedAt

        return max(self.held.values(), key=assigned).mission_id

    def abort_mission(self, mission_id: str) -> bool:
        """Drop a held mission after an executed abort command; it is not held again."""
        self._aborted.add(mission_id)
        dropped = self._drop(mission_id) is not None
        log.warning("mission.aborted_by_command", mission_id=mission_id, was_held=dropped)
        return dropped

    def _hold(self, mission: VerifiedMission, envelope: dict) -> None:
        self.held[mission.mission_id] = mission
        self._envelopes[mission.mission_id] = envelope
        self._held_dirty[mission.mission_id] = mission.version

    def _drop(self, mission_id: str) -> VerifiedMission | None:
        held = self.held.pop(mission_id, None)
        self._envelopes.pop(mission_id, None)
        if held is not None:
            self._held_dirty[mission_id] = None
        return held

    async def _persist(self) -> None:
        """Write held-mission changes and new failure reports (kept in memory on error)."""
        try:
            if self._held_dirty:
                dirty, self._held_dirty = self._held_dirty, {}
                try:
                    removed = [m for m, v in dirty.items() if v is None]
                    await self.outbox.delete_held(removed)
                    for mid, version in dirty.items():
                        if version is not None and mid in self._envelopes:
                            await self.outbox.save_held(mid, version, self._envelopes[mid])
                except StorageError:
                    for mid, version in dirty.items():
                        self._held_dirty.setdefault(mid, version)
                    raise
            if self._new_reports:
                items = list(self._new_reports.values())
                await self.outbox.enqueue(items)
                for item in items:
                    self._new_reports.pop(item.record_id, None)
        except StorageError as exc:
            log.error("mission.persist_failed", error=exc.code, reason=str(exc))

    # ---- key provisioning ------------------------------------------------------------
    async def ensure_keys(self) -> None:
        if not self.settings.fetch_public_key:
            return
        try:
            resp = await self.client.get_json(KEYS_PATH, signed=False, op="signing_keys")
            body = resp.json()
            for store in self.key_stores:
                try:
                    store.offer_response(body)
                except KeyError_ as exc:
                    log.error("mission.key_refused", purpose=store.purpose, reason=str(exc))
            if isinstance(body, dict) and isinstance(body.get("keyId"), str):
                try:
                    await self.outbox.set_state(_KEY_STATE_PREFIX + body["keyId"][:64],
                                                json.dumps(body))
                except StorageError as exc:
                    log.warning("mission.key_persist_failed", error=exc.code)
        except KeyError_ as exc:
            log.error("mission.key_refused", reason=str(exc))
        except (BackendError, ValueError) as exc:
            log.warning("mission.key_fetch_failed", error=type(exc).__name__, reason=str(exc))

    # ---- one cycle -------------------------------------------------------------------
    async def sync_once(self) -> SyncResult:
        if self.settings.fetch_public_key and any(
                store.get(k) is None for store in self.key_stores for k in store.trusted_ids):
            await self.ensure_keys()
        headers = {"If-None-Match": self.etag} if self.etag else None
        resp = await self.client.get_json(SYNC_PATH, signed=True, op="mission_sync",
                                          headers=headers)
        if resp.not_modified:
            result = SyncResult(not_modified=True)
        else:
            try:
                body = resp.json()
            except ValueError:
                body = None
            result = self.apply(body)
            if result is not None and not any(r.reason in _NOT_REPORTED for r in result.rejected):
                self.etag = resp.headers.get("etag")
            else:
                self.etag = None
            result = result or SyncResult()
        result.expired += self._expire_held()
        await self._persist()
        await self._send_reports()
        return result

    def apply(self, body: object) -> SyncResult | None:
        """Apply one full sync body. Returns None (and changes nothing) if malformed."""
        if not (isinstance(body, dict) and isinstance(body.get("missions"), list)
                and isinstance(body.get("missionUpdates"), list)
                and isinstance(body.get("commands"), list)):
            log.error("mission.sync_malformed")
            return None
        result = SyncResult()
        now = self._now()

        for update in body["missionUpdates"]:
            mid, version = envelope_identity(update)
            status = update.get("status") if isinstance(update, dict) else None
            if mid is None or status not in TERMINAL_STATUSES:
                continue
            if self._drop(mid) is not None:
                result.ended.append((mid, status))
                log.warning("mission.ended", mission_id=mid, status=status, version=version)

        listed: set[str] = set()
        for envelope in body["missions"]:
            mid, version = envelope_identity(envelope)
            if mid is not None:
                listed.add(mid)
            held = self.held.get(mid) if mid else None
            if held is not None and version is not None and version < held.version:
                log.warning("mission.stale_version_ignored", mission_id=mid, version=version,
                            held_version=held.version)
                continue
            if mid in self._aborted:
                continue  # aborted by an executed command; never held again
            outcome = self._verify(envelope, now)
            if isinstance(outcome, VerifiedMission):
                if held is not None and held.version == outcome.version \
                        and held.manifest_sha256 == outcome.manifest_sha256:
                    continue
                self._hold(outcome, envelope)
                result.accepted.append(outcome.mission_id)
                log.info("mission.verified", mission_id=outcome.mission_id,
                         version=outcome.version, key_id=outcome.key_id,
                         replaced_version=held.version if held else None,
                         waypoints=len(outcome.manifest.payload.waypoints),
                         assignment_expires_at=outcome.assignment.expiresAt.isoformat()
                         if outcome.assignment else None)
            else:
                result.rejected.append(outcome)
                if mid is not None and self._drop(mid) is not None:
                    log.warning("mission.superseded_by_invalid", mission_id=mid)
                log.warning("mission.rejected", mission_id=outcome.mission_id,
                            version=outcome.version, reason=outcome.reason, detail=outcome.detail)
                self._queue_report(outcome)

        if len(body["missions"]) < SYNC_PAGE_LIMIT:
            for mid in [m for m in self.held if m not in listed]:
                self._drop(mid)
                result.unassigned.append(mid)
                log.warning("mission.unassigned", mission_id=mid)

        for command in body["commands"]:
            result.commands_seen += 1
            if self.command_handler is not None:
                self.command_handler(command)
                continue
            cid = command.get("id") if isinstance(command, dict) else None
            if isinstance(cid, str) and cid not in self._seen_commands:
                self._seen_commands.add(cid)
                log.warning("command.ignored", command_id=cid, type=command.get("type"),
                            reason="no_command_processor")
        return result

    def _expire_held(self) -> list[str]:
        now = self._now()
        max_age = self.settings.max_manifest_age_s
        expired = [m for m, v in self.held.items() if now >= v.expires_at(max_age)]
        for mid in expired:
            held = self._drop(mid)
            assert held is not None
            by_assignment = (held.assignment is not None
                             and held.assignment.expiresAt <= held.expires_at(max_age))
            reason = ASSIGNMENT_EXPIRED if by_assignment else MANIFEST_EXPIRED
            log.warning("mission.expired", mission_id=mid, version=held.version, reason=reason)
            self._queue_report(Rejection(mid, held.version, reason))
        return expired

    # ---- failure reporting -----------------------------------------------------------
    def _queue_report(self, rejection: Rejection) -> None:
        if not self.settings.report_failures or rejection.reason in _NOT_REPORTED:
            return
        if rejection.mission_id is None or rejection.version is None:
            return
        key = f"{rejection.mission_id}:{rejection.version}:{rejection.reason}"
        if key in self._reported:
            return
        self._reported.add(key)
        self._new_reports[key] = OutboxItem(
            kind="mission_report", record_id=key, created_at_ms=now_ms(),
            payload={"missionId": rejection.mission_id, "reasonCode": rejection.reason[:120]},
            priority=PRIORITY["mission_report"], mission_id=rejection.mission_id)

    async def _send_reports(self) -> None:
        try:
            rows = await self.outbox.due({"mission_report": ACK_FAILED_MAX},
                                         group_by_mission=False)
        except StorageError as exc:
            log.error("mission.report_read_failed", error=exc.code)
            return
        if not rows:
            return
        ids = [r.id for r in rows]
        payload = {"failedMissions": [r.payload for r in rows]}
        try:
            # Safe to retry: the backend records one event per (mission, reason).
            await self.client.post_json(ACK_PATH, payload, op="mission_ack", idempotent=True)
        except RejectedError as exc:
            log.error("mission.report_rejected", count=len(ids), status=exc.status,
                      reason=str(exc))
            await self._storage(self.outbox.mark_rejected(
                [(i, f"http_{exc.status}:{exc.code}") for i in ids]))
            return
        except BackendError as exc:
            self.report_failures_in_a_row += 1
            delay = min(REPORT_RETRY_MAX_S,
                        REPORT_RETRY_INITIAL_S * 2 ** (self.report_failures_in_a_row - 1))
            delay *= 0.5 + random.random() / 2
            log.info("mission.report_deferred", count=len(ids), reason=str(exc),
                     retry_in_s=round(delay, 1))
            await self._storage(self.outbox.defer(ids, error=str(exc),
                                                  retry_at_ms=now_ms() + int(delay * 1000)))
            return
        self.report_failures_in_a_row = 0
        log.info("mission.failures_reported", count=len(ids))
        await self._storage(self.outbox.mark_done(ids))

    @staticmethod
    async def _storage(awaitable) -> None:
        try:
            await awaitable
        except StorageError as exc:
            log.error("mission.storage_failed", error=exc.code, reason=str(exc))

    # ---- loop ------------------------------------------------------------------------
    async def run(self) -> None:
        while True:
            try:
                await self.sync_once()
            except BackendError:
                pass  # already logged by the client; try again next cycle
            await asyncio.sleep(self.settings.sync_interval_s)
