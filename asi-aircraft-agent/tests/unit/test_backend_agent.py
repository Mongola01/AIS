"""End-to-end with the real Agent wiring: MOCK PX4 source -> agent -> backend service ->
fake backend. Covers publishing, mission sync, network interruption/recovery, shutdown,
secret redaction in logs, and that Stage 3 behaviour is unchanged with the backend off."""

import asyncio
import base64
import io
import json
import logging
from pathlib import Path

import pytest

from app.adapters.mock_source import MockSource
from app.communication.service import BackendService
from app.core.clock import SystemClock
from app.core.config import ConfigError, LoggingSettings, load_settings
from app.core.lifecycle import Agent
from app.core.logging import configure_logging, get_logger, register_secret
from tests.unit.fake_backend import FakeBackend
from tests.unit.mission_factory import KEY_ID, Signer
from tests.unit.storage_helpers import temp_db_path
from tests.unit.test_lifecycle import Feeder, wait_for

CONFIG = Path(__file__).resolve().parents[2] / "config"
DEVICE = "ASI-TEST-01"  # aircraft_id in config/testing.toml
KEY = bytes(range(32))
KEY_B64 = base64.b64encode(KEY).decode()


async def wait_for_async(read, ok, timeout=5.0, step=0.05):
    loop = asyncio.get_running_loop()
    end = loop.time() + timeout
    while loop.time() < end:
        if ok(await read()):
            return True
        await asyncio.sleep(step)
    return ok(await read())


def backend_settings(signer, **extra):
    over = dict(
        display={"mode": "off"},
        backend={"enabled": True, "base_url": "http://127.0.0.1:8080",
                 "allow_plain_http_loopback": True, "device_key_base64": KEY_B64,
                 "max_attempts": 2, "backoff_initial_s": 0.05, "backoff_max_s": 0.1},
        publish={"telemetry_interval_s": 0.5, "status_interval_s": 1.0},
        mission={"sync_interval_s": 1.0, "trusted_key_ids": [KEY_ID],
                 "pinned_public_keys": {KEY_ID: signer.spki_b64}},
        storage={"path": str(temp_db_path()), "synchronous": "NORMAL",
                 "enqueue_flush_interval_s": 0.1, "retry_initial_s": 0.2, "retry_max_s": 0.5},
    )
    over.update(extra)
    return load_settings(environment="testing", config_dir=CONFIG, **over)


def make(fake, signer, **extra):
    settings = backend_settings(signer, **extra)
    clock = SystemClock()
    source = MockSource(clock)
    service = BackendService(settings, transport=fake.transport())
    agent = Agent(settings, source=source, clock=clock, out=io.StringIO(), backend=service)
    return agent, source, service


@pytest.fixture
def fake():
    return FakeBackend(devices={DEVICE: KEY})


async def test_agent_publishes_telemetry_status_events_and_syncs_missions(fake):
    signer = Signer()
    env = signer.envelope()
    fake.missions = [env]
    agent, source, service = make(fake, signer)
    run = asyncio.create_task(agent.run())
    feeder = Feeder(source)
    source.link(True)
    feeder.start()
    try:
        assert await wait_for(lambda: len(fake.telemetry) >= 2 and DEVICE in fake.status
                              and env["id"] in service.missions.held, timeout=6)
        assert fake.status[DEVICE]["linkState"] == "connected"
        assert fake.status[DEVICE]["armed"] is False
        record = next(iter(fake.telemetry.values()))
        assert record["altitudeReference"] == "HOME_RELATIVE" and record["tempC"] is None
        assert record["battery"] == 80.0
        texts = [e["text"] for e in fake.events.values()]
        assert any(t.startswith("link: connecting -> connected") for t in texts)
        assert fake.auth_failures == 0
    finally:
        await feeder.stop()
        agent.request_stop()
        await asyncio.wait_for(run, 8)


async def test_network_interruption_and_recovery_end_to_end(fake):
    signer = Signer()
    agent, source, service = make(fake, signer)
    run = asyncio.create_task(agent.run())
    feeder = Feeder(source)
    source.link(True)
    feeder.start()
    try:
        assert await wait_for(lambda: len(fake.telemetry) >= 1, timeout=5)
        fake.down = True
        stored_before = len(fake.telemetry)
        await asyncio.sleep(2.0)
        assert len(fake.telemetry) == stored_before
        assert await service.outbox.pending("telemetry") >= 1  # stored while the backend is down
        fake.down = False
        assert await wait_for_async(lambda: service.outbox.pending("telemetry"), lambda n: n <= 1,
                                    timeout=6)
        seqs = sorted(k[2] for k in fake.telemetry)
        assert len(seqs) > stored_before and len(seqs) == len(set(seqs))
    finally:
        await feeder.stop()
        agent.request_stop()
        await asyncio.wait_for(run, 8)


