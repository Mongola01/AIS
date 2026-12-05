# ASI Aircraft Information System

This repository contains three services that work together:

| Service | Folder | Default address |
|---|---|---|
| Ground control console (React + Vite) | `asi-front-end` | http://127.0.0.1:5173 |
| Backend API (Spring Boot, Java 21, PostgreSQL) | `asi-backend/asi-backend` | http://127.0.0.1:8080/api/v1 |
| Aircraft agent (Python, PX4 over MAVLink) | `asi-aircraft-agent` | outbound only; no port |

The console talks only to the backend. The agent talks to PX4 and, when enabled, to the backend. The console's
"Training simulation" view is a separate, labelled browser simulator.

Backend setup, environment variables, and local deployment are documented in
[`asi-backend/asi-backend/BACKEND_MODULES.md`](asi-backend/asi-backend/BACKEND_MODULES.md)
and `asi-backend/asi-backend/.env.example`. The aircraft-facing API contract,
request signing, telemetry units, altitude references, TLS expectations, and
retry semantics are in
[`asi-backend/asi-backend/DEVICE_API.md`](asi-backend/asi-backend/DEVICE_API.md).

Do not commit `.env` files. The frontend uses `VITE_` values in a public client
bundle, so they must never contain secrets.

## Running the system

Step-by-step manual testing (mission planning, then live operations): see [TESTING.md](TESTING.md).

### Prerequisites (once)

| Needed for | Requirement |
|---|---|
| Backend | Java 21 (`JAVA_HOME` set, or `java` on `PATH`); PostgreSQL 16+ with a database `asi` owned by `asi_app` |
| Backend | `asi-backend/asi-backend/.env`, copied from `.env.example` and filled in (operators, TOTP seeds, keys, `ASI_DB_PASSWORD`) |
| Console | Node.js 20+ and `npm install` in `asi-front-end` |
| Agent (optional) | Python 3.11+, the agent virtualenv (see `asi-aircraft-agent/README.md`, Install), and a PX4 SIH simulator |

```bash
cp asi-backend/asi-backend/.env.example asi-backend/asi-backend/.env   # then edit it
(cd asi-front-end && npm install)
```

### Whole system at once

```bash
export JAVA_HOME=/path/to/jdk-21          # skip if java 21 is already on PATH
./run-system.sh                           # everything: PX4 SIH, backend, console and aircraft agent
./run-system.sh --no-sim                  # backend + console only (no PX4, no agent)
./run-system.sh --execute-commands        # everything, and the agent carries out signed commands on the simulator
```

In order, the script:

1. **Starts PX4 SIH** in Docker (`px4io/px4-sitl`, container `asi-px4-sih-test`, host network) and waits for its
   MAVLink stream on UDP 14540. A container that is already running is reused and left running afterwards.
2. **Starts the backend** with `asi-backend/asi-backend/.env` and waits for `GET /api/v1/health`.
3. **Starts the console** on http://127.0.0.1:5173.
4. **Starts the aircraft agent** connected to both. It uses device 0 from the backend `.env` (`ASI_DEVICE_0_ID`,
   `ASI_DEVICE_0_HMAC_KEY_BASE64`) as the aircraft identity and fetches the trusted signing key IDs from
   `GET /api/v1/signing/keys`. Plain HTTP is allowed only because the backend is on loopback. By default the
   agent verifies commands but does not carry them out; `--execute-commands` enables execution, which is meant for
   the simulator only.

Open http://127.0.0.1:5173 and sign in with an operator from the backend `.env` and its TOTP code. The simulated
aircraft appears as **Connected** under Aircraft within a few seconds. To fly a mission, plan one near the SIH home
position (47.3977, 8.5456), then validate, submit and assign it to the agent's aircraft ID.

Logs are written to `.run-logs/` (`backend.log`, `frontend.log`, `agent.log`). **Ctrl+C stops everything the
script started**, including the PX4 container if the script started it. PostgreSQL must already be running (see
below). The script refuses to start if port 8080 or 5173 is already in use.

### Each service separately

Start them in this order, each in its own terminal.

**1. Database (PostgreSQL)**: choose one:

```bash
# a) The system service (Fedora):
sudo systemctl start postgresql

# b) A container (the password must match ASI_DB_PASSWORD in the backend .env):
docker run -d --name asi-db -p 127.0.0.1:5432:5432 \
  -e POSTGRES_DB=asi -e POSTGRES_USER=asi_app -e POSTGRES_PASSWORD='<ASI_DB_PASSWORD>' \
  postgres:18.7-bookworm
```

The schema is created and migrated by Flyway when the backend starts. Override the address with `ASI_DB_URL`
(default `jdbc:postgresql://localhost:5432/asi`).

