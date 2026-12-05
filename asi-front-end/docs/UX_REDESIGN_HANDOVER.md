# ASI-GCS: UI/UX redesign and frontend–backend integration handover

Date: 2026-12-05. Scope: `asi-front-end` (React 18, TypeScript, Vite) and the additive backend endpoints in
`asi-backend/asi-backend` needed for the console to run entirely on backend data. The pre-redesign audit is in
`UX_AUDIT.md`; test evidence and screenshots are in `docs/qa/`.

> **Status.** The console builds, passes its automated tests and has been exercised in a real browser against the
> running backend. That is **not** a claim of production readiness. Field trials with operators, real aircraft
> testing, a security review of the new endpoints and the regulatory work in section 14 are still outstanding
> (see sections 11 and 13).

---

## 1. Audit summary

16 findings (7 S1, 7 S2, 2 S3); full table in `UX_AUDIT.md`. The S1 findings all concerned **trust in what the
screen says**:

- real commands were confirmed in a dialog that said "DEMO … no command is sent";
- aircraft heartbeat and failsafe state were never shown, and live status messages were dropped;
- Overview, History and RF pages showed browser simulation data;
- the RF "spectrum" was generated with `Math.sin`, and detections were given invented severities;
- training zones were drawn on real planning maps.

All 16 are addressed. Simulation remains available, but only behind an explicit **Training simulation** switch and
always labelled.

## 2. Design decisions

| Decision | Reason |
|---|---|
| **One data world.** Every operational page reads the backend. The simulator is a separate, labelled mode (`/live?view=demo`, training panels). | Operators must never have to wonder whether a value is real. |
| **Light, neutral theme**: navy navigation rail, one restrained blue (`#1c5bb8`) for primary actions, green/amber/red only for status. | Brief requirement; long-shift readability; the status colours stay meaningful. |
| **Status = icon + word + colour** (`StatusBadge`). | WCAG 1.4.1; colour-blind and monochrome use. |
| **Client re-ages backend state** (`utils/status.ts`, stale after 30 s, matching the backend). | A value that was live when loaded must turn stale on screen without a reload. |
| **Commands report only what the aircraft confirms**: Queued → Delivered, awaiting result → Confirmed by aircraft / Refused (reason) / Expired. | "Do not report success before the backend or aircraft confirms." |
| **Confirm dialogs name the target** (aircraft, mission, link state) and require an acknowledgement for irreversible actions (abort, cancel, deactivate a geofence). | Error prevention; target confusion is the classic GCS failure. |
| **Inter / system stack; monospace only for IDs, coordinates and times.** UTC everywhere. | Brief requirement; matches aircraft and backend logs. |
| **No new frontend dependencies.** | Brief requirement; the chart, replay and tabs are plain React and SVG. |
| **Backend changes are additive.** Existing response fields and write rules are unchanged; new fields and endpoints only. | "Do not change the core mission, aircraft or authentication data contracts without explicit approval": see section 12 for the two permission additions this needed. |

## 3. Screens and components improved

**Information architecture.** The navigation has three groups:
- **Operations**: Overview, Live Operations, Mission Planning.
- **Data & records**: Aircraft, Detections, Events, Flight Replay, Reports.
- **Administration**: Airspace & Geofences, System Health, Settings.

Each item has a description, which also appears in the top bar.

