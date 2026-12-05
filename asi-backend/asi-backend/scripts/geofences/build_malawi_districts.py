#!/usr/bin/env python3
"""Build scripts/geofences/data/malawi-districts.json from the official Malawi admin-2 boundaries.

Source: "Malawi - Subnational Administrative Boundaries" (COD-AB), National Statistics Office of Malawi, published
by OCHA on HDX (https://data.humdata.org/dataset/cod-ab-mwi), licence CC BY-IGO. Admin level 2 = the 28 districts
plus the four cities (Lilongwe, Blantyre, Mzuzu, Zomba), 32 units in total.

The backend accepts polygons of at most 250 points without holes, so each unit is reduced as follows:
  * parts (islands, exclaves) smaller than --min-part-km2 are dropped; every other part becomes its own zone;
  * interior holes are dropped (a district's outline therefore also covers any city inside it);
  * each outer ring is simplified with Douglas-Peucker to at most --max-points points, using the smallest
    tolerance that fits; the tolerance used is recorded per zone.
The result is for map context only. It is not survey-grade and is never used to authorise a flight.

Usage (standard library only):
  python3 build_malawi_districts.py --download            # fetch the HDX archive (about 64 MB) and build
  python3 build_malawi_districts.py --input mwi_admin2.geojson
"""
import argparse
import io
import json
import math
import sys
import urllib.request
import zipfile
from datetime import date
from pathlib import Path

HDX_DATASET = "https://data.humdata.org/dataset/cod-ab-mwi"
HDX_GEOJSON_ZIP = ("https://data.humdata.org/dataset/20eb8e5b-134d-41d8-a56f-4f358f7faf16/resource/"
                   "375ffef0-933e-434e-9ef5-145f6ae2d9df/download/mwi_admin_boundaries.geojson.zip")
OUT = Path(__file__).resolve().parent / "data" / "malawi-districts.json"
KM_PER_DEG_LAT = 110.574


def km_xy(lng, lat, lat0):
    return lng * 111.320 * math.cos(math.radians(lat0)), lat * KM_PER_DEG_LAT


def area_km2(ring):
    lat0 = sum(p[1] for p in ring) / len(ring)
    pts = [km_xy(p[0], p[1], lat0) for p in ring]
    return abs(sum(x1 * y2 - x2 * y1 for (x1, y1), (x2, y2) in zip(pts, pts[1:] + pts[:1]))) / 2


def douglas_peucker(points, tolerance_km, lat0):
    """Iterative Douglas-Peucker on an open polyline, distances in km (local equirectangular)."""
    xy = [km_xy(p[0], p[1], lat0) for p in points]
    keep = [False] * len(points)
    keep[0] = keep[-1] = True
    stack = [(0, len(points) - 1)]
    while stack:
        start, end = stack.pop()
        (ax, ay), (bx, by) = xy[start], xy[end]
        dx, dy = bx - ax, by - ay
        length2 = dx * dx + dy * dy
        best, index = -1.0, -1
        for i in range(start + 1, end):
            px, py = xy[i]
            if length2 == 0:
                dist = math.hypot(px - ax, py - ay)
            else:
                t = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / length2))
                dist = math.hypot(px - (ax + t * dx), py - (ay + t * dy))
            if dist > best:
                best, index = dist, i
        if best > tolerance_km and index > 0:
            keep[index] = True
            stack.extend([(start, index), (index, end)])
    return [p for p, k in zip(points, keep) if k]


def simplify_ring(ring, max_points):
    """Smallest tolerance (binary search, 1 m resolution) that yields at most max_points vertices."""
    ring = [tuple(p[:2]) for p in ring]
    if ring[0] == ring[-1]:
        ring = ring[:-1]
    if len(ring) <= max_points:
        return ring, 0.0
    lat0 = sum(p[1] for p in ring) / len(ring)
    # Split the closed ring at its farthest-from-start vertex so both halves are open polylines.
    far = max(range(len(ring)), key=lambda i: (ring[i][0] - ring[0][0]) ** 2 + (ring[i][1] - ring[0][1]) ** 2)
    def run(tol):
        a = douglas_peucker(ring[:far + 1], tol, lat0)
        b = douglas_peucker(ring[far:] + [ring[0]], tol, lat0)
        return a + b[1:-1]
    low, high = 0.0, 5.0
    while len(run(high)) > max_points:
        high *= 2
    while high - low > 0.001:
        mid = (low + high) / 2
        if len(run(mid)) > max_points:
            low = mid
        else:
            high = mid
    return run(high), high


