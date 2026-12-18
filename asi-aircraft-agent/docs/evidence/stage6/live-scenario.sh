#!/bin/bash
# Stage 6 live scenario: real backend + PostgreSQL + PX4 SIH (docker). SIMULATION ONLY.
S=/tmp/claude-1000/s/106041259161/scratchpad
AGENT=/home/jeckman/Professional/AIS/asi-aircraft-agent
BACKEND=/home/jeckman/Professional/AIS/asi-backend/asi-backend
PY=$AGENT/.venv/bin/python
stamp() { echo "$(date -u +%T) $*"; }
q() { PGPASSWORD="$(grep '^ASI_DB_PASSWORD=' $BACKEND/.env | cut -d= -f2-)" psql -h localhost -U asi_app -d asi -tAc "$1"; }
op() { $PY $S/asi_operator.py $BACKEND/.env "$1" $S/operator-state.json "${@:2}"; }
cmds() { q "select command_type, command_status, coalesce(rejection_reason,'') from commands where mission_id='$(python3 -c "import json;print(json.load(open('$S/operator-state.json'))['mission'])")' order by created_at"; }
pilot() { $PY $S/px4_pilot.py "$1" 2>/dev/null | grep -E "mode=|airborne"; }
issue() { stamp "operator: $1"; op command "$1" | sed 's/^/    /'; sleep "${2:-9}"; stamp "backend commands now:"; cmds | tail -1 | sed 's/^/    /'; }
DB=$S/stage6-agent.sqlite3; rm -f $DB $DB-wal $DB-shm
source $S/agent-live.env
export ASI_AGENT_STORAGE__PATH=$DB
export ASI_AGENT_COMMANDS__TRUSTED_KEY_IDS='["asi-local-a4beb6457515-cmd"]'
cd $AGENT
stamp "operator: create + submit + assign mission"; op create | grep -E "assign|draft" | cut -c1-120
MID=$(python3 -c "import json;print(json.load(open('$S/operator-state.json'))['mission'])"); echo "mission $MID"

stamp "=== A: execution DISABLED (default) ==="
ASI_AGENT_COMMANDS__EXECUTION_ENABLED=false $PY -m app.main --env simulation --display off --duration 26 --log-level INFO 2> $S/stage6-agentA.log &
A=$!; sleep 10
pilot status
issue rtl
wait $A; stamp "agent A exit=$?"
pilot status

stamp "=== B: execution ENABLED ==="
ASI_AGENT_COMMANDS__EXECUTION_ENABLED=true $PY -m app.main --env simulation --display off --duration 260 --log-level INFO 2> $S/stage6-agentB.log &
B=$!; sleep 10
stamp "B1 on the ground, disarmed"; issue loiter
stamp "B2 pilot harness: arm + takeoff (SIH)"; pilot takeoff
issue loiter 8; pilot status
issue rtl 5
stamp "B3 loiter during return"; issue loiter 6; pilot status
stamp "B4 wait for landing + auto-disarm"; pilot wait_landed
issue abort 9
stamp "mission status: $(q "select status from missions where id='$MID'")"
kill -INT $B; wait $B; stamp "agent B exit=$?"
echo "--- backend commands ---"; cmds
echo "--- agent command records ---"
$PY - $DB <<'PYX'
import json, sqlite3, sys
c = sqlite3.connect(sys.argv[1])
for cid, t, st, r, h in c.execute("select command_id, command_type, state, reason, history from command_records order by received_at_ms"):
    print(cid[:8], t, st, r, "->".join(x[0] for x in json.loads(h)))
print("outbox:", c.execute("select kind, state, count(*) from outbox where kind='command_ack' group by 1,2").fetchall())
PYX
echo "--- secrets in agent logs/db? ---"
grep -c "signature\|BEGIN PRIVATE\|device_key" $S/stage6-agentA.log $S/stage6-agentB.log
