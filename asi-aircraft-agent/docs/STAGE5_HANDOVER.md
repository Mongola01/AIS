# Stage 5 handover: SQLite persistence and store-and-forward delivery

## 1. Status

**Complete.** Records bound for the backend now go through a durable SQLite outbox. They survive backend outages, network failures and agent restarts, and are delivered when connectivity returns. Every record discarded by a defined policy is written to a loss ledger.

Verified with:
* 367 unit tests, using temporary databases and the fake backend.
* A live run against the real Spring Boot backend, PostgreSQL and PX4 SIH. The backend was killed, the agent was restarted while it was down, then the backend was restarted. Result: 68 records produced, 68 stored, 0 duplicates, 0 losses (`docs/evidence/stage5/live-reconciliation.txt`).

Not tested on Raspberry Pi hardware or an SD card. Zero loss is claimed **only** for the conditions demonstrated: one aircraft, one outage of about 45 s, one agent restart, on a workstation SSD.

## 2. Architecture

```
observer (sync, ~1 Hz) ──► OutboxWriter (bounded staging, flush every 0.5 s)
                                   │  one transaction per flush
                                   ▼
             StorageGateway ── one worker thread ── one sqlite3.Connection (WAL)
                                   ▲
   IngestPublisher (batches, backoff, Retry-After)   MissionSync (reports, held missions)
                                   │
                                   ▼  signed per request by BackendClient (HMAC at send time)
                     POST /telemetry/ingest, POST /drone/ack
```

* **One access path.** `app/storage/gateway.py` is the only module that calls `sqlite3.connect`. The connection is created in the worker thread and keeps `check_same_thread=True`, so any use from another thread raises an error. All SQL lives in `app/storage`. Callers submit operations and receive plain Python values. Scope tests enforce both rules.
* **Transactions.** Every operation runs in `BEGIN IMMEDIATE … COMMIT` and is rolled back on any exception.
* **Errors.** SQLite errors map to typed errors: `StorageBusy` (retried 3 times with backoff), `StorageFull`, `StorageCorrupt`, `StorageIOError` and `StorageError`. The submit queue is bounded (`queue_max`): when it is full, `StorageOverloaded` is raised; nothing blocks the event loop.
* **Shutdown.** Intake stops, queued operations finish within `shutdown_timeout_s`, and the connection is closed in its own thread. An operation that never started fails with `StorageClosed`. A started operation still commits or rolls back as a whole.
* **Start-up.**
  * The file is created with mode 0600 in a 0700 directory, using WAL and `synchronous=FULL`.
  * `quick_check` runs; on corruption the file is quarantined (renamed `*.corrupt-<UTC>`, fresh database, ledger entry) or the agent stops (`on_corruption = "fail"`, exit code 3).
  * Migrations are versioned by `PRAGMA user_version`. A database from a newer agent is refused unchanged.

## 3. Schema (migration 1)

| Table | Purpose |
|---|---|
| `outbox` | `record_id` (telemetry `seq`, event UUID, report key), `aircraft_id`, `kind` (`telemetry`, `event`, `mission_report`, `command_ack`), `mission_id`, `created_at_ms` (original measurement/creation time), `enqueued_at_ms`, `priority`, `payload` (exact JSON to send), `payload_sha256`, `state` (`pending`, `delivered`, `rejected`, `dead`), `attempts`, `next_attempt_at_ms`, `last_attempt_at_ms`, `last_error`, `finished_at_ms`, `outcome`. `UNIQUE(aircraft_id, kind, record_id)` prevents local duplicates. |
| `loss_ledger` | `occurred_at_ms`, `reason`, `kind`, `count`, first and last `record_id`, first and last `created_at_ms`, `detail` |
| `agent_state` | Key/value: `telemetry.last_seq` (high-water mark), fetched mission keys (`mission.key.<id>`) |
| `held_missions` | Verified mission envelopes; re-verified at start-up |

No credentials, HMAC signatures, nonces or device keys are stored. The client signs each request when it is sent.

## 4. Delivery behaviour

