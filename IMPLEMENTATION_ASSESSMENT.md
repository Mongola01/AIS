# ASI AIHS Ground Control Station: implementation assessment

## Existing implementation

- The frontend is React 18, TypeScript, Vite, Zustand and Leaflet. Mission planning, live operations, dashboard, reports, history, RF intelligence, geofence administration, health and settings pages already exist.
- The backend is Spring Boot with PostgreSQL and Flyway. It has JWT/MFA operator authentication, role permissions, owner-scoped mission APIs, signed mission submission, device-authenticated aircraft synchronization, telemetry persistence, and an authenticated mission-scoped WebSocket publisher.
- Telemetry ingestion rejects future timestamps, uses idempotent sequence/detection inserts, and publishes only after transaction commit. The frontend originally polled historical telemetry every ten seconds.
- The geofence API returns active geometry, type and altitude. Authority and source/version were present in the database but absent from its read DTO. Mission submission retains server-side trusted-geofence validation.
- Both maps previously embedded OSM/Esri URLs. Mission planning displayed demo geofences/hotspots; the revised live operations workspace uses backend aircraft, mission, telemetry and geofence records, with a separate demo mode.
- PostgreSQL stores geofence geometry as JSON. No spatial extension or spatial query layer is currently used.

## Phase 2 implementation record - 2026-12-01

- Centralized street and satellite tile URLs, attribution and zoom limits in `asi-front-end/src/services/mapProviders.ts`, with environment overrides documented in `asi-front-end/.env.example`.
- Added backend geofence authority/source/version to the existing API response and frontend type. Both mission and live maps now render fetched backend polygons and circles, visually distinguish non-authoritative boundaries, and label their source.
- Added an explicit missing-geofence warning that states missing data does not mean airspace is clear. The geofence management page also shows source and authority.
- Added scale, pointer coordinates, full-screen mode and explicit one-shot browser GPS display. The operator position is local to the current map and can be cleared; it is not uploaded or tracked in the background.
- Added browser-compatible WebSocket authentication through a short-lived, single-use ticket, reconnect with backoff, and REST snapshot recovery after connection.
- Tightened configured-aircraft enumeration so it starts from aircraft assigned to the authenticated operator's missions, and added controller tests for ownership scoping and empty assignments.
- Added optional backend place search through a replaceable provider interface. Nominatim is disabled by default, requires a configured identifying User-Agent when enabled, limits requests to one per second per backend process, caches up to 500 normalized queries for 24 hours, and returns provider attribution. The map submits explicit searches (no public autocomplete) and accepts coordinate queries locally.
- Added frontend advisory route/geofence analysis for active polygons and circles, route segment crossings, authorized altitude ceilings and unknown/incomplete source states. Mission planning and Live Operations display the warnings; backend validation is unchanged and remains authoritative.
- Expanded the planning summary with waypoint sequence and per-leg distances, planned altitude range, survey polygon footprint, missing speed/altitude cues and estimates only where the relevant values are available. Calculated area is not a coverage guarantee.
- Added regression tests for the existing explicit one-shot browser GPS behavior and map place-search errors/selection. Operator coordinates remain local to the browser.
- The existing Live Operations workspace, ticketed WebSocket, reconnect/recovery behavior and configurable map provider architecture remain in place. This iteration did not replace them or change their security model.
- Updated frontend operational documentation with map provider and stream behavior.
- No dependencies or database migrations were added.

## Requirements completion and remaining work

1. Live stream reconnection, recovery, stale transitions and multi-aircraft switching have implementation coverage from the prior iteration, but a full browser-level end-to-end test against a running backend has not been added. Endpoint ownership tests are included in this iteration.
2. Geofence intersection calculations are advisory approximations in frontend geometry code. Restricted polygon altitude intervals are not available in the API, and authorized-zone altitude analysis samples segments; backend mission validation remains authoritative.
3. Place search has provider tests and frontend interaction tests. Nominatim throttling/cache are process-local; multiple backend replicas need shared rate limiting/cache or a managed provider. Public endpoint use must comply with the provider's current policy.
4. Operator location sharing is intentionally not implemented: the product has no visibility, retention, or role policy. Existing one-shot GPS remains opt-in and browser-local.
5. Whole-application design consistency is incomplete. Live Operations and the shared dark tokens are improved, while mission planning and other legacy feature pages retain mixed layouts that need focused review.
6. System Health reports API liveness and browser-side demo indicators only. Database readiness and fleet health are not exposed, so the UI does not claim them. Add a protected readiness endpoint if operators need that signal.
7. No official aviation dataset or controlled import mechanism is available. Demo boundaries remain non-authoritative; incomplete/missing data is explicitly not clear airspace.
8. PostGIS remains deferred: geometry is JSON and current bounded checks do not establish a need for spatial indexing. No migration was added.

## Phase 2 verification status

- Frontend: `npm run typecheck` passed; `npm test -- --run` passed (38 tests across 6 files); `npm run build` passed.
- Backend: `bash ./mvnw --batch-mode --no-transfer-progress test` passed (25 tests, 0 failures/errors/skips). Flyway validated and applied the 5 existing migrations against the test H2 database; no new migrations were added.
- No end-to-end test connected a browser to a running backend/WebSocket. The backend suite does cover stream ticket ownership, mission binding and single-use behavior; frontend coverage covers stream store behaviors and route analysis.
- No aviation data source was added. Existing demo geofences/hotspots remain visibly identified as simulated and advisory.
