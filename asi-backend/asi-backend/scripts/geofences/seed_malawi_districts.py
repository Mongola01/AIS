#!/usr/bin/env python3
"""Load the Malawi district boundaries (data/malawi-districts.json) into a running ASI backend.

Every zone is written through the normal API (PUT /api/v1/geofences/{id}) as type "reference", so it is validated,
audited ("geofence.upserted") and stored as NON-authoritative. Reference zones are drawn on the console maps for
orientation only: the backend never uses them to authorise or restrict a mission. Re-running the script updates the
same zone IDs (mw-mw101 ... mw-mw315); --remove deactivates them.

Signs in with operator 0 (the commander, who holds geofence:manage) from the backend .env, the same way the console
does (username, password, TOTP code). Credentials and tokens are never printed.

  python3 seed_malawi_districts.py                 # backend at http://127.0.0.1:8080
  python3 seed_malawi_districts.py --dry-run       # show what would be written
  python3 seed_malawi_districts.py --remove        # deactivate all mw-* reference zones
  python3 seed_malawi_districts.py --base-url https://gcs.example --env /path/to/.env --operator 0

Standard library only. Geofence writes are rate-limited by the backend (30 a minute per operator), so a full load of
41 zones takes about a minute and a half.
"""
import argparse
import base64
import hashlib
import hmac
import json
import struct
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
DATA = HERE / "data" / "malawi-districts.json"
DEFAULT_ENV = HERE.parent.parent / ".env"
WRITE_INTERVAL_S = 2.1  # stays under the backend's 30 geofence writes per minute


def read_env(path):
    return dict(line.split("=", 1) for line in Path(path).read_text().splitlines() if "=" in line and not line.startswith("#"))


def totp(secret_b32, at=None):
    key = base64.b32decode(secret_b32.upper().rstrip("=") + "=" * (-len(secret_b32.rstrip("=")) % 8))
    digest = hmac.new(key, struct.pack(">Q", int((at or time.time()) // 30)), hashlib.sha1).digest()
    offset = digest[-1] & 15
    return f"{(struct.unpack('>I', digest[offset:offset + 4])[0] & 0x7FFFFFFF) % 1_000_000:06d}"


def call(base, method, path, body=None, token=None):
    request = urllib.request.Request(f"{base}/api/v1{path}", method=method,
                                     data=None if body is None else json.dumps(body).encode(),
                                     headers={"Content-Type": "application/json", **({"Authorization": f"Bearer {token}"} if token else {})})
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            text = response.read().decode()
            return response.status, json.loads(text) if text else None
    except urllib.error.HTTPError as error:
        return error.code, None


def login(base, env, operator):
    prefix = f"ASI_AUTH_OPERATORS_{operator}_"
    missing = [k for k in ("USERNAME", "PASSWORD", "TOTP_SECRET") if not env.get(prefix + k)]
    if missing:
        sys.exit(f"The .env has no {', '.join(prefix + k for k in missing)}.")
    for attempt in range(3):
        status, body = call(base, "POST", "/auth/login", {"username": env[prefix + "USERNAME"], "password": env[prefix + "PASSWORD"],
                                                          "code": totp(env[prefix + "TOTP_SECRET"])})
        if status == 200 and body:
            return body["accessToken"]
        if status == 429:
            sys.exit("Sign-in is rate-limited; wait a minute and try again.")
        # A TOTP code is single-use: wait for the next 30 s window and retry.
        time.sleep(31 - time.time() % 30)
    sys.exit(f"Sign-in failed (HTTP {status}). Check the operator credentials in the .env.")


def put_with_retry(base, token, zone_id, payload):
    for attempt in range(5):
        status, _ = call(base, "PUT", f"/geofences/{zone_id}", payload, token)
        if status != 429:
            return status
        time.sleep(15 * (attempt + 1))
    return status


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--base-url", default="http://127.0.0.1:8080")
    parser.add_argument("--env", default=str(DEFAULT_ENV), help="backend .env with ASI_AUTH_OPERATORS_<n>_* (default: backend .env)")
    parser.add_argument("--operator", type=int, default=0, help="operator index in the .env (default 0, the commander)")
    parser.add_argument("--data", default=str(DATA))
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--remove", action="store_true", help="deactivate the Malawi reference zones instead")
    args = parser.parse_args()
    base = args.base_url.rstrip("/")
    if not base.startswith("https://") and not base.startswith(("http://127.0.0.1", "http://localhost")):
        sys.exit("Use https:// for a non-local backend; credentials are sent on sign-in.")

    dataset = json.loads(Path(args.data).read_text())
    zones = dataset["zones"]
    source_authority = "Malawi NSO / OCHA HDX (COD-AB)"                            # backend limit: 120 chars
    source_version = f"adm2 {dataset['sourceVersion']} {dataset['validOn']}"        # backend limit: 64 chars
    print(f"{len(zones)} zones from {dataset['dataset']} ({dataset['sourceVersion']}, valid on {dataset['validOn']}), "
          f"licence {dataset['license']}.")
    if args.dry_run:
        for zone in zones:
            print(f"  would {'deactivate' if args.remove else 'write'} {zone['id']:<12} {zone['name']} ({len(zone['points'])} points)")
        return

    token = login(base, read_env(args.env), args.operator)
    print("Signed in.")
    failures = 0
    for index, zone in enumerate(zones, start=1):
        if args.remove:
            status, _ = call(base, "DELETE", f"/geofences/{zone['id']}", token=token)
            ok = status in (200, 204, 404)
            note = "not active" if status == 404 else "deactivated" if ok else f"HTTP {status}"
        else:
            payload = {"name": zone["name"], "type": "reference", "shape": "polygon",
                       "points": [{"lat": lat, "lng": lng} for lat, lng in zone["points"]],
                       "maxAltM": 0, "sourceAuthority": source_authority, "sourceVersion": source_version}
            status = put_with_retry(base, token, zone["id"], payload)
            ok = status == 200
            note = "saved" if ok else f"HTTP {status}"
            if status == 403:
                sys.exit("HTTP 403: this operator lacks geofence:manage. Use the commander (--operator 0).")
            if status == 400:
                note += " (is the backend up to date? It must accept type \"reference\" — Flyway V9)"
        failures += not ok
        print(f"  [{index:>2}/{len(zones)}] {zone['id']:<12} {zone['name']}: {note}", flush=True)
        if index < len(zones):
            time.sleep(WRITE_INTERVAL_S)
    if failures:
        sys.exit(f"{failures} zone(s) failed.")
    print("Done. " + ("The Malawi reference zones are deactivated." if args.remove else
                      "Open Airspace & Geofences → Reference boundaries, or any map, to see them. They are context only, not airspace."))


if __name__ == "__main__":
    main()
