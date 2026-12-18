"""Mission key trust, envelope verification and synchronisation (fake backend)."""

import base64
import json
import time
import uuid
from datetime import datetime, timedelta, timezone

import pytest

from app.communication.client import BackendClient
from app.communication.signing import DeviceSigner
from app.core.config import BackendSettings, MissionSettings
from app.mission import verifier as V
from app.mission.keys import KeyError_, KeyStore
from app.mission.sync import MissionSync
from tests.unit.storage_helpers import temp_outbox
from tests.unit.fake_backend import FakeBackend
from tests.unit.mission_factory import KEY_ID, Signer, ago

DEVICE = "ASI-TEST-01"
DKEY = bytes(range(32))
NOW = datetime.now(timezone.utc)


@pytest.fixture
def signer():
    return Signer()


@pytest.fixture
def keys(signer):
    return KeyStore([KEY_ID], {KEY_ID: signer.spki_b64})


def verify(envelope, keys, now=None, max_age_s=3600, future=300, aircraft=DEVICE,
           require_assignment=True):
    return V.verify_envelope(envelope, keys, now or datetime.now(timezone.utc),
                             aircraft_id=aircraft, max_age_s=max_age_s,
                             future_tolerance_s=future, require_assignment=require_assignment)


# ---- verification -------------------------------------------------------------------------
def test_valid_mission_is_verified(signer, keys):
    env = signer.envelope(version=7)
    out = verify(env, keys)
    assert isinstance(out, V.VerifiedMission)
    assert out.mission_id == env["id"] and out.version == 7 and out.key_id == KEY_ID
    assert out.manifest.payload.waypoints[0].altitude == 40.0


def test_signature_by_another_key_is_rejected(signer, keys):
    out = verify(signer.envelope(sign_with=Signer()), keys)
    assert out.reason == V.BAD_SIGNATURE


def test_tampered_manifest_is_rejected(signer, keys):
    env = signer.envelope()
    env["manifest"] = env["manifest"].replace('"altitude":40.0', '"altitude":41.0', 1)
    assert verify(env, keys).reason == V.BAD_SIGNATURE


def test_whitespace_change_breaks_the_signature(signer, keys):
    env = signer.envelope()
    env["manifest"] = env["manifest"].replace(",", ", ", 1)
    assert verify(env, keys).reason == V.BAD_SIGNATURE


def test_unsigned_mission_is_rejected(signer, keys):
    env = signer.envelope()
    env["signature"] = ""
    assert verify(env, keys).reason == V.BAD_SIGNATURE
    del env["signature"]
    assert verify(env, keys).reason == V.INVALID_ENVELOPE


def test_unknown_key_id_is_rejected(signer, keys):
    assert verify(signer.envelope(key_id="rogue-key"), keys).reason == V.UNKNOWN_KEY_ID


def test_trusted_id_without_a_loaded_key_is_key_unavailable(signer):
    assert verify(signer.envelope(), KeyStore([KEY_ID], {})).reason == V.KEY_UNAVAILABLE


def test_expired_mission_is_rejected(signer, keys):
    env = signer.envelope(issued=ago(hours=2))
    assert verify(env, keys, max_age_s=3600).reason == V.MANIFEST_EXPIRED
    assert isinstance(verify(env, keys, max_age_s=3 * 3600), V.VerifiedMission)


def test_mission_issued_in_the_future_is_rejected(signer, keys):
    env = signer.envelope(issued=datetime.now(timezone.utc) + timedelta(hours=1))
    assert verify(env, keys).reason == V.ISSUED_IN_FUTURE
    soon = signer.envelope(issued=datetime.now(timezone.utc) + timedelta(seconds=60))
    assert isinstance(verify(soon, keys), V.VerifiedMission)


def test_mission_id_must_match_the_signed_manifest(signer, keys):
    other = str(uuid.uuid4())
    env = signer.envelope(manifest=signer.manifest(other))
    assert verify(env, keys).reason == V.MISSION_ID_MISMATCH