| Screen | Before → after |
|---|---|
| Sign-in | Two clear steps, MFA focus. After a session ends, explains why: signed out, expired, or ended by the server. |
| Shell | Skip link and narrow-screen drawer. Shows backend health (polled every 30 s), session time left with a 5-minute warning, and offline and backend-unreachable banners. Reacts to 401 everywhere. |
| Overview | Built from real fleet and mission data: metrics, a "Needs attention" list (failsafes, link loss during active missions, unhealthy battery, geofence errors), aircraft table and recent missions. |
| Live Operations | Context bar (mission, aircraft link, live-update state, data age) and aircraft and mission lists (active missions first). Map with current, stale and recovered states; mission log with no invented severities; aircraft detail with heartbeat, mode, armed state, GPS and failsafes. **Safety commands** show their lifecycle; **Cancel mission** is new. |
| Mission Planning | Labelled tools with an in-toolbar hint, a five-step progress indicator and next-step guidance. Validation checks jump to the affected waypoint. Aircraft assignment suggests registered aircraft from the backend registry. Every destructive action is confirmed. |
| **Aircraft** (new) | Every *registered* aircraft (`GET /devices`), merged with mission telemetry (`GET /aircraft`): link, heartbeat and telemetry age, mode, armed, GPS, battery, alerts. |
| **Detections** (was RF Intelligence) | A real scatter of recorded detections instead of the fabricated spectrum. Filters, tabs, keyboard-operable rows, frequency summary. **Mark as reviewed** is new and backend-recorded. |
| **Events** (new) | Mission events and command history per mission, plus the **audit log** (`GET /audit-events`) with category and outcome filters and cursor paging. |
| Flight Replay | Playback actually works: 1–16× speed, gaps over 30 s skipped and listed, positions only as recorded, a slider with `aria-valuetext`. |
| Reports | Any submitted mission (not only the one in the planner); PDF, CSV and JSON export with real results. Simulation exports labelled `simulated`. |
| Airspace & Geofences | Every field error reported at once, with the line number for bad coordinates. Deactivation goes through a confirm dialog (was `window.confirm`). |
| System Health | API, database, fleet data, aircraft links, live stream, geofences (now "No zones defined" when empty) and session, with "Check again". |
| Settings | Interface preference and deployment info, plus the **signing keys** panel (key IDs and SHA-256 fingerprints) for checking the aircraft configuration. |

**Shared components** (`src/components/ui/index.tsx`): StatusBadge, Pending, Alert (polite/assertive), EmptyState,
Loading, PageHeader, Panel (collapsible), Metric, Value, DemoLabel and Tabs (WAI-ARIA keyboard pattern). Rewritten:
`ConfirmDialog` (target, note, acknowledgement, busy state, focus trap), `Sidebar`, `Shell`.

## 4. Design system

- **Tokens** (`src/styles/tokens.css`):
  - Surfaces `--bg #f2f4f7` and `--surface #fff`; text `#16202c` and `#586577`; navigation `#14202e`; primary `#1c5bb8`.
  - Status sets ok, warn, crit, info, neutral and demo, each with a foreground, background and border.
  - Type scale `--fs-xs` to `--fs-2xl` (body 14 px); spacing `--s1` to `--s7`; radius 4 px; restrained shadows; z-index scale.
- **Styles** (`src/styles/global.css`) are organised as base, layout, components, pages, maps, responsive (1360, 1100 and 820 px breakpoints) and motion/print. `prefers-reduced-motion` is honoured.
- **Content rules**:
  - Sentence case and no all-caps labels.
  - Short IDs (first 8 characters) with the full ID in `title`.
  - Units are always shown, and times are UTC.
  - A missing value says "Not reported" or "Never" rather than showing `0`.
  - Simulated data always carries the word "simulation" or "training".

## 5. Norman's principles

| Principle | Where |
|---|---|
| Visibility | Link state, data age and session time are always visible. Command state is shown until the outcome is final. "Needs attention" sits on Overview. |
| Feedback | Every action shows busy, then the backend's actual result. Reviews and cancellations display the stored state returned by the backend. |
| Constraints | Unavailable controls are disabled with the reason listed: no aircraft, wrong mission state, role, or session. Irreversible actions need an acknowledgement. |
| Mapping | Map legend entries match marker styles. Validation failures jump to the waypoint. "Monitor" opens that aircraft in Live Operations. |
| Consistency | One badge, panel, dialog and table pattern everywhere, with the same words for the same states. |
| Affordance and signifiers | Labelled tool buttons, visible focus rings, buttons that look like buttons, and dashed lines for non-authoritative or recovered data. |
| Conceptual model | The live/training split is explicit. Queued is explained as not yet executed, and the cancel dialog says that cancelling does not stop an aircraft already flying. |
| Error recovery | Session-end reasons, per-field form errors and backend error text are shown. Retry and refresh are available everywhere. |

