"""Structured logging (structlog on top of the standard library).

Logs always go to stderr so that stdout stays clean for ``--display jsonl``. An optional
rotating file receives the same records. Timestamps are ISO-8601 UTC.
"""

from __future__ import annotations

import logging
import logging.handlers
import re
import sys

import structlog

from app.core.config import LoggingSettings


# Defence in depth: the code never passes secrets to the logger, but if one is ever
# passed, values under sensitive key names are masked and any registered secret string
# (for example the device key) is scrubbed wherever it appears.
REDACTED = "<redacted>"
_SENSITIVE_KEY = re.compile(
    r"(signature|secret|password|passwd|token|authorization|api[_-]?key|hmac|device[_-]?key|"
    r"private[_-]?key|cookie|nonce)", re.IGNORECASE)
_SECRETS: set[str] = set()


def register_secret(value: str | bytes) -> None:
    """Scrub this exact value from every log record from now on."""
    if isinstance(value, bytes):
        import base64
        _SECRETS.add(base64.b64encode(value).decode("ascii"))
        _SECRETS.add(value.hex())
    elif value:
        _SECRETS.add(value)


def _scrub(value):
    if isinstance(value, str):
        for secret in _SECRETS:
            if secret and secret in value:
                value = value.replace(secret, REDACTED)
        return value
    if isinstance(value, dict):
        return {k: (REDACTED if isinstance(k, str) and _SENSITIVE_KEY.search(k) else _scrub(v))
                for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return type(value)(_scrub(v) for v in value)
    return value


def redact_secrets(_logger, _method, event_dict):
    for key in list(event_dict):
        if key == "event":
            event_dict[key] = _scrub(event_dict[key])
        elif _SENSITIVE_KEY.search(key):
            event_dict[key] = REDACTED
        else:
            event_dict[key] = _scrub(event_dict[key])
    return event_dict


def configure_logging(settings: LoggingSettings, aircraft_id: str) -> None:
    shared = [
        structlog.contextvars.merge_contextvars,
        structlog.stdlib.add_log_level,
        structlog.processors.TimeStamper(fmt="iso", utc=True),
        structlog.stdlib.ExtraAdder(),
        redact_secrets,
    ]
    renderer = (structlog.processors.JSONRenderer() if settings.format == "json"
                else structlog.dev.ConsoleRenderer(colors=sys.stderr.isatty()))
    formatter = structlog.stdlib.ProcessorFormatter(
        foreign_pre_chain=shared,
        processors=[structlog.stdlib.ProcessorFormatter.remove_processors_meta, renderer],
    )

    handlers: list[logging.Handler] = [logging.StreamHandler(sys.stderr)]
    if settings.file is not None:
        settings.file.parent.mkdir(parents=True, exist_ok=True)
        handlers.append(logging.handlers.RotatingFileHandler(
            settings.file, maxBytes=10 * 1024 * 1024, backupCount=3))
    for handler in handlers:
        handler.setFormatter(formatter)

    root = logging.getLogger()
    for old in list(root.handlers):
        root.removeHandler(old)
    for handler in handlers:
        root.addHandler(handler)
    root.setLevel(settings.level)

    structlog.configure(
        processors=shared + [structlog.stdlib.ProcessorFormatter.wrap_for_formatter],
        logger_factory=structlog.stdlib.LoggerFactory(),
        wrapper_class=structlog.stdlib.BoundLogger,
        cache_logger_on_first_use=False,
    )
    structlog.contextvars.clear_contextvars()
    structlog.contextvars.bind_contextvars(aircraft_id=aircraft_id)


def get_logger(name: str = "agent"):
    return structlog.get_logger(name)
