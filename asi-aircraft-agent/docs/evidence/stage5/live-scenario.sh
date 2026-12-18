#!/bin/bash
S=/tmp/claude-1000/s/106041259161/scratchpad
AGENT=/home/jeckman/Professional/AIS/asi-aircraft-agent
BACKEND=/home/jeckman/Professional/AIS/asi-backend/asi-backend
stamp() { echo "$(date -u +%T) $*"; }
q() { PGPASSWORD="$(grep '^ASI_DB_PASSWORD=' $BACKEND/.env | cut -d= -f2-)" psql -h localhost -U asi_app -d asi -tAc "$1"; }
backend_pids() { for p in $(pgrep -x java); do grep -qa "asi" /proc/$p/cmdline 2>/dev/null && echo $p; done; }
start_backend() {
  ( cd $BACKEND && JAVA_HOME=/home/jeckman/.local/jdks/jdk-21.0.12.1+1 PATH="/home/jeckman/.local/jdks/jdk-21.0.12.1+1/bin:$PATH" \
    nohup python3 -c 'import os,subprocess; from pathlib import Path; env=os.environ.copy(); env.update(dict(line.split("=",1) for line in Path(".env").read_text().splitlines() if "=" in line and not line.startswith("#"))); subprocess.run(["bash","./mvnw","spring-boot:run"],env=env,check=True)' > $S/backend-run6.log 2>&1 & )
}
outbox() { $AGENT/.venv/bin/python - "$1" <<'PY'
import sqlite3, sys
c = sqlite3.connect(sys.argv[1])
print("outbox:", c.execute("select kind, state, count(*) from outbox group by 1,2").fetchall(),
      "ledger:", c.execute("select reason, kind, sum(count) from loss_ledger group by 1,2").fetchall(),
      "last_seq:", c.execute("select value from agent_state where key='telemetry.last_seq'").fetchone())
PY
}
DB=$S/stage5-agent.sqlite3; rm -f $DB $DB-wal $DB-shm
source $S/agent-live.env
export ASI_AGENT_STORAGE__PATH=$DB ASI_AGENT_STORAGE__RECOVERED_AFTER_S=10
T0=$(date +%s%3N)
cd $AGENT
stamp "agent A start (backend up)"
.venv/bin/python -m app.main --env simulation --display off --duration 40 --log-level INFO 2> $S/stage5-agentA.log &
A=$!
sleep 12; stamp "kill backend: $(backend_pids | tr '\n' ' ')"; for p in $(backend_pids); do kill $p; done
wait $A; stamp "agent A exit=$? (backend still down)"
outbox $DB
stamp "restart backend (user command)"; start_backend
until curl -s -m 2 -o /dev/null http://127.0.0.1:8080/api/v1/health; do sleep 1; done; stamp "backend up"
stamp "agent B start (same database)"
.venv/bin/python -m app.main --env simulation --display off --duration 30 --log-level INFO 2> $S/stage5-agentB.log
stamp "agent B exit=$?"
outbox $DB
echo "backend rows since T0 (count, distinct seq, by source):"
q "select count(*), count(distinct sequence_id) from telemetry_records where aircraft_id='asi-drone-001' and sequence_id >= $T0"
q "select source, count(*) from telemetry_records where aircraft_id='asi-drone-001' and sequence_id >= $T0 group by 1"
for f in A B; do echo "agent $f mapped records: $(grep -o "'records': [0-9]*\|\"records\": [0-9]*\|records=[0-9]*" $S/stage5-agent$f.log | tail -1)"; done
grep -h "mapping=" $S/stage5-agentA.log $S/stage5-agentB.log | tail -2 | grep -o "mapping={[^}]*}"
