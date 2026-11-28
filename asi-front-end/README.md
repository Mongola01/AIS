# ASI-AIHS Ground Control Station (frontend prototype)

Frontend-only, simulated GCS. No backend, no drone link, no real authentication. All zones, telemetry and checks are DEMO / SIMULATED.

## Status: Phases 1-3 of 5
Done: foundation (shell, permissions, simulated login + MFA, typed stores, validated storage); Mission Planning (map drawing, waypoint editor, survey grid, pre-flight validation); Live Operations + Overview (simulation engine, telemetry, RF/AI-camera detections, emergency commands with confirmation, scripted and manual LTE-drop offline-recovery scenario).
Not yet built (placeholder routes): RF Intelligence, Mission History/Replay, Reports/exports, Geofence management, System Health, Settings, service worker, circular-boundary tool, location search.

## Live simulation notes
- Start a demo mission from Live Operations (uses the demo survey route, or your planned mission once it is validated AND submitted).
- One controlled 2 Hz interval drives the simulation (`useSimLoop`); speed 1x/4x/8x/16x; clock can be paused/resumed/reset.
- Offline recovery: at ~35% of the route the LTE link drops; telemetry is buffered onboard (shown as stale); at ~55% it is restored, buffered records are merged chronologically by sequence ID, duplicate re-sent records are discarded, and the queue drains to 0. Recovered segments render dashed amber.
- Emergency commands (Pause/Loiter, Return to Launch, Abort) require confirmation, are commander-only, are rejected while the link is lost, and change SIMULATED state only.

## Run
    npm install
    npm run dev        # http://localhost:5173
    npm run build      # typecheck + production build
    npm test           # Vitest
Login: any operator name, any password, any 6-digit code (all simulated).

## Structure
    src/app            App + routing
    src/components     layout (Sidebar, Shell), forms (NumField)
    src/features       authentication, mission-planning, live-operations (simEngine, offlineSync, map), dashboard, placeholders
    src/components     also modals (ConfirmDialog)
    src/services       permissions model, storage (IndexedDB draft + localStorage prefs, schema-validated)
    src/store          Zustand: authStore, missionStore (all mutations permission-checked)
    src/data           mock geofences / hotspots / demo polygons
    src/styles         tokens.css, global.css

## Dependencies
react, react-router-dom (routing), leaflet + react-leaflet (maps), zustand (state), lucide-react (icons). Dev: vite, typescript, vitest, testing-library.

## Mock data
`src/data/mock.ts`: demo authorized zone and restricted circle R-02 near Area 43, Lilongwe, plus two historical RF hotspots (denser waypoints). These are NOT official MACRA / Civil Aviation boundaries. Battery model: 22 min endurance, 25% RTL reserve (demo only).

## Reset demo data
Mission Planning panel, "Reset demo data" (clears IndexedDB draft and localStorage prefs).

## Limitations
- Simulated auth; role checks are UI-only. Production must enforce authorization on a backend.
- Browser validation is advisory, not flight authorization.
- Map tiles (OSM, Esri) need internet; they are not cached.

## Production security requirements (not implemented here)
HTTPS, real authentication and session management, backend authorization and server-side mission validation, Content Security Policy and security headers, rate limiting, audit logging, secure telemetry transport.
