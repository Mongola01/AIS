# Stage 6 handover: secure command handling and acknowledgement

## 1. Status

**Complete; validated in simulation only.** Commands from ASI-GCS (`loiter`, `rtl`, `abort`) are verified, checked against a local safety policy, executed only when explicitly enabled, recorded durably, and always answered to the backend.

* **Unit tests:** 440 pass, including 49 in `tests/unit/test_commands.py`. They use a mock executor, a fake MAVSDK action plugin and the fake backend, which models the real backend's queued → delivered → acknowledged/rejected lifecycle.
* **Backend tests:** 38 pass, including the command-key separation and "acknowledged abort ends mission" tests.
* **Live run:** against the real Spring Boot backend, PostgreSQL and **PX4 SIH in docker**. Seven commands were issued by an authenticated operator through `POST /api/v1/commands`; every outcome matched the design (section 6).

Not tested on a real aircraft, a Raspberry Pi, a real radio link or real TLS. No real-world flight took place: the SIH vehicle was put in the air by a separate simulation-only test harness acting as the pilot.

## 2. Supported commands and restrictions

The backend contract allows exactly `loiter | rtl | abort`, with no parameters. The agent accepts nothing else: any extra field is `invalid_parameters`, and any other type is `type_not_allowed`.

| Command | PX4 request (guarded) | Success means | Local policy (all must hold) |
|---|---|---|---|
| `loiter` | `action.hold` | PX4 accepted **and** telemetry shows `HOLD` | link up, state ≤ 3 s old, no suspected failsafe, not `LAND`, armed, in air, **not in `RETURN_TO_LAUNCH`** (never overrides a return) |
| `rtl` | `action.return_to_launch` | PX4 accepted **and** telemetry shows `RETURN_TO_LAUNCH` | link up, fresh state, no failsafe, not `LAND`, armed, in air |
| `abort` | in air: `return_to_launch`; disarmed: none | in air: as `rtl`; disarmed: mission dropped locally | as `rtl` in air; disarmed on the ground: allowed without a flight request; **armed on the ground: rejected** |

After an executed `abort`, the agent drops the held mission and never holds it again. The backend marks the mission `aborted` when it receives the acknowledgement.

**Never possible:**
* Arm, disarm, takeoff or land.
* Kill, terminate, reboot or shutdown.
* Goto or orbit, home or origin changes, speed or altitude settings.
* Actuator, relay, payload, gimbal, gripper or winch control.
* RF transmission or jamming.
* Shell or code execution.
* Mission upload or offboard control.

`readonly_guard.FlightActions` exposes only `hold` and `return_to_launch` by exact name. Every other name raises `ReadOnlyViolation` before reaching MAVSDK (tested for 19 names). The `action` plugin may be imported only in `readonly_guard.py` (scope test). It is constructed only when `commands.execution_enabled = true`. PX4 keeps all its own checks and can refuse a request; the agent never forces anything.

## 3. Lifecycle and acknowledgement

```
sync (signed commands) ─► CommandProcessor.submit ─► queue ─► process():
  received ─► validated ─► accepted ─► executing ─► succeeded ─┐
      │            │            │                    └► failed ──┤  same transaction:
      └► rejected / expired ◄───┘                                ├─ command_records state
                                                                  └─ outbox row "command_ack"
AckPublisher ─► POST /api/v1/drone/ack {acknowledgedCommandIds, rejectedCommands[{commandId, reasonCode}]}
```

**Validation order.** The first failure is final and acknowledged.
1. Durable record. A command ID seen before, in any run, is a duplicate and is never processed again.
2. Signature by a trusted, unrevoked **command** key, over a strict signed document.
3. Bound to this aircraft. Signed ID, mission and type equal the delivered fields.
4. Timing: not created more than 5 s in the future; not older than `max_age_s` (60 s); not expired. Checked on the backend-corrected clock.
5. Mission association: the mission must be a verified, held mission.
6. Allowlist.
7. Execution enabled. When it is not, the reason is `execution_disabled`.
8. Safety policy on fresh vehicle state (local clock), then expiry re-checked.
9. `executing` is persisted **before** PX4 is asked.
10. Execution, confirmed by telemetry.

**Success is never early.** `succeeded` requires both PX4's command acknowledgement and the expected flight mode in telemetry within `confirm_timeout_s`. The failure codes are:
* `execution_failed:px4_<result>` when PX4 refuses.
* `execution_failed:execution_timeout` when PX4 does not answer in time; the outcome is unknown.
* `execution_failed:mode_not_confirmed` when PX4 accepted but the mode never appeared.
* `execution_failed:executor_error` when the executor itself fails.

