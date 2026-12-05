# ASI-GCS final integration and end-to-end validation report

Date: 2026-12-05. Scope: ASI aircraft agent (Stages 3–6), ASI-GCS backend, ASI-GCS frontend, PX4 SIH.

**Everything below was validated in simulation on one workstation.** Nothing was tested on a real aircraft, a Raspberry Pi, a real radio or LTE link, or over real TLS. No real-world flight took place.

## 1. Overall integration status

**Integrated and working end to end in simulation.**

An operator plans, validates, submits and assigns a mission through the GCS API path. The aircraft agent verifies the signed mission and assignment. PX4 SIH telemetry then flows through the agent's durable outbox to the backend and live to the operator stream. Commands go from the operator through the backend, are verified and policy-checked on the aircraft, are executed in PX4 (when enabled), and their outcome is reported back to the operator.

Five integration defects were found during this stage and fixed (section 7). Every test suite now passes, and every live scenario A–F behaved as designed.

| Area | Status |
|---|---|
| Telemetry, status and events to backend and operator stream | Working (live, exact reconciliation) |
| Mission sync with signature, assignment, expiry and aircraft binding | Working (live, positive and negative cases) |
| Store-and-forward through a backend outage and agent restart | Working (live, no loss in the conditions tested) |
| PX4 link loss and recovery | Working (live, visible to the operator) |
| Commands: verification, safety policy, execution, acknowledgement | Working (live in SIH, 8 commands) |
| Authorization (roles, credential types, device isolation) | Working (live, 22/22 checks) |
| Hardware, Raspberry Pi, real network | **Not validated** |

## 2. Architecture and component connections

```
 Operator browser (ASI-GCS React app, Vite)            PX4 SIH (docker, px4io/px4-sitl, --network host)
   │  REST /api/v1 + WebSocket /api/v1/stream               │ MAVLink UDP 14540 (onboard)   ▲ UDP 14550: SIH test pilot
   │  (JWT, TOTP login; single-use stream ticket)           ▼                               │   harness (simulation only)
   ▼                                                  ASI aircraft agent (Python, MAVSDK native)
 ASI-GCS backend (Spring Boot 4.2, Java 21)  ◄──────  ─ read-only guard (+ hold / return_to_launch only when enabled)
   │  PostgreSQL 18 (Flyway V1–V7)            outbound  ─ normaliser, status classifier, link monitor
   │  Ed25519 mission key + separate command   HTTPS*   ─ SQLite outbox (WAL, one owner thread), loss ledger
   │  key; device HMAC-SHA256 auth            only      ─ mission sync + verifier (two key stores: mission / command)
   └─ stream relay to mission subscribers               ─ command processor, safety policy, executor, ack publisher
```

\* In simulation this link is plain HTTP over the loopback interface, which `allow_plain_http_loopback` permits. Plain HTTP to any other host is refused. TLS verification is never disabled.

* **Agent → backend:** outbound requests only; the agent runs no inbound server.
  * `POST /telemetry/ingest`: batched by mission, idempotent by `seq` and event ID.
  * `POST /drone/status`: heartbeat, not queued.
  * `GET /missions/sync`: missions, assignments and commands, with ETag.
  * `POST /drone/ack`: mission failure reports and command outcomes.
  * `GET /signing/keys`: mission and command keys, each with a purpose.
* **Backend → operator:** REST and WebSocket. Telemetry tagged with a mission, events and aircraft status are relayed to that mission's subscribers.
* **Agent ↔ PX4:**
  * Execution disabled (the default): read-only; telemetry subscriptions and rate requests only.
  * Execution enabled: additionally Hold and Return requests, through an exact-name allowlist.

## 3. Test environment and versions

| Component | Version |
|---|---|
| Host | Fedora 45, x86-64 workstation |
| PX4 | `px4io/px4-sitl:latest` (image `sha256:2d6aedd3dd89`, built 2026-11-24), SIH quadrotor, 250 Hz, 1.0× |
| Agent | Python 3.15.2, mavsdk 4.3.0 (native binding), httpx 0.29.0, cryptography 51.0.1, pydantic 2.14.4, SQLite 3.53.4 |
| Backend | OpenJDK 21.0.12.1, Spring Boot 4.2.0, PostgreSQL 18.3 (docker `asi-backend-db-1`) |
| Frontend | Node v24.22.3, React 18.3.1, Vite 5.4.11, Vitest 2.1.8, TypeScript 5.6.3 |