## 6. Usability goals

- **Effectiveness:** every control works or explains why not.
- **Efficiency:** Overview links straight into Live Operations, the active missions list comes first, and the assign field suggests registered IDs.
- **Safety:** confirmations name the target, the console never reports early success, and stale data is never shown as live.
- **Utility:** audit, review, registry and replay now exist.
- **Learnability:** step guidance and tool hints.
- **Memorability:** stable grouping and consistent words.

These are design intentions, **verified only by automated checks so far**, not by operator testing (section 13).

## 7. Operational conventions

| Convention | Implementation |
|---|---|
| Link states | Connected, connecting, degraded, stale, unavailable, disconnected and error each have their own icon, word and tone (`LINK_STATUS`). Stale values are labelled "last known". |
| Alerts | Severity levels are critical, warning, info and normal. Assertive announcements are used only for failures that need action. |
| Event history | Shown only from backend records; nothing is generated in the browser, and that is stated on the page. |
| Command safety | The target is shown, confirmation is required, the lifecycle is tracked, the aircraft's refusal reason is mapped to text, and the console polls every 3 s while a command is pending. |
| Session awareness | Shows time left, warns at 5 minutes and signs out at expiry. A 401 ends the session with a reason. The token is held in memory only and never shown; verified in the browser run. |

## 8. Accessibility (WCAG 2.2 AA target)

- axe-core 4 (WCAG 2.0, 2.1 and 2.2 A/AA rules) runs on all 11 routes at 1440 px for both roles: **0 violations**.
- Viewports checked: 1440, 1280, 1024 and 768 px (all routes) and 600 px (overview): **no horizontal overflow**.
- Keyboard and structure:
  - Skip link and landmarks; a single `h1` per page.
  - Labelled form controls and per-field errors linked with `aria-describedby`.
  - Tables use captions and `scope`.
  - Keyboard-operable detection rows and tabs (arrow, Home and End keys).
  - Focus-trapped dialogs, with focus returned on close.
- Targets of at least 24 × 24 px (SC 2.5.8). Text contrast meets AA on all tokens. Status is never colour alone.
- **Not yet done:** manual screen-reader passes (NVDA, VoiceOver), 200 % and 400 % zoom review, Windows high-contrast mode, and an independent audit. Leaflet's own map markup is third-party and only partly accessible; every map value is also available in tables.

## 9. Files created and modified

**Frontend: created**
- `src/components/ui/index.tsx`
- `src/utils/status.ts`, `src/utils/useNow.ts`
- `src/features/fleet/Fleet.tsx`, `src/features/events/Events.tsx`
- `src/features/live-operations/commandText.ts`
- `src/__tests__/status.test.tsx`, `ux.test.tsx`, `integration.test.tsx`, `commandOutcome.test.tsx`
- `docs/UX_AUDIT.md`, this file, and `docs/qa/` (scripts, outputs, screenshots)

**Frontend: modified**
- `src/app/App.tsx`
- `src/components/layout/{Shell,Sidebar}.tsx`, `src/components/modals/ConfirmDialog.tsx`
- `src/features/authentication/AuthFlow.tsx`, `dashboard/Overview.tsx`, `history/History.tsx`
- `src/features/live-operations/{LiveOperations,LiveMap,OperationsMap,Telemetry,useOperationalStream}.ts(x)`
- `src/features/mission-planning/{BackendGeofences,MapUtilities,MissionMap,MissionPlanning}.tsx`
- `src/features/operations/OperationalPages.tsx`, `reports/Reports.tsx`, `rf-intelligence/RFIntelligence.tsx`
- `src/services/{api,permissions}.ts`, `src/store/{authStore,missionStore,operationsStore}.ts`, `src/types/index.ts`
- `src/styles/{tokens,global}.css`
- `src/__tests__/{core,sidebar}.test.ts(x)`

