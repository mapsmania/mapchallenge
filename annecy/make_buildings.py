#!/usr/bin/env python3
"""Turn the raw OSM buildings GeoJSON into a compact binary file for the game.

    python3 make_buildings.py buildings.geojson buildings.bin

What it does, in order:
  1. Drops buildings too small to see from the air (sheds, cadastre slivers), unless they carry
     a height / levels / name tag.
  2. Simplifies each outline (Douglas-Peucker, 0.9 m) and snaps near-rectangular buildings to a
     clean rectangle, which the game can give a gable roof.
  3. Works out a height for every building: real `height` / `building:levels` tags where they
     exist (about 2% of buildings), otherwise an estimate from the building type, its footprint
     size, and how built-up its neighbourhood is, with a little deterministic variation.
  4. Packs everything into a small binary file (about 0.5 MB instead of 20 MB).

Binary layout (little endian):
  header : 'HGB2' | uint32 count | float64 lon0 | float64 lat0 | float64 unitDegrees   (32 bytes)
  each   : uint8 vertexCount | uint8 flags | uint8 height (0.5 m units, total height incl. roof)
           | uint8 urban (0-255: how built-up the neighbourhood is; town centres are high)
           | uint16 x0 | uint16 y0            (first vertex, in units from lon0 / lat0)
           | then (vertexCount-1) deltas: int8 pairs if flags bit5 is set, else int16 pairs
  flags  : bit0 = snapped rectangle | bits2-4 = kind | bit5 = int8 deltas
           | bits6-7 = roof: 0 flat, 1 gable, 2 hip (rectangles), 3 ridge roof (irregular outlines)
  kind   : 0 house/generic, 1 commercial/industrial, 2 apartments, 3 church, 4 civic, 5 minor
"""
import argparse
import collections
import json
import math
import re
import struct

UNIT = 5e-6                 # degrees per coordinate unit (about 0.55 m)
SIMPLIFY_TOL = 0.9          # metres
MIN_AREA = 20.0             # m2: smaller buildings are dropped unless tagged
MIN_AREA_MINOR = 40.0       # m2: garages, sheds, carports
RECT_FIT = 0.90             # footprint area / bounding-rectangle area needed to snap to a rectangle
RECT_MAX_AREA = 600.0       # only snap small and medium buildings; big ones keep their outline
URBAN_CELL = 150.0          # m, grid used to judge how built-up a neighbourhood is

LAT0 = 45.84
KX = 111320.0 * math.cos(math.radians(LAT0))   # metres per degree of longitude
KZ = 110574.0                                  # metres per degree of latitude

KIND_BY_TAG = {
    **dict.fromkeys(['industrial', 'warehouse', 'commercial', 'retail', 'supermarket', 'office',
                     'factory', 'manufacture', 'hangar'], 1),
    **dict.fromkeys(['apartments', 'residential', 'dormitory', 'hotel', 'terrace'], 2),
    **dict.fromkeys(['church', 'cathedral', 'chapel', 'monastery', 'religious', 'temple'], 3),
    **dict.fromkeys(['school', 'university', 'college', 'hospital', 'public', 'civic', 'government',
                     'kindergarten', 'museum', 'train_station', 'sports_hall', 'stadium'], 4),
    **dict.fromkeys(['garage', 'garages', 'shed', 'service', 'roof', 'carport', 'hut', 'cabin',
                     'greenhouse', 'barn', 'farm_auxiliary', 'storage_tank', 'container',
                     'kiosk', 'toilets', 'transformer_tower'], 5),
}

WALL_NUM = re.compile(r'^\s*(\d+(?:[.,]\d+)?)')


def number(value):
    m = WALL_NUM.match(str(value)) if value is not None else None
    return float(m.group(1).replace(',', '.')) if m else None


def to_local(ring):
    return [((lon - 6.19) * KX, (lat - LAT0) * KZ) for lon, lat in ring]


