"""Telemetry/status/event mapping and publishing against the fake backend."""

import asyncio
import base64
import uuid
from datetime import datetime, timedelta, timezone

import pytest

from app.communication.client import BackendClient
from app.communication.mapping import (TelemetryMapper, operational_event, status_payload,
                                       transition_event)
from app.communication.publisher import IngestPublisher, OutboxWriter, StatusPublisher
from app.communication.signing import DeviceSigner
from app.core.config import BackendSettings
from app.domain.readings import Reading
from app.domain.status import (BatteryLevel, FlightPhase, GpsClass, HealthClass, LinkState,
                               OperationalEvent, StateTransition, StatusSnapshot)
from app.domain.telemetry import FIELDS, TelemetrySnapshot
from app.storage.outbox import PRIORITY, OutboxItem
from tests.unit.fake_backend import FakeBackend, telemetry_invalid_reason
from tests.unit.storage_helpers import temp_outbox

DEVICE = "ASI-TEST-01"
KEY = bytes(range(32))
T0 = datetime(2026, 12, 4, 12, 0, 0, tzinfo=timezone.utc)

LIVE = {"lat_deg": 47.3977, "lon_deg": 8.5456, "alt_amsl_m": 489.4, "alt_rel_home_m": 12.5,
        "alt_agl_m": 12.1, "heading_deg": 90.0, "ground_speed_m_s": 5.0,
        "battery_remaining_pct": 80.0, "battery_voltage_v": 16.2, "armed": True,
        "flight_mode": "MISSION", "gps_fix_type": "FIX_3D"}


def snapshot(t=T0, link=LinkState.CONNECTED, values=None, stale=(), unavailable=()):
    values = dict(LIVE, **(values or {}))
    readings = {}
    for spec in FIELDS:
        name = spec.name
        if name in stale:
            readings[name] = Reading.stale(values.get(name, 1.0), t, 9.0)
        elif name in unavailable or name not in values:
            readings[name] = Reading.unavailable("nan")
        elif link is LinkState.DISCONNECTED:
            readings[name] = Reading.disconnected(values[name], t, 2.0)
        else:
            readings[name] = Reading.real(values[name], t, 0.1)
    return TelemetrySnapshot(aircraft_id=DEVICE, taken_at=t, link=link, clock_quality="ok",
                             readings=readings)


def status(link=LinkState.CONNECTED, battery=BatteryLevel.OK, failsafe=False):
    return StatusSnapshot(snapshot_seq=1, t=T0, link=link, flight_phase=FlightPhase.IN_AIR,
                          gps_class=GpsClass.FIX_3D, battery_level=battery,
                          health=HealthClass.OK, failsafe_suspected=failsafe)


# ---- mapping ------------------------------------------------------------------------------
def test_live_snapshot_maps_to_a_valid_backend_record():
    rec = TelemetryMapper(["HOME_RELATIVE", "AMSL"]).to_record(snapshot())
    assert rec == {"seq": int(T0.timestamp() * 1000), "t": int(T0.timestamp() * 1000),
                   "lat": 47.3977, "lng": 8.5456, "alt": 12.5,
                   "altitudeReference": "HOME_RELATIVE", "heading": 90.0, "speed": 5.0,
                   "battery": 80.0, "voltage": 16.2, "tempC": None, "lteDbm": None,
                   "source": "live"}
    assert telemetry_invalid_reason(rec) is None


def test_stale_and_unavailable_fields_are_null_never_last_values():
    rec = TelemetryMapper(["HOME_RELATIVE"]).to_record(
        snapshot(stale=("heading_deg", "battery_remaining_pct"),
                 unavailable=("battery_voltage_v", "ground_speed_m_s")))
    assert rec["heading"] is None and rec["battery"] is None
    assert rec["voltage"] is None and rec["speed"] is None
    assert telemetry_invalid_reason(rec) is None


def test_no_record_without_live_position_or_altitude_or_link():
    m = TelemetryMapper(["HOME_RELATIVE"])
    assert m.to_record(snapshot(stale=("lat_deg",))) is None
    assert m.to_record(snapshot(unavailable=("alt_rel_home_m",))) is None
    assert m.to_record(snapshot(link=LinkState.DISCONNECTED)) is None
    assert m.to_record(snapshot(link=LinkState.CONNECTING)) is None
    assert m.stats.skipped_no_position == 1 and m.stats.skipped_no_altitude == 1


