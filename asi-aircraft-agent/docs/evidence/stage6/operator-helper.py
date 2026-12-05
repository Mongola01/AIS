"""Operator-side helper for the live Stage 4 test. Reads .env; prints no secrets."""
import base64, hashlib, hmac, json, struct, sys, time
from pathlib import Path
import httpx
env = dict(l.split("=",1) for l in Path(sys.argv[1]).read_text().splitlines() if "=" in l and not l.startswith("#"))
B = "http://127.0.0.1:8080/api/v1"
STATE = Path(sys.argv[3]) if len(sys.argv) > 3 else Path("/tmp/claude-1000/s/106041259161/scratchpad/operator-state.json")

def totp(secret, step=None):
    key = base64.b32decode(secret.upper() + "=" * (-len(secret) % 8))
    counter = int(time.time() // 30) if step is None else step
    d = hmac.new(key, struct.pack(">Q", counter), hashlib.sha1).digest()
    o = d[-1] & 15
    return f"{(struct.unpack('>I', d[o:o+4])[0] & 0x7fffffff) % 1000000:06d}"

TOKEN_CACHE = Path("/tmp/claude-1000/s/106041259161/scratchpad/.operator-token")

def login():
    # TOTP codes are single-use per 30 s step on the backend: cache the token and only
    # log in again when it is refused.
    if TOKEN_CACHE.exists():
        h = {"Authorization": f"Bearer {TOKEN_CACHE.read_text().strip()}"}
        if httpx.get(B + "/aircraft", headers=h).status_code == 200:
            return h
    for _ in range(3):
        r = httpx.post(B + "/auth/login", json={"username": env["ASI_AUTH_OPERATORS_0_USERNAME"],
            "password": env["ASI_AUTH_OPERATORS_0_PASSWORD"], "code": totp(env["ASI_AUTH_OPERATORS_0_TOTP_SECRET"])})
        if r.status_code == 200:
            break
        time.sleep(31 - time.time() % 30)   # wait for the next TOTP step
    if r.status_code != 200:
        print("login failed", r.status_code, r.text[:200]); sys.exit(1)
    body = r.json()
    tok = body.get("accessToken") or body.get("token") or body.get("access_token")
    TOKEN_CACHE.write_text(tok); TOKEN_CACHE.chmod(0o600)
    return {"Authorization": f"Bearer {tok}"}

def show(label, r):
    print(f"{label}: {r.status_code} {r.text[:300]}")
    return r

H = login()
cmd = sys.argv[2]
if cmd == "create":
    fences = httpx.get(B + "/geofences", headers=H).json()
    print("active geofences:", [(f["id"], f["type"], f["authoritative"]) for f in fences])
    lat, lng = 47.3977, 8.5456   # PX4 SIH default home
    d = 0.01
    show("geofence", httpx.put(B + "/geofences/stage4-agent-test", headers=H, json={
        "name": "Stage 4 agent test area (temporary)", "type": "authorized", "shape": "polygon",
        "points": [{"lat": lat-d, "lng": lng-d}, {"lat": lat+d, "lng": lng-d}, {"lat": lat+d, "lng": lng+d}, {"lat": lat-d, "lng": lng+d}],
        "maxAltM": 120.0, "sourceAuthority": "stage4-test", "sourceVersion": "1"}))
    draft = {"polygon": [{"lat": lat-0.002, "lng": lng-0.002}, {"lat": lat+0.002, "lng": lng-0.002}, {"lat": lat+0.002, "lng": lng+0.002}],
             "waypoints": [{"id": "wp-1", "lat": lat+0.001, "lng": lng, "altitude": 40.0, "speed": 8.0, "loiter": 0.0, "rfStartMHz": 2400.0, "rfEndMHz": 2500.0},
                           {"id": "wp-2", "lat": lat+0.001, "lng": lng+0.001, "altitude": 40.0, "speed": 8.0, "loiter": 5.0, "rfStartMHz": 2400.0, "rfEndMHz": 2500.0}],
             "params": {"spacing": 30.0, "altitude": 40.0, "speed": 8.0, "loiter": 5.0, "rfStartMHz": 2400.0, "rfEndMHz": 2500.0}}
    m = show("draft", httpx.post(B + "/missions", headers=H, json=draft)).json()
    mid = m["id"]
    show("validate", httpx.post(f"{B}/missions/{mid}/validate", headers=H))
    show("submit", httpx.post(f"{B}/missions/{mid}/submit", headers=H))
    show("assign", httpx.post(f"{B}/missions/{mid}/assign", headers=H, json={"aircraftId": env["ASI_DEVICE_0_ID"]}))
    STATE.write_text(json.dumps({"mission": mid}))
elif cmd == "cancel":
    mid = json.loads(STATE.read_text())["mission"]
    show("cancel", httpx.post(f"{B}/missions/{mid}/cancel", headers=H))
elif cmd == "cleanup":
    show("geofence deactivate", httpx.delete(B + "/geofences/stage4-agent-test", headers=H))
elif cmd == "aircraft":
    show("aircraft", httpx.get(B + "/aircraft", headers=H))
elif cmd == "events":
    mid = json.loads(STATE.read_text())["mission"]
    show("events", httpx.get(f"{B}/telemetry/missions/{mid}/events", headers=H))
elif cmd == "command":
    import uuid
    mid = json.loads(STATE.read_text())["mission"]
    r = show("command", httpx.post(B + "/commands", headers=H, json={
        "missionId": mid, "type": sys.argv[4], "requestId": str(uuid.uuid4())}))
elif cmd == "commands":
    mid = json.loads(STATE.read_text())["mission"]
    show("commands", httpx.get(B + "/commands", headers=H, params={"missionId": mid}))
