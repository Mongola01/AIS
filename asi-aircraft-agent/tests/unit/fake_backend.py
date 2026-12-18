"""Fake ASI-GCS backend for automated tests (an httpx MockTransport handler).

It re-implements the verified backend contract from the Java source, not an idealised one:

* DeviceAuthenticationFilter: device routes, HMAC over ``ts LF nonce LF METHOD LF path LF
  query LF body``, +-60 s window, nonce format and single use, 401 with ``X-Server-Time``,
  per-device per-operation per-minute rate limit (429, no Retry-After unless configured).
* TelemetryController.ingest: container validation (400), per-record validation with
  ``invalid_<field>`` reasons, future timestamps, de-duplication on (aircraft, mission
  scope, seq) and event id, ``records[]`` results, 403 for unassigned mission IDs, and
  optionally the real backend's 500-after-commit for ``missionId: null`` batches.
* DroneController.status/ack, MissionController.sync (ETag/304), SigningKeyController.

Faults can be injected: connection down, timeouts, forced statuses, rate limiting.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import re
import time
import uuid
from dataclasses import dataclass, field

import httpx

DEVICE_ROUTES = {("GET", "/api/v1/missions/sync"), ("POST", "/api/v1/telemetry/ingest"),
                 ("POST", "/api/v1/drone/ack"), ("POST", "/api/v1/drone/status")}
NONCE = re.compile(r"^[A-Za-z0-9_-]{16,128}$")
STATUS_FIELDS = {"linkState", "armed", "flightMode", "gpsFix", "batteryHealthy", "failsafeFlags"}
ACK_FIELDS = {"loadedMissionIds", "acknowledgedCommandIds", "completedMissionIds",
              "abortedMissionIds", "rejectedCommands", "failedMissions"}
TELEMETRY_FIELDS = {"seq", "t", "lat", "lng", "alt", "altitudeReference", "heading", "speed",
                    "battery", "voltage", "tempC", "lteDbm", "source"}


def _num(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def telemetry_invalid_reason(r) -> str | None:
    if not isinstance(r, dict):
        return "null_record"
    req = {"seq": (0, None), "t": (946684800000, None), "lat": (-90, 90), "lng": (-180, 180),
           "alt": (-1000, 10000)}
    for name, (lo, hi) in req.items():
        v = r.get(name)
        if not _num(v) or v < lo or (hi is not None and v > hi):
            return f"invalid_{name}"
    if r.get("altitudeReference") not in ("AGL", "HOME_RELATIVE", "AMSL", "unknown"):
        return "invalid_altitudeReference"
    opt = {"heading": (0, 359.999), "speed": (0, 100), "battery": (0, 100), "voltage": (0, 100),
           "tempC": (-80, 200), "lteDbm": (-180, 0)}
    for name, (lo, hi) in opt.items():
        v = r.get(name)
        if v is not None and (not _num(v) or not lo <= v <= hi):
            return f"invalid_{name}"
    if r.get("source") not in ("live", "recovered", "historical"):
        return "invalid_source"
    return None


def event_invalid_reason(e) -> str | None:
    if not isinstance(e, dict):
        return "null_record"
    try:
        uuid.UUID(str(e.get("id")))
    except ValueError:
        return "invalid_id"
    if not _num(e.get("t")) or e["t"] < 946684800000:
        return "invalid_t"
    if e.get("level") not in ("info", "ok", "warn", "crit"):
        return "invalid_level"
    if not isinstance(e.get("text"), str) or not e["text"].strip() or len(e["text"]) > 500:
        return "invalid_text"
    return None


@dataclass
class FakeBackend:
    devices: dict[str, bytes]
    server_skew_s: float = 0.0
    rate_limits: dict[str, int] = field(default_factory=lambda: {
        "sync": 120, "ingest": 120, "ack": 60, "status": 60})
    retry_after: str | None = None  # header to add on 429 (real backend sends none)
    fail_after_commit_null_mission: bool = False
    signing_key: dict | None = None
    missions: list[dict] = field(default_factory=list)
    mission_updates: list[dict] = field(default_factory=list)
    commands: list[dict] = field(default_factory=list)
    # Real backend command lifecycle: queued -> delivered (on sync) -> acknowledged | rejected
    command_status: dict[str, str] = field(default_factory=dict)
    command_reasons: dict[str, str] = field(default_factory=dict)
    assigned_missions: set[str] = field(default_factory=set)

    # fault injection
    down: bool = False
    timeouts_next: int = 0
    timeout_paths: set[str] = field(default_factory=set)  # always time out
    statuses_next: list[int] = field(default_factory=list)
    poison_seqs: set[int] = field(default_factory=set)  # whole batch -> 400
    omit_results_next: int = 0  # drop this many trailing results from the next ingest reply

    # observed state
    nonces: set[tuple[str, str]] = field(default_factory=set)
    telemetry: dict[tuple[str, str, int], dict] = field(default_factory=dict)
    events: dict[str, dict] = field(default_factory=dict)
    status: dict[str, dict] = field(default_factory=dict)
    acks: list[dict] = field(default_factory=list)
    requests: list[httpx.Request] = field(default_factory=list)
    auth_failures: int = 0
    _window: dict[tuple[str, str], tuple[int, int]] = field(default_factory=dict)

    def transport(self) -> httpx.MockTransport:
        return httpx.MockTransport(self.handle)

    def now(self) -> float:
        return time.time() + self.server_skew_s

    # ---- dispatcher ------------------------------------------------------------------
    def handle(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        if self.down:
            raise httpx.ConnectError("connection refused", request=request)
        if request.url.path in self.timeout_paths:
            raise httpx.ReadTimeout("timed out", request=request)
        if self.timeouts_next > 0:
            self.timeouts_next -= 1
            raise httpx.ReadTimeout("timed out", request=request)
        method, path = request.method, request.url.path
        if (method, path) == ("GET", "/api/v1/signing/keys"):
            if self.signing_key is None:
                return httpx.Response(500, json={"error": "internal_error"})
            return httpx.Response(200, json=self.signing_key)
        if (method, path) not in DEVICE_ROUTES:
            return httpx.Response(401)
        device = self._authenticate(request)
        if isinstance(device, httpx.Response):
            return device
        if self.statuses_next:
            status = self.statuses_next.pop(0)
            if status == 429:
                headers = {"Retry-After": self.retry_after} if self.retry_after else {}
                return httpx.Response(429, json={"error": "too_many_requests"}, headers=headers)
            return httpx.Response(status, json={"error": "internal_error"})
        body = request.content
        if path == "/api/v1/telemetry/ingest":
            return self._ingest(device, body)
        if path == "/api/v1/drone/status":
            return self._status(device, body)
        if path == "/api/v1/drone/ack":
            return self._ack(device, body)
        return self._sync(device, request.headers.get("If-None-Match"))

    # ---- DeviceAuthenticationFilter --------------------------------------------------
    def _authenticate(self, request: httpx.Request):
        h = request.headers
        device, ts, sig, nonce = (h.get("X-Device-Id"), h.get("X-Device-Timestamp"),
                                  h.get("X-Device-Signature"), h.get("X-Device-Nonce"))
        key = self.devices.get(device) if device else None
        now = int(self.now())
        valid = bool(key and ts and sig and nonce and NONCE.match(nonce))
        if valid:
            try:
                valid = abs(int(ts) - now) <= 60
            except ValueError:
                valid = False
        if valid:
            query = request.url.query.decode() if isinstance(request.url.query, bytes) else ""
            message = f"{ts}\n{nonce}\n{request.method}\n{request.url.path}\n{query}\n".encode()
            expected = hmac.new(key, message + request.content, hashlib.sha256).digest()
            try:
                valid = hmac.compare_digest(expected, base64.b64decode(sig))
            except ValueError:
                valid = False
        if not valid:
            self.auth_failures += 1
            return httpx.Response(401, json={"error": "device_authentication_failed"},
                                  headers={"X-Server-Time": str(now)})
        path = request.url.path
        op = ("sync" if path.endswith("/sync") else "ack" if path.endswith("/ack")
              else "ingest" if path.endswith("/ingest") else "status")
        minute = now // 60
        start, count = self._window.get((device, op), (minute, 0))
        if start != minute:
            start, count = minute, 0
        if count >= self.rate_limits[op]:
            headers = {"Retry-After": self.retry_after} if self.retry_after else {}
            return httpx.Response(429, json={"error": "too_many_requests"}, headers=headers)
        self._window[(device, op)] = (start, count + 1)
        if (device, nonce) in self.nonces:
            self.auth_failures += 1
            return httpx.Response(401, json={"error": "device_authentication_failed"},
                                  headers={"X-Server-Time": str(now)})
        self.nonces.add((device, nonce))
        return device

    # ---- routes ----------------------------------------------------------------------
    def _ingest(self, device: str, body: bytes) -> httpx.Response:
        try:
            batch = json.loads(body)
        except ValueError:
            return httpx.Response(400, json={"error": "invalid_request"})
        if not isinstance(batch, dict) or any(not isinstance(batch.get(k), list) for k in
                                              ("telemetry", "rfDetections", "cameraDetections")):
            return httpx.Response(400, json={"error": "invalid_request"})
        if any(isinstance(r, dict) and r.get("seq") in self.poison_seqs
               for r in batch["telemetry"]):
            # A record the real backend cannot even bind (whole request -> 400).
            return httpx.Response(400, json={"error": "invalid_request"})
        mission = batch.get("missionId")
        if mission is not None and mission not in self.assigned_missions:
            return httpx.Response(403, json={"error": "request_rejected"})
        scope = mission or "00000000-0000-0000-0000-000000000000"
        results, inserted, dups = [], 0, 0
        future = (time.time() + 300) * 1000
        for i, r in enumerate(batch["telemetry"]):
            reason = telemetry_invalid_reason(r)
            if reason is None and set(r) - TELEMETRY_FIELDS:
                reason = "invalid_request"
            if reason is None and r["t"] > future:
                reason = "future_timestamp"
            if reason:
                results.append({"type": "telemetry", "index": i, "status": "rejected",
                                "reason": reason})
                continue
            key = (device, scope, int(r["seq"]))
            if key in self.telemetry:
                dups += 1
                results.append({"type": "telemetry", "index": i, "id": r["seq"],
                                "status": "duplicate"})
            else:
                self.telemetry[key] = r
                inserted += 1
                results.append({"type": "telemetry", "index": i, "id": r["seq"],
                                "status": "accepted"})
        for i, e in enumerate(batch.get("events") or []):
            reason = event_invalid_reason(e)
            if reason is None and e["t"] > future:
                reason = "future_timestamp"
            if reason:
                results.append({"type": "event", "index": i, "status": "rejected", "reason": reason})
            elif e["id"] in self.events:
                results.append({"type": "event", "index": i, "id": e["id"], "status": "duplicate"})
            else:
                self.events[e["id"]] = dict(e, aircraft=device, missionId=mission)
                results.append({"type": "event", "index": i, "id": e["id"], "status": "accepted"})
        if self.omit_results_next:
            results = results[:-self.omit_results_next] if self.omit_results_next < len(results) else []
            self.omit_results_next = 0
        if self.fail_after_commit_null_mission and mission is None and inserted:
            # Real backend: rows are committed, then the stream_events insert fails.
            return httpx.Response(500, json={"error": "internal_error"})
        return httpx.Response(200, json={"accepted": True, "telemetryInserted": inserted,
                                         "duplicates": dups, "rfInserted": 0,
                                         "cameraInserted": 0, "records": results})

    def _status(self, device: str, body: bytes) -> httpx.Response:
        try:
            s = json.loads(body)
        except ValueError:
            return httpx.Response(400, json={"error": "invalid_request"})
        if not isinstance(s, dict) or set(s) - STATUS_FIELDS or \
                s.get("linkState") not in ("connected", "disconnected", "unknown"):
            return httpx.Response(400, json={"error": "invalid_request"})
        self.status[device] = s
        return httpx.Response(200, json={"accepted": True})

    def _ack(self, device: str, body: bytes) -> httpx.Response:
        try:
            a = json.loads(body)
        except ValueError:
            return httpx.Response(400, json={"error": "invalid_request"})
        if not isinstance(a, dict) or set(a) - ACK_FIELDS:
            return httpx.Response(400, json={"error": "invalid_request"})
        for cid in a.get("acknowledgedCommandIds") or []:
            if self.command_status.get(cid) == "delivered":
                self.command_status[cid] = "acknowledged"
        for rej in a.get("rejectedCommands") or []:
            if not (isinstance(rej, dict) and rej.get("commandId") and rej.get("reasonCode")) \
                    or len(str(rej["reasonCode"])) > 64:
                return httpx.Response(400, json={"error": "invalid_request"})
            if self.command_status.get(rej["commandId"]) == "delivered":
                self.command_status[rej["commandId"]] = "rejected"
                self.command_reasons[rej["commandId"]] = rej["reasonCode"]
        self.acks.append(dict(a, aircraft=device))  # every request is recorded for tests
        return httpx.Response(200, json={"accepted": True})

    def sync_body(self) -> dict:
        served = []
        for c in self.commands:
            cid = c.get("id") if isinstance(c, dict) else None
            status = self.command_status.setdefault(cid, "queued") if cid else None
            if status in ("acknowledged", "rejected"):
                continue
            if cid:
                self.command_status[cid] = "delivered"
            served.append(c)
        # The real sync lists only missions assigned to the calling aircraft.
        self.assigned_missions.update(m["id"] for m in self.missions
                                      if isinstance(m, dict) and isinstance(m.get("id"), str))
        return {"missions": self.missions, "missionUpdates": self.mission_updates,
                "commands": served}

    def _sync(self, device: str, if_none_match: str | None) -> httpx.Response:
        body = self.sync_body()
        etag = '"' + hashlib.sha256(json.dumps(body, sort_keys=True).encode()).hexdigest() + '"'
        if if_none_match == etag:
            return httpx.Response(304, headers={"ETag": etag})
        return httpx.Response(200, json=body, headers={"ETag": etag})

    # ---- helpers ---------------------------------------------------------------------
    def paths(self) -> list[str]:
        return [r.url.path for r in self.requests]
