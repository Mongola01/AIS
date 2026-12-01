# ASI-AIHS Ground Control Station

React frontend for the ASI backend, with an explicitly separated browser simulation mode. Authentication, mission lifecycle, backend telemetry, geofences, reports, and aircraft command queueing use the `/api/v1` backend.

## Run locally

1. Configure and start the backend and PostgreSQL using [BACKEND_MODULES.md](../asi-backend/asi-backend/BACKEND_MODULES.md). Provision an operator account, JWT/MFA keys, and an authenticator TOTP seed.
2. Start the frontend:

       npm install
       npm run dev

   Vite serves `http://localhost:5173` and proxies `/api` to `http://localhost:8080`.
3. Sign in with the provisioned operator username, password, and current six-digit authenticator code.

For a deployed frontend that calls the API directly, set `VITE_API_BASE_URL` to the backend API base URL (for example, `https://api.example.test/api/v1`) and allow the frontend's exact origin in backend `ASI_ALLOWED_ORIGINS`.

## Connected workflows

- Sign-in uses `POST /api/v1/auth/login`; the bearer token is held in memory and is cleared on sign-out.
- Mission validation creates or updates a backend draft and runs server-side validation. Submission is backend-signed and requires trusted authoritative geofences and signing keys. The editable browser checks and demo zones are advisory only.
- A submitted mission can be assigned to a configured aircraft. Commander actions `loiter`, `rtl`, and `abort` are queued through `POST /api/v1/commands`; each requires confirmation. Queueing is not proof of aircraft delivery or execution. Commands can expire if not retrieved by the aircraft.
- Live Operations reads mission telemetry, RF detections, camera detections, events, and command history from the backend. REST data is refreshed every ten seconds; the browser does not submit aircraft telemetry.
- Reports and PDF/CSV/JSON exports are fetched from backend report endpoints. Geofences are loaded from and deactivated through the backend. System Health checks the backend liveness endpoint.
- Aircraft synchronization and telemetry ingestion remain device-authenticated backend workflows; they are not browser API calls.

## Browser simulation

The demo simulator remains available and is labeled separately from backend mission data:

- Start the demo mission from Live Operations when no backend mission is active. It uses a demo-only survey route.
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
- The map is marked not for navigation; OpenStreetMap tiles need internet and are not cached.
- The frontend polls REST for telemetry. It does not yet use the backend mission-scoped WebSocket.
