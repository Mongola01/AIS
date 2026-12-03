"""Configuration.

Layering, highest priority first:

1. explicit overrides passed to ``load_settings`` (CLI flags)
2. environment variables ``ASI_AGENT_*`` (nested keys use ``__``, e.g.
   ``ASI_AGENT_PX4__CONNECTION_URI``)
3. a ``.env`` file in the working directory (same variable names)
4. ``config/<environment>.toml``
5. ``config/base.toml``

Every model forbids unknown keys, so a typo or a key that does not exist in this stage
(for example anything under ``[commands]`` or ``[backend]``) is rejected at startup with
a message naming the key. No ports or URIs are hardcoded anywhere else in the code.
"""

from __future__ import annotations

import os
import tomllib
from pathlib import Path
from typing import Any, ClassVar, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator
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


class _MergedTomlSource(PydanticBaseSettingsSource):
    """Lowest-priority source: the already merged base + environment TOML data."""

    def __init__(self, settings_cls: type[BaseSettings], data: dict[str, Any]) -> None:
        super().__init__(settings_cls)
        self._data = data

    def get_field_value(self, field, field_name):  # pragma: no cover - unused
        return None, field_name, False

    def __call__(self) -> dict[str, Any]:
        return self._data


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
