# Backend modules

The backend is organized as a modular monolith: one Spring Boot application and deployment, with business capabilities separated by package. Modules communicate through service APIs and domain events; they do not access another module's persistence layer directly.

## Modules

| Module | Responsibility | Depends on |
|---|---|---|
| `identity` | Operator identity, MFA, sessions, and role policy | `audit` |
| `geofence` | Versioned trusted airspace boundaries and spatial validation | `audit` |
| `mission` | Mission submission, validation orchestration, approval, and persistence | `identity`, `geofence`, `signing`, `audit` |
| `signing` | Canonical mission manifests, Ed25519 signing, and key access | `identity` policy, external key provider |
| `dronesync` | Outbound drone polling, ETags, mission acknowledgements, and signed responses | `mission`, `command`, `identity` device credentials |
| `telemetry` | Signed live and backfill ingestion, validation, deduplication, persistence | `identity` device credentials, `audit` |
| `command` | Authorized emergency command lifecycle and priority queue | `identity`, `audit` |
| `realtime` | Authorized WebSocket delivery of verified telemetry | `identity`, `telemetry` events |
| `report` | PDF, CSV, and JSON compliance report generation | `mission`, `telemetry`, `geofence`, `audit` |
| `audit` | Append-only security and sensitive-change audit records | Shared infrastructure only |

## Implementation constraints

