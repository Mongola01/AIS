"""The single SQLite access path of the agent.

Design (Stage 5):

* One dedicated worker thread owns the only ``sqlite3.Connection``. It is created in that
  thread and used only there (``check_same_thread`` stays on, so any other use raises).
* Work is submitted as an *operation*: a function ``op(conn) -> result`` defined inside
  ``app.storage``. Every operation runs in its own ``BEGIN IMMEDIATE`` transaction; it is
  committed when the function returns and rolled back when it raises. Nothing outside the
  storage package receives the connection or a cursor; results are plain Python values.
* Operations are executed strictly in submission order (a serialized writer). The submit
  queue is bounded, so a stalled disk cannot grow memory without limit.
* SQLite errors are mapped to typed ``StorageError`` subclasses. ``SQLITE_BUSY/LOCKED``
  (another process holds the file) is retried a few times before ``StorageBusy``.
* Shutdown stops intake, finishes every queued operation (bounded by a timeout), then
  closes the connection in its own thread. Operations still queued after the timeout fail
  with ``StorageClosed``; their transactions never started, so nothing is half-written.
* Startup opens the file (mode 0600), sets pragmas (WAL, ``synchronous``, busy timeout),
  checks integrity, applies migrations, and on corruption either fails or moves the file
  aside and starts a fresh database (``on_corruption``).
"""

from __future__ import annotations

import asyncio
import concurrent.futures
import os
import queue
import sqlite3
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, TypeVar

from app.core.logging import get_logger
from app.storage.schema import SCHEMA_VERSION, migrate

log = get_logger("storage.gateway")

T = TypeVar("T")
Operation = Callable[[sqlite3.Connection], T]

_SQLITE_BUSY, _SQLITE_LOCKED, _SQLITE_CORRUPT, _SQLITE_FULL, _SQLITE_NOTADB = 5, 6, 11, 13, 26
_SQLITE_IOERR, _SQLITE_CANTOPEN, _SQLITE_READONLY = 10, 14, 8


class StorageError(Exception):
    code = "storage_error"


class StorageClosed(StorageError):
    code = "closed"


class StorageOverloaded(StorageError):
    code = "overloaded"


class StorageBusy(StorageError):
    code = "busy"


class StorageFull(StorageError):
    code = "disk_full"


class StorageCorrupt(StorageError):
    code = "corrupt"


class StorageIOError(StorageError):
    code = "io_error"


def classify(exc: BaseException) -> StorageError | None:
    """Map a sqlite3 exception to a StorageError (None: not a database error)."""
    if not isinstance(exc, sqlite3.Error):
        return None
    code = getattr(exc, "sqlite_errorcode", None)
    primary = code & 0xFF if isinstance(code, int) else None
    text = str(exc).lower()
    if primary in (_SQLITE_BUSY, _SQLITE_LOCKED) or "locked" in text or "busy" in text:
        return StorageBusy(str(exc))
    if primary == _SQLITE_FULL or "disk is full" in text or "database or disk is full" in text:
        return StorageFull(str(exc))
    if primary in (_SQLITE_CORRUPT, _SQLITE_NOTADB) or "malformed" in text \
            or "not a database" in text:
        return StorageCorrupt(str(exc))
    if primary in (_SQLITE_IOERR, _SQLITE_CANTOPEN, _SQLITE_READONLY) or "disk i/o" in text \
            or "unable to open" in text or "readonly" in text:
        return StorageIOError(str(exc))
    return StorageError(f"{type(exc).__name__}: {exc}")


@dataclass
class StartupReport:
    path: str
    created: bool = False
    schema_from: int = 0
    schema_to: int = SCHEMA_VERSION
    integrity: str = "skipped"
    quarantined_to: str | None = None
    notes: list[str] = field(default_factory=list)


@dataclass
class GatewayStats:
    operations: int = 0
    failures: int = 0
    rollbacks: int = 0
    busy_retries: int = 0
    max_queue_depth: int = 0


_STOP = object()


