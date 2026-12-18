"""Stage 6: command verification, safety policy, durable lifecycle, execution, acknowledgements.

The executor is a mock unless stated; PX4 execution is exercised through the guarded
action capability with a fake MAVSDK action plugin."""

from __future__ import annotations

import asyncio
import base64
from datetime import datetime, timedelta, timezone

import pytest

from app.commands.acks import AckPublisher
from app.commands.executor import ExecutionResult, MockExecutor, Px4FlightExecutor
from app.commands.policy import VehicleState, evaluate
from app.commands.processor import CommandProcessor
from app.communication.client import BackendClient
from app.communication.signing import DeviceSigner
from app.core.config import BackendSettings, CommandSettings
from app.mission import verifier as V
from app.mission.keys import KeyStore
from app.storage.commands import CommandStore, InvalidTransition
from tests.unit.fake_backend import FakeBackend
from tests.unit.mission_factory import AIRCRAFT, KEY_ID, Signer, instant
from tests.unit.storage_helpers import open_gateway, temp_db_path
from app.storage.outbox import Limits, Outbox

CMD_KEY = "command-key-2026-01"
DKEY = bytes(range(32))
MISSION = "7d0f3b7e-5c11-4c63-9a55-5b8f6a0c9e21"


def now() -> datetime:
    return datetime.now(timezone.utc)


def flying(**over) -> VehicleState:
    base = dict(at=now(), link_connected=True, armed=True, flight_mode="POSCTL", in_air=True,
                failsafe_suspected=False)
    base.update(over)
    return VehicleState(**base)


class Rig:
    """Processor + durable store + outbox on one temporary database."""

    def __init__(self, path=None, *, enabled=True, state=None, executor=None, held=None,
                 cmd_signer=None, revoked=(), **settings):
        self.path = path or temp_db_path()
        self.gateway = open_gateway(self.path)
        self.outbox = Outbox(self.gateway, AIRCRAFT, Limits())
        self.store = CommandStore(self.gateway, AIRCRAFT)
        self.signer = cmd_signer or Signer(CMD_KEY)
        self.keys = KeyStore([CMD_KEY], {CMD_KEY: self.signer.spki_b64}, purpose="command",
                             revoked_key_ids=list(revoked))
        self.settings = CommandSettings(execution_enabled=enabled, trusted_key_ids=[CMD_KEY],
                                        **settings)
        self.state = state if state is not None else flying()
        self.executor = executor or MockExecutor()
        self.held = set(held if held is not None else {MISSION})
        self.aborted: list[str] = []
        self.processor = CommandProcessor(
            store=self.store, keys=self.keys, settings=self.settings, aircraft_id=AIRCRAFT,
            executor=self.executor, state_provider=lambda: self.state, now=now,
            held_missions=lambda: self.held, abort_mission=self._abort)

    def _abort(self, mission_id):
        self.aborted.append(mission_id)
        self.held.discard(mission_id)

    def command(self, **kw):
        kw.setdefault("mission_id", MISSION)
        return self.signer.command(**kw)

    async def acks(self):
        rows = await self.outbox.due({"command_ack": 100}, group_by_mission=False)
        return [r.payload for r in rows]


@pytest.fixture
def rig():
    return Rig()


# ---- verification and identity ------------------------------------------------------------
async def test_valid_command_is_executed_once_and_acknowledged(rig):
    cmd = rig.command(command_type="loiter")
    assert await rig.processor.process(cmd) == "succeeded"
    assert rig.executor.calls == [("hold", "HOLD")]
    assert await rig.acks() == [{"commandId": cmd["id"], "outcome": "acknowledged"}]
    record = await rig.store.get(cmd["id"])
    assert [h[0] for h in record.history] == ["received", "validated", "accepted", "executing",
                                              "succeeded"]