async def test_px4_link_loss_is_reported_as_status_and_event(fake):
    signer = Signer()
    agent, source, service = make(fake, signer)
    run = asyncio.create_task(agent.run())
    feeder = Feeder(source)
    source.link(True)
    feeder.start()
    try:
        assert await wait_for(lambda: fake.status.get(DEVICE, {}).get("linkState") == "connected",
                              timeout=5)
        feeder.enabled = False
        source.link(False)
        assert await wait_for(
            lambda: fake.status.get(DEVICE, {}).get("linkState") == "disconnected", timeout=5)
        assert await wait_for(lambda: any("-> disconnected" in e["text"]
                                          for e in fake.events.values()), timeout=5)
        assert fake.status[DEVICE]["armed"] is None  # nothing live while disconnected
    finally:
        await feeder.stop()
        agent.request_stop()
        await asyncio.wait_for(run, 8)


async def test_shutdown_flushes_and_closes_cleanly(fake):
    signer = Signer()
    agent, source, service = make(fake, signer,
                                  publish={"telemetry_interval_s": 30, "status_interval_s": 25})
    run = asyncio.create_task(agent.run())
    feeder = Feeder(source)
    source.link(True)
    feeder.start()
    await asyncio.sleep(1.5)
    await feeder.stop()
    agent.request_stop()
    assert await asyncio.wait_for(run, 8) == 0
    assert len(fake.telemetry) >= 1 and DEVICE in fake.status  # final flush delivered
    assert service.client._http.is_closed


def test_stage_3_agent_has_no_backend_when_disabled():
    settings = load_settings(environment="testing", config_dir=CONFIG, display={"mode": "off"})
    agent = Agent(settings, source=MockSource(SystemClock()), out=io.StringIO())
    assert agent.backend is None and agent.observers == []


def test_unreadable_or_bad_key_is_a_config_error(tmp_path):
    signer = Signer()
    missing = tmp_path / "nope.key"
    s = backend_settings(signer, backend={"enabled": True, "base_url": "https://x.example",
                                          "device_key_file": str(missing)})
    with pytest.raises(ConfigError, match="cannot be read"):
        BackendService(s)
    short = tmp_path / "short.key"
    short.write_text(base64.b64encode(b"x" * 8).decode())
    short.chmod(0o600)
    s = backend_settings(signer, backend={"enabled": True, "base_url": "https://x.example",
                                          "device_key_file": str(short)})
    with pytest.raises(ConfigError, match="at least 32 bytes"):
        BackendService(s)


def test_key_file_is_supported(tmp_path, fake):
    keyfile = tmp_path / "device.key"
    keyfile.write_text(KEY_B64 + "\n")
    keyfile.chmod(0o600)
    s = backend_settings(Signer(), backend={"enabled": True, "base_url": "https://x.example",
                                            "device_key_file": str(keyfile)})
    service = BackendService(s, transport=fake.transport())
    assert service.signer.device_id == DEVICE


# ---- secret redaction ---------------------------------------------------------------------
@pytest.fixture
def json_logs(tmp_path):
    path = tmp_path / "agent.log"
    configure_logging(LoggingSettings(level="DEBUG", format="json", file=path), DEVICE)
    yield path
    root = logging.getLogger()
    for handler in list(root.handlers):
        handler.close()
        root.removeHandler(handler)


async def test_secrets_never_appear_in_logs(json_logs, fake):
    signer = Signer()
    # Wrong key on the backend side -> auth failure logs; skew -> correction logs.
    fake.devices = {DEVICE: b"\x07" * 32}
    fake.server_skew_s = 400
    settings = backend_settings(signer)
    service = BackendService(settings, transport=fake.transport())
    from app.communication.client import AuthenticationError
    with pytest.raises(AuthenticationError):
        await service.client.post_json("/api/v1/drone/status", {"linkState": "unknown"}, op="t")
    # A careless log call carrying secrets must still be scrubbed.
    log = get_logger("test")
    signature = fake.requests[-1].headers["X-Device-Signature"]
    register_secret(signature)
    log.info("careless", device_key=KEY_B64, note=f"key={KEY_B64}", hmac=signature,
             nested={"password": "hunter2", "ok": "visible"}, sig_in_text=f"sig {signature}")
    log.error("careless_raw", detail=f"raw={KEY.hex()}")
    await service.client.close()
    text = json_logs.read_text()
    lines = [json.loads(line) for line in text.splitlines()]
    assert any(line["event"] == "backend.request_failed" for line in lines)
    assert any(line["event"] == "backend.clock_skew_corrected" for line in lines)
    for request in fake.requests:
        assert request.headers["X-Device-Signature"] not in text
        assert request.headers["X-Device-Nonce"] not in text
    assert KEY_B64 not in text and KEY.hex() not in text and "hunter2" not in text
    assert '"ok": "visible"' in text and "<redacted>" in text


