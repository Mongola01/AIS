# Phase 2 requirements completion matrix

## Current Phase 2 status

| Requirement | Status | Notes |
|---|---|---|
| Aircraft ownership and inventory scope | Implemented | Inventory now derives from authenticated operator owned mission assignments; endpoint isolation tests added. |
| Authenticated aircraft/mission WebSocket lifecycle | Mostly implemented | Single-use mission tickets, reconnect/backoff, snapshot/history recovery, stale states, sequence dedup and cleanup are present. Full running-service browser E2E reconnect tests are outstanding. |
| Advisory polygon/circle route warnings | Partially implemented | Segment intersection, altitude limits where API exposes them, inactive boundaries, authority/source, and missing/incomplete states are covered. Restricted geofence altitude bands are not represented in the current API. |
| Mission route summaries | Partially implemented | Sequence, leg distance, altitude range and survey polygon footprint shown. Duration is only shown when valid speed input exists. Sensor-based coverage and validated aircraft performance are unavailable. |
| Place search | Implemented with deployment constraints | Authenticated optional provider, submitted search, coordinate query, attribution, caching, rate limiting and UI errors. Cache/rate limiter are per-process; configure identity and comply with provider terms. |
| Operator location sharing | Not implemented pending product decision | Existing one-shot local GPS remains opt-in. Product has not defined who can view shared locations, retention or authorization roles. |
| Full application visual redesign | Partially implemented | Live Operations and common dark styling improved. Other pages still need consistency and responsive review. |
| System readiness and health | Partially implemented | API liveness and local/demo signals are visible; database readiness, fleet health and device diagnostics are not exposed. |
| PostGIS | Deferred | Existing JSON geometry and current bounded workload do not justify migration. |
| Automated verification | Passed with coverage gaps | Frontend: 38 tests and production build. Backend: 25 tests. No full browser-to-running-backend WebSocket integration suite. |

See `IMPLEMENTATION_ASSESSMENT.md` for architecture, limitations, exact commands, and detailed implementation notes.

| Area | Audit status | Evidence / gap | Phase 2 action |
|---|---|---|---|
| Repository architecture and preserved workflows | Implemented | React/Vite/Leaflet and Spring/PostgreSQL/Flyway; signed owner-scoped mission workflows, HMAC device ingestion, role-based auth/MFA. | Preserve these paths; validate changes with builds and suites. |
| Multi-aircraft live monitoring | Mostly implemented | Ticketed mission streams, reconnect/backoff, snapshot recovery, deduplication and stale state are implemented. Endpoint ownership tests were added and inventory queries are scoped to owned assignments. Full browser E2E connection/reconnect test is still absent. | Preserve current ticket security; add browser-level integration coverage. |
| Geofence map overlays and metadata | Implemented | Active backend polygons/circles include authority/source/version; missing data warned. Backend final validation remains authoritative. | Share loaded data with mission analysis. |
| Route/geofence advisory analysis | Partially implemented | Added polygon/circle route segment checks, authorized altitude ceilings, inactive filtering, source/authority labels and unknown/incomplete state with tests. Restricted polygon altitude ranges are not exposed; calculations remain advisory. | Keep backend validation authoritative and add integration coverage. |
| Route summary | Partially implemented | Existing route distance, duration and battery estimate; no survey area, per-leg rows, altitude range or missing-data cue. | Add area, route legs, altitude range and label estimates as advisory. |
| Place search/geocoding | Partially implemented | Optional authenticated configurable Nominatim provider, explicit search, attribution, process-local throttling/cache and UI tests are added. | Multiple replicas need shared throttling/cache or managed provider; honor current provider policy. |
| Operator location sharing | Not implemented by design | Existing browser one-shot location is explicit and local only. Product has no visibility/retention policy. | Preserve browser-local GPS; request product policy before exposing coordinates to others. |
| Whole-app design system | Partially implemented | Dark tokens and a complete responsive Live Operations redesign exist; other feature pages are mixed legacy layouts. | Make focused consistency/accessibility improvements without replacing operational content. |
| System health | Partially implemented | Public liveness only; frontend health screen reports API and demo status, not readiness or device health. | Improve screen to distinguish only available facts; no fabricated hardware status. |
| PostGIS / spatial database | Deferred | Current geofence shapes are JSON; current use is small bounded reads and server-side geometry checks. | No migration absent evidence of spatial query need. |
| Tests | Partially implemented | Added geofence, aircraft ownership, geocoding, GPS and search tests. Browser-level stream reconnect, multi-client authorization integration and some requested geofence cases remain. | Complete integration coverage where infrastructure permits. |

