"""Agent wiring with a MOCK source: link loss/reconnect, staleness, shutdown, outputs."""

import asyncio
import io
import json
import time
from pathlib import Path

import pytest
from structlog.testing import capture_logs

from app.adapters.mock_source import MockSource
from app.core.clock import SystemClock
from app.core.config import load_settings
from app.core.lifecycle import Agent
from app.domain.readings import Availability as A
from app.domain.status import LinkState
from tests.unit import helpers as h

CONFIG = Path(__file__).resolve().parents[2] / "config"


def make_agent(tmp_path=None, display="off", record=False, **extra):
    over = {"display": {"mode": display}}
    if record:
        over["recording"] = {"enabled": True, "path": tmp_path / "rec.jsonl"}
    over.update(extra)
    settings = load_settings(environment="testing", config_dir=CONFIG, **over)
    clock = SystemClock()
    source = MockSource(clock)
    out = io.StringIO()
    agent = Agent(settings, source=source, clock=clock, out=out)
    events = []
    agent.observers.append(lambda kind, payload: events.append((kind, payload)))
    return agent, source, out, events


class Feeder:
    """Pushes every stream at ~20 Hz while enabled; individual streams can be muted."""

    def __init__(self, source, period=0.05):
        self.source, self.period = source, period
        self.enabled = True
        self.muted: set[str] = set()
        self.overrides: dict = {}
        self._task = None

    def start(self):
        self._task = asyncio.create_task(self._run())

    async def _run(self):
        while True:
            if self.enabled:
                for stream, payload in h.ALL_STREAMS.items():
                    if stream not in self.muted:
                        self.source.stream(stream, self.overrides.get(stream, payload))
            await asyncio.sleep(self.period)

    async def stop(self):
        if self._task:
            self._task.cancel()
            await asyncio.gather(self._task, return_exceptions=True)


async def wait_for(predicate, timeout=3.0, step=0.02):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        await asyncio.sleep(step)
    return False


def link_transitions(events):
    return [(p.from_state, p.to_state, p.reason) for k, p in events
            if k == "transition" and p.subject == "link"]


async def start(agent, source, feeder_cls=Feeder):
    run = asyncio.create_task(agent.run())
    feeder = feeder_cls(source)
    feeder.start()
    source.link(True)
    return run, feeder


async def finish(agent, run, feeder):
    await feeder.stop()
    agent.request_stop()
    return await asyncio.wait_for(run, timeout=3.0)


async def test_connects_and_publishes_real_values():
    agent, source, _, events = make_agent()
    run, feeder = await start(agent, source)
    assert await wait_for(lambda: agent.link.state is LinkState.CONNECTED)
    assert await wait_for(lambda: agent.latest_snapshot is not None
                          and agent.latest_snapshot.readings["lat_deg"].state is A.VALUE)
    snap = agent.latest_snapshot
    assert snap.readings["lat_deg"].value == pytest.approx(47.3977)
    assert snap.readings["battery_current_a"].state is A.UNAVAILABLE  # NaN in the payload
    assert link_transitions(events) == [("connecting", "connected", "sdk_connected")]
    assert await finish(agent, run, feeder) == 0


async def test_link_loss_and_reconnection_cycle():
    agent, source, _, events = make_agent()
    run, feeder = await start(agent, source)
    assert await wait_for(lambda: agent.link.state is LinkState.CONNECTED)

    feeder.enabled = False                    # the aircraft goes away
    source.link(False)
    assert await wait_for(lambda: agent.link.state is LinkState.DISCONNECTED)
    assert await wait_for(lambda: agent.latest_snapshot.link is LinkState.DISCONNECTED)
    snap = agent.latest_snapshot
    assert all(r.state is A.DISCONNECTED for r in snap.readings.values())
    assert all(r.value is None for r in snap.readings.values())
    assert snap.readings["lat_deg"].last_value == pytest.approx(47.3977)
    assert agent.latest_status.flight_phase.value == "link_down"

    source.link(True)                          # and comes back
    feeder.enabled = True
    assert await wait_for(lambda: agent.link.state is LinkState.CONNECTED)
    assert await wait_for(lambda: agent.latest_snapshot.readings["lat_deg"].state is A.VALUE)
    assert link_transitions(events) == [
        ("connecting", "connected", "sdk_connected"),
        ("connected", "disconnected", "sdk_disconnected"),
        ("disconnected", "connected", "sdk_connected"),
    ]
    assert await finish(agent, run, feeder) == 0


