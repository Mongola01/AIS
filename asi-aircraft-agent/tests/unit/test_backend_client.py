"""Device request signing and the backend HTTP client, against the fake backend."""

import base64
import time

import httpx
import pytest

from app.communication.client import (AuthenticationError, BackendClient, RateLimitedError,
                                      RejectedError, TransientError, encode_json,
                                      parse_retry_after)
from app.communication.signing import (NONCE_PATTERN, DeviceSigner, canonical_message,
                                       decode_device_key, new_nonce)
from app.core.config import BackendSettings
from tests.unit.fake_backend import FakeBackend

DEVICE = "ASI-TEST-01"
KEY = bytes(range(32))
KEY_B64 = base64.b64encode(KEY).decode()


# ---- signing: byte-exact against vectors computed by the Java backend's algorithm --------
# Produced with JDK 21 javax.crypto.Mac("HmacSHA256") using the exact message construction
# in DeviceAuthenticationFilter (key = bytes 0..31).
JAVA_VECTORS = [
    ("1764892800", "nonce_ABCDEFGHIJ-0123", "POST", "/api/v1/telemetry/ingest", "",
     b'{"missionId":null,"telemetry":[],"rfDetections":[],"cameraDetections":[]}',
     "30kd1BPzBFZW0tcg8y8cPO9XCcoIKHnsZw+HNO6jQ1E="),
    ("1764892801", "nonce_ZYXWVUTSRQ-9876", "GET", "/api/v1/missions/sync", "", b"",
     "CfQGSYx5T57UsIQjEfNGWFrSM8T+GqHrrsUMz/AIYog="),
    ("1764892802", "n0nce-with_query-123", "GET", "/api/v1/missions/sync", "a=1&b=%C3%A9", b"",
     "d9HeXU+9oeZoefGhpoqfqmxwmmkPdk6fjL7sCywDxKA="),
]


@pytest.mark.parametrize("ts, nonce, method, path, query, body, expected", JAVA_VECTORS)
def test_signature_matches_java_backend_vectors(ts, nonce, method, path, query, body, expected):
    assert DeviceSigner(DEVICE, KEY).signature(ts, nonce, method, path, query, body) == expected


def test_canonical_message_layout():
    assert canonical_message("1", "n" * 16, "post", "/p", "", b"{}") == b"1\n" + b"n" * 16 + b"\nPOST\n/p\n\n{}"


def test_nonces_are_fresh_and_valid():
    nonces = {new_nonce() for _ in range(500)}
    assert len(nonces) == 500 and all(NONCE_PATTERN.match(n) for n in nonces)


def test_signer_refuses_short_keys_bad_ids_and_hides_key():
    with pytest.raises(ValueError):
        DeviceSigner(DEVICE, b"short")
    with pytest.raises(ValueError):
        DeviceSigner("bad id!", KEY)
    with pytest.raises(ValueError):
        decode_device_key(base64.b64encode(b"x" * 16).decode())
    with pytest.raises(ValueError):
        decode_device_key("not base64!!")
    signer = DeviceSigner(DEVICE, KEY)
    assert KEY_B64 not in repr(signer) and "redacted" in repr(signer)


def test_json_encoding_refuses_nan():
    with pytest.raises(ValueError):
        encode_json({"x": float("nan")})


@pytest.mark.parametrize("value, expected", [
    ("7", 7.0), ("0", 0.0), ("-3", 0.0), (None, None), ("garbage", None)])
def test_parse_retry_after_seconds(value, expected):
    assert parse_retry_after(value, time.time()) == expected


def test_parse_retry_after_http_date():
    now = 1_800_000_000.0
    header = "Fri, 15 Jan 2027 08:00:10 GMT"
    from email.utils import parsedate_to_datetime
    target = parsedate_to_datetime(header).timestamp()
    assert parse_retry_after(header, target - 10) == pytest.approx(10.0)
    assert parse_retry_after(header, now + 10**9) == 0.0


# ---- client -------------------------------------------------------------------------------
def settings(**kw):
    base = dict(enabled=True, base_url="http://127.0.0.1:8080", allow_plain_http_loopback=True,
                device_key_base64=KEY_B64, max_attempts=4, backoff_initial_s=1.0,
                backoff_max_s=8.0)
    base.update(kw)
    return BackendSettings(**base)


class Sleeps(list):
    async def __call__(self, seconds):
        self.append(seconds)


