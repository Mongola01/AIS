"""Source-level guarantees for Stage 3 scope: read-only, no backend/db/crypto dependencies."""

import ast
import sys
from pathlib import Path

from app.aircraft.readonly_guard import ALLOWED_MAVSDK_PLUGINS, FORBIDDEN_MAVSDK_PLUGINS

ROOT = Path(__file__).resolve().parents[2]
SOURCES = [p for folder in ("app", "scripts") for p in (ROOT / folder).rglob("*.py")]
APP_SOURCES = list((ROOT / "app").rglob("*.py"))

ALLOWED_THIRD_PARTY = {"mavsdk", "pydantic", "pydantic_settings", "structlog", "app"}
FORBIDDEN_MODULES = {"sqlite3", "httpx", "requests", "aiohttp", "urllib3", "cryptography",
                     "grpc", "fastapi", "uvicorn", "flask", "socket"}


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


def test_only_the_telemetry_and_param_plugins_are_ever_imported():
    """Allowlist, not denylist: any other MAVSDK plugin is a violation, listed or not."""
    offenders = []
    for path in SOURCES:
        for mod in imported_modules(path):
            plugin = mavsdk_plugin_of(mod)
            if plugin is not None and plugin not in ALLOWED_MAVSDK_PLUGINS:
                offenders.append(f"{path.relative_to(ROOT)}: {mod}")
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


def test_runtime_dependencies_are_limited_to_the_stage_3_set():
    stdlib = set(sys.stdlib_module_names)
    offenders = []
    for path in APP_SOURCES:
        for mod in imported_modules(path):
            top = mod.split(".")[0]
            if top in FORBIDDEN_MODULES or not (top in stdlib or top in ALLOWED_THIRD_PARTY):
                offenders.append(f"{path.relative_to(ROOT)}: {mod}")
    assert offenders == []


def test_pyproject_runtime_dependencies_match_the_stage_3_set():
    import tomllib
    deps = tomllib.loads((ROOT / "pyproject.toml").read_text())["project"]["dependencies"]
    names = {d.split(">")[0].split("<")[0].split("=")[0].strip() for d in deps}
    assert names == {"mavsdk", "pydantic", "pydantic-settings", "structlog"}


def test_no_stage_4_to_6_modules_exist():
    for forbidden in ("storage", "communication", "security", "commands", "mission"):
        assert not (ROOT / "app" / forbidden).exists(), forbidden
