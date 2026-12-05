"""Durable outbox and loss ledger (all SQL of the agent lives in ``app.storage``).

Outbox rows are backend-bound records: telemetry, operational events, mission failure
reports and (Stage 6) command acknowledgements. A row holds the record identity
(``record_id``: telemetry ``seq``, event UUID, report/ack key), aircraft, kind, original
creation time, the JSON payload exactly as it will be sent, its SHA-256, delivery state and
retry metadata. Credentials and request signatures are never stored: the HTTP client signs
each request when it is sent.

States: ``pending`` -> ``delivered`` (kept only for kinds whose delivery must be remembered;
telemetry and events are deleted on delivery) | ``rejected`` (permanently refused by the
backend) | ``dead`` (malformed, or retry limit reached). Rejected and dead rows are kept
for ``finished_retention`` for investigation and are always written to the loss ledger.

Capacity policy (deterministic, applied per inserted record inside the insert transaction):

* The outbox is *full* when it holds ``max_records`` rows, when the database uses
  ``max_db_bytes``, or when free disk space is below ``min_free_disk_bytes``.
* To admit a record into a full outbox, rows are evicted in this order: finished rows
  (delivered/rejected/dead, oldest first), then pending rows of **lower or equal priority**,
  lowest priority first, oldest first. Evicted pending rows are written to the loss ledger
  (``capacity_evicted``) with their identity and time range.
* If nothing may be evicted, the new record is refused and ledgered
  (``capacity_refused``). Priorities: telemetry 10 < info/ok events 40 < warn 50 <
  crit 60 < mission reports 80 < command acknowledgements 90.
* Records whose payload fails its checksum or does not parse are marked ``dead`` and
  ledgered (``malformed``); they never block the queue.
"""

from __future__ import annotations

import hashlib
import json
import shutil
import sqlite3
import time
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from app.storage.gateway import StorageGateway

KEEP_DELIVERED = frozenset({"mission_report", "command_ack"})
PRIORITY = {"telemetry": 10, "info": 40, "ok": 40, "warn": 50, "crit": 60,
            "mission_report": 80, "command_ack": 90}
_DISK_CHECK_INTERVAL_S = 5.0
_ERROR_MAX = 200


def now_ms() -> int:
    return int(time.time() * 1000)


def canonical(payload: Any) -> str:
    return json.dumps(payload, separators=(",", ":"), sort_keys=True, allow_nan=False)


@dataclass(frozen=True)
class OutboxItem:
    kind: str
    record_id: str
    created_at_ms: int
    payload: dict[str, Any]
    priority: int
    mission_id: str | None = None


@dataclass(frozen=True)
class OutboxRow:
    id: int
    kind: str
    record_id: str
    mission_id: str | None
    created_at_ms: int
    attempts: int
    payload: dict[str, Any]


@dataclass(frozen=True)
class Loss:
    reason: str
    kind: str | None
    count: int
    first_record_id: str | None = None
    last_record_id: str | None = None
    first_created_at_ms: int | None = None
    last_created_at_ms: int | None = None
    detail: str | None = None


@dataclass(frozen=True)
class Limits:
    max_records: int = 200_000
    max_db_bytes: int = 256 * 1024 * 1024
    min_free_disk_bytes: int = 100 * 1024 * 1024
    retention_ms: int = 7 * 86_400_000
    finished_retention_ms: int = 30 * 86_400_000
    ledger_max_rows: int = 10_000
    max_record_attempts: int = 0  # 0 = retry until retention expires
    evict_chunk: int = 1  # evict exactly what is needed: never more data than required


@dataclass
class EnqueueResult:
    inserted: int = 0
    duplicates: int = 0
    refused: int = 0
    evicted: int = 0


