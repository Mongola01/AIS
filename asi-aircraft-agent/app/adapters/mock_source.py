"""MOCK telemetry source: for automated tests only.

This is not a simulator and produces nothing by itself. Tests push exactly the events they
want to exercise (link reports, stream payloads, status text). It is never selected by
configuration; the application only uses it when a test injects it explicitly.
"""

from __future__ import annotations

import asyncio
from typing import Any, AsyncIterator

from app.aircraft.source import (LinkReport, SourceEvent, SourceNotice, StatusTextReport,
                                 StreamSample)
from app.core.clock import Clock

_CLOSED = object()


class MockSource:
    name = "mock"

    def __init__(self, clock: Clock) -> None:
        self._clock = clock
        self._queue: asyncio.Queue[Any] = asyncio.Queue()
        self.closed = False

    # ---- helpers for tests -----------------------------------------------------------
    def push(self, event: SourceEvent) -> None:
        self._queue.put_nowait(event)

    def link(self, connected: bool) -> None:
        self.push(LinkReport(connected, self._clock.monotonic(), self._clock.utc_now()))

    def stream(self, stream: str, payload: Any) -> None:
        self.push(StreamSample(stream, payload, self._clock.monotonic(), self._clock.utc_now()))

    def status_text(self, severity: str, text: str) -> None:
        self.push(StatusTextReport(severity, text, self._clock.monotonic(), self._clock.utc_now()))

    def notice(self, level: str, code: str, detail: str) -> None:
        self.push(SourceNotice(level, code, detail, self._clock.utc_now()))

    # ---- protocol --------------------------------------------------------------------
    async def events(self) -> AsyncIterator[SourceEvent]:
        while True:
            event = await self._queue.get()
            if event is _CLOSED:
                return
            yield event

    async def close(self) -> None:
        if not self.closed:
            self.closed = True
            self._queue.put_nowait(_CLOSED)