def test_manifest_naming_another_aircraft_is_rejected(signer, keys):
    """The backend manifest has no aircraft field; any extra field, including one that
    names a different aircraft, fails the strict schema (and is never trusted)."""
    env = signer.envelope(aircraftId="ASI-OTHER-99")
    out = verify(env, keys)
    assert out.reason == V.INVALID_MANIFEST_SCHEMA and "aircraftId" in out.detail


def test_unsupported_schema_version_is_rejected(signer, keys):
    assert verify(signer.envelope(schemaVersion=2), keys).reason == V.UNSUPPORTED_SCHEMA_VERSION


@pytest.mark.parametrize("payload_patch", [
    {"waypoints": [{"id": "x", "lat": 95.0, "lng": 0, "altitude": 40, "speed": 5, "loiter": 0,
                    "rfStartMHz": 200, "rfEndMHz": 300}]},
    {"polygon": [{"lat": 1, "lng": 1}]},
    {"params": {"altitude": 500.0}},
])
def test_invalid_payload_schema_is_rejected(signer, keys, payload_patch):
    from tests.unit.mission_factory import payload
    p = payload()
    for k, v in payload_patch.items():
        p[k] = dict(p[k], **v) if isinstance(v, dict) else v
    assert verify(signer.envelope(payload=p), keys).reason == V.INVALID_MANIFEST_SCHEMA


def test_signed_garbage_is_rejected_after_signature_check(signer, keys):
    assert verify(signer.envelope(manifest="not json"), keys).reason == V.INVALID_MANIFEST_JSON
    assert verify(signer.envelope(manifest="[1,2]"), keys).reason == V.INVALID_MANIFEST_SCHEMA


@pytest.mark.parametrize("env", [None, [], {"id": "not-a-uuid", "version": 1},
                                 {"id": str(uuid.uuid4()), "version": "3"},
                                 {"id": str(uuid.uuid4()), "version": -1}])
def test_malformed_envelopes_are_rejected(keys, env):
    assert verify(env, keys).reason == V.INVALID_ENVELOPE


# ---- key trust ----------------------------------------------------------------------------
def test_fetched_key_needs_a_trusted_id_and_ed25519(signer):
    ks = KeyStore([KEY_ID], {})
    with pytest.raises(KeyError_):
        ks.offer_fetched(dict(signer.keys_response(), keyId="other"))
    with pytest.raises(KeyError_):
        ks.offer_fetched(dict(signer.keys_response(), algorithm="RSA"))
    with pytest.raises(KeyError_):
        ks.offer_fetched(dict(signer.keys_response(), publicKey="AAAA"))
    assert ks.offer_fetched(signer.keys_response()).source == "fetched"
    assert isinstance(verify(signer.envelope(), ks), V.VerifiedMission)


def test_fetched_key_cannot_replace_a_pinned_key(signer, keys):
    impostor = Signer()
    with pytest.raises(KeyError_):
        keys.offer_fetched(impostor.keys_response())
    assert verify(impostor.envelope(), keys).reason == V.BAD_SIGNATURE


def test_pinned_key_must_be_ed25519_spki():
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
    der = ec.generate_private_key(ec.SECP256R1()).public_key().public_bytes(
        Encoding.DER, PublicFormat.SubjectPublicKeyInfo)
    with pytest.raises(KeyError_):
        KeyStore([], {"k": base64.b64encode(der).decode()})


# ---- sync ---------------------------------------------------------------------------------
class Sleeps(list):
    async def __call__(self, seconds):
        self.append(seconds)


class OffsetClock:
    """Outbox clock (epoch ms) that tests can move forward."""

    def __init__(self) -> None:
        self.offset_ms = 0

    def __call__(self) -> int:
        return int(time.time() * 1000) + self.offset_ms


