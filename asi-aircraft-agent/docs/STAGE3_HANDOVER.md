# Stage 3 handover: ASI Aircraft Agent, read-only PX4 SIH integration

## 1. Status

**Stage 3 is complete for what could be verified in the development environment, with the gaps listed in section 9.** Nothing from Stage 4 or later
was built (a test enforces it: no `storage`, `communication`, `security`, `commands`, `mission` or `hardware` packages, and runtime dependencies are exactly
`mavsdk`, `pydantic`, `pydantic-settings`, `structlog`).

The most important caveat: **all PX4 results come from a PX4 v1.16.2 SIH quadrotor that I built from source in the sandbox, not from your existing SIH
installation, which was not reachable.** The scripts to repeat every measurement on your instance are in the project (section 8).

Project directory: `/home/claude/asi-aircraft-agent` (delivered as `asi-aircraft-agent-stage3.zip`).

## 2. Test results (all executed; raw output in `docs/evidence/`)

| Suite | Result | Evidence |
|---|---|---|
| Unit tests (no simulator) | **175 passed**, 0 failed, 16.6 s | `unit-tests.txt` |
| Simulation integration tests against live PX4 SIH | **3 passed**, 0 failed, 72 s (5 stop/start cycles) | `sitl-tests.txt` |
| **Total** | **178 passed, 0 failed** | |
| Lint (`ruff`, rules E9, F, B: syntax, pyflakes, bugbear) | All checks passed | `lint.txt` |
| Coverage, unit + simulation combined | **89% overall; 98% for `domain/` + `aircraft/`** (criterion was 85%) | `coverage-combined.txt` |
| Soak against live SIH | 240 s, 240 snapshots, 0 errors, 0 warnings, exit 0; RSS 50.7 MB flat; 12 file descriptors and 20 tasks at start and end | `soak-240s.json` |

Coverage caveat: `app/main.py` (0%) and most of `app/core/logging.py` (33%) show as uncovered only because the tests run them in a subprocess, where coverage is not collected.
They are exercised by the process-level tests (exit codes, signals). `mavsdk_source.py` is 79%, measured only by the live-simulator tests.

The 3 simulation tests: (1) connects within 10 s and reports honest real telemetry; (2) read-only, the vehicle state never changes during monitoring;
(3) loss and reconnection cycles. The unit tests cover normal readings, unavailable fields, stale readings, disconnected state, heading normalisation,
snapshots, link loss and reconnection, clean shutdown, and read-only restrictions, as required.

## 3. The 5 PX4 stop/start cycles (live SIH)

Each cycle: agent connected and streaming, PX4 stopped, agent must detect loss, PX4 restarted, agent must reconnect and all streams return. Same agent process throughout.

| Cycle | Loss detected after PX4 stopped | Reconnected after PX4 ready | All checked streams back to VALUE | Task growth | Descriptor growth |
|---|---|---|---|---|---|
| 1 | 3.59 s | 0.56 s | 1.27 s | 0 | 0 |
| 2 | 3.19 s | 0.56 s | 1.27 s | 0 | 0 |
| 3 | 3.19 s | 0.51 s | 0.51 s | 0 | 0 |
| 4 | 3.95 s | 0.56 s | 0.56 s | 0 | 0 |
| 5 | 3.90 s | 0.56 s | 1.27 s | 0 | 0 |

Per cycle the test asserts: every reading was DISCONNECTED (no live value) after the loss with the last value retained; link transitions were exactly
`connecting→connected` then `connected→disconnected→connected` per cycle; the agent exited with code 0 at the end. The agent was not restarted between cycles.
After the run no `px4` process was left. (A previous 5-cycle run during development gave the same range: 3.19-4.0 s.)

## 4. Flight-log evidence that the agent is read-only (live SIH)

`scripts/analyse_ulog.py` on PX4's own flight log, 59.5 s covering PX4 start, a 12 s agent run, and the GCS-loss experiment (`docs/evidence/failsafe-experiment.txt`):

* **`vehicle_command` messages received: exactly one**, command 211 from an internal PX4 component. **Zero from the agent.**
* `arming_state`: never changed (1, disarmed). `nav_state`: never changed (4, hold). `vehicle_status.failsafe`: never 1.
* PX4 console had no arm, takeoff, land, mode or mission lines in the SITL read-only test (the test fails if it finds any).

