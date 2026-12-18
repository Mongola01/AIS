"""Stage 5 storage: gateway, transactions, outbox policies, loss ledger, recovery.

Every test uses a temporary database file. sqlite3 is used directly here only to play the
part of *another process* (a lock holder, a crash, corruption) or to inspect the file."""

from __future__ import annotations

import asyncio
import os
import sqlite3
import stat
import subprocess
import sys
import threading
import time

import pytest

from app.storage.gateway import (StorageBusy, StorageClosed, StorageCorrupt, StorageError,
                                 StorageFull, StorageGateway, StorageOverloaded)
from app.storage.outbox import PRIORITY, Limits, Loss, Outbox, OutboxItem, now_ms
from app.storage.schema import SCHEMA_VERSION
from tests.unit.storage_helpers import DEVICE, open_gateway, temp_db_path, temp_outbox


def tel(seq: int, t: int | None = None, mission: str | None = None) -> OutboxItem:
    t = t if t is not None else now_ms()
    return OutboxItem("telemetry", str(seq), t, {"seq": seq, "t": t, "source": "live"},
                      PRIORITY["telemetry"], mission)


def ev(eid: str, level: str = "warn", t: int | None = None) -> OutboxItem:
    t = t if t is not None else now_ms()
    return OutboxItem("event", eid, t, {"id": eid, "t": t, "level": level, "text": eid},
                      PRIORITY[level])


def count(conn_path, sql="SELECT count(*) FROM outbox"):
    conn = sqlite3.connect(conn_path)
    try:
        return conn.execute(sql).fetchone()[0]
    finally:
        conn.close()


# ---- gateway: opening, schema, transactions ---------------------------------------------
def test_new_database_is_created_private_migrated_and_checked():
    path = temp_db_path()
    g = open_gateway(path)
    assert g.report.created and g.report.schema_from == 0
    assert g.report.schema_to == SCHEMA_VERSION and g.report.integrity == "ok"
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    g.close()
    g2 = open_gateway(path)
    assert not g2.report.created and g2.report.schema_from == SCHEMA_VERSION


async def test_failed_operation_is_rolled_back_and_the_gateway_keeps_working():
    outbox = temp_outbox()
    await outbox.enqueue([tel(1)])

    def op(conn):
        conn.execute("DELETE FROM outbox")
        raise ValueError("boom halfway")

    with pytest.raises(ValueError):
        await outbox.gateway.call(op)
    assert await outbox.pending("telemetry") == 1  # the delete was rolled back
    assert outbox.gateway.stats.rollbacks == 1
    await outbox.enqueue([tel(2)])
    assert await outbox.pending("telemetry") == 2


async def test_constraint_violation_rolls_back_the_whole_operation():
    outbox = temp_outbox()

    def op(conn):
        conn.execute("INSERT INTO agent_state VALUES ('a', '1', 0)")
        conn.execute("INSERT INTO agent_state VALUES ('a', '2', 0)")  # PRIMARY KEY violation

    with pytest.raises(StorageError):
        await outbox.gateway.call(op)
    assert outbox.get_state_blocking("a") is None


async def test_concurrent_requests_are_serialized_on_one_owner_thread():
    outbox = temp_outbox()
    seen_threads = set()

    def bump(conn):
        seen_threads.add(threading.get_ident())
        value = conn.execute("SELECT value FROM agent_state WHERE key='n'").fetchone()
        n = int(value[0]) if value else 0
        conn.execute("INSERT OR REPLACE INTO agent_state VALUES ('n', ?, 0)", (str(n + 1),))
        return n + 1

    async def from_coroutines():
        return await asyncio.gather(*(outbox.gateway.call(bump) for _ in range(200)))

    def from_thread(results):
        results += [outbox.gateway.submit(bump).result(10) for _ in range(100)]

    thread_results: list[int] = []
    threads = [threading.Thread(target=from_thread, args=(thread_results,)) for _ in range(3)]
    for t in threads:
        t.start()
    coro_results = await from_coroutines()
    for t in threads:
        await asyncio.to_thread(t.join)
    all_results = sorted(coro_results + thread_results)
    assert all_results == list(range(1, 501))  # every read-modify-write was isolated
    assert seen_threads == {outbox.gateway.owner_thread_id}
    assert outbox.gateway.owner_thread_id != threading.get_ident()


def test_the_connection_cannot_be_used_from_another_thread():
    g = open_gateway()
    leaked = g.call_blocking(lambda conn: conn)  # what a misbehaving operation might return
    with pytest.raises(sqlite3.ProgrammingError):
        leaked.execute("SELECT 1")


