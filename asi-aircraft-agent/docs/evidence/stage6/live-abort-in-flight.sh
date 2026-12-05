#!/bin/bash
S=/tmp/claude-1000/s/106041259161/scratchpad
source <(sed -n '/^AGENT=/,/^issue()/p' $S/stage6_live.sh)
DB=$S/stage6-agent-abort.sqlite3; rm -f $DB $DB-wal $DB-shm
source $S/agent-live.env
export ASI_AGENT_STORAGE__PATH=$DB ASI_AGENT_COMMANDS__TRUSTED_KEY_IDS='["asi-local-a4beb6457515-cmd"]'
cd $AGENT
stamp "operator: new mission"; op create | grep assign | cut -c1-120
MID=$(python3 -c "import json;print(json.load(open('$S/operator-state.json'))['mission'])")
ASI_AGENT_COMMANDS__EXECUTION_ENABLED=true $PY -m app.main --env simulation --display off --duration 150 --log-level INFO 2> $S/stage6-agentC.log &
C=$!; sleep 10
stamp "pilot harness: takeoff"; pilot takeoff
issue abort 8; pilot status
stamp "mission status: $(q "select status from missions where id='$MID'")"
pilot wait_landed
kill -INT $C; wait $C; stamp "agent C exit=$?"
cmds
grep -c "mission.aborted_by_command" $S/stage6-agentC.log
