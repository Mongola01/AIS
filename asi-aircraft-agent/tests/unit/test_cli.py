"""Process-level behaviour: exit codes, start without PX4, signal-driven clean shutdown."""

import os
import signal
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CONFIG = ROOT / "config"


def run(args, env_extra=None, timeout=30):
    env = {k: v for k, v in os.environ.items() if not k.startswith("ASI_AGENT_")}
    env.update(env_extra or {})
    return subprocess.run([sys.executable, "-m", "app.main", *args], cwd=ROOT, env=env,
                          capture_output=True, text=True, timeout=timeout)


def test_starts_without_px4_stays_alive_and_exits_zero():
    t0 = time.monotonic()
    p = run(["--env", "testing", "--config-dir", str(CONFIG), "--duration", "3",
             "--log-level", "INFO"])
    assert p.returncode == 0, p.stderr
    assert "px4.connecting" in p.stderr and "agent.stopped" in p.stderr
    assert "Traceback" not in p.stderr
    assert time.monotonic() - t0 < 10


def test_invalid_config_exits_2_and_names_the_key(tmp_path):
    import shutil
    shutil.copy(CONFIG / "base.toml", tmp_path / "base.toml")
    (tmp_path / "testing.toml").write_text("[link]\ndata_silence_s = -1\n")
    p = run(["--env", "testing", "--config-dir", str(tmp_path)])
    assert p.returncode == 2
    assert "link.data_silence_s" in p.stderr


def test_unknown_config_section_exits_2(tmp_path):
    import shutil
    shutil.copy(CONFIG / "base.toml", tmp_path / "base.toml")
    (tmp_path / "testing.toml").write_text("[actuators]\nenabled = true\n")
    p = run(["--env", "testing", "--config-dir", str(tmp_path)])
    assert p.returncode == 2 and "actuators" in p.stderr


def test_unknown_environment_variable_exits_2():
    p = run(["--env", "testing", "--config-dir", str(CONFIG)],
            {"ASI_AGENT_COMMANDS__ENABLED": "true"})
    assert p.returncode == 2 and "ASI_AGENT_COMMANDS__ENABLED" in p.stderr


def test_missing_config_directory_exits_2(tmp_path):
    p = run(["--env", "testing", "--config-dir", str(tmp_path / "nope")])
    assert p.returncode == 2


def _signal_shutdown(sig):
    env = {k: v for k, v in os.environ.items() if not k.startswith("ASI_AGENT_")}
    proc = subprocess.Popen([sys.executable, "-m", "app.main", "--env", "testing",
                             "--config-dir", str(CONFIG), "--log-level", "INFO"],
                            cwd=ROOT, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    time.sleep(2.0)                      # let it start and settle
    assert proc.poll() is None, "agent exited early"
    t0 = time.monotonic()
    proc.send_signal(sig)
    code = proc.wait(timeout=10)
    elapsed = time.monotonic() - t0
    err = proc.stderr.read()
    return code, elapsed, err


def test_sigterm_shuts_down_cleanly_within_three_seconds():
    code, elapsed, err = _signal_shutdown(signal.SIGTERM)
    assert code == 0 and elapsed < 3.0, (code, elapsed, err)
    assert "agent.stopped" in err and "Traceback" not in err


def test_sigint_shuts_down_cleanly_within_three_seconds():
    code, elapsed, err = _signal_shutdown(signal.SIGINT)
    assert code == 0 and elapsed < 3.0, (code, elapsed, err)
    assert "agent.stopped" in err and "Traceback" not in err


def test_unusable_storage_exits_3_with_a_clear_message(tmp_path):
    """Stage 5: the agent refuses to run with a corrupt database when configured to fail."""
    import base64
    db = tmp_path / "agent.sqlite3"
    db.write_bytes(b"not a database" * 500)
    key = base64.b64encode(bytes(range(32))).decode()
    p = run(["--env", "testing", "--config-dir", str(CONFIG), "--duration", "2"], env_extra={
        "ASI_AGENT_BACKEND__ENABLED": "true",
        "ASI_AGENT_BACKEND__BASE_URL": "http://127.0.0.1:9",
        "ASI_AGENT_BACKEND__ALLOW_PLAIN_HTTP_LOOPBACK": "true",
        "ASI_AGENT_BACKEND__DEVICE_KEY_BASE64": key,
        "ASI_AGENT_MISSION__SYNC": "false",
        "ASI_AGENT_STORAGE__PATH": str(db),
        "ASI_AGENT_STORAGE__ON_CORRUPTION": "fail"})
    assert p.returncode == 3, p.stderr
    assert "storage error (corrupt)" in p.stderr and "Traceback" not in p.stderr