def make_sync(fake, keys=None, now=None, outbox=None, **mission):
    s = BackendSettings(enabled=True, base_url="http://127.0.0.1:8080",
                        allow_plain_http_loopback=True,
                        device_key_base64=base64.b64encode(DKEY).decode(), max_attempts=2)
    client = BackendClient(s, DeviceSigner(DEVICE, DKEY), transport=fake.transport(),
                           sleep=Sleeps())
    ms = MissionSettings(**dict(dict(trusted_key_ids=[KEY_ID], max_manifest_age_s=3600),
                                **mission))
    keystore = keys if keys is not None else KeyStore(ms.trusted_key_ids, ms.pinned_public_keys)
    clock = now or (lambda: datetime.now(timezone.utc))
    return client, MissionSync(client, ms, keystore, clock, DEVICE, outbox or temp_outbox())


@pytest.fixture
def fake():
    return FakeBackend(devices={DEVICE: DKEY})


async def test_sync_fetches_key_verifies_and_uses_etag(fake, signer):
    fake.signing_key = signer.keys_response()
    env = signer.envelope()
    fake.missions = [env]
    client, sync = make_sync(fake)
    r = await sync.sync_once()
    assert r.accepted == [env["id"]] and env["id"] in sync.held
    assert "/api/v1/signing/keys" in fake.paths()
    sync_req = [q for q in fake.requests if q.url.path.endswith("/sync")][0]
    assert sync_req.headers["X-Device-Id"] == DEVICE
    r2 = await sync.sync_once()
    assert r2.not_modified and env["id"] in sync.held
    assert fake.requests[-1].headers["If-None-Match"] == sync.etag
    await client.close()


async def test_sync_works_with_pinned_key_when_key_endpoint_fails(fake, signer):
    fake.signing_key = None  # the real backend returns 500 when the public key is unset
    fake.missions = [signer.envelope()]
    client, sync = make_sync(fake, pinned_public_keys={KEY_ID: signer.spki_b64})
    r = await sync.sync_once()
    assert len(r.accepted) == 1
    await client.close()


async def test_key_unavailable_is_not_reported_and_sync_retries_without_etag(fake, signer):
    fake.missions = [signer.envelope()]
    client, sync = make_sync(fake)
    r = await sync.sync_once()
    assert r.rejected[0].reason == V.KEY_UNAVAILABLE and sync.etag is None and fake.acks == []
    fake.signing_key = signer.keys_response()  # key endpoint comes back
    r = await sync.sync_once()
    assert len(r.accepted) == 1
    await client.close()


async def test_invalid_missions_are_rejected_and_reported_once(fake, signer, keys):
    bad_sig = signer.envelope(sign_with=Signer())
    expired = signer.envelope(issued=ago(hours=5))
    wrong_key = signer.envelope(key_id="rogue")
    fake.missions = [bad_sig, expired, wrong_key]
    client, sync = make_sync(fake, keys=keys)
    r = await sync.sync_once()
    assert sync.held == {} and {x.reason for x in r.rejected} == {
        V.BAD_SIGNATURE, V.MANIFEST_EXPIRED, V.UNKNOWN_KEY_ID}
    assert len(fake.acks) == 1
    assert {(f["missionId"], f["reasonCode"]) for f in fake.acks[0]["failedMissions"]} == {
        (bad_sig["id"], V.BAD_SIGNATURE), (expired["id"], V.MANIFEST_EXPIRED),
        (wrong_key["id"], V.UNKNOWN_KEY_ID)}
    assert set(fake.acks[0]) == {"failedMissions", "aircraft"}  # nothing else is claimed
    sync.etag = None  # force a full re-delivery: still reported only once
    await sync.sync_once()
    assert len(fake.acks) == 1
    await client.close()


async def test_failure_report_is_retried_until_the_backend_answers(fake, signer, keys):
    """The backend de-duplicates failure reports, so an ambiguous failure is retried."""
    fake.missions = [signer.envelope(sign_with=Signer())]
    clock = OffsetClock()
    client, sync = make_sync(fake, keys=keys, outbox=temp_outbox(clock_ms=clock))
    fake.timeout_paths = {"/api/v1/drone/ack"}
    await sync.sync_once()
    assert fake.acks == []
    fake.timeout_paths = set()
    await sync.sync_once()
    assert fake.acks == []        # backing off: the report is not due yet
    clock.offset_ms += 400_000    # beyond the maximum report backoff
    await sync.sync_once()
    assert len(fake.acks) == 1
    await sync.sync_once()
    assert len(fake.acks) == 1  # delivered once, not re-sent afterwards
    await client.close()