def load_features(args):
    if args.input:
        return json.loads(Path(args.input).read_text())["features"]
    print(f"Downloading {HDX_GEOJSON_ZIP} …", file=sys.stderr)
    with urllib.request.urlopen(HDX_GEOJSON_ZIP, timeout=600) as response:
        archive = zipfile.ZipFile(io.BytesIO(response.read()))
    return json.loads(archive.read("mwi_admin2.geojson"))["features"]


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--input", help="path to mwi_admin2.geojson from the HDX archive")
    source.add_argument("--download", action="store_true", help="download the HDX archive")
    parser.add_argument("--max-points", type=int, default=250, help="backend limit per polygon (default 250)")
    parser.add_argument("--min-part-km2", type=float, default=2.0, help="drop parts smaller than this (default 2 km²)")
    parser.add_argument("--output", default=str(OUT))
    args = parser.parse_args()

    features = load_features(args)
    zones, dropped = [], []
    for feature in sorted(features, key=lambda f: f["properties"]["adm2_pcode"]):
        props, geometry = feature["properties"], feature["geometry"]
        polygons = geometry["coordinates"] if geometry["type"] == "MultiPolygon" else [geometry["coordinates"]]
        parts = sorted(((area_km2([tuple(p[:2]) for p in poly[0]]), poly[0]) for poly in polygons), key=lambda x: -x[0])
        kept = [(a, ring) for a, ring in parts if a >= args.min_part_km2]
        dropped.extend((props["adm2_name"], round(a, 3)) for a, _ in parts if a < args.min_part_km2)
        is_city = props["adm2_name"].endswith(" City")
        for index, (area, ring) in enumerate(kept, start=1):
            simplified, tolerance = simplify_ring(ring, args.max_points)
            pcode = props["adm2_pcode"]
            zone_id = f"mw-{pcode.lower()}" + (f"-p{index}" if len(kept) > 1 else "")
            label = props["adm2_name"] if is_city else f"{props['adm2_name']} District"
            name = f"{label} ({props['adm1_name']} Region)" + (f", part {index} of {len(kept)}" if len(kept) > 1 else "")
            zones.append({
                "id": zone_id, "name": name, "district": props["adm2_name"], "pcode": pcode,
                "region": props["adm1_name"], "kind": "city" if is_city else "district",
                "part": index, "parts": len(kept), "areaKm2": round(area, 2),
                "sourceVertices": len(ring), "simplificationToleranceM": round(tolerance * 1000),
                # [lat, lng] pairs, outer ring, not closed (the backend's polygon format).
                "points": [[round(lat, 6), round(lng, 6)] for lng, lat in simplified],
            })
    version = {f["properties"]["version"] for f in features} | set()
    valid_on = {f["properties"]["valid_on"] for f in features}
    document = {
        "dataset": "Malawi - Subnational Administrative Boundaries (COD-AB), admin level 2",
        "source": "National Statistics Office of Malawi, published by OCHA on HDX",
        "sourceUrl": HDX_DATASET,
        "license": "Creative Commons Attribution for Intergovernmental Organisations (CC BY-IGO)",
        "attribution": "Boundaries: National Statistics Office of Malawi / OCHA (HDX), CC BY-IGO",
        "sourceVersion": ",".join(sorted(version)),
        "validOn": ",".join(sorted(valid_on)),
        "built": date.today().isoformat(),
        "units": len(features),
        "processing": (f"Parts under {args.min_part_km2} km² dropped; holes dropped; outer rings simplified with "
                       f"Douglas-Peucker to at most {args.max_points} points. For map context only: not survey-grade, "
                       "not an airspace authorisation."),
        "droppedParts": len(dropped),
        "zones": zones,
    }
    Path(args.output).parent.mkdir(parents=True, exist_ok=True)
    Path(args.output).write_text(json.dumps(document, indent=1) + "\n")
    worst = max(zones, key=lambda z: z["simplificationToleranceM"])
    print(f"{len(features)} units -> {len(zones)} zones ({len(dropped)} slivers under {args.min_part_km2} km² dropped). "
          f"Largest simplification tolerance: {worst['simplificationToleranceM']} m ({worst['name']}). Wrote {args.output}")


if __name__ == "__main__":
    main()
