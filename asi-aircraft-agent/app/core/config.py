"""Configuration.

Layering, highest priority first:

1. explicit overrides passed to ``load_settings`` (CLI flags)
2. environment variables ``ASI_AGENT_*`` (nested keys use ``__``, e.g.
   ``ASI_AGENT_PX4__CONNECTION_URI``)
3. a ``.env`` file in the working directory (same variable names)
4. ``config/<environment>.toml``
5. ``config/base.toml``

Every model forbids unknown keys, so a typo or a key that does not exist in this stage
(for example a misspelt section) is rejected at startup with a message naming the key. No ports or URIs are hardcoded anywhere else in the code.

Stage 4 adds ``[backend]`` (outbound client and device authentication), ``[publish]``
(telemetry, status and event publishing) and ``[mission]`` (mission sync and
verification). The backend is disabled by default, so Stage 3 behaviour is unchanged
unless ``backend.enabled = true``.

Stage 5 adds ``[storage]``: the SQLite database behind the durable outbox. It is opened
only when the backend is enabled. Stage 6 adds ``[commands]`` (execution off by default).
"""

from __future__ import annotations

import os
import tomllib
from pathlib import Path
from typing import Any, ClassVar, Literal

from pydantic import (BaseModel, ConfigDict, Field, SecretStr, field_validator,
                      model_validator)
from pydantic_settings import (BaseSettings, PydanticBaseSettingsSource, SettingsConfigDict)

ENV_PREFIX = "ASI_AGENT_"
Environment = Literal["development", "simulation", "testing", "onboard"]


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Px4Settings(_Strict):
    connection_uri: str
    connect_attempt_timeout_s: float = Field(3.0, gt=0)
    retry_backoff_s: float = Field(1.0, gt=0)
    event_queue_size: int = Field(10000, gt=0)
    # Requested reporting rates (Hz). Only message intervals are changed on the vehicle.
    stream_rates: dict[str, float] = Field(default_factory=dict)

    @field_validator("connection_uri")
    @classmethod
    def _scheme(cls, v: str) -> str:
        if "://" not in v:
            raise ValueError("must be a MAVSDK connection URL of the form <scheme>://<host>:<port>")
        return v

    @field_validator("stream_rates")
    @classmethod
    def _rates_positive(cls, v: dict[str, float]) -> dict[str, float]:
        bad = [k for k, hz in v.items() if hz <= 0]
        if bad:
            raise ValueError(f"rates must be > 0: {bad}")
        return v


class TelemetrySettings(_Strict):
    sampler_interval_s: float = Field(1.0, gt=0)
    stale_factor: float = Field(2.5, ge=1.0)
    # Expected rate per stream in Hz. 0 disables time-based staleness for that stream.
    expected_rate_hz: dict[str, float] = Field(default_factory=dict)


class LinkSettings(_Strict):
    connect_confirm_s: float = Field(0.5, ge=0)
    disconnect_confirm_s: float = Field(1.0, ge=0)
    data_silence_s: float = Field(5.0, gt=0)
    tick_s: float = Field(0.2, gt=0)


class StatusSettings(_Strict):
    battery_low_pct: float = Field(25.0, ge=0, le=100)
    battery_critical_pct: float = Field(10.0, ge=0, le=100)

    @model_validator(mode="after")
    def _ordered(self) -> "StatusSettings":
        if self.battery_critical_pct > self.battery_low_pct:
            raise ValueError("battery_critical_pct must not exceed battery_low_pct")
        return self


class LoggingSettings(_Strict):
    level: Literal["DEBUG", "INFO", "WARNING", "ERROR"] = "INFO"
    format: Literal["console", "json"] = "console"
    file: Path | None = None  # optional rotating log file (in addition to stderr)


class RecordingSettings(_Strict):
    enabled: bool = False
    path: Path | None = None
    max_mb: float = Field(50.0, gt=0)

    @model_validator(mode="after")
    def _path_required(self) -> "RecordingSettings":
        if self.enabled and self.path is None:
            raise ValueError("recording.path is required when recording.enabled is true")
        return self


class DisplaySettings(_Strict):
    mode: Literal["table", "jsonl", "off"] = "table"


_LOOPBACK_HOSTS = {"localhost", "127.0.0.1", "::1", "[::1]"}


