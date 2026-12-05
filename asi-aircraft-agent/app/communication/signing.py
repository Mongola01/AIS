"""Device request signing (HMAC-SHA256), matching the backend's DeviceAuthenticationFilter.

Signed bytes (UTF-8), see asi-backend DEVICE_API.md::

    timestamp LF nonce LF METHOD LF request-path LF raw-query LF body

``timestamp`` is Unix seconds, ``nonce`` is a fresh 16-128 character ``[A-Za-z0-9_-]``
token, and the body is the exact byte string sent. A signature is computed per attempt at
send time, so each retry carries a new nonce and timestamp.

The key is held privately and never appears in ``repr`` or logs.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import re
import secrets

NONCE_PATTERN = re.compile(r"^[A-Za-z0-9_-]{16,128}$")
DEVICE_ID_PATTERN = re.compile(r"^[A-Za-z0-9._-]{1,64}$")
MIN_KEY_BYTES = 32  # the backend refuses shorter device keys

HEADER_ID = "X-Device-Id"
HEADER_TIMESTAMP = "X-Device-Timestamp"
HEADER_NONCE = "X-Device-Nonce"
HEADER_SIGNATURE = "X-Device-Signature"


def new_nonce() -> str:
    """32 URL-safe characters (192 random bits); always matches NONCE_PATTERN."""
    return secrets.token_urlsafe(24)


def canonical_message(timestamp: str, nonce: str, method: str, path: str, query: str,
                      body: bytes) -> bytes:
    head = f"{timestamp}\n{nonce}\n{method.upper()}\n{path}\n{query}\n"
    return head.encode("utf-8") + body


def decode_device_key(key_base64: str) -> bytes:
    try:
        key = base64.b64decode(key_base64.strip(), validate=True)
    except (ValueError, TypeError):
        raise ValueError("device key is not valid Base64") from None
    if len(key) < MIN_KEY_BYTES:
        raise ValueError(f"device key must be at least {MIN_KEY_BYTES} bytes")
    return key


class DeviceSigner:
    def __init__(self, device_id: str, key: bytes) -> None:
        if not DEVICE_ID_PATTERN.match(device_id):
            raise ValueError("device id must match [A-Za-z0-9._-]{1,64}")
        if len(key) < MIN_KEY_BYTES:
            raise ValueError(f"device key must be at least {MIN_KEY_BYTES} bytes")
        self.device_id = device_id
        self.__key = bytes(key)

    def __repr__(self) -> str:
        return f"DeviceSigner(device_id={self.device_id!r}, key=<redacted>)"

    def signature(self, timestamp: str, nonce: str, method: str, path: str, query: str,
                  body: bytes) -> str:
        if not NONCE_PATTERN.match(nonce):
            raise ValueError("nonce must match [A-Za-z0-9_-]{16,128}")
        mac = hmac.new(self.__key, canonical_message(timestamp, nonce, method, path, query, body),
                       hashlib.sha256)
        return base64.b64encode(mac.digest()).decode("ascii")

    def headers(self, timestamp: int, method: str, path: str, query: str, body: bytes,
                nonce: str | None = None) -> dict[str, str]:
        nonce = nonce or new_nonce()
        ts = str(int(timestamp))
        return {
            HEADER_ID: self.device_id,
            HEADER_TIMESTAMP: ts,
            HEADER_NONCE: nonce,
            HEADER_SIGNATURE: self.signature(ts, nonce, method, path, query, body),
        }
