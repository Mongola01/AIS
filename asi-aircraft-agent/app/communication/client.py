"""Outbound-only HTTP client for the ASI-GCS backend device API.

* Every request to a device route is signed at send time (new nonce and timestamp per
  attempt; see ``signing.py``). The JSON body is serialised once and the exact bytes are
  both signed and sent.
* TLS verification is always on (optionally with an extra CA bundle). Plain HTTP is
  accepted only for a loopback host when explicitly allowed (checked in config).
* Retries: transport errors, timeouts, 408/5xx and 429 are transient. 429 honours
  ``Retry-After`` (seconds or HTTP date) when the backend sends it; otherwise capped
  exponential backoff with full jitter. Requests that are not idempotent (``/drone/ack``
  inserts an event row per failure report) are retried only when the request provably
  did not reach the application: connection failures, 429 and pre-controller 401s.
* 401: when ``X-Server-Time`` shows a clock difference above the threshold, the signing
  offset is corrected and the request retried once. Otherwise it is an authentication
  failure and is not retried.
* Logs carry route, status, attempt and timings, never headers, bodies or key material.
"""

from __future__ import annotations

import asyncio
import email.utils
import json
import random
import time
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable
from urllib.parse import urlsplit

import httpx

from app.communication.signing import DeviceSigner
from app.core.config import BackendSettings
from app.core.logging import get_logger

log = get_logger("backend")

JSON_HEADERS = {"Content-Type": "application/json", "Accept": "application/json"}
USER_AGENT = "asi-aircraft-agent/0.4"


class BackendError(Exception):
    """Base class. ``status`` is the HTTP status, or None for transport failures."""

    def __init__(self, message: str, status: int | None = None, code: str | None = None) -> None:
        super().__init__(message)
        self.status = status
        self.code = code


class TransientError(BackendError):
    """Worth retrying later: network, timeout, 5xx, rate limit."""


class RateLimitedError(TransientError):
    def __init__(self, message: str, retry_after_s: float | None) -> None:
        super().__init__(message, status=429, code="too_many_requests")
        self.retry_after_s = retry_after_s


class AuthenticationError(BackendError):
    """The backend refused the device credentials (not fixed by clock correction)."""


class RejectedError(BackendError):
    """The backend rejected the request itself (400/403/404/409/413...). Do not retry."""


@dataclass
class BackendResponse:
    status: int
    headers: dict[str, str]
    content: bytes = b""
    elapsed_ms: float = 0.0
    attempts: int = 1

    def json(self) -> Any:
        return json.loads(self.content) if self.content else None

    @property
    def not_modified(self) -> bool:
        return self.status == 304


def encode_json(payload: Any) -> bytes:
    """Compact JSON; NaN/Infinity are refused (the backend cannot parse them)."""
    return json.dumps(payload, separators=(",", ":"), ensure_ascii=False,
                      allow_nan=False).encode("utf-8")


def parse_retry_after(value: str | None, now_epoch: float) -> float | None:
    if not value:
        return None
    value = value.strip()
    try:
        return max(0.0, float(value))
    except ValueError:
        pass
    try:
        when = email.utils.parsedate_to_datetime(value)
    except (TypeError, ValueError):
        return None
    if when is None:
        return None
    return max(0.0, when.timestamp() - now_epoch)


def _error_code(content: bytes) -> str | None:
    try:
        body = json.loads(content)
    except (ValueError, UnicodeDecodeError):
        return None
    if isinstance(body, dict) and isinstance(body.get("error"), str):
        return body["error"][:64]
    return None


@dataclass
class ClientStats:
    requests: int = 0
    successes: int = 0
    transient_failures: int = 0
    auth_failures: int = 0
    rejections: int = 0
    rate_limited: int = 0
    clock_corrections: int = 0
    by_status: dict[int, int] = field(default_factory=dict)