The backend was always started with the project's own command, which loads `.env` and runs `./mvnw spring-boot:run`. Operators were `commander` (`mission_commander`) and `analyst` (`spectrum_analyst`). Devices were `asi-drone-001` and `asi-drone-002`.

## 4. Exact test results

| Suite | Command | Result |
|---|---|---|
| Agent unit and integration | `.venv/bin/pytest tests/unit` | **441 passed** |
| Agent lint (project gate) | `ruff check --select E9,F,B app tests scripts` | **clean** |
| Backend | `./mvnw test` (clean environment) | **40 tests, 0 failures, 0 errors** |
| Frontend unit | `npm test` | **39 passed** (7 files) |
| Frontend typecheck | `npm run typecheck` | **pass** |
| Frontend build | `npm run build` | **pass** |
| Live authorization (scenario F) | `docs/evidence/stage7/live-authorization.py` | **22/22** |

Two notes on these results:
* **Backend tests must run without the development `.env`.** With it loaded, 4 tests fail because its operator accounts override the test fixtures. This is a test-isolation issue, not a product failure.
* **There is no browser end-to-end framework (e.g. Playwright) in the frontend.** The GCS client path was exercised with a Node client that uses the same endpoints, Vite proxy, ticket flow and WebSocket as `src/services/api.ts` (`docs/evidence/stage7/gcs-client.mjs`). The UI itself was not driven in a real browser.

## 5. Successful end-to-end scenarios

Evidence: `docs/evidence/stage7/` (integrated run, mission sync, authorization) and `docs/evidence/stage6/` (commands).

**A. Normal operation (GCS client path).**
* The mission was created, validated, submitted and assigned through the proxy (all 200).
* In 20 s the operator WebSocket received 8 telemetry batches (20 records, all `live`) and 3 `aircraftStatus` messages.
* `GET /aircraft` showed `connected`, `HOLD` and `failsafeFlags: []`. Mission telemetry and events were retrievable over REST.

**B. Mission sync (live backend).**

| Case | Agent result | Backend |
|---|---|---|
| Valid mission | Held (verified) | — |
| Agent does not trust the signing key | Rejected `unknown_key_id` | Event "Mission load failed: unknown_key_id" |
| Manifest older than the local age limit | Rejected `manifest_expired` | Failure reported |
| Mission assigned to `asi-drone-002` | Never delivered to drone-001 | — |

Tampered, wrong-aircraft and future-dated documents are covered by unit tests, because the real backend only produces correctly signed documents.

**C. Network interruption.**
* The backend was killed for about 75 s while the agent kept running, then restarted with the project command.
* 186 records were measured. **169** were stored (69 `live`, 100 `recovered`), with 0 duplicates. 17 were still queued when the agent was stopped; they remain in its database for the next start.
* Loss ledger: empty. Agent log errors: 0. Secrets in logs: 0.
* The Stage 5 run separately demonstrated delivery after an agent restart: 68 measured, 68 stored, 0 duplicates.

**D. Aircraft (PX4) disconnect.**
* The PX4 container was stopped: the operator stream showed `connected → disconnected` and `GET /aircraft` showed `disconnected`.
* PX4 was started again: `connected`, and telemetry resumed. Events were recorded ("link: disconnected → connected").

**E. Commands (PX4 SIH, operator through the backend).**

| Situation | Command | Result |
|---|---|---|
| Execution disabled (default) | `rtl` | `rejected / execution_disabled`, shown to the operator |
| On the ground | `loiter` | `rejected / not_armed` |
| In the air | `loiter` | acknowledged; PX4 in `HOLD` |
| In the air | `rtl` | acknowledged; PX4 in `RETURN_TO_LAUNCH` |
| During the return | `loiter` | `rejected / would_override_return` |
| Landed and disarmed | `abort` | acknowledged; mission `aborted` |
| In the air | `abort` | acknowledged; PX4 in `RETURN_TO_LAUNCH`; mission `aborted`; landed |

