#!/bin/bash
# Stage 7 scenario B: mission sync against the live backend (valid, untrusted key, expired, wrong aircraft).
S=/tmp/claude-1000/s/106041259161/scratchpad
AGENT=/home/jeckman/Professional/AIS/asi-aircraft-agent
BACKEND=/home/jeckman/Professional/AIS/asi-backend/asi-backend
PY=$AGENT/.venv/bin/python
stamp() { echo "$(date -u +%T) $*"; }
q() { PGPASSWORD="$(grep '^ASI_DB_PASSWORD=' $BACKEND/.env | cut -d= -f2-)" psql -h localhost -U asi_app -d asi -tAc "$1"; }
gcs() { node $S/gcs_client.mjs $BACKEND/.env "$@"; }
mid() { python3 -c "import json;print(json.load(open('$S/operator-state.json'))['mission'])"; }
run_agent() {  # name, extra env...
  local name=$1; shift; local db=$S/stage7-B-$name.sqlite3; rm -f $db $db-wal $db-shm
  ( source $S/agent-live.env; export ASI_AGENT_STORAGE__PATH=$db "$@"; cd $AGENT
    $PY -m app.main --env simulation --display off --duration 18 --log-level INFO 2> $S/stage7-B-$name.log )
  grep -oE "mission\.(verified|rejected|held|restored)[^\n]*" $S/stage7-B-$name.log | grep -oE "mission\.[a-z_]+|reason=[a-z_]+|mission_id=[0-9a-f-]{8}" | paste -sd' ' | cut -c1-300
}
cd $AGENT
stamp "B1 valid signed mission, trusted key"; gcs setup asi-drone-001 | cut -c1-60; M=$(mid)
run_agent valid; echo "  held at exit: $(grep -o "missions_held=\[[^]]*\]" $S/stage7-B-valid.log | tail -1)"
stamp "B2 same mission, agent trusts a different key id (untrusted signer)"
gcs setup asi-drone-001 | cut -c1-60; M2=$(mid)
run_agent untrusted ASI_AGENT_MISSION__TRUSTED_KEY_IDS='["some-other-key"]'
echo "  backend failure report: $(q "select reason_code from mission_failures where mission_id='$M2'" 2>/dev/null || true) | events: $(q "select event_text from mission_events where mission_id='$M2'" | tail -2 | paste -sd'|')"
stamp "B3 manifest older than the agent's age limit (expired)"
gcs setup asi-drone-001 | cut -c1-60; M3=$(mid); sleep 3
run_agent expired ASI_AGENT_MISSION__MAX_MANIFEST_AGE_S=1
stamp "B4 mission assigned to asi-drone-002 (wrong aircraft)"
gcs setup asi-drone-002 | cut -c1-60; M4=$(mid)
run_agent wrongaircraft
echo "  drone-001 agent ever saw $M4: $(grep -c "${M4}" $S/stage7-B-wrongaircraft.log)"
echo "--- backend mission status ---"
for m in $M $M2 $M3 $M4; do echo "  $m $(q "select status from missions where id='$m'")"; done