def test_altitude_falls_back_in_preference_order_and_is_labelled():
    rec = TelemetryMapper(["HOME_RELATIVE", "AMSL"]).to_record(
        snapshot(stale=("alt_rel_home_m",)))
    assert rec["alt"] == 489.4 and rec["altitudeReference"] == "AMSL"


@pytest.mark.parametrize("raw, sent", [(359.9996, 0.0), (360.0, 0.0), (-90.0, 270.0),
                                       (359.5, 359.5), (0.0, 0.0)])
def test_heading_is_normalised_into_the_backend_range(raw, sent):
    rec = TelemetryMapper(["AMSL"]).to_record(snapshot(values={"heading_deg": raw}))
    assert rec["heading"] == pytest.approx(sent) and telemetry_invalid_reason(rec) is None


def test_out_of_contract_values_become_null_not_clipped():
    m = TelemetryMapper(["AMSL"])
    rec = m.to_record(snapshot(values={"ground_speed_m_s": 140.0}))
    assert rec["speed"] is None and m.stats.out_of_range_nulled == {"speed": 1}


def test_sequence_numbers_strictly_increase_even_if_the_clock_repeats_or_steps_back():
    m = TelemetryMapper(["AMSL"])
    seqs = [m.to_record(snapshot(t=t))["seq"]
            for t in (T0, T0, T0 - timedelta(seconds=5), T0 + timedelta(seconds=1))]
    assert seqs == sorted(set(seqs)) and len(seqs) == 4


def test_status_payload_uses_only_live_values():
    p = status_payload(snapshot(), status())
    assert p == {"linkState": "connected", "armed": True, "flightMode": "MISSION",
                 "gpsFix": "FIX_3D", "batteryHealthy": True, "failsafeFlags": []}
    p = status_payload(snapshot(stale=("armed", "flight_mode", "gps_fix_type")),
                       status(link=LinkState.CONNECTING, battery=BatteryLevel.UNKNOWN,
                              failsafe=True))
    assert p == {"linkState": "unknown", "armed": None, "flightMode": None, "gpsFix": None,
                 "batteryHealthy": None, "failsafeFlags": ["failsafe_suspected_statustext"]}
    assert status_payload(snapshot(), status(battery=BatteryLevel.LOW))["batteryHealthy"] is False


def test_transition_event_reuses_the_transition_uuid_and_levels():
    t = StateTransition(t=T0, subject="link", from_state="connected", to_state="disconnected",
                        reason="sdk_disconnected")
    e = transition_event(t)
    assert e["id"] == t.transition_id and e["level"] == "warn"
    assert e["text"] == "link: connected -> disconnected (sdk_disconnected)"
    assert transition_event(t) == e  # deterministic: same id on every retry
    crit = transition_event(StateTransition(t=T0, subject="battery_level", from_state="low",
                                            to_state="critical"))
    assert crit["level"] == "crit"


def test_operational_events_are_filtered_by_level_and_clipped():
    info = OperationalEvent(t=T0, level="info", code="px4.status_text", detail="hello")
    warn = OperationalEvent(t=T0, level="warning", code="px4.status_text", detail="x" * 900)
    assert operational_event(info, "warning") is None
    e = operational_event(warn, "warning")
    assert e["level"] == "warn" and len(e["text"]) == 500 and uuid.UUID(e["id"])


# ---- publishing (durable outbox) -------------------------------------------------------
class Sleeps(list):
    async def __call__(self, seconds):
        self.append(seconds)


class Pipe:
    """Writer -> outbox -> publisher, as wired by BackendService."""

    def __init__(self, client, outbox, writer, pub):
        self.client, self.outbox, self.writer, self.pub = client, outbox, writer, pub

    def add_record(self, r):
        self.writer.add(OutboxItem("telemetry", str(r["seq"]), r["t"], r, PRIORITY["telemetry"]))

    def add_event(self, e):
        self.writer.add(OutboxItem("event", e["id"], e["t"], e, PRIORITY.get(e["level"], 40)))

    async def pending(self):
        await self.writer.flush()
        return (await self.outbox.pending("telemetry"), await self.outbox.pending("event"))

    async def close(self):
        await self.client.close()


def make(fake, outbox=None, **pub):
    s = BackendSettings(enabled=True, base_url="http://127.0.0.1:8080",
                        allow_plain_http_loopback=True,
                        device_key_base64=base64.b64encode(KEY).decode(), max_attempts=3)
    client = BackendClient(s, DeviceSigner(DEVICE, KEY), transport=fake.transport(),
                           sleep=Sleeps())
    outbox = outbox or temp_outbox()
    writer = OutboxWriter(outbox, staging_max=pub.pop("staging_max", 1000))
    args = dict(batch_max=100, auth_pause_s=60, rng=lambda: 1.0)
    args.update(pub)
    return Pipe(client, outbox, writer, IngestPublisher(client, outbox, writer, **args))


