"""Status model: link state, snapshots, transitions and operational events.

Three distinct classes (see the Stage 2 architecture, section 10):

* ``StatusSnapshot``   periodic, full current state. Coalescible: a newer one supersedes
                       an older one without information loss.
* ``StateTransition``  one record per change (armed, flight mode, GPS class, ...).
                       Never coalesced.
* ``OperationalEvent`` agent/system conditions. Never coalesced.

In Stage 3 these are classified and logged locally only. Nothing is delivered anywhere.
"""

from __future__ import annotations

import uuid
from datetime import datetime
from enum import StrEnum

from pydantic import BaseModel, ConfigDict, Field

from app.domain.readings import Availability


class LinkState(StrEnum):
    CONNECTING = "connecting"  # never connected since start
    CONNECTED = "connected"
    DISCONNECTED = "disconnected"  # was connected, now lost


class FlightPhase(StrEnum):
    UNKNOWN = "unknown"
    LINK_DOWN = "link_down"
    ON_GROUND_DISARMED = "on_ground_disarmed"
    ON_GROUND_ARMED = "on_ground_armed"
    IN_AIR = "in_air"


class GpsClass(StrEnum):
    UNKNOWN = "unknown"
    NO_GPS = "no_gps"
    NO_FIX = "no_fix"
    FIX_2D = "fix_2d"
    FIX_3D = "fix_3d"
    RTK = "rtk"


class BatteryLevel(StrEnum):
    UNKNOWN = "unknown"
    OK = "ok"
    LOW = "low"
    CRITICAL = "critical"


class HealthClass(StrEnum):
    UNKNOWN = "unknown"
    OK = "ok"
    DEGRADED = "degraded"


class _Model(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid", populate_by_name=True)


class StateTransition(_Model):
    transition_id: str = Field(default_factory=lambda: str(uuid.uuid4()))
    t: datetime
    subject: str
    from_state: str
    to_state: str
    reason: str | None = None


class OperationalEvent(_Model):
    event_id: str = Field(default_factory=lambda: str(uuid.uuid4()))
    t: datetime
    level: str
    code: str
    detail: str | None = None


class StatusSnapshot(_Model):
    snapshot_seq: int
    t: datetime
    link: LinkState
    link_reason: str | None = None
    flight_phase: FlightPhase
    flight_mode: str | None = None
    landed_state: str | None = None
    gps_class: GpsClass
    battery_level: BatteryLevel
    health: HealthClass
    failing_checks: list[str] = Field(default_factory=list)
    failsafe_suspected: bool = False  # heuristic from STATUS_TEXT only; see findings doc
    stream_states: dict[str, Availability] = Field(default_factory=dict)
    clock_quality: str = "ok"
