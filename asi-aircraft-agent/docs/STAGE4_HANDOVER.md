# ASI Aircraft Agent: Stage 4 handover (backend communication and mission synchronisation)

Date: 2026-12-04. Branch: `integration-f-b` (base commit `02714b8`). Agent version `0.4.0`.

## 1. Status

**Stage 4 is implemented and verified against a fake backend (automated) and the real Spring Boot backend running locally with PX4 SIH.**
Three backend defects were found that affect the integration (section 7). The agent works around none of them silently. Where its
normal retry logic happens to cope, this document says so. Real aircraft hardware, real TLS certificates and the Raspberry Pi were
**not** tested.

Stage 5 (SQLite, durable outbox) and Stage 6 (command execution) were not started.

## 2. Files

**Created**

| File | Purpose |
|---|---|
| `app/communication/signing.py` | HMAC-SHA256 device request signing (byte-exact with `DeviceAuthenticationFilter`), nonce generation, key decoding |
| `app/communication/client.py` | Outbound-only `httpx` client: signing at send time, TLS always verified, retries/backoff, `Retry-After`, clock-skew correction from `X-Server-Time`, error classes, redacted logging |
| `app/communication/mapping.py` | Stage 3 snapshot/status/transition/event -> backend DTOs (VALUE-only, nulls otherwise) |
| `app/communication/publisher.py` | Ingest publisher (telemetry + events, bounded keyed in-memory buffer, per-record results) and coalescing status publisher |
| `app/communication/service.py` | Wires client, publishers and mission sync into the agent via its observer hook; key loading; summary counters; bounded final flush |
| `app/mission/keys.py` | Ed25519 trust store: trusted key IDs, pinned keys, `/signing/keys` provisioning rules |
| `app/mission/schema.py` | Strict manifest schema mirrored from `MissionSigningService` and `MissionDraftRequest` |
| `app/mission/verifier.py` | Pure envelope verification (signature over exact bytes, schema, identity, issuedAt window) |
| `app/mission/sync.py` | Sync state machine: ETag/304, versions, cancellation/completion/abort, reassignment, expiry, failure reporting, command ignoring |
| `tests/unit/fake_backend.py` | Fake backend re-implementing the Java contract (auth, nonce, rate limit, ingest dedupe, ETag, the 500-after-commit defect) with fault injection |
| `tests/unit/mission_factory.py` | Signs manifests exactly as the backend does |
| `tests/unit/test_backend_client.py`, `test_publishing.py`, `test_mission.py`, `test_backend_agent.py` | 106 new tests |
| `docs/STAGE4_HANDOVER.md` | This file |
| `docs/evidence/stage4/` | `unit-tests.txt`, `lint.txt`, `backend-contract-probe.txt`, `live-run-agent.log` |

**Modified**

| File | Change |
|---|---|
| `app/core/config.py` | `[backend]`, `[publish]`, `[mission]` settings with validation (https-only, key source, device_id = aircraft_id, trusted key IDs required) |
| `app/core/lifecycle.py` | Optional backend service: observer registration, supervised tasks, close on shutdown. Unchanged when disabled. |
| `app/core/logging.py` | `redact_secrets` processor and `register_secret()` (defence in depth) |
| `app/main.py` | Key/config errors at agent construction exit with code 2; description |
| `config/base.toml`, `.env.example` | Stage 4 settings (backend disabled by default) |
| `pyproject.toml` | Version 0.4.0; adds `httpx>=0.27,<1`, `cryptography>=42` |
| `tests/unit/test_config.py` | Stage 3 "no [backend] section" test replaced by Stage 4 config tests |
| `tests/unit/test_scope.py` | Deliberately updated scope gate (see section 5) |
| `README.md` | Stage 4 section, setup, limitations |

Nothing in `asi-backend` or `asi-front-end` was modified.

## 3. Backend contracts verified

Authority: backend source on `integration-f-b` plus `asi-backend/asi-backend/DEVICE_API.md`, and then the running backend
(`docs/evidence/stage4/backend-contract-probe.txt`).