class LossAccumulator:
    """Aggregates individual losses into one ledger row per (reason, kind)."""

    def __init__(self) -> None:
        self._groups: dict[tuple[str, str | None], dict[str, Any]] = {}

    def add(self, reason: str, kind: str | None, record_id: str | None,
            created_at_ms: int | None, detail: str | None = None) -> None:
        g = self._groups.setdefault((reason, kind), {"count": 0, "first": None, "last": None,
                                                     "t0": None, "t1": None, "detail": detail})
        g["count"] += 1
        if g["first"] is None:
            g["first"] = record_id
        g["last"] = record_id
        if created_at_ms is not None:
            g["t0"] = created_at_ms if g["t0"] is None else min(g["t0"], created_at_ms)
            g["t1"] = created_at_ms if g["t1"] is None else max(g["t1"], created_at_ms)

    def merge(self, loss: Loss) -> None:
        g = self._groups.setdefault((loss.reason, loss.kind),
                                    {"count": 0, "first": None, "last": None, "t0": None,
                                     "t1": None, "detail": loss.detail})
        g["count"] += loss.count
        g["first"] = g["first"] or loss.first_record_id
        g["last"] = loss.last_record_id or g["last"]
        for key, value, pick in (("t0", loss.first_created_at_ms, min),
                                 ("t1", loss.last_created_at_ms, max)):
            if value is not None:
                g[key] = value if g[key] is None else pick(g[key], value)

    def losses(self) -> list[Loss]:
        return [Loss(reason, kind, g["count"], g["first"], g["last"], g["t0"], g["t1"],
                     g["detail"]) for (reason, kind), g in self._groups.items()]


def _insert_losses(conn: sqlite3.Connection, losses: Iterable[Loss], at_ms: int) -> int:
    n = 0
    for loss in losses:
        if loss.count < 0:
            continue
        conn.execute(
            "INSERT INTO loss_ledger (occurred_at_ms, reason, kind, count, first_record_id,"
            " last_record_id, first_created_at_ms, last_created_at_ms, detail)"
            " VALUES (?,?,?,?,?,?,?,?,?)",
            (at_ms, loss.reason, loss.kind, loss.count, loss.first_record_id,
             loss.last_record_id, loss.first_created_at_ms, loss.last_created_at_ms,
             (loss.detail or "")[:_ERROR_MAX] or None))
        n += 1
    return n


def insert_item(conn: sqlite3.Connection, aircraft_id: str, item: OutboxItem, at_ms: int) -> bool:
    """Insert one outbox row inside the caller's transaction (no capacity policy: used for
    small, critical rows such as command acknowledgements). False if it already exists."""
    text = canonical(item.payload)
    cur = conn.execute(
        "INSERT OR IGNORE INTO outbox (record_id, aircraft_id, kind, mission_id, created_at_ms,"
        " enqueued_at_ms, priority, payload, payload_sha256) VALUES (?,?,?,?,?,?,?,?,?)",
        (item.record_id, aircraft_id, item.kind, item.mission_id, item.created_at_ms, at_ms,
         item.priority, text, hashlib.sha256(text.encode()).hexdigest()))
    return cur.rowcount == 1


def _used_bytes(conn: sqlite3.Connection) -> int:
    page_size = conn.execute("PRAGMA page_size").fetchone()[0]
    pages = conn.execute("PRAGMA page_count").fetchone()[0]
    free = conn.execute("PRAGMA freelist_count").fetchone()[0]
    return (pages - free) * page_size


