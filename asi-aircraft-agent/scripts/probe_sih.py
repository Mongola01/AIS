#!/usr/bin/env python3
"""Read-only probe: record what a running PX4 (SIH) actually provides over MAVLink.

Connects through the read-only guard, subscribes to every candidate telemetry stream
for a fixed time, and writes a JSON report: per stream the message count, observed
rate, first and last decoded sample, and fields that were NaN/inf. Nothing is
assumed from the MAVSDK API surface; only what arrives is reported.

    python scripts/probe_sih.py --uri <connection-url> --seconds 20 --out probe.json

Optionally (--set-rates) it also requests reporting rates, to check that
``set_rate_*`` works against this PX4. That changes only message intervals.
"""

from __future__ import annotations

import argparse
import asyncio
import enum
import json
import math
import sys
import time
from collections import defaultdict
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from mavsdk.asyncio import Configuration, Mavsdk  # noqa: E402
from mavsdk import ComponentType  # noqa: E402

from app.aircraft.readonly_guard import ReadOnlyAircraft  # noqa: E402

STREAMS = [
    "position", "home", "heading", "altitude", "attitude_euler", "velocity_ned",
    "gps_info", "raw_gps", "battery", "armed", "in_air", "landed_state",
    "flight_mode", "health", "health_all_ok", "status_text", "rc_status",
    "unix_epoch_time",
]
RATE_STREAMS = {
    "position": 5.0, "attitude_euler": 10.0, "velocity_ned": 5.0, "gps_info": 1.0,
    "battery": 1.0,
}


def to_plain(obj: Any) -> Any:
    if isinstance(obj, enum.Enum):
        return obj.name
    if isinstance(obj, (bool, int, str)) or obj is None:
        return obj
    if isinstance(obj, float):
        if math.isnan(obj):
            return "NaN"
        if math.isinf(obj):
            return "Inf" if obj > 0 else "-Inf"
        return obj
    if isinstance(obj, (list, tuple)):
        return [to_plain(x) for x in obj]
    attrs = {k: v for k, v in vars(obj).items() if not k.startswith("_")} if hasattr(obj, "__dict__") else {}
    if attrs:
        return {k: to_plain(v) for k, v in attrs.items()}
    return repr(obj)


def odd_fields(plain: Any, prefix: str = "") -> list[str]:
    out: list[str] = []
    if isinstance(plain, dict):
        for k, v in plain.items():
            out += odd_fields(v, f"{prefix}{k}.")
    elif plain in ("NaN", "Inf", "-Inf"):
        out.append(prefix.rstrip("."))
    return out


async def consume(name: str, aircraft: ReadOnlyAircraft, stats: dict, t_end: float) -> None:
    gen = getattr(aircraft.telemetry, f"subscribe_{name}")()
    try:
        async for sample in gen:
            now = time.monotonic()
            s = stats[name]
            s["count"] += 1
            s.setdefault("first_t", now)
            s["last_t"] = now
            plain = to_plain(sample)
            s.setdefault("first_sample", plain)
            s["last_sample"] = plain
            for f in odd_fields(plain):
                s["nonfinite_fields"].add(f)
            if now >= t_end:
                break
    except asyncio.CancelledError:
        raise
    except Exception as exc:  # report, do not hide
        stats[name]["error"] = f"{type(exc).__name__}: {exc}"
    finally:
        await gen.aclose()


async def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--uri", required=True, help="MAVSDK connection URL (the value of px4.connection_uri)")
    ap.add_argument("--seconds", type=float, default=20.0)
    ap.add_argument("--connect-timeout", type=float, default=15.0)
    ap.add_argument("--set-rates", action="store_true")
    ap.add_argument("--out", default="-")
    args = ap.parse_args()

    config = Configuration.create_with_component_type(ComponentType.COMPANION_COMPUTER)
    report: dict[str, Any] = {
        "uri": args.uri,
        "agent_system_id": config.system_id,
        "agent_component_id": config.component_id,
    }
    async with Mavsdk(config) as mavsdk:
        report["mavsdk_version"] = await mavsdk.version()
        t0 = time.monotonic()
        await mavsdk.add_any_connection(args.uri)
        system = await mavsdk.first_autopilot(timeout_s=args.connect_timeout)
        if system is None:
            report["connected"] = False
            print(json.dumps(report, indent=2))
            return 1
        report["connected"] = True
        report["time_to_autopilot_s"] = round(time.monotonic() - t0, 2)
        report["px4_system_id"] = await system.get_system_id()
        report["px4_component_ids"] = list(await system.component_ids())
        aircraft = ReadOnlyAircraft(system)

        if args.set_rates:
            results = {}
            for stream, hz in RATE_STREAMS.items():
                try:
                    await getattr(aircraft.telemetry, f"set_rate_{stream}")(hz)
                    results[stream] = f"ok ({hz} Hz)"
                except Exception as exc:
                    results[stream] = f"{type(exc).__name__}: {exc}"
            report["set_rate_results"] = results

        stats: dict[str, dict] = defaultdict(lambda: {"count": 0, "nonfinite_fields": set()})
        t_end = time.monotonic() + args.seconds
        tasks = [asyncio.create_task(consume(n, aircraft, stats, t_end)) for n in STREAMS]
        await asyncio.sleep(args.seconds)
        for t in tasks:
            t.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)

        streams_out = {}
        for name in STREAMS:
            s = stats.get(name, {"count": 0, "nonfinite_fields": set()})
            span = (s.get("last_t", 0) - s.get("first_t", 0)) if s["count"] > 1 else 0
            streams_out[name] = {
                "messages": s["count"],
                "observed_rate_hz": round((s["count"] - 1) / span, 2) if span > 0 else None,
                "first_sample": s.get("first_sample"),
                "last_sample": s.get("last_sample"),
                "nonfinite_fields": sorted(s["nonfinite_fields"]),
                **({"error": s["error"]} if "error" in s else {}),
            }
        report["streams"] = streams_out
        aircraft.close()

    text = json.dumps(report, indent=2, default=str)
    if args.out == "-":
        print(text)
    else:
        Path(args.out).write_text(text + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