**Backend mapping.** The backend has two outcomes: `succeeded` becomes `acknowledgedCommandIds`; `failed`, `rejected` and `expired` become `rejectedCommands` with `reasonCode` (≤ 64 characters). The reason codes are listed in `asi-backend/DEVICE_API.md`, "Command outcome reason codes".

**Delivery.**
* Acknowledgements use outbox priority 90, the highest, and are kept as `delivered` after sending, so they are never re-sent.
* They are retried with backoff when the backend is unreachable, and they survive restarts.
* The backend applies them only to its `delivered` commands, so a repeat is harmless.
* Until the backend records an outcome, it keeps re-delivering the command. The agent recognises it and does not process it again.

**Restart recovery.** Nothing is ever re-executed.
* `executing` becomes `failed` with `outcome_unknown_after_restart`.
* `received`, `validated` and `accepted` become `rejected` with `interrupted_by_restart`.
* Each recovered record gets an acknowledgement.

**Replay protection.**
* Command IDs are persisted (`command_records`) and also cached in memory.
* Finished records are purged only after `finished_retention_s` (30 days). Configuration requires this to be at least 10 × `max_age_s`, so a purged command can never be valid again.

**Key separation.**
* The backend signs commands with a separate Ed25519 key (purpose `command`).
* It refuses to start if the command key ID or public key equals the mission key's.
* The agent keeps two key stores. Their IDs must be disjoint; configuration rejects an overlap.
* Fetched keys are accepted only for their declared `purpose`.
* A mission-key signature on a command fails with `unknown_key_id`, and a command key cannot sign a mission (both tested).

**Logging.** Logs contain the command ID, type, mission, state, reason and action. They never contain signatures, signed documents, keys or credentials. The live logs were checked: 0 matches.

## 4. Files

**New (agent)**
* `app/commands/__init__.py`
* `app/commands/processor.py`: pipeline, restart recovery, acknowledgement records
* `app/commands/policy.py`: local safety policy
* `app/commands/executor.py`: `Px4FlightExecutor` (request, then confirm mode) and `MockExecutor`
* `app/commands/acks.py`: `AckPublisher`
* `app/storage/commands.py`: `CommandStore`, transition rules, atomic state + acknowledgement
* `tests/unit/test_commands.py`
* `docs/STAGE6_HANDOVER.md`
* `docs/evidence/stage6/*`

**Modified (agent)**
* `app/aircraft/readonly_guard.py`: `FlightActions` and `build_flight_actions`; `action` moved from forbidden to allowed in this module only
* `app/adapters/mavsdk_source.py`: builds `flight_actions` only when enabled
* `app/core/lifecycle.py`: passes the source to the backend service
* `app/core/config.py`: `CommandSettings`, `mission.revoked_key_ids`, key-overlap, enable and retention validators
* `config/base.toml`: `[commands]`
* `app/storage/schema.py`: migration 2, `command_records`
* `app/storage/outbox.py`: `insert_item` for in-transaction acknowledgement rows
* `app/mission/keys.py`: purpose, revocation, `keys[]`
* `app/mission/verifier.py`: command rules (`invalid_parameters`, `command_not_yet_valid`, max age, `revoked_key`)
* `app/mission/sync.py`: hands commands to the processor; command key store; `abort_mission`
* `app/communication/service.py`: wiring, vehicle state, tasks, summary, housekeeping
* `README.md`
* Tests: `tests/unit/{test_readonly_guard,test_scope,test_mission,test_config,test_cli,fake_backend,mission_factory}.py`

**Backend**
* `signing/MissionSigningService.java`: command key, validation, `keys[]`
* `signing/SigningKeyController.java`
* `mission/MissionController.java`: command authorization signed with the command key
* `dronesync/DroneController.java`: an acknowledged abort ends the mission even without `loaded`
* `application.yaml`, `docker-compose.yaml`
* `DEVICE_API.md`: keys, purposes, reason codes
* `AircraftIntegrationContractTests.java`: 2 new tests

## 5. Configuration

```toml
[commands]
execution_enabled = false          # default; true needs backend.enabled and trusted command keys
trusted_key_ids = []               # command keys only; must not overlap mission.trusted_key_ids
pinned_public_keys = {}
revoked_key_ids = []
allowed_types = ["loiter", "rtl", "abort"]
max_age_s = 60.0
created_future_tolerance_s = 5.0
max_state_age_s = 3.0
execution_timeout_s = 10.0
confirm_timeout_s = 5.0
ack_interval_s = 1.0
```

The environment equivalent is `ASI_AGENT_COMMANDS__EXECUTION_ENABLED=true` and `ASI_AGENT_COMMANDS__TRUSTED_KEY_IDS='["<missionKeyId>-cmd"]'`. On the backend, set `ASI_COMMAND_ED25519_PRIVATE_KEY_BASE64` and `ASI_COMMAND_SIGNING_KEY_ID` for production. Unset, they are derived from the mission key, which is acceptable for development only.

