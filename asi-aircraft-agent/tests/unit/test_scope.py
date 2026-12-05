"""Source-level scope guarantees.

Stage 3: read-only PX4 access. Stage 4 (deliberate update, as the Stage 3 handover asked):
``httpx`` and ``cryptography`` are allowed, but only in ``app/communication`` and
``app/mission``; no database, no inbound server, no command execution, no Stage 5/6 packages.
Stage 5 (deliberate update): ``sqlite3`` is allowed, but only in ``app/storage`` (the single
database access path); the connection is owned by the gateway thread.
Stage 6 (deliberate update): ``app/commands`` exists; command acknowledgements are sent;
the MAVSDK ``action`` plugin may be imported only by ``readonly_guard.py`` and is reachable
only through the exact allowlist ``hold`` / ``return_to_launch``. Mission lifecycle claims
(loaded/completed/aborted reports) are still never made.
"""

import ast
import sys
from pathlib import Path

from app.aircraft.readonly_guard import ALLOWED_MAVSDK_PLUGINS, FORBIDDEN_MAVSDK_PLUGINS

ROOT = Path(__file__).resolve().parents[2]
SOURCES = [p for folder in ("app", "scripts") for p in (ROOT / folder).rglob("*.py")]
APP_SOURCES = list((ROOT / "app").rglob("*.py"))

ALLOWED_THIRD_PARTY = {"mavsdk", "pydantic", "pydantic_settings", "structlog", "app",
                       "httpx", "cryptography"}
FORBIDDEN_MODULES = {"requests", "aiohttp", "urllib3", "grpc", "fastapi", "uvicorn",
                     "flask", "socket", "socketserver", "http.server", "sqlalchemy",
                     "aiosqlite", "websockets"}
STAGE4_ONLY = {"httpx": ("communication",), "cryptography": ("mission",),
               "sqlite3": ("storage",)}


def imported_modules(path: Path) -> list[str]:
    tree = ast.parse(path.read_text())
    mods = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            mods += [a.name for a in node.names]
        elif isinstance(node, ast.ImportFrom):
            if node.level == 0 and node.module:
                mods.append(node.module)
                mods += [f"{node.module}.{a.name}" for a in node.names]
    return mods


def mavsdk_plugin_of(module: str) -> str | None:
    """'mavsdk.asyncio.plugins.action' -> 'action'; non-plugin modules -> None."""
    parts = module.split(".")
    if parts[0] != "mavsdk":
        return None
    for marker in ("plugins",):
        if marker in parts:
            i = parts.index(marker)
            return parts[i + 1] if len(parts) > i + 1 else None
    return None


def test_only_the_telemetry_param_and_guarded_action_plugins_are_ever_imported():
    """Allowlist, not denylist: any other MAVSDK plugin is a violation, listed or not.
    ``action`` (Stage 6) is allowed in the guard module only."""
    guard = ROOT / "app/aircraft/readonly_guard.py"
    offenders = []
    for path in SOURCES:
        for mod in imported_modules(path):
            plugin = mavsdk_plugin_of(mod)
            if plugin is None:
                continue
            if plugin not in ALLOWED_MAVSDK_PLUGINS or (plugin == "action" and path != guard):
                offenders.append(f"{path.relative_to(ROOT)}: {mod}")
    assert offenders == []


def test_flight_action_allowlist_is_exactly_hold_and_return_to_launch():
    from app.aircraft.readonly_guard import FLIGHT_ACTIONS_ALLOWED
    assert FLIGHT_ACTIONS_ALLOWED == ("hold", "return_to_launch")


def test_no_arbitrary_execution_primitives_in_the_command_package():
    needles = ("subprocess", "os.system", "eval(", "exec(", "__import__", "importlib",
               "set_actuator", "arm(", "takeoff", "kill(", "terminate(", "shell")
    offenders = [f"{p.relative_to(ROOT)}: {n}" for p in (ROOT / "app/commands").rglob("*.py")
                 for n in needles if n in p.read_text()]
    assert offenders == []


def test_no_flight_affecting_plugin_name_appears_as_a_mavsdk_import_at_all():
    """Belt and braces: catches 'from mavsdk import action'-style imports too."""
    offenders = []
    for path in SOURCES:
        tree = ast.parse(path.read_text())
        for node in ast.walk(tree):
            if isinstance(node, ast.ImportFrom) and node.module in ("mavsdk", "mavsdk.asyncio"):
                for alias in node.names:
                    if alias.name in FORBIDDEN_MAVSDK_PLUGINS:
                        offenders.append(f"{path.relative_to(ROOT)}: from {node.module} import {alias.name}")
    assert offenders == []


