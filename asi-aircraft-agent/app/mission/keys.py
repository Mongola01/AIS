"""Mission verification key trust store (Ed25519).

Provisioning follows asi-backend DEVICE_API.md: ``GET /api/v1/signing/keys`` returns
``{keyId, algorithm, publicKey}`` with ``publicKey`` = Base64 Ed25519 SubjectPublicKeyInfo.

Trust rules:

* Only key IDs in ``mission.trusted_key_ids`` (or with a pinned key) are trusted.
* A pinned key (``mission.pinned_public_keys``) is used as-is; a fetched key with the same
  ID must be byte-identical, otherwise it is refused and the pinned key stays in force.
* A fetched key with an untrusted ID, a non-Ed25519 algorithm or unparsable bytes is refused.

Stage 6: every store has a **purpose** (``mission`` or ``command``). The backend lists its
keys in ``keys[]`` with a ``purpose``; a store accepts only keys of its own purpose (a
response without ``purpose`` describes the mission key, for older backends). Mission and
command trusted IDs must be disjoint (enforced in the configuration), so a mission key can
never verify a command and a command key can never verify a mission. ``revoked_key_ids``
are refused even when listed as trusted, and anything they signed is rejected
(``revoked_key``). Rotation: add the new key ID to the trusted list first, switch the
backend, then remove (or revoke) the old ID.
"""

from __future__ import annotations

import base64
from dataclasses import dataclass

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from cryptography.hazmat.primitives.serialization import (Encoding, PublicFormat,
                                                          load_der_public_key)

from app.core.logging import get_logger

log = get_logger("mission.keys")


class KeyError_(ValueError):
    """A key could not be accepted into the trust store."""


def load_spki_base64(value: str) -> Ed25519PublicKey:
    try:
        der = base64.b64decode(value.strip(), validate=True)
        key = load_der_public_key(der)
    except (ValueError, TypeError) as exc:
        raise KeyError_(f"public key is not valid Base64 SubjectPublicKeyInfo ({type(exc).__name__})") from None
    if not isinstance(key, Ed25519PublicKey):
        raise KeyError_("public key is not an Ed25519 key")
    return key


def _raw(key: Ed25519PublicKey) -> bytes:
    return key.public_bytes(Encoding.Raw, PublicFormat.Raw)


@dataclass(frozen=True)
class TrustedKey:
    key_id: str
    key: Ed25519PublicKey
    source: str  # "pinned" | "fetched"


class KeyStore:
    def __init__(self, trusted_key_ids: list[str], pinned: dict[str, str], *,
                 purpose: str = "mission", revoked_key_ids: list[str] | tuple[str, ...] = ()) -> None:
        if purpose not in ("mission", "command"):
            raise ValueError("purpose must be mission or command")
        self.purpose = purpose
        self._revoked = set(revoked_key_ids)
        self._trusted_ids = (set(trusted_key_ids) | set(pinned)) - self._revoked
        self._keys: dict[str, TrustedKey] = {}
        for key_id, value in pinned.items():
            if key_id in self._revoked:
                continue
            self._keys[key_id] = TrustedKey(key_id, load_spki_base64(value), "pinned")

    @property
    def key_ids(self) -> list[str]:
        return sorted(self._keys)

    def get(self, key_id: str) -> TrustedKey | None:
        return self._keys.get(key_id)

    def is_trusted_id(self, key_id: str) -> bool:
        return key_id in self._trusted_ids

    @property
    def trusted_ids(self) -> list[str]:
        return sorted(self._trusted_ids)

    def is_revoked(self, key_id: str) -> bool:
        return key_id in self._revoked

    def offer_response(self, body: object) -> list[TrustedKey]:
        """Offer every key of this store's purpose from a ``/signing/keys`` response.
        Keys of another purpose are ignored; a refused key raises ``KeyError_``."""
        if not isinstance(body, dict):
            raise KeyError_("signing key response is not an object")
        entries = body.get("keys")
        if not isinstance(entries, list):
            entries = [body]
        accepted = []
        for entry in entries:
            if not isinstance(entry, dict):
                continue
            purpose = entry.get("purpose", "mission")
            if purpose != self.purpose:
                continue
            key_id = entry.get("keyId")
            if isinstance(key_id, str) and key_id not in self._trusted_ids:
                continue  # not one of ours (e.g. a newer key not yet trusted): ignore quietly
            accepted.append(self.offer_fetched(entry))
        return accepted

    def offer_fetched(self, body: object) -> TrustedKey:
        """Accept one key description if it satisfies the trust rules."""
        if not isinstance(body, dict):
            raise KeyError_("signing key response is not an object")
        purpose = body.get("purpose", "mission")
        if purpose != self.purpose:
            raise KeyError_(f"key purpose {purpose!r} cannot be used for {self.purpose} signatures")
        key_id, algorithm, public = body.get("keyId"), body.get("algorithm"), body.get("publicKey")
        if not isinstance(key_id, str) or not isinstance(public, str):
            raise KeyError_("signing key response lacks keyId/publicKey")
        if algorithm != "Ed25519":
            raise KeyError_(f"unsupported mission signing algorithm {algorithm!r}")
        if key_id in self._revoked:
            raise KeyError_(f"key id {key_id!r} is revoked")
        if key_id not in self._trusted_ids:
            raise KeyError_(f"key id {key_id!r} is not in {self.purpose} trusted_key_ids")
        key = load_spki_base64(public)
        existing = self._keys.get(key_id)
        if existing is not None:
            if _raw(existing.key) != _raw(key):
                raise KeyError_(f"fetched key for {key_id!r} differs from the pinned/known key")
            return existing
        trusted = TrustedKey(key_id, key, "fetched")
        self._keys[key_id] = trusted
        log.info("mission.key_trusted", key_id=key_id, source="fetched", purpose=self.purpose)
        return trusted
