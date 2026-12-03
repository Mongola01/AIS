"""Builders for native-looking payloads (same attribute names as MAVSDK's decoded types)."""

from __future__ import annotations

from types import SimpleNamespace as NS

NAN = float("nan")


def enum(name: str):
    return NS(name=name)


def position(lat=47.3977, lon=8.5456, amsl=489.5, rel=0.1):
    return NS(latitude_deg=lat, longitude_deg=lon, absolute_altitude_m=amsl,
              relative_altitude_m=rel)


def altitude(terrain=0.05):
    return NS(altitude_terrain_m=terrain, altitude_amsl_m=489.0, altitude_relative_m=0.1,
              altitude_local_m=0.2, altitude_monotonic_m=489.1, bottom_clearance_m=0.1)


def heading(deg=90.0):
    return NS(heading_deg=deg)


def attitude(roll=0.1, pitch=-0.2, yaw=45.0):
    return NS(roll_deg=roll, pitch_deg=pitch, yaw_deg=yaw)


def velocity(n=3.0, e=4.0, d=0.0):
    return NS(north_m_s=n, east_m_s=e, down_m_s=d)


def battery(pct=80.0, volts=16.2, amps=NAN, temp=NAN):
    return NS(remaining_percent=pct, voltage_v=volts, current_battery_a=amps,
              temperature_degc=temp)


def gps(sats=10, fix="FIX_3D"):
    return NS(num_satellites=sats, fix_type=enum(fix))


def health(**overrides):
    base = dict(is_gyrometer_calibration_ok=True, is_accelerometer_calibration_ok=True,
                is_magnetometer_calibration_ok=True, is_local_position_ok=True,
                is_global_position_ok=True, is_home_position_ok=True, is_armable=True)
    base.update(overrides)
    return NS(**base)


ALL_STREAMS = {
    "position": position(), "altitude": altitude(), "heading": heading(),
    "attitude_euler": attitude(), "velocity_ned": velocity(), "battery": battery(),
    "gps_info": gps(), "health": health(), "armed": False, "in_air": False,
    "flight_mode": enum("HOLD"), "landed_state": enum("ON_GROUND"), "health_all_ok": True,
}