**F. Authorization (22/22).**
* Anonymous and tampered-JWT requests: 401.
* Analyst: cannot queue commands, create or cancel missions (403); cannot see or stream another operator's mission (404).
* Commander: can act on their own submitted mission.
* An operator JWT on a device endpoint, and device HMAC on an operator endpoint: 401.
* Device requests with a replayed nonce, a 120 s old timestamp, a wrong key, or another device's key: 401.
* `asi-drone-002` cannot see drone-001's mission and cannot ingest into it (403).

## 6. Failed or incomplete scenarios

* **Nothing failed in the final runs.** The first attempts failed because of the defects in section 7; they passed once those were fixed.
* **Not performed:**
  * hardware or Raspberry Pi runs;
  * real TLS or a real network (latency, loss, LTE);
  * a long soak (the longest integrated run was about 4.5 min);
  * multiple aircraft flying at the same time;
  * concurrent operators on one mission;
  * driving the React UI in a real browser;
  * QGroundControl alongside the agent;
  * RF and camera detections (no payload hardware).
* **Unit tests only:** tampered or forged mission and command documents, future-dated documents, PX4 refusals and timeouts of flight actions, restart during command execution, disk full and a corrupt database.

## 7. Known defects and limitations

**Defects found and fixed in this stage**

| # | Where | Defect | Fix | Test |
|---|---|---|---|---|
| I1 | Backend `StreamTicketService` | Every `POST /stream/ticket` returned 500: the PostgreSQL driver cannot bind `java.time.Instant`. The operator live view never connected. H2 tests accepted it. | Bind `OffsetDateTime` | `streamTicketBindsAPostgresCompatibleTimestamp`; live |
| I2 | Backend `GET /aircraft` | `failsafeFlags` returned as a raw driver `PGobject` | Parsed into a JSON array | `aircraftFailsafeFlagsAreAJsonArrayNotADriverObject`; live |
| I3 | Agent | Telemetry and events were sent with `missionId: null`, so the operator stream and mission history never showed the aircraft | Tagged with the active verified mission (`publish.tag_active_mission`) | `test_telemetry_is_attributed_to_the_active_verified_mission`; live |
| I4 | Frontend command controls | Command history was loaded once and never refreshed, and `rejectionReason` was not shown: the operator saw "queued" indefinitely | Refresh every 3 s while a command awaits its outcome; show the reason | `commandOutcome.test.tsx`; live |
| I5 | Frontend test `core.test.ts` | Stale test: commit `27e6260` deliberately made the endurance reserve "not evaluated", but the test still expected "failed" | The test now asserts the "not evaluated" warning (no product change) | — |

Frontend changes were limited to I4 (a verified defect) and I5 (a test). **The owner should confirm I5.**

**Known limitations (not fixed)**
* **Backend tests run on H2, not PostgreSQL.** This is why I1 was missed. Recommendation: Testcontainers PostgreSQL for the repository and controller tests.
* **Status heartbeats are not queued**, by design (the backend timestamps them on arrival). History survives through queued telemetry and events.
* **Up to 0.5 s of staged records can be lost** on a hard crash or power cut (Stage 5 design).
* **Mission attribution:** telemetry is attributed to a mission only while the agent holds it, and if several are held, to the one with the newest assignment. Telemetry from before verification is stored without a mission and is not shown live.
* **Command outcomes:** the backend has two outcomes only, so failure versus rejection is shown by the `execution_failed:` prefix. There is no "executing" state for the operator. The backend's 30 s TTL means commands issued during a long outage expire, and the operator must reissue them.
* **Failsafe detection:** `failsafe_suspected` is a STATUS_TEXT heuristic; PX4's own failsafe handling remains authoritative.
* **Failed missions stay submitted:** a mission whose load the aircraft reported as failed stays `submitted` in the backend (an event is recorded); the operator must cancel it.
* **Test data:** missions created during validation were cancelled afterwards. Their telemetry and event rows remain in the development database.

