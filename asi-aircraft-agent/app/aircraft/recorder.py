"""Optional local JSONL recorder (debugging aid).

Appends one JSON object per line and flushes each line. This is **not** a delivery queue:
it has no retry or delivery state, and in Stage 3 nothing reads it back. When a file
exceeds ``max_bytes`` it is rotated to ``<name>.1`` (one backup).
"""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import IO

from pydantic import BaseModel


class JsonlRecorder:
    def __init__(self, path: Path, max_bytes: int) -> None:
        self._path = Path(path)
        self._max_bytes = max_bytes
        self._path.parent.mkdir(parents=True, exist_ok=True)
        self._fh: IO[str] | None = open(self._path, "a", encoding="utf-8")

    def write(self, kind: str, obj: BaseModel) -> None:
        if self._fh is None:
            return
        line = json.dumps({"kind": kind, "data": obj.model_dump(mode="json")},
                          separators=(",", ":"))
        self._fh.write(line + "\n")
        self._fh.flush()
        if self._fh.tell() > self._max_bytes:
            self._rotate()

    def _rotate(self) -> None:
        assert self._fh is not None
        self._fh.close()
        os.replace(self._path, self._path.with_name(self._path.name + ".1"))
        self._fh = open(self._path, "a", encoding="utf-8")

    def close(self) -> None:
        if self._fh is not None:
            self._fh.flush()
            self._fh.close()
            self._fh = None
