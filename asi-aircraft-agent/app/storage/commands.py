"""Durable command records (Stage 6). Every command id ever received is recorded once, so a
re-delivered or replayed command is never processed twice, and a restart never re-executes.

A transition to a final state and the acknowledgement for the backend (outbox kind
``command_ack``) are written in the same transaction: either both exist or neither.

Allowed transitions::

    received  -> validated | rejected | expired
    validated -> accepted  | rejected
    accepted  -> executing | rejected
    executing -> succeeded | failed

``succeeded``, ``failed``, ``rejected`` and ``expired`` are final and immutable.
"""

from __future__ import annotations

import json
import sqlite3
from dataclasses import dataclass

from app.storage.gateway import StorageError, StorageGateway
from app.storage.outbox import OutboxItem, insert_item, now_ms

FINAL = frozenset({"succeeded", "failed", "rejected", "expired"})
TRANSITIONS = {
    "received": {"validated", "rejected", "expired"},
    "validated": {"accepted", "rejected"},
    "accepted": {"executing", "rejected"},
    "executing": {"succeeded", "failed"},
}


class InvalidTransition(StorageError):
    code = "invalid_transition"


@dataclass(frozen=True)
class CommandRecord:
    command_id: str
    mission_id: str | None
    command_type: str | None
    state: str
    reason: str | None
    history: list


class CommandStore:
    def __init__(self, gateway: StorageGateway, aircraft_id: str, *, clock_ms=now_ms) -> None:
        self.gateway = gateway
        self.aircraft_id = aircraft_id
        self._now = clock_ms

    async def receive(self, command_id: str, *, mission_id: str | None, command_type: str | None,
                      expires_at: str | None, authorization_sha256: str | None) -> str | None:
        """Record a newly delivered command. Returns None if it is new, otherwise the state
        of the existing record (a duplicate delivery or a replay)."""
        at, aircraft = self._now(), self.aircraft_id

        def op(conn: sqlite3.Connection) -> str | None:
            row = conn.execute("SELECT state FROM command_records WHERE command_id=?",
                               (command_id,)).fetchone()
            if row is not None:
                return row[0]
            conn.execute(
                "INSERT INTO command_records (command_id, aircraft_id, mission_id, command_type,"
                " state, expires_at, authorization_sha256, received_at_ms, updated_at_ms, history)"
                " VALUES (?,?,?,?, 'received', ?,?,?,?,?)",
                (command_id, aircraft, mission_id, command_type, expires_at, authorization_sha256,
                 at, at, json.dumps([["received", at, None]])))
            return None

        return await self.gateway.call(op)

    async def transition(self, command_id: str, state: str, reason: str | None = None, *,
                         ack: OutboxItem | None = None) -> None:
        at, aircraft = self._now(), self.aircraft_id
        reason = reason[:64] if reason else None

        def op(conn: sqlite3.Connection) -> None:
            row = conn.execute("SELECT state, history FROM command_records WHERE command_id=?",
                               (command_id,)).fetchone()
            if row is None:
                raise InvalidTransition(f"unknown command {command_id}")
            current, history = row
            if state not in TRANSITIONS.get(current, set()):
                raise InvalidTransition(f"{current} -> {state} is not allowed")
            entries = json.loads(history) + [[state, at, reason]]
            conn.execute("UPDATE command_records SET state=?, reason=COALESCE(?, reason),"
                         " updated_at_ms=?, history=? WHERE command_id=?",
                         (state, reason, at, json.dumps(entries), command_id))
            if ack is not None:
                insert_item(conn, aircraft, ack, at)

        await self.gateway.call(op)

    async def get(self, command_id: str) -> CommandRecord | None:
        def op(conn: sqlite3.Connection) -> CommandRecord | None:
            row = conn.execute("SELECT command_id, mission_id, command_type, state, reason, history"
                               " FROM command_records WHERE command_id=?", (command_id,)).fetchone()
            return None if row is None else CommandRecord(*row[:5], json.loads(row[5]))

        return await self.gateway.call(op)

    def unfinished_blocking(self) -> list[CommandRecord]:
        marks = ",".join("?" * len(FINAL))

        def op(conn: sqlite3.Connection) -> list[CommandRecord]:
            rows = conn.execute(
                "SELECT command_id, mission_id, command_type, state, reason, history FROM"
                f" command_records WHERE state NOT IN ({marks}) ORDER BY received_at_ms",
                tuple(FINAL)).fetchall()
            return [CommandRecord(*r[:5], json.loads(r[5])) for r in rows]

        return self.gateway.call_blocking(op)

    def finish_blocking(self, command_id: str, state: str, reason: str,
                        ack: OutboxItem) -> None:
        """Start-up recovery: force an unfinished record to a final state (no re-execution)."""
        at, aircraft = self._now(), self.aircraft_id

        def op(conn: sqlite3.Connection) -> None:
            history = conn.execute("SELECT history FROM command_records WHERE command_id=?",
                                   (command_id,)).fetchone()[0]
            entries = json.loads(history) + [[state, at, reason]]
            conn.execute("UPDATE command_records SET state=?, reason=?, updated_at_ms=?,"
                         " history=? WHERE command_id=?",
                         (state, reason[:64], at, json.dumps(entries), command_id))
            insert_item(conn, aircraft, ack, at)

        self.gateway.call_blocking(op)

    async def purge_finished(self, older_than_ms: int) -> int:
        marks = ",".join("?" * len(FINAL))
        return await self.gateway.call(lambda conn: conn.execute(
            f"DELETE FROM command_records WHERE state IN ({marks}) AND updated_at_ms < ?",
            (*FINAL, older_than_ms)).rowcount)
