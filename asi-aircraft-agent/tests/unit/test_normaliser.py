import math

import pytest

from app.aircraft.normaliser import (Normaliser, normalise_heading_deg,
                                     normalise_signed_angle_deg)
from app.domain.telemetry import FIELD_BY_NAME, FIELDS, STREAMS
from tests.unit import helpers as h

N = Normaliser()


def fields(stream, payload):
    return {f.name: f for f in N.normalise(stream, payload)}


# ---- heading normalisation -------------------------------------------------------------
@pytest.mark.parametrize("raw,expected", [
    (0.0, 0.0), (90.0, 90.0), (359.99, 359.99), (360.0, 0.0), (361.5, 1.5),
    (725.5, 5.5), (-10.0, 350.0), (-360.0, 0.0), (-725.5, 354.5), (180, 180.0),
])
def test_heading_is_normalised_to_0_360(raw, expected):
    assert normalise_heading_deg(raw) == pytest.approx(expected)


def test_tiny_negative_heading_never_returns_360():
    assert normalise_heading_deg(-1e-18) == 0.0
    assert 0.0 <= normalise_heading_deg(-1e-18) < 360.0


@pytest.mark.parametrize("raw", [float("nan"), float("inf"), float("-inf")])
def test_non_finite_heading_is_none(raw):
    assert normalise_heading_deg(raw) is None


@pytest.mark.parametrize("raw,expected", [(0, 0), (179, 179), (180, -180), (-181, 179),
                                          (540, -180), (-1.3, -1.3)])
def test_yaw_is_normalised_to_signed_range(raw, expected):
    assert normalise_signed_angle_deg(raw) == pytest.approx(expected)


def test_heading_stream_applies_normalisation():
    assert fields("heading", h.heading(-10.0))["heading_deg"].value == pytest.approx(350.0)
    assert fields("heading", h.heading(360.0))["heading_deg"].value == 0.0


# ---- normal readings -------------------------------------------------------------------
def test_normal_position_and_altitude_references_are_kept_separate():
    f = fields("position", h.position(lat=47.0, lon=8.0, amsl=500.0, rel=12.5))
    assert (f["lat_deg"].value, f["lon_deg"].value) == (47.0, 8.0)
    assert f["alt_amsl_m"].value == 500.0 and f["alt_rel_home_m"].value == 12.5
    assert "alt_agl_m" not in f  # AGL never comes from the position message


def test_agl_comes_only_from_terrain_altitude():
    f = fields("altitude", h.altitude(terrain=7.25))
    assert list(f) == ["alt_agl_m"] and f["alt_agl_m"].value == 7.25


def test_negative_altitudes_are_legitimate():
    assert fields("altitude", h.altitude(terrain=-0.14))["alt_agl_m"].value == -0.14
    assert fields("position", h.position(rel=-0.4))["alt_rel_home_m"].value == -0.4


def test_ground_speed_is_derived_only_from_real_horizontal_velocity():
    assert fields("velocity_ned", h.velocity(3, 4, 1))["ground_speed_m_s"].value == pytest.approx(5.0)
    f = fields("velocity_ned", h.velocity(n=h.NAN, e=4.0))
    assert f["ground_speed_m_s"].value is None
    assert f["ground_speed_m_s"].reason == "derived_inputs_unavailable"
    assert f["vel_e_m_s"].value == 4.0


def test_gps_info_and_satellite_count_is_integer():
    f = fields("gps_info", h.gps(sats=10, fix="FIX_3D"))
    assert f["gps_num_satellites"].value == 10 and isinstance(f["gps_num_satellites"].value, int)
    assert f["gps_fix_type"].value == "FIX_3D"


def test_bools_and_named_states():
    assert fields("armed", True)["armed"].value is True
    assert fields("armed", False)["armed"].value is False
    assert fields("flight_mode", h.enum("POSCTL"))["flight_mode"].value == "POSCTL"
    assert fields("landed_state", h.enum("IN_AIR"))["landed_state"].value == "IN_AIR"


# ---- unavailable fields ----------------------------------------------------------------
def test_nan_becomes_unavailable_never_zero():
    f = fields("battery", h.battery(pct=80.0, volts=16.2, amps=h.NAN, temp=h.NAN))
    assert f["battery_remaining_pct"].value == 80.0
    for name in ("battery_current_a", "battery_temp_c"):
        assert f[name].value is None and f[name].reason == "nan"


def test_infinity_is_unavailable():
    f = fields("battery", h.battery(volts=math.inf))
    assert f["battery_voltage_v"].value is None and f["battery_voltage_v"].reason == "inf"


def test_missing_attribute_is_not_provided():
    from types import SimpleNamespace
    f = fields("position", SimpleNamespace(latitude_deg=1.0))
    assert f["lat_deg"].value == 1.0
    assert f["lon_deg"].value is None and f["lon_deg"].reason == "not_provided"


@pytest.mark.parametrize("pct", [-1.0, 100.1, 1e9])
def test_implausible_battery_percentage_is_unavailable(pct):
    f = fields("battery", h.battery(pct=pct))
    assert f["battery_remaining_pct"].value is None
    assert f["battery_remaining_pct"].reason == "implausible"


def test_implausible_latitude_is_unavailable():
    assert fields("position", h.position(lat=123.0))["lat_deg"].reason == "implausible"


def test_unknown_flight_mode_is_unavailable_not_a_value():
    f = fields("flight_mode", h.enum("UNKNOWN"))["flight_mode"]
    assert f.value is None and f.reason == "unknown"


def test_non_bool_state_is_rejected():
    assert fields("armed", "yes")["armed"].reason == "not_a_bool"


def test_every_stream_produces_exactly_its_registry_fields():
    for stream in STREAMS:
        produced = {f.name for f in N.normalise(stream, h.ALL_STREAMS[stream])}
        expected = {s.name for s in FIELDS if s.stream == stream}
        assert produced == expected, stream


def test_unknown_stream_yields_nothing():
    assert N.normalise("nope", object()) == []


def test_registry_has_unique_field_names():
    assert len(FIELD_BY_NAME) == len(FIELDS)
