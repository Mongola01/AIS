#!/usr/bin/env bash
# Start the whole ASI system for local development with one command:
#   PX4 SIH simulator (Docker) -> backend API (:8080) -> console (:5173) -> aircraft agent (PX4 <-> backend)
#
#   ./run-system.sh                      everything
#   ./run-system.sh --no-sim             backend + console only (no PX4, no agent)
#   ./run-system.sh --execute-commands   everything, and let the agent carry out signed commands on the SIMULATOR
#   ./run-system.sh --seed-malawi        also load the Malawi district reference boundaries (map context, not airspace)
#
# Ctrl+C stops everything this script started. A PX4 container that was already running is reused and left running.
# Prerequisites: PostgreSQL reachable at ASI_DB_URL (default localhost:5432/asi), asi-backend/asi-backend/.env with
# ASI_DEVICE_0_ID / ASI_DEVICE_0_HMAC_KEY_BASE64, Java 21 (JAVA_HOME or java on PATH), `npm install` in
# asi-front-end, Docker, and the agent virtualenv (asi-aircraft-agent/.venv). Logs go to ./.run-logs/.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKEND="$ROOT/asi-backend/asi-backend"
FRONTEND="$ROOT/asi-front-end"
AGENT="$ROOT/asi-aircraft-agent"
LOGS="$ROOT/.run-logs"
PX4_IMAGE="${ASI_PX4_IMAGE:-px4io/px4-sitl:latest}"
PX4_CONTAINER="${ASI_PX4_CONTAINER:-asi-px4-sih-test}"
SIM=true
EXECUTE=false
SEED_MALAWI=false
for arg in "$@"; do
  case "$arg" in
    --no-sim) SIM=false ;;
    --execute-commands) EXECUTE=true ;;
    --seed-malawi) SEED_MALAWI=true ;;
    --with-agent) ;;   # kept for compatibility: the agent now starts by default
    -h|--help) sed -n 2,14p "$0"; exit 0 ;;
    *) echo "Unknown option: $arg (see --help)" >&2; exit 2 ;;
  esac
done
$EXECUTE && ! $SIM && { echo "--execute-commands needs the simulator; drop --no-sim." >&2; exit 2; }

mkdir -p "$LOGS"
PIDS=()
STARTED_PX4=false
cleanup() {
  trap - EXIT INT TERM
  echo; echo "Stopping…"
  # Each service runs in its own process group, so its children (java, node) stop with it.
  for pid in "${PIDS[@]}"; do kill -TERM -- "-$pid" 2>/dev/null || true; done
  wait 2>/dev/null || true
  if $STARTED_PX4; then docker stop "$PX4_CONTAINER" >/dev/null 2>&1 || true; echo "PX4 container stopped."; fi
}
trap cleanup EXIT
trap 'cleanup; exit 130' INT
trap 'cleanup; exit 143' TERM

fail() { echo "$*" >&2; exit 1; }
[ -f "$BACKEND/.env" ] || fail "Missing $BACKEND/.env (copy .env.example and fill it in)."
[ -d "$FRONTEND/node_modules" ] || fail "Run 'npm install' in asi-front-end first."
if [ -z "${JAVA_HOME:-}" ] && ! command -v java >/dev/null; then fail "Java 21 not found: set JAVA_HOME."; fi
[ -n "${JAVA_HOME:-}" ] && export PATH="$JAVA_HOME/bin:$PATH"
if $SIM; then
  command -v docker >/dev/null || fail "Docker is needed for the PX4 simulator (or use --no-sim)."
  [ -x "$AGENT/.venv/bin/python" ] || fail "Agent virtualenv missing: see asi-aircraft-agent/README.md (Install), or use --no-sim."
fi
for port in 8080 5173; do
  ss -ltn 2>/dev/null | grep -q ":$port " && fail "Port $port is already in use. Stop whatever is running there first."
done

wait_for() { # url name timeout_s
  for _ in $(seq 1 "$3"); do curl -sf -o /dev/null "$1" && { echo "  $2 is up: $1"; return 0; }; sleep 1; done
  fail "$2 did not start within $3 s. See $LOGS."
}

# 1. PX4 SIH ---------------------------------------------------------------------------------------------------
if $SIM; then
  if [ "$(docker inspect -f '{{.State.Running}}' "$PX4_CONTAINER" 2>/dev/null)" = "true" ]; then
    echo "PX4 SIH: reusing running container $PX4_CONTAINER."
  else
    echo "Starting PX4 SIH ($PX4_IMAGE, container $PX4_CONTAINER)…"
    docker rm -f "$PX4_CONTAINER" >/dev/null 2>&1 || true
    # A stopped --rm container is removed asynchronously; wait until the name is free.
    for _ in $(seq 1 60); do docker inspect "$PX4_CONTAINER" >/dev/null 2>&1 || break; sleep 1; done
    # Host networking: PX4 sends its onboard MAVLink stream to UDP 14540, where the agent listens.
    docker run -dit --rm --name "$PX4_CONTAINER" --network host -e PX4_SIM_MODEL=sihsim_quadx "$PX4_IMAGE" >/dev/null
    STARTED_PX4=true
    for i in $(seq 1 90); do
      docker logs "$PX4_CONTAINER" 2>&1 | grep -q "remote port 14540" && break
      [ "$i" = 90 ] && fail "PX4 did not start within 90 s (docker logs $PX4_CONTAINER)."
      sleep 1
    done
  fi
  echo "  PX4 SIH is up: MAVLink onboard stream on UDP 14540."