* **Batches.** One `missionId` per batch (the outbox groups by mission), at most `telemetry_batch_max` telemetry records and 100 events. While a backlog remains, a batch goes every 0.6 s (100 batches/min, under the backend's 120/min).
* **Idempotence.** The exact stored payload is resent with its original `seq`, `t` and event `id`. The backend de-duplicates, and `duplicate` counts as delivered.
* **Per-record results.**
  * `accepted` and `duplicate`: delivered. Telemetry and events are deleted; reports and acknowledgements are kept as `delivered` so they are never re-sent.
  * `rejected`: state `rejected`, ledger `rejected_by_backend`.
  * No result: stays pending and is retried after `retry_initial_s`.
* **Whole-batch failures.**
  * Transient (network, timeout, 5xx after the client's own retries): nothing changes and the publisher waits an exponential backoff with equal jitter, `retry_initial_s · 2^n`, capped at `retry_max_s` (50–100 % of the step).
  * `429`: waits `Retry-After`, which the backend now sends.
  * Authentication failure: pauses for `auth_failure_pause_s`.
  * Any other 4xx: the batch is halved repeatedly down to one record to isolate the offender. That record alone is rejected and ledgered, then the batch size grows back.
* **Honest labelling.** Telemetry first sent more than `recovered_after_s` (30 s) after measurement is sent as `source: "recovered"`. The ASI-GCS map draws recovered tracks differently. The measurement and timestamp are unchanged.
* **Sequence safety.** The highest queued `seq` is persisted in the same transaction as the records. `TelemetryMapper.seed` continues from it after a restart, so a clock that stepped back cannot reuse a sequence number.
* **Status heartbeats are not queued.** `POST /drone/status` has no timestamp: the backend stamps it on arrival. Replaying an old status would present history as current state, which the spec forbids. Status history is preserved by the queued telemetry and state-transition events.
* **Mission failure reports** go through the outbox (kind `mission_report`), retried with backoff until answered. The backend de-duplicates them since the gap-closure fix.
* **Held missions** are persisted and re-verified on start-up (signature, assignment, expiry), so a verified mission survives a restart while offline.

## 5. Queue-full and data-loss policy

Full means any of: `max_outbox_records`, `max_db_mb` (pages in use), or free disk below `min_free_disk_mb`. To admit a record into a full outbox, rows are evicted one at a time, never more than needed:

1. Finished rows (delivered, rejected or dead), oldest first. This loses no data: those rows are already ledgered or delivered.
2. Pending rows of **lower or equal priority**, lowest priority first, then oldest first. Ledgered as `capacity_evicted` with the record-id and time range.
3. If nothing may be evicted, the new record is refused and ledgered as `capacity_refused`.

Priorities: telemetry 10 < info/ok events 40 < warn 50 < crit 60 < mission reports 80 < command acknowledgements 90. Telemetry can never displace an event.

| Situation | Behaviour |
|---|---|
| Disk full (`SQLITE_FULL`) | Transaction rolled back. Records stay in bounded staging (`staging_max`). If staging overflows, the oldest staged telemetry is dropped first (events are kept), counted, and written to the ledger (`storage_unavailable`) with the first successful write. |
| Low disk space | Ring mode: each new record evicts one per the policy, so the database stops growing. |
| Database locked (another process) | `busy_timeout` 5 s, then 3 retries, then `StorageBusy`; records stay staged. |
| Malformed or corrupted record | Checksum or JSON failure: state `dead`, ledger `malformed`. It never blocks the queue. |
| Corrupt database file | Quarantined and replaced, with a ledger entry (count unknown, 0); or the agent stops (`fail`). |
| Permanent backend rejection | State `rejected`, ledger `rejected_by_backend`, kept `finished_retention_s` (30 days). |
| Restart during a transaction | SQLite atomic commit: the transaction is either fully present or absent (tested by killing a writer process mid-transaction). |
| Network fails during a batch | The batch stays pending; the same payloads are resent and the backend reports duplicates for any it had stored. |
| Retention | Pending records older than `retention_s` (7 days) are deleted and ledgered (`retention_expired`). The ledger keeps the last `ledger_max_rows` entries. |
| Retry limit | `max_record_attempts` (default 0: no limit until retention); when reached, state `dead`, ledger `retry_exhausted`. |
| Agent crash (not clean stop) | Up to `enqueue_flush_interval_s` (0.5 s) of staged records is lost. This is the only unledgered loss window. |

## 6. Configuration and running

The `[storage]` section is in `config/base.toml`; environment overrides use `ASI_AGENT_STORAGE__*`. Storage opens only when `backend.enabled = true`. The default path is `data/asi-agent.sqlite3` (git-ignored). Back it with persistent storage on the aircraft. Exit codes: 2 for configuration errors, 3 for unusable storage.

```bash
ASI_AGENT_STORAGE__PATH=/var/lib/asi-agent/agent.sqlite3 python -m app.main --env onboard
sqlite3 /var/lib/asi-agent/agent.sqlite3 "select * from loss_ledger order by id desc limit 20"
```

## 7. Tests

* `tests/unit/test_storage.py` (34 tests):
  * Gateway and transactions: rollback, constraint rollback, 500 concurrent read-modify-writes from coroutines and threads on one owner thread, connection unusable from other threads, newer schema refused.
  * Crash and restart: restart recovery, a writer killed mid-transaction, committed data surviving a hard kill.
  * Corruption: quarantine, the `fail` mode, a corrupted record.
  * Capacity: eviction order and priorities, finished rows evicted first, low-disk ring mode, database size limit, duplicates.
  * Failures: disk full, staging overflow with ledger, locked database, bounded queue.
  * Shutdown: queued operations completed, timeout without partial writes, cancelled awaiter.
  * Housekeeping: retention, retry limit, deferral, mission grouping, remembered reports, sequence high-water mark, bounded ledger.
* `tests/unit/test_publishing.py`: delivery, unchanged payloads, `recovered` labelling, duplicates, rejection with ledger, outage recovery in order, failure mid-batch, backoff and jitter, `Retry-After`, partial batch results, batch isolation.
* `tests/unit/test_backend_agent.py`: an outage with an agent restart delivers everything as `recovered` with continuing sequence numbers; held missions restored offline; shutdown with the backend down retains everything.
* `tests/unit/test_cli.py`: unusable storage exits with code 3. `tests/unit/test_config.py`: storage settings.
* Result: 367 passed; `ruff check --select E9,F,B` clean.

## 8. Known limitations

* Up to 0.5 s of staged records can be lost on a hard crash or power cut (by design, to batch commits). A clean stop loses nothing.
* `max_db_mb` counts pages in use. The file does not shrink after deletions: freed pages are reused, and there is no `VACUUM`.
* Zero-loss evidence covers one aircraft and one 45 s outage on a workstation SSD; it was not tested on a Pi or SD card.
* RF and camera detections are not produced (no hardware), so they are not queued.

## 9. Handover to Stage 6

* Use kind `command_ack` (priority 90, kept after delivery) for command acknowledgements, and add migration 2 for a durable command-record table in `app/storage`.
* `POST /drone/ack` with `acknowledgedCommandIds` / `rejectedCommands` is idempotent on the backend (status updates with `WHERE` guards), so acknowledgements can be retried.
* Remove the Stage 4 scope rule that forbids those field names, deliberately.