## 8. Security and operational risks

* **Command key in development:** when `ASI_COMMAND_ED25519_PRIVATE_KEY_BASE64` is unset, the command key is derived from the mission key seed. It is cryptographically separate, but a compromised seed compromises both. Production needs an independent key, ideally in a separate signer or HSM. Neither key was rotated or revoked in the live runs; local revocation lists are static.
* **Same-process trust:** the agent's guard prevents mistakes, not a hostile process on the companion computer. Whoever controls the agent's configuration can enable execution. The agent host needs hardening: file permissions (the database is 0600), service account, secure boot.
* **Duplicate PX4 request:** if PX4 executes a command and the agent crashes before recording it, the outcome is reported as unknown (`outcome_unknown_after_restart`). It is never retried automatically, so the operator must check the vehicle.
* **Network:** plain HTTP is used only on loopback in simulation. A real deployment must use TLS with certificate verification (the default) and protect the device HMAC keys (the device key file is used, never logged).
* **Operator authentication:** TOTP codes are single-use per 30 s step. Automated clients must cache tokens; the test scripts do.
* **Operational:** the agent never arms, takes off or lands. A human pilot or PX4 must handle every emergency the policy refuses, for example a loiter during a return. Hold and Return depend on PX4's position estimate.

## 9. Running the full ASI-GCS simulation

```bash
# 1. PX4 SIH (note: --rm means "docker stop" removes the container; run this again to restart)
docker run -dit --rm --name asi-px4-sih-test --network host px4io/px4-sitl:latest

# 2. Backend + PostgreSQL (from asi-backend/asi-backend; database container asi-backend-db-1 running)
JAVA_HOME=/home/jeckman/.local/jdks/jdk-21.0.12.1+1 PATH="/home/jeckman/.local/jdks/jdk-21.0.12.1+1/bin:$PATH" \
  python3 -c 'import os,subprocess; from pathlib import Path; env=os.environ.copy(); env.update(dict(line.split("=",1) for line in Path(".env").read_text().splitlines() if "=" in line and not line.startswith("#"))); subprocess.run(["bash","./mvnw","spring-boot:run"],env=env,check=True)'

# 3. Frontend (from asi-front-end): http://127.0.0.1:5173, proxies /api to :8080
npx vite --host 127.0.0.1 --port 5173

# 4. Agent (from asi-aircraft-agent)
export ASI_AGENT_AIRCRAFT_ID=asi-drone-001 ASI_AGENT_BACKEND__ENABLED=true \
       ASI_AGENT_BACKEND__BASE_URL=http://127.0.0.1:8080 ASI_AGENT_BACKEND__ALLOW_PLAIN_HTTP_LOOPBACK=true \
       ASI_AGENT_BACKEND__DEVICE_KEY_FILE=<file containing the device's Base64 HMAC key> \
       ASI_AGENT_MISSION__TRUSTED_KEY_IDS='["<missionKeyId>"]' \
       ASI_AGENT_COMMANDS__TRUSTED_KEY_IDS='["<missionKeyId>-cmd"]'     # ids from GET /api/v1/signing/keys
python -m app.main --env simulation
# SIMULATION ONLY, to let commands reach PX4:  ASI_AGENT_COMMANDS__EXECUTION_ENABLED=true
```

5. In the GCS: log in as `commander` (password and TOTP). Plan a mission near the SIH home (47.3977, 8.5456), validate it, submit it, and assign it to `asi-drone-001`.
6. Open Live Operations: the aircraft's status and track appear.
7. To exercise commands in flight, put the SIH in the air with the test harness (`docs/evidence/stage6/sih-pilot-harness.py takeoff`), then queue Loiter or RTL in the GCS.

The scripted scenarios are in `docs/evidence/stage6/` and `docs/evidence/stage7/`. They expect the helper files in the session scratchpad; adapt the paths before running them.

## 10. Next steps toward hardware validation

1. **Bench, no propellers:**
   * Raspberry Pi (target OS) on a real PX4 flight controller over serial (`config/onboard.toml`, currently a placeholder).
   * Repeat scenarios A–F, including SD-card power-cut tests for the SQLite outbox. Measure CPU, memory and storage wear.
