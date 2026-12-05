"""Time handling.

* Wall-clock timestamps are timezone-aware UTC and are used only to label data.
* Ages and timeouts always use the monotonic clock, so a wall-clock jump (NTP step,
  manual change, offboard RTC fix) can never make a reading look fresher or older.
* A wall-clock jump is detected by comparing how far the wall clock and the monotonic
  clock have moved apart, and is reported through ``quality()``.
"""

from __future__ import annotations

import time
from datetime import datetime, timezone
from enum import StrEnum
from typing import Protocol


class ClockQuality(StrEnum):
    OK = "ok"
    JUMPED = "jumped"  # the wall clock stepped since start; timestamps may be inconsistent


class Clock(Protocol):
    def utc_now(self) -> datetime: ...
    def monotonic(self) -> float: ...
    def quality(self) -> ClockQuality: ...


class _OffsetQuality:
    """Shared jump detection: wall - monotonic must stay (nearly) constant."""

    def __init__(self, jump_threshold_s: float) -> None:
        self._threshold = jump_threshold_s
        self._base_offset: float | None = None
        self._jumped = False

    def _wall_epoch(self) -> float:
        raise NotImplementedError

    def monotonic(self) -> float:
        raise NotImplementedError

    def quality(self) -> ClockQuality:
        offset = self._wall_epoch() - self.monotonic()
        if self._base_offset is None:
            self._base_offset = offset
        elif abs(offset - self._base_offset) > self._threshold:
            self._jumped = True
            self._base_offset = offset  # rebase so one jump is not re-detected forever
        return ClockQuality.JUMPED if self._jumped else ClockQuality.OK


class SystemClock(_OffsetQuality):
    def __init__(self, jump_threshold_s: float = 1.0) -> None:
        super().__init__(jump_threshold_s)
        self.quality()  # establish the baseline at construction

    def _wall_epoch(self) -> float:
        return time.time()

    def utc_now(self) -> datetime:
        return datetime.now(timezone.utc)

    def monotonic(self) -> float:
        return time.monotonic()


class ManualClock(_OffsetQuality):
    """Deterministic clock for tests: time only moves when told to."""

    def __init__(self, start_utc: datetime | None = None, start_mono: float = 1000.0,
                 jump_threshold_s: float = 1.0) -> None:
        super().__init__(jump_threshold_s)
        self._wall = (start_utc or datetime(2026, 1, 1, tzinfo=timezone.utc)).timestamp()
        self._mono = start_mono
        self.quality()

    def _wall_epoch(self) -> float:
        return self._wall

    def utc_now(self) -> datetime:
        return datetime.fromtimestamp(self._wall, tz=timezone.utc)

    def monotonic(self) -> float:
        return self._mono

    def advance(self, seconds: float) -> None:
        """Normal passage of time: wall and monotonic move together."""
        self._wall += seconds
        self._mono += seconds

    def jump_wall(self, seconds: float) -> None:
        """Step the wall clock only (as an NTP correction would)."""
        self._wall += seconds
