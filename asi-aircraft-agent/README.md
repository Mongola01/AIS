# ASI Aircraft Agent: Stage 6 (PX4 monitor, backend link, durable outbox, secure commands)

A small Python service that connects to a PX4 flight controller (here: the SIH simulated quadrotor) over MAVLink/UDP,
reads telemetry, labels every value as **VALUE / UNAVAILABLE / STALE / DISCONNECTED**, classifies aircraft status, and
reports it locally (terminal, structured logs, optional JSONL file).

**Stage 4** adds an optional, outbound-only HTTPS link to the ASI-GCS backend (section "Stage 4: backend communication"): signed device
requests, telemetry/status/event publishing and verified mission synchronisation. It is **off by default**; with it off the agent is
exactly the Stage 3 monitor.

**Stage 5** stores everything bound for the backend in a durable SQLite outbox (store-and-forward; `docs/STAGE5_HANDOVER.md`).

**Stage 6** handles operator commands (`loiter`, `rtl`, `abort`) securely: signature with a separate command key, aircraft and
mission binding, expiry, replay protection, a local safety policy, durable command records and acknowledgements to the backend
(`docs/STAGE6_HANDOVER.md`). **Command execution is OFF by default**: commands are then verified and answered
`execution_disabled`, and the PX4 side stays strictly read-only. Only with `commands.execution_enabled = true` may the agent ask PX4
for exactly two mode changes, Hold and Return (see "Read-only guarantee"). It never arms, disarms, takes off, lands, uploads
missions, or touches actuators. Still out of scope: mission upload to the flight controller, RF/camera hardware.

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
pip install -e ".[dev]"                            # runtime: mavsdk, pydantic, pydantic-settings, structlog, httpx, cryptography
```

Runtime dependencies are exactly six: the Stage 3 four, plus `httpx` (backend HTTP) and `cryptography` (Ed25519 mission verification) added in Stage 4. `pytest`, `pytest-asyncio` and `pytest-cov` are dev-only.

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

Unknown keys are rejected at startup (a misspelt `[commands]` key, for example, can never silently change execution). So are unknown `ASI_AGENT_*`
variables. Stage 4-6 settings (`[backend]`, `[publish]`, `[mission]`, `[storage]`, `[commands]`) are listed in `config/base.toml` and below. The `onboard` environment is a **placeholder, not exercised**.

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
2. A source scan (an **allowlist**: only the `telemetry` and `param` plugins, plus `action` inside `readonly_guard.py` only) fails the test suite on any other MAVSDK plugin, and a
   tripwire test fails if an installed MAVSDK contains a plugin nobody has classified.
3. Observed at the vehicle: during runs against the SIH, PX4's flight log shows no arm, mode, takeoff, land or mission command from the agent, and `arming_state`, `nav_state` and `failsafe` never changed (`docs/evidence/failsafe-experiment.txt`). (Stage 3 observation; with command execution disabled, the default, the action plugin is not even constructed.)

**Stage 6 exception (deliberate, reviewed):** with `commands.execution_enabled = true` only, `readonly_guard.build_flight_actions` constructs the
`action` plugin behind an exact allowlist of two methods, `hold` (backend `loiter`) and `return_to_launch` (backend `rtl`, `abort` in flight).
Every other action (arm, takeoff, land, kill, terminate, reboot, goto, actuators, home...) raises `ReadOnlyViolation` without reaching MAVSDK
(tested for 19 names). With execution disabled, the plugin is never constructed.

Rate requests (`set_rate_*`) send MAVLink message-interval requests. They change how often PX4 reports; they are not flight commands.

**Side effect to know:** the agent identifies itself as a companion computer. If it stops, PX4 prints "Connection to mission computer lost" after `COM_OBC_LOSS_T` (5 s). In the SIH nothing else happened.

## Stage 4: backend communication

Contract source: the backend code on `integration-f-b` and `asi-backend/asi-backend/DEVICE_API.md`. Verified against the running backend; details,
gaps and evidence in `docs/STAGE4_HANDOVER.md`.

**What it does (only when `backend.enabled = true`):**

| Function | Backend route | Behaviour |
|---|---|---|
| Telemetry | `POST /api/v1/telemetry/ingest` | One record per snapshot with a live position + altitude; non-VALUE fields are `null`, never last values. Batched every 2 s, per-record `accepted`/`duplicate`/`rejected` handled. |
| Events | same batch, `events[]` | Every state transition (id = its UUID) and PX4 status text at warning+. Retries cannot duplicate them. |
| Status | `POST /api/v1/drone/status` | Latest status every 5 s and on PX4 link changes; unknowns are `null`. |
| Missions | `GET /api/v1/missions/sync`, `GET /api/v1/signing/keys` | ETag/304, Ed25519 verification, schema/identity/age checks, cancellation, version change, reassignment. Signed assignment (aircraft, version, expiry) required. Failures reported via `POST /api/v1/drone/ack` `failedMissions` (idempotent, retried). Commands verified, not executed. |

Commands returned by sync are logged and **ignored** (no execution, no acknowledgement). Missions are never reported as loaded.

**Setup:**

1. Get the device ID and HMAC key that the backend's device registry has for this aircraft. Set `aircraft_id` to that ID (the agent refuses a
   different `backend.device_id`). Put the Base64 key in a file readable only by the agent user (`chmod 600`).
2. Get the mission signing key ID (the backend's `ASI_MISSION_SIGNING_KEY_ID`). Optionally pin its public key too.
3. Configure, for example in `.env`:

   ```bash
   ASI_AGENT_AIRCRAFT_ID=asi-drone-001
   ASI_AGENT_BACKEND__ENABLED=true
   ASI_AGENT_BACKEND__BASE_URL=https://gcs.example.org         # https is required
   ASI_AGENT_BACKEND__DEVICE_KEY_FILE=/etc/asi-agent/device.key
   ASI_AGENT_MISSION__TRUSTED_KEY_IDS=["asi-mission-key-1"]
   # optional: ASI_AGENT_MISSION__PINNED_PUBLIC_KEYS={"asi-mission-key-1":"MCowBQYDK2VwAyEA..."}
   # optional: ASI_AGENT_BACKEND__CA_BUNDLE=/etc/asi-agent/backend-ca.pem
   ```
   For a backend on the same machine without TLS (development only): `ASI_AGENT_BACKEND__BASE_URL=http://127.0.0.1:8080` and
   `ASI_AGENT_BACKEND__ALLOW_PLAIN_HTTP_LOOPBACK=true`. Plain HTTP to any other host is refused, and there is no setting that disables
   certificate verification.
