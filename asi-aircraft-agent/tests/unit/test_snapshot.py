import json

import pytest

from app.aircraft.normaliser import Normaliser
from app.aircraft.snapshot import SnapshotStore
from app.core.clock import ManualClock
from app.domain.readings import Availability as A
from app.domain.status import LinkState
from app.domain.telemetry import FIELDS
from tests.unit import helpers as h

RATES = {"position": 5.0, "heading": 5.0, "altitude": 2.0, "attitude_euler": 10.0,
         "velocity_ned": 5.0, "gps_info": 1.0, "battery": 1.0, "armed": 1.0,
         "flight_mode": 1.0, "landed_state": 1.0, "in_air": 1.0, "health": 1.0,
         "health_all_ok": 1.0}
N = Normaliser()


def make(rates=None, factor=2.5):
    clock = ManualClock()
    return clock, SnapshotStore("AC-1", clock, RATES if rates is None else rates, factor)


def feed(store, clock, stream, payload):
    mono, utc = clock.monotonic(), clock.utc_now()
    store.note_stream(stream, mono)
    for nf in N.normalise(stream, payload):
        store.update(nf, mono, utc)


def test_snapshot_contains_every_registry_field():
    _, store = make()
    snap = store.build(LinkState.CONNECTING)
    assert set(snap.readings) == {f.name for f in FIELDS}


def test_never_received_is_unavailable_not_disconnected_before_first_connection():
    _, store = make()
    snap = store.build(LinkState.CONNECTING)
    r = snap.readings["lat_deg"]
    assert r.state is A.UNAVAILABLE and r.reason == "never_received" and r.value is None


def test_fresh_sample_is_a_value_with_age():
    clock, store = make()
    feed(store, clock, "position", h.position(lat=47.5))
    clock.advance(0.1)
    r = store.build(LinkState.CONNECTED).readings["lat_deg"]
    assert r.state is A.VALUE and r.value == 47.5 and r.age_s == pytest.approx(0.1)


def test_stale_threshold_is_factor_times_period_and_not_earlier():
    clock, store = make()  # position 5 Hz -> period 0.2 s -> stale after 0.5 s
    assert store.stale_after_s("position") == pytest.approx(0.5)
    feed(store, clock, "position", h.position())
    clock.advance(0.2)  # 1x period: must still be a value
    assert store.build(LinkState.CONNECTED).readings["lat_deg"].state is A.VALUE
    clock.advance(0.29)  # 0.49 s total, below 2.5x
    assert store.build(LinkState.CONNECTED).readings["lat_deg"].state is A.VALUE
    clock.advance(0.02)  # 0.51 s total, past 2.5x
    assert store.build(LinkState.CONNECTED).readings["lat_deg"].state is A.STALE


def test_stale_reading_keeps_last_value_and_age_but_no_live_value():
    clock, store = make()
    feed(store, clock, "position", h.position(lat=47.25))
    clock.advance(3.0)
    r = store.build(LinkState.CONNECTED).readings["lat_deg"]
    assert r.state is A.STALE and r.value is None and r.last_value == 47.25
    assert r.age_s == pytest.approx(3.0) and r.reason == "no_update"


def test_stale_recovers_when_the_stream_resumes():
    clock, store = make()
    feed(store, clock, "position", h.position(lat=1.0))
    clock.advance(3.0)
    assert store.build(LinkState.CONNECTED).readings["lat_deg"].state is A.STALE
    feed(store, clock, "position", h.position(lat=2.0))
    r = store.build(LinkState.CONNECTED).readings["lat_deg"]
    assert r.state is A.VALUE and r.value == 2.0


def test_staleness_is_per_stream():
    clock, store = make()
    feed(store, clock, "position", h.position())
    feed(store, clock, "attitude_euler", h.attitude())
    clock.advance(0.3)
    feed(store, clock, "attitude_euler", h.attitude())  # attitude keeps updating
    clock.advance(0.3)
    snap = store.build(LinkState.CONNECTED)
    assert snap.readings["lat_deg"].state is A.STALE
    assert snap.readings["roll_deg"].state is A.VALUE


def test_observed_slow_stream_widens_the_threshold_instead_of_flapping():
    clock, store = make()  # expected 5 Hz but it really arrives at 1 Hz
    for _ in range(30):
        feed(store, clock, "position", h.position())
        clock.advance(1.0)
    clock.advance(-0.5)  # 0.5 s since last sample
    assert store.build(LinkState.CONNECTED).readings["lat_deg"].state is A.VALUE


def test_expected_rate_zero_disables_time_staleness():
    clock, store = make(rates={"armed": 0.0})
    feed(store, clock, "armed", False)
    clock.advance(3600)
    assert store.build(LinkState.CONNECTED).readings["armed"].state is A.VALUE


def test_unusable_sample_is_unavailable_while_stream_is_fresh_not_stale():
    clock, store = make()
    feed(store, clock, "battery", h.battery(pct=80, amps=h.NAN))
    snap = store.build(LinkState.CONNECTED)
    assert snap.readings["battery_remaining_pct"].state is A.VALUE
    r = snap.readings["battery_current_a"]
    assert r.state is A.UNAVAILABLE and r.reason == "nan"


def test_disconnected_overrides_everything_and_keeps_last_value():
    clock, store = make()
    for stream, payload in h.ALL_STREAMS.items():
        feed(store, clock, stream, payload)
    clock.advance(2.0)
    snap = store.build(LinkState.DISCONNECTED)
    assert snap.link is LinkState.DISCONNECTED
    assert all(r.state is A.DISCONNECTED for r in snap.readings.values())
    assert snap.readings["lat_deg"].last_value == pytest.approx(47.3977)
    assert all(r.value is None for r in snap.readings.values())


def test_disconnected_field_never_seen_has_no_last_value():
    _, store = make()
    r = store.build(LinkState.DISCONNECTED).readings["lat_deg"]
    assert r.state is A.DISCONNECTED and r.last_value is None and r.age_s is None


def test_snapshot_round_trips_through_json():
    clock, store = make()
    for stream, payload in h.ALL_STREAMS.items():
        feed(store, clock, stream, payload)
    snap = store.build(LinkState.CONNECTED)
    data = json.loads(snap.model_dump_json())
    assert data["aircraft_id"] == "AC-1" and data["link"] == "connected"
    assert data["readings"]["lat_deg"]["state"] == "value"
    assert data["taken_at"].endswith("Z") or "+00:00" in data["taken_at"]


def test_wall_clock_jump_does_not_change_ages_and_is_flagged():
    clock, store = make()
    feed(store, clock, "position", h.position())
    clock.advance(0.1)
    clock.jump_wall(3600.0)  # NTP-style step: wall moves, monotonic does not
    snap = store.build(LinkState.CONNECTED)
    r = snap.readings["lat_deg"]
    assert r.state is A.VALUE and r.age_s == pytest.approx(0.1)
    assert snap.clock_quality == "jumped"
