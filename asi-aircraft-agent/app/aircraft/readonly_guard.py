"""Read-only guard for the PX4 connection.

Stage 3 must never change the state of the aircraft. This module is the **only**
place in the application that constructs MAVSDK plugins, and it exposes them
through allowlist wrappers:

* telemetry: ``subscribe_*`` (read) and ``set_rate_*`` (reporting interval only).
  Everything else on the telemetry plugin is refused, including
  ``set_gps_global_origin``, which would write to the vehicle.
* parameters: ``get_*`` only. ``set_param_*`` is refused.

The ``offboard``, ``mission``, ``manual_control`` and other MAVSDK plugins are never
imported by application code. ``tests/unit/test_readonly_guard.py`` enforces this with a
source scan, so the guarantee does not depend on discipline.

Stage 6 (deliberate, reviewed change): the ``action`` plugin may be constructed **here
only**, by ``build_flight_actions``, and **only** when ``commands.execution_enabled`` is
true. It is exposed through an exact-name allowlist of two PX4 mode requests:

* ``hold``              -> PX4 Hold mode (backend command ``loiter``)
* ``return_to_launch``  -> PX4 Return mode (backend commands ``rtl`` and ``abort``)

Arm, disarm, takeoff, land, kill, terminate, reboot, goto, orbit, actuator/relay control,
parameter or home changes and everything else stay unreachable. Both requests go through
PX4's own mode-switch checks; PX4 can refuse them, and the agent never forces anything.
With execution disabled the agent remains exactly the Stage 3 read-only monitor.
"""

from __future__ import annotations

from typing import Any


class ReadOnlyViolation(RuntimeError):
    """Raised when code tries to use a MAVSDK capability that is not read-only."""


# The ONLY MAVSDK plugin modules application code may import. ``action`` only in this
# module, only through ``build_flight_actions`` (Stage 6).
ALLOWED_MAVSDK_PLUGINS: tuple[str, ...] = ("telemetry", "param", "action")
FLIGHT_ACTIONS_ALLOWED: tuple[str, ...] = ("hold", "return_to_launch")

# Every other installed plugin, listed for documentation and as a tripwire: the test suite
# fails if the installed MAVSDK contains a plugin that is in neither list, so an upgrade
# that adds a plugin must be reviewed. (The import scan itself is an allowlist, so an
# unlisted plugin would still be rejected.)
FORBIDDEN_MAVSDK_PLUGINS: tuple[str, ...] = (
    "action_server", "arm_authorizer_server", "calibration", "camera",
    "camera_server", "component_metadata", "component_metadata_server", "events", "failure",
    "follow_me", "ftp", "ftp_server", "geofence", "gimbal", "gripper", "info", "log_files",
    "log_streaming", "manual_control", "mavlink_direct", "mavlink_direct_server", "mission",
    "mission_raw", "mission_raw_server", "mocap", "modes", "modes_server", "offboard",
    "param_server", "rtk", "server_utility", "shell", "telemetry_server", "transponder",
    "tune", "winch",
)

_TELEMETRY_ALLOWED_PREFIXES = ("subscribe_", "set_rate_")
_PARAM_ALLOWED_PREFIXES = ("get_",)


def _allowlist_proxy(target: Any, allowed_prefixes: tuple[str, ...], label: str) -> Any:
    """Return a proxy that forwards only attributes with an allowed prefix.

    The wrapped plugin is held only in a closure: it is not stored on any attribute of the
    proxy, so ``proxy._target`` style access cannot hand back the unguarded object. This
    prevents accidental misuse. It is not a security boundary against code that is
    deliberately hostile inside the same process; the import scan in the tests is the
    second layer.
    """

    class _Proxy:
        __slots__ = ()

        def __getattr__(self, name: str) -> Any:
            if name.startswith("_") or not name.startswith(allowed_prefixes):
                raise ReadOnlyViolation(
                    f"{label}.{name} is not permitted: the agent is read-only in this stage "
                    f"(allowed prefixes: {', '.join(allowed_prefixes)})"
                )
            return getattr(target, name)

        def __setattr__(self, name: str, value: Any) -> None:
            raise ReadOnlyViolation(f"{label} is read-only")

        def __delattr__(self, name: str) -> None:
            raise ReadOnlyViolation(f"{label} is read-only")

    return _Proxy()


