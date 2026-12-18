"""Reading availability states.

Every telemetry value the agent exposes is a ``Reading`` in exactly one of four states:

* VALUE        a real, fresh value from the aircraft.
* UNAVAILABLE  the aircraft/simulator does not provide it (or the sample was not a
               usable number, e.g. NaN). Never replaced by zero or a default.
* STALE        it was real but has not been updated within its freshness limit.
* DISCONNECTED the aircraft link is down, so nothing is live.

Only a VALUE reading has ``value``. For STALE and DISCONNECTED the last real value is
kept in ``last_value`` together with its age, for display and diagnostics. It must
never be treated as a live measurement.
"""

from __future__ import annotations

from datetime import datetime
from enum import StrEnum

from pydantic import BaseModel, ConfigDict, model_validator

Scalar = float | int | bool | str


class Availability(StrEnum):
    VALUE = "value"
    UNAVAILABLE = "unavailable"
    STALE = "stale"
    DISCONNECTED = "disconnected"


class Reading(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    state: Availability
    value: Scalar | None = None
    last_value: Scalar | None = None
    observed_at: datetime | None = None  # UTC time of the last real sample
    age_s: float | None = None  # seconds since the last real sample (monotonic clock)
    reason: str | None = None

    @model_validator(mode="after")
    def _check_state_consistency(self) -> "Reading":
        if self.state is Availability.VALUE:
            if self.value is None:
                raise ValueError("a VALUE reading must carry a value")
            if self.last_value is not None:
                raise ValueError("a VALUE reading must not carry last_value")
        else:
            if self.value is not None:
                raise ValueError(f"a {self.state.value} reading must not carry a live value")
        return self

    @classmethod
    def real(cls, value: Scalar, observed_at: datetime, age_s: float) -> "Reading":
        return cls(state=Availability.VALUE, value=value, observed_at=observed_at, age_s=age_s)

    @classmethod
    def unavailable(cls, reason: str, observed_at: datetime | None = None,
                    age_s: float | None = None) -> "Reading":
        return cls(state=Availability.UNAVAILABLE, reason=reason, observed_at=observed_at,
                   age_s=age_s)

    @classmethod
    def stale(cls, last_value: Scalar | None, observed_at: datetime | None,
              age_s: float) -> "Reading":
        return cls(state=Availability.STALE, last_value=last_value, observed_at=observed_at,
                   age_s=age_s, reason="no_update")

    @classmethod
    def disconnected(cls, last_value: Scalar | None, observed_at: datetime | None,
                     age_s: float | None) -> "Reading":
        return cls(state=Availability.DISCONNECTED, last_value=last_value,
                   observed_at=observed_at, age_s=age_s, reason="link_down")
