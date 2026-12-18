# Testing ASI: mission planning and live operations

This guide walks through a full manual test on your own machine:

- plan a mission;
- have the backend validate, sign and assign it;
- fly it on the PX4 simulator;
- control the aircraft from Live Operations.

Everything runs locally. The aircraft is the **PX4 SIH simulator**, not real hardware.

> Passing these steps shows the parts work together in simulation. It does not show the system is ready for real
> flights.

---

## 1. Before you start (once)

You need all of the following. `README.md` → *Running the system* explains each one.

- PostgreSQL running on `localhost:5432` with the `asi` database.
- `asi-backend/asi-backend/.env` filled in. It needs operator accounts (`ASI_AUTH_OPERATORS_0_*` for the commander and `ASI_AUTH_OPERATORS_1_*` for the analyst) and an aircraft (`ASI_DEVICE_0_ID`, `ASI_DEVICE_0_HMAC_KEY_BASE64`).
- Java 21: set `JAVA_HOME` or have `java` on your PATH.
- Run `npm install` in `asi-front-end`.
- Docker, for the PX4 simulator.
- The aircraft agent virtualenv at `asi-aircraft-agent/.venv`.

## 2. Start everything

From the repository root:

```bash
./run-system.sh --execute-commands --seed-malawi
```

This starts the PX4 simulator, the backend (`:8080`), the console (`:5173`) and the aircraft agent.

- **`--execute-commands`:** the aircraft really carries out Hold, Return to launch and Abort. Without it, commands are verified but not executed.
- **`--seed-malawi`:** loads the Malawi district outlines for the maps. It is optional, adds about 1.5 minutes, and only needs to run once.

Wait until the script prints **"ASI is running"**. Leave that terminal open; Ctrl+C stops everything.

## 3. Sign in

Open <http://127.0.0.1:5173>.

- **Username and password:** `ASI_AUTH_OPERATORS_0_USERNAME` / `ASI_AUTH_OPERATORS_0_PASSWORD` from the backend `.env`. This is the commander.
- **6-digit code:** add `ASI_AUTH_OPERATORS_0_TOTP_SECRET` to an authenticator app. Or print the current code without showing the secret:

  ```bash
  python3 - <<'EOF'
  import base64, hmac, hashlib, struct, time
  env = dict(l.split("=", 1) for l in open("asi-backend/asi-backend/.env").read().splitlines() if "=" in l and not l.startswith("#"))
  s = env["ASI_AUTH_OPERATORS_0_TOTP_SECRET"].strip().upper().rstrip("=")
  key = base64.b32decode(s + "=" * (-len(s) % 8))
  d = hmac.new(key, struct.pack(">Q", int(time.time() // 30)), hashlib.sha1).digest()
  o = d[-1] & 15
  print(f"{(struct.unpack('>I', d[o:o+4])[0] & 0x7fffffff) % 1000000:06d}")
  EOF
  ```

  Codes change every 30 seconds, and each code can be used only once.

Sessions last 10 minutes; the time left is shown in the header. If you're signed out, sign in again. Your
missions are kept.

**Check:**
- **Aircraft** lists `asi-drone-001` as **Connected**, with a flight mode and GPS fix.
- **System Health** shows all services up.

---

## 4. Important: where you can fly

The backend approves a mission only if **every waypoint and every corner of the survey area** lies inside an
**authorised** zone. Out of the box, the only authorised zone is:

| Zone | Area | What it is |
|---|---|---|
| `sih-sim-area-01` | Around **47.3977, 8.5456** (Zurich), about 2.6 × 2.7 km | The simulator's test area. The simulated aircraft starts here. Not a real authorisation. |

The **Malawi district outlines** (purple dashed lines) are *reference only*. They help you find your way on the
map, but they never approve a flight. A mission drawn in Lilongwe therefore fails with **"Failed: Authorized
airspace"**. See section 9 to plan in Malawi.