def to_lonlat(pts):
    return [(x / KX + 6.19, y / KZ + LAT0) for x, y in pts]


def area_of(pts):
    s = 0.0
    for (x1, y1), (x2, y2) in zip(pts, pts[1:] + pts[:1]):
        s += x1 * y2 - x2 * y1
    return abs(s) / 2


def d2(a, b):
    return (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2


def seg_dist2(p, a, b):
    dx, dy = b[0] - a[0], b[1] - a[1]
    L = dx * dx + dy * dy
    if L == 0:
        return d2(p, a)
    t = max(0.0, min(1.0, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L))
    return d2(p, (a[0] + t * dx, a[1] + t * dy))


def douglas_peucker(pts, tol):
    keep = [False] * len(pts)
    keep[0] = keep[-1] = True
    stack = [(0, len(pts) - 1)]
    t2 = tol * tol
    while stack:
        a, b = stack.pop()
        far, fd = -1, t2
        for i in range(a + 1, b):
            dd = seg_dist2(pts[i], pts[a], pts[b])
            if dd > fd:
                far, fd = i, dd
        if far >= 0:
            keep[far] = True
            stack += [(a, far), (far, b)]
    return [p for p, k in zip(pts, keep) if k]


def simplify_ring(pts, tol):
    if len(pts) <= 4:
        return pts
    far = max(range(1, len(pts)), key=lambda i: d2(pts[0], pts[i]))
    first = douglas_peucker(pts[:far + 1], tol)
    second = douglas_peucker(pts[far:] + [pts[0]], tol)
    out = first[:-1] + second[:-1]
    return out if len(out) >= 3 else pts[:3]


def convex_hull(pts):
    pts = sorted(set(pts))
    if len(pts) <= 2:
        return pts
    def cross(o, a, b):
        return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])
    lo, hi = [], []
    for p in pts:
        while len(lo) >= 2 and cross(lo[-2], lo[-1], p) <= 0:
            lo.pop()
        lo.append(p)
    for p in reversed(pts):
        while len(hi) >= 2 and cross(hi[-2], hi[-1], p) <= 0:
            hi.pop()
        hi.append(p)
    return lo[:-1] + hi[:-1]


def min_area_rect(pts):
    """Smallest-area bounding rectangle (rotating calipers over the hull edges)."""
    hull = convex_hull(pts)
    best = None
    for (x1, y1), (x2, y2) in zip(hull, hull[1:] + hull[:1]):
        ang = math.atan2(y2 - y1, x2 - x1)
        c, s = math.cos(-ang), math.sin(-ang)
        rot = [(x * c - y * s, x * s + y * c) for x, y in hull]
        x0, x1b = min(p[0] for p in rot), max(p[0] for p in rot)
        y0, y1b = min(p[1] for p in rot), max(p[1] for p in rot)
        a = (x1b - x0) * (y1b - y0)
        if best is None or a < best[0]:
            best = (a, ang, x0, x1b, y0, y1b)
    a, ang, x0, x1b, y0, y1b = best
    c, s = math.cos(ang), math.sin(ang)
    corners = [(x0, y0), (x1b, y0), (x1b, y1b), (x0, y1b)]
    return a, [(x * c - y * s, x * s + y * c) for x, y in corners]


IRREGULAR_MAX_AREA = 1500.0   # m2: bigger irregular buildings (shops, factories) stay flat
IRREGULAR_MAX_VERTS = 20