fi

# 2. Backend ---------------------------------------------------------------------------------------------------
echo "Starting backend (log: $LOGS/backend.log)…"
# .env is loaded by Python rather than `source`, so values with shell characters are passed verbatim.
(cd "$BACKEND" && exec setsid python3 -c 'import os,subprocess; from pathlib import Path; env=os.environ.copy(); env.update(dict(l.split("=",1) for l in Path(".env").read_text().splitlines() if "=" in l and not l.startswith("#"))); raise SystemExit(subprocess.run(["bash","./mvnw","-q","spring-boot:run"],env=env).returncode)') \
  > "$LOGS/backend.log" 2>&1 &
PIDS+=($!)
wait_for http://127.0.0.1:8080/api/v1/health Backend 240

if $SEED_MALAWI; then
  echo "Loading Malawi district reference boundaries (log: $LOGS/seed-malawi.log)…"
  python3 "$BACKEND/scripts/geofences/seed_malawi_districts.py" > "$LOGS/seed-malawi.log" 2>&1 \
    && echo "  $(tail -1 "$LOGS/seed-malawi.log" | cut -c1-60)…" || echo "  Seeding failed; see $LOGS/seed-malawi.log (the system keeps running)." >&2
fi

# 3. Console ---------------------------------------------------------------------------------------------------
echo "Starting console (log: $LOGS/frontend.log)…"
(cd "$FRONTEND" && exec setsid npm run dev -- --host 127.0.0.1 --port 5173 --strictPort) > "$LOGS/frontend.log" 2>&1 &
PIDS+=($!)
wait_for http://127.0.0.1:5173 Console 60

# 4. Aircraft agent --------------------------------------------------------------------------------------------
if $SIM; then
  echo "Starting aircraft agent (log: $LOGS/agent.log)…"
  # The launcher takes the aircraft identity and device key from the backend .env (device 0) and the trusted
  # signing key IDs from GET /api/v1/signing/keys, then replaces itself with the agent. The key is passed in the
  # agent's environment only; it is never written to a file or printed.
  (cd "$AGENT" && EXECUTE="$EXECUTE" exec setsid .venv/bin/python - <<'PY'
import json, os, sys, urllib.request
from pathlib import Path
backend_env = dict(l.split("=", 1) for l in Path("../asi-backend/asi-backend/.env").read_text().splitlines()
                   if "=" in l and not l.startswith("#"))
device_id, device_key = backend_env.get("ASI_DEVICE_0_ID", ""), backend_env.get("ASI_DEVICE_0_HMAC_KEY_BASE64", "")
if not device_id or not device_key:
    sys.exit("ASI_DEVICE_0_ID and ASI_DEVICE_0_HMAC_KEY_BASE64 must be set in the backend .env for the agent.")
keys = json.load(urllib.request.urlopen("http://127.0.0.1:8080/api/v1/signing/keys", timeout=10)).get("keys", [])
mission_ids = [k["keyId"] for k in keys if k.get("purpose") == "mission"]
command_ids = [k["keyId"] for k in keys if k.get("purpose") == "command"]
if not mission_ids:
    sys.exit("The backend published no mission signing key (GET /api/v1/signing/keys).")
env = os.environ.copy()
env.update({
    "ASI_AGENT_AIRCRAFT_ID": device_id,
    "ASI_AGENT_BACKEND__ENABLED": "true",
    "ASI_AGENT_BACKEND__BASE_URL": "http://127.0.0.1:8080",
    "ASI_AGENT_BACKEND__ALLOW_PLAIN_HTTP_LOOPBACK": "true",   # loopback only; any other host requires TLS
    "ASI_AGENT_BACKEND__DEVICE_KEY_BASE64": device_key,
    "ASI_AGENT_MISSION__TRUSTED_KEY_IDS": json.dumps(mission_ids),
    "ASI_AGENT_COMMANDS__TRUSTED_KEY_IDS": json.dumps(command_ids),
    "ASI_AGENT_COMMANDS__EXECUTION_ENABLED": "true" if os.environ.get("EXECUTE") == "true" else "false",
})
env.pop("EXECUTE", None)
print(f"agent launcher: aircraft {device_id}, mission keys {mission_ids}, command keys {command_ids}, "
      f"command execution {env['ASI_AGENT_COMMANDS__EXECUTION_ENABLED']}", flush=True)
os.execvpe(sys.executable, [sys.executable, "-m", "app.main", "--env", "simulation", "--display", "off"], env)
PY
  ) > "$LOGS/agent.log" 2>&1 &
  PIDS+=($!)
  sleep 8
  kill -0 "${PIDS[-1]}" 2>/dev/null || fail "The agent exited at start-up. See $LOGS/agent.log."
  echo "  Agent is running as $(grep -oP 'aircraft \K[^,]+' "$LOGS/agent.log" | head -1) (commands: $($EXECUTE && echo executed on the simulator || echo verified but not executed))."
fi

echo
echo "ASI is running. Open http://127.0.0.1:5173 and sign in with an operator from the backend .env."
$SIM && echo "The simulated aircraft appears under Aircraft once its heartbeat reaches the backend (a few seconds)."
echo "Press Ctrl+C to stop."
wait -n "${PIDS[@]}" || true
echo "A service exited; see $LOGS." >&2