class BackendSettings(_Strict):
    """Outbound HTTP client to the ASI-GCS backend (device API, see DEVICE_API.md).

    The device HMAC key is a secret: give it with ``device_key_file`` (preferred) or the
    ``ASI_AGENT_BACKEND__DEVICE_KEY_BASE64`` environment variable. It is never logged.
    """

    enabled: bool = False
    base_url: str = ""
    # Device identity used in X-Device-Id. Must equal aircraft_id (checked at startup), so
    # the identity on every record is the identity the backend authenticated.
    device_id: str | None = None
    device_key_base64: SecretStr | None = None
    device_key_file: Path | None = None
    # Extra CA bundle (PEM) for a private backend CA. TLS verification is always on.
    ca_bundle: Path | None = None
    # Plain http:// is refused unless the host is loopback AND this is true (local dev).
    allow_plain_http_loopback: bool = False
    connect_timeout_s: float = Field(5.0, gt=0)
    read_timeout_s: float = Field(10.0, gt=0)
    max_attempts: int = Field(4, ge=1, le=10)
    backoff_initial_s: float = Field(1.0, gt=0)
    backoff_max_s: float = Field(30.0, gt=0)
    retry_after_max_s: float = Field(120.0, gt=0)
    # After this many seconds of local/server clock difference (from X-Server-Time on a
    # 401), the agent corrects its signing timestamp and retries once.
    clock_skew_correct_s: float = Field(30.0, gt=0, le=60)
    # Pause after an authentication failure that clock correction did not fix.
    auth_failure_pause_s: float = Field(60.0, gt=0)

    @model_validator(mode="after")
    def _check(self) -> "BackendSettings":
        if not self.enabled:
            return self
        from urllib.parse import urlsplit
        parts = urlsplit(self.base_url)
        if parts.scheme not in ("https", "http") or not parts.hostname:
            raise ValueError("backend.base_url must be an absolute https:// URL")
        if parts.query or parts.fragment:
            raise ValueError("backend.base_url must not have a query or fragment")
        if parts.scheme == "http":
            if parts.hostname not in _LOOPBACK_HOSTS or not self.allow_plain_http_loopback:
                raise ValueError("backend.base_url must use https:// (plain http is allowed only "
                                 "for a loopback host with backend.allow_plain_http_loopback)")
        if (self.device_key_base64 is None) == (self.device_key_file is None):
            raise ValueError("set exactly one of backend.device_key_file or "
                             "backend.device_key_base64 when the backend is enabled")
        return self


class PublishSettings(_Strict):
    """What is sent to the backend and how often (rate limits: DEVICE_API.md)."""

    telemetry: bool = True
    status: bool = True
    events: bool = True
    # Tag telemetry and events with the active verified mission (the held mission with the
    # latest signed assignment) so the operator stream and mission history show them. Off:
    # everything is sent with missionId null (stored, but not relayed live).
    tag_active_mission: bool = True
    # Batches per minute must stay under the backend's 120 ingest requests/minute.
    telemetry_interval_s: float = Field(2.0, ge=0.5)
    telemetry_batch_max: int = Field(100, ge=1, le=500)
    # Status reports per minute must stay under 60; the backend marks >30 s as stale.
    status_interval_s: float = Field(5.0, ge=1.0, le=25.0)
    # Altitude sent with each record: first reference with a live VALUE wins. Each record
    # carries its own altitudeReference; values are never converted between references.
    altitude_preference: list[Literal["HOME_RELATIVE", "AMSL", "AGL"]] = Field(
        default_factory=lambda: ["HOME_RELATIVE", "AMSL"], min_length=1)
    # Operational events below this level are not published (state transitions always are).
    event_min_level: Literal["info", "warning", "error"] = "warning"


class StorageSettings(_Strict):
    """SQLite store-and-forward (Stage 5). See app/storage/outbox.py for the policies."""

    path: Path = Path("data/asi-agent.sqlite3")
    # FULL: a committed record survives power loss (recommended on SD cards with WAL).
    synchronous: Literal["FULL", "NORMAL", "EXTRA"] = "FULL"
    busy_timeout_ms: int = Field(5000, ge=0, le=60000)
    integrity_check: Literal["quick", "full", "off"] = "quick"
    # quarantine: move a corrupt file aside (*.corrupt-<time>) and start fresh; fail: exit.
    on_corruption: Literal["quarantine", "fail"] = "quarantine"
    # Capacity: the outbox is full at any of these; see the eviction policy.
    max_db_mb: float = Field(256.0, gt=1)
    max_outbox_records: int = Field(200_000, ge=100)
    min_free_disk_mb: float = Field(100.0, ge=0)
    # Undelivered records older than this are expired (written to the loss ledger).
    retention_s: float = Field(7 * 86400.0, ge=60)
    # Delivered (remembered), rejected and dead rows are kept this long for investigation.
    finished_retention_s: float = Field(30 * 86400.0, ge=60)
    ledger_max_rows: int = Field(10_000, ge=100)
    # Staging between the agent and the database (bounded memory while storage fails).
    enqueue_flush_interval_s: float = Field(0.5, gt=0, le=10)
    staging_max: int = Field(5000, ge=10)
    queue_max: int = Field(10_000, ge=10)
    # Delivery retry policy: exponential backoff with jitter; 0 attempts = until retention.
    retry_initial_s: float = Field(2.0, gt=0)
    retry_max_s: float = Field(60.0, gt=0)
    max_record_attempts: int = Field(0, ge=0)
    # Telemetry first sent later than this after measurement is labelled "recovered".
    recovered_after_s: float = Field(30.0, gt=0)
    housekeeping_interval_s: float = Field(60.0, ge=1)
    shutdown_timeout_s: float = Field(5.0, gt=0, le=60)

    @model_validator(mode="after")
    def _retry_order(self) -> "StorageSettings":
        if self.retry_max_s < self.retry_initial_s:
            raise ValueError("storage.retry_max_s must be >= storage.retry_initial_s")
        return self