async def test_failure_report_is_retried_when_rate_limited(fake, signer, keys):
    fake.missions = [signer.envelope(sign_with=Signer())]
    fake.rate_limits["ack"] = 0
    clock = OffsetClock()
    client, sync = make_sync(fake, keys=keys, outbox=temp_outbox(clock_ms=clock))
    await sync.sync_once()
    assert fake.acks == []
    fake.rate_limits["ack"] = 60
    clock.offset_ms += 400_000
    await sync.sync_once()
    assert len(fake.acks) == 1
    await client.close()


async def test_new_version_replaces_held_mission(fake, signer, keys):
    mid = str(uuid.uuid4())
    fake.missions = [signer.envelope(mid, version=3)]
    client, sync = make_sync(fake, keys=keys)
    await sync.sync_once()
    fake.missions = [signer.envelope(mid, version=4)]
    r = await sync.sync_once()
    assert r.accepted == [mid] and sync.held[mid].version == 4
    fake.missions = [signer.envelope(mid, version=2)]  # older version: ignored
    r = await sync.sync_once()
    assert sync.held[mid].version == 4 and r.accepted == []
    await client.close()


async def test_new_version_that_fails_verification_drops_the_old_one(fake, signer, keys):
    mid = str(uuid.uuid4())
    fake.missions = [signer.envelope(mid, version=3)]
    client, sync = make_sync(fake, keys=keys)
    await sync.sync_once()
    fake.missions = [signer.envelope(mid, version=4, sign_with=Signer())]
    r = await sync.sync_once()
    assert mid not in sync.held and r.rejected[0].reason == V.BAD_SIGNATURE
    await client.close()


@pytest.mark.parametrize("status", ["cancelled", "completed", "aborted"])
async def test_cancelled_or_ended_mission_is_dropped(fake, signer, keys, status):
    env = signer.envelope()
    fake.missions = [env]
    client, sync = make_sync(fake, keys=keys)
    await sync.sync_once()
    fake.missions = []
    fake.mission_updates = [{"id": env["id"], "status": status, "version": 4}]
    r = await sync.sync_once()
    assert r.ended == [(env["id"], status)] and sync.held == {}
    await client.close()


async def test_reassigned_mission_is_dropped(fake, signer, keys):
    a, b = signer.envelope(), signer.envelope()
    fake.missions = [a, b]
    client, sync = make_sync(fake, keys=keys)
    await sync.sync_once()
    fake.missions = [b]  # a was reassigned to another aircraft
    r = await sync.sync_once()
    assert r.unassigned == [a["id"]] and list(sync.held) == [b["id"]]
    await client.close()


async def test_absence_is_not_treated_as_reassignment_when_the_page_is_full(fake, signer, keys):
    first = [signer.envelope() for _ in range(10)]
    fake.missions = first
    client, sync = make_sync(fake, keys=keys)
    await sync.sync_once()
    fake.missions = first[1:] + [signer.envelope()]  # still 10: the 11th may be truncated
    r = await sync.sync_once()
    assert r.unassigned == [] and first[0]["id"] in sync.held
    await client.close()


async def test_held_mission_expires_while_unchanged(fake, signer, keys):
    clock = {"now": datetime.now(timezone.utc)}
    env = signer.envelope(issued=clock["now"] - timedelta(minutes=50))
    fake.missions = [env]
    client, sync = make_sync(fake, keys=keys, now=lambda: clock["now"])
    await sync.sync_once()
    assert env["id"] in sync.held
    clock["now"] += timedelta(minutes=20)
    r = await sync.sync_once()  # 304, but the manifest is now over the age limit
    assert r.not_modified and r.expired == [env["id"]] and sync.held == {}
    assert fake.acks[-1]["failedMissions"] == [{"missionId": env["id"],
                                                "reasonCode": V.MANIFEST_EXPIRED}]
    await client.close()