class StorageGateway:
    def __init__(self, path: Path, *, synchronous: str = "FULL", busy_timeout_ms: int = 5000,
                 queue_max: int = 10_000, busy_retries: int = 3, integrity_check: str = "quick",
                 on_corruption: str = "quarantine") -> None:
        if synchronous not in ("FULL", "NORMAL", "EXTRA"):
            raise ValueError("synchronous must be FULL, NORMAL or EXTRA")
        self.path = Path(path)
        self._synchronous = synchronous
        self._busy_timeout_ms = busy_timeout_ms
        self._busy_retries = busy_retries
        self._integrity = integrity_check
        self._on_corruption = on_corruption
        self._queue: queue.Queue[Any] = queue.Queue(maxsize=queue_max)
        self._thread: threading.Thread | None = None
        self._accepting = False
        self._lock = threading.Lock()
        self._conn: sqlite3.Connection | None = None
        self.owner_thread_id: int | None = None
        self.stats = GatewayStats()
        self.report: StartupReport | None = None

    # ---- lifecycle -------------------------------------------------------------------
    def start(self, timeout: float = 30.0) -> StartupReport:
        """Start the worker and open the database (blocking). Raises StorageError."""
        if self._thread is not None:
            raise StorageError("gateway already started")
        ready: concurrent.futures.Future[StartupReport] = concurrent.futures.Future()
        self._thread = threading.Thread(target=self._worker, args=(ready,),
                                        name="asi-storage", daemon=True)
        self._thread.start()
        try:
            report = ready.result(timeout=timeout)
        except concurrent.futures.TimeoutError:
            raise StorageError("database did not open in time") from None
        with self._lock:
            self._accepting = True
        self.report = report
        return report

    def close(self, timeout: float = 5.0) -> bool:
        """Stop intake, finish queued operations, close. True if everything finished."""
        with self._lock:
            if self._thread is None:
                return True
            self._accepting = False
        deadline = time.monotonic() + timeout
        while True:
            try:
                self._queue.put(_STOP, timeout=0.05)
                break
            except queue.Full:
                if time.monotonic() >= deadline:
                    break
        self._thread.join(max(0.0, deadline - time.monotonic()))
        finished = not self._thread.is_alive()
        if not finished:
            log.error("storage.close_timeout", pending=self._queue.qsize())
        # Anything left was never started: fail it explicitly.
        abandoned = 0
        while True:
            try:
                item = self._queue.get_nowait()
            except queue.Empty:
                break
            if item is not _STOP:
                _, future = item
                if future.set_running_or_notify_cancel():
                    future.set_exception(StorageClosed("storage closed before the operation ran"))
                abandoned += 1
        if abandoned:
            log.warning("storage.operations_abandoned", count=abandoned)
        self._thread = None if finished else self._thread
        return finished and abandoned == 0

    @property
    def running(self) -> bool:
        return self._accepting

    # ---- submission ------------------------------------------------------------------
    def submit(self, op: Operation[T]) -> concurrent.futures.Future[T]:
        """Queue an operation (thread-safe, never blocks)."""
        future: concurrent.futures.Future[T] = concurrent.futures.Future()
        with self._lock:
            if not self._accepting:
                raise StorageClosed("storage is not running")
            try:
                self._queue.put_nowait((op, future))
            except queue.Full:
                raise StorageOverloaded("storage queue is full") from None
            depth = self._queue.qsize()
            if depth > self.stats.max_queue_depth:
                self.stats.max_queue_depth = depth
        return future

    async def call(self, op: Operation[T]) -> T:
        """Run an operation from asyncio code. Cancelling the awaiter does not cancel an
        operation that already started; it still commits or rolls back as a whole."""
        return await asyncio.wrap_future(self.submit(op))

    def call_blocking(self, op: Operation[T], timeout: float = 30.0) -> T:
        """For startup/shutdown code outside a running event loop only."""
        return self.submit(op).result(timeout=timeout)

    # ---- worker thread ---------------------------------------------------------------
    def _worker(self, ready: concurrent.futures.Future[StartupReport]) -> None:
        try:
            report = self._open()
        except BaseException as exc:  # noqa: BLE001 - reported to start()
            ready.set_exception(exc if isinstance(exc, StorageError)
                                else classify(exc) or StorageError(repr(exc)))
            return
        ready.set_result(report)
        try:
            while True:
                item = self._queue.get()
                if item is _STOP:
                    break
                op, future = item
                if not future.set_running_or_notify_cancel():
                    continue
                try:
                    future.set_result(self._execute(op))
                except BaseException as exc:  # noqa: BLE001 - delivered to the caller
                    future.set_exception(exc)
        finally:
            conn, self._conn = self._conn, None
            if conn is not None:
                try:
                    conn.execute("PRAGMA wal_checkpoint(PASSIVE)")
                except sqlite3.Error:
                    pass
                conn.close()

    def _execute(self, op: Operation[T]) -> T:
        conn = self._conn
        assert conn is not None
        self.stats.operations += 1
        attempt = 0
        while True:
            try:
                conn.execute("BEGIN IMMEDIATE")
                result = op(conn)
                conn.execute("COMMIT")
                return result
            except BaseException as exc:
                if conn.in_transaction:
                    self.stats.rollbacks += 1
                    try:
                        conn.execute("ROLLBACK")
                    except sqlite3.Error as rollback_exc:
                        log.error("storage.rollback_failed", error=str(rollback_exc))
                mapped = classify(exc)
                if isinstance(mapped, StorageBusy) and attempt < self._busy_retries:
                    attempt += 1
                    self.stats.busy_retries += 1
                    time.sleep(min(0.05 * 2 ** attempt, 1.0))
                    continue
                self.stats.failures += 1
                if mapped is not None:
                    raise mapped from exc
                raise

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.path, isolation_level=None, check_same_thread=True,
                               timeout=self._busy_timeout_ms / 1000)
        conn.execute(f"PRAGMA busy_timeout = {int(self._busy_timeout_ms)}")
        mode = conn.execute("PRAGMA journal_mode = WAL").fetchone()[0]
        if str(mode).lower() != "wal":
            log.warning("storage.wal_unavailable", journal_mode=mode)
        conn.execute(f"PRAGMA synchronous = {self._synchronous}")
        conn.execute("PRAGMA foreign_keys = ON")
        conn.execute("PRAGMA temp_store = MEMORY")
        return conn

    def _check(self, conn: sqlite3.Connection) -> str:
        if self._integrity == "off":
            return "skipped"
        pragma = "quick_check" if self._integrity == "quick" else "integrity_check"
        rows = conn.execute(f"PRAGMA {pragma}").fetchall()
        result = "; ".join(str(r[0]) for r in rows[:5])
        if result != "ok":
            raise StorageCorrupt(f"{pragma}: {result}")
        return "ok"

    def _open(self) -> StartupReport:
        self.owner_thread_id = threading.get_ident()
        report = StartupReport(path=str(self.path))
        self.path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        if not self.path.exists():
            fd = os.open(self.path, os.O_CREAT | os.O_WRONLY, 0o600)
            os.close(fd)
            report.created = True
        elif self.path.stat().st_mode & 0o077:
            log.warning("storage.file_permissions", path=str(self.path), hint="chmod 600")
        conn = None
        try:
            conn = self._connect()
            report.integrity = self._check(conn)
        except BaseException as exc:
            if conn is not None:
                conn.close()
            mapped = exc if isinstance(exc, StorageError) else classify(exc)
            if not isinstance(mapped, StorageCorrupt):
                if mapped is None or mapped is exc:
                    raise
                raise mapped from exc
            if self._on_corruption != "quarantine":
                raise mapped from exc
            target = self._quarantine()
            report.quarantined_to = str(target)
            report.notes.append(f"corrupt database moved to {target}: {mapped}")
            log.error("storage.corrupt_quarantined", moved_to=str(target), error=str(mapped))
            fd = os.open(self.path, os.O_CREAT | os.O_WRONLY, 0o600)
            os.close(fd)
            report.created = True
            conn = self._connect()
            report.integrity = self._check(conn)
        try:
            report.schema_from = migrate(conn)
        except BaseException:
            conn.close()
            raise
        self._conn = conn
        report.schema_to = SCHEMA_VERSION
        return report

    def _quarantine(self) -> Path:
        stamp = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())
        target = self.path.with_name(f"{self.path.name}.corrupt-{stamp}")
        for suffix in ("", "-wal", "-shm"):
            src = Path(str(self.path) + suffix)
            if src.exists():
                os.replace(src, Path(str(target) + suffix))
        return target