def test_database_from_a_newer_agent_is_refused_unchanged():
    path = temp_db_path()
    open_gateway(path).close()
    conn = sqlite3.connect(path)
    conn.execute(f"PRAGMA user_version = {SCHEMA_VERSION + 1}")
    conn.close()
    with pytest.raises(StorageError, match="newer"):
        StorageGateway(path).start()
    assert count(path, "PRAGMA user_version") == SCHEMA_VERSION + 1


# ---- restart recovery and crash safety --------------------------------------------------
async def test_undelivered_records_survive_a_restart():
    path = temp_db_path()
    outbox = temp_outbox(path)
    await outbox.enqueue([tel(1), tel(2), ev("e-1")], max_state={"telemetry.last_seq": 2})
    outbox.gateway.close()
    again = temp_outbox(path)
    assert await again.pending("telemetry") == 2 and await again.pending("event") == 1
    assert again.get_state_blocking("telemetry.last_seq") == "2"
    rows = await again.due({"telemetry": 10, "event": 10})
    assert [r.record_id for r in rows] == ["1", "2", "e-1"]


def test_crash_in_the_middle_of_a_transaction_leaves_no_partial_write():
    path = temp_db_path()
    open_gateway(path).close()
    script = (
        "import os, sqlite3, sys\n"
        "c = sqlite3.connect(sys.argv[1], isolation_level=None)\n"
        "c.execute('PRAGMA journal_mode=WAL')\n"
        "c.execute('BEGIN IMMEDIATE')\n"
        "for i in range(500):\n"
        "    c.execute(\"INSERT INTO outbox (record_id, aircraft_id, kind, created_at_ms,"
        " enqueued_at_ms, priority, payload, payload_sha256) VALUES (?, 'A', 'telemetry', 0, 0,"
        " 10, '{}', '')\", (str(i),))\n"
        "os._exit(9)\n")
    proc = subprocess.run([sys.executable, "-c", script, str(path)], check=False)
    assert proc.returncode == 9
    g = open_gateway(path)
    assert g.report.integrity == "ok"
    assert g.call_blocking(lambda c: c.execute("SELECT count(*) FROM outbox").fetchone()[0]) == 0


def test_committed_records_survive_a_hard_kill_of_the_process():
    path = temp_db_path()
    script = (
        "import os, sys\n"
        f"sys.path.insert(0, {str(os.getcwd())!r})\n"
        "from pathlib import Path\n"
        "from app.storage.gateway import StorageGateway\n"
        "g = StorageGateway(Path(sys.argv[1]), synchronous='FULL'); g.start()\n"
        "def op(c):\n"
        "    c.execute(\"INSERT INTO agent_state VALUES ('k', 'committed', 0)\")\n"
        "g.call_blocking(op)\n"
        "os._exit(9)\n")
    proc = subprocess.run([sys.executable, "-c", script, str(path)], check=False)
    assert proc.returncode == 9
    g = open_gateway(path)
    assert g.call_blocking(lambda c: c.execute(
        "SELECT value FROM agent_state WHERE key='k'").fetchone()[0]) == "committed"


# ---- corruption ---------------------------------------------------------------------------
def test_corrupt_database_is_quarantined_and_replaced():
    path = temp_db_path()
    path.write_bytes(b"this is not a database" * 400)
    g = open_gateway(path)
    assert g.report.quarantined_to is not None and g.report.created
    assert os.path.exists(g.report.quarantined_to)
    assert g.report.integrity == "ok"


def test_corrupt_database_can_be_configured_to_stop_the_agent():
    path = temp_db_path()
    path.write_bytes(b"\x00garbage" * 1000)
    with pytest.raises(StorageCorrupt):
        StorageGateway(path, on_corruption="fail").start()
    assert path.read_bytes().startswith(b"\x00garbage")  # untouched for investigation


async def test_corrupted_record_is_marked_dead_and_ledgered_without_blocking_others():
    outbox = temp_outbox()
    await outbox.enqueue([tel(1), tel(2), tel(3)])
    outbox.gateway.call_blocking(lambda c: c.execute(
        "UPDATE outbox SET payload = '{\"seq\": 999' WHERE record_id='2'"))
    rows = await outbox.due({"telemetry": 10})
    assert [r.record_id for r in rows] == ["1", "3"]
    counts = await outbox.counts()
    assert counts["outbox"]["telemetry"] == {"pending": 2, "dead": 1}
    assert counts["losses"] == {"malformed:telemetry": 1}
    entry = (await outbox.ledger())[0]
    assert entry["reason"] == "malformed" and entry["first_record_id"] == "2"
    assert "checksum" in entry["detail"]


