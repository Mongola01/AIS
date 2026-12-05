"""SIMULATION TEST HARNESS ONLY (PX4 SIH in docker). Plays the safety pilot / GCS on the
PX4 GCS link (udp 14550) to put the simulated vehicle in the air for controlled command
tests. Not part of the agent; never used against a real aircraft."""
import asyncio, sys
from mavsdk import ComponentType
from mavsdk.asyncio import Configuration, Mavsdk


async def first(gen):
    async for x in gen:
        await gen.aclose()
        return x


async def main(cmd):
    sdk = Mavsdk(Configuration.create_with_component_type(ComponentType.GROUND_STATION))
    await sdk.add_any_connection("udpin://0.0.0.0:14550")
    system = await sdk.first_autopilot(timeout_s=20)
    from mavsdk.asyncio.plugins.action import ActionAsync
    from mavsdk.asyncio.plugins.telemetry import TelemetryAsync
    action, tel = ActionAsync(system), TelemetryAsync(system)
    if cmd == "takeoff":
        for _ in range(60):
            h = await first(tel.subscribe_health())
            if h.is_global_position_ok and h.is_home_position_ok and h.is_armable:
                break
            await asyncio.sleep(1)
        await action.set_takeoff_altitude(20.0)
        await action.arm()
        await action.takeoff()
        for _ in range(60):
            p = await first(tel.subscribe_position())
            if p.relative_altitude_m > 15:
                break
            await asyncio.sleep(1)
        print("airborne alt", round(p.relative_altitude_m, 1))
    elif cmd == "land":
        await action.land()
    elif cmd == "wait_landed":
        for _ in range(240):
            if not await first(tel.subscribe_armed()):
                break
            await asyncio.sleep(1)
    m = await first(tel.subscribe_flight_mode())
    a = await first(tel.subscribe_armed())
    i = await first(tel.subscribe_in_air())
    p = await first(tel.subscribe_position())
    print(f"mode={getattr(m,'name',m)} armed={a} in_air={i} alt={p.relative_altitude_m:.1f}")

asyncio.run(asyncio.wait_for(main(sys.argv[1]), 280))
