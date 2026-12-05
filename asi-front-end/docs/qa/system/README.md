# Whole-system run: console + backend + aircraft agent + PX4 SIH

These screenshots show the real console driving the real backend. The aircraft agent is connected to the **PX4 SIH
simulator**, and everything was started with one command: `./run-system.sh --execute-commands`. This was a
simulation run only. No aircraft hardware or Raspberry Pi was used, and none of this shows production readiness.

Every step goes through the browser UI, with one exception: the takeoff. A simulator "safety pilot" harness
(`px4_pilot.py`) performs it on PX4's ground-station port, because the console has no takeoff command. Command
results come from the aircraft: the console shows *Confirmed by aircraft* only after the agent reports PX4's result.

The geofence used for the flight (`sih-sim-area-01`) is a **labelled simulation zone** around the simulator's home
position in Zurich. It is not a real airspace authorisation. The Malawi district boundaries (21–23) are
*reference* zones: they are shown for orientation and never authorise or restrict a mission.

| # | Screenshot | What it shows |
|---|---|---|
| 01 | sign-in | Operator sign-in (password + TOTP) |
| 02 | aircraft-connected | `asi-drone-001` heartbeat from the agent: connected, mode, GPS fix |
| 03 | overview-live-aircraft | Overview with the live aircraft |
| 04 | geofence-simulation-area | The simulation zone saved through Airspace & Geofences |
| 05 | planning-route-drawn | Survey area and 6-waypoint route drawn in the planner |
| 06 | planning-validated | Backend validation passed (configuration, airspace, signature) |
| 07 | planning-submit-confirm | Submit confirmation |
| 08 | planning-assigned | Signed mission assigned to `asi-drone-001` |
| 09 | live-mission-loaded | Live Operations: the agent has collected the signed mission |
| 10 | live-airborne | Aircraft airborne (simulator) |
| 11–13 | command-hold-* | Hold position: confirmation dialog → sent → **Confirmed by aircraft** |
| 14–15 | command-rtl-confirmed, command-history-lifecycle | Return to launch confirmed by aircraft; command lifecycle (Queued → Delivered → Confirmed) |
| 16–17 | events-commands, events-audit-log | Command records and the append-only audit log |
| 18 | system-health | Backend, database, stream and aircraft health |
| 19 | flight-replay | Recorded flight track |
| 20 | aircraft-after-flight | Aircraft landed and still connected |
| 21 | geofences-malawi-reference-boundaries | The 41 Malawi district/city reference boundaries |
| 22–23 | planning-map-malawi-districts, -lilongwe-districts | District outlines on the planning map (basemap tiles did not load at this zoom in headless Firefox) |
| 24 | live-map-after-flight | Live map after the flight |

Reproduce it: start the system with `./run-system.sh --execute-commands`. Then, in this folder, run
`npm i puppeteer-core` and `node system-capture.mjs`. The script reads operator credentials from the backend
`.env` and never prints them. Output from the run: `system-capture.txt`.
