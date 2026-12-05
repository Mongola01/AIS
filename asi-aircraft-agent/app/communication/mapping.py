"""Map Stage 3 models to the backend's device DTOs. Pure functions.

Rule: only a live ``VALUE`` reading is ever sent as a measurement. ``UNAVAILABLE``,
``STALE`` and ``DISCONNECTED`` readings become ``null`` (the backend's nullable fields,
DEVICE_API.md / V6 migration). A last-known value is never sent as current.

Telemetry record (TelemetryBatchRequest.Telemetry): ``seq``, ``t``, ``lat``, ``lng``,
``alt`` and ``altitudeReference`` are required. Without a live position and a live
altitude in one of the preferred references, **no record is produced** for that sample.
Values outside the backend's accepted range are sent as ``null`` (and counted) rather than
clipped, so one bad field does not cause the whole record to be rejected.

Field correspondences:

* ``heading``  <- heading_deg, normalised to [0, 360); values that round to 360 become 0.
* ``speed``    <- ground_speed_m_s (derived from NED velocity in Stage 3), m/s.
* ``battery``  <- battery_remaining_pct; ``voltage`` <- battery_voltage_v.
* ``tempC``    is the compute-board temperature in the backend contract. The agent does
  not measure it, and battery temperature is a different quantity, so it is ``null``.
* ``lteDbm``   no LTE modem is integrated: ``null``.
"""

from __future__ import annotations

import uuid
from dataclasses import dataclass, field
from datetime import datetime

from app.domain.readings import Availability
from app.domain.status import (BatteryLevel, LinkState, OperationalEvent, StateTransition,
                               StatusSnapshot)
from app.domain.telemetry import TelemetrySnapshot

ALTITUDE_SOURCE = {"HOME_RELATIVE": "alt_rel_home_m", "AMSL": "alt_amsl_m", "AGL": "alt_agl_m"}

# TelemetryBatchRequest.Telemetry bounds
_BOUNDS = {
    "alt": (-1000.0, 10000.0),
    "speed": (0.0, 100.0),
    "battery": (0.0, 100.0),
    "voltage": (0.0, 100.0),
}
HEADING_MAX = 359.999
EVENT_TEXT_MAX = 500
STATUS_FAILSAFE_FLAG = "failsafe_suspected_statustext"


def epoch_ms(t: datetime) -> int:
    return int(round(t.timestamp() * 1000))


def _live(snap: TelemetrySnapshot, name: str):
    reading = snap.readings.get(name)
    if reading is None or reading.state is not Availability.VALUE:
        return None
    value = reading.value
    if isinstance(value, bool):
        return value
    return value


def _number(snap: TelemetrySnapshot, name: str) -> float | None:
    value = _live(snap, name)
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return float(value)


@dataclass
class MappingStats:
    records: int = 0
    skipped_no_position: int = 0
    skipped_no_altitude: int = 0
    out_of_range_nulled: dict[str, int] = field(default_factory=dict)


class TelemetryMapper:
    """Snapshot -> telemetry record. Owns the sequence number (strictly increasing).

    ``seq`` is the sample time in epoch milliseconds, bumped by one if needed so it never
    repeats or goes backwards. The highest ``seq`` ever queued is persisted with the
    outbox (``agent_state.telemetry.last_seq``) and fed back through ``seed`` at start-up,
    so a clock that steps backwards after a reboot cannot reuse a sequence number. The
    backend de-duplicates on (aircraft, mission, seq). ``t`` always stays the measurement
    time.
    """

    def __init__(self, altitude_preference: list[str]) -> None:
        self.altitude_preference = list(altitude_preference)
        self._last_seq = -1
        self.stats = MappingStats()

    def seed(self, last_seq: int) -> None:
        """Continue after the highest sequence number used before a restart."""
        self._last_seq = max(self._last_seq, int(last_seq))

    def _bounded(self, key: str, value: float | None) -> float | None:
        if value is None:
            return None
        lo, hi = _BOUNDS[key]
        if lo <= value <= hi:
            return value
        self.stats.out_of_range_nulled[key] = self.stats.out_of_range_nulled.get(key, 0) + 1
        return None

    def to_record(self, snap: TelemetrySnapshot) -> dict | None:
        if snap.link is not LinkState.CONNECTED:
            return None
        lat, lng = _number(snap, "lat_deg"), _number(snap, "lon_deg")
        if lat is None or lng is None:
            self.stats.skipped_no_position += 1
            return None
        alt = ref = None
        for candidate in self.altitude_preference:
            value = _number(snap, ALTITUDE_SOURCE[candidate])
            lo, hi = _BOUNDS["alt"]
            if value is not None and lo <= value <= hi:
                alt, ref = value, candidate
                break
        if alt is None:
            self.stats.skipped_no_altitude += 1
            return None
        heading = _number(snap, "heading_deg")
        if heading is not None:
            heading = heading % 360.0
            if heading > HEADING_MAX:
                heading = 0.0
        t_ms = epoch_ms(snap.taken_at)
        seq = max(t_ms, self._last_seq + 1)
        self._last_seq = seq
        self.stats.records += 1
        return {
            "seq": seq,
            "t": t_ms,
            "lat": lat,
            "lng": lng,
            "alt": alt,
            "altitudeReference": ref,
            "heading": heading,
            "speed": self._bounded("speed", _number(snap, "ground_speed_m_s")),
            "battery": self._bounded("battery", _number(snap, "battery_remaining_pct")),
            "voltage": self._bounded("voltage", _number(snap, "battery_voltage_v")),
            "tempC": None,
            "lteDbm": None,
            "source": "live",
        }


