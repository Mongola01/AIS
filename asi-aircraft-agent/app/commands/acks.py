"""Delivers command outcomes from the outbox (kind ``command_ack``) to
``POST /api/v1/drone/ack``: ``acknowledgedCommandIds`` for succeeded commands and
``rejectedCommands{commandId, reasonCode}`` for everything else. The backend applies them
only to this aircraft's ``delivered`` commands, so a repeat is harmless: acknowledgements
are retried with backoff until the backend answers, and a delivered acknowledgement is
remembered (kept as ``delivered``) so it is not sent again."""

from __future__ import annotations

import asyncio
import random

from app.communication.client import BackendClient, BackendError, RejectedError
from app.core.logging import get_logger
from app.storage.gateway import StorageError
from app.storage.outbox import Outbox, now_ms

log = get_logger("commands.acks")

ACK_PATH = "/api/v1/drone/ack"
ACKS_PER_REQUEST = 250  # AircraftAckRequest: at most 500 ids per list


class AckPublisher:
    def __init__(self, client: BackendClient, outbox: Outbox, *, interval_s: float,
                 retry_initial_s: float = 2.0, retry_max_s: float = 60.0) -> None:
        self.client = client
        self.outbox = outbox
        self.interval_s = interval_s
        self.retry_initial_s = retry_initial_s
        self.retry_max_s = retry_max_s
        self.failures_in_a_row = 0
        self.sent = 0
        self._wake = asyncio.Event()

    def wake(self) -> None:
        self._wake.set()

    async def flush(self) -> bool | None:
        try:
            rows = await self.outbox.due({"command_ack": ACKS_PER_REQUEST}, group_by_mission=False)
        except StorageError as exc:
            log.error("command.ack_read_failed", error=exc.code)
            return False
        if not rows:
            return None
        acked = [r.payload["commandId"] for r in rows if r.payload.get("outcome") == "acknowledged"]
        rejected = [{"commandId": r.payload["commandId"],
                     "reasonCode": str(r.payload.get("reasonCode") or "rejected")[:64]}
                    for r in rows if r.payload.get("outcome") != "acknowledged"]
        body = {"acknowledgedCommandIds": acked, "rejectedCommands": rejected}
        ids = [r.id for r in rows]
        try:
            await self.client.post_json(ACK_PATH, body, op="command_ack", idempotent=True)
        except RejectedError as exc:
            log.error("command.ack_rejected", count=len(ids), status=exc.status, code=exc.code)
            await self._safe(self.outbox.mark_rejected([(i, f"http_{exc.status}:{exc.code}")
                                                        for i in ids]))
            return True
        except BackendError as exc:
            self.failures_in_a_row += 1
            delay = min(self.retry_max_s, self.retry_initial_s * 2 ** (self.failures_in_a_row - 1))
            delay *= 0.5 + random.random() / 2
            log.info("command.ack_deferred", count=len(ids), reason=str(exc),
                     retry_in_s=round(delay, 1))
            await self._safe(self.outbox.defer(ids, error=str(exc),
                                               retry_at_ms=now_ms() + int(delay * 1000)))
            return False
        self.failures_in_a_row = 0
        self.sent += len(ids)
        log.info("command.acks_sent", acknowledged=len(acked), rejected=len(rejected))
        await self._safe(self.outbox.mark_done(ids))
        return True

    @staticmethod
    async def _safe(awaitable) -> None:
        try:
            await awaitable
        except StorageError as exc:
            log.error("command.ack_storage_failed", error=exc.code)

    async def run(self) -> None:
        while True:
            try:
                await asyncio.wait_for(self._wake.wait(), timeout=self.interval_s)
            except TimeoutError:
                pass
            self._wake.clear()
            while await self.flush():
                pass
