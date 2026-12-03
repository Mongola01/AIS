from datetime import datetime, timezone

import pytest
from pydantic import ValidationError

from app.domain.readings import Availability, Reading

T = datetime(2026, 1, 1, tzinfo=timezone.utc)


def test_value_reading_carries_value_only():
    r = Reading.real(1.5, T, 0.2)
    assert r.state is Availability.VALUE and r.value == 1.5 and r.last_value is None


def test_value_reading_requires_a_value():
    with pytest.raises(ValidationError):
        Reading(state=Availability.VALUE)


@pytest.mark.parametrize("state", [Availability.UNAVAILABLE, Availability.STALE,
                                   Availability.DISCONNECTED])
def test_non_value_states_cannot_carry_a_live_value(state):
    with pytest.raises(ValidationError):
        Reading(state=state, value=3.0)


def test_stale_and_disconnected_keep_last_value_but_not_as_live():
    stale = Reading.stale(12.0, T, 4.0)
    gone = Reading.disconnected(12.0, T, 9.0)
    for r in (stale, gone):
        assert r.value is None and r.last_value == 12.0 and r.age_s is not None


def test_unavailable_has_reason_and_no_value():
    r = Reading.unavailable("nan")
    assert r.state is Availability.UNAVAILABLE and r.value is None and r.reason == "nan"


def test_false_is_a_real_value_not_missing():
    r = Reading.real(False, T, 0.0)
    assert r.state is Availability.VALUE and r.value is False
