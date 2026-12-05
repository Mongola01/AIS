"""Simulation integration tests against a real PX4 SIH quadrotor.

Run with:  ASI_SITL=1 PX4_BUILD_DIR=<PX4-Autopilot>/build/px4_sitl_default pytest tests/sitl -m sitl
"""

import asyncio
import os
import time
from pathlib import Path

import pytest

from app.core.config import load_settings
from app.core.lifecycle import Agent
from app.domain.readings import Availability as A
from app.domain.status import LinkState

pytestmark = pytest.mark.sitl
ROOT = Path(__file__).resolve().parents[2]
CYCLES = int(os.environ.get("ASI_SITL_CYCLES", "2"))


def make_agent():
    settings = load_settings(environment="simulation", config_dir=ROOT / "config",
                             display={"mode": "off"}, telemetry={"sampler_interval_s": 0.25})
    agent = Agent(settings)
    events = []
    agent.observers.append(lambda kind, payload: events.append((time.monotonic(), kind, payload)))
    return agent, events


async def wait_for(pred, timeout, step=0.05):
    t0 = time.monotonic()
    while time.monotonic() - t0 < timeout:
        if pred():
            return time.monotonic() - t0
        await asyncio.sleep(step)
    return None


def values(agent):
    snap = agent.latest_snapshot
    return {} if snap is None else {n: r for n, r in snap.readings.items()}


async def test_connects_within_10s_and_reports_honest_real_telemetry(px4):
    agent, events = make_agent()
    run = asyncio.create_task(agent.run())
    try:
        took = await wait_for(lambda: agent.link.state is LinkState.CONNECTED, 10.0)
        assert took is not None, "link not CONNECTED within 10 s"
        assert await wait_for(
            lambda: values(agent).get("health_all_ok") is not None
            and values(agent)["health_all_ok"].state is A.VALUE
            and values(agent)["lat_deg"].state is A.VALUE, 15.0) is not None
        await asyncio.sleep(2.0)
        r = values(agent)
        for name in ("lat_deg", "lon_deg", "alt_amsl_m", "alt_rel_home_m", "alt_agl_m",
                     "heading_deg", "roll_deg", "pitch_deg", "yaw_deg", "vel_n_m_s",
                     "vel_e_m_s", "vel_d_m_s", "ground_speed_m_s", "battery_remaining_pct",
                     "battery_voltage_v", "gps_num_satellites", "gps_fix_type", "armed",
                     "flight_mode", "landed_state", "in_air", "health_all_ok"):
            assert r[name].state is A.VALUE, (name, r[name])
        assert 0.0 <= r["heading_deg"].value < 360.0
        assert 0.0 <= r["battery_remaining_pct"].value <= 100.0   # percent, not a 0..1 fraction
        assert r["battery_remaining_pct"].value > 1.0
        assert r["armed"].value is False and r["in_air"].value is False
        # Observed in this SIH build: these are NaN, and must be UNAVAILABLE, never zero.
        assert r["battery_temp_c"].state is A.UNAVAILABLE and r["battery_temp_c"].reason == "nan"
        status = agent.latest_status
        assert status.flight_phase.value == "on_ground_disarmed" and status.gps_class.value == "fix_3d"
    finally:
        agent.request_stop()
        assert await asyncio.wait_for(run, 8.0) == 0


async def test_read_only_the_vehicle_state_never_changes_during_monitoring(px4):
    agent, events = make_agent()
    run = asyncio.create_task(agent.run())
    try:
        assert await wait_for(lambda: agent.link.state is LinkState.CONNECTED, 10.0) is not None
        await wait_for(lambda: values(agent).get("armed") and values(agent)["armed"].state is A.VALUE, 10.0)
        await asyncio.sleep(12.0)
    finally:
        agent.request_stop()
        await asyncio.wait_for(run, 8.0)
    transitions = [(p.subject, p.from_state, p.to_state) for _, k, p in events if k == "transition"]
    assert transitions == [("link", "connecting", "connected")], transitions
    log = px4.log_text().lower()
    for forbidden in ("armed by", "disarmed", "takeoff detected", "landing detected",
                      "flight mode", "mission", "return to launch", "rtl"):
        assert forbidden not in log, f"PX4 log shows '{forbidden}' during read-only monitoring"
    final = values(agent)
    assert final["armed"].value is False and final["flight_mode"].value == "HOLD"


async def test_loss_and_reconnection_cycles(px4):
    agent, events = make_agent()
    run = asyncio.create_task(agent.run())
    timings = []
    try:
        assert await wait_for(lambda: agent.link.state is LinkState.CONNECTED, 10.0) is not None
        for cycle in range(CYCLES):
            assert await wait_for(lambda: values(agent).get("lat_deg")
                                  and values(agent)["lat_deg"].state is A.VALUE, 15.0) is not None
            tasks_before = len(asyncio.all_tasks())
            fds_before = len(os.listdir("/proc/self/fd"))
            px4.stop()
            lost = await wait_for(lambda: agent.link.state is LinkState.DISCONNECTED, 20.0)
            assert lost is not None, f"cycle {cycle}: loss not detected within 20 s"
            assert await wait_for(lambda: agent.latest_snapshot.link is LinkState.DISCONNECTED, 2.0) is not None
            snap = agent.latest_snapshot
            assert all(r.state is A.DISCONNECTED for r in snap.readings.values())
            assert all(r.value is None for r in snap.readings.values())
            assert snap.readings["lat_deg"].last_value is not None

            px4.start()
            back = await wait_for(lambda: agent.link.state is LinkState.CONNECTED, 15.0)
            assert back is not None, f"cycle {cycle}: no reconnect within 15 s of PX4 ready"
            ok = await wait_for(lambda: all(
                values(agent)[n].state is A.VALUE for n in
                ("lat_deg", "heading_deg", "roll_deg", "vel_n_m_s", "battery_voltage_v",
                 "gps_fix_type", "armed", "flight_mode", "health_all_ok")), 15.0)
            assert ok is not None, f"cycle {cycle}: streams did not all return to VALUE"
            timings.append({"cycle": cycle + 1, "loss_detected_s": round(lost, 2),
                            "reconnected_s": round(back, 2), "streams_value_s": round(back + ok, 2),
                            "tasks_delta": len(asyncio.all_tasks()) - tasks_before,
                            "fd_delta": len(os.listdir("/proc/self/fd")) - fds_before})
    finally:
        agent.request_stop()
        assert await asyncio.wait_for(run, 8.0) == 0
    print("\nSITL CYCLE TIMINGS:", timings)
    assert all(t["tasks_delta"] <= 0 for t in timings), timings
    assert all(t["fd_delta"] <= 5 for t in timings), timings   # no descriptor leak per cycle
    link = [(p.from_state, p.to_state) for _, k, p in events if k == "transition" and p.subject == "link"]
    assert link == [("connecting", "connected")] + [("connected", "disconnected"),
                                                    ("disconnected", "connected")] * CYCLES
