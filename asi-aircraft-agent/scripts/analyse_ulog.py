#!/usr/bin/env python3
"""Research aid: summarise a PX4 flight log (.ulg) for read-only / failsafe verification.

Reports, for the whole log:
  * every vehicle_command PX4 received, grouped by (command id, source system, source component)
  * every change of arming_state, nav_state and the failsafe flags, with the time it happened

Needs pyulog (not an agent dependency; it ships in PX4's build requirements).

    python scripts/analyse_ulog.py <path-to-log.ulg>
"""

import collections
import sys

import numpy as np
from pyulog import ULog

MAV_CMD_NAMES = {21: "NAV_LAND", 22: "NAV_TAKEOFF", 176: "DO_SET_MODE", 211: "(PX4-internal)",
                 300: "MISSION_START", 400: "COMPONENT_ARM_DISARM", 511: "SET_MESSAGE_INTERVAL"}


def changes(ts: np.ndarray, values: np.ndarray, t0: int) -> list[tuple[float, int]]:
    out = [(round((int(ts[0]) - t0) / 1e6, 1), int(values[0]))]
    for i in range(1, len(values)):
        if values[i] != values[i - 1]:
            out.append((round((int(ts[i]) - t0) / 1e6, 1), int(values[i])))
    return out


def main(path: str) -> None:
    u = ULog(path)
    t0 = int(u.start_timestamp)
    print(f"log: {path.split('/')[-1]}   duration: {(int(u.last_timestamp) - t0) / 1e6:.1f} s")

    counts: collections.Counter = collections.Counter()
    for d in (x for x in u.data_list if x.name == "vehicle_command"):
        for i in range(len(d.data["timestamp"])):
            counts[(int(d.data["command"][i]), int(d.data["source_system"][i]),
                    int(d.data["source_component"][i]))] += 1
    print("\nvehicle_command received (command, source system/component) -> count")
    if not counts:
        print("  none")
    for (cmd, sysid, comp), n in sorted(counts.items()):
        print(f"  {cmd:4d} {MAV_CMD_NAMES.get(cmd, '?'):22s} from {sysid}/{comp}: {n}")

    for topic, fields in (("vehicle_status", ["arming_state", "nav_state", "failsafe",
                                              "gcs_connection_lost", "gcs_connection_lost_counter"]),
                          ("failsafe_flags", ["gcs_connection_lost", "offboard_control_signal_lost",
                                              "manual_control_signal_lost"])):
        found = [x for x in u.data_list if x.name == topic]
        if not found:
            print(f"\n{topic}: not logged")
            continue
        d = found[0]
        ts = d.data["timestamp"].astype(np.int64)
        print(f"\n{topic}: {len(ts)} samples. Changes as (seconds since log start, value):")
        for field in fields:
            if field in d.data:
                print(f"  {field:30s} {changes(ts, d.data[field], t0)}")
    print("\nreference: arming_state 1=disarmed 2=armed | nav_state 4=hold(auto loiter) 2=position "
          "5=return 17=takeoff 18=land")


if __name__ == "__main__":
    main(sys.argv[1])