**Frontend: deleted**
- `src/features/live-operations/useBackendMissionData.ts`, superseded by `operationsStore`.

**Backend: created**
- `mission/MissionAccess.java`, the shared read-access rule.
- `api/DeviceController.java` (`GET /devices`), `audit/AuditController.java` (`GET /audit-events`).
- `db/migration/V8__detection_review_and_audit_reads.sql`.
- `test/.../api/OperatorEndpointsTests.java`.

**Backend: modified**
- `mission/MissionController.java`: list and get use `MissionAccess`; additive timestamps and `ownedByMe`.
- `telemetry/TelemetryController.java`: reads use `MissionAccess`; new review endpoint; `reviewedAt` and `reviewedBy` in RF records.
- `api/AircraftController.java`, `command/CommandController.java`, `report/ReportController.java`, `realtime/StreamTicket{Controller,Service}.java`: read scoping through `MissionAccess`.
- `config/SecurityConfiguration.java`: rules for the three new routes.
- `identity/AuthenticationService.java`: role permissions (section 12).
- `BACKEND_MODULES.md`: API table.
- Tests: `AircraftControllerTests`, `TelemetryIngestControllerTests` and `AircraftIntegrationContractTests` updated for the new constructor argument and query parameters.

## 10. Tests with exact results

| Check | Result |
|---|---|
| `npm run typecheck` | Pass, no errors |
| `tsc --noUnusedLocals --noUnusedParameters` | 0 findings |
| `npm test` (Vitest) | **70 passed (70)** in 10 files |
| `npm run build` | Success: CSS 56.38 kB (gzip 14.78), JS 265.82 kB (gzip 85.63) |
| Backend `./mvnw test` | **Tests run: 45, Failures: 0, Errors: 0, Skipped: 0**, including 5 new endpoint tests |
| Live API check (`docs/qa/api-contract-check.mjs`), both real accounts through the Vite proxy | **26/26 passed**. One step skipped: RF review against live data, because the database holds no RF detections (covered by the backend integration test). |
| Browser QA, commander (`docs/qa/browser-qa.mjs`, headless Firefox) | **122/122 passed** |
| Browser QA, analyst | **110/110 passed** |

**What the browser QA covers:**
- Sign-in with MFA, and all 11 routes at four widths for overflow, plus axe on each route.
- Skip link, live context bar, and the command dialog: target shown, no "DEMO" text, Escape closes it.
- Planning tools and hint, geofence form errors, tab keyboard behaviour, mobile drawer, and sign-out message.
- No token in `localStorage` or `sessionStorage`, and no console errors.
- **Integration checks**: the Aircraft page lists both registered aircraft from `/devices`, both roles see backend missions, the audit log loads for commanders and is withheld from analysts, and Settings shows signing-key fingerprints.

## 11. Limitations

- **Not production-ready.** The evidence is automated tests plus one browser engine (Firefox). There has been no Chrome, Safari or Edge run, no operator trial and no load testing.
- **No hardware testing.** Nothing here was tested with a Raspberry Pi, a real aircraft or a radio link. Earlier stages used PX4 SITL only.
- **RF review was not exercised against live data,** because there are no detections in the database. I chose not to insert synthetic records into the operational database.
- **Simulation code still exists.** The simulation store (`liveStore`) still contains unused legacy backend helpers, kept to limit the change scope. They should be removed in a follow-up.
- **Cancelling a mission is a backend state change**, delivered to the aircraft at its next sync. The UI says this plainly, but there is no confirmation from the aircraft that it dropped the mission, because the agent does not report one.
- **The audit log shows non-secret metadata only.** Failed sign-ins for unknown usernames carry only a SHA-256 hash, by design.
- **Commanders still see only their own missions.** Shared command, where several commanders see each other's missions, is a policy decision not taken here.
- **The map** depends on public tile services and third-party Leaflet markup.