class ReadOnlyAircraft:
    """Read-only view of one MAVSDK ``System`` (asyncio wrapper)."""

    def __init__(self, system: Any, *, telemetry: Any = None, params: Any = None) -> None:
        # ``telemetry`` / ``params`` can be injected by tests; production builds them here.
        if telemetry is None or params is None:
            from mavsdk.asyncio.plugins.param import ParamAsync
            from mavsdk.asyncio.plugins.telemetry import TelemetryAsync

            telemetry = telemetry if telemetry is not None else TelemetryAsync(system)
            params = params if params is not None else ParamAsync(system)
        self._system = system
        self._raw_telemetry = telemetry
        self._raw_params = params
        self.telemetry = _allowlist_proxy(telemetry, _TELEMETRY_ALLOWED_PREFIXES, "telemetry")
        self.params = _allowlist_proxy(params, _PARAM_ALLOWED_PREFIXES, "params")

    async def is_connected(self) -> bool:
        return await self._system.is_connected()

    def is_connected_state(self) -> Any:
        """Async generator of the SDK's connection state (heartbeat based)."""
        return self._system.is_connected_state()

    def close(self) -> None:
        for plugin in (self._raw_telemetry, self._raw_params):
            destroy = getattr(plugin, "destroy", None)
            if callable(destroy):
                destroy()


class FlightActionOutcome:
    """Result of a flight action request, without exposing MAVSDK types."""

    __slots__ = ("ok", "code", "detail")

    def __init__(self, ok: bool, code: str, detail: str = "") -> None:
        self.ok, self.code, self.detail = ok, code, detail

    def __repr__(self) -> str:
        return f"FlightActionOutcome(ok={self.ok}, code={self.code!r})"


class FlightActions:
    """Exact-name allowlist over the MAVSDK action plugin: ``hold`` and
    ``return_to_launch`` only. The plugin is held in a closure, never on an attribute."""

    __slots__ = ("_call", "_destroy")

    def __init__(self, action: Any) -> None:
        def call(name: str):
            if name not in FLIGHT_ACTIONS_ALLOWED:
                raise ReadOnlyViolation(f"action.{name} is not permitted")
            return getattr(action, name)

        def destroy() -> None:
            fn = getattr(action, "destroy", None)
            if callable(fn):
                fn()

        object.__setattr__(self, "_call", call)
        object.__setattr__(self, "_destroy", destroy)

    def __getattr__(self, name: str) -> Any:
        raise ReadOnlyViolation(f"action.{name} is not permitted "
                                f"(allowed: {', '.join(FLIGHT_ACTIONS_ALLOWED)})")

    def __setattr__(self, name: str, value: Any) -> None:
        raise ReadOnlyViolation("flight actions are immutable")

    async def request(self, name: str) -> FlightActionOutcome:
        """Send one allowlisted mode request and wait for PX4's command acknowledgement."""
        method = self._call(name)
        try:
            await method()
        except Exception as exc:  # noqa: BLE001 - mapped to an outcome, never raised
            # Native MAVSDK: ActionError.result is an ActionResult enum (``.name``); the
            # older gRPC binding wrapped it as ``_result.result``.
            result = getattr(exc, "result", None)
            if result is None:
                result = getattr(getattr(exc, "_result", None), "result", None)
            code = str(getattr(result, "name", None) or type(exc).__name__).lower()
            return FlightActionOutcome(False, f"px4_{code}"[:48], str(exc)[:200])
        return FlightActionOutcome(True, "accepted")

    def close(self) -> None:
        self._destroy()


def build_flight_actions(system: Any, *, action: Any = None) -> FlightActions:
    """Construct the guarded action capability (Stage 6, execution enabled only)."""
    if action is None:
        from mavsdk.asyncio.plugins.action import ActionAsync

        action = ActionAsync(system)
    return FlightActions(action)