Why this is meaningful: the agent also sent rate requests during that run, and they did not show up as commands. A different earlier log (agent only, 20 s) gave the same
result (one internal command, no state change). The log files themselves are large and are not shipped; the analysis output is.

Static guarantees (also in the test suite): only the `telemetry` and `param` MAVSDK plugins may be imported (allowlist); telemetry permits `subscribe_*` and `set_rate_*`
only; parameters permit `get_*` only; a tripwire fails if the installed MAVSDK has an unclassified plugin (it found 13 plugins my first denylist had missed, which is why the scan is an allowlist).

## 5. Explanation of the "Terminated" output

Full write-up with commands and outputs: `docs/evidence/terminated-investigation.txt`.

* **What happened:** `scripts/run_failsafe_experiment.sh` printed only `Terminated`.
* **Cause (reproduced):** a PX4 instance was already running. PX4 allows one instance; a second prints `PX4 server already running for instance 0` and exits.
  The script waits for the *new* instance's log to say "Ready for takeoff", which can never happen, so it waited until my `timeout` killed it (exit status 124 in the
  reproduction, after 40 s). Bash prints `Terminated`, and `tee` captured only that.
* **Ruled out:** tool-call timeout (the kill came from my own `timeout`), MAVSDK server (4.x has none), test fixture (pytest was not involved), resource exhaustion (RSS flat at 50.7 MB, no growth in the soak), PX4 crash (the stale instance was healthy).
* **Limit:** I can't prove which leftover process existed during the original failing call. The exact symptom is reproduced by a pre-existing instance and did not recur once none existed.
* **Fix (in scope):** the script and the SITL test fixture now refuse to start when `px4` is already running (script exit 3 in 0 s with a clear message, never killing the
  pre-existing instance); the script also waits at most 60 s and detects PX4 exiting early. Verified against the reproduction.

## 6. Setup and run commands

```bash
# install (Fedora; Python >= 3.11)
sudo dnf install -y python3 python3-pip git
cd asi-aircraft-agent && python3 -m venv .venv && source .venv/bin/activate && pip install -e ".[dev]"

# simulator (your PX4 checkout)
cd ~/PX4-Autopilot && make px4_sitl sihsim_quadx

# configure (optional) and run
cp .env.example .env
python -m app.main --env simulation                      # add: --display jsonl | --record rec.jsonl | --duration 30

# tests
pytest tests/unit
ASI_SITL=1 PX4_BUILD_DIR=~/PX4-Autopilot/build/px4_sitl_default pytest tests/sitl -m sitl -s
ASI_SITL=1 ASI_SITL_CYCLES=5 PX4_BUILD_DIR=... pytest tests/sitl -m sitl -s -k loss
```

Commands I actually ran in development differ in one respect: I started PX4 by running its built binary directly (`tests/sitl/px4_process.py`), not `make px4_sitl sihsim_quadx`.
That `make` command is PX4's documented route but I did not execute it.

## 7. Differences from the approved Stage 2 architecture

* **MAVSDK 4.x native binding** (`pip install mavsdk` now gives it): no `mavsdk_server`, no gRPC, no gRPC port. The plan assumed the older gRPC package. The checks that referred to
  an orphan `mavsdk_server` process are moot; I did not separately verify "no orphan processes", beyond observing no `px4` left behind.
* `Reading` is one model with a scalar union, not a generic `Reading[T]`.
* Added a tiny `Agent.observers` callback list (used by tests) and a `core/supervisor.py` restart helper.
* Acceptance criteria not met as written: **AC4** (inventory over ≥ 5 min: done over 20 s and 15 s) and **AC15** (30-minute soak: done for 240 s; RSS growth 0%).
  The remaining criteria were met as measured above; AC6 (stale thresholds) is proven at logic level, and snapshot cadence adds up to one sampler interval on top.

## 8. Files

All files are new; nothing existed before in the project directory. No file outside it was created or changed for the deliverable. The ASI backend and GCS repositories were only read:
a recursive diff against a fresh extraction of your zip shows **IDENTICAL** (`docs/evidence/asi-repo-diff.txt`).

**Application (`app/`, 26 files, about 2,030 lines)**
`main.py` · `core/`: `clock.py`, `config.py`, `lifecycle.py`, `logging.py`, `supervisor.py` · `domain/`: `altitude.py`, `readings.py`, `status.py`, `telemetry.py` ·
`aircraft/`: `display.py`, `health.py`, `link_monitor.py`, `normaliser.py`, `readonly_guard.py`, `recorder.py`, `snapshot.py`, `source.py`, `status_classifier.py` ·
`adapters/`: `mavsdk_source.py`, `mock_source.py` (tests only) · plus the package `__init__.py` files.

