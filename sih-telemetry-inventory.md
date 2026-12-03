# PX4 SIH telemetry inventory (Stage 3)

Everything in this document was **observed from a running simulator** by `scripts/probe_sih.py`
(read-only, through the guard). Nothing is inferred from the MAVSDK API surface. Raw data:
`docs/evidence/probe-default-rates.json` and `docs/evidence/probe-requested-rates.json`.

## Read this first: which simulator was measured

| | |
|---|---|
| Simulator measured | **PX4 v1.16.2, SIH quadrotor (`10040_sihsim_quadx`), built from source in the sandbox used to develop Stage 3** |
| NOT measured | **Your existing PX4 SIH installation.** It was not reachable from this environment. |
| Consequence | Treat every table below as the result for *this* build. Re-run the probe on your instance and compare: `python scripts/probe_sih.py --uri udpin://0.0.0.0:14540 --seconds 60 --out probe.json`. Differences in PX4 version, airframe or parameters can change what is available. |
| Observation length | 20 s (default rates) and 15 s (requested rates). **Not** the 5-minute observation window set in the acceptance criteria. A 240 s soak confirmed the streams keep flowing (240 snapshots, 0 errors) but did not re-measure per-field rates. |
| MAVSDK | Python package `mavsdk` **4.3.0** (native binding; no `mavsdk_server`, no gRPC) |

## 1. Connection facts (verified)