@pytest.mark.parametrize("make, reason", [
    (lambda r: r.command(sign_with=Signer()), V.BAD_COMMAND_SIGNATURE),
    (lambda r: r.command(signed=False), V.MISSING_AUTHORIZATION),
    (lambda r: r.command(aircraft_id="ASI-OTHER-99"), V.WRONG_AIRCRAFT),
    (lambda r: r.command(commandType="abort"), V.COMMAND_MISMATCH),
    (lambda r: r.command(extra=1), V.INVALID_COMMAND),
])
async def test_invalid_commands_are_rejected_acknowledged_and_never_executed(rig, make, reason):
    cmd = make(rig)
    assert await rig.processor.process(cmd) == "rejected"
    assert rig.executor.calls == []
    assert await rig.acks() == [{"commandId": cmd["id"], "outcome": "rejected",
                                 "reasonCode": reason}]


async def test_tampered_delivered_type_is_rejected(rig):
    cmd = rig.command(command_type="loiter")
    cmd["type"] = "rtl"          # the unsigned field was changed in transit
    assert await rig.processor.process(cmd) == "rejected"
    assert (await rig.acks())[0]["reasonCode"] == V.COMMAND_MISMATCH


async def test_mission_key_cannot_authorise_a_command():
    mission_signer = Signer(KEY_ID)
    rig = Rig()
    cmd = rig.command()
    cmd["authorization"] = mission_signer.signed({"type": "asi.command"})  # mission key id
    assert await rig.processor.process(cmd) == "rejected"
    assert (await rig.acks())[0]["reasonCode"] == V.UNKNOWN_KEY_ID


def test_command_key_cannot_sign_a_mission():
    mission_keys = KeyStore([KEY_ID], {}, purpose="mission")
    command_signer = Signer(CMD_KEY)
    env = command_signer.envelope()
    out = V.verify_envelope(env, mission_keys, now(), aircraft_id=AIRCRAFT, max_age_s=3600,
                            future_tolerance_s=300)
    assert out.reason == V.UNKNOWN_KEY_ID


def test_key_purposes_are_enforced_when_keys_are_fetched():
    from app.mission.keys import KeyError_
    mission = Signer(KEY_ID)
    command = Signer(CMD_KEY)
    body = {**mission.keys_response(), "purpose": "mission",
            "keys": [{**mission.keys_response(), "purpose": "mission"},
                     {**command.keys_response(), "purpose": "command"}]}
    mission_store = KeyStore([KEY_ID], {}, purpose="mission")
    command_store = KeyStore([CMD_KEY], {}, purpose="command")
    assert [k.key_id for k in mission_store.offer_response(body)] == [KEY_ID]
    assert [k.key_id for k in command_store.offer_response(body)] == [CMD_KEY]
    with pytest.raises(KeyError_, match="purpose"):
        command_store.offer_fetched({**command.keys_response(), "purpose": "mission"})
    with pytest.raises(KeyError_, match="purpose"):
        mission_store.offer_fetched({**mission.keys_response(), "purpose": "command"})


def test_overlapping_mission_and_command_key_ids_are_a_config_error():
    from pathlib import Path

    from pydantic import ValidationError

    from app.core.config import load_settings
    cfg = Path(__file__).resolve().parents[2] / "config"
    with pytest.raises(ValidationError, match="one purpose only"):
        load_settings(environment="testing", config_dir=cfg,
                      backend={"enabled": True, "base_url": "http://127.0.0.1:1",
                               "allow_plain_http_loopback": True,
                               "device_key_base64": base64.b64encode(DKEY).decode()},
                      mission={"trusted_key_ids": ["shared"]},
                      commands={"trusted_key_ids": ["shared"]})


async def test_revoked_command_key_is_refused():
    rig = Rig(revoked=[CMD_KEY])
    cmd = rig.command()
    assert await rig.processor.process(cmd) == "rejected"
    assert (await rig.acks())[0]["reasonCode"] == V.REVOKED_KEY


# ---- time --------------------------------------------------------------------------------------
async def test_expired_command_is_recorded_as_expired(rig):
    cmd = rig.command(expires_in=timedelta(seconds=-1))
    assert await rig.processor.process(cmd) == "expired"
    assert (await rig.acks())[0]["reasonCode"] == V.COMMAND_EXPIRED
    assert rig.executor.calls == []