def make_client(fake, key=KEY, **kw):
    sleeps = Sleeps()
    client = BackendClient(settings(**kw), DeviceSigner(DEVICE, key), transport=fake.transport(),
                           sleep=sleeps)
    return client, sleeps


@pytest.fixture
def fake():
    return FakeBackend(devices={DEVICE: KEY})


async def test_authenticated_request_succeeds_and_is_signed(fake):
    client, sleeps = make_client(fake)
    resp = await client.post_json("/api/v1/drone/status", {"linkState": "connected"}, op="t")
    assert resp.status == 200 and resp.json() == {"accepted": True}
    req = fake.requests[0]
    assert req.headers["X-Device-Id"] == DEVICE
    assert NONCE_PATTERN.match(req.headers["X-Device-Nonce"])
    assert req.headers["Content-Type"] == "application/json"
    assert fake.status[DEVICE] == {"linkState": "connected"} and sleeps == []
    await client.close()


async def test_base_url_path_prefix_is_part_of_the_signed_path():
    seen = {}

    def handler(request):
        seen["path"] = request.url.path
        return httpx.Response(200, json={})
    client = BackendClient(settings(base_url="http://127.0.0.1:8080/gcs/"),
                           DeviceSigner(DEVICE, KEY), transport=httpx.MockTransport(handler))
    await client.post_json("/api/v1/drone/status", {}, op="t")
    assert seen["path"] == "/gcs/api/v1/drone/status"
    await client.close()


async def test_invalid_key_is_an_authentication_failure_without_retry(fake):
    client, sleeps = make_client(fake, key=b"\x01" * 32)
    with pytest.raises(AuthenticationError) as exc:
        await client.post_json("/api/v1/drone/status", {"linkState": "unknown"}, op="t")
    assert exc.value.status == 401 and exc.value.code == "device_authentication_failed"
    assert len(fake.requests) == 1 and sleeps == [] and client.stats.auth_failures == 1
    await client.close()


async def test_unknown_device_is_rejected(fake):
    fake.devices = {"SOMEONE-ELSE": KEY}
    client, _ = make_client(fake)
    with pytest.raises(AuthenticationError):
        await client.get_json("/api/v1/missions/sync", signed=True, op="t")
    await client.close()


async def test_clock_skew_is_corrected_from_server_time_and_retried_once(fake):
    fake.server_skew_s = 600  # backend clock 10 minutes ahead
    client, sleeps = make_client(fake)
    resp = await client.post_json("/api/v1/drone/status", {"linkState": "connected"}, op="t")
    assert resp.status == 200 and len(fake.requests) == 2
    assert client.clock_offset_s == pytest.approx(600, abs=2) and client.stats.clock_corrections == 1
    n1, n2 = (r.headers["X-Device-Nonce"] for r in fake.requests)
    assert n1 != n2 and sleeps == []
    # subsequent requests use the learned offset directly
    await client.post_json("/api/v1/drone/status", {"linkState": "connected"}, op="t")
    assert len(fake.requests) == 3
    await client.close()


async def test_auth_failure_with_small_skew_is_not_retried(fake):
    fake.server_skew_s = 5
    client, _ = make_client(fake, key=b"\x02" * 32)
    with pytest.raises(AuthenticationError):
        await client.post_json("/api/v1/drone/status", {"linkState": "connected"}, op="t")
    assert len(fake.requests) == 1
    await client.close()


async def test_429_honours_retry_after_then_succeeds(fake):
    fake.retry_after = "7"
    fake.statuses_next = [429]
    client, sleeps = make_client(fake)
    resp = await client.post_json("/api/v1/drone/status", {"linkState": "connected"}, op="t")
    assert resp.status == 200 and sleeps == [7.0] and client.stats.rate_limited == 1
    await client.close()


async def test_429_retry_after_is_capped(fake):
    fake.retry_after = "100000"
    fake.statuses_next = [429]
    client, sleeps = make_client(fake, retry_after_max_s=30)
    await client.post_json("/api/v1/drone/status", {"linkState": "connected"}, op="t")
    assert sleeps == [30.0]
    await client.close()