## 6. Test results

**Unit tests** (`pytest tests/unit`): 440 passed. `ruff check --select E9,F,B app tests scripts`: clean.

`test_commands.py` (49 tests) covers:
* A valid command executed once.
* Bad signature, missing authorization, wrong aircraft, tampered type, unknown signed field.
* Mission key used on a command; command key used on a mission; purposes enforced on fetch; overlapping key-ID configuration refused; revoked key.
* Expired, future-dated and over-age commands.
* Duplicate delivery; replay after restart.
* Restart during execution: not re-executed, reported as unknown outcome.
* Final states immutable.
* Allowlist, unsupported type, unexpected parameters, mission not held.
* Disabled by default.
* 10 safety-policy rejections, policy mapping, abort in air and on the ground.
* Executor failure and exception.
* PX4 executor: mode confirmation, unavailable, denied, timeout, mode not confirmed.
* Acknowledgement retry after an outage, delivered once; acknowledgement survives a restart.
* Full agent end to end, with execution enabled and disabled.
* Retention purge.

The guard and scope tests check: only `hold` and `return_to_launch` reach the plugin; the proxy cannot be modified or unwrapped; actions are not built by default; `action` is imported only in the guard; the allowlist is exact; the command package contains no execution primitives.

**Backend tests** (`./mvnw test`): 38 passed.

**Live run (PX4 SIH docker, real backend and PostgreSQL)**

Evidence: `docs/evidence/stage6/live-scenario-output.txt` and `live-abort-in-flight-output.txt`.

| # | Situation | Operator command | Backend result | PX4 (SIH) after |
|---|---|---|---|---|
| A | Execution disabled (default), on ground | `rtl` | `rejected / execution_disabled` | unchanged (HOLD, disarmed) |
| B1 | Enabled, on ground, disarmed | `loiter` | `rejected / not_armed` | unchanged |
| B2 | Enabled, airborne 20 m (pilot harness) | `loiter` | `acknowledged` | `HOLD`, alt 20.0 |
| B2 | Airborne | `rtl` | `acknowledged` | `RETURN_TO_LAUNCH` |
| B3 | During the return | `loiter` | `rejected / would_override_return` | still `RETURN_TO_LAUNCH`, landed |
| B4 | Landed and disarmed | `abort` | `acknowledged`; mission `aborted` | unchanged |
| C | Airborne, new mission | `abort` | `acknowledged`; mission `aborted` | `RETURN_TO_LAUNCH`, landed |

Agent records show the full state history for each command. All 6 acknowledgement rows in run A/B were delivered. The action capability was built only in the enabled runs (`px4.flight_actions_enabled`: run A 0, run B 1). There were no error lines, and 0 matches for credentials or signatures in the logs.

## 7. Security limits and known limitations

* **Same-process trust.** The guard prevents mistakes; it does not defend against hostile code inside the agent process. Anyone who controls the agent's configuration can enable execution.
* **Possible duplicate PX4 request.** If PX4 acted but the agent crashed before recording `executing → succeeded`, the command is reported as `outcome_unknown_after_restart`. It is never retried automatically; the operator decides.
* **Simulation only.** The SIH validates the MAVSDK path and PX4's mode logic, not radio latency, real sensor failures, real failsafes or hardware timing. `failsafe_suspected` is a STATUS_TEXT heuristic; PX4's own failsafe handling remains authoritative.
* **Backend contract limits.**
  * There are only two outcomes, so `failed` versus `rejected` is distinguished only by the `execution_failed:` prefix.
  * The backend has no "executing" or "received" state to show the operator.
  * The 30 s backend TTL means a command issued during a long link outage expires; this is correct, but the operator must reissue.
* **Development key derivation.** With `ASI_COMMAND_ED25519_PRIVATE_KEY_BASE64` unset, the command key is derived from the mission key. The keys are still cryptographically separate, but compromise of the mission seed compromises both. Production must configure an independent key; ideally it would be held in a separate service or HSM.
* **Revocation is static.** It is configured locally (`revoked_key_ids`); there is no revocation feed from the backend.

## 8. Handover to final integration

* The operator UI must show `rejectionReason` codes (see `DEVICE_API.md`).
* Run the full simulation with `ASI_AGENT_COMMANDS__TRUSTED_KEY_IDS='["<missionKeyId>-cmd"]'`. Enable execution only for controlled SIH tests.
* Hardware validation (section 10 of the final report) must repeat section 6 on the target companion computer with a bench-mounted, propeller-less vehicle before any flight.