async def test_future_dated_command_is_rejected(rig):
    cmd = rig.command(createdAt=instant(now() + timedelta(minutes=10)),
                      expiresAt=instant(now() + timedelta(minutes=11)))
    assert await rig.processor.process(cmd) == "rejected"
    assert (await rig.acks())[0]["reasonCode"] == V.COMMAND_NOT_YET_VALID


async def test_command_older_than_the_local_maximum_age_is_expired():
    rig = Rig(max_age_s=30)
    cmd = rig.command(createdAt=instant(now() - timedelta(minutes=5)),
                      expiresAt=instant(now() + timedelta(minutes=1)))
    assert await rig.processor.process(cmd) == "expired"


# ---- replay, duplicates, restart ------------------------------------------------------------
async def test_duplicate_delivery_never_executes_twice(rig):
    cmd = rig.command()
    assert await rig.processor.process(cmd) == "succeeded"
    assert await rig.processor.process(dict(cmd)) == "duplicate"
    rig.processor.submit(cmd)  # in-memory fast path: not even queued again
    assert rig.processor._queue.empty()
    assert len(rig.executor.calls) == 1 and rig.processor.stats.duplicates == 1


async def test_replay_after_restart_is_refused_durably():
    first = Rig()
    cmd = first.command()
    assert await first.processor.process(cmd) == "succeeded"
    first.gateway.close()
    again = Rig(first.path)
    assert await again.processor.process(cmd) == "duplicate"
    assert again.executor.calls == []


async def test_restart_during_execution_never_re_executes_and_reports_unknown_outcome():
    first = Rig()
    cmd = first.command()
    await first.store.receive(cmd["id"], mission_id=MISSION, command_type="rtl",
                              expires_at=cmd["expiresAt"], authorization_sha256=None)
    for state in ("validated", "accepted", "executing"):
        await first.store.transition(cmd["id"], state)
    other = first.command()
    await first.store.receive(other["id"], mission_id=MISSION, command_type="rtl",
                              expires_at=other["expiresAt"], authorization_sha256=None)
    first.gateway.close()                              # crash
    again = Rig(first.path)
    recovered = dict(again.processor.recover_blocking())
    assert recovered == {cmd["id"]: "failed", other["id"]: "rejected"}
    acks = {a["commandId"]: a["reasonCode"] for a in await again.acks()}
    assert acks == {cmd["id"]: "outcome_unknown_after_restart",
                    other["id"]: "interrupted_by_restart"}
    assert await again.processor.process(cmd) == "duplicate"
    assert again.executor.calls == []


async def test_final_states_are_immutable(rig):
    cmd = rig.command()
    await rig.processor.process(cmd)
    with pytest.raises(InvalidTransition):
        await rig.store.transition(cmd["id"], "executing")


# ---- allowlist, parameters, mission association, disabled -----------------------------------
async def test_command_type_outside_the_allowlist_is_rejected():
    rig = Rig(allowed_types=["rtl"])
    cmd = rig.command(command_type="loiter")
    assert await rig.processor.process(cmd) == "rejected"
    assert (await rig.acks())[0]["reasonCode"] == "type_not_allowed"


async def test_unsupported_command_type_is_rejected(rig):
    cmd = rig.command(command_type="takeoff")
    assert await rig.processor.process(cmd) == "rejected"
    assert (await rig.acks())[0]["reasonCode"] == "type_not_allowed"
    assert rig.executor.calls == []


async def test_unexpected_parameters_are_rejected(rig):
    cmd = rig.command()
    cmd["params"] = {"altitude": 500}
    assert await rig.processor.process(cmd) == "rejected"
    assert (await rig.acks())[0]["reasonCode"] == V.INVALID_PARAMETERS


async def test_command_for_a_mission_that_is_not_held_is_rejected():
    rig = Rig(held=set())
    cmd = rig.command()
    assert await rig.processor.process(cmd) == "rejected"
    assert (await rig.acks())[0]["reasonCode"] == "unknown_mission"


