# ASI Aircraft Agent: Stage 3 (read-only PX4 SIH monitor)

A small Python service that connects to a PX4 flight controller (here: the SIH simulated quadrotor) over MAVLink/UDP,
reads telemetry, labels every value as **VALUE / UNAVAILABLE / STALE / DISCONNECTED**, classifies aircraft status, and
reports it locally (terminal, structured logs, optional JSONL file).

**Stage 3 is strictly read-only and local.** It does not talk to the ASI backend, synchronise or verify missions, queue or retry data,
use SQLite, execute any command, or integrate RF/camera hardware. Those are later stages. It never arms, disarms, takes off, lands,
changes flight mode, or uploads a mission (see "Read-only guarantee").

## Requirements

* Linux (developed on Ubuntu 24.04; target Fedora). Python **3.11 or newer** (tested on **3.12.3 only**).
* Wheels for all four runtime dependencies resolve for Python 3.12, 3.13 and 3.14 on x86_64 and for 3.11 and 3.13 on aarch64 (Raspberry Pi).
  That was checked by dependency resolution only; it was **not run on Fedora or on a Pi**.
* A PX4 SIH quadrotor simulation (see "Connect to PX4 SIH").

## Install (Fedora)

```bash
sudo dnf install -y python3 python3-pip git        # need Python >= 3.11; check: python3 --version
cd asi-aircraft-agent
python3 -m venv .venv
source .venv/bin/activate
pip install -e ".[dev]"                            # runtime: mavsdk, pydantic, pydantic-settings, structlog
```

Runtime dependencies are exactly those four. `pytest`, `pytest-asyncio` and `pytest-cov` are dev-only.

## Connect to PX4 SIH

