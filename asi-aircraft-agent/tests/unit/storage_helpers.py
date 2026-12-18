"""Temporary SQLite databases for tests (one gateway per database, closed after each test)."""

from __future__ import annotations

import shutil
import tempfile
from pathlib import Path

from app.storage.gateway import StorageGateway
from app.storage.outbox import Limits, Outbox

DEVICE = "ASI-TEST-01"
_OPEN: list[StorageGateway] = []
_DIRS: list[Path] = []


def temp_db_path() -> Path:
    d = Path(tempfile.mkdtemp(prefix="asi-agent-test-"))
    _DIRS.append(d)
    return d / "agent.sqlite3"


def open_gateway(path: Path | None = None, **kw) -> StorageGateway:
    kw.setdefault("synchronous", "NORMAL")
    gateway = StorageGateway(path or temp_db_path(), **kw)
    gateway.start()
    _OPEN.append(gateway)
    return gateway


def temp_outbox(path: Path | None = None, aircraft: str = DEVICE, *, clock_ms=None,
                disk_free_bytes=None, gateway_kw: dict | None = None, **limits) -> Outbox:
    gateway = open_gateway(path, **(gateway_kw or {}))
    kw = {}
    if clock_ms is not None:
        kw["clock_ms"] = clock_ms
    if disk_free_bytes is not None:
        kw["disk_free_bytes"] = disk_free_bytes
    return Outbox(gateway, aircraft, Limits(**limits), **kw)


def close_all() -> None:
    while _OPEN:
        _OPEN.pop().close(timeout=5)
    while _DIRS:
        shutil.rmtree(_DIRS.pop(), ignore_errors=True)
