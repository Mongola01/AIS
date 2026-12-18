"""Telemetry normalisation.

Turns a native stream payload into registry fields. Rules:

* A number is accepted only if it is a finite real number inside its plausibility bounds.
  NaN, infinity, a missing attribute or an implausible value becomes UNAVAILABLE with a
  reason. Nothing is ever defaulted to zero.
* Heading is normalised to [0, 360). Yaw is normalised to [-180, 180).
* Enum-like values ("UNKNOWN") that mean "not known" are UNAVAILABLE, not a value.
* ``ground_speed_m_s`` is derived from the real NED velocity and only when both
  horizontal components are usable.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any, Callable

from app.domain.readings import Scalar
from app.domain.telemetry import FIELD_BY_NAME, FIELDS


@dataclass(frozen=True)
class NormalisedField:
    name: str
    value: Scalar | None
    reason: str | None = None  # present when value is None


def normalise_heading_deg(raw: float) -> float | None:
    """Map any finite angle to [0, 360). Returns None for NaN/inf."""
    if not _is_real_number(raw) or not math.isfinite(raw):
        return None
    result = raw % 360.0
    # float rounding can yield exactly 360.0 for tiny negative inputs
    return 0.0 if result >= 360.0 else result


def normalise_signed_angle_deg(raw: float) -> float | None:
    """Map any finite angle to [-180, 180). Returns None for NaN/inf."""
    if not _is_real_number(raw) or not math.isfinite(raw):
        return None
    return ((raw + 180.0) % 360.0) - 180.0


def _is_real_number(x: Any) -> bool:
    return isinstance(x, (int, float)) and not isinstance(x, bool)


def _num(payload: Any, attr: str, field: str,
         transform: Callable[[float], float | None] | None = None,
         integer: bool = False) -> NormalisedField:
    raw = getattr(payload, attr, None)
    if raw is None:
        return NormalisedField(field, None, "not_provided")
    if not _is_real_number(raw):
        return NormalisedField(field, None, "not_a_number")
    if math.isnan(raw):
        return NormalisedField(field, None, "nan")
    if math.isinf(raw):
        return NormalisedField(field, None, "inf")
    value = float(raw)
    if transform is not None:
        transformed = transform(value)
        if transformed is None:
            return NormalisedField(field, None, "nan")
        value = transformed
    spec = FIELD_BY_NAME[field]
    if spec.lo is not None and value < spec.lo:
        return NormalisedField(field, None, "implausible")
    if spec.hi is not None and value > spec.hi:
        return NormalisedField(field, None, "implausible")
    return NormalisedField(field, int(round(value)) if integer else value)


def _enum_name(x: Any) -> str | None:
    if x is None:
        return None
    name = getattr(x, "name", None)
    return name if isinstance(name, str) else str(x)


def _named(raw: Any, field: str, unknown_means_unavailable: bool = True) -> NormalisedField:
    name = _enum_name(raw)
    if name is None:
        return NormalisedField(field, None, "not_provided")
    if unknown_means_unavailable and name == "UNKNOWN":
        return NormalisedField(field, None, "unknown")
    return NormalisedField(field, name)


def _bool(raw: Any, field: str) -> NormalisedField:
    if isinstance(raw, bool):
        return NormalisedField(field, raw)
    return NormalisedField(field, None, "not_provided" if raw is None else "not_a_bool")


def _position(p: Any) -> list[NormalisedField]:
    return [
        _num(p, "latitude_deg", "lat_deg"),
        _num(p, "longitude_deg", "lon_deg"),
        _num(p, "absolute_altitude_m", "alt_amsl_m"),
        _num(p, "relative_altitude_m", "alt_rel_home_m"),
    ]


def _altitude(p: Any) -> list[NormalisedField]:
    # Only the terrain-based height is AGL. Other fields of this message are other references.
    return [_num(p, "altitude_terrain_m", "alt_agl_m")]


def _heading(p: Any) -> list[NormalisedField]:
    return [_num(p, "heading_deg", "heading_deg", normalise_heading_deg)]


def _attitude(p: Any) -> list[NormalisedField]:
    return [
        _num(p, "roll_deg", "roll_deg"),
        _num(p, "pitch_deg", "pitch_deg"),
        _num(p, "yaw_deg", "yaw_deg", normalise_signed_angle_deg),
    ]


def _velocity(p: Any) -> list[NormalisedField]:
    n = _num(p, "north_m_s", "vel_n_m_s")
    e = _num(p, "east_m_s", "vel_e_m_s")
    d = _num(p, "down_m_s", "vel_d_m_s")
    if n.value is not None and e.value is not None:
        gs = NormalisedField("ground_speed_m_s", math.hypot(float(n.value), float(e.value)))
    else:
        gs = NormalisedField("ground_speed_m_s", None, "derived_inputs_unavailable")
    return [n, e, d, gs]


def _battery(p: Any) -> list[NormalisedField]:
    return [
        _num(p, "remaining_percent", "battery_remaining_pct"),
        _num(p, "voltage_v", "battery_voltage_v"),
        _num(p, "current_battery_a", "battery_current_a"),
        _num(p, "temperature_degc", "battery_temp_c"),
    ]


def _gps(p: Any) -> list[NormalisedField]:
    return [
        _num(p, "num_satellites", "gps_num_satellites", integer=True),
        _named(getattr(p, "fix_type", None), "gps_fix_type", unknown_means_unavailable=False),
    ]


def _health(p: Any) -> list[NormalisedField]:
    mapping = {
        "is_gyrometer_calibration_ok": "health_gyro_ok",
        "is_accelerometer_calibration_ok": "health_accel_ok",
        "is_magnetometer_calibration_ok": "health_mag_ok",
        "is_local_position_ok": "health_local_position_ok",
        "is_global_position_ok": "health_global_position_ok",
        "is_home_position_ok": "health_home_position_ok",
        "is_armable": "health_armable",
    }
    return [_bool(getattr(p, attr, None), field) for attr, field in mapping.items()]


_HANDLERS: dict[str, Callable[[Any], list[NormalisedField]]] = {
    "position": _position,
    "altitude": _altitude,
    "heading": _heading,
    "attitude_euler": _attitude,
    "velocity_ned": _velocity,
    "battery": _battery,
    "gps_info": _gps,
    "health": _health,
    "armed": lambda p: [_bool(p, "armed")],
    "in_air": lambda p: [_bool(p, "in_air")],
    "flight_mode": lambda p: [_named(p, "flight_mode")],
    "landed_state": lambda p: [_named(p, "landed_state")],
    "health_all_ok": lambda p: [_bool(p, "health_all_ok")],
}

# Safety net: every registry stream must have a handler.
assert {f.stream for f in FIELDS} == set(_HANDLERS), "registry and normaliser are out of sync"


class Normaliser:
    def normalise(self, stream: str, payload: Any) -> list[NormalisedField]:
        handler = _HANDLERS.get(stream)
        if handler is None:
            return []
        return handler(payload)
