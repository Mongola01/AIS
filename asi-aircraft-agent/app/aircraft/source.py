"""Telemetry source abstraction.

A source turns an aircraft connection into a stream of events. The application depends
only on this protocol, so the real MAVSDK adapter and the test mock are interchangeable.
Payloads are the source's native decoded objects; ``Normaliser`` reads them by attribute.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from typing import Any, AsyncIterator, Protocol


@dataclass(frozen=True)
class LinkReport:
    """The SDK's own connection state (heartbeat based) changed or was re-confirmed."""

    connected: bool
    at_mono: float
    at_utc: datetime


@dataclass(frozen=True)
class StreamSample:
    """One decoded message from a telemetry stream."""

    stream: str
    payload: Any
    at_mono: float
    at_utc: datetime


@dataclass(frozen=True)
class StatusTextReport:
    """A STATUS_TEXT message from the autopilot (severity is the MAVSDK enum name)."""

    severity: str
    text: str
    at_mono: float
    at_utc: datetime


@dataclass(frozen=True)
class SourceNotice:
    """Something the source itself wants recorded (rate request failed, queue overflow...)."""

    level: str
    code: str
    detail: str
    at_utc: datetime


SourceEvent = LinkReport | StreamSample | StatusTextReport | SourceNotice


class AircraftTelemetrySource(Protocol):
    name: str

    def events(self) -> AsyncIterator[SourceEvent]:
        """Yield events until closed. Reconnection is the source's responsibility."""
        ...

    async def close(self) -> None:
        """Stop producing events and release the connection. Idempotent."""
        ...