## Appended implementation record - 2026-12-01

| Area | Completion status | Evidence / changes made |
|---|---|---|
| Live Operations redesign | Implemented | Replaced the single-mission screen with an aviation operations workspace containing an operational header, assigned-aircraft sidebar, mission selector, dominant Leaflet map, right telemetry panel, filtered event drawer and bottom status summary. |
| Aircraft inventory | Implemented | Added `GET /api/v1/aircraft`, returning configured aircraft with assignments owned by the authenticated operator and latest telemetry from those assignments. Removed the former inventory treatment that exposed globally configured IDs without assignment scoping. |
| Mission assignment metadata | Implemented | Mission list/get responses now include `assignedAircraft` when a mission assignment exists. The frontend mission and aircraft selectors preserve the aircraft-mission relationship. |
| Multi-aircraft live monitoring | Implemented | Added `operationsStore.ts`, aircraft/mission selection, selected-aircraft state, stale/healthy/warning indicators and sequence-deduplicated telemetry. Submitted assigned missions receive ticketed mission WebSocket connections. |
| WebSocket authentication | Implemented | Added `POST /api/v1/stream/ticket` and a 30-second opaque single-use ticket bound to an owned mission. WebSocket handshake consumes the ticket and rejects replay or mission mismatch. Browser bearer tokens are not placed in WebSocket URLs. |
| WebSocket frontend handling | Implemented | Added Vite WebSocket proxy support, ticket issuance, validated live message parsing, capped exponential reconnect backoff and REST snapshot recovery after connection/reconnect. |
| Telemetry and stale state | Implemented | Live values include latitude, longitude, altitude, heading, ground speed, battery, voltage, temperature, cellular signal and timestamps. Stale state is after 30 seconds; vertical speed, GPS accuracy, battery health, flight duration and model metadata remain unavailable rather than fabricated. |
| Map tracks and routes | Implemented | Differentiates live, recovered and historical telemetry tracks, mission polygon and waypoints. Added layer toggles for aircraft, waypoints, geofences, flight paths and detections plus center, fit-mission and fit-aircraft actions. |
| Map providers | Implemented | Added configurable dark Carto, OpenStreetMap street and Esri satellite providers, attribution and environment-based defaults/overrides. Added map scale, coordinates, full-screen and explicit browser-location tools. |
| Geofence overlays | Implemented | Backend geofence responses and frontend overlays retain authority, source and source-version metadata. Authorized/restricted/non-authoritative styles are distinguished and missing geofence data produces a warning. |
| Detection and event monitoring | Implemented | Live RF and AI-camera detections appear on the map and event drawer. Events are filterable by category/severity and can focus associated aircraft or coordinates. |
| Mission route summary | Implemented | Mission Planning shows waypoint sequence/leg distance, altitude range and spherical survey footprint. Demo battery/RTL estimates and route estimates are visibly labeled as estimates. |
| Route/geofence advisory analysis | Implemented | Added pure advisory route analysis for polygons/circles, segment checks, missing-data state and frontend tests. The backend mission validator remains authoritative. |
| Operator controls and permissions | Implemented | Loiter, RTL and Abort controls respect frontend permission presentation and existing confirmation rules; Abort requires acknowledgement. Commands remain backend-queued and delivery/execution is not inferred. |
| Demo separation | Implemented | Added explicit Backend/Demo map mode. Demo simulation, LTE loss/recovery and synthetic detections remain isolated from backend mission data and are visibly labeled synthetic. |
| Responsive and accessibility behavior | Implemented | Added desktop, medium and mobile breakpoints, focused controls, reduced-motion support, semantic labels and compact map-first mobile behavior. |
| Backend coverage | Implemented | Added mission assignment inclusion and ownership coverage, ticket ownership/mission binding/single-use coverage and aircraft endpoint coverage. Full backend suite passed 22 tests. |
| Frontend verification | Implemented | Frontend production build passed. Unit tests passed 33 tests across 4 files, including geofence analysis, offline merge, role permissions and confirmation behavior. |
| Documentation | Implemented | Updated frontend and backend module documentation for aircraft scope, WebSocket tickets, direct/proxy deployment, unavailable telemetry fields, provider configuration and single-instance ticket storage. |
| Current operational limitations | Documented | No aircraft model metadata, official geofence dataset or signed authoritative import format was added. Tickets require process-local or shared storage for scaling. Browser reconnect integration and cross-browser/accessibility QA remain future test work. |
