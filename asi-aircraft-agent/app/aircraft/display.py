"""Terminal rendering of a snapshot: a readable table, or one JSON object per line."""

from __future__ import annotations

import json

from app.domain.readings import Availability, Reading
from app.domain.status import StatusSnapshot
from app.domain.telemetry import FIELDS, TelemetrySnapshot

_UNITS = {f.name: f.unit for f in FIELDS}


def _fmt(value) -> str:
    if isinstance(value, float):
        return f"{value:.3f}"
    return str(value)


def _cell(name: str, r: Reading) -> str:
    unit = f" {_UNITS[name]}" if _UNITS.get(name) else ""
    if r.state is Availability.VALUE:
        return f"{_fmt(r.value)}{unit}"
    if r.state is Availability.UNAVAILABLE:
        return f"-- ({r.reason})"
    last = f"last {_fmt(r.last_value)}{unit}, " if r.last_value is not None else ""
    age = f"{r.age_s:.1f}s ago" if r.age_s is not None else "never"
    return f"({last}{age})"


def render_table(snap: TelemetrySnapshot, status: StatusSnapshot) -> str:
    lines = [
        f"ASI Aircraft Agent  aircraft={snap.aircraft_id}  t={snap.taken_at:%H:%M:%S}Z  "
        f"clock={snap.clock_quality}",
        f"link={status.link.value}"
        + (f" ({status.link_reason})" if status.link_reason else "")
        + f"  phase={status.flight_phase.value}  mode={status.flight_mode or '--'}"
        + f"  gps={status.gps_class.value}  battery={status.battery_level.value}"
        + f"  health={status.health.value}"
        + ("  FAILSAFE?" if status.failsafe_suspected else ""),
        "-" * 78,
        f"{'field':27s} {'state':13s} reading",
    ]
    for spec in FIELDS:
        r = snap.readings[spec.name]
        lines.append(f"{spec.name:27s} {r.state.value:13s} {_cell(spec.name, r)}")
    return "\n".join(lines)


def render_jsonl(snap: TelemetrySnapshot, status: StatusSnapshot) -> str:
    return json.dumps({"kind": "snapshot", "status": status.model_dump(mode="json"),
                       "telemetry": snap.model_dump(mode="json")}, separators=(",", ":"))
