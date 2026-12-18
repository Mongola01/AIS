"""Start/stop a real PX4 SIH quadrotor as a subprocess, for simulation integration tests.

Requires a built PX4 tree: set PX4_BUILD_DIR to <PX4-Autopilot>/build/px4_sitl_default.
The simulator is started headless with the SIH quad airframe, exactly as
``make px4_sitl sihsim_quadx`` would run it (minus the interactive shell).
"""

from __future__ import annotations

import os
import signal
import subprocess
import time
from pathlib import Path

READY_MARKER = "Ready for takeoff"


class Px4Process:
    def __init__(self, build_dir: Path, log_path: Path) -> None:
        self.build_dir = Path(build_dir)
        self.rootfs = self.build_dir / "rootfs"
        self.log_path = Path(log_path)
        self._proc: subprocess.Popen | None = None

    def start(self, ready_timeout_s: float = 60.0) -> float:
        """Start PX4 and block until it logs readiness. Returns seconds taken."""
        # A second PX4 exits immediately ("server already running for instance 0"); fail
        # with a clear message instead of a confusing "exited early" or a timeout.
        if subprocess.run(["pgrep", "-x", "px4"], capture_output=True).returncode == 0:
            raise RuntimeError("a px4 process is already running; stop it first (pkill -x px4)")
        self.rootfs.mkdir(exist_ok=True)
        for stale in ("parameters.bson", "parameters_backup.bson", "dataman"):
            (self.rootfs / stale).unlink(missing_ok=True)
        env = dict(os.environ, PX4_SIM_MODEL="sihsim_quadx")
        self._log_fh = open(self.log_path, "ab")
        t0 = time.monotonic()
        offset = self.log_path.stat().st_size
        self._proc = subprocess.Popen(
            [str(self.build_dir / "bin" / "px4"), "-d", str(self.build_dir / "etc")],
            cwd=self.rootfs, env=env, stdout=self._log_fh, stderr=subprocess.STDOUT,
            start_new_session=True,
        )
        while time.monotonic() - t0 < ready_timeout_s:
            if self._proc.poll() is not None:
                raise RuntimeError(f"PX4 exited early (code {self._proc.returncode}); see {self.log_path}")
            with open(self.log_path, "rb") as fh:
                fh.seek(offset)
                if READY_MARKER.encode() in fh.read():
                    return time.monotonic() - t0
            time.sleep(0.2)
        raise TimeoutError("PX4 did not become ready")

    def stop(self) -> None:
        if self._proc is None:
            return
        try:
            os.killpg(self._proc.pid, signal.SIGTERM)
            self._proc.wait(timeout=10)
        except Exception:
            os.killpg(self._proc.pid, signal.SIGKILL)
            self._proc.wait(timeout=5)
        self._proc = None
        self._log_fh.close()

    def log_text(self) -> str:
        return self.log_path.read_text(errors="replace")

    def client(self, *args: str, timeout: float = 15.0) -> str:
        """Run a PX4 shell command through the px4-<cmd> client (read-only use in tests)."""
        exe = self.build_dir / "bin" / f"px4-{args[0]}"
        p = subprocess.run([str(exe), *args[1:]], cwd=self.rootfs, capture_output=True,
                           text=True, timeout=timeout)
        return p.stdout + p.stderr
