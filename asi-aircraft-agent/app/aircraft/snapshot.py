"""Snapshot store: latest sample per field, and the logic that decides each reading's state.

For every field, at snapshot time:

1. link DISCONNECTED          -> DISCONNECTED (last real value kept, labelled with its age)
2. never received             -> UNAVAILABLE ("never_received")
3. stream silent too long     -> STALE (last real value + age)
4. latest sample unusable     -> UNAVAILABLE (reason from the normaliser, e.g. "nan")
5. otherwise                  -> VALUE

Staleness is per stream: ``stale_factor`` times the larger of the expected period and the
observed period. An expected rate of 0 disables time-based staleness for a stream.
Ages use the monotonic clock only.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime

from app.aircraft.normaliser import NormalisedField
from app.core.clock import Clock
from app.domain.readings import Reading, Scalar
from app.domain.status import LinkState
from app.domain.telemetry import FIELDS, TelemetrySnapshot


@dataclass
class _Latest:
    value: Scalar | None  # None means the latest sample was unusable
    reason: str | None
    at_mono: float
    at_utc: datetime


@dataclass
class _LastReal:
    value: Scalar
    at_mono: float
    at_utc: datetime


class SnapshotStore:
    def __init__(self, aircraft_id: str, clock: Clock, expected_rate_hz: dict[str, float],
                 stale_factor: float = 2.5) -> None:
        self._aircraft_id = aircraft_id
        self._clock = clock
        self._expected = dict(expected_rate_hz)
        self._factor = stale_factor
        self._latest: dict[str, _Latest] = {}
        self._last_real: dict[str, _LastReal] = {}
        self._stream_last: dict[str, float] = {}
        self._stream_period: dict[str, float] = {}  # EWMA of observed inter-arrival time

    def note_stream(self, stream: str, at_mono: float) -> None:
        prev = self._stream_last.get(stream)
        if prev is not None and at_mono > prev:
            dt = at_mono - prev
            old = self._stream_period.get(stream)
            self._stream_period[stream] = dt if old is None else 0.8 * old + 0.2 * dt
        self._stream_last[stream] = at_mono

    def update(self, nf: NormalisedField, at_mono: float, at_utc: datetime) -> None:
        self._latest[nf.name] = _Latest(nf.value, nf.reason, at_mono, at_utc)
        if nf.value is not None:
            self._last_real[nf.name] = _LastReal(nf.value, at_mono, at_utc)

    def stale_after_s(self, stream: str) -> float | None:
        rate = self._expected.get(stream)
        if rate is None or rate <= 0:
            return None
        period = max(1.0 / rate, self._stream_period.get(stream, 0.0))
        return self._factor * period

    def build(self, link: LinkState) -> TelemetrySnapshot:
        now = self._clock.monotonic()
        readings: dict[str, Reading] = {}
        for spec in FIELDS:
            readings[spec.name] = self._reading(spec.name, spec.stream, link, now)
        return TelemetrySnapshot(
            aircraft_id=self._aircraft_id,
            taken_at=self._clock.utc_now(),
            link=link,
            clock_quality=str(self._clock.quality()),
            readings=readings,
        )

    def _reading(self, field: str, stream: str, link: LinkState, now: float) -> Reading:
        real = self._last_real.get(field)
        real_age = (now - real.at_mono) if real else None
        if link is LinkState.DISCONNECTED:
            return Reading.disconnected(real.value if real else None,
                                        real.at_utc if real else None, real_age)
        latest = self._latest.get(field)
        if latest is None:
            return Reading.unavailable("never_received")
        threshold = self.stale_after_s(stream)
        # Staleness is measured from the stream's latest message, so one NaN field does not
        # make a healthy stream look stale.
        stream_age = now - self._stream_last.get(stream, latest.at_mono)
        if threshold is not None and stream_age > threshold:
            return Reading.stale(real.value if real else None,
                                 real.at_utc if real else None, real_age if real_age is not None
                                 else stream_age)
        if latest.value is None:
            return Reading.unavailable(latest.reason or "unavailable", latest.at_utc,
                                       now - latest.at_mono)
        return Reading.real(latest.value, latest.at_utc, now - latest.at_mono)
