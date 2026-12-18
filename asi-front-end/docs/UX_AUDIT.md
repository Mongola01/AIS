# ASI-GCS frontend: UX audit (before redesign)

Date: 2026-12-05. Scope: `asi-front-end` as it stood after Stage 7, reviewed against Norman's design
principles, Nielsen's usability goals, WCAG 2.2 AA and ground-control operating conventions. The
redesign that addresses these findings is described in `UX_REDESIGN_HANDOVER.md`.

Severity: **S1** could mislead an operator about aircraft state or a command, **S2** blocks or slows a task,
**S3** polish or consistency.

## Findings

| # | Sev | Area | Finding |
|---|---|---|---|
| 1 | S1 | Commands | The confirmation dialog for **real backend commands** said "DEMO: this changes the simulated mission state only. No command is sent to any aircraft." (hard-coded in `ConfirmDialog`). |
| 2 | S1 | Live status | Aircraft liveness used only telemetry age; the backend heartbeat state (`connectionState`, `heartbeatAt`), flight mode, armed state, GPS fix, battery health and failsafe flags were returned by `/aircraft` but never shown. |
| 3 | S1 | Live status | Backend `aircraftStatus` stream messages carry no `missionId`, and the stream handler discarded every message without one, so link-loss and failsafe changes never reached the screen live. |
| 4 | S1 | Data integrity | Overview, Mission History and RF Intelligence read the browser **simulation** store, not the backend fleet. A permanent "Demo / simulated" chip appeared even when real data was shown, which trained users to ignore the label. |
| 5 | S1 | Data integrity | RF Intelligence drew a "spectrum" from `Math.sin` plus invented peaks, in backend mode too. That is fabricated signal analysis. |
| 6 | S1 | Data integrity | The Live Operations event log gave every RF and camera detection a "warning" severity that the backend never assigned. |
| 7 | S1 | Planning | The planning map always drew simulated training zones (restricted zone R-02, hotspots) next to real geofences, and was badged "SCHEMATIC DEMO" during real planning. |
| 8 | S2 | Session | `expiresIn` was ignored: there was no expiry warning, no handling of 401 responses and no explanation after a session ended. "Sign out" on System Health reloaded the page. |
| 9 | S2 | Inert controls | Replay "Play" toggled a label but nothing played, and the replay speed selector had no effect. |
| 10 | S2 | Discoverability | Planning tools were icon-only, there was no instruction for the active tool, validation failures did not link to the affected waypoint, and "assign aircraft" was a bare text field with no format help. |
| 11 | S2 | Error prevention | Submit, assign, clear mission, reset drafts and geofence deactivation ran without confirmation, or with `window.confirm`. The geofence form reported only the first error, in generic terms. |
| 12 | S2 | Information architecture | No Aircraft (fleet) or Events pages; command history was visible only as three lines inside Live Operations; reports could only target the mission currently open in planning. |
| 13 | S2 | Accessibility | RF table rows were selectable by mouse only; status relied on coloured dots; there was no skip link, several `aria-label`s sat on generic `div`s, and the dark theme used low-contrast cyan-on-navy text. |
| 14 | S2 | Responsive | Fixed three-column layouts overflowed below about 1100 px, and there was no navigation for narrow screens. |
| 15 | S3 | Consistency | Mixed brand names (ASI-AIHS, ASI-GCS), upper-case labels ("WEBSOCKET CONNECTED"), raw UUIDs as primary labels, about 540 lines of stacked CSS overrides and no tokens for spacing or status colour. |
| 16 | S3 | Visual tone | Dark sci-fi palette with cyan glow accents, which the brief asks to replace with restrained, neutral styling. |

## What already worked and was kept

- Backend-authoritative validation, signing and command queueing, with honest "queued is not executed"
  wording in places.
- Focus-trapped confirmation dialog with Cancel as the default focus, and a required acknowledgement for abort.
- Telemetry merge and de-duplication, recovered-track styling, place search and the "Show my location"
  map utilities, and draft persistence.
- The role-based permission model (`services/permissions.ts`) and the backend contracts.
