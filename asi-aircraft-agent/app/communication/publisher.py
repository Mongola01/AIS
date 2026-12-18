"""Telemetry, event and status publishing (Stage 5: durable store-and-forward).

Telemetry and events share ``POST /api/v1/telemetry/ingest`` (TelemetryBatchRequest):
records go in ``telemetry``, operational events and state transitions in ``events``.
``rfDetections`` and ``cameraDetections`` are always empty (no RF/camera hardware yet).

Path of a record: observer -> ``OutboxWriter`` (bounded in-memory staging, flushed every
``enqueue_flush_interval_s`` in one transaction) -> SQLite outbox -> ``IngestPublisher``
(batches, retries) -> backend. A record leaves the outbox only when the backend answered
for it (``accepted``/``duplicate``: delivered; ``rejected``: kept as rejected and written
to the loss ledger) or by a ledgered capacity/retention rule.

Delivery rules:

* One batch carries one ``missionId`` (the outbox groups by mission); at most
  ``telemetry_batch_max`` telemetry records and 100 events.
* Records keep their original ``seq``, ``t`` and event ``id``; a retry resends the exact
  stored payload, so the backend de-duplicates. Telemetry first sent more than
  ``recovered_after_s`` after it was measured is labelled ``source: "recovered"`` (the
  operator UI draws it as recovered, not live); the measurement itself is unchanged.
* Transient failures (network, timeout, 5xx after the client's own retries): everything
  stays queued and the publisher waits an exponential backoff with jitter
  (``retry_initial_s`` .. ``retry_max_s``). ``429`` waits ``Retry-After``.
* Authentication failure: publishing pauses for ``auth_failure_pause_s``; nothing is lost.
* Whole-batch rejection (4xx other than 401/429): the batch is split (halving down to one
  record) to isolate the offending record, which alone is marked rejected and ledgered.
* A result missing for a record: the record stays pending and is retried.
"""

from __future__ import annotations

import asyncio
import random
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass, field

from app.communication.client import (AuthenticationError, BackendClient, BackendError,
                                      RateLimitedError, RejectedError)
from app.core.logging import get_logger
from app.storage.gateway import StorageError
from app.storage.outbox import LossAccumulator, Outbox, OutboxItem, now_ms

log = get_logger("publisher")

INGEST_PATH = "/api/v1/telemetry/ingest"
STATUS_PATH = "/api/v1/drone/status"
EVENTS_PER_BATCH_MAX = 100  # TelemetryBatchRequest.events @Size(max = 100)


@dataclass
class DeliveryStats:
    accepted: int = 0
    duplicate: int = 0
    rejected: int = 0
    batches_ok: int = 0
    batches_failed: int = 0
    reject_reasons: dict[str, int] = field(default_factory=dict)


@dataclass
class StagingStats:
    staged: int = 0
    persisted: int = 0
    duplicates: int = 0
    refused: int = 0
    evicted: int = 0
    dropped_staging_full: int = 0
    storage_errors: int = 0


class OutboxWriter:
    """Bounded staging between the (synchronous) observer and the outbox.

    ``add`` never blocks and never touches the database. ``flush`` writes staged records in
    one transaction. If storage fails (disk full, locked, I/O error) records stay staged; when
    staging is full the oldest staged *telemetry* record is dropped (events are kept unless
    only events remain, then the oldest event goes) and the drop is counted, then written to
    the loss ledger with the next successful flush (``storage_unavailable``)."""

    def __init__(self, outbox: Outbox, *, staging_max: int, flush_max: int = 1000) -> None:
        self.outbox = outbox
        self.staging_max = staging_max
        self.flush_max = flush_max
        self.stats = StagingStats()
        self._staged: deque[OutboxItem] = deque()
        self._losses = LossAccumulator()
        self._failing = False

    def __len__(self) -> int:
        return len(self._staged)

    def add(self, item: OutboxItem) -> None:
        self.stats.staged += 1
        self._staged.append(item)
        while len(self._staged) > self.staging_max:
            victim = next((x for x in self._staged if x.kind == "telemetry"), self._staged[0])
            self._staged.remove(victim)
            self.stats.dropped_staging_full += 1
            self._losses.add("storage_unavailable", victim.kind, victim.record_id,
                             victim.created_at_ms, "staging full while storage was failing")

    async def flush(self) -> bool:
        while self._staged or self._losses.losses():
            items = [self._staged.popleft() for _ in range(min(self.flush_max, len(self._staged)))]
            losses, self._losses = self._losses.losses(), LossAccumulator()
            seqs = [int(i.record_id) for i in items if i.kind == "telemetry"]
            try:
                result = await self.outbox.enqueue(
                    items, losses=losses,
                    max_state={"telemetry.last_seq": max(seqs)} if seqs else None)
            except StorageError as exc:
                self._staged.extendleft(reversed(items))
                for loss in losses:
                    self._losses.merge(loss)
                self.stats.storage_errors += 1
                if not self._failing:
                    log.error("outbox.write_failed", error=exc.code, reason=str(exc),
                              staged=len(self._staged))
                self._failing = True
                self.outbox.recheck_disk()
                return False
            if self._failing:
                log.info("outbox.write_recovered", staged=len(self._staged))
            self._failing = False
            self.stats.persisted += result.inserted
            self.stats.duplicates += result.duplicates
            self.stats.refused += result.refused
            self.stats.evicted += result.evicted
            if result.refused or result.evicted:
                log.warning("outbox.capacity", refused=result.refused, evicted=result.evicted)
        return True

    def pending_losses(self) -> int:
        return sum(loss.count for loss in self._losses.losses())

    async def run(self, interval_s: float) -> None:
        while True:
            await asyncio.sleep(interval_s)
            await self.flush()