> If `sih-sim-area-01` is missing (a fresh database), add it under **Airspace & Geofences**:
> - Zone ID `sih-sim-area-01`, type **Authorised**, shape **Polygon**, ceiling `120`.
> - Points:
>   ```
>   47.3857, 8.5276
>   47.4097, 8.5276
>   47.4097, 8.5636
>   47.3857, 8.5636
>   ```
> - Authority `ASI simulation (not a real authorisation)`, version `sim-1`.

---

## 5. Test mission planning

Open **Mission Planning**.

1. **Start clean.** If an old draft is on the map, undo it or reload the page.
2. **Go to the simulator area.** Type `47.3977, 8.5456` in the map search box and click **Search**. The green rectangle edge is the authorised zone.
3. **Draw the survey area.** Click **Survey area**, click 4 corners well inside the green zone, then click **Finish area**.
4. **Create the route**, either way:
   - Click **Route**, click 4–6 points inside the survey area, then click **Select**; or
   - Click **Generate grid**. Keep the area small, or raise *Line spacing* to 80–100 m, so you get roughly 10–20 waypoints rather than 80.
5. **Edit a waypoint (optional).** With **Select** active, click a waypoint to change its altitude or speed, or drag it to move it. Altitude must stay between 10 and 120 m.
6. **Validate.** Click **Validate mission**. Expected results:
   - ✓ Passed: Mission configuration
   - ✓ Passed: Authorized airspace
   - ✓ Passed: Mission signature
   - ! Warning: Aircraft endurance, and ! Warning: Return-to-launch reserve. These are expected; they are not evaluated yet.
7. **Submit.** Click **Submit mission** and confirm. The backend signs the mission.
8. **Assign.** Under **Assign to aircraft**, type `asi-drone-001`, click **Assign**, then confirm. The planner shows **"Assigned to asi-drone-001"**.

**Things to try that should fail:**

| Try | Expected result |
|---|---|
| Put a waypoint outside the green zone | "Failed: Authorized airspace", with the affected waypoints listed (WP3, …) |
| Set a waypoint altitude above 120 m | Altitude error, or an airspace failure above the zone ceiling |
| Validate with only a route and no survey area | The planner stops and says what is missing |
| Sign in as the analyst (operator 1) | Planning controls are read-only |

---

## 6. Test live operations

Open **Live Operations**. Keep the toggle at the top right on **Live data**; **Training simulation** shows sample
data only.

1. In **Missions**, click your mission. Within a few seconds the aircraft agent collects the signed mission. You should see:
   - the aircraft marker on the map;
   - the planned route drawn as a dotted line;
   - **CONNECTED** and **LIVE** in the header strip.
2. **Take off.** The console deliberately has no takeoff button. In a **second terminal**, use the simulator test script:

   ```bash
   asi-aircraft-agent/.venv/bin/python asi-front-end/docs/qa/system/px4_pilot.py takeoff
   ```

   It prints `airborne alt …`. In the console, the altitude rises and the track is drawn.
3. **Hold position.** Click **Hold position**, then **Send hold position**. In *Recent commands* it should go **Queued → Delivered → Confirmed by aircraft**. The console never shows success until the aircraft confirms it.
4. **Return to launch.** Click **Return to launch**, then **Send return to launch**. Wait for **Confirmed by aircraft**. The aircraft flies home and lands. To wait for the landing from the terminal:

   ```bash
   asi-aircraft-agent/.venv/bin/python asi-front-end/docs/qa/system/px4_pilot.py wait_landed
   ```

5. **Optional tests:**
   - **Abort mission:** stops the mission on the aircraft.
   - **Cancel mission…:** withdraws the signed mission. It asks you to confirm, and the result shows the status the backend stored.
   - **Map buttons:** toggle Aircraft, Planned route, Geofences, Flight paths and Detections, and try Center selected, Fit mission and Fit aircraft.

If you started the system **without** `--execute-commands`, commands reach the aircraft and are verified, but are
not carried out. They will not show "Confirmed by aircraft".

---

## 7. Check the records

