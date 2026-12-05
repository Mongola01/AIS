"""Build signed mission envelopes the way the backend does (MissionSigningService):
manifest = Jackson JSON of a sorted map {geofenceVersion, issuedAt, missionId, payload,
schemaVersion}, Ed25519 signature over those bytes, Base64 everywhere. Assignments and
command authorisations are sorted compact JSON documents signed the same way
(MissionController.signedAssignment / signedCommand)."""

from __future__ import annotations

import base64
import hashlib
import json
import uuid
from datetime import datetime, timedelta, timezone

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

KEY_ID = "mission-key-2026-01"
AIRCRAFT = "ASI-TEST-01"  # aircraft_id in config/testing.toml


def payload(altitude=40.0):
    return {
        "params": {"altitude": altitude, "loiter": 5.0, "rfEndMHz": 2500.0, "rfStartMHz": 2400.0,
                   "spacing": 30.0, "speed": 8.0},
        "polygon": [{"lat": 47.397, "lng": 8.545}, {"lat": 47.398, "lng": 8.545},
                    {"lat": 47.398, "lng": 8.547}],
        "waypoints": [
            {"altitude": altitude, "id": "wp-1", "lat": 47.3971, "lng": 8.5451, "loiter": 0.0,
             "rfEndMHz": 2500.0, "rfStartMHz": 2400.0, "speed": 8.0},
            {"altitude": altitude, "id": "wp-2", "lat": 47.3975, "lng": 8.5462, "loiter": 5.0,
             "rfEndMHz": 2500.0, "rfStartMHz": 2400.0, "speed": 8.0}],
    }


def instant(dt: datetime) -> str:
    """java.time.Instant.toString(): ISO-8601 UTC with Z."""
    return dt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


class Signer:
    def __init__(self, key_id: str = KEY_ID) -> None:
        self.key_id = key_id
        self.private = Ed25519PrivateKey.generate()

    @property
    def spki_b64(self) -> str:
        der = self.private.public_key().public_bytes(Encoding.DER,
                                                      PublicFormat.SubjectPublicKeyInfo)
        return base64.b64encode(der).decode()

    def keys_response(self) -> dict:
        return {"keyId": self.key_id, "algorithm": "Ed25519", "publicKey": self.spki_b64}

    def manifest(self, mission_id: str, issued: datetime | None = None, **override) -> str:
        m = {"geofenceVersion": "a" * 64,
             "issuedAt": instant(issued or datetime.now(timezone.utc)),
             "missionId": mission_id, "payload": payload(), "schemaVersion": 1}
        m.update(override)
        return json.dumps(dict(sorted(m.items())), separators=(",", ":"))

    def signed(self, document: dict, sign_with: "Signer | None" = None,
               key_id: str | None = None) -> dict:
        text = json.dumps(_sorted(document), separators=(",", ":"))
        signature = (sign_with or self).private.sign(text.encode())
        return {"document": text, "signature": base64.b64encode(signature).decode(),
                "keyId": key_id or self.key_id}

    def assignment_doc(self, mission_id: str, version: int, manifest: str, *,
                       aircraft_id: str = AIRCRAFT, assigned: datetime | None = None,
                       ttl: timedelta = timedelta(hours=24), **override) -> dict:
        assigned = assigned or datetime.now(timezone.utc) - timedelta(minutes=1)
        doc = {"type": "asi.mission-assignment", "schemaVersion": 1, "missionId": mission_id,
               "aircraftId": aircraft_id, "missionVersion": version,
               "manifestSha256": hashlib.sha256(manifest.encode()).hexdigest(),
               "assignedAt": instant(assigned), "expiresAt": instant(assigned + ttl)}
        doc.update(override)
        return doc

    def envelope(self, mission_id: str | None = None, version: int = 3, *,
                 manifest: str | None = None, key_id: str | None = None,
                 sign_with: "Signer | None" = None, assignment: dict | None | bool = True,
                 assignment_sign_with: "Signer | None" = None, **manifest_override) -> dict:
        """``assignment``: True = valid signed assignment for AIRCRAFT; a dict = signed
        assignment document overrides; None/False = no assignment."""
        mission_id = mission_id or str(uuid.uuid4())
        text = manifest if manifest is not None else self.manifest(mission_id, **manifest_override)
        signature = (sign_with or self).private.sign(text.encode())
        env = {"id": mission_id, "manifest": text,
               "signature": base64.b64encode(signature).decode(),
               "hmac": base64.b64encode(b"\x00" * 32).decode(),
               "keyId": key_id or self.key_id, "version": version}
        if assignment:
            overrides = assignment if isinstance(assignment, dict) else {}
            doc = self.assignment_doc(mission_id, version, text, **overrides)
            env["assignment"] = self.signed(doc, sign_with=assignment_sign_with)
        return env

    def command(self, *, command_type: str = "rtl", aircraft_id: str = AIRCRAFT,
                expires_in: timedelta = timedelta(seconds=30), signed: bool = True,
                sign_with: "Signer | None" = None, mission_id: str | None = None,
                **doc_override) -> dict:
        now = datetime.now(timezone.utc)
        command = {"id": str(uuid.uuid4()), "missionId": mission_id or str(uuid.uuid4()),
                   "type": command_type,
                   "status": "queued", "priority": 10, "createdAt": instant(now),
                   "expiresAt": instant(now + expires_in)}
        if signed:
            doc = {"type": "asi.command", "schemaVersion": 1, "commandId": command["id"],
                   "missionId": command["missionId"], "aircraftId": aircraft_id,
                   "commandType": command_type, "priority": 10,
                   "createdAt": command["createdAt"], "expiresAt": command["expiresAt"]}
            doc.update(doc_override)
            command["authorization"] = self.signed(doc, sign_with=sign_with)
        return command


def _sorted(value):
    if isinstance(value, dict):
        return {k: _sorted(value[k]) for k in sorted(value)}
    if isinstance(value, list):
        return [_sorted(v) for v in value]
    return value


def ago(**kw) -> datetime:
    return datetime.now(timezone.utc) - timedelta(**kw)