- The implementation exposes environment-provisioned operator login, mission draft/validation/submission/assignment, geofence management, drone sync/ack, telemetry ingestion and reads, priority commands, reports, and mission-scoped WebSockets. All routes deny by default.
- Mission and report routes are scoped to the authenticated mission owner. Device operations require a separately provisioned aircraft ID and HMAC key. Browser-facing WebSocket and REST CORS origins must be configured explicitly.
- Geofence API writes by an operator with `geofence:manage` are marked authoritative and are used in mission validation. The operator is responsible for entering trusted boundaries and accurate source authority/version metadata. A mission also requires server validation and available Ed25519/HMAC signing keys. The supplied SRS does not include an official MACRA/CAA geofence dataset or signed import format. A third type, `reference` (Flyway V9), holds administrative boundaries for map context, such as the Malawi districts loaded by `scripts/geofences/seed_malawi_districts.py`. Reference zones are always stored non-authoritative (a database constraint enforces this) and mission validation ignores them. They are not airspace data, and they neither authorise nor restrict a flight.
- Device signatures use Base64 HMAC-SHA256 over `timestamp + LF + HTTP method + LF + request path + LF + query string + LF + raw request body`; timestamps must be within 60 seconds. Sequence IDs and detection IDs provide idempotent backfill. The aircraft only initiates outbound requests.
- Signing keys are read from environment-backed settings for this deployment. Production should replace these with a managed key service and define key rotation/revocation. TLS can be enabled directly with a mounted PKCS#12 keystore (`ASI_TLS_ENABLED=true`, `ASI_TLS_KEY_STORE`, `ASI_TLS_KEY_STORE_PASSWORD`); the local Compose profile defaults to HTTP on loopback.
- Report exports require a separate 256-bit HMAC key. JSON includes the report HMAC; PDF and CSV include the source report HMAC. This provides integrity for the generated report data, while a regulator-facing deployment should publish a verification tool and retain the exact exported artifacts.
- The frontend uses bearer-authenticated APIs for operator login, mission draft validation/submission/assignment, configured-aircraft and owned-mission listing, command queueing, telemetry reads, geofence management, and report reads/exports. Operators with `rf:record` can add attributed manual RF and camera observations to readable submitted missions; these remain distinct from device-authenticated aircraft detections. Browser WebSockets exchange a short-lived single-use ticket issued for an owned mission; telemetry history is recovered over REST after reconnect. Aircraft telemetry ingestion and mission synchronization remain device-authenticated workflows.
- Stream tickets are stored in process memory and are single-instance only. A horizontally scaled deployment must use a shared, atomic ticket store or an equivalent shared authentication mechanism.
- PostgreSQL schema changes are applied by Flyway migrations under `src/main/resources/db/migration`; Hibernate schema generation is validation-only.
- Local container startup is defined by `docker-compose.yaml` and requires `ASI_DB_PASSWORD` from an untracked `.env` file.
- Operator accounts are provisioned from `ASI_AUTH_OPERATORS_0_*` and `ASI_AUTH_OPERATORS_1_*`. Each requires a 12+ character password and unique Base32 TOTP seed containing at least 160 bits. Passwords use BCrypt; TOTP secrets are encrypted at rest; roles come from server config, never the login body. Set 32-byte Base64 values for `ASI_JWT_SECRET_BASE64` and `ASI_MFA_ENCRYPTION_KEY_BASE64`. Login accepts `{ "username", "password", "code" }` and issues a 10-minute bearer token.
- Signing uses `ASI_MISSION_ED25519_PRIVATE_KEY_BASE64` (PKCS#8 Ed25519 private key), `ASI_MISSION_HMAC_KEY_BASE64` (at least 32 bytes), and `ASI_MISSION_SIGNING_KEY_ID`. Reports use `ASI_REPORT_HMAC_KEY_BASE64` (at least 32 bytes). Each configured aircraft has `ASI_DEVICE_n_ID` and `ASI_DEVICE_n_HMAC_KEY_BASE64` (at least 32 bytes). Never commit populated `.env` values.

## API workflows

Place search is disabled by default. For Nominatim set `ASI_GEOCODING_ENABLED=true` and configure `ASI_GEOCODING_USER_AGENT` with a descriptive application identifier. `ASI_GEOCODING_URL` selects the provider base URL. Requests are explicit (not autocomplete), cached for 24 hours, and throttled to at most one request per second per process; the in-memory limit is not shared across replicas. Results retain provider attribution. Follow the provider's current terms and use a managed or self-hosted provider for production volume.

| Workflow | Routes |
|---|---|
| Auth | `POST /api/v1/auth/login` |
| Missions | `POST/GET /api/v1/missions`, `GET/PUT /api/v1/missions/{id}`, `POST /{id}/validate`, `POST /{id}/submit`, `POST /{id}/assign`, `POST /{id}/cancel`. Responses add `createdAt`, `updatedAt`, `submittedAt` and `ownedByMe`. Reads are owner-only unless the role has `mission:view_all` (analysts: read-only access to every mission); writes are always owner-only |
| Geofences | `GET/PUT /api/v1/geofences[/{id}]`, `DELETE /api/v1/geofences/{id}` |
| Place search | `GET /api/v1/places/search?q=...` (requires `mission:view`; disabled unless `ASI_GEOCODING_ENABLED=true`) |
| Aircraft pull | `GET /api/v1/missions/sync` with `If-None-Match` |
| Aircraft acknowledgements | `POST /api/v1/drone/ack` |
| Telemetry and detections | `POST /api/v1/telemetry/ingest`, `GET /api/v1/telemetry/missions/{id}[/{rf,camera,events}]`, `POST /api/v1/telemetry/missions/{id}/rf` and `/camera` (`rf:record`; manual records are source-labeled and audited), `POST /api/v1/telemetry/missions/{id}/rf/{detectionId}/review` (`rf:review`; records reviewer and time once, leaves classification and confidence unchanged, audited) |
| Aircraft registry | `GET /api/v1/devices` (`mission:view`): registered aircraft IDs with last heartbeat state and count of active missions. Never returns key material |
| Aircraft status | `GET /api/v1/aircraft` (`mission:view`): aircraft linked to readable missions, with latest telemetry and heartbeat |
| Audit log | `GET /api/v1/audit-events?subjectType=&subjectId=&eventType=<prefix>&outcome=&before=<ISO>&limit=1-500` (`audit:view`, commanders). Newest first; `nextBefore` pages. Read-only |
| Signing keys | `GET /api/v1/signing/keys` (public): mission and command verification public keys |
| Health | `GET /api/v1/health` (public), `GET /api/v1/health/ready` (`mission:view`, includes database) |
| Live stream | `wss://.../api/v1/stream?missionId={id}&ticket={single-use-ticket}` (ticket issued by authenticated `POST /api/v1/stream/ticket`; explicit allowed origin required) |
| Emergency commands | `POST/GET /api/v1/commands` |
| Compliance reports | `GET /api/v1/reports/{missionId}`, `POST /api/v1/reports/{missionId}/export?format=pdf|csv|json` |
| API reference | Authenticated `/swagger-ui.html` and `/v3/api-docs` |

## Package layout

Implementation packages live under `src/main/java/com/asi/asi_backend/`. Each module owns its API, application services, domain types, and persistence adapters. Shared transport/security configuration stays outside business modules.

## Local container run

From this directory, copy `.env.example` to `.env`, set the required database/JWT/MFA values and commander account, then run `docker compose up --build`. The API is bound to localhost on port 8080 and migrations run automatically during startup. To enable mission submission, provision the official geofences and signing keys. Use `docker compose down` to stop services; the named PostgreSQL volume retains data. `docker compose down -v` deletes that local database volume.
