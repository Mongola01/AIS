# Aircraft device API contract

This document is the source of truth for aircraft requests to the backend.
All routes use `/api/v1`. Production aircraft connections must use HTTPS with
certificate validation enabled. Install the issuing CA or use a pinned server
certificate/public key in the onboard agent; never disable verification in
production. TLS is disabled by default for local development and must be enabled
or terminated by a trusted TLS proxy in deployment.

## Request authentication

Device routes are `GET /missions/sync`, `POST /telemetry/ingest`,
`POST /drone/ack`, and `POST /drone/status`. Send these headers:

* `X-Device-Id`: configured aircraft identifier.
* `X-Device-Timestamp`: Unix seconds. The accepted clock difference is at most
  60 seconds. A 401 includes `X-Server-Time` in Unix seconds.
* `X-Device-Nonce`: a fresh 16–128 character `[A-Za-z0-9_-]` token per request.
  A nonce can be used once per aircraft; generate a new one for each retry.
* `X-Device-Signature`: Base64 HMAC-SHA256 of the following UTF-8 bytes:

  `timestamp LF nonce LF method LF request-path LF raw-query LF body`

  LF is one byte `0x0a`. The query is empty when absent. There is one LF after
  the query and before the raw body; there is no added newline after the body.
  The body is limited to 2 MiB. The HMAC secret is provisioned out of band and
  must not be confused with the mission verification public key.

Requests are limited per configured device and operation in each UTC minute:
120 syncs, 120 ingest batches, 60 acknowledgements, and 60 status reports.
Device rate limits and nonce state are stored in PostgreSQL and shared by
backend instances. WebSocket event delivery and single-use stream tickets also
use PostgreSQL, while active socket connections remain local to each instance.

## Routes and payload rules

`GET /missions/sync` supports `If-None-Match` and returns `304` when unchanged.
Its `missions` list includes assigned submitted missions so an agent can recover
after local storage loss. `commands` includes queued and delivered-but-not-yet-
acknowledged commands. A command expires at `expiresAt`; expiry is not proof it
was executed. Acknowledge execution or rejection using `/drone/ack`.

`POST /drone/ack` accepts `loadedMissionIds`, `failedMissions` (`missionId`,
`reasonCode`), `acknowledgedCommandIds`, `rejectedCommands` (`commandId`,
`reasonCode`), `completedMissionIds`, and `abortedMissionIds`. Unknown or
wrong-aircraft IDs are ignored. `abort` marks a mission aborted. `loiter` and
`rtl` remain command outcomes; the agent reports mission completion/abort only
when that state actually occurs.

`POST /drone/status` accepts `linkState` (`connected`, `disconnected`, or
`unknown`), `armed`, `flightMode`, `gpsFix`, `batteryHealthy`, and up to 32
`failsafeFlags`. A heartbeat older than 30 seconds is exposed as `stale` in
`GET /aircraft`; no heartbeat is `unknown`.

`POST /telemetry/ingest` accepts `missionId: null` for pre-assignment,
between-mission, and post-mission data. Non-null mission IDs must be assigned
to that aircraft. Telemetry requires sequence, timestamp, coordinates and
altitude; heading, speed, battery, voltage, temperature, and LTE are nullable.
Battery is percent (0–100), voltage is volts, temperature is compute-board °C,
speed is m/s, and heading is degrees clockwise from north (0–359.999). The
altitude value carries `altitudeReference`: `AGL`, `HOME_RELATIVE`, `AMSL`, or
`unknown`. Planned mission waypoint altitude is AGL.

Each batch may contain `events`: up to 100 `{id,t,level,text}` entries. IDs are
UUIDs, levels are `info|ok|warn|crit`, text is at most 500 characters, and
timestamps more than five minutes in the future are rejected. Events without a
mission are stored with a null mission ID and are visible after assignment only
through future fleet/event API work.

## Identity, signatures and retries

Mission verification keys are available at `GET /signing/keys` as `{keyId,
algorithm,publicKey}` where `publicKey` is Base64 encoded Ed25519 SubjectPublicKeyInfo.
Pin trusted key IDs in the agent, reject unknown IDs, and provision replacements
before rotating the active key. The signing service does not enforce manifest
age; agents should reject a mission whose `issuedAt` is older than the locally
configured operational limit.

Telemetry idempotency is `(aircraft_id, mission_id, sequence_id)`; for null
mission IDs it is `(aircraft_id, sequence_id)`. RF and camera IDs must be unique
per aircraft across missions. Camera sequence is the event timestamp in
milliseconds. The stored SHA-256 value is the digest of the entire signed request
body, shared by its inserted records. Valid duplicate telemetry is counted as a
duplicate; invalid request shapes return `400 {"error":"invalid_request"}`,
ownership failures return `403 {"error":"request_rejected"}`, and device auth
failures return `401 {"error":"device_authentication_failed"}`.

The device registry supports any fleet size through `ASI_DEVICE_KEYS_FILE`, a
path to a JSON array of `{"id":"...","hmacKeyBase64":"..."}` objects.
When configured, this file is the complete active-device list; changes are
reloaded for each authenticated request, so a deployment secret manager can
rotate or revoke keys by atomically replacing the mounted file without a backend
redeploy. Keep file permissions restricted and do not log its contents. The
legacy `ASI_DEVICE_0_*` / `ASI_DEVICE_1_*` values remain available when the file
setting is empty. Authentication successes and failures are recorded in the
database without storing signatures or key material.

Telemetry returns a `records` array with `type`, zero-based batch `index`,
`status` (`accepted`, `duplicate`, or `rejected`), and a field-specific reason
for invalid records. Other valid records in that batch are still persisted.
Malformed JSON or invalid batch container shape returns
`400 {"error":"invalid_request"}`.

An operator may cancel a submitted mission with `POST /missions/{id}/cancel`.
The next sync returns its terminal `cancelled` status in `missionUpdates` and
expires its pending commands. Mission status updates carry a monotonically
increasing version. Submitted mission content remains immutable; create and
submit a replacement mission to change the route.