1. Start the simulator from your PX4 checkout (this is PX4's documented command; during Stage 3 the built binary was started directly instead, see `tests/sitl/px4_process.py`):

   ```bash
   cd ~/PX4-Autopilot && make px4_sitl sihsim_quadx        # or: PX4_DIR=~/PX4-Autopilot scripts/run_sitl.sh
   ```
2. PX4 sends its onboard/API stream to local UDP port **14540** and its GCS stream to **14550** (verified on PX4 v1.16.2 from its startup log). The agent
   listens on 14540 (`udpin://0.0.0.0:14540`, set in `config/base.toml`), so it can run next to QGroundControl, which uses 14550. *Running both together was not tested.*
3. Only **one** PX4 instance can run at a time. A second one exits immediately ("PX4 server already running for instance 0").

## Configure

Layers, highest priority first: CLI flags, `ASI_AGENT_*` environment variables (nested keys use `__`), `.env`, `config/<environment>.toml`, `config/base.toml`.

```bash
cp .env.example .env        # optional; every variable is optional
```

| Setting | Default | Meaning |
|---|---|---|
| `ASI_AGENT_ENVIRONMENT` | `development` | picks `config/<environment>.toml`: `development`, `simulation`, `testing`, `onboard` |
| `ASI_AGENT_AIRCRAFT_ID` / `aircraft_id` | `ASI-SIM-01` | label on all output |
| `px4.connection_uri` | `udpin://0.0.0.0:14540` | MAVSDK connection URL (the only place the port lives) |
| `px4.stream_rates` | position 5, attitude 10, velocity 5, gps 1, battery 1 Hz | rates requested from PX4 (changes reporting only) |
| `telemetry.sampler_interval_s` | 1.0 | snapshot/display period |
| `telemetry.stale_factor`, `telemetry.expected_rate_hz` | 2.5, per stream | staleness threshold |
| `link.connect_confirm_s`, `disconnect_confirm_s`, `data_silence_s` | 0.5, 1.0, 5.0 | link-state hysteresis |
| `status.battery_low_pct`, `battery_critical_pct` | 25, 10 | status levels |
| `display.mode` | `table` | `table`, `jsonl`, `off` |
| `recording.enabled`, `recording.path` | off | optional JSONL file |
| `logging.level`, `.format`, `.file` | INFO, console | `format = "json"` for machines |

Unknown keys are rejected at startup (for example anything under `[commands]` or `[backend]`, which do not exist in this stage). So are unknown `ASI_AGENT_*`
variables. The `onboard` environment is a **placeholder, not exercised**.

## Run

```bash
source .venv/bin/activate
python -m app.main --env simulation                         # live table, Ctrl+C to stop
python -m app.main --env simulation --display jsonl         # one JSON object per line on stdout (logs go to stderr)
python -m app.main --env simulation --record rec.jsonl      # also write a local JSONL recording
python -m app.main --env simulation --duration 30           # stop by itself after 30 s
scripts/run_agent.sh                                        # same as the first command
```

Exit codes: 0 normal (including Ctrl+C / SIGTERM), 2 configuration error. The agent starts and stays alive with no PX4 running; it reports `connecting` and
every field as UNAVAILABLE until PX4 appears.

## What you will see

* `link`: `connecting` (never connected), `connected`, `disconnected` (was connected, now lost).
* One row per field with its state. **VALUE** is a real fresh number. **UNAVAILABLE** has a reason (`nan`, `never_received`, `not_provided`, `implausible`, `unknown`).
  **STALE** shows the last real value and its age; **DISCONNECTED** shows the last real value while the link is down. Only VALUE is live.
* State changes (link, armed, flight mode, landed state, GPS class, battery level, health, suspected failsafe) each produce exactly one `state.transition` log line with a UUID.

How states are decided, and which fields SIH really provides: `docs/sih-telemetry-inventory.md`. PX4 failsafe behaviour: `docs/px4-failsafe-findings.md`.

## Read-only guarantee

Layered, and tested:

1. `app/aircraft/readonly_guard.py` is the only code that builds MAVSDK plugins. Telemetry allows only `subscribe_*` and `set_rate_*`; parameters allow only `get_*`. The wrapped
   plugin is held in a closure, so it is not reachable as an attribute. This prevents accidental misuse; it is **not** a defence against hostile code inside the same process.
2. A source scan (an **allowlist**: only the `telemetry` and `param` plugins may be imported) fails the test suite on any other MAVSDK plugin, and a tripwire test fails if an installed
   MAVSDK contains a plugin nobody has classified.
3. Observed at the vehicle: during runs against the SIH, PX4's flight log shows no arm, mode, takeoff, land or mission command from the agent, and `arming_state`, `nav_state` and `failsafe` never changed (`docs/evidence/failsafe-experiment.txt`).

Rate requests (`set_rate_*`) send MAVLink message-interval requests. They change how often PX4 reports; they are not flight commands.

**Side effect to know:** the agent identifies itself as a companion computer. If it stops, PX4 prints "Connection to mission computer lost" after `COM_OBC_LOSS_T` (5 s). In the SIH nothing else happened.

## Tests

```bash
pytest tests/unit                                                  # no simulator needed (175 tests)
ASI_SITL=1 PX4_BUILD_DIR=<PX4-Autopilot>/build/px4_sitl_default \
  pytest tests/sitl -m sitl -s                                     # starts and stops a real PX4 SIH itself (3 tests)
ASI_SITL=1 ASI_SITL_CYCLES=5 PX4_BUILD_DIR=... pytest tests/sitl -m sitl -s -k loss   # 5 stop/start cycles
ASI_SITL=1 PX4_BUILD_DIR=... python -m tests.sitl.soak --seconds 240                  # soak run
```

The SITL tests need a **built** PX4 tree and **no other `px4` running**. Results and evidence: `docs/evidence/` and `docs/STAGE3_HANDOVER.md`.

## Demonstration (about 3 minutes)

Terminal 1: `cd ~/PX4-Autopilot && make px4_sitl sihsim_quadx` and wait for "Ready for takeoff!".
Terminal 2: `cd asi-aircraft-agent && source .venv/bin/activate && python -m app.main --env simulation`.

1. Within about a second `link=connected`; the table fills with VALUE rows. `battery_temp_c` shows `unavailable (nan)`: the SIH does not provide it.
2. Stop PX4 in terminal 1 (Ctrl+C, or `pkill -x px4` from another terminal). After about 3-4 s the link goes `disconnected` and every row becomes `disconnected` with its last value and age.
3. Start PX4 again. The link returns to `connected` within a second or so and rows go back to VALUE.
4. Ctrl+C in terminal 2: the agent stops cleanly (exit code 0).

## Known limitations (Stage 3)

* Verified against a PX4 v1.16.2 SIH built during development, **not** your existing SIH. QGroundControl coexistence, Fedora and Raspberry Pi were not run.
* Inventory observed over 20 s and 15 s runs; the soak was 240 s, not 30 minutes.
* `failsafe_suspected` is a heuristic from STATUS_TEXT; MAVSDK exposes no failsafe flag, and it was never triggered by a real event.
* `ground_speed_m_s` is derived from NED velocity. `alt_agl_m` comes from simulated terrain.
* Telemetry timestamps are the agent's UTC receive time. The JSONL recorder is a debugging aid, not a delivery queue.
