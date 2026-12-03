#!/usr/bin/env bash
# Run the agent against PX4 SIH using the simulation configuration.
#   scripts/run_agent.sh [extra asi-agent arguments, e.g. --display jsonl --record rec.jsonl]
set -euo pipefail
cd "$(dirname "$0")/.."
[ -d .venv ] && source .venv/bin/activate
exec python -m app.main --env simulation "$@"