def roof_style(rect, kind, area, roof_shape, r, nverts=4):
    """0 flat, 1 gable, 2 hip (rectangles), 3 ridge roof (terraces, L-shapes, other outlines)."""
    if roof_shape in ('flat', 'skillion'):
        return 0
    if not rect:
        if kind in (1, 5) or area > IRREGULAR_MAX_AREA or nverts > IRREGULAR_MAX_VERTS:
            return 0
        if kind == 2:
            return 3 if r < 0.55 else 0            # apartment blocks: often flat-roofed
        return 3 if r > 0.12 else 0                # houses, old-town buildings, churches, civic
    if roof_shape in ('hipped', 'half-hipped', 'pyramidal'):
        return 2
    if roof_shape == 'gabled':
        return 1
    if kind in (1, 5):
        return 0                                   # sheds, warehouses: flat
    if kind == 3:
        return 1                                   # churches: long gabled nave
    if kind == 4:
        return 2 if area > 200 else 1
    if kind == 2:
        return 2 if r < 0.6 else 1                 # apartment blocks: mostly hipped
    if area <= 140:
        return 1 if r < 0.9 else 2                 # houses: gabled, the odd hip
    if area <= 600:
        return 2 if r < 0.5 else 1
    return 0


def kind_of(tag):
    return KIND_BY_TAG.get(tag, 0)


def unit_hash(ident):
    n = int(re.sub(r'\D', '', str(ident)) or 0)
    return ((n * 2654435761) % 4294967296) / 4294967296.0