async def test_five_consecutive_loss_and_recovery_cycles():
    agent, source, _, events = make_agent()
    run, feeder = await start(agent, source)
    assert await wait_for(lambda: agent.link.state is LinkState.CONNECTED)
    for cycle in range(5):
        feeder.enabled = False
        source.link(False)
        assert await wait_for(lambda: agent.link.state is LinkState.DISCONNECTED), cycle
        source.link(True)
        feeder.enabled = True
        assert await wait_for(lambda: agent.link.state is LinkState.CONNECTED), cycle
        assert await wait_for(lambda: agent.latest_snapshot.readings["lat_deg"].state is A.VALUE)
    assert len(link_transitions(events)) == 1 + 2 * 5
    assert await finish(agent, run, feeder) == 0


async def test_data_silence_disconnects_even_if_sdk_never_reports_loss():
    agent, source, _, events = make_agent()
    run, feeder = await start(agent, source)
    assert await wait_for(lambda: agent.link.state is LinkState.CONNECTED)
    feeder.enabled = False                    # telemetry stops, link report stays "connected"
    assert await wait_for(lambda: agent.link.state is LinkState.DISCONNECTED, timeout=3.0)
    assert link_transitions(events)[-1] == ("connected", "disconnected", "data_silence")
    feeder.enabled = True
    assert await wait_for(lambda: agent.link.state is LinkState.CONNECTED)
    assert await finish(agent, run, feeder) == 0


async def test_single_muted_stream_goes_stale_while_others_stay_live():
    agent, source, _, _ = make_agent()
    run, feeder = await start(agent, source)
    assert await wait_for(lambda: agent.link.state is LinkState.CONNECTED)
    feeder.muted.add("attitude_euler")        # expected 10 Hz -> stale after ~0.25 s
    assert await wait_for(lambda: agent.latest_snapshot.readings["roll_deg"].state is A.STALE)
    snap = agent.latest_snapshot
    assert snap.readings["roll_deg"].value is None
    assert snap.readings["roll_deg"].last_value == pytest.approx(0.1)
    assert snap.readings["lat_deg"].state is A.VALUE
    assert agent.link.state is LinkState.CONNECTED   # other data still flowing
    feeder.muted.clear()
    assert await wait_for(lambda: agent.latest_snapshot.readings["roll_deg"].state is A.VALUE)
    assert await finish(agent, run, feeder) == 0


async def test_state_change_logs_exactly_one_transition_line():
    agent, source, _, events = make_agent()
    with capture_logs() as logs:
        run, feeder = await start(agent, source)
        assert await wait_for(lambda: agent.link.state is LinkState.CONNECTED)
        await asyncio.sleep(0.3)
        feeder.overrides["armed"] = True
        assert await wait_for(lambda: any(p.subject == "armed" for k, p in events
                                          if k == "transition"))
        await asyncio.sleep(0.4)              # several more snapshots with armed unchanged
        assert await finish(agent, run, feeder) == 0
    armed = [e for e in logs if e.get("event") == "state.transition" and e["subject"] == "armed"]
    assert len(armed) == 1
    assert (armed[0]["from_state"], armed[0]["to_state"]) == ("disarmed", "armed")
    assert armed[0]["transition_id"] and armed[0]["at"]


async def test_failsafe_status_text_is_logged_as_event_and_sets_hint():
    agent, source, _, events = make_agent()
    run, feeder = await start(agent, source)
    assert await wait_for(lambda: agent.link.state is LinkState.CONNECTED)
    source.status_text("CRITICAL", "Failsafe mode activated")
    assert await wait_for(lambda: agent.latest_status and agent.latest_status.failsafe_suspected)
    assert any(k == "event" and p.code == "px4.status_text" for k, p in events)
    assert await finish(agent, run, feeder) == 0