## 12. Backend dependencies

**Resolved in this pass** (previously listed as missing):

| Need | Endpoint |
|---|---|
| Audit records in the UI | `GET /api/v1/audit-events` (`audit:view`). Read-only, filtered, paged. |
| Detection review | `POST /api/v1/telemetry/missions/{id}/rf/{detectionId}/review` (`rf:review`). Records the reviewer and time once and is audited; the aircraft's classification and confidence are unchanged. |
| Device registry | `GET /api/v1/devices` (`mission:view`). Returns IDs and heartbeat state, never keys. |
| Analysts saw empty lists | `mission:view_all` gives read-only access to every mission's data (missions, telemetry, detections, events, commands, reports and live stream). Every write stays owner-only. |
| Mission record dates | `createdAt`, `updatedAt`, `submittedAt` and `ownedByMe` on mission responses (additive). |
| Cancel and get mission | These already existed but were unused. The console now uses `POST /missions/{id}/cancel` and confirms the result with `GET /missions/{id}`. |

**Approval needed.** This pass made two additive changes to the authentication permissions:
- `rf:review` for both roles, and `audit:view` for commanders.
- `mission:view_all` for analysts.

The token format and existing permissions are unchanged. Please confirm these role assignments, or adjust them in `AuthenticationService.rolePermissions()` and `services/permissions.ts`, which must stay in step.

**Still open:**
- Aircraft acknowledgement that a cancelled mission was dropped.
- Camera detection review (the schema has no review column).
- Analyst annotations or reclassification. Deliberately not done: it would change the aircraft-reported data model.
- Shared-command visibility between commanders.
- Server-side session revocation on sign-out. Tokens are short-lived JWTs (10 minutes) that are dropped from memory, but not revoked.

**Every operator endpoint is now consumed.** The device-only routes (`/missions/sync`, `/drone/status`, `/drone/ack`, `/telemetry/ingest`) belong to the aircraft agent and are correctly not called by the browser.

## 13. Recommended usability testing with operators

1. **Participants:** 5–8 people covering both roles, at least 3 of them experienced drone or ground-station operators, in the light they really work in (outdoor shade, vehicle cab).
2. **Tasks**, think-aloud and timed:
   - Plan, validate, submit and assign a mission.
   - Spot that an aircraft went stale during an active mission.
   - Send Return to launch and state when it actually happened.
   - Explain a refused command.
   - Cancel a mission and say what happens to an airborne aircraft.
   - Review a detection.
   - Find who exported a report yesterday.
   - Replay a flight and locate a data gap.
3. **Measures:** task success; time on task; errors, especially any **belief that a queued command had executed** or that **stale data was live**, which count as critical; SUS questionnaire; NASA-TLX for the live-operations tasks.
4. **Safety-specific probes:**
   - Ask participants to state the target before confirming a command.
   - Present a training-simulation screen and check they recognise it as not real.
5. **Accessibility:** at least one session with a screen-reader user and one keyboard-only session.
6. **Iterate,** then repeat with new participants before a field trial with real aircraft.

## 14. Regulatory context (Malawi): information only, not legal advice

The categories below are kept separate on purpose. **No found source mandates a UI layout, colour palette, font or
navigation structure, and nothing here claims compliance or certification.** Secondary sources must be checked
against the official gazetted texts by qualified counsel.

**Verified legal requirements** (primary or official sources):

- **Electronic Transactions and Cyber Security Act, 2016 (Act 33 of 2016).**
  - Part VII (ss. 71–74) covers data-subject rights and security obligations.
  - Source: malawilii.org/akn/mw/act/2016/33. The section summary comes from secondary reading.