def records(n, start=None):
    m = TelemetryMapper(["AMSL"])
    start = start or datetime.now(timezone.utc)
    return [m.to_record(snapshot(t=start + timedelta(seconds=i))) for i in range(n)]


@pytest.fixture
def fake():
    return FakeBackend(devices={DEVICE: KEY})


async def test_records_and_events_are_delivered_and_removed(fake):
    p = make(fake)
    for r in records(3):
        p.add_record(r)
    t = StateTransition(t=T0, subject="armed", from_state="disarmed", to_state="armed")
    p.add_event(transition_event(t))
    assert await p.pub.flush()
    assert len(fake.telemetry) == 3 and t.transition_id in fake.events
    assert await p.pending() == (0, 0) and p.pub.telemetry_stats.accepted == 3
    body = fake.requests[0].read()
    assert b'"missionId":null' in body and b'"rfDetections":[]' in body
    assert await p.pub.flush() is None  # nothing due
    await p.close()


async def test_stored_payload_is_sent_unchanged_with_original_seq_and_time(fake):
    p = make(fake)
    batch = records(2)
    for r in batch:
        p.add_record(r)
    await p.pub.flush()
    for r in batch:
        assert fake.telemetry[(DEVICE, "00000000-0000-0000-0000-000000000000", r["seq"])] == r
    await p.close()


async def test_late_first_delivery_is_labelled_recovered_without_changing_the_measurement(fake):
    p = make(fake, recovered_after_s=30)
    old = records(1, start=datetime.now(timezone.utc) - timedelta(minutes=10))[0]
    fresh = records(1)[0]
    p.add_record(old)
    p.add_record(fresh)
    await p.pub.flush()
    stored = {r["seq"]: r for r in fake.telemetry.values()}
    assert stored[old["seq"]]["source"] == "recovered" and stored[old["seq"]]["t"] == old["t"]
    assert stored[fresh["seq"]]["source"] == "live"
    await p.close()


async def test_duplicates_are_treated_as_delivered_and_not_stored_twice(fake):
    p = make(fake)
    batch = records(2)
    for r in batch:
        p.add_record(r)
        p.add_record(r)          # queued twice locally: stored once
    assert await p.pending() == (2, 0)
    await p.pub.flush()
    for r in batch:              # re-queued after delivery: the backend reports duplicates
        p.add_record(r)
    await p.pub.flush()
    assert len(fake.telemetry) == 2 and p.pub.telemetry_stats.duplicate == 2
    assert await p.pending() == (0, 0)
    await p.close()


async def test_rejected_records_are_kept_as_rejected_and_ledgered(fake):
    p = make(fake)
    good = records(2)
    bad = dict(good[0], seq=good[0]["seq"] + 50, t=int((datetime.now(timezone.utc)
                                                          + timedelta(hours=1)).timestamp() * 1000))
    p.add_record(good[0])
    p.add_record(bad)
    p.add_record(good[1])
    p.add_event({"id": str(uuid.uuid4()), "t": 0, "level": "info", "text": "bad time"})
    await p.pub.flush()
    assert len(fake.telemetry) == 2 and await p.pending() == (0, 0)
    assert p.pub.telemetry_stats.reject_reasons == {"future_timestamp": 1}
    assert p.pub.event_stats.rejected == 1
    counts = await p.outbox.counts()
    assert counts["outbox"]["telemetry"] == {"rejected": 1}
    assert counts["losses"] == {"rejected_by_backend:telemetry": 1, "rejected_by_backend:event": 1}
    ledger = await p.outbox.ledger()
    assert {e["first_record_id"] for e in ledger} >= {str(bad["seq"])}
    await p.close()


async def test_backend_500_after_commit_is_reconciled_by_retry_as_duplicates(fake):
    """Simulated failure after commit (as the backend did before the D1 fix): the
    idempotent retry sees duplicates and the records count as delivered."""
    fake.fail_after_commit_null_mission = True
    p = make(fake)
    for r in records(3):
        p.add_record(r)
    assert await p.pub.flush()
    assert len(fake.telemetry) == 3 and await p.pending() == (0, 0)
    assert p.pub.telemetry_stats.duplicate == 3 and p.client.stats.by_status[500] == 1
    await p.close()


