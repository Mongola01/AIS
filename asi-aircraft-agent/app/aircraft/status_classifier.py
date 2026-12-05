"""Aircraft status classification and state-transition detection.

Turns a ``TelemetrySnapshot`` into a ``StatusSnapshot`` and emits one ``StateTransition``
per change of: armed, flight mode, landed state, GPS class, battery level, health, and the
failsafe hint. Link transitions are emitted by the link monitor path, not here.

Transitions compare against the last **known** value, so passing through "unknown" (for
example during a link outage) neither hides a real change nor invents one.

The failsafe hint is a heuristic: MAVSDK exposes no authoritative failsafe flag, so it is
set from STATUS_TEXT messages containing "failsafe" at WARNING severity or above and
cleared by messages containing "regained", "cleared" or "deactivated".
"""

from __future__ import annotations

from app.aircraft.health import summarise_health
from app.core.clock import Clock
from app.domain.readings import Availability
from app.domain.status import (BatteryLevel, FlightPhase, GpsClass, HealthClass, LinkState,
                               StateTransition, StatusSnapshot)
from app.domain.telemetry import FIELD_BY_NAME, STREAMS, TelemetrySnapshot

_SEVERE = {"WARNING", "ERROR", "CRITICAL", "ALERT", "EMERGENCY"}
_GPS_BY_FIX = {
    "NO_GPS": GpsClass.NO_GPS,
    "NO_FIX": GpsClass.NO_FIX,
    "FIX_2D": GpsClass.FIX_2D,
    "FIX_3D": GpsClass.FIX_3D,
    "FIX_DGPS": GpsClass.FIX_3D,
    "RTK_FLOAT": GpsClass.RTK,
    "RTK_FIXED": GpsClass.RTK,
}


class StatusClassifier:
    def __init__(self, clock: Clock, battery_low_pct: float = 25.0,
                 battery_critical_pct: float = 10.0) -> None:
        self._clock = clock
        self._low = battery_low_pct
        self._critical = battery_critical_pct
        self._seq = 0
        self._last_known: dict[str, str] = {}
        self._failsafe_suspected = False

    # ---- status text (failsafe hint) -------------------------------------------------
    def note_status_text(self, severity: str, text: str) -> None:
        lowered = text.lower()
        if "failsafe" not in lowered:
            return
        if any(w in lowered for w in ("regained", "cleared", "deactivated")):
            self._failsafe_suspected = False
        elif severity in _SEVERE:
            self._failsafe_suspected = True

    # ---- classification --------------------------------------------------------------
    def classify(self, snap: TelemetrySnapshot,
                 link_reason: str | None = None) -> tuple[StatusSnapshot, list[StateTransition]]:
        r = snap.readings

        def live(name: str):
            return r[name].value if r[name].state is Availability.VALUE else None

        armed = live("armed")
        in_air = live("in_air")
        flight_mode = live("flight_mode")
        landed_state = live("landed_state")
        phase = self._phase(snap.link, armed, in_air)
        gps = self._gps_class(live("gps_fix_type"))
        battery = self._battery_level(live("battery_remaining_pct"))
        health, failing = summarise_health(r)

        self._seq += 1
        status = StatusSnapshot(
            snapshot_seq=self._seq,
            t=snap.taken_at,
            link=snap.link,
            link_reason=link_reason,
            flight_phase=phase,
            flight_mode=flight_mode,
            landed_state=landed_state,
            gps_class=gps,
            battery_level=battery,
            health=health,
            failing_checks=failing,
            failsafe_suspected=self._failsafe_suspected,
            stream_states=self._stream_states(snap),
            clock_quality=snap.clock_quality,
        )

        transitions: list[StateTransition] = []
        observed = {
            "armed": None if armed is None else ("armed" if armed else "disarmed"),
            "flight_mode": flight_mode,
            "landed_state": landed_state,
            "gps_class": None if gps is GpsClass.UNKNOWN else gps.value,
            "battery_level": None if battery is BatteryLevel.UNKNOWN else battery.value,
            "health": None if health is HealthClass.UNKNOWN else health.value,
            "failsafe_suspected": "suspected" if self._failsafe_suspected else "none",
        }
        for subject, new in observed.items():
            if new is None:
                continue
            old = self._last_known.get(subject)
            if old is not None and old != new:
                transitions.append(StateTransition(t=snap.taken_at, subject=subject,
                                                   from_state=old, to_state=new))
            self._last_known[subject] = new
        return status, transitions

    # ---- helpers ---------------------------------------------------------------------
    @staticmethod
    def _phase(link: LinkState, armed, in_air) -> FlightPhase:
        if link is not LinkState.CONNECTED:
            return FlightPhase.LINK_DOWN if link is LinkState.DISCONNECTED else FlightPhase.UNKNOWN
        if in_air is True:
            return FlightPhase.IN_AIR
        if armed is True:
            return FlightPhase.ON_GROUND_ARMED
        if armed is False:
            return FlightPhase.ON_GROUND_DISARMED
        return FlightPhase.UNKNOWN

    @staticmethod
    def _gps_class(fix: str | None) -> GpsClass:
        return GpsClass.UNKNOWN if fix is None else _GPS_BY_FIX.get(fix, GpsClass.UNKNOWN)

    def _battery_level(self, pct: float | None) -> BatteryLevel:
        if pct is None:
            return BatteryLevel.UNKNOWN
        if pct <= self._critical:
            return BatteryLevel.CRITICAL
        if pct <= self._low:
            return BatteryLevel.LOW
        return BatteryLevel.OK

    @staticmethod
    def _stream_states(snap: TelemetrySnapshot) -> dict[str, Availability]:
        out: dict[str, Availability] = {}
        for stream in STREAMS:
            states = [r.state for name, r in snap.readings.items()
                      if FIELD_BY_NAME[name].stream == stream]
            out[stream] = (Availability.VALUE if Availability.VALUE in states
                           else states[0] if states else Availability.UNAVAILABLE)
        return out

