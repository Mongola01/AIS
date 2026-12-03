#!/usr/bin/env bash
# Start the PX4 SIH quadrotor simulation the way the README describes (interactive shell).
#   PX4_DIR=<path to PX4-Autopilot> scripts/run_sitl.sh
# NOTE: during development the simulator was started by running the built binary directly
# (see tests/sitl/px4_process.py). `make px4_sitl sihsim_quadx` is PX4's documented
# equivalent but was not itself executed while building Stage 3.
set -euo pipefail
: "${PX4_DIR:?set PX4_DIR to your PX4-Autopilot checkout}"
cd "$PX4_DIR"
exec make px4_sitl sihsim_quadx