# ---- capacity, priorities and the loss ledger ---------------------------------------------
async def test_full_outbox_evicts_the_oldest_lower_priority_records_and_ledgers_them():
    outbox = temp_outbox(max_records=3)
    await outbox.enqueue([tel(1, t=1000), tel(2, t=2000), tel(3, t=3000)])
    result = await outbox.enqueue([tel(4, t=4000), tel(5, t=5000)])
    assert (result.inserted, result.evicted, result.refused) == (2, 2, 0)
    rows = await outbox.due({"telemetry": 10})
    assert [r.record_id for r in rows] == ["3", "4", "5"]
    entry = (await outbox.ledger())[0]
    assert (entry["reason"], entry["kind"], entry["count"]) == ("capacity_evicted", "telemetry", 2)
    assert (entry["first_record_id"], entry["last_record_id"]) == ("1", "2")
    assert (entry["first_created_at_ms"], entry["last_created_at_ms"]) == (1000, 2000)


async def test_telemetry_never_evicts_events_and_is_refused_instead():
    outbox = temp_outbox(max_records=2)
    await outbox.enqueue([ev("e1"), ev("e2")])
    result = await outbox.enqueue([tel(1)])
    assert (result.inserted, result.refused) == (0, 1)
    assert await outbox.pending("event") == 2
    assert (await outbox.counts())["losses"] == {"capacity_refused:telemetry": 1}


async def test_events_evict_telemetry_and_critical_events_evict_warnings():
    outbox = temp_outbox(max_records=2)
    await outbox.enqueue([tel(1), ev("w1", "warn")])
    await outbox.enqueue([ev("c1", "crit")])          # evicts telemetry first
    assert await outbox.pending("telemetry") == 0
    await outbox.enqueue([ev("c2", "crit")])          # then the warning
    rows = await outbox.due({"event": 10})
    assert [r.record_id for r in rows] == ["c1", "c2"]


async def test_finished_rows_are_evicted_before_any_pending_data():
    outbox = temp_outbox(max_records=2)
    await outbox.enqueue([tel(1), tel(2)])
    rows = await outbox.due({"telemetry": 10})
    await outbox.mark_rejected([(rows[0].id, "invalid_heading")])
    await outbox.enqueue([tel(3)])
    assert [r.record_id for r in await outbox.due({"telemetry": 10})] == ["2", "3"]
    assert (await outbox.counts())["losses"] == {"rejected_by_backend:telemetry": 1}


async def test_low_disk_space_switches_to_ring_mode_without_growth():
    free = {"bytes": 10**12}
    outbox = temp_outbox(min_free_disk_bytes=10**9, disk_free_bytes=lambda _p: free["bytes"])
    await outbox.enqueue([tel(i) for i in range(5)])
    free["bytes"] = 10**6
    outbox.recheck_disk()
    result = await outbox.enqueue([tel(10), tel(11)])
    assert (result.inserted, result.evicted) == (2, 2)
    assert await outbox.pending("telemetry") == 5


async def test_database_size_limit_is_enforced():
    outbox = temp_outbox(max_db_bytes=64 * 1024)
    big = "x" * 2000
    for i in range(80):
        await outbox.enqueue([OutboxItem("telemetry", str(i), i, {"seq": i, "pad": big}, 10)])
    used = (await outbox.counts())["db_bytes"]
    assert used < 64 * 1024 + 16 * 1024  # bounded: at most one page group past the limit
    assert (await outbox.counts())["losses"]["capacity_evicted:telemetry"] > 0


async def test_duplicates_are_not_inserted_twice():
    outbox = temp_outbox()
    first = await outbox.enqueue([tel(1), tel(2)])
    second = await outbox.enqueue([tel(2), tel(3)])
    assert (first.inserted, second.inserted, second.duplicates) == (2, 1, 1)
    assert await outbox.pending("telemetry") == 3


# ---- disk full, locked database -----------------------------------------------------------
async def test_disk_full_is_reported_rolled_back_and_recoverable():
    outbox = temp_outbox()
    page_count = outbox.gateway.call_blocking(
        lambda c: c.execute("PRAGMA page_count").fetchone()[0])

    def limit(conn, pages):
        conn.execute(f"PRAGMA max_page_count = {pages}")

    outbox.gateway.call_blocking(lambda c: limit(c, page_count))
    big = [OutboxItem("telemetry", str(i), i, {"seq": i, "pad": "y" * 3000}, 10) for i in range(50)]
    with pytest.raises(StorageFull):
        await outbox.enqueue(big)
    assert await outbox.pending("telemetry") == 0  # nothing half-written
    outbox.gateway.call_blocking(lambda c: limit(c, 1_000_000))
    assert (await outbox.enqueue(big)).inserted == 50