| Item | Observed |
|---|---|
| Agent connection URL | `udpin://0.0.0.0:14540` (listen on local UDP port 14540). The older `udp://:14540` form works but MAVSDK warns it is deprecated. |
| PX4 side, onboard/API link | PX4 sends from local port 14580 to remote port **14540** (from PX4's startup log) |
| PX4 side, GCS link | local port 18570 to remote port **14550** (startup log). QGroundControl normally listens here. |
| Time to find the autopilot | 0.92 s after connecting |
| PX4 MAVLink identity | system 1, component 1 |
| Agent identity | system 1, component 195, registered as a companion computer. PX4's own `telemetry_status` showed `heartbeat_type_onboard_controller: True` and `heartbeat_type_gcs: False` while the agent was connected. |

QGroundControl and the agent use different ports on PX4's side, so they are expected to coexist.
**This was not tested** (QGroundControl was not available here).

## 2. Streams: rates observed

Without any request PX4 streams some topics very fast. The agent therefore requests rates for five streams;
`set_rate_*` was verified to be honoured (all five returned success and the observed rates followed).

| MAVSDK stream | Default rate | With requested rate | Agent requests |
|---|---|---|---|
| position | 49.3 Hz | 4.95 Hz | 5 Hz |
| heading | 49.3 Hz | 4.95 Hz (follows position) | none |
| attitude_euler | 98.6 Hz | 9.91 Hz | 10 Hz |
| velocity_ned | 49.3 Hz | 4.95 Hz | 5 Hz |
| gps_info | 7.9 Hz | 0.99 Hz | 1 Hz |
| battery | 0.94 Hz | 1.22 Hz | 1 Hz |
| altitude | 9.9 Hz | 9.9 Hz | none |
| armed, flight_mode, health | 0.99 Hz | 0.99 Hz | none |
| in_air, landed_state | 4.9 Hz | 4.95 Hz | none |
| health_all_ok | 5.9 Hz | 5.9 Hz | none |
| home | 0.49 Hz | 0.5 Hz | not subscribed (probe only) |
| raw_gps, rc_status | 7.9 Hz, 4.9 Hz | 0.99 Hz, 4.95 Hz | not subscribed (probe only) |
| unix_epoch_time | 0.99 Hz | 0.99 Hz | not subscribed (probe only) |
| status_text | **no message in 20 s** | no message in 15 s | event stream, subscribed |

Effect of the requests: the 13 streams the agent subscribes to add up to about 284 messages per second at default rates versus about 56 per second with the requests (sums of the observed rates above).

## 3. Fields available in SIH (observed real values)

Values are one sample from the probe; the vehicle was on the ground, disarmed.

| Agent field | Source | Observed | Notes |
|---|---|---|---|
| `lat_deg`, `lon_deg` | position | 47.3977428, 8.545594 | |
| `alt_amsl_m` | position.absolute_altitude_m | 489.381 | |
| `alt_rel_home_m` | position.relative_altitude_m | **-0.403** | Negative at rest: the home point (AMSL 489.785) is 0.40 m above the vehicle's reference. Legitimate, not an error. |
| `alt_agl_m` | altitude.altitude_terrain_m | **-0.138** | **Available in SIH**, but negative at rest. Simulated terrain, not a physical ground measurement. Do not assume it is available on hardware. |
| `heading_deg` | heading | 358.65 | normalised to [0, 360) |
| `roll_deg`, `pitch_deg`, `yaw_deg` | attitude_euler | -0.097, 0.055, -1.347 | yaw in [-180, 180) |
| `vel_n/e/d_m_s` | velocity_ned | -0.01, -0.02, 0.01 | |
| `ground_speed_m_s` | **derived**: hypot(north, east) | about 0.022 | the only derived field; unavailable if either input is unusable |
| `battery_remaining_pct` | battery.remaining_percent | **100.0** | A **percentage 0-100**, not a 0-1 fraction |
| `battery_voltage_v` | battery.voltage_v | 16.2 | |
| `battery_current_a` | battery.current_battery_a | -1.0 | **Intermittent**: the probe saw NaN and -1.0 alternate |
| `gps_num_satellites`, `gps_fix_type` | gps_info | 10, FIX_3D | |
| `armed`, `in_air` | armed, in_air | false, false | |
| `flight_mode` | flight_mode | HOLD | |
| `landed_state` | landed_state | ON_GROUND | |
| `health_*_ok` (7 checks), `health_all_ok` | health, health_all_ok | all true | |

## 4. Unavailable (or unusable) in SIH

| Item | What was observed | How the agent reports it |
|---|---|---|
| `battery_temp_c` | `temperature_degc` is **NaN** in every sample | UNAVAILABLE, reason `nan` (never 0) |
| `battery_current_a` | NaN part of the time | UNAVAILABLE (`nan`) when NaN, VALUE when a number arrives |
| Battery `time_remaining_s`, `capacity_consumed_ah` | `time_remaining_s` NaN; `capacity_consumed_ah` reported 0.0 | not used as agent fields |
| RC | `rc_status`: `is_available: false`, `was_available_once: false`, signal strength NaN | not used |
| STATUS_TEXT | no message arrived in 20 s or 15 s | handled as events when they do arrive |
| Failsafe flags | MAVSDK telemetry exposes no failsafe flag. The agent's `failsafe_suspected` is a **heuristic from STATUS_TEXT only**. It could not be exercised because no failsafe status text was produced. | see `px4-failsafe-findings.md` |

Streams that returned data but whose fields the agent does not use: `home`, `raw_gps` (hdop 0.7, vdop 1.1, GPS ground speed),
`unix_epoch_time` (PX4's clock in microseconds, available; a possible time source for a later stage).

## 5. How staleness and disconnection are decided (as implemented and tested)

* **Stale:** a stream is stale when its newest message is older than `stale_factor` (2.5) times the larger of its
  expected period (from `telemetry.expected_rate_hz`) and its observed period. A stale field is reported as STALE with its last
  real value and age; the live value is empty. Time is measured with the monotonic clock only.
  A NaN inside a healthy stream is UNAVAILABLE, not STALE.
* **Disconnected:** the link monitor declares DISCONNECTED when MAVSDK reports the heartbeat lost for 1.0 s, or when no telemetry at all has
  arrived for 5 s. While DISCONNECTED, every reading is DISCONNECTED (last value kept, labelled with its age) in the same snapshot.
  Measured against the live SIH: **loss was detected 3.19-3.95 s after PX4 was stopped** (5 cycles).
  Most of that interval is MAVSDK's own heartbeat timeout (MAVSDK logs a heartbeat timeout; its length was not measured separately).
* **Never connected:** before the first connection, readings are UNAVAILABLE (`never_received`), not DISCONNECTED.

## 6. Configuration implied by these observations

`config/base.toml` sets the expected rates conservatively from the table above (position 5, attitude 10, velocity 5,
gps 1, battery 1, state streams 1, altitude 2 Hz) so a stream is not marked stale merely because it is slow.