def test_every_installed_mavsdk_plugin_is_classified():
    """If MAVSDK adds a plugin, this fails until someone decides whether it is read-only."""
    import pkgutil

    import mavsdk.plugins as plugins
    installed = {m.name for m in pkgutil.iter_modules(plugins.__path__)}
    classified = set(ALLOWED_MAVSDK_PLUGINS) | set(FORBIDDEN_MAVSDK_PLUGINS)
    assert installed - classified == set(), "unclassified MAVSDK plugins"


def test_only_the_guard_constructs_mavsdk_plugins():
    allowed = {ROOT / "app/aircraft/readonly_guard.py"}
    offenders = [str(p.relative_to(ROOT)) for p in SOURCES
                 if p not in allowed and any(m.startswith(("mavsdk.plugins", "mavsdk.asyncio.plugins"))
                                             for m in imported_modules(p))]
    assert offenders == []


def test_only_the_source_adapter_and_guard_import_mavsdk_at_all_in_app():
    allowed = {ROOT / "app/aircraft/readonly_guard.py", ROOT / "app/adapters/mavsdk_source.py"}
    offenders = [str(p.relative_to(ROOT)) for p in APP_SOURCES
                 if p not in allowed and any(m.split(".")[0] == "mavsdk"
                                             for m in imported_modules(p))]
    assert offenders == []


def test_runtime_dependencies_are_limited_to_the_stage_4_set():
    stdlib = set(sys.stdlib_module_names)
    offenders = []
    for path in APP_SOURCES:
        for mod in imported_modules(path):
            top = mod.split(".")[0]
            if (top in FORBIDDEN_MODULES or mod in FORBIDDEN_MODULES
                    or not (top in stdlib or top in ALLOWED_THIRD_PARTY)):
                offenders.append(f"{path.relative_to(ROOT)}: {mod}")
    assert offenders == []


def test_network_and_crypto_libraries_stay_in_their_packages():
    offenders = []
    for path in APP_SOURCES:
        package = path.relative_to(ROOT / "app").parts[0]
        for mod in imported_modules(path):
            allowed = STAGE4_ONLY.get(mod.split(".")[0])
            if allowed is not None and package not in allowed:
                offenders.append(f"{path.relative_to(ROOT)}: {mod}")
    assert offenders == []


def test_pyproject_runtime_dependencies_match_the_stage_4_set():
    import tomllib
    deps = tomllib.loads((ROOT / "pyproject.toml").read_text())["project"]["dependencies"]
    names = {d.split(">")[0].split("<")[0].split("=")[0].strip() for d in deps}
    assert names == {"mavsdk", "pydantic", "pydantic-settings", "structlog", "httpx",
                     "cryptography"}


def test_only_the_reviewed_stage_6_package_exists():
    assert (ROOT / "app/commands").is_dir()
    for forbidden in ("execution", "security", "shell", "payload", "rf_control"):
        assert not (ROOT / "app" / forbidden).exists(), forbidden


def test_sqlite_connections_are_created_only_by_the_gateway():
    offenders = [str(p.relative_to(ROOT)) for p in APP_SOURCES
                 if "sqlite3.connect(" in p.read_text()
                 and p != ROOT / "app/storage/gateway.py"]
    assert offenders == []


def test_aiosqlite_and_orms_stay_forbidden():
    assert {"aiosqlite", "sqlalchemy"} <= FORBIDDEN_MODULES


def test_agent_never_listens_for_inbound_connections():
    """Outbound-only: no server APIs anywhere in app/."""
    needles = ("start_server", "start_unix_server", ".listen(", ".bind(", "create_server",
               "HTTPServer", "serve_forever")
    offenders = [f"{p.relative_to(ROOT)}: {n}" for p in APP_SOURCES
                 for n in needles if n in p.read_text()]
    assert offenders == []


def test_command_acks_only_in_the_command_package_and_no_mission_lifecycle_claims():
    """Command outcomes are built and sent only inside app/commands. The agent still never
    claims a mission was loaded, completed or aborted (it does not fly missions)."""
    commands = ROOT / "app/commands"
    offenders = [f"{p.relative_to(ROOT)}: {n}" for p in APP_SOURCES
                 for n in ("acknowledgedCommandIds", "rejectedCommands")
                 if n in p.read_text() and commands not in p.parents]
    offenders += [f"{p.relative_to(ROOT)}: {n}" for p in APP_SOURCES
                  for n in ("loadedMissionIds", "completedMissionIds", "abortedMissionIds")
                  if n in p.read_text()]
    assert offenders == []
