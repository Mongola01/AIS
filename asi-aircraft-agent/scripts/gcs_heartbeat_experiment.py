#!/usr/bin/env python3
"""SIMULATOR-ONLY research helper. NOT part of the agent and never run by it.

Sends MAV_TYPE_GCS heartbeats to a PX4 SITL instance for a fixed time and then stops, so
that PX4's *GCS* data-link-loss logic can be observed (see docs/px4-failsafe-findings.md).
Needs pymavlink, which is deliberately not a dependency of the agent; run it in any
environment that has pymavlink (for example the PX4 build virtualenv).

    python scripts/gcs_heartbeat_experiment.py --target udpout:127.0.0.1:<px4-gcs-local-port> --seconds 8
"""

import argparse
import time

from pymavlink import mavutil


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--target", required=True, help="pymavlink connection string to PX4's GCS link")
    ap.add_argument("--seconds", type=float, default=8.0)
    args = ap.parse_args()
    conn = mavutil.mavlink_connection(args.target, source_system=255, source_component=190)
    end = time.time() + args.seconds
    sent = 0
    while time.time() < end:
        conn.mav.heartbeat_send(mavutil.mavlink.MAV_TYPE_GCS, mavutil.mavlink.MAV_AUTOPILOT_INVALID,
                                0, 0, mavutil.mavlink.MAV_STATE_ACTIVE)
        sent += 1
        time.sleep(1.0)
    print(f"sent {sent} GCS heartbeats, now silent")


if __name__ == "__main__":
    main()