class MissionSettings(_Strict):
    """Mission synchronisation and verification."""

    sync: bool = True
    sync_interval_s: float = Field(5.0, ge=1.0)
    # Key IDs the agent trusts. A key fetched from GET /signing/keys is used only if its
    # keyId is listed here. Missions signed with any other key ID are rejected.
    trusted_key_ids: list[str] = Field(default_factory=list)
    # Optional pinned public keys {keyId: Base64 SubjectPublicKeyInfo}. A pinned key is
    # used without fetching; a fetched key for the same ID must match it exactly.
    pinned_public_keys: dict[str, str] = Field(default_factory=dict)
    revoked_key_ids: list[str] = Field(default_factory=list)
    fetch_public_key: bool = True
    # Local operational limit on manifest age (the backend does not enforce one).
    max_manifest_age_s: float = Field(86400.0, gt=0)
    # Tolerated clock difference for an issuedAt in the future.
    issued_at_future_tolerance_s: float = Field(300.0, ge=0)
    # Report verification failures to the backend through /drone/ack failedMissions.
    report_failures: bool = True
    # Require the backend's signed assignment (aircraft, version, expiry) on every mission.
    # Only a backend without assignment signing needs false; the mission is then bound to the
    # aircraft only by the authenticated sync request.
    require_signed_assignment: bool = True


class _MergedTomlSource(PydanticBaseSettingsSource):
    """Lowest-priority source: the already merged base + environment TOML data."""

    def __init__(self, settings_cls: type[BaseSettings], data: dict[str, Any]) -> None:
        super().__init__(settings_cls)
        self._data = data

    def get_field_value(self, field, field_name):  # pragma: no cover - unused
        return None, field_name, False

    def __call__(self) -> dict[str, Any]:
        return self._data


COMMAND_TYPES = ("loiter", "rtl", "abort")  # the backend contract (commands.command_type)


