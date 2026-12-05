"""Altitude references.

The three references are kept strictly separate. There are **no conversions** between
them in the telemetry path, and AGL is never derived from REL_HOME (they are only equal
if the home point happens to be at ground level, which the agent cannot know).

Source fields were verified against PX4 v1.16.2 SIH (see docs/sih-telemetry-inventory.md):

* AMSL      MAVLink GLOBAL_POSITION_INT.alt          -> MAVSDK position().absolute_altitude_m
* REL_HOME  MAVLink GLOBAL_POSITION_INT.relative_alt -> MAVSDK position().relative_altitude_m
* AGL       MAVLink ALTITUDE.altitude_terrain        -> MAVSDK altitude().altitude_terrain_m
"""

from __future__ import annotations

from enum import StrEnum


class AltitudeReference(StrEnum):
    AMSL = "AMSL"
    REL_HOME = "REL_HOME"
    AGL = "AGL"


ALTITUDE_FIELD: dict[AltitudeReference, str] = {
    AltitudeReference.AMSL: "alt_amsl_m",
    AltitudeReference.REL_HOME: "alt_rel_home_m",
    AltitudeReference.AGL: "alt_agl_m",
}

# Plausibility bounds only (reject garbage such as 1e30). These are NOT operational
# limits: telemetry is never rejected for exceeding a mission limit, it is just data.
# Negative values are legitimate: a vehicle on the ground can sit below its home point.
PLAUSIBLE_RANGE_M: dict[AltitudeReference, tuple[float, float]] = {
    AltitudeReference.AMSL: (-500.0, 20000.0),
    AltitudeReference.REL_HOME: (-1000.0, 10000.0),
    AltitudeReference.AGL: (-1000.0, 10000.0),
}