class IngestPublisher:
    def __init__(self, client: BackendClient, outbox: Outbox, writer: OutboxWriter, *,
                 batch_max: int, auth_pause_s: float, retry_initial_s: float = 2.0,
                 retry_max_s: float = 60.0, recovered_after_s: float = 30.0,
                 clock_ms: Callable[[], int] = now_ms,
                 rng: Callable[[], float] = random.random) -> None:
        self.client = client
        self.outbox = outbox
        self.writer = writer
        self.batch_max = batch_max
        self.full_total = batch_max + EVENTS_PER_BATCH_MAX
        self.total = self.full_total          # shrinks to isolate a rejected record
        self.auth_pause_s = auth_pause_s
        self.retry_initial_s = retry_initial_s
        self.retry_max_s = retry_max_s
        self.recovered_after_ms = int(recovered_after_s * 1000)
        self._now = clock_ms
        self._rng = rng
        self.telemetry_stats = DeliveryStats()
        self.event_stats = DeliveryStats()
        self.failures_in_a_row = 0
        self.wait_s: float = 0.0             # requested wait before the next attempt
        self.last_batch_size = 0

    def _backoff(self) -> float:
        base = min(self.retry_max_s, self.retry_initial_s * 2 ** max(0, self.failures_in_a_row - 1))
        return base * (0.5 + self._rng() / 2)  # "equal jitter": 50-100 % of the step

    def _wire(self, row) -> dict:
        payload = row.payload
        if row.kind == "telemetry" and payload.get("source") == "live" \
                and self._now() - row.created_at_ms > self.recovered_after_ms:
            payload = dict(payload, source="recovered")
        return payload

    async def flush(self) -> bool | None:
        """Send one batch. True: answered; False: failed (see ``wait_s``); None: nothing due."""
        await self.writer.flush()
        try:
            rows = await self.outbox.due({"telemetry": self.batch_max,
                                          "event": EVENTS_PER_BATCH_MAX}, total=self.total)
        except StorageError as exc:
            log.error("publisher.outbox_read_failed", error=exc.code)
            self.wait_s = self.retry_initial_s
            return False
        self.last_batch_size = len(rows)
        if not rows:
            return None
        telemetry = [r for r in rows if r.kind == "telemetry"]
        events = [r for r in rows if r.kind == "event"]
        ids = [r.id for r in rows]
        body = {"missionId": rows[0].mission_id, "telemetry": [self._wire(r) for r in telemetry],
                "rfDetections": [], "cameraDetections": [], "events": [r.payload for r in events]}
        try:
            resp = await self.client.post_json(INGEST_PATH, body, op="telemetry_ingest")
        except AuthenticationError as exc:
            return await self._failed(ids, f"auth: {exc}", wait=self.auth_pause_s, count=False,
                                      event="publisher.auth_failed_pausing")
        except RateLimitedError as exc:
            wait = exc.retry_after_s if exc.retry_after_s is not None else None
            return await self._failed(ids, str(exc), wait=wait, count=False,
                                      event="publisher.rate_limited")
        except RejectedError as exc:
            self.telemetry_stats.batches_failed += 1
            if len(rows) > 1:
                self.total = max(1, len(rows) // 2)
                log.warning("publisher.batch_rejected_isolating", status=exc.status,
                            code=exc.code, size=len(rows), next_size=self.total)
                self.wait_s = 0.0
                return False
            reason = f"batch_rejected_http_{exc.status}:{exc.code}"
            await self._safe(self.outbox.mark_rejected([(rows[0].id, reason)]))
            self._count(rows[0].kind, "rejected", reason)
            log.error("publisher.record_rejected", kind=rows[0].kind, key=rows[0].record_id,
                      reason=reason)
            self.wait_s = 0.0
            return True
        except BackendError as exc:
            return await self._failed(ids, str(exc), wait=None, count=True,
                                      event="publisher.batch_deferred")

        self.failures_in_a_row = 0
        self.telemetry_stats.batches_ok += 1
        if self.total < self.full_total:
            self.total = min(self.full_total, self.total * 2)
        try:
            results = resp.json().get("records", [])
        except (ValueError, AttributeError):
            results = []
        groups = {"telemetry": telemetry, "event": events}
        done, rejected, answered = [], [], set()
        for result in results if isinstance(results, list) else []:
            if not isinstance(result, dict) or result.get("type") not in groups:
                continue
            items = groups[result["type"]]
            index = result.get("index")
            if not isinstance(index, int) or not 0 <= index < len(items) \
                    or items[index].id in answered:
                continue
            row, status = items[index], result.get("status")
            if status in ("accepted", "duplicate"):
                done.append(row.id)
                self._count(row.kind, status)
            elif status == "rejected":
                reason = str(result.get("reason", "unknown"))[:64]
                rejected.append((row.id, reason))
                self._count(row.kind, "rejected", reason)
                log.warning("publisher.record_rejected", kind=row.kind, key=row.record_id,
                            reason=reason)
            else:
                continue
            answered.add(row.id)
        missing = [i for i in ids if i not in answered]
        await self._safe(self.outbox.mark_done(done))
        await self._safe(self.outbox.mark_rejected(rejected))
        if missing:
            log.warning("publisher.results_missing", count=len(missing))
            await self._safe(self.outbox.defer(
                missing, error="no result in response",
                retry_at_ms=self._now() + int(self.retry_initial_s * 1000)))
        self.wait_s = 0.0
        return True

    def _count(self, kind: str, status: str, reason: str | None = None) -> None:
        stats = self.telemetry_stats if kind == "telemetry" else self.event_stats
        setattr(stats, status, getattr(stats, status) + 1)
        if reason is not None:
            stats.reject_reasons[reason] = stats.reject_reasons.get(reason, 0) + 1

    async def _failed(self, ids: list[int], error: str, *, wait: float | None, count: bool,
                      event: str) -> bool:
        self.telemetry_stats.batches_failed += 1
        self.failures_in_a_row += 1
        self.wait_s = wait if wait is not None else self._backoff()
        await self._safe(self.outbox.defer(ids, error=error, count_attempt=count))
        log.info(event, reason=error, retry_in_s=round(self.wait_s, 2), batch=len(ids),
                 failures_in_a_row=self.failures_in_a_row)
        return False

    @staticmethod
    async def _safe(awaitable) -> None:
        try:
            await awaitable
        except StorageError as exc:
            log.error("publisher.outbox_update_failed", error=exc.code, reason=str(exc))

    async def run(self, interval_s: float, backlog_interval_s: float = 0.6) -> None:
        """Flush every ``interval_s``; while a backlog remains, every ``backlog_interval_s``
        (100 batches/min, under the backend's 120/min); after a failure, wait ``wait_s``."""
        delay = interval_s
        while True:
            await asyncio.sleep(delay)
            answered = await self.flush()
            if answered is False:
                delay = max(self.wait_s, 0.2)
            elif answered and self.last_batch_size >= min(self.total, self.batch_max):
                delay = min(interval_s, backlog_interval_s)
            else:
                delay = interval_s


class StatusPublisher:
    """Coalescing: only the newest status is ever sent (a status supersedes the last)."""

    def __init__(self, client: BackendClient, *, interval_s: float,
                 min_spacing_s: float = 1.5) -> None:
        self.client = client
        self.interval_s = interval_s
        self.min_spacing_s = min_spacing_s
        self.latest: dict | None = None
        self.sent = 0
        self.failed = 0
        self._wake = asyncio.Event()

    def update(self, payload: dict) -> None:
        self.latest = payload

    def wake(self) -> None:
        """Send soon (after the minimum spacing) instead of waiting for the interval."""
        self._wake.set()

    async def send_latest(self) -> bool:
        payload = self.latest
        if payload is None:
            return True
        try:
            await self.client.post_json(STATUS_PATH, payload, op="aircraft_status")
        except BackendError as exc:
            self.failed += 1
            log.info("status.send_failed", error=type(exc).__name__, reason=str(exc))
            return False
        self.sent += 1
        return True

    async def run(self) -> None:
        while True:
            try:
                await asyncio.wait_for(self._wake.wait(), timeout=self.interval_s)
            except TimeoutError:
                pass
            self._wake.clear()
            await self.send_latest()
            await asyncio.sleep(self.min_spacing_s)