| Page | What to check |
|---|---|
| **Events** | *Commands* tab lists Hold and RTL with their outcomes. The *Audit log* shows sign-in, mission draft created, mission assigned and command queued, each with operator and correlation ID |
| **Flight Replay** | Select the mission and play back the recorded track |
| **Aircraft** | `asi-drone-001` is still connected after landing; battery and mode update |
| **Reports** | Export the mission report (PDF/CSV/JSON) |
| **Detections** | Empty unless the aircraft reported RF detections. The simulator does not invent any |

---

## 8. Test the analyst role

Sign out. Then sign in with operator 1 (`ASI_AUTH_OPERATORS_1_*`; the code snippet above works with `_1_` instead
of `_0_`).

- The analyst can **see** all missions, live operations, detections and reports.
- The analyst **cannot** plan, submit, assign, send commands or edit geofences. Those controls are hidden or disabled.
- The analyst can **mark detections as reviewed**.

---

## 9. Planning in Malawi (e.g. Lilongwe)

To make a Lilongwe mission pass validation, add a **test** authorised zone around it under **Airspace & Geofences**:

- Zone ID `lilongwe-test-01`, type **Authorised**, shape **Polygon**, ceiling `120`.
- Points, for example around Area 47 / Ufulu Road:
  ```
  -13.905, 33.795
  -13.905, 33.815
  -13.925, 33.815
  -13.925, 33.795
  ```
- Issuing authority `Local test (not a real authorisation)`, version `test-1`.

Then plan inside that box as in section 5. Validation, submission and assignment will pass.

**Limitation:** the simulated aircraft still starts in Zurich, so it cannot fly a Lilongwe mission in Live
Operations. To fly in Lilongwe, the simulator must start there: PX4 SIH supports `PX4_HOME_LAT`, `PX4_HOME_LON`
and `PX4_HOME_ALT`, but `run-system.sh` does not offer this yet. Remove the test zone afterwards: **Deactivate** it.

---

## 10. Automated tests

```bash
(cd asi-front-end && npm run typecheck && npm test)                         # 72 tests
(cd asi-backend/asi-backend && ./mvnw test)                                  # 48 tests, in-memory H2 database
(cd asi-aircraft-agent && source .venv/bin/activate && pytest tests/unit)    # agent unit tests
```

The end-to-end browser run that produced the screenshots in `asi-front-end/docs/qa/system/` is repeatable. With the
system running, in that folder:

```bash
npm i puppeteer-core
node system-capture.mjs
```

---

## 11. Troubleshooting

| Problem | Cause and fix |
|---|---|
| **Failed: Authorized airspace** | Some waypoint or survey corner is outside every authorised zone; the failing waypoints are listed. Plan inside `sih-sim-area-01` (section 4) or add a test zone (section 9). Malawi districts don't count: they are reference only |
| **Submit mission stays disabled** | Validation hasn't passed yet. Fix the failed checks and validate again |
| **"No authoritative active geofence dataset is configured"** | No authorised zone exists. Add `sih-sim-area-01` (section 4) |
| **Mission signature failed** | Backend signing keys are missing from `.env` |
| **Aircraft shows Unavailable / stale** | The agent or PX4 isn't running. Check `.run-logs/agent.log` and `docker logs asi-px4-sih-test` |
| **Mission never loads on the aircraft** | It must be **submitted and assigned** to `asi-drone-001`. The agent checks for missions every few seconds |
| **Commands stay at Delivered** | The system was started without `--execute-commands`, or the aircraft is on the ground for a command that needs flight. Take off first |
| **Signed out unexpectedly** | Sessions last 10 minutes. Sign in again |
| **"Port 8080/5173 is already in use"** | Something is still running. Stop it, or stop the earlier `run-system.sh` with Ctrl+C |
| **Docker: container name already in use** | A previous simulator container is still being removed. Wait a few seconds, or run `docker rm -f asi-px4-sih-test` |
| **Grey map background** | Map tiles failed to load (offline or blocked). Planning and tracking still work |
| **Logs** | `.run-logs/backend.log`, `frontend.log`, `agent.log`, `seed-malawi.log` |

## 12. Stopping

Press Ctrl+C in the `run-system.sh` terminal. That stops the console, backend, agent and the simulator (if the script
started it). Your data stays in PostgreSQL.