async def test_network_interruption_keeps_data_and_recovers_in_order(fake):
    p = make(fake)
    batch = records(5)
    for r in batch[:3]:
        p.add_record(r)
    fake.down = True
    assert await p.pub.flush() is False
    assert p.pub.wait_s > 0 and p.pub.failures_in_a_row == 1
    for r in batch[3:]:
        p.add_record(r)
    assert await p.pending() == (5, 0) and fake.telemetry == {}
    fake.down = False
    assert await p.pub.flush()
    assert sorted(k[2] for k in fake.telemetry) == [r["seq"] for r in batch]
    assert await p.pending() == (0, 0) and p.pub.failures_in_a_row == 0
    await p.close()


async def test_failure_during_delivery_keeps_the_whole_batch(fake):
    p = make(fake)
    for r in records(4):
        p.add_record(r)
    fake.timeouts_next = 10  # every attempt of this flush times out
    assert await p.pub.flush() is False
    assert await p.pending() == (4, 0)
    fake.timeouts_next = 0
    assert await p.pub.flush() and await p.pending() == (0, 0)
    await p.close()


async def test_backoff_grows_exponentially_with_jitter_and_is_capped(fake):
    p = make(fake, retry_initial_s=2, retry_max_s=10)
    fake.down = True
    p.add_record(records(1)[0])
    waits = []
    for _ in range(5):
        await p.pub.flush()
        waits.append(p.pub.wait_s)
    assert waits == [2, 4, 8, 10, 10]  # rng() = 1.0 -> the top of each jitter range
    p.pub._rng = lambda: 0.0
    await p.pub.flush()
    assert p.pub.wait_s == 5  # jitter: 50 % of the capped step
    await p.close()


async def test_retry_after_is_respected(fake):
    fake.statuses_next = [429] * 3
    fake.retry_after = "17"
    p = make(fake)
    p.add_record(records(1)[0])
    assert await p.pub.flush() is False
    assert p.pub.wait_s == 17 and await p.pending() == (1, 0)
    await p.close()


async def test_partial_batch_results_keep_unanswered_records(fake):
    p = make(fake, retry_initial_s=0.001)
    batch = records(4)
    for r in batch:
        p.add_record(r)
    fake.omit_results_next = 2
    assert await p.pub.flush()
    assert await p.pending() == (2, 0)  # no result for the last two: still queued
    await asyncio.sleep(0.01)
    assert await p.pub.flush()
    assert await p.pending() == (0, 0) and len(fake.telemetry) == 4
    assert p.pub.telemetry_stats.duplicate == 2  # they had been stored the first time
    await p.close()


async def test_batches_respect_the_size_limit(fake):
    p = make(fake, batch_max=2)
    for r in records(5):
        p.add_record(r)
    await p.pub.flush()
    assert len(fake.telemetry) == 2 and await p.pending() == (3, 0)
    await p.close()


async def test_auth_failure_pauses_and_keeps_data(fake):
    fake.devices = {DEVICE: b"\x09" * 32}
    p = make(fake)
    p.add_record(records(1)[0])
    assert await p.pub.flush() is False
    assert p.pub.wait_s == 60 and await p.pending() == (1, 0)
    await p.close()


async def test_whole_batch_rejection_isolates_the_bad_record(fake):
    p = make(fake)
    batch = records(6)
    fake.poison_seqs = {batch[3]["seq"]}
    for r in batch:
        p.add_record(r)
    for _ in range(10):
        if await p.pending() == (0, 0):
            break
        await p.pub.flush()
    assert await p.pending() == (0, 0)
    assert sorted(k[2] for k in fake.telemetry) == [r["seq"] for i, r in enumerate(batch) if i != 3]
    counts = await p.outbox.counts()
    assert counts["outbox"]["telemetry"] == {"rejected": 1}
    assert counts["losses"] == {"rejected_by_backend:telemetry": 1}
    assert p.pub.total == p.pub.full_total or p.pub.total > 1  # recovers the batch size
    await p.close()


async def test_status_publisher_sends_only_the_latest(fake):
    p = make(fake)
    sp = StatusPublisher(p.client, interval_s=5)
    sp.update(status_payload(snapshot(), status()))
    sp.update(status_payload(snapshot(link=LinkState.DISCONNECTED),
                             status(link=LinkState.DISCONNECTED)))
    assert await sp.send_latest()
    assert len(fake.requests) == 1 and fake.status[DEVICE]["linkState"] == "disconnected"
    assert fake.status[DEVICE]["armed"] is None  # a disconnected reading is not live
    fake.down = True
    assert not await sp.send_latest() and sp.failed == 1
    await p.close()
