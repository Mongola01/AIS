import pytest

from app.aircraft.readonly_guard import ReadOnlyAircraft, ReadOnlyViolation


class Spy:
    """Records every attribute that was actually reached on the wrapped plugin."""

    def __init__(self):
        self.reached = []

    def __getattr__(self, name):
        self.reached.append(name)
        return lambda *a, **k: None


def make():
    t, p = Spy(), Spy()
    return ReadOnlyAircraft(system=None, telemetry=t, params=p), t, p


@pytest.mark.parametrize("name", ["subscribe_position", "subscribe_battery",
                                  "set_rate_position", "set_rate_attitude_euler"])
def test_telemetry_reads_and_rate_requests_are_allowed(name):
    ro, t, _ = make()
    getattr(ro.telemetry, name)()
    assert t.reached == [name]


@pytest.mark.parametrize("name", [
    "set_gps_global_origin",       # would write to the vehicle
    "position", "armed", "home",   # non-subscribe getters are not on the allowlist
    "destroy", "_plugin", "_target", "_Proxy__target",
])
def test_everything_else_on_telemetry_is_refused_and_never_reached(name):
    ro, t, _ = make()
    with pytest.raises(ReadOnlyViolation):
        getattr(ro.telemetry, name)
    assert t.reached == []


@pytest.mark.parametrize("name", ["get_all_params", "get_param_int", "get_param_float",
                                  "get_param_custom"])
def test_parameter_reads_are_allowed(name):
    ro, _, p = make()
    getattr(ro.params, name)()
    assert p.reached == [name]


@pytest.mark.parametrize("name", ["set_param_int", "set_param_float", "set_param_custom",
                                  "select_component"])
def test_parameter_writes_are_refused_and_never_reached(name):
    ro, _, p = make()
    with pytest.raises(ReadOnlyViolation):
        getattr(ro.params, name)(1)
    assert p.reached == []


def test_wrappers_cannot_be_modified():
    ro, _, _ = make()
    with pytest.raises(ReadOnlyViolation):
        ro.telemetry.subscribe_position = lambda: None
    with pytest.raises(ReadOnlyViolation):
        ro.params.anything = 1


def test_refusal_message_explains_why():
    ro, _, _ = make()
    with pytest.raises(ReadOnlyViolation, match="read-only"):
        _ = ro.params.set_param_int


def test_wrapped_plugin_is_not_reachable_through_the_proxy_attributes():
    ro, t, _ = make()
    proxy = ro.telemetry
    for name in ("__dict__", "_target", "_raw", "_plugin", "target", "__wrapped__"):
        with pytest.raises(ReadOnlyViolation):
            getattr(proxy, name)
    assert t.reached == []


class FakeSystem:
    def __init__(self):
        self.calls = []

    async def is_connected(self):
        self.calls.append("is_connected")
        return True

    async def is_connected_state(self):
        self.calls.append("is_connected_state")
        for value in (True, False):
            yield value


async def test_connection_state_passes_through_unchanged():
    system = FakeSystem()
    ro = ReadOnlyAircraft(system, telemetry=Spy(), params=Spy())
    assert await ro.is_connected() is True
    assert [v async for v in ro.is_connected_state()] == [True, False]
    assert system.calls == ["is_connected", "is_connected_state"]


def test_close_destroys_the_wrapped_plugins_only():
    class Plugin:
        destroyed = 0

        def destroy(self):
            Plugin.destroyed += 1

    ro = ReadOnlyAircraft(FakeSystem(), telemetry=Plugin(), params=Plugin())
    ro.close()
    assert Plugin.destroyed == 2


def test_close_tolerates_plugins_without_destroy():
    ReadOnlyAircraft(FakeSystem(), telemetry=object(), params=object()).close()


def test_forbidden_plugin_list_covers_every_flight_affecting_plugin():
    from app.aircraft.readonly_guard import FORBIDDEN_MAVSDK_PLUGINS
    for name in ("offboard", "mission", "mission_raw", "manual_control", "camera",
                 "gimbal", "gripper", "winch", "shell", "failure", "geofence", "follow_me"):
        assert name in FORBIDDEN_MAVSDK_PLUGINS


# ---- Stage 6: guarded flight actions (deliberate, reviewed change) -----------------------
class FakeAction:
    """Stands in for MAVSDK ActionAsync; records every call that reaches it."""

    def __init__(self, fail=None):
        self.calls, self.fail, self.destroyed = [], fail, False

    def __getattr__(self, name):
        async def call(*args):
            self.calls.append(name)
            if self.fail:
                raise self.fail
        return call

    def destroy(self):
        self.destroyed = True


@pytest.mark.parametrize("name", ["arm", "arm_force", "disarm", "takeoff", "land", "kill",
                                  "terminate", "reboot", "shutdown", "goto_location", "do_orbit",
                                  "set_actuator", "set_relay", "set_home", "set_gps_global_origin",
                                  "set_takeoff_altitude", "set_return_to_launch_altitude",
                                  "set_current_speed", "transition_to_fixedwing"])
async def test_only_hold_and_return_to_launch_can_reach_the_action_plugin(name):
    from app.aircraft.readonly_guard import ReadOnlyViolation, build_flight_actions
    action = FakeAction()
    actions = build_flight_actions(None, action=action)
    with pytest.raises(ReadOnlyViolation):
        await actions.request(name)
    with pytest.raises(ReadOnlyViolation):
        getattr(actions, name)
    assert action.calls == []


async def test_allowed_actions_reach_px4_and_errors_become_outcomes():
    from app.aircraft.readonly_guard import build_flight_actions
    action = FakeAction()
    actions = build_flight_actions(None, action=action)
    assert (await actions.request("hold")).ok and (await actions.request("return_to_launch")).ok
    assert action.calls == ["hold", "return_to_launch"]

    from mavsdk.plugins.action import ActionError, ActionResult
    native = ActionError(ActionResult.COMMAND_DENIED, "hold()")
    denied = await build_flight_actions(None, action=FakeAction(fail=native)).request("hold")
    assert not denied.ok and denied.code == "px4_command_denied"

    class Legacy:
        class result:
            name = "TIMEOUT"

    err = RuntimeError("timeout")
    err._result = Legacy()
    timed = await build_flight_actions(None, action=FakeAction(fail=err)).request("hold")
    assert not timed.ok and timed.code == "px4_timeout"


def test_flight_actions_cannot_be_modified_or_unwrapped():
    from app.aircraft.readonly_guard import ReadOnlyViolation, build_flight_actions
    action = FakeAction()
    actions = build_flight_actions(None, action=action)
    with pytest.raises(ReadOnlyViolation):
        actions.extra = 1
    for attr in ("_target", "_action", "action", "_plugin"):
        with pytest.raises(ReadOnlyViolation):
            getattr(actions, attr)
    actions.close()
    assert action.destroyed


def test_flight_actions_are_built_only_when_execution_is_enabled():
    from app.adapters.mavsdk_source import MavsdkSource
    from app.core.clock import SystemClock
    from app.core.config import load_settings
    from pathlib import Path
    cfg = Path(__file__).resolve().parents[2] / "config"
    settings = load_settings(environment="testing", config_dir=cfg)
    assert settings.commands.execution_enabled is False
    source = MavsdkSource(settings.px4, SystemClock())
    assert source._flight_actions_enabled is False and source.flight_actions is None
