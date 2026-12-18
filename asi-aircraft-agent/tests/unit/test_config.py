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
    d = cfg_dir(tmp_path, "[actuators]\nenabled = true\n")
    with pytest.raises(ValidationError) as exc:
        load_settings(environment="simulation", config_dir=d)
    assert exc.value.errors()[0]["loc"] == ("actuators",)
    # A misspelt key inside an existing section is named too (e.g. "enabled" is not
    # "execution_enabled"), so a typo can never silently leave execution on or off.
    d = cfg_dir(tmp_path, "[commands]\nenabled = true\n")
    with pytest.raises(ValidationError) as exc:
        load_settings(environment="simulation", config_dir=d)
    assert exc.value.errors()[0]["loc"] == ("commands", "enabled")


def test_backend_is_disabled_by_default_so_stage_3_behaviour_is_unchanged():
    for env in ("development", "simulation", "testing", "onboard"):
        assert load_settings(environment=env, config_dir=CONFIG).backend.enabled is False


def test_unknown_backend_key_is_rejected(tmp_path):
    d = cfg_dir(tmp_path, '[backend]\nbase_urll = "https://x"\n')
    with pytest.raises(ValidationError):
        load_settings(environment="simulation", config_dir=d)


_ENABLED = ('[backend]\nenabled = true\nbase_url = "{url}"\ndevice_key_base64 = "{key}"\n'
            '{extra}\n[mission]\ntrusted_key_ids = ["k1"]\n')
_KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8="


@pytest.mark.parametrize("url, extra, ok", [
    ("https://gcs.example", "", True),
    ("http://gcs.example", "", False),                              # plain http, remote host
    ("http://127.0.0.1:8080", "", False),                           # loopback but not allowed
    ("http://127.0.0.1:8080", "allow_plain_http_loopback = true", True),
    ("http://10.0.0.5:8080", "allow_plain_http_loopback = true", False),
    ("https://gcs.example?x=1", "", False),
    ("ftp://gcs.example", "", False),
])
def test_backend_url_must_be_https_except_explicit_loopback(tmp_path, url, extra, ok):
    d = cfg_dir(tmp_path, _ENABLED.format(url=url, key=_KEY, extra=extra))
    if ok:
        assert load_settings(environment="simulation", config_dir=d).backend.enabled
    else:
        with pytest.raises(ValidationError):
            load_settings(environment="simulation", config_dir=d)


def test_enabled_backend_needs_exactly_one_key_source(tmp_path):
    toml = '[backend]\nenabled = true\nbase_url = "https://x.example"\n[mission]\ntrusted_key_ids = ["k"]\n'
    with pytest.raises(ValidationError):
        load_settings(environment="simulation", config_dir=cfg_dir(tmp_path, toml))


def test_device_id_must_equal_aircraft_id(tmp_path):
    d = cfg_dir(tmp_path, _ENABLED.format(url="https://x.example", key=_KEY,
                                          extra='device_id = "OTHER-AIRCRAFT"'))
    with pytest.raises(ValidationError, match="device_id must equal aircraft_id"):
        load_settings(environment="simulation", config_dir=d)


def test_mission_sync_requires_trusted_key_ids(tmp_path):
    toml = f'[backend]\nenabled = true\nbase_url = "https://x.example"\ndevice_key_base64 = "{_KEY}"\n'
    with pytest.raises(ValidationError, match="trusted_key_ids"):
        load_settings(environment="simulation", config_dir=cfg_dir(tmp_path, toml))


def test_device_key_is_a_secret_and_not_shown_in_repr(tmp_path):
    s = load_settings(environment="simulation",
                      config_dir=cfg_dir(tmp_path, _ENABLED.format(url="https://x.example",
                                                                   key=_KEY, extra="")))
    assert _KEY not in repr(s) and _KEY not in str(s.model_dump())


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


def test_storage_settings_have_safe_defaults_and_are_validated():
    s = load_settings(environment="testing", config_dir=CONFIG)
    assert s.storage.synchronous == "FULL" and s.storage.on_corruption == "quarantine"
    assert s.storage.max_record_attempts == 0 and s.storage.retention_s == 7 * 86400
    with pytest.raises(ValidationError):
        load_settings(environment="testing", config_dir=CONFIG,
                      storage={"retry_initial_s": 10, "retry_max_s": 1})
    with pytest.raises(ValidationError):
        load_settings(environment="testing", config_dir=CONFIG, storage={"max_db_mb": 0})