def status_payload(snap: TelemetrySnapshot, status: StatusSnapshot) -> dict:
    """AircraftStatusRequest. Unknown values are null, never guessed."""
    link = {LinkState.CONNECTED: "connected",
            LinkState.DISCONNECTED: "disconnected"}.get(status.link, "unknown")
    armed = _live(snap, "armed")
    mode = _live(snap, "flight_mode")
    fix = _live(snap, "gps_fix_type")
    battery_healthy = {BatteryLevel.OK: True, BatteryLevel.LOW: False,
                       BatteryLevel.CRITICAL: False}.get(status.battery_level)
    return {
        "linkState": link,
        "armed": armed if isinstance(armed, bool) else None,
        "flightMode": str(mode)[:64] if mode is not None else None,
        "gpsFix": str(fix)[:32] if fix is not None else None,
        "batteryHealthy": battery_healthy,
        "failsafeFlags": [STATUS_FAILSAFE_FLAG] if status.failsafe_suspected else [],
    }


_TRANSITION_LEVELS = {
    ("link", "disconnected"): "warn",
    ("link", "connected"): "ok",
    ("battery_level", "low"): "warn",
    ("battery_level", "critical"): "crit",
    ("health", "degraded"): "warn",
    ("failsafe_suspected", "suspected"): "crit",
    ("armed", "armed"): "warn",
    ("gps_class", "no_fix"): "warn",
    ("gps_class", "no_gps"): "warn",
}
_EVENT_LEVELS = {"debug": "info", "info": "info", "notice": "info", "warning": "warn",
                 "error": "crit", "critical": "crit", "alert": "crit", "emergency": "crit"}
_LEVEL_RANK = {"debug": 0, "info": 1, "notice": 1, "warning": 2, "error": 3, "critical": 3,
               "alert": 3, "emergency": 3}


def _clip(text: str) -> str:
    return text if len(text) <= EVENT_TEXT_MAX else text[:EVENT_TEXT_MAX - 1] + "…"


def _uuid(value: str) -> str:
    try:
        return str(uuid.UUID(value))
    except ValueError:
        return str(uuid.uuid5(uuid.NAMESPACE_URL, f"asi-agent:{value}"))


def transition_event(t: StateTransition) -> dict:
    """TelemetryBatchRequest.OperationalEvent. The id is the transition's own UUID, so a
    retried batch can never create a second copy (backend: ON CONFLICT (id) DO NOTHING)."""
    level = _TRANSITION_LEVELS.get((t.subject, t.to_state), "info")
    text = f"{t.subject}: {t.from_state} -> {t.to_state}"
    if t.reason:
        text += f" ({t.reason})"
    return {"id": _uuid(t.transition_id), "t": epoch_ms(t.t), "level": level, "text": _clip(text)}


def operational_event(e: OperationalEvent, min_level: str) -> dict | None:
    if _LEVEL_RANK.get(e.level.lower(), 1) < _LEVEL_RANK[min_level]:
        return None
    text = e.code + (f": {e.detail}" if e.detail else "")
    return {"id": _uuid(e.event_id), "t": epoch_ms(e.t),
            "level": _EVENT_LEVELS.get(e.level.lower(), "info"), "text": _clip(text)}