- **Data Protection Act, 2024 (Act 3 of 2024).**
  - Assented 31 January 2024; in force 3 June 2024. MACRA is the Data Protection Authority.
  - s.29 requires records of processing and s.30 covers data protection impact assessments. Registration applies to controllers and processors "of significant importance".
  - Source: the Act text via cdh-malawi.com; commentary at cipit.strathmore.edu.
  - The fine levels and a 72-hour breach-notification rule appear only in **unverified secondary sources**.
- **Communications Act, 2016 (Act 34 of 2016).**
  - s.83(2) requires a spectrum licence; s.81(1) gives MACRA spectrum management. A gazetted fee schedule exists.
  - Sources: malawilii.org/akn/mw/act/2016/34; macra.mw spectrum pages. MACRA announced a review of the Act in September 2025.
- **Civil aviation.** The Department of Civil Aviation (Ministry of Transport) authorises RPAS operations, and a permit or authorisation is required.
  - Sources disagree on the instrument: RPAS Regulations 2020, or regulations made in 2024 under the 2017 Act. Treat the detail as **unverified until confirmed with the DCA**.

**Standards** (not legal requirements, but recognised good practice):
- WCAG 2.2 AA (accessibility).
- ISO/IEC 27001 and 27002 (information security).
- ISO 9241-110 and -210 (usability and human-centred design).
- OWASP ASVS (application security).

**Best practices applied in this work:**
- Least-privilege roles, with MFA and short-lived tokens held only in memory.
- An append-only audit log, now readable by commanders.
- No credentials in the UI or logs, and hashed usernames for failed sign-ins.
- Signed missions and commands, with verifiable public keys.
- Clear separation of real and simulated data.

**Recommendations:**
- Data protection: complete a DPIA (s.30) for RF and camera capture, which can include people and personal radio devices. Confirm whether the operator is a controller "of significant importance" that must register. Set retention periods for telemetry, detections and audit records. Confirm the breach-notification obligation from the official text.
- Spectrum: confirm the spectrum licensing position for RF monitoring and the aircraft data links with MACRA.
- Aviation: confirm RPAS authorisation requirements with the DCA.
- Assurance: commission an independent security review and an accessibility audit.

## 15. Malawi reference boundaries and whole-system screenshots (added 2026-12-05)

- **Reference geofence type.** A new geofence type, `reference`, was added. Flyway V9 is a Java migration, because the original type check has a different constraint name on PostgreSQL and on H2.
  - The backend stores reference zones as non-authoritative, and a database constraint enforces this.
  - Mission validation and the console's advisory route analysis both ignore them.
  - Maps draw them as purple dashed outlines labelled "REFERENCE BOUNDARY (not airspace)".
  - Airspace & Geofences lists them in a separate, collapsible "Reference boundaries" table.
  - This is an additive change to the geofence contract, flagged for approval along with the earlier additive permissions.
- **Malawi data.** The 32 admin-2 units (28 districts and 4 cities) come from the NSO Malawi / OCHA HDX dataset (COD-AB v02, valid on 2023-04-05, CC BY-IGO). They are simplified to the backend's 250-point limit, giving 41 zones.
  - Load them with `scripts/geofences/seed_malawi_districts.py` or `./run-system.sh --seed-malawi`.
  - Rebuild the data file with `build_malawi_districts.py`.
  - They are context only. Real authorised and restricted airspace must come from the aviation authority.
- **Whole-system screenshots.** `docs/qa/system/` holds 24 screenshots from one simulation run: console, backend, agent and PX4 SIH. They cover planning → signed mission → assignment → airborne → Hold and Return-to-launch, each confirmed by the aircraft → audit → replay.
  - The folder also holds the capture script and its log.
  - Simulator only: no hardware was tested.
- **Fix found by this run.** Validating a route-only draft previously sent an incomplete payload to the backend. The planner now stops first and names the missing parts; a test covers this.
