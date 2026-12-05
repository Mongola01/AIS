#!/usr/bin/env bash
# SIMULATOR-ONLY experiment (not part of the agent): observe PX4's reaction to losing
#   A) the companion-computer heartbeat (the agent is started, then stopped), and
#   B) the GCS heartbeat (a helper sends MAV_TYPE_GCS heartbeats, then stops).
# It then analyses PX4's flight log for any command, mode change or failsafe.
#
# Needs: a built PX4 tree, and a Python with pymavlink + pyulog (PX4's build virtualenv works).
#
#   PX4_BUILD_DIR=<PX4-Autopilot>/build/px4_sitl_default \
#   TOOLS_PYTHON=<path to python with pymavlink+pyulog> \
#   AGENT_PYTHON=<path to the agent's python> scripts/run_failsafe_experiment.sh
set -euo pipefail
: "${PX4_BUILD_DIR:?set PX4_BUILD_DIR}"; : "${TOOLS_PYTHON:?set TOOLS_PYTHON}"; : "${AGENT_PYTHON:?set AGENT_PYTHON}"
GCS_LOCAL_PORT="${PX4_GCS_LOCAL_PORT:-18570}"   # PX4 SITL's GCS-link local UDP port (see px4 startup log)
HERE="$(cd "$(dirname "$0")/.." && pwd)"
ROOTFS="$PX4_BUILD_DIR/rootfs"; LOG="$(mktemp)"
# A second PX4 refuses to start while one is running ("PX4 server already running for
# instance 0") and exits at once; waiting for its readiness line would then hang forever.
# Check first, before the cleanup trap exists (so a pre-existing instance is never killed).
if pgrep -x px4 >/dev/null; then
  echo "ERROR: a px4 process is already running (pid $(pgrep -x px4 | tr '\n' ' ')). Stop it first: pkill -x px4" >&2
  exit 3
fi
mkdir -p "$ROOTFS"; rm -rf "$ROOTFS/log" "$ROOTFS"/parameters*.bson "$ROOTFS/dataman"
cleanup() { pkill -x px4 2>/dev/null || true; }; trap cleanup EXIT

cd "$ROOTFS"
PX4_SIM_MODEL=sihsim_quadx "$PX4_BUILD_DIR/bin/px4" -d "$PX4_BUILD_DIR/etc" >"$LOG" 2>&1 &
PX4_PID=$!
cd "$HERE"
for _ in $(seq 1 120); do                     # bounded wait: 60 s
  grep -q "Ready for takeoff" "$LOG" && break
  if ! kill -0 "$PX4_PID" 2>/dev/null; then
    echo "ERROR: px4 exited before becoming ready. Last log lines:" >&2; tail -5 "$LOG" >&2; exit 4
  fi
  sleep 0.5
done
grep -q "Ready for takeoff" "$LOG" || { echo "ERROR: px4 not ready after 60 s" >&2; exit 5; }
sleep 4
echo "== PX4 ready ($(date -u +%T))"

echo "== A: run the agent 12 s, then stop it (PX4 COM_OBC_LOSS_T applies)"
L0=$(wc -l <"$LOG")
(cd "$HERE" && "$AGENT_PYTHON" -m app.main --env simulation --display off --log-level WARNING --duration 12 >/dev/null 2>&1)
echo "   agent stopped $(date -u +%T); waiting 12 s"; sleep 12
echo "   PX4 console after A:"; tail -n +$((L0 + 1)) "$LOG" | sed 's/\x1b\[[0-9;]*m//g' | grep -E "commander|mission computer" | sed 's/^/     /'

echo "== B: GCS-type heartbeats for 8 s, then silence (PX4 COM_DL_LOSS_T applies)"
L1=$(wc -l <"$LOG")
"$TOOLS_PYTHON" "$HERE/scripts/gcs_heartbeat_experiment.py" --target "udpout:127.0.0.1:$GCS_LOCAL_PORT" --seconds 8
echo "   GCS silent from $(date -u +%T); waiting 16 s"; sleep 16
echo "   PX4 console after B:"; tail -n +$((L1 + 1)) "$LOG" | sed 's/\x1b\[[0-9;]*m//g' | grep -E "commander|ground station" | sed 's/^/     /'

pkill -x px4; sleep 3; trap - EXIT
echo "== Flight-log analysis"
"$TOOLS_PYTHON" "$HERE/scripts/analyse_ulog.py" "$(ls -t "$ROOTFS"/log/*/*.ulg | head -1)" 2>/dev/null