# ---- Stage 5: store-and-forward across restarts -------------------------------------------
def storage_cfg(path, **extra):
    cfg = {"path": str(path), "synchronous": "NORMAL", "enqueue_flush_interval_s": 0.1,
           "retry_initial_s": 0.2, "retry_max_s": 0.5}
    cfg.update(extra)
    return cfg


async def run_agent_for(fake, signer, seconds, **extra):
    agent, source, service = make(fake, signer, **extra)
    run = asyncio.create_task(agent.run())
    feeder = Feeder(source)
    source.link(True)
    feeder.start()
    try:
        await asyncio.sleep(seconds)
    finally:
        await feeder.stop()
        agent.request_stop()
        assert await asyncio.wait_for(run, 10) == 0
    return service


async def test_records_stored_during_an_outage_are_delivered_after_a_restart(fake):
    signer = Signer()
    path = temp_db_path()
    fake.down = True
    first = await run_agent_for(fake, signer, 2.0,
                                storage=storage_cfg(path, recovered_after_s=0.5))
    assert fake.telemetry == {}
    stored = first.mapper._last_seq
    persisted = first.mapper.stats.records  # telemetry records queued (events are separate)
    assert stored > 0 and persisted >= 2

    fake.down = False
    agent, source, service = make(fake, signer, storage=storage_cfg(path, recovered_after_s=0.5))
    assert service.mapper._last_seq >= stored  # sequence continues after the restart
    run = asyncio.create_task(agent.run())
    feeder = Feeder(source)
    source.link(True)
    feeder.start()
    try:
        assert await wait_for(lambda: len(fake.telemetry) >= persisted, timeout=8)
        recovered = [r for r in fake.telemetry.values() if r["seq"] <= stored]
        assert len(recovered) == persisted
        assert all(r["source"] == "recovered" for r in recovered)
        seqs = [k[2] for k in fake.telemetry]
        assert len(seqs) == len(set(seqs))
        new = [s for s in seqs if s > stored]
        assert all(s > stored for s in new)
    finally:
        await feeder.stop()
        agent.request_stop()
        assert await asyncio.wait_for(run, 10) == 0
    assert (await service_counts(path))["losses"] == {}


async def service_counts(path):
    from tests.unit.storage_helpers import temp_outbox
    return await temp_outbox(path).counts()


async def test_verified_missions_are_restored_after_a_restart_while_offline(fake):
    signer = Signer()
    path = temp_db_path()
    env = signer.envelope()
    fake.missions = [env]
    agent, source, service = make(fake, signer, storage=storage_cfg(path))
    run = asyncio.create_task(agent.run())
    try:
        assert await wait_for(lambda: env["id"] in service.missions.held, timeout=6)
    finally:
        agent.request_stop()
        await asyncio.wait_for(run, 10)
    fake.down = True
    _, _, again = make(fake, signer, storage=storage_cfg(path))
    assert env["id"] in again.missions.held  # re-verified from storage, no backend needed
    await again.client.close()
    await asyncio.to_thread(again.gateway.close)


async def test_shutdown_with_the_backend_down_retains_everything(fake):
    signer = Signer()
    path = temp_db_path()
    fake.down = True
    service = await run_agent_for(fake, signer, 1.5, storage=storage_cfg(path))
    persisted = service.mapper.stats.records
    assert persisted >= 1 and not service.gateway.running
    counts = await service_counts(path)
    assert counts["outbox"]["telemetry"]["pending"] == persisted
    assert counts["losses"] == {}


async def test_telemetry_is_attributed_to_the_active_verified_mission(fake):
    """Before a mission is held, records go with missionId null; once a verified mission is
    held they carry its id, so the operator stream and mission history show them."""
    signer = Signer()
    env = signer.envelope()
    fake.assigned_missions.add(env["id"])
    agent, source, service = make(fake, signer, storage=storage_cfg(temp_db_path()))
    run = asyncio.create_task(agent.run())
    feeder = Feeder(source)
    source.link(True)
    feeder.start()
    try:
        assert await wait_for(lambda: len(fake.telemetry) >= 2, timeout=6)
        assert all(scope == NULL_SCOPE for (_, scope, _) in fake.telemetry)
        fake.missions = [env]
        assert await wait_for(lambda: any(scope == env["id"] for (_, scope, _) in fake.telemetry),
                              timeout=8)
        assert service.missions.active_mission_id == env["id"]
    finally:
        await feeder.stop()
        agent.request_stop()
        await asyncio.wait_for(run, 8)


NULL_SCOPE = "00000000-0000-0000-0000-000000000000"
