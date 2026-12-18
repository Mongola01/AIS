import pytest

from app.aircraft.normaliser import Normaliser
from app.aircraft.snapshot import SnapshotStore
from app.aircraft.status_classifier import StatusClassifier
from app.core.clock import ManualClock
from app.domain.status import (BatteryLevel, FlightPhase, GpsClass, HealthClass, LinkState)
from tests.unit import helpers as h

N = Normaliser()
RATES = {s: 0.0 for s in h.ALL_STREAMS}  # no time-staleness: isolate classification


class Rig:
    def __init__(self):
        self.clock = ManualClock()
        self.store = SnapshotStore("AC-1", self.clock, RATES)
        self.cls = StatusClassifier(self.clock, battery_low_pct=25, battery_critical_pct=10)
        self.link = LinkState.CONNECTED

    def feed(self, **overrides):
        payloads = dict(h.ALL_STREAMS)
        payloads.update(overrides)
        for stream, payload in payloads.items():
            for nf in N.normalise(stream, payload):
                self.store.update(nf, self.clock.monotonic(), self.clock.utc_now())
            self.store.note_stream(stream, self.clock.monotonic())

    def classify(self):
        return self.cls.classify(self.store.build(self.link))


def test_initial_classification_emits_no_transitions():
    r = Rig()
    r.feed()
    status, transitions = r.classify()
    assert transitions == []
    assert status.flight_phase is FlightPhase.ON_GROUND_DISARMED
    assert status.gps_class is GpsClass.FIX_3D
    assert status.battery_level is BatteryLevel.OK and status.health is HealthClass.OK
    assert status.flight_mode == "HOLD" and status.landed_state == "ON_GROUND"


def test_each_change_yields_exactly_one_transition_and_not_again():
    r = Rig()
    r.feed()
    r.classify()
    r.feed(armed=True)
    _, t1 = r.classify()
    assert [(t.subject, t.from_state, t.to_state) for t in t1] == [("armed", "disarmed", "armed")]
    _, t2 = r.classify()  # nothing changed since
    assert t2 == []


def test_flight_mode_and_landed_state_changes():
    r = Rig()
    r.feed()
    r.classify()
    r.feed(flight_mode=h.enum("POSCTL"), landed_state=h.enum("IN_AIR"), in_air=True,
           armed=True)
    status, tr = r.classify()
    assert {(t.subject, t.to_state) for t in tr} == {
        ("flight_mode", "POSCTL"), ("landed_state", "IN_AIR"), ("armed", "armed")}
    assert status.flight_phase is FlightPhase.IN_AIR


def test_every_transition_has_unique_id_and_timestamp():
    r = Rig()
    r.feed()
    r.classify()
    r.feed(armed=True, flight_mode=h.enum("POSCTL"))
    _, tr = r.classify()
    assert len({t.transition_id for t in tr}) == len(tr) == 2
    assert all(t.t.tzinfo is not None for t in tr)


@pytest.mark.parametrize("fix,expected", [
    ("NO_GPS", GpsClass.NO_GPS), ("NO_FIX", GpsClass.NO_FIX), ("FIX_2D", GpsClass.FIX_2D),
    ("FIX_3D", GpsClass.FIX_3D), ("RTK_FIXED", GpsClass.RTK)])
def test_gps_classes(fix, expected):
    r = Rig()
    r.feed(gps_info=h.gps(fix=fix))
    assert r.classify()[0].gps_class is expected


def test_gps_loss_is_a_transition():
    r = Rig()
    r.feed()
    r.classify()
    r.feed(gps_info=h.gps(sats=0, fix="NO_FIX"))
    _, tr = r.classify()
    assert [(t.subject, t.from_state, t.to_state) for t in tr] == [
        ("gps_class", "fix_3d", "no_fix")]


@pytest.mark.parametrize("pct,level", [(100, BatteryLevel.OK), (26, BatteryLevel.OK),
                                       (25, BatteryLevel.LOW), (11, BatteryLevel.LOW),
                                       (10, BatteryLevel.CRITICAL), (0, BatteryLevel.CRITICAL)])
def test_battery_levels(pct, level):
    r = Rig()
    r.feed(battery=h.battery(pct=pct))
    assert r.classify()[0].battery_level is level


def test_unavailable_battery_is_unknown_not_critical():
    r = Rig()
    r.feed(battery=h.battery(pct=h.NAN))
    assert r.classify()[0].battery_level is BatteryLevel.UNKNOWN


def test_degraded_health_lists_failing_checks():
    r = Rig()
    r.feed(health=h.health(is_global_position_ok=False, is_armable=False))
    status, _ = r.classify()
    assert status.health is HealthClass.DEGRADED
    assert set(status.failing_checks) == {"health_global_position_ok", "health_armable"}


def test_link_down_phase_and_no_spurious_transitions_across_an_outage():
    r = Rig()
    r.feed()
    r.classify()
    r.link = LinkState.DISCONNECTED
    status, tr = r.classify()
    assert status.flight_phase is FlightPhase.LINK_DOWN and tr == []
    r.link = LinkState.CONNECTED
    r.feed()  # same values as before the outage
    _, tr = r.classify()
    assert tr == []  # passing through "unknown" invents no transition


def test_change_during_outage_is_reported_on_reconnect():
    r = Rig()
    r.feed()
    r.classify()
    r.link = LinkState.DISCONNECTED
    r.classify()
    r.link = LinkState.CONNECTED
    r.feed(armed=True)
    _, tr = r.classify()
    assert [(t.subject, t.to_state) for t in tr] == [("armed", "armed")]


def test_failsafe_hint_is_set_and_cleared_by_status_text():
    r = Rig()
    r.feed()
    r.classify()
    r.cls.note_status_text("INFO", "Failsafe mode activated")  # too mild: ignored
    assert r.classify()[0].failsafe_suspected is False
    r.cls.note_status_text("CRITICAL", "Failsafe mode activated")
    status, tr = r.classify()
    assert status.failsafe_suspected is True
    assert [(t.subject, t.to_state) for t in tr] == [("failsafe_suspected", "suspected")]
    r.cls.note_status_text("INFO", "Failsafe mode deactivated")
    status, tr = r.classify()
    assert status.failsafe_suspected is False
    assert [(t.subject, t.to_state) for t in tr] == [("failsafe_suspected", "none")]


def test_unrelated_status_text_does_not_set_failsafe():
    r = Rig()
    r.feed()
    r.cls.note_status_text("CRITICAL", "Preflight Fail: compass calibration")
    assert r.classify()[0].failsafe_suspected is False


def test_snapshot_sequence_is_monotonic():
    r = Rig()
    r.feed()
    seqs = [r.classify()[0].snapshot_seq for _ in range(4)]
    assert seqs == [1, 2, 3, 4]


def test_stream_states_summarise_availability():
    r = Rig()
    r.feed()
    states = r.classify()[0].stream_states
    assert states["position"].value == "value" and set(states) == set(h.ALL_STREAMS)