class BackendClient:
    def __init__(self, settings: BackendSettings, signer: DeviceSigner, *,
                 transport: httpx.AsyncBaseTransport | None = None,
                 sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
                 wall_time: Callable[[], float] = time.time,
                 rng: random.Random | None = None) -> None:
        self.settings = settings
        self.signer = signer
        self._sleep = sleep
        self._wall_time = wall_time
        self._rng = rng or random.Random()
        self.clock_offset_s = 0.0  # server time minus local time, learned from 401s
        self.stats = ClientStats()
        base = urlsplit(settings.base_url)
        self._origin = f"{base.scheme}://{base.netloc}"
        self._path_prefix = base.path.rstrip("/")
        verify: Any = True
        if settings.ca_bundle is not None:
            import ssl
            verify = ssl.create_default_context(cafile=str(settings.ca_bundle))
        timeout = httpx.Timeout(settings.read_timeout_s, connect=settings.connect_timeout_s)
        self._http = httpx.AsyncClient(
            base_url=self._origin, timeout=timeout, verify=verify, transport=transport,
            follow_redirects=False, trust_env=False, headers={"User-Agent": USER_AGENT})

    async def close(self) -> None:
        await self._http.aclose()

    # ---- helpers ---------------------------------------------------------------------
    def server_now(self) -> float:
        return self._wall_time() + self.clock_offset_s

    def _backoff(self, attempt: int) -> float:
        cap = min(self.settings.backoff_max_s,
                  self.settings.backoff_initial_s * (2 ** (attempt - 1)))
        return self._rng.uniform(0, cap)

    # ---- public API ------------------------------------------------------------------
    async def get_json(self, path: str, *, signed: bool, op: str,
                       headers: dict[str, str] | None = None) -> BackendResponse:
        return await self.request("GET", path, signed=signed, op=op, headers=headers)

    async def post_json(self, path: str, payload: Any, *, op: str,
                        idempotent: bool = True) -> BackendResponse:
        return await self.request("POST", path, body=encode_json(payload), op=op,
                                  idempotent=idempotent)

    async def request(self, method: str, path: str, *, body: bytes = b"", query: str = "",
                      signed: bool = True, op: str = "request", idempotent: bool = True,
                      headers: dict[str, str] | None = None) -> BackendResponse:
        """Send with retries. Returns 2xx and 304 responses; raises ``BackendError``."""
        full_path = self._path_prefix + path
        url = full_path + (f"?{query}" if query else "")
        attempt = 0
        clock_corrected = False
        last_error: BackendError | None = None
        started = time.monotonic()
        while True:
            attempt += 1
            self.stats.requests += 1
            send_headers = dict(JSON_HEADERS)
            send_headers.update(headers or {})
            if signed:
                send_headers.update(self.signer.headers(
                    int(self.server_now()), method, full_path, query, body))
            delay: float | None = None
            try:
                resp = await self._http.request(method, url, content=body or None,
                                                headers=send_headers)
            except httpx.ConnectError as exc:
                last_error = TransientError(f"connect failed: {type(exc).__name__}",
                                            code="connect_failed")
                delay = self._backoff(attempt)
            except httpx.TimeoutException as exc:
                last_error = TransientError(f"timeout: {type(exc).__name__}")
                if not idempotent:
                    self._log_failure(op, method, full_path, None, attempt, last_error)
                    raise last_error from None
                delay = self._backoff(attempt)
            except httpx.TransportError as exc:
                last_error = TransientError(f"transport error: {type(exc).__name__}")
                if not idempotent:
                    self._log_failure(op, method, full_path, None, attempt, last_error)
                    raise last_error from None
                delay = self._backoff(attempt)
            else:
                status = resp.status_code
                self.stats.by_status[status] = self.stats.by_status.get(status, 0) + 1
                elapsed = (time.monotonic() - started) * 1000
                if 200 <= status < 300 or status == 304:
                    self.stats.successes += 1
                    log.debug("backend.request", op=op, method=method, path=full_path,
                              status=status, attempt=attempt, elapsed_ms=round(elapsed, 1))
                    return BackendResponse(status, dict(resp.headers), resp.content,
                                           elapsed, attempt)
                code = _error_code(resp.content)
                if status == 401:
                    if signed and not clock_corrected and self._correct_clock(
                            resp.headers.get("X-Server-Time")):
                        clock_corrected = True
                        attempt -= 1  # the correction retry does not count as an attempt
                        continue
                    self.stats.auth_failures += 1
                    err = AuthenticationError("device authentication failed", 401, code)
                    self._log_failure(op, method, full_path, status, attempt, err)
                    raise err
                if status == 429:
                    self.stats.rate_limited += 1
                    retry_after = parse_retry_after(resp.headers.get("Retry-After"),
                                                    self._wall_time())
                    last_error = RateLimitedError("rate limited", retry_after)
                    delay = (min(retry_after, self.settings.retry_after_max_s)
                             if retry_after is not None else self._backoff(attempt))
                elif status >= 500 or status == 408:
                    last_error = TransientError(f"server error {status}", status, code)
                    if not idempotent:
                        self.stats.transient_failures += 1
                        self._log_failure(op, method, full_path, status, attempt, last_error)
                        raise last_error
                    delay = self._backoff(attempt)
                else:
                    self.stats.rejections += 1
                    err = RejectedError(f"rejected with {status}", status, code)
                    self._log_failure(op, method, full_path, status, attempt, err)
                    raise err
            assert last_error is not None and delay is not None
            if attempt >= self.settings.max_attempts:
                self.stats.transient_failures += 1
                self._log_failure(op, method, full_path, last_error.status, attempt, last_error)
                raise last_error
            log.info("backend.retry", op=op, method=method, path=full_path,
                     status=last_error.status, attempt=attempt, retry_in_s=round(delay, 2),
                     reason=str(last_error))
            await self._sleep(delay)

    # ---- internals -------------------------------------------------------------------
    def _correct_clock(self, server_time: str | None) -> bool:
        if not server_time:
            return False
        try:
            server = float(server_time)
        except ValueError:
            return False
        skew = server - self._wall_time()
        if abs(skew - self.clock_offset_s) < self.settings.clock_skew_correct_s:
            return False
        log.warning("backend.clock_skew_corrected", local_minus_server_s=round(-skew, 1))
        self.clock_offset_s = skew
        self.stats.clock_corrections += 1
        return True

    @staticmethod
    def _log_failure(op: str, method: str, path: str, status: int | None, attempt: int,
                     err: BackendError) -> None:
        level = "error" if isinstance(err, AuthenticationError) else "warning"
        getattr(log, level)("backend.request_failed", op=op, method=method, path=path,
                            status=status, attempt=attempt, error=type(err).__name__,
                            code=err.code, reason=str(err))
