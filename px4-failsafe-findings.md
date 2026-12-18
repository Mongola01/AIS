# PX4 failsafe findings: data-link and companion-computer loss (Stage 3)

Each statement is labelled:

* **[RUNTIME]** observed on a running PX4 SIH during Stage 3 (evidence file named).
* **[SOURCE]** read from PX4 v1.16.2 source code. Not by itself proof of runtime behaviour.
* **[NOT VERIFIED]** an assumption or an untested case. Do not rely on it.

## Scope and a limit you must know about

All runtime results are for **PX4 v1.16.2, SIH quadrotor, built from source in the Stage 3 development sandbox, with its default SIH
parameters.** They are **not** results for your existing SIH installation (not reachable from here) and **not** for a real Pixhawk
airframe, whose parameters will differ. Re-run `scripts/read_failsafe_params.py` and `scripts/run_failsafe_experiment.sh` on your instance.

## 1. Short answer to the question in the specification

**A heartbeat gap, from the ground station or from the companion computer, did not cause RTL or any other action in this SIH.** [RUNTIME]
The "10 second" figure is the *GCS* timeout `COM_DL_LOSS_T`; it is not a companion-computer timeout, and the action that would follow is
switched off by `NAV_DLL_ACT = 0`. The companion-computer path (`COM_OBC_LOSS_T`, 5 s) only prints a warning. [RUNTIME + SOURCE]

## 2. Parameters read from the simulator [RUNTIME]

917 parameters read through the read-only guard (`docs/evidence/failsafe-params.json`):

| Parameter | Value | Meaning (PX4 v1.16.2 source documentation) |
|---|---|---|
| `NAV_DLL_ACT` | **0** | GCS connection-loss failsafe action. Values: 0 Disabled, 1 Hold, 2 Return, 3 Land, 5 Terminate, 6 Disarm |
| `COM_DL_LOSS_T` | **10** s | Seconds without datalink before the "GCS connection lost" state (range 5-300) |
| `COM_DLL_EXCEPT` | 0 | Modes exempt from the GCS-loss failsafe |
| `COM_OBC_LOSS_T` | **5.0** s | Seconds before **warning** that the onboard computer connection is lost (range 0-60) |
| `COM_OF_LOSS_T` / `COM_OBL_RC_ACT` | 1.0 s / 0 | Offboard-control loss. Applies only while flying in Offboard mode, which the agent never uses |
| `NAV_RCL_ACT` / `COM_RC_LOSS_T` | 2 / 0.5 s | RC-loss action and delay. The SIH has no RC (`rc_status`: never available), so this was not exercised |
| `COM_LOW_BAT_ACT`, `GF_ACTION`, `COM_HLDL_LOSS_T` | 3, 2, 120 | read, **not exercised** |

## 3. Which heartbeats count [SOURCE, partly RUNTIME]

* PX4's MAVLink receiver classifies heartbeats by `MAV_TYPE` (`mavlink_receiver.cpp`, around lines 2146-2160): `MAV_TYPE_GCS` feeds the
  GCS-link logic and `MAV_TYPE_ONBOARD_CONTROLLER` feeds the mission-computer logic. [SOURCE]
* **The agent registers as a companion computer, and PX4 recognised it as one.** While the agent was connected, `telemetry_status` showed
  `heartbeat_type_onboard_controller: True` and `heartbeat_type_gcs: False` on the onboard link. [RUNTIME]
* **The agent does not hide a real GCS link loss.** `failsafe_flags.gcs_connection_lost` was 1 from PX4 boot, stayed 1 throughout the
  period the agent was connected, and became 0 only when real GCS-type heartbeats were sent. [RUNTIME: `failsafe-experiment.txt`]
  This is why the agent must never present itself as a ground station: a `MAV_TYPE_GCS` heartbeat would reset PX4's GCS-loss timer. [SOURCE]

## 4. Experiments [RUNTIME: `docs/evidence/failsafe-experiment.txt`, `scripts/run_failsafe_experiment.sh`]

Simulator only. Helper script `scripts/gcs_heartbeat_experiment.py` is **not part of the agent** and is never run by it.

**A. Companion-computer loss.** Run the agent 12 s against the SIH, stop it, observe 12 s.
* PX4 console: `WARN [commander] Connection to mission computer lost`.
* No mode change, no failsafe (section 5).

**B. GCS loss.** Send `MAV_TYPE_GCS` heartbeats at 1 Hz for 8 s, then stop, observe 16 s.
* PX4 console: `INFO [commander] Connection to ground station lost`.
* In the flight log `gcs_connection_lost` went 1 → 0 (35.8 s, heartbeats began) → 1 (55.0 s), about 11 s after the last heartbeat; consistent with
  the 10 s threshold given 1 Hz heartbeats and one-second timestamps in the experiment script.
* No mode change, no failsafe (section 5).

## 5. Flight-log analysis [RUNTIME: same file, produced by `scripts/analyse_ulog.py`]

Log of 59.5 s covering PX4 start, the agent run (experiment A), and experiment B:

| Check | Result |
|---|---|
| `arming_state` changes | none: stayed 1 (disarmed) for the whole log |
| `nav_state` changes | none: stayed 4 (hold) for the whole log |
| `vehicle_status.failsafe` | stayed 0 for the whole log |
| `vehicle_command` messages received | **exactly one**, command 211, from an internal PX4 component. **None originated from the agent.** |

The agent also sent `MAV_CMD_SET_MESSAGE_INTERVAL` requests (rate settings). They did not appear as `vehicle_command` entries: they configure
reporting streams in the MAVLink module and never reach the commander. They are not flight commands.

## 6. What the agent does and does not do on loss

* The agent reports link loss locally (state transition and DISCONNECTED readings). It performs **no action on the aircraft**. [RUNTIME]
* **Operational consequence:** a registered companion computer that stops sending heartbeats makes PX4 print the "mission computer lost" warning after
  `COM_OBC_LOSS_T`. [RUNTIME] On an aircraft whose parameters or firmware wire that state to an action, stopping the agent could have an effect. [NOT VERIFIED]
  Check this against the real flight controller's configuration before onboard use.

## 7. Not verified

* Behaviour with `NAV_DLL_ACT` set to anything other than 0. [SOURCE says the action only occurs when it is non-zero; not run, because it would
  change what the simulated vehicle does.]
* Source observation: `gcs_connection_lost` is 1 at boot before any GCS has connected [RUNTIME flag value]. What PX4 would do about that with an action enabled
  and no GCS ever attached is an inference from the source, not tested.
* RC loss, battery, geofence and other failsafes; arming/disarming behaviour; any real hardware or other PX4 version.
* PX4's `failsafe` flag semantics for causes other than the two tested; the agent's `failsafe_suspected` heuristic (STATUS_TEXT based) was not triggered by a real event.
* A source search found no use of the mission-computer-lost state in PX4's failsafe handling [SOURCE]; the runtime result agrees (no action), but this was
  checked for one version only.