async def test_bad_payload_does_not_stop_ingest(monkeypatch):
    agent, source, _, _ = make_agent()
    real = agent.normaliser.normalise

    def flaky(stream, payload):
        if stream == "heading":
            raise RuntimeError("boom")
        return real(stream, payload)

    monkeypatch.setattr(agent.normaliser, "normalise", flaky)
    with capture_logs() as logs:
        run, feeder = await start(agent, source)
        assert await wait_for(lambda: agent.latest_snapshot is not None
                              and agent.latest_snapshot.readings["lat_deg"].state is A.VALUE)
        assert await finish(agent, run, feeder) == 0
    assert any(e.get("event") == "normalise.failed" and e["stream"] == "heading" for e in logs)


async def test_source_notice_is_recorded_as_an_event():
    agent, source, _, events = make_agent()
    run, feeder = await start(agent, source)
    source.notice("warning", "source.rate_failed", "set_rate_battery refused")
    assert await wait_for(lambda: any(k == "event" and p.code == "source.rate_failed"
                                      for k, p in events))
    assert await finish(agent, run, feeder) == 0


async def test_clean_shutdown_closes_source_and_leaves_no_tasks():
    agent, source, _, _ = make_agent()
    run, feeder = await start(agent, source)
    assert await wait_for(lambda: agent.link.state is LinkState.CONNECTED)
    t0 = time.monotonic()
    code = await finish(agent, run, feeder)
    assert code == 0 and time.monotonic() - t0 < 3.0
    assert source.closed
    await asyncio.sleep(0.05)
    leftovers = [t for t in asyncio.all_tasks() if t is not asyncio.current_task()]
    assert leftovers == []


async def test_duration_option_stops_the_agent_by_itself():
    agent, source, _, _ = make_agent()
    t0 = time.monotonic()
    assert await asyncio.wait_for(agent.run(duration_s=0.4), timeout=3.0) == 0
    assert 0.35 <= time.monotonic() - t0 < 2.0 and source.closed


async def test_jsonl_display_emits_one_valid_json_object_per_line():
    agent, source, out, _ = make_agent(display="jsonl")
    run, feeder = await start(agent, source)
    assert await wait_for(lambda: out.getvalue().count("\n") >= 5)
    await finish(agent, run, feeder)
    lines = [l for l in out.getvalue().splitlines() if l]
    assert len(lines) >= 5
    for line in lines:
        obj = json.loads(line)
        assert obj["kind"] == "snapshot"
        assert obj["telemetry"]["aircraft_id"] == "ASI-TEST-01"
        assert set(obj["status"]) >= {"link", "flight_phase", "gps_class", "snapshot_seq"}


async def test_table_display_shows_state_for_every_field():
    agent, source, out, _ = make_agent(display="table")
    run, feeder = await start(agent, source)
    assert await wait_for(lambda: "lat_deg" in out.getvalue()
                          and "link=connected" in out.getvalue())
    await finish(agent, run, feeder)
    text = out.getvalue()
    assert "battery_temp_c" in text and "unavailable" in text and "value" in text


async def test_recording_writes_valid_jsonl_and_closes_the_file(tmp_path):
    agent, source, _, _ = make_agent(tmp_path, record=True)
    run, feeder = await start(agent, source)
    assert await wait_for(lambda: agent.link.state is LinkState.CONNECTED)
    feeder.overrides["armed"] = True
    await asyncio.sleep(0.5)
    await finish(agent, run, feeder)
    records = [json.loads(l) for l in (tmp_path / "rec.jsonl").read_text().splitlines()]
    kinds = {r["kind"] for r in records}
    assert {"telemetry", "status", "transition"} <= kinds
    assert agent.recorder._fh is None            # closed on shutdown
    assert all("data" in r for r in records)


def test_recorder_rotates_when_the_size_limit_is_exceeded(tmp_path):
    from app.aircraft.recorder import JsonlRecorder
    from app.domain.status import OperationalEvent
    from datetime import datetime, timezone
    rec = JsonlRecorder(tmp_path / "r.jsonl", max_bytes=500)
    for i in range(20):
        rec.write("event", OperationalEvent(t=datetime.now(timezone.utc), level="info",
                                            code=f"c{i}", detail="x" * 40))
    rec.close()
    assert (tmp_path / "r.jsonl.1").exists()
    for p in (tmp_path / "r.jsonl", tmp_path / "r.jsonl.1"):
        for line in p.read_text().splitlines():
            json.loads(line)