2. **Real network:**
   * Backend behind TLS with a real certificate, over LTE.
   * Test latency, loss and reconnection; tune `retry_*`, the batch sizes and the backend rate limits.
3. **Keys:**
   * Independent command key in a separate signer or HSM.
   * Key rotation and revocation drills.
   * Device key provisioning on the aircraft.
4. **Backend tests:** Testcontainers PostgreSQL in CI, to catch I1-type defects.
5. **Frontend:**
   * Playwright end-to-end tests for login, planning, live view and commands.
   * Operator-facing text for each command `reasonCode`.
6. **HITL:** PX4 hardware-in-the-loop before any outdoor test. Verify Hold and Return behaviour, failsafe interaction and `COM_OBC_LOSS_T`.
7. **Flight trials:** a tethered or controlled-area flight test with a safety pilot and an approved test plan; command execution enabled only for that plan.
8. **Soak and scale:**
   * Multi-hour soak.
   * Several aircraft and several operators at once.
   * Real RF and camera payloads feeding detections.

## Files created or modified

`A` = created, `M` = modified (relative to the last commit, `02714b8`).

**Aircraft agent: application**
* A `app/commands/__init__.py`, `acks.py`, `executor.py`, `policy.py`, `processor.py`
* A `app/communication/__init__.py`, `client.py`, `mapping.py`, `publisher.py`, `service.py`, `signing.py`
* A `app/mission/__init__.py`, `keys.py`, `schema.py`, `sync.py`, `verifier.py`
* A `app/storage/__init__.py`, `commands.py`, `gateway.py`, `outbox.py`, `schema.py`
* M `app/adapters/mavsdk_source.py`, `app/aircraft/readonly_guard.py`, `app/core/config.py`, `app/core/lifecycle.py`, `app/core/logging.py`, `app/main.py`
* M `config/base.toml`, `.env.example`, `.gitignore`, `pyproject.toml`, `README.md`

**Aircraft agent: tests**
* A `tests/unit/fake_backend.py`, `mission_factory.py`, `storage_helpers.py`
* A `tests/unit/test_backend_agent.py`, `test_backend_client.py`, `test_commands.py`, `test_mission.py`, `test_publishing.py`, `test_storage.py`
* M `tests/conftest.py`, `tests/unit/test_cli.py`, `test_config.py`, `test_readonly_guard.py`, `test_scope.py`

**Aircraft agent: documentation and evidence**
* A `docs/STAGE4_HANDOVER.md`, `docs/STAGE5_HANDOVER.md`, `docs/STAGE6_HANDOVER.md`, `docs/FINAL_INTEGRATION_REPORT.md`
* A `docs/evidence/stage4/*`, `docs/evidence/stage4-gap-closure/*`, `docs/evidence/stage5/*`, `docs/evidence/stage6/*`, `docs/evidence/stage7/*`: logs, outputs and scenario scripts

**Backend** (`asi-backend/asi-backend`)
* M `DEVICE_API.md`, `docker-compose.yaml`, `src/main/resources/application.yaml`
* M `src/main/java/com/asi/asi_backend/`:
  * `api/AircraftController.java`
  * `config/ApiExceptionHandler.java`
  * `dronesync/DeviceAuthenticationFilter.java`, `dronesync/DroneController.java`
  * `mission/MissionController.java`
  * `realtime/StreamTicketService.java`
  * `signing/MissionSigningService.java`, `signing/SigningKeyController.java`
  * `telemetry/TelemetryController.java`
* A `src/main/resources/db/migration/V7__aircraft_latest_telemetry_index.sql`
* A `src/test/java/com/asi/asi_backend/dronesync/AircraftIntegrationContractTests.java`

**Frontend** (`asi-front-end`)
* M `src/features/live-operations/LiveOperations.tsx`: command outcome refresh and reason; `BackendCommandControls` exported for its test
* M `src/services/api.ts`: `rejectionReason` on `QueuedCommand`
* M `src/__tests__/core.test.ts`: stale assertion updated (I5)
* A `src/__tests__/commandOutcome.test.tsx`
