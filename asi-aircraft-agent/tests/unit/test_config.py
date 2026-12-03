import re
import shutil
from pathlib import Path

import pytest
from pydantic import ValidationError

from app.core.config import ConfigError, load_settings

ROOT = Path(__file__).resolve().parents[2]
CONFIG = ROOT / "config"


@pytest.fixture(autouse=True)
def clean_env(monkeypatch):
    import os
    for name in list(os.environ):
        if name.upper().startswith("ASI_AGENT_"):
            monkeypatch.delenv(name)


def cfg_dir(tmp_path, env_toml: str, env_name="simulation"):
    shutil.copy(CONFIG / "base.toml", tmp_path / "base.toml")
    (tmp_path / f"{env_name}.toml").write_text(env_toml)
    return tmp_path


def test_all_shipped_environments_load():
    for env in ("development", "simulation", "testing", "onboard"):
        assert load_settings(environment=env, config_dir=CONFIG).environment == env


def test_environment_file_overrides_base():
    s = load_settings(environment="testing", config_dir=CONFIG)
    assert s.aircraft_id == "ASI-TEST-01" and s.link.data_silence_s == 1.0
    assert load_settings(environment="simulation", config_dir=CONFIG).link.data_silence_s == 5.0


def test_environment_variable_overrides_files(monkeypatch):
    monkeypatch.setenv("ASI_AGENT_PX4__CONNECTION_URI", "udpin://0.0.0.0:15555")
    monkeypatch.setenv("ASI_AGENT_LINK__DATA_SILENCE_S", "9")
    s = load_settings(environment="simulation", config_dir=CONFIG)
    assert s.px4.connection_uri.endswith(":15555") and s.link.data_silence_s == 9


def test_unknown_toml_key_is_rejected_and_named(tmp_path):
    d = cfg_dir(tmp_path, "[commands]\nenabled = true\n")
    with pytest.raises(ValidationError) as exc:
        load_settings(environment="simulation", config_dir=d)
    assert exc.value.errors()[0]["loc"] == ("commands",)


def test_backend_section_does_not_exist_in_stage_3(tmp_path):
    d = cfg_dir(tmp_path, '[backend]\nbase_url = "https://x"\n')
    with pytest.raises(ValidationError):
        load_settings(environment="simulation", config_dir=d)


@pytest.mark.parametrize("name", ["ASI_AGENT_COMMANDS__ENABLED", "ASI_AGENT_PX4__NOPE"])
def test_unknown_environment_variable_is_rejected(monkeypatch, name):
    monkeypatch.setenv(name, "1")
    with pytest.raises(ConfigError, match=name):
        load_settings(environment="simulation", config_dir=CONFIG)


def test_invalid_value_error_names_the_key(tmp_path):
    d = cfg_dir(tmp_path, "[link]\ndata_silence_s = -1\n")
    with pytest.raises(ValidationError) as exc:
        load_settings(environment="simulation", config_dir=d)
    assert exc.value.errors()[0]["loc"] == ("link", "data_silence_s")


def test_connection_uri_must_be_a_url(tmp_path):
    d = cfg_dir(tmp_path, '[px4]\nconnection_uri = "14540"\n')
    with pytest.raises(ValidationError):
        load_settings(environment="simulation", config_dir=d)


def test_recording_requires_a_path(tmp_path):
    d = cfg_dir(tmp_path, "[recording]\nenabled = true\n")
    with pytest.raises(ValidationError):
        load_settings(environment="simulation", config_dir=d)


def test_battery_thresholds_must_be_ordered(tmp_path):
    d = cfg_dir(tmp_path, "[status]\nbattery_low_pct = 10\nbattery_critical_pct = 20\n")
    with pytest.raises(ValidationError):
        load_settings(environment="simulation", config_dir=d)


def test_bad_aircraft_id_is_rejected(tmp_path):
    d = cfg_dir(tmp_path, 'aircraft_id = "bad id!"\n')
    with pytest.raises(ValidationError):
        load_settings(environment="simulation", config_dir=d)


def test_missing_base_config_is_an_error(tmp_path):
    with pytest.raises(FileNotFoundError):
        load_settings(environment="simulation", config_dir=tmp_path)


def test_no_network_ports_or_uris_hardcoded_outside_config():
    """Ports and connection URLs live only in config/ and tests/."""
    port_like = re.compile(r"(:|=\s*|\bport\s*)(1[0-9]{4}|18570|50051)\b|udp(in|out)?://|tcp(in|out)?://")
    offenders = []
    for folder in ("app", "scripts"):
        for path in (ROOT / folder).rglob("*.py"):
            for lineno, line in enumerate(path.read_text().splitlines(), 1):
                if port_like.search(line):
                    offenders.append(f"{path.relative_to(ROOT)}:{lineno}: {line.strip()}")
    assert offenders == []
