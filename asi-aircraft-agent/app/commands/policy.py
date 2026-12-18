"""Local safety policy, applied after signature/identity/expiry checks and before any
request reaches PX4. Every rule refuses rather than guesses: an unknown or stale vehicle
state is a rejection, never an assumption.

| command | PX4 request        | requires                                                    |
|---------|--------------------|-------------------------------------------------------------|
| loiter  | hold               | link up, fresh state, armed, in air, not landing, not in    |
|         |                    | Return mode (a failsafe return must not be overridden)      |
| rtl     | return_to_launch   | link up, fresh state, armed, in air, not landing            |
| abort   | return_to_launch   | in air: as rtl. Disarmed: no flight request; the mission is |
|         | (or none)          | dropped locally. Armed on the ground: rejected.             |

All commands are refused while the status classifier reports a suspected failsafe, while
PX4 is landing (``LAND``), or when the state is older than ``max_state_age_s``. PX4 keeps
its own checks: it can still refuse a request that this policy allowed.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime


@dataclass(frozen=True)
class VehicleState:
    at: datetime
    link_connected: bool
    armed: bool | None
    flight_mode: str | None
    in_air: bool | None
    failsafe_suspected: bool


@dataclass(frozen=True)
class Decision:
    allowed: bool
    reason: str
    action: str | None = None        # guarded flight action to request, if any
    expect_mode: str | None = None   # flight mode that confirms success


def _reject(reason: str) -> Decision:
    return Decision(False, reason)


def evaluate(command_type: str, state: VehicleState | None, now: datetime, *,
             max_state_age_s: float) -> Decision:
    if state is None or not state.link_connected:
        return _reject("px4_unavailable")
    if (now - state.at).total_seconds() > max_state_age_s:
        return _reject("vehicle_state_stale")
    if state.failsafe_suspected:
        return _reject("failsafe_active")
    if state.flight_mode == "LAND":
        return _reject("landing_in_progress")
    if state.armed is None or state.in_air is None:
        return _reject("vehicle_state_unknown")
    if command_type == "abort":
        if not state.armed:
            return Decision(True, "disarmed_mission_dropped")
        if not state.in_air:
            return _reject("armed_on_ground")
        return Decision(True, "return_to_launch", "return_to_launch", "RETURN_TO_LAUNCH")
    if command_type not in ("loiter", "rtl"):
        return _reject("unsupported_command")
    if not state.armed:
        return _reject("not_armed")
    if not state.in_air:
        return _reject("not_in_air")
    if command_type == "loiter":
        if state.flight_mode == "RETURN_TO_LAUNCH":
            return _reject("would_override_return")
        return Decision(True, "hold", "hold", "HOLD")
    return Decision(True, "return_to_launch", "return_to_launch", "RETURN_TO_LAUNCH")