async def test_commands_are_never_executed_or_acknowledged(fake, signer, keys):
    fake.commands = [{"id": str(uuid.uuid4()), "missionId": str(uuid.uuid4()), "type": "rtl",
                      "status": "queued", "priority": 10, "createdAt": "x", "expiresAt": "y"}]
    client, sync = make_sync(fake, keys=keys)
    r = await sync.sync_once()
    await sync.sync_once()
    assert r.commands_seen == 1 and fake.acks == []
    await client.close()


async def test_malformed_sync_body_changes_nothing(fake, signer, keys):
    env = signer.envelope()
    fake.missions = [env]
    client, sync = make_sync(fake, keys=keys)
    await sync.sync_once()
    fake.missions = "nope"
    await sync.sync_once()
    assert env["id"] in sync.held
    await client.close()


async def test_sync_survives_network_interruption_and_recovers(fake, signer, keys):
    env = signer.envelope()
    fake.missions = [env]
    fake.down = True
    client, sync = make_sync(fake, keys=keys)
    from app.communication.client import TransientError
    with pytest.raises(TransientError):
        await sync.sync_once()
    assert sync.held == {}
    fake.down = False
    await sync.sync_once()
    assert env["id"] in sync.held
    await client.close()


async def test_sync_body_from_the_real_backend_shape_is_accepted(fake, signer, keys):
    """Shape copied from MissionController.sync: Map.of keys, Base64 fields, long version."""
    env = signer.envelope(version=5)
    body = json.loads(json.dumps({"missions": [env], "missionUpdates": [], "commands": []}))
    client, sync = make_sync(fake, keys=keys)
    r = sync.apply(body)
    assert r.accepted == [env["id"]]
    await client.close()


# ---- signed assignment ---------------------------------------------------------------------
def test_mission_without_signed_assignment_is_rejected_unless_allowed(signer, keys):
    env = signer.envelope(assignment=None)
    assert verify(env, keys).reason == V.MISSING_ASSIGNMENT
    assert isinstance(verify(env, keys, require_assignment=False), V.VerifiedMission)


def test_assignment_for_another_aircraft_is_rejected(signer, keys):
    env = signer.envelope(assignment={"aircraft_id": "ASI-OTHER-99"})
    out = verify(env, keys)
    assert out.reason == V.WRONG_AIRCRAFT and "ASI-OTHER-99" in out.detail


def test_assignment_signed_by_another_key_is_rejected(signer, keys):
    env = signer.envelope(assignment_sign_with=Signer())
    assert verify(env, keys).reason == V.BAD_ASSIGNMENT_SIGNATURE


def test_tampered_assignment_document_is_rejected(signer, keys):
    env = signer.envelope()
    env["assignment"]["document"] = env["assignment"]["document"].replace(DEVICE, DEVICE + "X")
    assert verify(env, keys).reason == V.BAD_ASSIGNMENT_SIGNATURE


def test_assignment_with_untrusted_key_id_is_rejected(signer, keys):
    env = signer.envelope()
    env["assignment"]["keyId"] = "rogue"
    assert verify(env, keys).reason == V.UNKNOWN_KEY_ID


@pytest.mark.parametrize("override", [
    {"missionVersion": 99},                       # version differs from the envelope
    {"manifestSha256": "0" * 64},                 # bound to another manifest
    {"missionId": str(uuid.uuid4())},             # bound to another mission
])
def test_assignment_must_bind_this_mission_version_and_manifest(signer, keys, override):
    assert verify(signer.envelope(assignment=override), keys).reason == V.ASSIGNMENT_MISMATCH


def test_envelope_version_change_without_new_assignment_is_rejected(signer, keys):
    env = signer.envelope(version=3)
    env["version"] = 4  # unsigned field changed in transit
    assert verify(env, keys).reason == V.ASSIGNMENT_MISMATCH