class CommandSettings(_Strict):
    """Stage 6 command handling. Execution is OFF by default: commands are still verified
    and every one is answered (``execution_disabled``), but nothing is sent to PX4 and the
    MAVSDK action plugin is never constructed (Stage 3 read-only behaviour)."""

    execution_enabled: bool = False
    # Command signing keys (purpose "command"); must not overlap the mission keys.
    trusted_key_ids: list[str] = Field(default_factory=list)
    pinned_public_keys: dict[str, str] = Field(default_factory=dict)
    revoked_key_ids: list[str] = Field(default_factory=list)
    # Allowlist; only types the backend can issue are possible.
    allowed_types: list[Literal["loiter", "rtl", "abort"]] = Field(
        default_factory=lambda: ["loiter", "rtl", "abort"])
    # Local freshness limits on top of the signed expiry (backend TTL is 30 s).
    max_age_s: float = Field(60.0, gt=0, le=600)
    created_future_tolerance_s: float = Field(5.0, ge=0, le=60)
    # Vehicle state used by the safety policy must be at most this old.
    max_state_age_s: float = Field(3.0, gt=0, le=30)
    # PX4 must acknowledge the action within this time...
    execution_timeout_s: float = Field(10.0, gt=0, le=60)
    # ...and telemetry must then show the expected flight mode within this time.
    confirm_timeout_s: float = Field(5.0, gt=0, le=60)
    ack_interval_s: float = Field(1.0, ge=0.2, le=30)

    @model_validator(mode="after")
    def _keys(self) -> "CommandSettings":
        if self.execution_enabled and not (self.trusted_key_ids or self.pinned_public_keys):
            raise ValueError("commands.trusted_key_ids is required when execution is enabled")
        return self


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_prefix=ENV_PREFIX, env_nested_delimiter="__", env_file=".env",
        extra="forbid", case_sensitive=False,
    )

    environment: Environment = "development"
    config_dir: Path | None = None
    aircraft_id: str = Field(pattern=r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
    px4: Px4Settings
    telemetry: TelemetrySettings = TelemetrySettings()
    link: LinkSettings = LinkSettings()
    status: StatusSettings = StatusSettings()
    logging: LoggingSettings = LoggingSettings()
    recording: RecordingSettings = RecordingSettings()
    display: DisplaySettings = DisplaySettings()
    backend: BackendSettings = BackendSettings()
    publish: PublishSettings = PublishSettings()
    mission: MissionSettings = MissionSettings()
    storage: StorageSettings = StorageSettings()
    commands: CommandSettings = CommandSettings()

    @model_validator(mode="after")
    def _device_identity(self) -> "Settings":
        if self.backend.enabled:
            if self.backend.device_id is not None and self.backend.device_id != self.aircraft_id:
                raise ValueError("backend.device_id must equal aircraft_id: the backend "
                                 "attributes every record to the authenticated device")
            if self.mission.sync and not (self.mission.trusted_key_ids
                                          or self.mission.pinned_public_keys):
                raise ValueError("mission.trusted_key_ids (or mission.pinned_public_keys) is "
                                 "required when mission sync is enabled")
        mission_ids = set(self.mission.trusted_key_ids) | set(self.mission.pinned_public_keys)
        command_ids = set(self.commands.trusted_key_ids) | set(self.commands.pinned_public_keys)
        if mission_ids & command_ids:
            raise ValueError("mission and command key ids must be different: a key is used for "
                             f"one purpose only (shared: {sorted(mission_ids & command_ids)})")
        if self.storage.finished_retention_s < self.commands.max_age_s * 10:
            raise ValueError("storage.finished_retention_s must comfortably exceed "
                             "commands.max_age_s (replay protection)")
        if self.commands.execution_enabled and not self.backend.enabled:
            raise ValueError("commands.execution_enabled requires backend.enabled")
        return self

    _toml_data: ClassVar[dict[str, Any]] = {}

    @classmethod
    def settings_customise_sources(cls, settings_cls, init_settings, env_settings,
                                   dotenv_settings, file_secret_settings):
        return (init_settings, env_settings, dotenv_settings,
                _MergedTomlSource(settings_cls, dict(cls._toml_data)))


def _deep_merge(base: dict[str, Any], over: dict[str, Any]) -> dict[str, Any]:
    out = dict(base)
    for key, value in over.items():
        if isinstance(value, dict) and isinstance(out.get(key), dict):
            out[key] = _deep_merge(out[key], value)
        else:
            out[key] = value
    return out


def _read_toml(path: Path, required: bool) -> dict[str, Any]:
    if not path.exists():
        if required:
            raise FileNotFoundError(f"configuration file not found: {path}")
        return {}
    with path.open("rb") as fh:
        return tomllib.load(fh)


class ConfigError(ValueError):
    """Raised for configuration problems that are not pydantic validation errors."""


def _check_environment_variables() -> None:
    """Reject unknown ASI_AGENT_* variables (pydantic-settings silently ignores them)."""
    for name in os.environ:
        if not name.upper().startswith(ENV_PREFIX):
            continue
        parts = name[len(ENV_PREFIX):].lower().split("__")
        field = Settings.model_fields.get(parts[0])
        if field is None:
            raise ConfigError(f"unknown environment variable {name}: no setting '{parts[0]}'")
        model = field.annotation
        if len(parts) > 1 and isinstance(model, type) and issubclass(model, BaseModel):
            if parts[1] not in model.model_fields:
                raise ConfigError(
                    f"unknown environment variable {name}: '{parts[0]}' has no setting '{parts[1]}'")


def load_settings(environment: str | None = None, config_dir: str | Path | None = None,
                  **overrides: Any) -> Settings:
    """Load and validate settings. Raises ``pydantic.ValidationError`` on bad config."""
    env_name = environment or os.environ.get(f"{ENV_PREFIX}ENVIRONMENT") or "development"
    directory = Path(config_dir or os.environ.get(f"{ENV_PREFIX}CONFIG_DIR") or "config")
    merged = _deep_merge(_read_toml(directory / "base.toml", required=True),
                         _read_toml(directory / f"{env_name}.toml", required=False))
    merged["environment"] = env_name
    _check_environment_variables()
    Settings._toml_data = merged
    try:
        return Settings(**{k: v for k, v in overrides.items() if v is not None})
    finally:
        Settings._toml_data = {}
