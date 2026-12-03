#!/usr/bin/env python3
"""Read-only: dump PX4 parameters relevant to data-link / companion / RC loss failsafes.

Uses the read-only guard (``params.get_*`` only). It never sets a parameter.

    python scripts/read_failsafe_params.py --uri <connection-url> --out params.json
"""

from __future__ import annotations

import argparse
import asyncio
import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from mavsdk import ComponentType  # noqa: E402
from mavsdk.asyncio import Configuration, Mavsdk  # noqa: E402

from app.aircraft.readonly_guard import ReadOnlyAircraft  # noqa: E402

# Any parameter whose name matches is reported, so nothing relevant is missed by an
# overly narrow hand-written list.
PATTERN = re.compile(
    r"(DLL|DL_LOSS|RC_LOSS|RCL|OBC|OBL|OF_LOSS|HLDL|FAIL|LOW_BAT|BAT_ACT|GF_ACTION|"
    r"RTL_|EXCEPT|ARM_CHK|HB_|LOSS_T|NAV_.*_ACT)",
    re.IGNORECASE,
)


async def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--uri", required=True)
    ap.add_argument("--connect-timeout", type=float, default=15.0)
    ap.add_argument("--out", default="-")
    args = ap.parse_args()

    config = Configuration.create_with_component_type(ComponentType.COMPANION_COMPUTER)
    async with Mavsdk(config) as mavsdk:
        await mavsdk.add_any_connection(args.uri)
        system = await mavsdk.first_autopilot(timeout_s=args.connect_timeout)
        if system is None:
            print("no autopilot found", file=sys.stderr)
            return 1
        aircraft = ReadOnlyAircraft(system)
        all_params = await aircraft.params.get_all_params()
        found: dict[str, float | int] = {}
        for p in list(all_params.int_params) + list(all_params.float_params):
            if PATTERN.search(p.name):
                found[p.name] = p.value
        total = len(all_params.int_params) + len(all_params.float_params)
        aircraft.close()

    report = {"total_params_read": total, "matched": dict(sorted(found.items()))}
    text = json.dumps(report, indent=2)
    if args.out == "-":
        print(text)
    else:
        Path(args.out).write_text(text + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