async def test_writer_keeps_records_in_bounded_staging_while_storage_fails():
    from app.communication.publisher import OutboxWriter
    outbox = temp_outbox()
    writer = OutboxWriter(outbox, staging_max=5)
    pages = outbox.gateway.call_blocking(lambda c: c.execute("PRAGMA page_count").fetchone()[0])
    outbox.gateway.call_blocking(lambda c: c.execute(f"PRAGMA max_page_count = {pages}"))

    def tel(i):  # big enough that the full database cannot take it
        return OutboxItem("telemetry", str(i), i, {"seq": i, "pad": "z" * 5000}, 10)

    for i in range(3):
        writer.add(tel(i))
    writer.add(ev("keep-me", "crit"))
    assert await writer.flush() is False
    assert len(writer) == 4 and writer.stats.storage_errors == 1
    for i in range(3, 8):
        writer.add(tel(i))
    assert len(writer) == 5 and writer.stats.dropped_staging_full == 4
    assert writer.pending_losses() == 4
    outbox.gateway.call_blocking(lambda c: c.execute("PRAGMA max_page_count = 1000000"))
    assert await writer.flush()
    assert await outbox.pending("event") == 1          # the event was never dropped
    assert [r.record_id for r in await outbox.due({"telemetry": 10})] == ["4", "5", "6", "7"]
    entry = (await outbox.ledger())[0]
    assert (entry["reason"], entry["kind"], entry["count"]) == ("storage_unavailable", "telemetry", 4)
    assert (entry["first_record_id"], entry["last_record_id"]) == ("0", "3")


async def test_locked_database_is_retried_then_reported_busy():
    path = temp_db_path()
    outbox = temp_outbox(path, gateway_kw={"busy_timeout_ms": 50, "busy_retries": 2})
    other = sqlite3.connect(path, isolation_level=None, timeout=0)
    other.execute("BEGIN IMMEDIATE")  # another process holds the write lock
    try:
        with pytest.raises(StorageBusy):
            await outbox.enqueue([tel(1)])
        assert outbox.gateway.stats.busy_retries == 2
    finally:
        other.execute("ROLLBACK")
        other.close()
    assert (await outbox.enqueue([tel(1)])).inserted == 1


def test_submit_queue_is_bounded():
    g = open_gateway(queue_max=10)
    release = threading.Event()
    g.submit(lambda c: release.wait(5))
    time.sleep(0.05)
    futures = [g.submit(lambda c: None) for _ in range(10)]
    with pytest.raises(StorageOverloaded):
        g.submit(lambda c: None)
    release.set()
    for f in futures:
        f.result(5)


# ---- shutdown ---------------------------------------------------------------------------
def test_shutdown_finishes_queued_operations():
    g = open_gateway()
    futures = [g.submit(lambda c, i=i: c.execute(
        "INSERT INTO agent_state VALUES (?, 'v', 0)", (f"k{i}",))) for i in range(100)]
    assert g.close(timeout=10)
    assert all(f.done() and f.exception() is None for f in futures)
    assert count(g.path, "SELECT count(*) FROM agent_state") == 100
    with pytest.raises(StorageClosed):
        g.submit(lambda c: None)


def test_shutdown_timeout_fails_unstarted_operations_without_partial_writes():
    g = open_gateway()
    release = threading.Event()

    def slow(conn):
        conn.execute("INSERT INTO agent_state VALUES ('slow', 'done', 0)")
        release.wait(2)

    running = g.submit(slow)
    queued = [g.submit(lambda c, i=i: c.execute(
        "INSERT INTO agent_state VALUES (?, 'v', 0)", (f"q{i}",))) for i in range(5)]
    assert g.close(timeout=0.2) is False
    release.set()
    running.result(5)                                   # the started one still committed
    for f in queued:
        with pytest.raises(StorageClosed):
            f.result(5)
    g._thread.join(5)
    assert count(g.path, "SELECT count(*) FROM agent_state") == 1


