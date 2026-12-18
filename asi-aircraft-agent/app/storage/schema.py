"""Versioned schema migrations (``PRAGMA user_version``).

Each migration runs in one transaction together with the version bump, so a crash leaves
the database at either the old or the new version, never in between. A database written by
a newer agent (higher version) is refused rather than modified.
"""

from __future__ import annotations

import sqlite3

MIGRATIONS: list[tuple[int, str, list[str]]] = [
    (1, "outbox, loss ledger, agent state, held missions", [
        """CREATE TABLE outbox (
            id                 INTEGER PRIMARY KEY AUTOINCREMENT,
            record_id          TEXT    NOT NULL,
            aircraft_id        TEXT    NOT NULL,
            kind               TEXT    NOT NULL
                CHECK (kind IN ('telemetry','event','mission_report','command_ack')),
            mission_id         TEXT,
            created_at_ms      INTEGER NOT NULL,
            enqueued_at_ms     INTEGER NOT NULL,
            priority           INTEGER NOT NULL,
            payload            TEXT    NOT NULL,
            payload_sha256     TEXT    NOT NULL,
            state              TEXT    NOT NULL DEFAULT 'pending'
                CHECK (state IN ('pending','delivered','rejected','dead')),
            attempts           INTEGER NOT NULL DEFAULT 0,
            next_attempt_at_ms INTEGER NOT NULL DEFAULT 0,
            last_attempt_at_ms INTEGER,
            last_error         TEXT,
            finished_at_ms     INTEGER,
            outcome            TEXT,
            UNIQUE (aircraft_id, kind, record_id)
        )""",
        "CREATE INDEX outbox_due ON outbox (state, kind, next_attempt_at_ms, id)",
        "CREATE INDEX outbox_evict ON outbox (state, priority, created_at_ms, id)",
        "CREATE INDEX outbox_finished ON outbox (state, finished_at_ms)",
        """CREATE TABLE loss_ledger (
            id                  INTEGER PRIMARY KEY AUTOINCREMENT,
            occurred_at_ms      INTEGER NOT NULL,
            reason              TEXT    NOT NULL,
            kind                TEXT,
            count               INTEGER NOT NULL CHECK (count >= 0),
            first_record_id     TEXT,
            last_record_id      TEXT,
            first_created_at_ms INTEGER,
            last_created_at_ms  INTEGER,
            detail              TEXT
        )""",
        """CREATE TABLE agent_state (
            key           TEXT PRIMARY KEY,
            value         TEXT    NOT NULL,
            updated_at_ms INTEGER NOT NULL
        )""",
        """CREATE TABLE held_missions (
            mission_id     TEXT PRIMARY KEY,
            version        INTEGER NOT NULL,
            envelope       TEXT    NOT NULL,
            verified_at_ms INTEGER NOT NULL
        )""",
    ]),
    (2, "durable command records (Stage 6)", [
        """CREATE TABLE command_records (
            command_id           TEXT PRIMARY KEY,
            aircraft_id          TEXT    NOT NULL,
            mission_id           TEXT,
            command_type         TEXT,
            state                TEXT    NOT NULL CHECK (state IN ('received','validated',
                                   'accepted','executing','succeeded','failed','rejected',
                                   'expired')),
            reason               TEXT,
            expires_at           TEXT,
            authorization_sha256 TEXT,
            received_at_ms       INTEGER NOT NULL,
            updated_at_ms        INTEGER NOT NULL,
            history              TEXT    NOT NULL DEFAULT '[]'
        )""",
        "CREATE INDEX command_records_state ON command_records (state, received_at_ms)",
    ]),
]

SCHEMA_VERSION = MIGRATIONS[-1][0]


class SchemaTooNew(sqlite3.DatabaseError):
    pass


def migrate(conn: sqlite3.Connection) -> int:
    """Apply pending migrations. Returns the version found before migrating."""
    found = conn.execute("PRAGMA user_version").fetchone()[0]
    if found > SCHEMA_VERSION:
        raise SchemaTooNew(f"database schema {found} is newer than this agent ({SCHEMA_VERSION})")
    for version, _title, statements in MIGRATIONS:
        if version <= found:
            continue
        conn.execute("BEGIN IMMEDIATE")
        try:
            for sql in statements:
                conn.execute(sql)
            conn.execute(f"PRAGMA user_version = {version}")
            conn.execute("COMMIT")
        except BaseException:
            conn.execute("ROLLBACK")
            raise
    return found