class Outbox:
    def __init__(self, gateway: StorageGateway, aircraft_id: str, limits: Limits, *,
                 clock_ms: Callable[[], int] = now_ms,
                 disk_free_bytes: Callable[[Path], int] | None = None) -> None:
        self.gateway = gateway
        self.aircraft_id = aircraft_id
        self.limits = limits
        self._now = clock_ms
        self._disk_free = disk_free_bytes or (lambda p: shutil.disk_usage(p).free)
        self._disk_checked_at = float("-inf")
        self._disk_low = False

    # ---- capacity --------------------------------------------------------------------
    def disk_low(self) -> bool:
        mono = time.monotonic()
        if mono - self._disk_checked_at >= _DISK_CHECK_INTERVAL_S:
            self._disk_checked_at = mono
            try:
                self._disk_low = self._disk_free(self.gateway.path.parent) \
                    < self.limits.min_free_disk_bytes
            except OSError:
                self._disk_low = False
        return self._disk_low

    def recheck_disk(self) -> None:
        self._disk_checked_at = float("-inf")

    # ---- writes ----------------------------------------------------------------------
    async def enqueue(self, items: list[OutboxItem], *, losses: Iterable[Loss] = (),
                      max_state: dict[str, int] | None = None) -> EnqueueResult:
        """Insert records (duplicates ignored), applying the capacity policy, recording
        ``losses`` and raising integer ``max_state`` values, all in one transaction."""
        prepared = [(item, canonical(item.payload)) for item in items]
        losses = list(losses)
        disk_low = self.disk_low()
        at = self._now()
        lim = self.limits
        aircraft = self.aircraft_id

        def op(conn: sqlite3.Connection) -> EnqueueResult:
            result = EnqueueResult()
            ledger = LossAccumulator()
            rows = conn.execute("SELECT count(*) FROM outbox").fetchone()[0]
            over_bytes = disk_low or _used_bytes(conn) >= lim.max_db_bytes
            credits = 0
            for item, text in prepared:
                if conn.execute("SELECT 1 FROM outbox WHERE aircraft_id=? AND kind=? AND"
                                " record_id=?", (aircraft, item.kind, item.record_id)).fetchone():
                    result.duplicates += 1
                    continue
                full = rows >= lim.max_records or over_bytes
                if full and credits == 0:
                    freed = self._evict(conn, item.priority, lim.evict_chunk, ledger)
                    rows -= freed
                    credits += freed
                    result.evicted += freed
                    if freed == 0:
                        result.refused += 1
                        ledger.add("capacity_refused", item.kind, item.record_id,
                                   item.created_at_ms, "outbox full; nothing evictable")
                        continue
                if full:
                    credits -= 1
                conn.execute(
                    "INSERT INTO outbox (record_id, aircraft_id, kind, mission_id,"
                    " created_at_ms, enqueued_at_ms, priority, payload, payload_sha256)"
                    " VALUES (?,?,?,?,?,?,?,?,?)",
                    (item.record_id, aircraft, item.kind, item.mission_id, item.created_at_ms,
                     at, item.priority, text, hashlib.sha256(text.encode()).hexdigest()))
                rows += 1
                result.inserted += 1
            _insert_losses(conn, losses + ledger.losses(), at)
            for key, value in (max_state or {}).items():
                conn.execute(
                    "INSERT INTO agent_state (key, value, updated_at_ms) VALUES (?,?,?)"
                    " ON CONFLICT(key) DO UPDATE SET value = CAST(max(CAST(value AS INTEGER),"
                    " CAST(excluded.value AS INTEGER)) AS TEXT), updated_at_ms ="
                    " excluded.updated_at_ms", (key, str(int(value)), at))
            return result

        return await self.gateway.call(op)

    @staticmethod
    def _evict(conn: sqlite3.Connection, priority: int, chunk: int,
               ledger: LossAccumulator) -> int:
        finished = conn.execute(
            "SELECT id FROM outbox WHERE state != 'pending' ORDER BY finished_at_ms, id"
            " LIMIT ?", (chunk,)).fetchall()
        if finished:
            conn.executemany("DELETE FROM outbox WHERE id=?", finished)
            return len(finished)
        victims = conn.execute(
            "SELECT id, kind, record_id, created_at_ms FROM outbox WHERE state='pending'"
            " AND priority <= ? ORDER BY priority, created_at_ms, id LIMIT ?",
            (priority, chunk)).fetchall()
        for _, kind, record_id, created in victims:
            ledger.add("capacity_evicted", kind, record_id, created,
                       "outbox full; oldest lower-priority records evicted")
        conn.executemany("DELETE FROM outbox WHERE id=?", [(v[0],) for v in victims])
        return len(victims)

    def record_losses_blocking(self, losses: Iterable[Loss]) -> int:
        losses, at = list(losses), self._now()
        return self.gateway.call_blocking(lambda conn: _insert_losses(conn, losses, at))

    async def record_losses(self, losses: Iterable[Loss]) -> int:
        losses = list(losses)
        at = self._now()
        return await self.gateway.call(lambda conn: _insert_losses(conn, losses, at))

    async def due(self, caps: dict[str, int], *, total: int | None = None,
                  group_by_mission: bool = True) -> list[OutboxRow]:
        """Due pending rows of the given kinds, oldest first, at most ``caps[kind]`` per
        kind and ``total`` overall, all with the same ``mission_id`` (one ingest batch has
        one mission). Rows that fail their checksum or JSON parse are marked dead and
        ledgered in the same transaction."""
        now = self._now()
        kinds = list(caps)
        marks = ",".join("?" * len(kinds))

        def op(conn: sqlite3.Connection) -> list[OutboxRow]:
            mission_filter, mission_args = "", []
            if group_by_mission:
                head = conn.execute(
                    f"SELECT mission_id FROM outbox WHERE state='pending' AND kind IN ({marks})"
                    " AND next_attempt_at_ms <= ? ORDER BY id LIMIT 1", (*kinds, now)).fetchone()
                if head is None:
                    return []
                mission_filter, mission_args = " AND mission_id IS ?", [head[0]]
            raw = []
            for kind in kinds:
                raw += conn.execute(
                    "SELECT id, kind, record_id, mission_id, created_at_ms, attempts, payload,"
                    " payload_sha256 FROM outbox WHERE state='pending' AND kind=? AND"
                    f" next_attempt_at_ms <= ?{mission_filter} ORDER BY id LIMIT ?",
                    (kind, now, *mission_args, caps[kind])).fetchall()
            raw.sort(key=lambda r: r[0])
            if total is not None:
                raw = raw[:total]
            out, ledger = [], LossAccumulator()
            for rid, kind, record_id, mission_id, created, attempts, text, digest in raw:
                try:
                    if hashlib.sha256(text.encode()).hexdigest() != digest:
                        raise ValueError("checksum mismatch")
                    payload = json.loads(text)
                    if not isinstance(payload, dict):
                        raise ValueError("payload is not an object")
                except (ValueError, UnicodeError) as exc:
                    conn.execute("UPDATE outbox SET state='dead', outcome='malformed',"
                                 " last_error=?, finished_at_ms=? WHERE id=?",
                                 (str(exc)[:_ERROR_MAX], now, rid))
                    ledger.add("malformed", kind, record_id, created, str(exc))
                    continue
                out.append(OutboxRow(rid, kind, record_id, mission_id, created, attempts, payload))
            _insert_losses(conn, ledger.losses(), now)
            return out

        return await self.gateway.call(op)

    async def mark_done(self, ids: Iterable[int], outcome: str = "delivered") -> int:
        ids = [(i,) for i in ids]
        now = self._now()
        keep = tuple(KEEP_DELIVERED)
        marks = ",".join("?" * len(keep))

        def op(conn: sqlite3.Connection) -> int:
            n = 0
            for (i,) in ids:
                cur = conn.execute(f"DELETE FROM outbox WHERE id=? AND kind NOT IN ({marks})",
                                   (i, *keep))
                if cur.rowcount == 0:
                    cur = conn.execute("UPDATE outbox SET state='delivered', outcome=?,"
                                       " finished_at_ms=?, last_error=NULL WHERE id=?",
                                       (outcome, now, i))
                n += cur.rowcount
            return n

        return await self.gateway.call(op) if ids else 0

    async def mark_rejected(self, rejections: Iterable[tuple[int, str]]) -> int:
        rejections = [(i, r[:_ERROR_MAX]) for i, r in rejections]
        now = self._now()

        def op(conn: sqlite3.Connection) -> int:
            ledger = LossAccumulator()
            for i, reason in rejections:
                row = conn.execute("SELECT kind, record_id, created_at_ms FROM outbox WHERE"
                                   " id=? AND state='pending'", (i,)).fetchone()
                if row is None:
                    continue
                conn.execute("UPDATE outbox SET state='rejected', outcome=?, finished_at_ms=?"
                             " WHERE id=?", (reason, now, i))
                ledger.add("rejected_by_backend", row[0], row[1], row[2], reason)
            return _insert_losses(conn, ledger.losses(), now)

        return await self.gateway.call(op) if rejections else 0

    async def defer(self, ids: Iterable[int], *, error: str, retry_at_ms: int | None = None,
                    count_attempt: bool = True) -> int:
        """Keep rows pending after a failed attempt. Rows reaching ``max_record_attempts``
        (when non-zero) become dead and are ledgered. Returns the number of dead rows."""
        ids = list(ids)
        now = self._now()
        retry_at = retry_at_ms if retry_at_ms is not None else now
        bump = 1 if count_attempt else 0
        limit = self.limits.max_record_attempts
        error = error[:_ERROR_MAX]

        def op(conn: sqlite3.Connection) -> int:
            ledger = LossAccumulator()
            for i in ids:
                conn.execute("UPDATE outbox SET attempts = attempts + ?, next_attempt_at_ms=?,"
                             " last_attempt_at_ms=?, last_error=? WHERE id=? AND state='pending'",
                             (bump, retry_at, now, error, i))
                if limit:
                    row = conn.execute("SELECT kind, record_id, created_at_ms FROM outbox"
                                       " WHERE id=? AND state='pending' AND attempts >= ?",
                                       (i, limit)).fetchone()
                    if row is not None:
                        conn.execute("UPDATE outbox SET state='dead', outcome='retry_exhausted',"
                                     " finished_at_ms=? WHERE id=?", (now, i))
                        ledger.add("retry_exhausted", row[0], row[1], row[2], error)
            _insert_losses(conn, ledger.losses(), now)
            return sum(loss.count for loss in ledger.losses())

        return await self.gateway.call(op) if ids else 0

    async def housekeeping(self) -> dict[str, int]:
        """Retention: expire old pending rows (ledgered), purge old finished rows, trim
        the ledger, checkpoint the WAL."""
        now = self._now()
        lim = self.limits

        def op(conn: sqlite3.Connection) -> dict[str, int]:
            ledger = LossAccumulator()
            old = conn.execute("SELECT id, kind, record_id, created_at_ms FROM outbox WHERE"
                               " state='pending' AND created_at_ms < ? ORDER BY id",
                               (now - lim.retention_ms,)).fetchall()
            for _, kind, record_id, created in old:
                ledger.add("retention_expired", kind, record_id, created,
                           "undelivered beyond the retention period")
            conn.executemany("DELETE FROM outbox WHERE id=?", [(r[0],) for r in old])
            purged = conn.execute("DELETE FROM outbox WHERE state != 'pending' AND"
                                  " finished_at_ms < ?", (now - lim.finished_retention_ms,)).rowcount
            _insert_losses(conn, ledger.losses(), now)
            excess = conn.execute("SELECT count(*) FROM loss_ledger").fetchone()[0] \
                - lim.ledger_max_rows
            trimmed = 0
            if excess > 0:
                trimmed = conn.execute("DELETE FROM loss_ledger WHERE id IN (SELECT id FROM"
                                       " loss_ledger ORDER BY id LIMIT ?)", (excess,)).rowcount
            return {"expired": len(old), "purged": purged, "ledger_trimmed": trimmed}

        result = await self.gateway.call(op)
        self.recheck_disk()
        return result

    # ---- reads -----------------------------------------------------------------------
    async def counts(self) -> dict[str, Any]:
        def op(conn: sqlite3.Connection) -> dict[str, Any]:
            by = {}
            for kind, state, n in conn.execute(
                    "SELECT kind, state, count(*) FROM outbox GROUP BY kind, state"):
                by.setdefault(kind, {})[state] = n
            losses = {}
            for reason, kind, n in conn.execute(
                    "SELECT reason, kind, sum(count) FROM loss_ledger GROUP BY reason, kind"):
                losses[f"{reason}:{kind}"] = n
            return {"outbox": by, "losses": losses, "db_bytes": _used_bytes(conn)}

        return await self.gateway.call(op)

    async def pending(self, kind: str) -> int:
        return await self.gateway.call(lambda conn: conn.execute(
            "SELECT count(*) FROM outbox WHERE state='pending' AND kind=?", (kind,)).fetchone()[0])

    async def exists(self, kind: str, record_id: str) -> bool:
        aircraft = self.aircraft_id
        return await self.gateway.call(lambda conn: conn.execute(
            "SELECT 1 FROM outbox WHERE aircraft_id=? AND kind=? AND record_id=?",
            (aircraft, kind, record_id)).fetchone() is not None)

    async def ledger(self, limit: int = 100) -> list[dict[str, Any]]:
        def op(conn: sqlite3.Connection) -> list[dict[str, Any]]:
            cur = conn.execute("SELECT * FROM loss_ledger ORDER BY id DESC LIMIT ?", (limit,))
            names = [d[0] for d in cur.description]
            return [dict(zip(names, row, strict=True)) for row in cur.fetchall()]

        return await self.gateway.call(op)

    # ---- agent state -----------------------------------------------------------------
    def get_state_blocking(self, key: str) -> str | None:
        row = self.gateway.call_blocking(lambda conn: conn.execute(
            "SELECT value FROM agent_state WHERE key=?", (key,)).fetchone())
        return row[0] if row else None

    async def set_state(self, key: str, value: str) -> None:
        at = self._now()
        await self.gateway.call(lambda conn: conn.execute(
            "INSERT INTO agent_state (key, value, updated_at_ms) VALUES (?,?,?) ON CONFLICT(key)"
            " DO UPDATE SET value=excluded.value, updated_at_ms=excluded.updated_at_ms",
            (key, value, at)))

    def states_with_prefix_blocking(self, prefix: str) -> dict[str, str]:
        return dict(self.gateway.call_blocking(lambda conn: conn.execute(
            "SELECT key, value FROM agent_state WHERE substr(key, 1, ?) = ?",
            (len(prefix), prefix)).fetchall()))

    # ---- held missions ---------------------------------------------------------------
    async def save_held(self, mission_id: str, version: int, envelope: dict[str, Any]) -> None:
        text, at = canonical(envelope), self._now()
        await self.gateway.call(lambda conn: conn.execute(
            "INSERT INTO held_missions (mission_id, version, envelope, verified_at_ms)"
            " VALUES (?,?,?,?) ON CONFLICT(mission_id) DO UPDATE SET version=excluded.version,"
            " envelope=excluded.envelope, verified_at_ms=excluded.verified_at_ms",
            (mission_id, version, text, at)))

    async def delete_held(self, mission_ids: Iterable[str]) -> None:
        ids = [(m,) for m in mission_ids]
        if ids:
            await self.gateway.call(lambda conn: conn.executemany(
                "DELETE FROM held_missions WHERE mission_id=?", ids))

    def load_held_blocking(self) -> list[dict[str, Any]]:
        rows = self.gateway.call_blocking(lambda conn: conn.execute(
            "SELECT envelope FROM held_missions ORDER BY verified_at_ms").fetchall())
        out = []
        for (text,) in rows:
            try:
                out.append(json.loads(text))
            except ValueError:
                continue
        return out