| Requirement | Source | Live result | Agent use |
|---|---|---|---|
| Device authentication | `DeviceAuthenticationFilter`: `X-Device-Id/-Timestamp/-Nonce/-Signature`, HMAC over `ts\nnonce\nMETHOD\npath\nquery\n` + body, ±60 s, nonce single use, 401 with `X-Server-Time` | Valid: 200. Wrong key, replayed nonce, -120 s skew: 401 + `X-Server-Time` | Signed per attempt; Java-computed test vectors; skew correction |
| Rate limits | 120 sync, 120 ingest, 60 ack, 60 status per device per UTC minute; 429 **without** `Retry-After` | (not triggered live) | Intervals stay below the limits; `Retry-After` honoured if ever sent, otherwise backoff |
| Nullable telemetry | `TelemetryBatchRequest` + V6 migration: heading, speed, battery, voltage, tempC, lteDbm nullable; seq, t, lat, lng, alt, altitudeReference required | Nulls accepted. Per-record `rejected` with `invalid_heading` for 400° | Only VALUE readings sent |
| Per-record results and duplicates | `records[]` with `accepted`/`duplicate`/`rejected`; dedupe on (aircraft, mission scope, seq) and event id | Confirmed | Accepted/duplicate count as delivered, rejected are logged and removed |
| Ownership | missionId must be assigned, else 403 | 403 for unassigned mission | Agent sent `missionId: null` in Stage 4; since Stage 7 records carry the active verified mission |
| Aircraft status | `POST /drone/status` `{linkState, armed, flightMode, gpsFix, batteryHealthy, failsafeFlags}`; unknown fields 400 | 200 with values and with nulls; 400 for an extra field | Exact fields, nulls for unknown |
| Event ingestion | **No separate endpoint.** Events go in the ingest batch `events[]` `{id UUID, t, level info/ok/warn/crit, text ≤500}` | Accepted; duplicate on resend | Transition UUID = event id |
| Mission sync | `GET /missions/sync` `{missions, missionUpdates, commands}`, strong ETag, 304 | 200 + ETag; 304 with `If-None-Match`; cancelled mission appears in `missionUpdates` | Implemented |
| Public key provisioning | `GET /signing/keys` (unauthenticated) `{keyId, algorithm: Ed25519, publicKey: SPKI Base64}` | **500 with the repository's `.env`** (public key not configured); 200 once set | Fetch accepted only for trusted key IDs; pinned keys supported |
| Mission signature | `MissionSigningService`: Ed25519 over the manifest JSON bytes `{geofenceVersion, issuedAt, missionId, payload, schemaVersion: 1}` | Real backend-signed mission verified by the agent | Verified on exact bytes before parsing |
| Failure reporting | `POST /drone/ack` `failedMissions[{missionId, reasonCode}]`; inserts an event row per call (not idempotent) | Not exercised live (no invalid mission was produced by the real backend) | At most once per (mission, version, reason) |

**Not in the contract** (so not implemented, nothing invented): an event or status sequence number, a status endpoint response body
beyond `{"accepted":true}`, aircraft identity/version/expiry inside the signed manifest, multi-key or revocation lists.

## 4. Design decisions

* **Outbound only.** No server, no listening socket (enforced by `test_scope.py`). PX4 access unchanged (the read-only guard still builds every MAVSDK plugin).
* **Identity.** `X-Device-Id` is `aircraft_id`; a different `backend.device_id` is a config error, so every record carries the authenticated identity.
* **Signing at send time.** Fresh nonce and timestamp per attempt. The JSON body is encoded once (NaN refused) and the exact bytes are signed and sent. A base-URL path prefix is part of the signed path.
* **TLS.** Always verified, with an optional extra CA bundle. `http://` only for loopback hosts with an explicit flag. Redirects are not followed.
* **Retries.** Transport errors, timeouts, 408/5xx and 429 are transient, with capped exponential backoff and full jitter. `Retry-After` is honoured and capped. 400/403/404/409 are not retried. 401: one retry after clock correction if `X-Server-Time` shows more than 30 s skew; otherwise an authentication failure, and the publisher pauses for 60 s.
* **Non-idempotent `/drone/ack`.** Retried only when the request provably did not reach the application (connect error, 429, pre-controller 401). After an ambiguous failure it is not re-sent (at most once).
* **Telemetry.** Record only with a live position and a live altitude (preference `HOME_RELATIVE`, then `AMSL`, each labelled). Out-of-contract values become `null`, not clipped. `tempC` is `null`: the backend field is compute-board temperature, which the agent does not measure, and battery temperature is a different quantity. `seq` = sample epoch ms, forced strictly increasing, unique across restarts without storage.
* **Events.** Every state transition (id = transition UUID), plus operational events at `warning` and above. Levels map to info/ok/warn/crit.
* **Status.** Coalesced (latest only) every 5 s and promptly after PX4 link changes. `connecting` maps to `unknown`. `failsafeFlags` carries `failsafe_suspected_statustext` only while the Stage 3 heuristic is set.
* **Missions.** Held only after verification. No "loaded" acknowledgement, because nothing is uploaded to the flight controller; it would also block reassignment (`loaded_at`). Commands are logged once and ignored.

## 5. Tests and results