async def test_execution_is_disabled_by_default():
    assert CommandSettings().execution_enabled is False
    rig = Rig(enabled=False)
    cmd = rig.command()
    assert await rig.processor.process(cmd) == "rejected"
    assert rig.executor.calls == []
    assert (await rig.acks())[0]["reasonCode"] == "execution_disabled"


# ---- local safety policy ------------------------------------------------------------------------
@pytest.mark.parametrize("ctype, state, reason", [
    ("loiter", None, "px4_unavailable"),
    ("loiter", dict(link_connected=False), "px4_unavailable"),
    ("loiter", dict(at=now() - timedelta(seconds=30)), "vehicle_state_stale"),
    ("rtl", dict(failsafe_suspected=True), "failsafe_active"),
    ("rtl", dict(flight_mode="LAND"), "landing_in_progress"),
    ("loiter", dict(armed=None), "vehicle_state_unknown"),
    ("loiter", dict(armed=False, in_air=False), "not_armed"),
    ("rtl", dict(in_air=False), "not_in_air"),
    ("loiter", dict(flight_mode="RETURN_TO_LAUNCH"), "would_override_return"),
    ("abort", dict(in_air=False), "armed_on_ground"),
])
async def test_safety_policy_rejections(ctype, state, reason):
    rig = Rig(state=None if state is None else flying(**state))
    if state is None:
        rig.state = None
    cmd = rig.command(command_type=ctype)
    assert await rig.processor.process(cmd) == "rejected"
    assert (await rig.acks())[0]["reasonCode"] == reason
    assert rig.executor.calls == []


def test_policy_maps_commands_to_px4_modes():
    assert evaluate("loiter", flying(), now(), max_state_age_s=3).expect_mode == "HOLD"
    assert evaluate("rtl", flying(), now(), max_state_age_s=3).action == "return_to_launch"
    assert evaluate("abort", flying(), now(), max_state_age_s=3).expect_mode == "RETURN_TO_LAUNCH"
    disarmed = evaluate("abort", flying(armed=False, in_air=False), now(), max_state_age_s=3)
    assert disarmed.allowed and disarmed.action is None


async def test_abort_in_flight_returns_and_drops_the_mission(rig):
    cmd = rig.command(command_type="abort")
    assert await rig.processor.process(cmd) == "succeeded"
    assert rig.executor.calls == [("return_to_launch", "RETURN_TO_LAUNCH")]
    assert rig.aborted == [MISSION]


async def test_abort_on_the_ground_drops_the_mission_without_a_flight_request():
    rig = Rig(state=flying(armed=False, in_air=False))
    cmd = rig.command(command_type="abort")
    assert await rig.processor.process(cmd) == "succeeded"
    assert rig.executor.calls == [] and rig.aborted == [MISSION]


# ---- execution failures --------------------------------------------------------------------------
async def test_executor_failure_is_reported_never_as_success():
    rig = Rig(executor=MockExecutor(results=[ExecutionResult(False, "px4_command_denied")]))
    cmd = rig.command()
    assert await rig.processor.process(cmd) == "failed"
    assert (await rig.acks())[0] == {"commandId": cmd["id"], "outcome": "rejected",
                                     "reasonCode": "execution_failed:px4_command_denied"}


async def test_executor_exception_is_a_failure():
    class Broken:
        async def execute(self, action, expect):
            raise RuntimeError("boom")

    rig = Rig(executor=Broken())
    cmd = rig.command()
    assert await rig.processor.process(cmd) == "failed"
    assert (await rig.acks())[0]["reasonCode"] == "execution_failed:executor_error"


class FakeActions:
    def __init__(self, ok=True, delay=0.0, code="accepted"):
        self.ok, self.delay, self.code, self.calls = ok, delay, code, []

    async def request(self, name):
        from app.aircraft.readonly_guard import FlightActionOutcome
        self.calls.append(name)
        await asyncio.sleep(self.delay)
        return FlightActionOutcome(self.ok, self.code)


