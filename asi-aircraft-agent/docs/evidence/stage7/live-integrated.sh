#!/bin/bash
# Stage 7 integrated live run. SIMULATION ONLY: PX4 SIH (docker) + real backend + PostgreSQL +
# ASI-GCS client path (Vite proxy, REST + websocket, same calls as src/services/api.ts).
S=/tmp/claude-1000/s/106041259161/scratchpad
AGENT=/home/jeckman/Professional/AIS/asi-aircraft-agent
BACKEND=/home/jeckman/Professional/AIS/asi-backend/asi-backend
PY=$AGENT/.venv/bin/python
stamp() { echo "$(date -u +%T) $*"; }
q() { PGPASSWORD="$(grep '^ASI_DB_PASSWORD=' $BACKEND/.env | cut -d= -f2-)" psql -h localhost -U asi_app -d asi -tAc "$1"; }
gcs() { node $S/gcs_client.mjs $BACKEND/.env "$@"; }
backend_pids() { for p in $(pgrep -x java) $(pgrep -x python3); do grep -qa "spring-boot:run\|AsiBackendApplication" /proc/$p/cmdline 2>/dev/null && echo $p; done; }
start_backend() {
  ( cd $BACKEND && JAVA_HOME=/home/jeckman/.local/jdks/jdk-21.0.12.1+1 PATH="/home/jeckman/.local/jdks/jdk-21.0.12.1+1/bin:$PATH" \
    nohup python3 -c 'import os,subprocess; from pathlib import Path; env=os.environ.copy(); env.update(dict(line.split("=",1) for line in Path(".env").read_text().splitlines() if "=" in line and not line.startswith("#"))); subprocess.run(["bash","./mvnw","spring-boot:run"],env=env,check=True)' > $S/backend-run12.log 2>&1 < /dev/null & )
}
DB=$S/stage7-agent.sqlite3; rm -f $DB $DB-wal $DB-shm
source $S/agent-live.env
export ASI_AGENT_STORAGE__PATH=$DB ASI_AGENT_STORAGE__RECOVERED_AFTER_S=10
export ASI_AGENT_COMMANDS__TRUSTED_KEY_IDS='["asi-local-a4beb6457515-cmd"]'
T0=$(date +%s%3N)

stamp "=== A: normal operation (operator plans via GCS client path) ==="
gcs setup asi-drone-001
MID=$(python3 -c "import json;print(json.load(open('$S/operator-state.json'))['mission'])")
cd $AGENT
$PY -m app.main --env simulation --display off --log-level INFO 2> $S/stage7-agent.log &
AG=$!
sleep 15
gcs watch 20

stamp "=== E (GCS view): command outcome visible to the operator ==="
$PY $S/asi_operator.py $BACKEND/.env command $S/operator-state.json rtl | cut -c1-90
sleep 9; gcs raw "/commands?missionId=$MID"

stamp "=== D: PX4 disconnect / reconnect ==="
docker stop -t 2 asi-px4-sih-test >/dev/null; stamp "PX4 container stopped"
gcs watch 15
docker run -dit --rm --name asi-px4-sih-test --network host px4io/px4-sitl:latest >/dev/null; stamp "PX4 container started again (stop removes it: --rm)"
sleep 12
gcs watch 15

stamp "=== C: backend outage while the agent keeps running ==="
stamp "kill backend: $(backend_pids | tr '\n' ' ')"; for p in $(backend_pids); do kill $p; done
sleep 35
stamp "restart backend (user command)"; start_backend
until curl -s -m 2 -o /dev/null http://127.0.0.1:8080/api/v1/health; do sleep 2; done; stamp "backend up"
sleep 25
gcs watch 15

stamp "stop agent"; kill -INT $AG; wait $AG; stamp "agent exit=$?"
echo "--- reconciliation (records measured since T0) ---"
echo "agent mapped records: $(grep -o "'records': [0-9]*" $S/stage7-agent.log | tail -1)"
$PY - $DB <<'PYX'
import sqlite3, sys
c = sqlite3.connect(sys.argv[1])
print("agent outbox:", c.execute("select kind, state, count(*) from outbox group by 1,2").fetchall())
print("agent loss ledger:", c.execute("select reason, kind, sum(count) from loss_ledger group by 1,2").fetchall())
PYX
echo "backend rows (total, distinct seq) mission-tagged: $(q "select count(*), count(distinct sequence_id) from telemetry_records where aircraft_id='asi-drone-001' and sequence_id >= $T0 and mission_id='$MID'")"
echo "backend rows (total, distinct seq) untagged:       $(q "select count(*), count(distinct sequence_id) from telemetry_records where aircraft_id='asi-drone-001' and sequence_id >= $T0 and mission_id is null")"
echo "backend rows by source: $(q "select record_source, count(*) from telemetry_records where aircraft_id='asi-drone-001' and sequence_id >= $T0 group by 1" | tr '\n' ' ')"
echo "agent errors in log: $(grep -c '\[error' $S/stage7-agent.log)  secrets in log: $(grep -ciE 'Bearer|"signature"|privateKey|hmacKey' $S/stage7-agent.log)"
