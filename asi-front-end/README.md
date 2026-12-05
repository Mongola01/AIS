# ASI-AIHS Ground Control Station

React frontend for the ASI backend, with an explicitly separated browser simulation mode. Authentication, mission lifecycle, backend telemetry, geofences, reports, and aircraft command queueing use the `/api/v1` backend.

## Run locally

1. Configure and start the backend and PostgreSQL using [BACKEND_MODULES.md](../asi-backend/asi-backend/BACKEND_MODULES.md). Provision an operator account, JWT/MFA keys, and an authenticator TOTP seed.
2. Start the frontend:

       npm install
       npm run dev

   Vite serves `http://localhost:5173` and proxies `/api` to `http://localhost:8080`.
3. Configure `ASI_ALLOWED_ORIGINS=http://localhost:5173` for local browser access, then sign in with the provisioned operator username, password, and current six-digit authenticator code.

For a deployed frontend that calls the API directly, set `VITE_API_BASE_URL` to the backend API base URL (for example, `https://api.example.test/api/v1`) and allow the frontend's exact origin in backend `ASI_ALLOWED_ORIGINS`.

## Connected workflows

- Sign-in uses `POST /api/v1/auth/login`; the bearer token is held in memory and is cleared on sign-out.
- Mission validation creates or updates a backend draft and runs server-side validation. Submission is backend-signed and requires trusted authoritative geofences and signing keys. The editable browser checks and demo zones are advisory only.
- A submitted mission can be assigned to a configured aircraft. Commander actions `loiter`, `rtl`, and `abort` are queued through `POST /api/v1/commands`; each requires confirmation. Queueing is not proof of aircraft delivery or execution. Commands can expire if not retrieved by the aircraft.
- Live Operations loads configured aircraft assigned to the authenticated operator's missions, plus the operator's mission list. It displays each listed aircraft's latest operator-associated fix, opens mission-scoped WebSockets for submitted assignments using short-lived, single-use tickets, reconnects with backoff, and recovers the selected mission's history and detections through REST. The browser does not submit aircraft telemetry.
- Reports and PDF/CSV/JSON exports are fetched from backend report endpoints. Geofences are loaded from and deactivated through the backend. System Health checks the backend liveness endpoint.
- Aircraft synchronization and telemetry ingestion remain device-authenticated backend workflows; they are not browser API calls.

## Browser simulation

The demo simulator remains available and is labeled separately from backend mission data:

- Select the explicit Demo map mode in Live Operations to start or control the demo-only survey route. Demo data remains separate from backend aircraft and mission data.
- A controlled 2 Hz interval drives the demo simulation; speed options are 1x/4x/8x/16x.
- The scripted LTE interruption buffers and recovers demo telemetry. This does not alter backend telemetry.
- RF observations, camera detections, demo zones, and demo exports are not real measurements or official airspace data.

## Commands

    npm run build      # typecheck + production build
    npm test           # Vitest

## Structure

    src/app            App + routing
    src/components     layout, forms, and confirmation modal
    src/features       authentication, mission planning, live operations, reports, history, RF, operations
    src/services       backend API, permissions, browser storage
    src/store          Zustand auth, mission, and live-operation state
    src/data           explicitly demo-only zones, hotspots, and routes

## Operational constraints

- Backend roles and authorization are authoritative; the frontend permission model only controls presentation.
- Backend mission submission intentionally fails without provisioned trusted geofences and mission signing keys.
- Aircraft model metadata, battery health, vertical speed, GPS accuracy, and mission progress fields are not supplied by the backend and are shown as unavailable rather than estimated.
- Stream tickets are short-lived and single-use but held in process memory; run a single backend instance for this implementation or replace the ticket store with shared storage before horizontal scaling.
- The map is marked not for navigation; OpenStreetMap tiles need internet and are not cached.
- Street and Esri satellite tile settings can be overridden with the `VITE_MAP_*` variables in `.env.example`. Select providers suitable for your deployment and retain their required attribution. Public OSM tiles are not guaranteed production infrastructure.
- Map tools include pointer coordinates, scale, full-screen mode and an explicit one-shot “Show my location” action. Operator location is displayed only in the current browser and is not sent to the backend; it is not background tracking.
- Map place search accepts explicit place-name searches through the authenticated backend provider and local `lat,lng` queries. It does not use autocomplete. Provider errors are shown in the map UI; Nominatim must be enabled and identified in backend configuration, and its results retain attribution.
- Backend geofence overlays show their authority and source metadata. Missing geofence data is not an indication that airspace is clear; backend mission validation remains authoritative.