async def test_awaiting_coroutine_cancelled_does_not_corrupt_the_operation():
    outbox = temp_outbox()
    started = threading.Event()

    def op(conn):
        started.set()
        time.sleep(0.1)
        conn.execute("INSERT INTO agent_state VALUES ('x', '1', 0)")

    task = asyncio.create_task(outbox.gateway.call(op))
    await asyncio.to_thread(started.wait, 2)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    await asyncio.sleep(0.2)
    assert outbox.get_state_blocking("x") == "1"


# ---- retention, retry limits, state ---------------------------------------------------------
async def test_retention_expires_old_undelivered_records_into_the_ledger():
    clock = {"ms": 10_000_000}
    outbox = temp_outbox(clock_ms=lambda: clock["ms"], retention_ms=60_000,
                         finished_retention_ms=120_000)
    await outbox.enqueue([tel(1, t=9_000_000), tel(2, t=9_990_000)])
    rows = await outbox.due({"telemetry": 10})
    await outbox.mark_rejected([(rows[1].id, "bad")])
    result = await outbox.housekeeping()
    assert result["expired"] == 1 and await outbox.pending("telemetry") == 0
    clock["ms"] += 200_000
    assert (await outbox.housekeeping())["purged"] == 1
    losses = (await outbox.counts())["losses"]
    assert losses == {"retention_expired:telemetry": 1, "rejected_by_backend:telemetry": 1}


async def test_retry_limit_moves_records_to_dead_and_ledgers_them():
    outbox = temp_outbox(max_record_attempts=2)
    await outbox.enqueue([tel(1)])
    rows = await outbox.due({"telemetry": 10})
    assert await outbox.defer([rows[0].id], error="timeout") == 0
    assert await outbox.defer([rows[0].id], error="timeout") == 1
    assert (await outbox.counts())["losses"] == {"retry_exhausted:telemetry": 1}


async def test_deferred_records_are_not_due_until_their_retry_time():
    clock = {"ms": 1_000_000}
    outbox = temp_outbox(clock_ms=lambda: clock["ms"])
    await outbox.enqueue([tel(1)])
    rows = await outbox.due({"telemetry": 10})
    await outbox.defer([rows[0].id], error="x", retry_at_ms=clock["ms"] + 5000)
    assert await outbox.due({"telemetry": 10}) == []
    clock["ms"] += 5000
    assert len(await outbox.due({"telemetry": 10})) == 1


async def test_batches_never_mix_missions():
    outbox = temp_outbox()
    await outbox.enqueue([tel(1, mission=None), tel(2, mission="m-1"), tel(3, mission=None)])
    first = await outbox.due({"telemetry": 10})
    assert [r.record_id for r in first] == ["1", "3"]
    await outbox.mark_done([r.id for r in first])
    second = await outbox.due({"telemetry": 10})
    assert [(r.record_id, r.mission_id) for r in second] == [("2", "m-1")]


async def test_delivered_reports_are_remembered_and_telemetry_is_deleted():
    outbox = temp_outbox()
    await outbox.enqueue([tel(1), OutboxItem("mission_report", "m:1:bad", 0,
                                             {"missionId": "m", "reasonCode": "bad"}, 80)])
    rows = await outbox.due({"telemetry": 10, "mission_report": 10}, group_by_mission=False)
    await outbox.mark_done([r.id for r in rows])
    counts = await outbox.counts()
    assert counts["outbox"] == {"mission_report": {"delivered": 1}}
    assert await outbox.exists("mission_report", "m:1:bad")
    again = await outbox.enqueue([OutboxItem("mission_report", "m:1:bad", 0, {}, 80)])
    assert again.duplicates == 1


async def test_sequence_high_water_mark_only_increases():
    outbox = temp_outbox()
    await outbox.enqueue([], max_state={"telemetry.last_seq": 50})
    await outbox.enqueue([], max_state={"telemetry.last_seq": 20})
    assert outbox.get_state_blocking("telemetry.last_seq") == "50"


async def test_ledger_is_bounded():
    outbox = temp_outbox(ledger_max_rows=100)
    for i in range(130):
        await outbox.record_losses([Loss("capacity_refused", "telemetry", 1, str(i))])
    assert (await outbox.housekeeping())["ledger_trimmed"] == 30
    assert len(await outbox.ledger(limit=500)) == 100


def test_storage_limits_are_configurable():
    lim = Limits(max_records=5, max_db_bytes=1, min_free_disk_bytes=2, retention_ms=3,
                 finished_retention_ms=4, ledger_max_rows=6, max_record_attempts=7)
    outbox = Outbox(open_gateway(), DEVICE, lim)
    assert outbox.limits.max_records == 5 and outbox.limits.max_record_attempts == 7