4. Run as before: `python -m app.main --env simulation`. Logs show `backend.enabled`, `mission.verified`/`mission.rejected`, and a
   `backend.summary` line every 60 s with delivery counters.

**Backend prerequisites found during verification** (see the handover, section 7): device keys must currently be supplied with
`ASI_DEVICE_KEYS_FILE` (the `ASI_DEVICE_0_*` variables do not authenticate), and `ASI_MISSION_ED25519_PUBLIC_KEY_BASE64` must be set for
`/signing/keys` to work (otherwise pin the key in the agent).

**Delivery (Stage 5):** undelivered telemetry, events, mission reports and command acknowledgements are kept in the SQLite outbox
(`[storage]`, default `data/asi-agent.sqlite3`) and survive restarts; anything discarded by policy is written to a loss ledger.

## Stage 6: commands

```bash
# Trust the backend's command key (purpose "command" in GET /signing/keys; default id "<missionKeyId>-cmd").
export ASI_AGENT_COMMANDS__TRUSTED_KEY_IDS='["asi-local-a4beb6457515-cmd"]'
python -m app.main --env simulation                                     # commands verified, answered execution_disabled
ASI_AGENT_COMMANDS__EXECUTION_ENABLED=true python -m app.main --env simulation   # SIMULATION ONLY: Hold / Return allowed
```

The pipeline, safety policy, reason codes, restart behaviour and live SIH evidence are in `docs/STAGE6_HANDOVER.md`.

## Tests

```bash
pytest tests/unit                                                  # no simulator or backend needed (439 tests)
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

## Known limitations (Stages 5 and 6)

See `docs/STAGE5_HANDOVER.md` section 8 and `docs/STAGE6_HANDOVER.md` section 7. Command execution was validated **only** in PX4 SIH
(docker), never on a real aircraft, Raspberry Pi or real radio link.

## Known limitations (Stage 4, as delivered; later status in brackets)

See `docs/STAGE4_HANDOVER.md`, sections 6 and 7. In short: in-memory delivery only [durable outbox since Stage 5]; telemetry was sent
with `missionId: null` [since Stage 7 it is tagged with the active verified mission, `publish.tag_active_mission`]; the signed
manifest has no aircraft, version or expiry field, so aircraft binding relies on the authenticated sync and expiry on a local age limit
[signed assignments since the gap closure]; three backend defects affected the integration [all fixed in the gap closure]; not tested on
real aircraft hardware, over real TLS, or on a Raspberry Pi [still true].