**2. Backend API** (port 8080):

```bash
cd asi-backend/asi-backend
export JAVA_HOME=/path/to/jdk-21
# Loads .env without shell interpretation, so keys and passwords are passed exactly:
python3 -c 'import os,subprocess; from pathlib import Path; env=os.environ.copy(); env.update(dict(l.split("=",1) for l in Path(".env").read_text().splitlines() if "=" in l and not l.startswith("#"))); subprocess.run(["bash","./mvnw","spring-boot:run"],env=env,check=True)'

curl http://127.0.0.1:8080/api/v1/health    # {"status":"UP"} when ready
```

Alternatively, run the backend **and** its database in containers with the provided compose file (the API is
published on 127.0.0.1:8080; the database stays internal to compose). The local workflow above is the one used
during development; the compose route has not been re-tested since the latest backend changes:

```bash
cd asi-backend/asi-backend
docker compose --env-file .env up --build -d     # stop with: docker compose down
```

**3. Ground control console** (port 5173):

```bash
cd asi-front-end
npm run dev -- --host 127.0.0.1 --port 5173
```

Vite forwards `/api` (including the live WebSocket) to the backend on `localhost:8080`. For a production bundle:
`npm run build`, then serve `dist/` behind the same origin as the API (`npm run preview` serves it locally).

**4. PX4 SIH simulator** (optional, for the agent):

```bash
cd ~/PX4-Autopilot && make px4_sitl sihsim_quadx
# or: PX4_DIR=~/PX4-Autopilot asi-aircraft-agent/scripts/run_sitl.sh
```

**5. Aircraft agent** (optional):

```bash
cd asi-aircraft-agent
source .venv/bin/activate
python -m app.main --env simulation
```

To connect the agent to a local backend, set `ASI_AGENT_BACKEND__ENABLED=true`,
`ASI_AGENT_BACKEND__BASE_URL=http://127.0.0.1:8080`, `ASI_AGENT_BACKEND__ALLOW_PLAIN_HTTP_LOOPBACK=true`, the
aircraft ID and device key file in the agent `.env`. The full list and the TLS rules are in
`asi-aircraft-agent/README.md` ("Stage 4: backend communication").

### Geofence data: Malawi districts (optional)

Malawi's 28 districts and 4 cities are included as **reference boundaries**. The source is the National Statistics
Office of Malawi / OCHA HDX admin-level-2 dataset (COD-AB v02, valid on 2023-04-05, licence CC BY-IGO). The
boundaries are drawn on the planning and live maps for orientation. They are **not airspace**: the backend stores
them as non-authoritative, and mission validation never uses them. Authorised and restricted zones from the
relevant aviation authority must still be entered under Airspace & Geofences.

```bash
# Either start everything and load them in one go:
./run-system.sh --seed-malawi
# or, with the backend already running (signs in as operator 0, the commander, from the backend .env):
python3 asi-backend/asi-backend/scripts/geofences/seed_malawi_districts.py            # load or update 41 zones (~1.5 min, rate-limited)
python3 asi-backend/asi-backend/scripts/geofences/seed_malawi_districts.py --dry-run  # list what would be written
python3 asi-backend/asi-backend/scripts/geofences/seed_malawi_districts.py --remove   # deactivate them again

# Rebuild the data file from the source dataset (downloads ~64 MB from HDX):
python3 asi-backend/asi-backend/scripts/geofences/build_malawi_districts.py --download
```

Simplification: the backend accepts at most 250 points per polygon. Each district is therefore simplified (largest
tolerance about 560 m, for Mzimba), islands and slivers under 2 km² are dropped, and districts with two large parts
(for example Likoma's two islands, or Mangochi on both sides of the lake) become two zones. The 32 units become 41
zones.

### Whole-system screenshots

`asi-front-end/docs/qa/system/` holds screenshots of the whole system working together on the PX4 SIH simulator:
sign-in, aircraft connected, planning, signing and assignment, takeoff, Hold and Return-to-launch confirmed by the
aircraft, the audit log, replay and the Malawi boundaries. The same folder holds the script that captured them.

### Tests

```bash
(cd asi-front-end && npm run typecheck && npm test)
(cd asi-backend/asi-backend && ./mvnw test)                     # uses an in-memory H2 database
(cd asi-aircraft-agent && source .venv/bin/activate && pytest tests/unit)   # PX4 SITL tests: see the agent README
```

### Stopping

- `run-system.sh`: Ctrl+C. This also stops the PX4 container if the script started it; otherwise `docker stop asi-px4-sih-test`.
- Separate terminals: Ctrl+C in each one.
- Compose: `docker compose down`, run in `asi-backend/asi-backend`.
- Database container: `docker stop asi-db`.

