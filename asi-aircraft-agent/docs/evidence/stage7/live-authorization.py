"""Stage 7 scenario F: authorization across operator roles and credential types (live backend)."""
import base64, hashlib, hmac, json, secrets, struct, sys, time, uuid
from pathlib import Path
import httpx
env = dict(l.split("=", 1) for l in Path(sys.argv[1]).read_text().splitlines() if "=" in l and not l.startswith("#"))
B = "http://127.0.0.1:8080/api/v1"
S = Path("/tmp/claude-1000/s/106041259161/scratchpad")
MID = json.loads((S / "operator-state.json").read_text())["mission"]
DEVICES = {d["id"]: base64.b64decode(d["hmacKeyBase64"]) for d in json.loads((S / "device-keys.json").read_text())}
results = []

def check(name, got, want):
    ok = got in want if isinstance(want, tuple) else got == want
    results.append(ok); print(f"{'PASS' if ok else 'FAIL'}  {name}: {got} (expected {want})")

def totp(secret):
    key = base64.b32decode(secret.upper() + "=" * (-len(secret) % 8))
    d = hmac.new(key, struct.pack(">Q", int(time.time() // 30)), hashlib.sha1).digest(); o = d[-1] & 15
    return f"{(struct.unpack('>I', d[o:o+4])[0] & 0x7fffffff) % 1000000:06d}"

def login(i):
    cache = S / f".gcs-token-{i}"
    if cache.exists():
        h = {"Authorization": f"Bearer {cache.read_text().strip()}"}
        if httpx.get(B + "/missions", headers=h).status_code == 200:
            return h
    for _ in range(3):
        r = httpx.post(B + "/auth/login", json={"username": env[f"ASI_AUTH_OPERATORS_{i}_USERNAME"],
                       "password": env[f"ASI_AUTH_OPERATORS_{i}_PASSWORD"], "code": totp(env[f"ASI_AUTH_OPERATORS_{i}_TOTP_SECRET"])})
        if r.status_code == 200:
            t = r.json().get("accessToken"); cache.write_text(t); cache.chmod(0o600)
            return {"Authorization": f"Bearer {t}"}
        time.sleep(31 - time.time() % 30)
    raise SystemExit("login failed")

def device(dev, method, path, body=b"", key=None, nonce=None, ts=None):
    ts = str(ts or int(time.time())); nonce = nonce or secrets.token_urlsafe(24)
    msg = f"{ts}\n{nonce}\n{method}\n{path}\n\n".encode() + body
    sig = base64.b64encode(hmac.new(key or DEVICES[dev], msg, hashlib.sha256).digest()).decode()
    h = {"X-Device-Id": dev, "X-Device-Timestamp": ts, "X-Device-Nonce": nonce, "X-Device-Signature": sig, "Content-Type": "application/json"}
    return httpx.request(method, "http://127.0.0.1:8080" + path, content=body, headers=h), nonce, ts

cmdr, analyst = login(0), login(1)
cmd = lambda h: httpx.post(B + "/commands", headers=h, json={"missionId": MID, "type": "loiter", "requestId": str(uuid.uuid4())}).status_code
print("--- no credentials / forged credentials ---")
check("anonymous GET /missions", httpx.get(B + "/missions").status_code, 401)
check("anonymous POST /commands", cmd({}), 401)
forged = cmdr["Authorization"][:-6] + ("AAAAAA" if not cmdr["Authorization"].endswith("AAAAAA") else "BBBBBB")
check("tampered JWT GET /missions", httpx.get(B + "/missions", headers={"Authorization": forged}).status_code, 401)
print("--- spectrum_analyst (view-only role) ---")
check("analyst POST /commands", cmd(analyst), (403, 404))
check("analyst POST /missions (create)", httpx.post(B + "/missions", headers=analyst, json={}).status_code, (400, 403))
check("analyst POST /missions/{id}/cancel", httpx.post(f"{B}/missions/{MID}/cancel", headers=analyst).status_code, (403, 404))
check("analyst GET commander's mission", httpx.get(f"{B}/missions/{MID}", headers=analyst).status_code, (403, 404))
check("analyst stream ticket for commander's mission", httpx.post(B + "/stream/ticket", headers=analyst, json={"missionId": MID}).status_code, (403, 404))
check("analyst GET /aircraft (view)", httpx.get(B + "/aircraft", headers=analyst).status_code, (200, 403))
print("--- mission_commander ---")
check("commander GET own mission", httpx.get(f"{B}/missions/{MID}", headers=cmdr).status_code, 200)
check("commander POST /commands on own submitted mission", cmd(cmdr), 200)
print("--- credential type separation ---")
check("operator JWT on device /missions/sync", httpx.get(B + "/missions/sync", headers=cmdr).status_code, (401, 403))
r, n, ts = device("asi-drone-001", "GET", "/api/v1/missions")
check("device HMAC on operator /missions", r.status_code, (401, 403))
print("--- device authentication ---")
r, n, ts = device("asi-drone-001", "GET", "/api/v1/missions/sync")
check("asi-drone-001 sync", r.status_code, 200)
check("asi-drone-001 sees its mission", MID in r.text, True)
check("replayed nonce", device("asi-drone-001", "GET", "/api/v1/missions/sync", nonce=n, ts=ts)[0].status_code, 401)
check("timestamp 120 s old", device("asi-drone-001", "GET", "/api/v1/missions/sync", ts=int(time.time()) - 120)[0].status_code, 401)
check("wrong key", device("asi-drone-001", "GET", "/api/v1/missions/sync", key=b"x" * 32)[0].status_code, 401)
check("asi-drone-001 signed with drone-002's key", device("asi-drone-001", "GET", "/api/v1/missions/sync", key=DEVICES["asi-drone-002"])[0].status_code, 401)
r2 = device("asi-drone-002", "GET", "/api/v1/missions/sync")[0]
check("asi-drone-002 sync", r2.status_code, 200)
check("asi-drone-002 cannot see drone-001's mission", MID in r2.text, False)
body = json.dumps({"missionId": MID, "telemetry": [], "rfDetections": [], "cameraDetections": [], "events": []}).encode()
check("asi-drone-002 ingest into drone-001's mission", device("asi-drone-002", "POST", "/api/v1/telemetry/ingest", body)[0].status_code, 403)
print(f"=== {sum(results)}/{len(results)} checks passed ===")