async def test_px4_executor_confirms_the_flight_mode_before_success():
    state = {"s": flying(flight_mode="POSCTL")}
    actions = FakeActions()
    ex = Px4FlightExecutor(lambda: actions, lambda: state["s"], execution_timeout_s=1,
                           confirm_timeout_s=1, poll_s=0.01)

    async def mode_changes():
        await asyncio.sleep(0.05)
        state["s"] = flying(flight_mode="HOLD")

    asyncio.create_task(mode_changes())
    result = await ex.execute("hold", "HOLD")
    assert result.ok and result.code == "confirmed" and actions.calls == ["hold"]


@pytest.mark.parametrize("actions, state, code", [
    (None, flying(), "px4_unavailable"),
    (FakeActions(ok=False, code="px4_command_denied"), flying(), "px4_command_denied"),
    (FakeActions(delay=1.0), flying(), "execution_timeout"),
    (FakeActions(), flying(flight_mode="POSCTL"), "mode_not_confirmed"),
])
async def test_px4_executor_failures(actions, state, code):
    ex = Px4FlightExecutor(lambda: actions, lambda: state, execution_timeout_s=0.1,
                           confirm_timeout_s=0.1, poll_s=0.01)
    result = await ex.execute("hold", "HOLD")
    assert not result.ok and result.code == code


# ---- acknowledgement delivery ---------------------------------------------------------------------
def ack_client(fake):
    s = BackendSettings(enabled=True, base_url="http://127.0.0.1:8080",
                        allow_plain_http_loopback=True,
                        device_key_base64=base64.b64encode(DKEY).decode(), max_attempts=2,
                        backoff_initial_s=0.01, backoff_max_s=0.02)
    return BackendClient(s, DeviceSigner(AIRCRAFT, DKEY), transport=fake.transport())


async def test_acknowledgements_reach_the_backend_and_are_retried_after_failure():
    fake = FakeBackend(devices={AIRCRAFT: DKEY})
    rig = Rig()
    ok, bad = rig.command(), rig.command(sign_with=Signer())
    fake.commands = [ok, bad]
    fake.sync_body()                                       # backend marks them delivered
    await rig.processor.process(ok)
    await rig.processor.process(bad)
    client = ack_client(fake)
    pub = AckPublisher(client, rig.outbox, interval_s=1, retry_initial_s=0.01, retry_max_s=0.02)
    fake.down = True
    assert await pub.flush() is False
    assert fake.command_status[ok["id"]] == "delivered"   # nothing lost, still pending
    fake.down = False
    await asyncio.sleep(0.05)
    assert await pub.flush()
    assert fake.command_status == {ok["id"]: "acknowledged", bad["id"]: "rejected"}
    assert fake.command_reasons[bad["id"]] == V.BAD_COMMAND_SIGNATURE
    assert await pub.flush() is None                       # delivered once, remembered
    assert len(await rig.outbox.due({"command_ack": 10}, group_by_mission=False)) == 0
    assert (await rig.outbox.counts())["outbox"]["command_ack"] == {"delivered": 2}
    await client.close()


async def test_acknowledgement_survives_a_restart_before_delivery():
    first = Rig()
    cmd = first.command()
    await first.processor.process(cmd)
    first.gateway.close()
    fake = FakeBackend(devices={AIRCRAFT: DKEY})
    fake.commands = [cmd]
    fake.sync_body()
    again = Rig(first.path)
    client = ack_client(fake)
    assert await AckPublisher(client, again.outbox, interval_s=1).flush()
    assert fake.command_status[cmd["id"]] == "acknowledged"
    await client.close()