| Run | Result |
|---|---|
| `pytest tests/unit` (Python 3.15.2, Fedora 45 x86_64) | **296 passed** (190 Stage 3 + 106 Stage 4), 32.8 s. Coverage 88% overall; new modules 89-98% (`docs/evidence/stage4/unit-tests.txt`) |
| `ruff check --select E9,F,B app tests scripts` | All checks passed |
| Live contract probe vs real backend | As section 3 (`backend-contract-probe.txt`) |
| Live end-to-end (PX4 SIH in Docker + real backend + real signed mission), 150 s | See below (`live-run-agent.log`) |

Required test areas, with the files that cover them:

| Area | Tests |
|---|---|
| Successful authenticated requests | `test_authenticated_request_succeeds_and_is_signed`, Java vector tests, end-to-end agent test |
| Invalid authentication / signature failures | invalid key, unknown device, small-skew 401 not retried, clock-skew correction; mission bad/missing/tampered signatures |
| Backend unavailable / timeouts | connect failures, read/connect timeouts, retry exhaustion, non-idempotent rules |
| 429 and Retry-After | seconds, HTTP date, cap, no header (the real backend's behaviour), ack deferral |
| Duplicate telemetry/events | duplicates delivered once, 500-after-commit reconciliation, deterministic event ids |
| Invalid/expired/wrong-aircraft/wrongly signed missions | `test_mission.py` (expired, future, unknown key, mismatch, extra `aircraftId`, schema, envelope) |
| Mission version and cancellation | new version replaces, older ignored, invalid new version drops old, cancelled/completed/aborted, reassignment, page-limit safety, expiry while 304 |
| Network interruption and recovery | publisher and sync unit tests; end-to-end agent test; live backend kill/restart |
| Secret redaction in logs | `test_secrets_never_appear_in_logs` (auth failure, skew, deliberate careless logging); live log checked for all 15 secret values from `.env` |

**Scope gate (`test_scope.py`), updated deliberately:** `httpx` is allowed only in `app/communication` and `cryptography` only in
`app/mission`. SQLite, servers and other HTTP stacks stay forbidden, Stage 5/6 packages must not exist, no inbound-server APIs are
allowed, and no command or mission-lifecycle acknowledgement fields may appear.

**Live end-to-end run (2026-12-04, 150 s):**

1. Agent fetched `/signing/keys`, trusted `asi-local-a4beb6457515`, and **verified a mission signed by the real backend** (`mission.verified`, version 3).
2. Operator cancelled the mission: agent logged `mission.ended status=cancelled version=4` and dropped it.
3. PX4 container stopped, then restarted: link `connected -> disconnected -> connected`; status and events published.
4. Backend process killed, then restarted (about 70 s down): requests failed as `connect_failed`, telemetry buffered (up to 65 pending), and everything drained after the restart.
5. Final counters: telemetry 130 queued / 130 delivered / 0 pending / 0 dropped; events 5 / 5; status 13 sent, 8 failed during the outage; 0 authentication failures; 0 clock corrections; exit code 0.
6. All 130 telemetry records are counted as `duplicate`, not `accepted`: every first ingest attempt hit defect D1 (section 7), and the retry confirmed the stored rows.

The SITL suite (`tests/sitl`) was not re-run: it launches a PX4 binary from a build tree, and PX4 runs here in Docker. Stage 3 PX4 code is unchanged.

## 6. Known limitations

1. **In-memory delivery only.** Telemetry (1800) and events (1000) are buffered in memory, with the oldest dropped when full (counted and logged). Anything pending at exit is lost and logged as `backend.undelivered_at_exit`. Shutdown makes one bounded (3 s) final flush. (Stage 5.)
2. **`missionId` is always `null`.** The agent does not fly missions yet. Null-mission telemetry is stored and appears in `GET /aircraft` (`lastTelemetryAt`, position), but it is not pushed to the mission-scoped operator WebSocket stream.
3. **Single signing key for manifests, assignments and commands.** The backend has one Ed25519 key and one `keyId`, with no purpose separation and no revocation list. Rotation needs the new key ID in `trusted_key_ids` first. Stage 6 requires separate mission and command keys (see section 7).
4. **Unsigned cancellations.** `missionUpdates` are not signed; integrity relies on TLS. A forged cancellation can only make the agent drop a mission, never accept one.
5. **Page limit.** Sync returns at most 10 missions. With 10 listed, a missing mission is not treated as reassigned.
6. **Commands** are verified (signed `authorization`) and logged, but never executed or acknowledged. The backend marks them `delivered` on any sync, and they expire unacknowledged.
7. **Not tested:** real aircraft, Raspberry Pi, real TLS/CA, QGroundControl coexistence.

## 7. Backend gaps: closed (gap-closure pass, after Stage 4 review)

Backend files changed: `TelemetryController`, `AircraftController`, `MissionSigningService`, `MissionController`, `DroneController`, `DeviceAuthenticationFilter`, `ApiExceptionHandler`, `application.yaml`, `docker-compose.yaml`, `DEVICE_API.md`, new `V7__aircraft_latest_telemetry_index.sql`, new test class `AircraftIntegrationContractTests` (7 tests). Backend suite: 36/36 pass. Response shapes the frontend reads are unchanged.

| ID | Defect | Fix | Verified |
|---|---|---|---|
| D1 | Null-mission ingest: 500 after commit (`stream_events.mission_id NOT NULL`); camera map NPE on null mission | No stream publication without a mission; null-safe camera map | Unit test; live 200 `accepted` |
| D2 | `ASI_DEVICE_n_*` never bound (`asi.devices.devices`) | YAML list `asi.devices: [ {id, hmac-key-base64} ]` | Binder test on the real `application.yaml`; live auth with `.env` only |
| D3 | `GET /aircraft` 500 (`t.altitude_reference`); null-mission telemetry ignored | Subquery selects the column and includes `mission_id IS NULL`; V7 index `(aircraft_id, recorded_at DESC, sequence_id DESC)` | Live 200 with `lastTelemetryAt` |
| C1 | `/signing/keys` 500 without the public key env | Public key derived from the private key; startup fails if a configured public key does not match | Unit test; live key equals an independent derivation |
| C2 | Manifest has no aircraft, version or expiry | Signed `assignment` document per sync envelope (`aircraftId`, `missionVersion`, `manifestSha256`, `assignedAt`, `expiresAt` = + `ASI_MISSION_ASSIGNMENT_TTL`, default PT24H). Manifest unchanged, so existing signatures stay valid | Unit tests (backend and agent); live `mission.verified … assignment_expires_at` |
| C3 | 429 without `Retry-After` | Seconds to the next UTC minute | Unit test; live `429 Retry-After: 21`; agent honoured it |
| C4 | 400 from explicit checks said `request_rejected` | Every 400 is `invalid_request` | Live probe |
| C5 | `failedMissions` ack added an event per report, so retries were unsafe | `NOT EXISTS` on (mission, text, source) | Unit test; the agent now retries reports until answered |
| C6 | Commands unsigned (a blocker for Stage 6) | Signed `authorization` per command (`commandId`, `missionId`, `aircraftId`, `commandType`, `priority`, `createdAt`, `expiresAt`) | Unit tests; the agent verifies but does not execute |

Agent changes for this pass:
* `verifier.py` verifies the assignment (`missing_assignment`, `bad_assignment_signature`, `invalid_assignment`, `wrong_aircraft`, `assignment_mismatch`, `assignment_not_yet_valid`, `assignment_expired`) and adds `verify_command`.
* `sync.py` expires held missions at the earlier of the assignment expiry and the local age limit, verifies commands, and retries failure reports idempotently.
* Configuration: `mission.require_signed_assignment` (default true).
* Unit tests: 321 pass. Evidence: `docs/evidence/stage4-gap-closure/`.

The verification-only workarounds (keys file, public key env) are no longer needed. The backend runs with the user's command and `.env` only.

**Still open, needed by Stage 6:** command keys are not separated from mission keys (one Ed25519 key and `keyId` signs everything). The Stage 6 rule "reject mission keys used as command keys" needs a backend change: a second key, or a purpose field in `/signing/keys`.

## 8. Handover for Stage 5 (do not start without approval)

1. **Durable outbox.** Replace `_Buffer` in `publisher.py` with a SQLite-backed queue, keeping the keyed semantics: key = `seq` for telemetry, `id` for events; delete only on `accepted`/`duplicate`/`rejected`. Records already carry stable ids, so replays are safe (the backend deduplicates).
2. **Sequence numbers.** Persist the last `seq` (currently epoch ms with a monotonic bump in `TelemetryMapper`), so a clock stepping backwards after a reboot cannot collide.
3. **`source = "recovered"`.** Records replayed after a restart should be marked `recovered` (the backend accepts it).
4. **Mission state.** Persist held missions and the reported-failure set, so a reboot neither re-reports failures nor loses verified missions. Keep re-verifying on load.
5. **Status** stays coalesced and is not queued.
6. **Ack outcome tracking.** `failedMissions` reports are now idempotent on the backend. Persist pending reports and retry them until the backend answers.
7. **Keep the gates.** Update `test_scope.py` deliberately for `sqlite3` and a `storage` package. Keep "no inbound server" and "no command execution" until Stage 6.
8. D1-D3 are fixed: `accepted` counts are now meaningful and null-mission batches no longer trigger a confirming retry.
