"""Health summary from the per-check health readings."""

from __future__ import annotations

from app.domain.readings import Availability, Reading
from app.domain.status import HealthClass

_CHECKS = (
    "health_gyro_ok", "health_accel_ok", "health_mag_ok", "health_local_position_ok",
    "health_global_position_ok", "health_home_position_ok", "health_armable",
)


def summarise_health(readings: dict[str, Reading]) -> tuple[HealthClass, list[str]]:
    """OK if every check is a real True; DEGRADED lists the checks that are a real False.

    UNKNOWN if no check has a live value at all. Checks that are unavailable/stale are
    not counted as failures (they are not known to have failed).
    """
    known = {name: readings[name] for name in _CHECKS if name in readings
             and readings[name].state is Availability.VALUE}
    if not known:
        return HealthClass.UNKNOWN, []
    failing = [name for name, r in known.items() if r.value is False]
    if failing:
        return HealthClass.DEGRADED, failing
    if len(known) == len(_CHECKS):
        return HealthClass.OK, []
    return HealthClass.UNKNOWN, []