def test_expired_and_future_assignments_are_rejected(signer, keys):
    expired = signer.envelope(assignment={"assigned": ago(hours=3), "ttl": timedelta(hours=2)})
    assert verify(expired, keys, max_age_s=10 * 3600).reason == V.ASSIGNMENT_EXPIRED
    future = signer.envelope(assignment={"assigned": datetime.now(timezone.utc) + timedelta(hours=1)})
    assert verify(future, keys).reason == V.ASSIGNMENT_NOT_YET_VALID


@pytest.mark.parametrize("override", [{"type": "asi.command"}, {"schemaVersion": 2},
                                      {"extra": 1}, {"missionVersion": "3"}])
def test_malformed_assignment_is_rejected(signer, keys, override):
    assert verify(signer.envelope(assignment=override), keys).reason == V.INVALID_ASSIGNMENT


async def test_held_mission_expires_at_its_signed_assignment_expiry(fake, signer, keys):
    clock = {"now": datetime.now(timezone.utc)}
    env = signer.envelope(assignment={"assigned": clock["now"] - timedelta(minutes=5),
                                      "ttl": timedelta(minutes=10)})
    fake.missions = [env]
    client, sync = make_sync(fake, keys=keys, now=lambda: clock["now"],
                             max_manifest_age_s=86400)
    await sync.sync_once()
    assert env["id"] in sync.held
    clock["now"] += timedelta(minutes=6)
    r = await sync.sync_once()
    assert r.expired == [env["id"]]
    assert fake.acks[-1]["failedMissions"] == [{"missionId": env["id"],
                                                "reasonCode": V.ASSIGNMENT_EXPIRED}]
    await client.close()


async def test_reassignment_to_another_aircraft_with_new_assignment_is_rejected(fake, signer, keys):
    """If a sync ever returned a mission signed for another aircraft, it is not held."""
    env = signer.envelope(assignment={"aircraft_id": "ASI-OTHER-99"})
    fake.missions = [env]
    client, sync = make_sync(fake, keys=keys)
    r = await sync.sync_once()
    assert sync.held == {} and r.rejected[0].reason == V.WRONG_AIRCRAFT
    await client.close()


# ---- command authorisation (verified and logged; never executed in Stage 4) --------------
def verify_cmd(command, keys, aircraft=DEVICE):
    return V.verify_command(command, keys, datetime.now(timezone.utc), aircraft_id=aircraft)


def test_signed_command_is_verified(signer, keys):
    out = verify_cmd(signer.command(), keys)
    assert isinstance(out, V.VerifiedCommand) and out.command_type == "rtl"


@pytest.mark.parametrize("make, reason", [
    (lambda s: s.command(signed=False), V.MISSING_AUTHORIZATION),
    (lambda s: s.command(sign_with=Signer()), V.BAD_COMMAND_SIGNATURE),
    (lambda s: s.command(aircraft_id="ASI-OTHER-99"), V.WRONG_AIRCRAFT),
    (lambda s: s.command(commandType="abort"), V.COMMAND_MISMATCH),
    (lambda s: s.command(expires_in=timedelta(seconds=-1)), V.COMMAND_EXPIRED),
    (lambda s: s.command(extra=True), V.INVALID_COMMAND),
])
def test_invalid_commands_are_rejected(signer, keys, make, reason):
    assert verify_cmd(make(signer), keys).reason == reason


def test_command_whose_unsigned_type_was_changed_is_rejected(signer, keys):
    command = signer.command(command_type="loiter")
    command["type"] = "abort"
    assert verify_cmd(command, keys).reason == V.COMMAND_MISMATCH


async def test_sync_hands_commands_to_the_processor_and_never_acks_itself(fake, signer, keys):
    good, bad = signer.command(), signer.command(sign_with=Signer())
    fake.commands = [good, bad]
    client, sync = make_sync(fake, keys=keys)
    r = await sync.sync_once()           # no processor attached: logged and ignored
    assert r.commands_seen == 2 and fake.acks == []
    handed = []
    sync.command_handler = handed.append
    sync.etag = None
    await sync.sync_once()
    assert [c["id"] for c in handed] == [good["id"], bad["id"]] and fake.acks == []
    await client.close()
