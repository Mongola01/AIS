"""Soak run against a real PX4 SIH: stability, memory and error counts over time.

    ASI_SITL=1 PX4_BUILD_DIR=<...>/build/px4_sitl_default python -m tests.sitl.soak --seconds 240

Reports snapshots produced, error/warning log events, RSS over time, open file
descriptors and task count. It is a stability check, not a performance benchmark.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import resource
import tempfile
import time
from pathlib import Path

from structlog.testing import capture_logs

from app.core.config import load_settings
from app.core.lifecycle import Agent
from tests.sitl.px4_process import Px4Process

ROOT = Path(__file__).resolve().parents[2]


def rss_mb() -> float:
    with open("/proc/self/statm") as fh:
        pages = int(fh.read().split()[1])
    return pages * resource.getpagesize() / 1e6


async def main(seconds: float, warmup: float) -> dict:
    tmp = Path(tempfile.mkdtemp())
    px4 = Px4Process(Path(os.environ["PX4_BUILD_DIR"]), tmp / "px4.log")
    px4.start()
    settings = load_settings(environment="simulation", config_dir=ROOT / "config",
                             display={"mode": "off"})
    agent = Agent(settings)
    snapshots = 0
    transitions = []

    def observe(kind, payload):
        nonlocal snapshots
        if kind == "snapshot":
            snapshots += 1
        elif kind == "transition":
            transitions.append((payload.subject, payload.from_state, payload.to_state))

    agent.observers.append(observe)
    samples = []
    with capture_logs() as logs:
        run = asyncio.create_task(agent.run())
        t0 = time.monotonic()
        while time.monotonic() - t0 < seconds:
            await asyncio.sleep(10)
            samples.append({"t": round(time.monotonic() - t0), "rss_mb": round(rss_mb(), 1),
                            "fds": len(os.listdir("/proc/self/fd")),
                            "tasks": len(asyncio.all_tasks()), "snapshots": snapshots})
        agent.request_stop()
        code = await asyncio.wait_for(run, 10)
    px4.stop()
    bad = [e for e in logs if e.get("log_level") in ("error", "critical")]
    warn = [e for e in logs if e.get("log_level") == "warning"]
    base = next((s for s in samples if s["t"] >= warmup), samples[-1])
    last = samples[-1]
    return {
        "duration_s": seconds, "exit_code": code, "snapshots": snapshots,
        "error_events": len(bad), "warning_events": len(warn),
        "error_detail": [{k: v for k, v in e.items() if k != "timestamp"} for e in bad][:5],
        "transitions": transitions,
        "rss_after_warmup_mb": base["rss_mb"], "rss_end_mb": last["rss_mb"],
        "rss_growth_pct_after_warmup": round(100 * (last["rss_mb"] - base["rss_mb"]) / base["rss_mb"], 2),
        "fds_first_last": [samples[0]["fds"], last["fds"]],
        "tasks_first_last": [samples[0]["tasks"], last["tasks"]],
        "samples": samples,
    }


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--seconds", type=float, default=240)
    ap.add_argument("--warmup", type=float, default=60)
    a = ap.parse_args()
    print(json.dumps(asyncio.run(main(a.seconds, a.warmup)), indent=2, default=str))