**Configuration:** `pyproject.toml`, `.env.example`, `.gitignore`, `config/base.toml`, `development.toml`, `simulation.toml`, `testing.toml`, `onboard.toml` (placeholder).

**Scripts (`scripts/`):** `probe_sih.py` (telemetry inventory), `read_failsafe_params.py`, `analyse_ulog.py`, `run_failsafe_experiment.sh`, `gcs_heartbeat_experiment.py`
(simulator-only helper, not part of the agent), `run_sitl.sh`, `run_agent.sh`.

**Tests (`tests/`):** `unit/`: `helpers.py`, `test_readings.py`, `test_normaliser.py`, `test_snapshot.py`, `test_link_monitor.py`, `test_status_classifier.py`, `test_clock.py`,
`test_config.py`, `test_readonly_guard.py`, `test_scope.py`, `test_supervisor.py`, `test_lifecycle.py`, `test_cli.py` · `sitl/`: `px4_process.py`, `conftest.py`, `test_sitl.py`, `soak.py`.

**Documentation:** `README.md`, `docs/sih-telemetry-inventory.md`, `docs/px4-failsafe-findings.md`, this file, and `docs/evidence/` (11 raw result files).

## 9. Remaining limitations and open issues

1. **Not run on your PX4 SIH, QGroundControl, Fedora or a Raspberry Pi.** Wheel availability for those was checked by dependency resolution only.
2. Inventory observation windows were short (20 s and 15 s), and the soak was 240 s.
3. `battery_temp_c` and part of `battery_current_a` are unavailable in this SIH; real hardware will differ.
4. `alt_agl_m` is simulated terrain and `alt_rel_home_m` is negative at rest; neither should be assumed on hardware.
5. `failsafe_suspected` is a STATUS_TEXT heuristic. No failsafe status text occurred, so it was never triggered by a real event (it is unit-tested).
6. The agent registers as a companion computer. If it stops, PX4 prints "Connection to mission computer lost" after 5 s (no action in this SIH). Check on the real flight controller.
7. Failsafe behaviour was verified only for `NAV_DLL_ACT = 0`, and only for GCS and companion loss. Other settings, RC loss and battery failsafes were not exercised.
8. `ground_speed_m_s` is derived; timestamps are the agent's UTC receive time (PX4's own clock is available at about 1 Hz but unused).
9. `app/main.py` and `app/core/logging.py` coverage is not collected in-process (section 2).
10. Time to first connect is asserted ≤ 10 s in the test but its value is not recorded; the probe found the autopilot in 0.92 s.
11. The `ruff` run covers correctness rules only (E9, F, B), not style, and no type checker was run.

## 10. Recommended Stage 4 plan (do not start without approval)

**Before any code, three inputs are needed:**

1. **Re-run on your own SIH** (5 minutes): `scripts/probe_sih.py` and `scripts/read_failsafe_params.py`, and compare to the inventory and failsafe tables.
2. **Agree the backend contract (v2 plan, section 12, BD1-BD14).** Stage 3 findings make some items non-optional: SIH never provides battery temperature, so nullable telemetry fields with a
   per-field state (BD1) are required, not a preference. Also decide whether `alt_agl_m` (simulated here) should be sent at all.
3. **Backend decisions still open:** manifest v2 and signing bytes, keyset trust anchor, reconcile semantics.

**Then, in order, each against a fake backend first and the real one only when its contract exists:**

1. Signer and test vector. HMAC device signing, byte-exact against a vector produced by the Java backend (no network).
2. Backend client: auth headers, clock-skew handling, TLS options, 429/backoff. No queue yet.
3. Mission sync with verification (signed bytes, keyset, `expiresAt`, three-way identity check, reconcile). Mission upload to PX4 stays out.
4. Telemetry, status snapshot and event publishers using the Stage 3 models. Keep the Stage 3 read-only guard; Stage 4 adds no PX4 write path.
5. Keep SQLite and the outbox for Stage 5, so a delivery failure in Stage 4 means retrying in memory with an explicit documented loss, not silent loss.

**Gate to carry forward:** the Stage 3 scope test (`test_scope.py`) must be deliberately updated for each new package and dependency (`httpx`, `cryptography`), so scope changes are explicit.
