"""Mission envelope and command verification. Pure: no I/O, so every rule is unit-testable.

A mission envelope from ``GET /missions/sync`` is::

    {id, manifest (JSON string), signature, hmac, keyId, version,
     assignment: {document (JSON string), signature, keyId}}

* ``manifest`` is signed at submit time (before any aircraft is chosen).
* ``assignment`` is the backend's signed binding of that manifest to one aircraft
  (``type = asi.mission-assignment``, schema 1): ``missionId``, ``aircraftId``,
  ``missionVersion``, ``manifestSha256``, ``assignedAt``, ``expiresAt``.

Order of checks (the first failure wins and becomes the reason code):

1. envelope shape                                   -> invalid_envelope
2. manifest key trusted and loaded                  -> unknown_key_id / key_unavailable
3. Ed25519 signature over the exact manifest bytes  -> bad_signature
4. manifest JSON, schema version, schema            -> invalid_manifest_json /
                                                       unsupported_schema_version /
                                                       invalid_manifest_schema
5. manifest missionId equals envelope id            -> mission_id_mismatch
6. issuedAt not in the future, within the local age -> issued_in_future / manifest_expired
7. signed assignment present (when required)        -> missing_assignment
8. assignment key and signature                     -> unknown_key_id / key_unavailable /
                                                       bad_assignment_signature
9. assignment schema                                -> invalid_assignment
10. assignment names this aircraft                  -> wrong_aircraft
11. assignment binds this manifest, id and version  -> assignment_mismatch
12. assignment validity window                      -> assignment_not_yet_valid /
                                                       assignment_expired

Signatures are verified on the bytes as received, before parsing, so nothing unsigned is
ever interpreted. The manifest ``hmac`` uses a backend-only key and is not used.

Commands carry ``authorization: {document, signature, keyId}`` (``type = asi.command``).
``verify_command`` checks it the same way. Stage 4 still executes no command.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import json
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Literal
from uuid import UUID

from cryptography.exceptions import InvalidSignature
from pydantic import BaseModel, ConfigDict, Field, StrictInt, ValidationError

from app.mission.keys import KeyStore
from app.mission.schema import SUPPORTED_SCHEMA_VERSION, Manifest

# Reason codes are sent to the backend as failedMissions[].reasonCode (max 120 chars).
INVALID_ENVELOPE = "invalid_envelope"
UNKNOWN_KEY_ID = "unknown_key_id"
REVOKED_KEY = "revoked_key"
KEY_UNAVAILABLE = "key_unavailable"
BAD_SIGNATURE = "bad_signature"
INVALID_MANIFEST_JSON = "invalid_manifest_json"
UNSUPPORTED_SCHEMA_VERSION = "unsupported_schema_version"
INVALID_MANIFEST_SCHEMA = "invalid_manifest_schema"
MISSION_ID_MISMATCH = "mission_id_mismatch"
ISSUED_IN_FUTURE = "issued_in_future"
MANIFEST_EXPIRED = "manifest_expired"
MISSING_ASSIGNMENT = "missing_assignment"
BAD_ASSIGNMENT_SIGNATURE = "bad_assignment_signature"
INVALID_ASSIGNMENT = "invalid_assignment"
WRONG_AIRCRAFT = "wrong_aircraft"
ASSIGNMENT_MISMATCH = "assignment_mismatch"
ASSIGNMENT_NOT_YET_VALID = "assignment_not_yet_valid"
ASSIGNMENT_EXPIRED = "assignment_expired"

# Command rejection reasons (logged; reported to the backend only from Stage 6).
MISSING_AUTHORIZATION = "missing_authorization"
BAD_COMMAND_SIGNATURE = "bad_command_signature"
INVALID_COMMAND = "invalid_command"
COMMAND_MISMATCH = "command_mismatch"
COMMAND_EXPIRED = "command_expired"
COMMAND_NOT_YET_VALID = "command_not_yet_valid"
INVALID_PARAMETERS = "invalid_parameters"


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class Assignment(_Strict):
    type: Literal["asi.mission-assignment"]
    schemaVersion: Literal[1]
    missionId: UUID
    aircraftId: str = Field(min_length=1, max_length=64)
    missionVersion: StrictInt = Field(ge=0)
    manifestSha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    assignedAt: datetime
    expiresAt: datetime


class CommandAuthorization(_Strict):
    type: Literal["asi.command"]
    schemaVersion: Literal[1]
    commandId: UUID
    missionId: UUID
    aircraftId: str = Field(min_length=1, max_length=64)
    commandType: str = Field(min_length=1, max_length=32)
    priority: StrictInt
    createdAt: datetime
    expiresAt: datetime


@dataclass(frozen=True)
class VerifiedMission:
    mission_id: str
    version: int
    key_id: str
    manifest: Manifest
    manifest_sha256: str
    assignment: Assignment | None = None

    def expires_at(self, max_age_s: float) -> datetime:
        """Earliest of the local manifest age limit and the signed assignment expiry."""
        local = self.manifest.issuedAt + timedelta(seconds=max_age_s)
        if self.assignment is None:
            return local
        return min(local, self.assignment.expiresAt)


@dataclass(frozen=True)
class Rejection:
    mission_id: str | None
    version: int | None
    reason: str
    detail: str = ""


@dataclass(frozen=True)
class VerifiedCommand:
    command_id: str
    mission_id: str
    command_type: str
    expires_at: datetime


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def envelope_identity(envelope: object) -> tuple[str | None, int | None]:
    if not isinstance(envelope, dict):
        return None, None
    mid, ver = envelope.get("id"), envelope.get("version")
    try:
        mid = str(UUID(str(mid))) if mid is not None else None
    except ValueError:
        mid = None
    return mid, ver if isinstance(ver, int) and not isinstance(ver, bool) else None


def _check_signed(signed: object, keys: KeyStore, text_field: str,
                  bad_signature: str, invalid: str) -> tuple[bytes | None, str | None, str]:
    """Verify ``{<text_field>, signature, keyId}``. Returns (bytes, None, key_id) or
    (None, reason, detail)."""
    if not isinstance(signed, dict):
        return None, invalid, "not an object"
    text, signature_b64, key_id = signed.get(text_field), signed.get("signature"), signed.get("keyId")
    if not (isinstance(text, str) and text and isinstance(signature_b64, str)
            and isinstance(key_id, str)):
        return None, invalid, f"{text_field}/signature/keyId missing"
    try:
        signature = base64.b64decode(signature_b64, validate=True)
    except (binascii.Error, ValueError):
        return None, invalid, "signature is not Base64"
    if keys.is_revoked(key_id):
        return None, REVOKED_KEY, f"keyId {key_id[:64]!r} is revoked"
    if not keys.is_trusted_id(key_id):
        return None, UNKNOWN_KEY_ID, f"keyId {key_id[:64]!r} is not trusted for {keys.purpose}"
    trusted = keys.get(key_id)
    if trusted is None:
        return None, KEY_UNAVAILABLE, f"no public key loaded for {key_id[:64]!r}"
    data = text.encode("utf-8")
    try:
        trusted.key.verify(signature, data)
    except InvalidSignature:
        return None, bad_signature, ""
    return data, None, key_id


def _first_error(exc: ValidationError) -> str:
    first = exc.errors()[0]
    return ".".join(str(p) for p in first["loc"]) + f": {first['type']}"


def verify_envelope(envelope: object, keys: KeyStore, now: datetime, *, aircraft_id: str,
                    max_age_s: float, future_tolerance_s: float,
                    require_assignment: bool = True) -> VerifiedMission | Rejection:
    mission_id, version = envelope_identity(envelope)

    def reject(reason: str, detail: str = "") -> Rejection:
        return Rejection(mission_id, version, reason, detail)

    # 1. envelope shape
    if not isinstance(envelope, dict) or mission_id is None or version is None or version < 0:
        return reject(INVALID_ENVELOPE, "id/version missing or malformed")

    # 2./3. manifest key and signature over the exact bytes received
    manifest_bytes, reason, detail = _check_signed(envelope, keys, "manifest", BAD_SIGNATURE,
                                                   INVALID_ENVELOPE)
    if manifest_bytes is None:
        return reject(reason or INVALID_ENVELOPE, detail)
    key_id = detail

    # 4. schema
    try:
        raw = json.loads(manifest_bytes)
    except ValueError:
        return reject(INVALID_MANIFEST_JSON)
    if not isinstance(raw, dict):
        return reject(INVALID_MANIFEST_SCHEMA, "manifest is not an object")
    schema_version = raw.get("schemaVersion")
    if schema_version != SUPPORTED_SCHEMA_VERSION or isinstance(schema_version, bool):
        return reject(UNSUPPORTED_SCHEMA_VERSION, f"schemaVersion={schema_version!r}")
    try:
        manifest = Manifest.model_validate(raw)
    except ValidationError as exc:
        return reject(INVALID_MANIFEST_SCHEMA, _first_error(exc))

    # 5. identity binding between envelope and signed content
    if str(manifest.missionId) != mission_id:
        return reject(MISSION_ID_MISMATCH)

    # 6. manifest age (local operational limit)
    issued = manifest.issuedAt
    if issued.tzinfo is None:
        return reject(INVALID_MANIFEST_SCHEMA, "issuedAt has no time zone")
    if issued - now > timedelta(seconds=future_tolerance_s):
        return reject(ISSUED_IN_FUTURE)
    if now - issued > timedelta(seconds=max_age_s):
        return reject(MANIFEST_EXPIRED, f"issued {issued.astimezone(timezone.utc).isoformat()}")

    manifest_sha = _sha256(manifest_bytes)

    # 7.-12. signed assignment
    signed_assignment = envelope.get("assignment")
    if signed_assignment is None:
        if require_assignment:
            return reject(MISSING_ASSIGNMENT)
        return VerifiedMission(mission_id, version, key_id, manifest, manifest_sha)
    doc_bytes, reason, detail = _check_signed(signed_assignment, keys, "document",
                                              BAD_ASSIGNMENT_SIGNATURE, INVALID_ASSIGNMENT)
    if doc_bytes is None:
        return reject(reason or INVALID_ASSIGNMENT, detail)
    try:
        assignment = Assignment.model_validate_json(doc_bytes)
    except ValidationError as exc:
        return reject(INVALID_ASSIGNMENT, _first_error(exc))
    if assignment.assignedAt.tzinfo is None or assignment.expiresAt.tzinfo is None:
        return reject(INVALID_ASSIGNMENT, "timestamps need a time zone")
    if assignment.aircraftId != aircraft_id:
        return reject(WRONG_AIRCRAFT, f"assigned to {assignment.aircraftId[:64]!r}")
    if (str(assignment.missionId) != mission_id or assignment.missionVersion != version
            or assignment.manifestSha256 != manifest_sha):
        return reject(ASSIGNMENT_MISMATCH)
    if assignment.assignedAt - now > timedelta(seconds=future_tolerance_s):
        return reject(ASSIGNMENT_NOT_YET_VALID)
    if now >= assignment.expiresAt:
        return reject(ASSIGNMENT_EXPIRED,
                      f"expired {assignment.expiresAt.astimezone(timezone.utc).isoformat()}")
    return VerifiedMission(mission_id, version, key_id, manifest, manifest_sha, assignment)


COMMAND_FIELDS = frozenset({"id", "missionId", "type", "status", "priority", "createdAt",
                            "expiresAt", "authorization"})


def verify_command(command: object, keys: KeyStore, now: datetime, *, aircraft_id: str,
                   future_tolerance_s: float = 5.0,
                   max_age_s: float | None = None) -> VerifiedCommand | Rejection:
    """Check a command's signed authorisation against the **command** key store.

    Rules: known fields only (the backend's commands carry no parameters, so any extra
    field is ``invalid_parameters``); signature by a trusted, unrevoked command key; strict
    signed document; this aircraft; signed id/mission/type equal to the delivered fields;
    created not in the future (beyond ``future_tolerance_s``) and, if ``max_age_s`` is
    set, not older than that; not expired."""
    cid = command.get("id") if isinstance(command, dict) else None
    cid = str(cid) if cid is not None else None

    def reject(reason: str, detail: str = "") -> Rejection:
        return Rejection(cid, None, reason, detail)

    if not isinstance(command, dict) or cid is None:
        return reject(INVALID_COMMAND, "not an object")
    try:
        cid = str(UUID(cid))
    except ValueError:
        return reject(INVALID_COMMAND, "id is not a UUID")
    extra = set(command) - COMMAND_FIELDS
    if extra:
        return reject(INVALID_PARAMETERS, f"unexpected fields {sorted(extra)[:5]}")
    authorization = command.get("authorization")
    if authorization is None:
        return reject(MISSING_AUTHORIZATION)
    doc_bytes, reason, detail = _check_signed(authorization, keys, "document",
                                              BAD_COMMAND_SIGNATURE, INVALID_COMMAND)
    if doc_bytes is None:
        return reject(reason or INVALID_COMMAND, detail)
    try:
        doc = CommandAuthorization.model_validate_json(doc_bytes)
    except ValidationError as exc:
        return reject(INVALID_COMMAND, _first_error(exc))
    if doc.aircraftId != aircraft_id:
        return reject(WRONG_AIRCRAFT, f"for {doc.aircraftId[:64]!r}")
    if (str(doc.commandId) != cid or str(doc.missionId) != str(command.get("missionId"))
            or doc.commandType != command.get("type")):
        return reject(COMMAND_MISMATCH)
    if doc.createdAt.tzinfo is None or doc.expiresAt.tzinfo is None:
        return reject(INVALID_COMMAND, "timestamps need a time zone")
    if doc.createdAt - now > timedelta(seconds=future_tolerance_s):
        return reject(COMMAND_NOT_YET_VALID)
    if now >= doc.expiresAt:
        return reject(COMMAND_EXPIRED)
    if max_age_s is not None and now - doc.createdAt > timedelta(seconds=max_age_s):
        return reject(COMMAND_EXPIRED, "older than the local maximum command age")
    return VerifiedCommand(cid, str(doc.missionId), doc.commandType, doc.expiresAt)