def estimate_height(kind, area, urban, r):
    jitter = 0.88 + 0.24 * r
    if kind == 5:
        base = 3.0
    elif kind == 3:
        base = 14 + min(area / 300, 1) * 4
    elif kind == 1:
        base = 7 + min(area / 400, 1) * 4
    elif kind == 2:
        base = 10 + 4 * urban + min(area / 500, 1) * 3
    elif kind == 4:
        base = 9 + min(area / 600, 1) * 3
    elif area < 45:
        base = 3.5
    elif area < 90:
        base = 6.0
    elif area < 200:
        base = 7.5 + 6 * urban
    else:
        base = 9.0 + 8 * urban
    return max(2.5, min(45.0, base * jitter))


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('src')
    ap.add_argument('dst')
    args = ap.parse_args()

    data = json.load(open(args.src, encoding='utf-8'))
    stats = collections.Counter()
    items = []

    for f in data['features']:
        g = f.get('geometry') or {}
        polys = [g['coordinates']] if g.get('type') == 'Polygon' else \
                g['coordinates'] if g.get('type') == 'MultiPolygon' else []
        props = f.get('properties') or {}
        tag = props.get('building', 'yes')
        kind = kind_of(tag)
        hgt = number(props.get('height'))
        levels = number(props.get('building:levels'))
        tagged = bool(hgt or levels or props.get('name'))
        roof_shape = props.get('roof:shape')
        ident = f.get('id') or props.get('@id') or ''

        for poly in polys:                         # holes are ignored: courtyards are invisible from the air
            pts = to_local(poly[0][:-1])
            if len(pts) < 3:
                continue
            area = area_of(pts)
            stats['input'] += 1
            floor = MIN_AREA_MINOR if kind == 5 else MIN_AREA
            if area < floor and not tagged:
                stats['dropped_small'] += 1
                continue

            pts = simplify_ring(pts, SIMPLIFY_TOL)
            if len(pts) < 3 or area_of(pts) < 1:
                stats['dropped_degenerate'] += 1
                continue

            rect = False
            if area <= RECT_MAX_AREA:
                ra, corners = min_area_rect(pts)
                if ra > 0 and area_of(pts) / ra >= RECT_FIT:
                    pts, rect, area = corners, True, ra
                    stats['snapped_rect'] += 1

            items.append(dict(pts=pts, area=area, kind=kind, hgt=hgt, levels=levels,
                              rect=rect, roof_shape=roof_shape, ident=ident))

    # How built-up is each neighbourhood? Drives height estimates (town centres are taller).
    cover = collections.Counter()
    for it in items:
        if it['area'] >= 40:
            cx = sum(p[0] for p in it['pts']) / len(it['pts'])
            cy = sum(p[1] for p in it['pts']) / len(it['pts'])
            it['cell'] = (int(cx // URBAN_CELL), int(cy // URBAN_CELL))
            cover[it['cell']] += it['area']
        else:
            it['cell'] = None
    cell_area = URBAN_CELL * URBAN_CELL

    out_items = []
    for it in items:
        cx = sum(p[0] for p in it['pts']) / len(it['pts'])
        cy = sum(p[1] for p in it['pts']) / len(it['pts'])
        cell = (int(cx // URBAN_CELL), int(cy // URBAN_CELL))
        urban = max(0.0, min(1.0, (cover.get(cell, 0) / cell_area - 0.10) / 0.25))
        if it['hgt']:
            h = it['hgt']; stats['height_from_tag'] += 1
        elif it['levels']:
            h = it['levels'] * 3.0 + 1.5; stats['height_from_levels'] += 1
        else:
            h = estimate_height(it['kind'], it['area'], urban, unit_hash(it['ident'])); stats['height_estimated'] += 1
        it['h'] = max(2.5, min(127.0, h))
        it['urban'] = urban
        it['roof'] = roof_style(it['rect'], it['kind'], it['area'], it['roof_shape'],
                                unit_hash(str(it['ident']) + 'r'), len(it['pts']))
        out_items.append(it)

    # Quantise
    lons = [p[0] for it in out_items for p in to_lonlat(it['pts'])]
    lats = [p[1] for it in out_items for p in to_lonlat(it['pts'])]
    lon0, lat0 = min(lons), min(lats)

    blobs = []
    for it in out_items:
        ll = to_lonlat(it['pts'])
        # Orientation is normalised in the game; here just quantise.
        q = [(round((lo - lon0) / UNIT), round((la - lat0) / UNIT)) for lo, la in ll]
        if len(q) > 255:
            q = q[:255]
        dx = [(b[0] - a[0], b[1] - a[1]) for a, b in zip(q, q[1:])]
        small = all(-127 <= d[0] <= 127 and -127 <= d[1] <= 127 for d in dx)
        flags = (1 if it['rect'] else 0) | (it['kind'] << 2) | (32 if small else 0) | (it['roof'] << 6)
        buf = struct.pack('<BBBBHH', len(q), flags, min(255, round(it['h'] * 2)),
                          round(it['urban'] * 255), q[0][0], q[0][1])
        fmt = '<bb' if small else '<hh'
        for d in dx:
            buf += struct.pack(fmt, d[0], d[1])
        blobs.append(buf)
        stats['kind_%d' % it['kind']] += 1
        stats['roof_%d' % it['roof']] += 1

    with open(args.dst, 'wb') as fh:
        fh.write(b'HGB2' + struct.pack('<Iddd', len(blobs), lon0, lat0, UNIT))
        for b in blobs:
            fh.write(b)

    size = 32 + sum(len(b) for b in blobs)
    verts = sum(it['pts'].__len__() for it in out_items)
    print(f"input polygons        {stats['input']:,}")
    print(f"dropped (too small)   {stats['dropped_small']:,}")
    print(f"dropped (degenerate)  {stats['dropped_degenerate']:,}")
    print(f"kept                  {len(blobs):,}   ({verts:,} vertices, {verts / max(1, len(blobs)):.1f} per building)")
    print(f"snapped to rectangle  {stats['snapped_rect']:,}")
    print(f"roofs                 {stats['roof_1']:,} gable, {stats['roof_2']:,} hip, {stats['roof_3']:,} ridge (irregular), {stats['roof_0']:,} flat")
    print(f"heights               {stats['height_from_tag']:,} from height tag, {stats['height_from_levels']:,} from levels, {stats['height_estimated']:,} estimated")
    print(f"kinds                 " + ', '.join(f"{k}:{stats['kind_%d' % k]:,}" for k in range(6)))
    print(f"wrote {args.dst}: {size / 1024:.0f} KB")


if __name__ == '__main__':
    main()
