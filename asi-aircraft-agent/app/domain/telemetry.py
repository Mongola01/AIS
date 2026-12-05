"""Telemetry field registry and the aircraft snapshot model.

The registry is the single list of fields the agent knows about. Every field belongs to
one MAVSDK stream, so freshness (and therefore STALE) is decided per stream.

Field provenance was checked against a running PX4 v1.16.2 SIH instance; see
``docs/sih-telemetry-inventory.md``. ``ground_speed_m_s`` is the one *derived* field: it is
``hypot(north, east)`` of the real NED velocity, computed only when both components are
real numbers.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime

from pydantic import BaseModel, ConfigDict

from app.domain.altitude import ALTITUDE_FIELD, PLAUSIBLE_RANGE_M, AltitudeReference
from app.domain.readings import Reading
from app.domain.status import LinkState


@dataclass(frozen=True)
class FieldSpec:
    name: str
    stream: str
    unit: str = ""
    lo: float | None = None  # plausibility bounds, numeric fields only
    hi: float | None = None


def _alt(ref: AltitudeReference, stream: str) -> FieldSpec:
    lo, hi = PLAUSIBLE_RANGE_M[ref]
    return FieldSpec(ALTITUDE_FIELD[ref], stream, "m", lo, hi)


FIELDS: tuple[FieldSpec, ...] = (
    # position stream (GLOBAL_POSITION_INT)
    FieldSpec("lat_deg", "position", "deg", -90.0, 90.0),
    FieldSpec("lon_deg", "position", "deg", -180.0, 180.0),
    _alt(AltitudeReference.AMSL, "position"),
    _alt(AltitudeReference.REL_HOME, "position"),
    # altitude stream (ALTITUDE): terrain-based height, the only AGL source
    _alt(AltitudeReference.AGL, "altitude"),
    FieldSpec("heading_deg", "heading", "deg", 0.0, 360.0),
    FieldSpec("roll_deg", "attitude_euler", "deg", -180.0, 180.0),
    FieldSpec("pitch_deg", "attitude_euler", "deg", -180.0, 180.0),
    FieldSpec("yaw_deg", "attitude_euler", "deg", -180.0, 180.0),
    FieldSpec("vel_n_m_s", "velocity_ned", "m/s", -500.0, 500.0),
    FieldSpec("vel_e_m_s", "velocity_ned", "m/s", -500.0, 500.0),
    FieldSpec("vel_d_m_s", "velocity_ned", "m/s", -500.0, 500.0),
    FieldSpec("ground_speed_m_s", "velocity_ned", "m/s", 0.0, 500.0),  # derived
    FieldSpec("battery_remaining_pct", "battery", "%", 0.0, 100.0),
    FieldSpec("battery_voltage_v", "battery", "V", 0.0, 100.0),
    FieldSpec("battery_current_a", "battery", "A", -1000.0, 1000.0),
    FieldSpec("battery_temp_c", "battery", "degC", -100.0, 300.0),
    FieldSpec("gps_num_satellites", "gps_info", "", 0.0, 100.0),
    FieldSpec("gps_fix_type", "gps_info"),
    FieldSpec("armed", "armed"),
    FieldSpec("flight_mode", "flight_mode"),
    FieldSpec("landed_state", "landed_state"),
    FieldSpec("in_air", "in_air"),
    FieldSpec("health_gyro_ok", "health"),
    FieldSpec("health_accel_ok", "health"),
    FieldSpec("health_mag_ok", "health"),
    FieldSpec("health_local_position_ok", "health"),
    FieldSpec("health_global_position_ok", "health"),
    FieldSpec("health_home_position_ok", "health"),
    FieldSpec("health_armable", "health"),
    FieldSpec("health_all_ok", "health_all_ok"),
)

FIELD_BY_NAME: dict[str, FieldSpec] = {f.name: f for f in FIELDS}

# Streams the agent consumes (status_text is handled as an event, not a reading).
STREAMS: tuple[str, ...] = tuple(dict.fromkeys(f.stream for f in FIELDS))


class TelemetrySnapshot(BaseModel):
    """All known fields at one instant. Every field is present, in one of four states."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    aircraft_id: str
    taken_at: datetime
    link: LinkState
    clock_quality: str
    readings: dict[str, Reading]

    def value(self, name: str):
        """Live value of a field, or None unless the reading is a real VALUE."""
        return self.readings[name].value