# ---- end to end through the agent's backend service --------------------------------------------------
async def test_agent_executes_an_approved_command_and_the_backend_sees_the_outcome():
    from tests.unit.test_backend_agent import make, storage_cfg
    fake = FakeBackend(devices={AIRCRAFT: KEY_BYTES})
    mission_signer, command_signer = Signer(KEY_ID), Signer(CMD_KEY)
    env = mission_signer.envelope()
    fake.missions = [env]
    cmd = command_signer.command(command_type="rtl")
    cmd["missionId"] = env["id"]
    cmd["authorization"] = command_signer.signed(
        {"type": "asi.command", "schemaVersion": 1, "commandId": cmd["id"], "missionId": env["id"],
         "aircraftId": AIRCRAFT, "commandType": "rtl", "priority": 10,
         "createdAt": cmd["createdAt"], "expiresAt": cmd["expiresAt"]})
    agent, source, service = make(
        fake, mission_signer, storage=storage_cfg(temp_db_path()),
        commands={"execution_enabled": True, "trusted_key_ids": [CMD_KEY],
                  "pinned_public_keys": {CMD_KEY: command_signer.spki_b64}})
    executor = MockExecutor()
    service.set_executor(executor)
    run = asyncio.create_task(agent.run())
    try:
        from tests.unit.test_lifecycle import wait_for
        assert await wait_for(lambda: env["id"] in service.missions.held, timeout=6)
        service.commands._state = lambda: flying()  # simulated airborne vehicle for the policy
        fake.commands = [cmd]
        assert await wait_for(lambda: fake.command_status.get(cmd["id"]) == "acknowledged",
                              timeout=8)
        assert executor.calls == [("return_to_launch", "RETURN_TO_LAUNCH")]
    finally:
        agent.request_stop()
        await asyncio.wait_for(run, 10)


async def test_agent_with_execution_disabled_rejects_and_never_executes():
    from tests.unit.test_backend_agent import make, storage_cfg
    from tests.unit.test_lifecycle import wait_for
    fake = FakeBackend(devices={AIRCRAFT: KEY_BYTES})
    mission_signer, command_signer = Signer(KEY_ID), Signer(CMD_KEY)
    env = mission_signer.envelope()
    fake.missions = [env]
    agent, source, service = make(
        fake, mission_signer, storage=storage_cfg(temp_db_path()),
        commands={"trusted_key_ids": [CMD_KEY],
                  "pinned_public_keys": {CMD_KEY: command_signer.spki_b64}})
    executor = MockExecutor()
    service.set_executor(executor)
    assert agent.source.name and getattr(agent.source, "flight_actions", None) is None
    run = asyncio.create_task(agent.run())
    try:
        assert await wait_for(lambda: env["id"] in service.missions.held, timeout=6)
        cmd = command_signer.command()
        cmd["missionId"] = env["id"]
        cmd["authorization"] = command_signer.signed(
            {"type": "asi.command", "schemaVersion": 1, "commandId": cmd["id"],
             "missionId": env["id"], "aircraftId": AIRCRAFT, "commandType": "rtl",
             "priority": 10, "createdAt": cmd["createdAt"], "expiresAt": cmd["expiresAt"]})
        fake.commands = [cmd]
        assert await wait_for(lambda: fake.command_status.get(cmd["id"]) == "rejected", timeout=8)
        assert fake.command_reasons[cmd["id"]] == "execution_disabled"
        assert executor.calls == []
        state = service.vehicle_state           # built from the agent's real snapshots
        assert state is not None                # this fake source never links: unknown stays None
        assert not state.link_connected and state.armed is None and state.in_air is None
    finally:
        agent.request_stop()
        await asyncio.wait_for(run, 10)


KEY_BYTES = bytes(range(32))


async def test_finished_command_records_are_purged_only_after_retention():
    rig = Rig()
    cmd = rig.command()
    await rig.processor.process(cmd)
    assert await rig.store.purge_finished(older_than_ms=0) == 0
    from app.storage.outbox import now_ms
    assert await rig.store.purge_finished(older_than_ms=now_ms() + 1) == 1
    pending = rig.command()
    await rig.store.receive(pending["id"], mission_id=MISSION, command_type="rtl",
                            expires_at=None, authorization_sha256=None)
    assert await rig.store.purge_finished(older_than_ms=now_ms() + 1) == 0  # unfinished kept
