"""Command pipeline (Stage 6). Commands are never executed merely because they arrived
over the authenticated sync connection.

Per command, strictly in order (the first failure is final and acknowledged):

1. durable record (``received``). A command id seen before, in this run or any earlier
   one, is a duplicate or replay: it is never processed again.
2. signature by a trusted, unrevoked **command** key; strict signed document; this
   aircraft; id/mission/type bound to the signature; created not in the future; not
   older than ``max_age_s``; not expired -> ``validated`` (else ``rejected``/``expired``)
3. mission association: the command's mission must be a verified, held mission
4. allowlist (``allowed_types``)
5. execution enabled (default off -> rejected ``execution_disabled``)
6. local safety policy on fresh vehicle state (``policy.py``) -> ``accepted``
7. ``executing`` is written **before** PX4 is asked, so a restart can never re-execute
8. executor: success only after PX4 accepted and telemetry confirmed the mode
   -> ``succeeded`` (backend: acknowledged) or ``failed`` (backend: rejected + reason)

Each final state is written together with its acknowledgement row in the outbox (one
transaction) and delivered by ``AckPublisher`` until the backend answers. The backend's
contract has two outcomes only: ``acknowledgedCommandIds`` (succeeded) and
``rejectedCommands{commandId, reasonCode}`` (failed, rejected, expired).

Start-up recovery: ``executing`` records become ``failed`` (``outcome_unknown_after_restart``)
and earlier states become ``rejected`` (``interrupted_by_restart``); nothing is re-executed.

Never logged: signatures, signed documents, keys. Logged: command id, type, mission, state,
reason.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
from collections import OrderedDict
from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime, timezone
from uuid import UUID

from app.commands.executor import CommandExecutor, ExecutionResult
from app.commands.policy import VehicleState, evaluate
from app.core.config import CommandSettings
from app.core.logging import get_logger
from app.mission.keys import KeyStore
from app.mission.verifier import COMMAND_EXPIRED, VerifiedCommand, verify_command
from app.storage.commands import CommandStore
from app.storage.gateway import StorageError
from app.storage.outbox import PRIORITY, OutboxItem, now_ms

log = get_logger("commands")

_QUEUE_MAX = 500
_KNOWN_MAX = 10_000


@dataclass
class CommandStats:
    received: int = 0
    duplicates: int = 0
    succeeded: int = 0
    failed: int = 0
    rejected: int = 0
    expired: int = 0
    dropped_queue_full: int = 0


def ack_item(command_id: str, mission_id: str | None, outcome: str,
             reason: str | None = None) -> OutboxItem:
    payload = {"commandId": command_id, "outcome": outcome}
    if reason:
        payload["reasonCode"] = reason[:64]
    return OutboxItem("command_ack", command_id, now_ms(), payload, PRIORITY["command_ack"],
                      mission_id)


class CommandProcessor:
    def __init__(self, *, store: CommandStore, keys: KeyStore, settings: CommandSettings,
                 aircraft_id: str, executor: CommandExecutor,
                 state_provider: Callable[[], VehicleState | None],
                 now: Callable[[], datetime], held_missions: Callable[[], set[str]],
                 abort_mission: Callable[[str], object],
                 wake_acks: Callable[[], None] = lambda: None) -> None:
        self.store = store
        self.keys = keys
        self.settings = settings
        self.aircraft_id = aircraft_id
        self.executor = executor
        self._state = state_provider
        self._now = now
        self._held = held_missions
        self._abort = abort_mission
        self._wake_acks = wake_acks
        self.stats = CommandStats()
        self._queue: asyncio.Queue[dict] = asyncio.Queue(maxsize=_QUEUE_MAX)
        self._known: OrderedDict[str, None] = OrderedDict()

    # ---- intake (called synchronously by mission sync) --------------------------------
    def submit(self, command: object) -> None:
        cid = command.get("id") if isinstance(command, dict) else None
        if not isinstance(cid, str) or cid in self._known:
            return
        self._remember(cid)
        try:
            self._queue.put_nowait(command)
        except asyncio.QueueFull:
            self._known.pop(cid, None)  # it will be delivered again by the next sync
            self.stats.dropped_queue_full += 1
            log.warning("command.queue_full", command_id=cid)

    def _remember(self, cid: str) -> None:
        self._known[cid] = None
        while len(self._known) > _KNOWN_MAX:
            self._known.popitem(last=False)

    async def run(self) -> None:
        while True:
            command = await self._queue.get()
            try:
                await self.process(command)
            except StorageError as exc:
                # Not recorded: forget it so the next sync delivers it again.
                self._known.pop(str(command.get("id")), None)
                log.error("command.storage_failed", command_id=command.get("id"), error=exc.code)
            except Exception as exc:  # noqa: BLE001 - one bad command must not stop the loop
                log.error("command.processing_error", command_id=command.get("id"),
                          error=type(exc).__name__)

    # ---- pipeline --------------------------------------------------------------------
    async def process(self, command: dict) -> str:
        raw_id = command.get("id")
        try:
            cid = str(UUID(str(raw_id)))
        except ValueError:
            log.error("command.invalid_id", reason="id is not a UUID")
            return "ignored"
        self._remember(cid)
        ctype = command.get("type") if isinstance(command.get("type"), str) else None
        mission = command.get("missionId") if isinstance(command.get("missionId"), str) else None
        auth = command.get("authorization")
        auth_sha = hashlib.sha256(json.dumps(auth, sort_keys=True).encode()).hexdigest() \
            if auth is not None else None
        existing = await self.store.receive(cid, mission_id=mission, command_type=ctype,
                                            expires_at=str(command.get("expiresAt"))[:40],
                                            authorization_sha256=auth_sha)
        if existing is not None:
            self.stats.duplicates += 1
            log.info("command.duplicate", command_id=cid, state=existing)
            return "duplicate"
        self.stats.received += 1
        log.info("command.received", command_id=cid, type=ctype, mission_id=mission)

        s = self.settings
        checked = verify_command(command, self.keys, self._now(), aircraft_id=self.aircraft_id,
                                 future_tolerance_s=s.created_future_tolerance_s,
                                 max_age_s=s.max_age_s)
        if not isinstance(checked, VerifiedCommand):
            state = "expired" if checked.reason == COMMAND_EXPIRED else "rejected"
            return await self._finish(cid, mission, ctype, state, checked.reason, checked.detail)
        await self.store.transition(cid, "validated")

        if checked.mission_id not in self._held():
            return await self._finish(cid, mission, ctype, "rejected", "unknown_mission")
        if checked.command_type not in s.allowed_types:
            return await self._finish(cid, mission, ctype, "rejected", "type_not_allowed")
        if not s.execution_enabled:
            return await self._finish(cid, mission, ctype, "rejected", "execution_disabled")
        # Vehicle-state freshness is judged on the local clock (snapshots are stamped
        # locally); command expiry on the backend-corrected clock (``self._now``).
        decision = evaluate(checked.command_type, self._state(), datetime.now(timezone.utc),
                            max_state_age_s=s.max_state_age_s)
        if not decision.allowed:
            return await self._finish(cid, mission, ctype, "rejected", decision.reason)
        if self._now() >= checked.expires_at:
            return await self._finish(cid, mission, ctype, "rejected", COMMAND_EXPIRED)

        await self.store.transition(cid, "accepted", decision.reason)
        await self.store.transition(cid, "executing")
        log.warning("command.executing", command_id=cid, type=ctype, action=decision.action)
        if decision.action is None:
            result = ExecutionResult(True, decision.reason)
        else:
            try:
                result = await self.executor.execute(decision.action, decision.expect_mode)
            except Exception as exc:  # noqa: BLE001 - reported, never treated as success
                result = ExecutionResult(False, "executor_error", type(exc).__name__)
        if result.ok and checked.command_type == "abort":
            self._abort(checked.mission_id)
        if result.ok:
            return await self._finish(cid, mission, ctype, "succeeded", result.code, result.detail)
        return await self._finish(cid, mission, ctype, "failed",
                                  f"execution_failed:{result.code}", result.detail)

    async def _finish(self, cid: str, mission: str | None, ctype: str | None, state: str,
                      reason: str, detail: str = "") -> str:
        outcome = "acknowledged" if state == "succeeded" else "rejected"
        ack = ack_item(cid, mission, outcome, None if state == "succeeded" else reason)
        await self.store.transition(cid, state, reason, ack=ack)
        setattr(self.stats, state, getattr(self.stats, state) + 1)
        level = log.info if state == "succeeded" else log.warning
        level(f"command.{state}", command_id=cid, type=ctype, mission_id=mission, reason=reason,
              detail=detail[:200] or None)
        self._wake_acks()
        return state

    # ---- restart recovery ------------------------------------------------------------
    def recover_blocking(self) -> list[tuple[str, str]]:
        """Finish commands interrupted by a restart, without executing anything."""
        out = []
        for rec in self.store.unfinished_blocking():
            if rec.state == "executing":
                state, reason = "failed", "outcome_unknown_after_restart"
            else:
                state, reason = "rejected", "interrupted_by_restart"
            self.store.finish_blocking(rec.command_id, state, reason,
                                       ack_item(rec.command_id, rec.mission_id, "rejected", reason))
            self._remember(rec.command_id)
            log.warning("command.recovered", command_id=rec.command_id, previous=rec.state,
                        state=state, reason=reason)
            out.append((rec.command_id, state))
        return out