async def test_429_without_retry_after_uses_backoff_and_gives_up(fake):
    fake.rate_limits["status"] = 0  # the real backend sends no Retry-After header
    client, sleeps = make_client(fake, max_attempts=3)
    with pytest.raises(RateLimitedError) as exc:
        await client.post_json("/api/v1/drone/status", {"linkState": "connected"}, op="t")
    assert exc.value.retry_after_s is None and len(fake.requests) == 3
    assert len(sleeps) == 2 and all(0 <= s <= 2.0 for s in sleeps)
    await client.close()


async def test_server_errors_are_retried_with_fresh_nonces(fake):
    fake.statuses_next = [503, 500]
    client, sleeps = make_client(fake)
    resp = await client.post_json("/api/v1/drone/status", {"linkState": "connected"}, op="t")
    assert resp.status == 200 and len(sleeps) == 2
    nonces = [r.headers["X-Device-Nonce"] for r in fake.requests]
    assert len(set(nonces)) == 3 and fake.auth_failures == 0
    await client.close()


async def test_backend_unavailable_raises_transient_after_attempts(fake):
    fake.down = True
    client, sleeps = make_client(fake, max_attempts=3)
    with pytest.raises(TransientError) as exc:
        await client.get_json("/api/v1/missions/sync", signed=True, op="t")
    assert exc.value.code == "connect_failed" and len(fake.requests) == 3 and len(sleeps) == 2
    await client.close()


async def test_timeouts_are_retried_then_recover(fake):
    fake.timeouts_next = 2
    client, sleeps = make_client(fake)
    resp = await client.get_json("/api/v1/missions/sync", signed=True, op="t")
    assert resp.status == 200 and len(sleeps) == 2
    await client.close()


async def test_real_timeout_from_transport_is_transient():
    async def slow(_request):
        raise httpx.ConnectTimeout("connect timeout")
    client = BackendClient(settings(max_attempts=2), DeviceSigner(DEVICE, KEY),
                           transport=httpx.MockTransport(slow), sleep=Sleeps())
    with pytest.raises(TransientError):
        await client.get_json("/api/v1/missions/sync", signed=True, op="t")
    await client.close()


async def test_non_idempotent_request_is_not_retried_on_ambiguous_failures(fake):
    fake.timeouts_next = 1
    client, sleeps = make_client(fake)
    with pytest.raises(TransientError):
        await client.post_json("/api/v1/drone/ack", {"failedMissions": []}, op="t",
                               idempotent=False)
    assert len(fake.requests) == 1
    fake.statuses_next = [500]
    with pytest.raises(TransientError):
        await client.post_json("/api/v1/drone/ack", {"failedMissions": []}, op="t",
                               idempotent=False)
    assert len(fake.requests) == 2 and fake.acks == []
    await client.close()


async def test_non_idempotent_request_is_retried_when_it_never_reached_the_server(fake):
    fake.down = True
    client, sleeps = make_client(fake, max_attempts=2)
    with pytest.raises(TransientError):
        await client.post_json("/api/v1/drone/ack", {"failedMissions": []}, op="t",
                               idempotent=False)
    assert len(fake.requests) == 2
    fake.down = False
    await client.post_json("/api/v1/drone/ack", {"failedMissions": []}, op="t", idempotent=False)
    assert len(fake.acks) == 1
    await client.close()


async def test_bad_request_is_rejected_without_retry(fake):
    client, sleeps = make_client(fake)
    with pytest.raises(RejectedError) as exc:
        await client.post_json("/api/v1/drone/status", {"linkState": "sideways"}, op="t")
    assert exc.value.status == 400 and exc.value.code == "invalid_request" and sleeps == []
    await client.close()


async def test_redirects_are_not_followed():
    def handler(request):
        return httpx.Response(302, headers={"Location": "http://evil.example/"})
    client = BackendClient(settings(), DeviceSigner(DEVICE, KEY),
                           transport=httpx.MockTransport(handler))
    with pytest.raises(RejectedError):
        await client.get_json("/api/v1/missions/sync", signed=True, op="t")
    await client.close()


async def test_unsigned_request_carries_no_device_headers(fake):
    client, _ = make_client(fake)
    fake.signing_key = {"keyId": "k", "algorithm": "Ed25519", "publicKey": "x"}
    await client.get_json("/api/v1/signing/keys", signed=False, op="t")
    assert "X-Device-Signature" not in fake.requests[-1].headers
    await client.close()


def test_tls_verification_cannot_be_disabled():
    """There is no setting that turns certificate verification off."""
    assert not any("verify" in name or "insecure" in name for name in BackendSettings.model_fields)
