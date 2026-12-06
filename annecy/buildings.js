/* ───────── Buildings ─────────
   Reads buildings.bin (written by make_buildings.py) and builds extruded 3D buildings with an
   Alpine / Savoyard look:

   * Pitched roofs: gable and hip on rectangles (wide overhanging eaves, deeper and lower-pitched on
     chalets) and ridge roofs on irregular outlines such as terraces and L-shaped houses
   * Chimneys on many pitched roofs
   * Chalets: timber upper storey over a stone or rendered base, timber gable ends. More
     common the higher you go (valley floor ~450 m, villages up to ~1000 m)
   * Town centres (Annecy old town and the like) get pastel rendered façades: ochre, salmon,
     cream, with terracotta, brown, slate and zinc roofs
   * Roof materials shift with altitude: terracotta tile in the valley, slate, zinc and dark
     timber shingles higher up
   * Flat roofs and grey palettes for industrial and commercial buildings

   Performance: buildings are merged into one mesh per 2 km grid cell, so there are only a few
   dozen draw calls and the GPU skips every cell that is off screen. Vertex colours and normals
   are stored as 8-bit values to keep memory down.

   Heights: buildings keep their true height in metres (they are not stretched by the terrain
   exaggeration slider). Only the ground they stand on moves, so each vertex keeps an "anchor"
   elevation and a metre offset, re-applied when the slider changes. Walls are sunk below the
   lowest ground point under the footprint, so nothing floats on slopes. */

const CHUNK = 2000;          // metres per mesh cell
const SUNK = 1.5;            // walls extend this far below the lowest ground under the footprint
const MAGIC = 'HGB2';
const MAX_WALL_DROP = 10;     // m: longest wall we draw below the roof level on a steep slope
const BAND = 2.6;            // chalets: height of the stone / rendered base before the timber starts

/* ───────── Palettes ───────── */
const WALL_RENDER = ['#f1ece1', '#ebe0c9', '#e3cfa6', '#dcb98b', '#e4c0a6', '#efdcab', '#d9d2c4', '#e8d5bd'];
const WALL_TOWN   = ['#e3b98a', '#dfa98e', '#ecd7a1', '#d8c3a2', '#e9c7a5', '#cfd6d4', '#e6d2c3', '#efe2c4'];
const WALL_STONE  = ['#a8a095', '#b3aa9a', '#9a9488', '#bdb5a5'];
const WALL_WOOD   = ['#6b4a32', '#5d412c', '#7a5436', '#4e3a2a', '#8a5f3c'];
const WALL_GREY   = ['#c9ccd0', '#d7d9db', '#bfc3c7'];
const WALL_PALE   = ['#e7ddc8', '#dcd6c9', '#eadfcb', '#ddd6c8'];

const ROOF = {
  tile:  ['#a95a3c', '#b4643f', '#9c5236', '#c06a45', '#8f4b33'],
  brown: ['#7a4a3c', '#6b4638', '#5a3c31'],
  slate: ['#4f545b', '#5b6068', '#686d74', '#444950'],
  zinc:  ['#8d949b', '#9aa1a8', '#7f868d'],
  wood:  ['#5a4636', '#6b5340', '#4a3a2e'],
  flat:  ['#9a9ea3', '#b3b6ba', '#858a90', '#7c8187']
};
const CHIMNEY = ['#9a6a55', '#8d8880', '#7a7770'];

// Roof material weights [tile, brown, slate, zinc, wood] for the valley, high villages, town centres.
const MIX_VALLEY = [0.50, 0.15, 0.20, 0.15, 0.00];
const MIX_HIGH   = [0.05, 0.10, 0.45, 0.25, 0.15];
const MIX_TOWN   = [0.45, 0.10, 0.30, 0.15, 0.00];
const ROOF_KEYS  = ['tile', 'brown', 'slate', 'zinc', 'wood'];

/** Buildings are decorative, so a missing file must never stop the game: resolves to null. */
export async function loadBuildingsBinary(urls) {
  for (const url of urls) {
    try {
      const res = await fetch(url);
      if (!res.ok) continue;
      const buf = await res.arrayBuffer();
      if (buf.byteLength > 32 && String.fromCharCode(...new Uint8Array(buf, 0, 4)) === MAGIC) return buf;
    } catch {
      /* try the next URL */
    }
  }
  return null;
}

export function createBuildings({ THREE, scene, localXY, heightAt, baseElevation, getExaggeration, minElevation }) {
  const group = new THREE.Group();
  group.name = 'buildings';
  const chunks = [];                           // { mesh, anchor, off }
  const stats = { buildings: 0, vertices: 0, triangles: 0, chunks: 0, skipped: 0, chalets: 0, chimneys: 0, ridgeRoofs: 0 };

  // Palettes as linear 0-255 bytes (vertex colours are interpreted as linear by three.js).
  const toBytes = list => list.map(hex => {
    const c = new THREE.Color(hex);
    return [Math.round(c.r * 255), Math.round(c.g * 255), Math.round(c.b * 255)];
  });
  const P = {
    render: toBytes(WALL_RENDER), town: toBytes(WALL_TOWN), stone: toBytes(WALL_STONE),
    wood: toBytes(WALL_WOOD), grey: toBytes(WALL_GREY), pale: toBytes(WALL_PALE),
    chimney: toBytes(CHIMNEY),
    roof: Object.fromEntries(Object.entries(ROOF).map(([k, v]) => [k, toBytes(v)]))
  };
  const hash = n => (Math.imul(n + 1, 2654435761) >>> 0) / 4294967296;
  const pick = (list, r) => list[Math.min(list.length - 1, Math.floor(r * list.length))];
  // A touch of brightness variation so a street never looks stamped from one mould.
  const shade = (c, r) => {
    const k = 0.93 + 0.14 * r;
    return [Math.min(255, Math.round(c[0] * k)), Math.min(255, Math.round(c[1] * k)), Math.min(255, Math.round(c[2] * k))];
  };
  const blend = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);

  function pickRoof(t, town, r) {
    const w = town ? MIX_TOWN : blend(MIX_VALLEY, MIX_HIGH, t);
    let acc = 0;
    for (let i = 0; i < w.length; i++) { acc += w[i]; if (r < acc) return ROOF_KEYS[i]; }
    return 'slate';
  }

  /* ───────── parse ───────── */
  function parse(buf) {
    const dv = new DataView(buf);
    if (String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3)) !== MAGIC) {
      throw new Error('Not a buildings file');
    }
    const count = dv.getUint32(4, true);
    const lon0 = dv.getFloat64(8, true);
    const lat0 = dv.getFloat64(16, true);
    const unit = dv.getFloat64(24, true);
    let o = 32;
    const out = [];
    for (let i = 0; i < count; i++) {
      const n = dv.getUint8(o);
      const flags = dv.getUint8(o + 1);
      const height = dv.getUint8(o + 2) / 2;
      const urban = dv.getUint8(o + 3) / 255;
      let x = dv.getUint16(o + 4, true);
      let y = dv.getUint16(o + 6, true);
      o += 8;
      const small = (flags & 32) !== 0;
      const pts = new Array(n);
      pts[0] = localXY(lon0 + x * unit, lat0 + y * unit);
      for (let k = 1; k < n; k++) {
        if (small) { x += dv.getInt8(o); y += dv.getInt8(o + 1); o += 2; }
        else { x += dv.getInt16(o, true); y += dv.getInt16(o + 2, true); o += 4; }
        pts[k] = localXY(lon0 + x * unit, lat0 + y * unit);
      }
      out.push({ pts, kind: (flags >> 2) & 7, roof: (flags >> 6) & 3, height, urban, id: i });
    }
    return out;
  }

  /* ───────── geometry for one chunk ───────── */
  function buildChunk(list, earcut) {
    const px = [], pz = [], anchor = [], off = [], nor = [], col = [], idx = [];

    // A vertex: horizontal position, anchor elevation (m a.s.l.), offset above it (scene units).
    const vert = (x, z, a, o, n, c) => {
      px.push(x); pz.push(z); anchor.push(a); off.push(o);
      nor.push(n[0], n[1], n[2]); col.push(c[0], c[1], c[2]);
      return px.length - 1;
    };

    const normalOf = (A, B, C) => {
      const ux = B.x - A.x, uy = B.o - A.o, uz = B.z - A.z;
      const vx = C.x - A.x, vy = C.o - A.o, vz = C.z - A.z;
      const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      const len = Math.hypot(nx, ny, nz);
      return len < 1e-6 ? null : [nx / len, ny / len, nz / len];
    };
    const bytes = n => [Math.round(n[0] * 127), Math.round(n[1] * 127), Math.round(n[2] * 127)];

    // Triangle from three {x, z, a, o} points; normal from the geometry, flipped to face `ref`.
    const tri = (A, B, C, c, ref) => {
      let n = normalOf(A, B, C);
      if (!n) return;
      if (n[0] * ref[0] + n[1] * ref[1] + n[2] * ref[2] < 0) { [B, C] = [C, B]; n = [-n[0], -n[1], -n[2]]; }
      const nb = bytes(n);
      idx.push(vert(A.x, A.z, A.a, A.o, nb, c), vert(B.x, B.z, B.a, B.o, nb, c), vert(C.x, C.z, C.a, C.o, nb, c));
    };

    // Planar quad: 4 vertices instead of 6. Falls back to the other triangle if the first is degenerate.
    const quad = (A, B, C, D, c, ref) => {
      let n = normalOf(A, B, C) || normalOf(A, C, D);
      if (!n) return;
      if (n[0] * ref[0] + n[1] * ref[1] + n[2] * ref[2] < 0) { [B, D] = [D, B]; n = [-n[0], -n[1], -n[2]]; }
      const nb = bytes(n);
      const base = px.length;
      vert(A.x, A.z, A.a, A.o, nb, c); vert(B.x, B.z, B.a, B.o, nb, c);
      vert(C.x, C.z, C.a, C.o, nb, c); vert(D.x, D.z, D.a, D.o, nb, c);
      idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
    };

    /* Ridge roof for an irregular outline. A ridge line runs along the building's long axis; the
       roof height at any point falls off linearly with distance from it, so every wall top follows
       the roof (giving gable ends where the ridge meets the outline). The outline is cut along the
       ridge so the ridge itself is a real edge in the mesh. Returns false if the shape is degenerate. */
    function ridgeRoof(pts, cx, cz, floorA, roofA, total, lowerC, roofC, t, r3, earcut) {
      const n = pts.length;
      // Long axis from the smallest bounding rectangle (try each outline edge direction).
      let best = null;
      for (let i = 0; i < n; i++) {
        const p = pts[i], q = pts[(i + 1) % n];
        const len = Math.hypot(q.x - p.x, q.z - p.z);
        if (len < 0.5) continue;
        const dx = (q.x - p.x) / len, dz = (q.z - p.z) / len;
        let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
        for (const m of pts) {
          const u = (m.x - p.x) * dx + (m.z - p.z) * dz, v = -(m.x - p.x) * dz + (m.z - p.z) * dx;
          if (u < u0) u0 = u; if (u > u1) u1 = u; if (v < v0) v0 = v; if (v > v1) v1 = v;
        }
        const area = (u1 - u0) * (v1 - v0);
        if (!best || area < best.area) best = { area, dx, dz, long: (u1 - u0) >= (v1 - v0) };
      }
      if (!best) return false;
      const ux = best.long ? best.dx : -best.dz, uz = best.long ? best.dz : best.dx;
      const vx = -uz, vz = ux;

      const loc = pts.map(p => ({ x: p.x, z: p.z, lu: (p.x - cx) * ux + (p.z - cz) * uz, lv: (p.x - cx) * vx + (p.z - cz) * vz }));
      let vMin = Infinity, vMax = -Infinity;
      for (const m of loc) { vMin = Math.min(vMin, m.lv); vMax = Math.max(vMax, m.lv); }
      const vMid = (vMin + vMax) / 2, half = (vMax - vMin) / 2;
      if (half < 1.2) return false;                      // too narrow for a roof
      for (const m of loc) m.lv -= vMid;

      const tan = 0.62 - 0.12 * t + 0.10 * (r3 - 0.5);
      const ridgeH = Math.min(5.5, half * tan);
      const eavesO = Math.max(2.2, total - ridgeH);
      const slope = ridgeH / half;
      const hOff = lv => eavesO + Math.max(0, ridgeH - slope * Math.abs(lv));
      const world = (lu, lv) => ({ x: cx + ux * lu + vx * (lv + vMid), z: cz + uz * lu + vz * (lv + vMid) });
      const cross = (p, q) => {                          // where an outline edge crosses the ridge line
        const k = p.lv / (p.lv - q.lv), lu = p.lu + (q.lu - p.lu) * k;
        return { ...world(lu, 0), lu, lv: 0 };
      };

      // Walls: the outline with the ridge crossings inserted, each top following the roof.
      const ring = [];
      for (let i = 0; i < n; i++) {
        const p = loc[i], q = loc[(i + 1) % n];
        ring.push(p);
        if ((p.lv > 0 && q.lv < 0) || (p.lv < 0 && q.lv > 0)) ring.push(cross(p, q));
      }
      for (let i = 0; i < ring.length; i++) {
        const p = ring[i], q = ring[(i + 1) % ring.length];
        const dx = q.x - p.x, dz = q.z - p.z;
        const len = Math.hypot(dx, dz);
        if (len < 0.05) continue;
        const nrm = [Math.round((-dz / len) * 127), 0, Math.round((dx / len) * 127)];
        const base = px.length;
        vert(p.x, p.z, floorA, -SUNK, nrm, lowerC);
        vert(q.x, q.z, floorA, -SUNK, nrm, lowerC);
        vert(q.x, q.z, roofA, hOff(q.lv), nrm, lowerC);
        vert(p.x, p.z, roofA, hOff(p.lv), nrm, lowerC);
        idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
      }

      // Roof: cut the outline along the ridge (both sides), triangulate each side.
      const clip = (poly, sign) => {
        const out = [];
        for (let i = 0; i < poly.length; i++) {
          const p = poly[i], q = poly[(i + 1) % poly.length];
          const dp = p.lv * sign, dq = q.lv * sign;
          if (dp >= 0) out.push(p);
          if ((dp > 0 && dq < 0) || (dp < 0 && dq > 0)) out.push(cross(p, q));
        }
        return out;
      };
      const up = [0, 1, 0];
      for (const sign of [1, -1]) {
        const side = clip(loc, sign);
        if (side.length < 3) continue;
        const faces = earcut(side.map(m => new THREE.Vector2(m.lu, m.lv)), []);
        const V = m => ({ x: m.x, z: m.z, a: roofA, o: hOff(m.lv) });
        for (const [a, c, d] of faces) tri(V(side[a]), V(side[c]), V(side[d]), roofC, up);
      }
      return true;
    }

    for (const b of list) {
      let pts = b.pts;
      const n = pts.length;

      // Ground under the footprint: lowest point (for the wall base) and mean (for the roof).
      let gMin = Infinity, gMax = -Infinity, gSum = 0, gN = 0, cx = 0, cz = 0;
      for (const p of pts) {
        cx += p.x; cz += p.z;
        const g = heightAt(p.x, p.z);
        if (!Number.isNaN(g)) { gMin = Math.min(gMin, g); gMax = Math.max(gMax, g); gSum += g; gN++; }
      }
      cx /= n; cz /= n;
      const gc = heightAt(cx, cz);
      if (!Number.isNaN(gc)) { gMin = Math.min(gMin, gc); gMax = Math.max(gMax, gc); gSum += gc; gN++; }
      if (!gN) { stats.skipped++; continue; }
      // On a slope the roof level sits between the mean and the uphill ground (so the uphill end is
      // not buried), and the downhill wall is capped so big buildings don't become cliffs.
      const roofA = Math.max(gSum / gN + 0.5 * (gMax - gSum / gN), minElevation);
      const floorA = Math.max(gMin, minElevation, roofA - MAX_WALL_DROP);

      // Walls are wound for rings with negative signed area (in x/z), so normalise orientation.
      let s = 0;
      for (let i = 0; i < n; i++) { const p = pts[i], q = pts[(i + 1) % n]; s += p.x * q.z - q.x * p.z; }
      if (s > 0) pts = pts.slice().reverse();

      /* ----- style: depends on kind, altitude and how built-up the neighbourhood is ----- */
      const r1 = hash(b.id * 13 + 1), r2 = hash(b.id * 13 + 2), r3 = hash(b.id * 13 + 3);
      const r4 = hash(b.id * 13 + 4), r5 = hash(b.id * 13 + 5), r6 = hash(b.id * 13 + 6);
      const t = Math.max(0, Math.min(1, (roofA - 520) / 420));      // 0 at the valley floor, 1 up high
      const town = b.urban > 0.45 && b.kind !== 5;
      const pitched = b.roof > 0 && (n === 4 || b.roof === 3);
      const rectRoof = (b.roof === 1 || b.roof === 2) && n === 4;   // gable / hip frame needs a rectangle
      const kind = b.kind;

      let lowerC, upperC = null, roofC;
      if (kind === 1) {
        lowerC = pick(P.grey, r1); roofC = pick(P.roof.flat, r2);
      } else if (kind === 5) {
        lowerC = r1 < 0.5 ? pick(P.wood, r2) : pick(P.grey, r2);
        roofC = pick(P.roof[r3 < 0.5 ? 'zinc' : 'flat'], r4);
      } else if (kind === 3) {
        lowerC = pick(P.stone, r1); roofC = pick(P.roof.slate, r2);
      } else if (kind === 4) {
        lowerC = pick(P.pale, r1); roofC = pick(P.roof[r2 < 0.5 ? 'slate' : 'tile'], r3);
      } else {
        const roofKey = pitched ? pickRoof(t, town, r1) : (r1 < 0.5 ? 'zinc' : 'flat');
        roofC = pick(P.roof[roofKey], r2);
        const chaletChance = town ? 0 : 0.10 + 0.60 * t;
        if (kind === 0 && b.roof === 1 && pitched && r3 < chaletChance) {
          // Stone or rendered ground floor, weathered timber above.
          lowerC = r4 < 0.5 ? pick(P.stone, r5) : pick(P.render, r5);
          upperC = pick(P.wood, r6);
          stats.chalets++;
        } else {
          lowerC = pick(town ? P.town : (t > 0.6 && r4 < 0.35 ? P.stone : P.render), r5);
        }
      }
      lowerC = shade(lowerC, r6);
      roofC = shade(roofC, r5);
      if (upperC) upperC = shade(upperC, r4);
      const gableC = upperC || lowerC;

      /* ----- irregular outlines: ridge roof (terraces, L-shapes, trapezoids...) ----- */
      if (b.roof === 3 && n >= 4 && ridgeRoof(pts, cx, cz, floorA, roofA, b.height, lowerC, roofC, t, r3, earcut)) {
        stats.ridgeRoofs++;
        stats.buildings++;
        continue;
      }

      /* ----- pitched roof frame (rectangles only) ----- */
      let ridgeH = 0, eaves = b.height, f = null;
      if (rectRoof) {
        const e0x = pts[1].x - pts[0].x, e0z = pts[1].z - pts[0].z;
        const e1x = pts[2].x - pts[1].x, e1z = pts[2].z - pts[1].z;
        const l0 = Math.hypot(e0x, e0z), l1 = Math.hypot(e1x, e1z);
        const longE0 = l0 >= l1;
        const ux = (longE0 ? e0x : e1x) / (longE0 ? l0 : l1);
        const uz = (longE0 ? e0z : e1z) / (longE0 ? l0 : l1);
        const a = Math.max(l0, l1) / 2, hb = Math.min(l0, l1) / 2;
        const chaletLook = Boolean(upperC);
        const tan = chaletLook ? 0.46 + 0.06 * r3 : 0.62 - 0.12 * t + 0.10 * (r3 - 0.5);
        ridgeH = Math.min(5.5, hb * tan);
        eaves = Math.max(2.2, b.height - ridgeH);
        f = {
          ux, uz, vx: -uz, vz: ux, a, b: hb, slope: ridgeH / Math.max(hb, 0.5),
          oe: chaletLook ? 0.9 + 0.4 * r2 : 0.35 + 0.30 * r2 + 0.25 * t,      // eaves overhang
          og: chaletLook ? 0.7 + 0.3 * r2 : 0.25 + 0.25 * r2                  // gable-end overhang
        };
      }

      /* ----- walls (chalets: stone/render base, timber above) ----- */
      const split = Boolean(upperC) && eaves >= BAND + 2.2;
      for (let i = 0; i < n; i++) {
        const p = pts[i], q = pts[(i + 1) % n];
        const dx = q.x - p.x, dz = q.z - p.z;
        const len = Math.hypot(dx, dz);
        if (len < 0.05) continue;
        const nrm = [Math.round((-dz / len) * 127), 0, Math.round((dx / len) * 127)];
        const midO = split ? BAND : eaves;
        let base = px.length;
        vert(p.x, p.z, floorA, -SUNK, nrm, lowerC);
        vert(q.x, q.z, floorA, -SUNK, nrm, lowerC);
        vert(q.x, q.z, roofA, midO, nrm, lowerC);
        vert(p.x, p.z, roofA, midO, nrm, lowerC);
        idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
        if (split) {
          base = px.length;
          vert(p.x, p.z, roofA, BAND, nrm, upperC);
          vert(q.x, q.z, roofA, BAND, nrm, upperC);
          vert(q.x, q.z, roofA, eaves, nrm, upperC);
          vert(p.x, p.z, roofA, eaves, nrm, upperC);
          idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
        }
      }

      /* ----- roof ----- */
      const up = [0, 1, 0];
      if (rectRoof) {
        // Local roof frame: u along the ridge, v across it, centred on the building.
        const W = (lu, lv, o) => ({
          x: cx + f.ux * lu + f.vx * lv, z: cz + f.uz * lu + f.vz * lv, a: roofA, o
        });
        const ridgeO = eaves + ridgeH;

        if (b.roof === 1) {
          // Gable: ridge along the long axis; slopes and barge boards overhang the walls.
          const he = eaves - f.oe * f.slope;
          const R1 = W(f.a + f.og, 0, ridgeO), R2 = W(-(f.a + f.og), 0, ridgeO);
          const E = (su, sv) => W(su * (f.a + f.og), sv * (f.b + f.oe), he);
          quad(E(-1, 1), E(1, 1), R1, R2, roofC, up);
          quad(E(1, -1), E(-1, -1), R2, R1, roofC, up);
          // Gable ends sit in the wall plane, in timber on chalets.
          tri(W(f.a, f.b, eaves), W(f.a, -f.b, eaves), W(f.a, 0, ridgeO), gableC, [f.ux, 0, f.uz]);
          tri(W(-f.a, -f.b, eaves), W(-f.a, f.b, eaves), W(-f.a, 0, ridgeO), gableC, [-f.ux, 0, -f.uz]);
        } else {
          // Hip: all four sides slope; the ridge is shorter than the building (a point if square).
          const r = Math.max(0, f.a - f.b);
          const he = eaves - f.oe * f.slope;
          const H1 = W(r, 0, ridgeO), H2 = W(-r, 0, ridgeO);
          const E = (su, sv) => W(su * (f.a + f.oe), sv * (f.b + f.oe), he);
          quad(E(-1, 1), E(1, 1), H1, H2, roofC, up);
          quad(E(1, -1), E(-1, -1), H2, H1, roofC, up);
          tri(E(1, 1), E(1, -1), H1, roofC, up);
          tri(E(-1, -1), E(-1, 1), H2, roofC, up);
        }

        // Chimney on the ridge of about half the larger pitched roofs.
        if (f.a * f.b * 4 > 45 && hash(b.id * 13 + 7) < 0.55) {
          const span = b.roof === 1 ? f.a * 0.6 : Math.max(0, f.a - f.b) * 0.7;
          const lu = (hash(b.id * 13 + 8) * 2 - 1) * span;
          const cc = shade(pick(P.chimney, hash(b.id * 13 + 9)), hash(b.id * 13 + 10));
          const h = 0.35, bottom = ridgeO - 0.6, top = ridgeO + 1.5;
          const corners = [[h, h], [h, -h], [-h, -h], [-h, h]];
          for (let k = 0; k < 4; k++) {
            const [au, av] = corners[k], [bu, bv] = corners[(k + 1) % 4];
            const mu = au + bu, mv = av + bv;                  // outward direction of this face
            quad(W(lu + au, av, bottom), W(lu + bu, bv, bottom), W(lu + bu, bv, top), W(lu + au, av, top),
              cc, [f.ux * mu + f.vx * mv, 0, f.uz * mu + f.vz * mv]);
          }
          quad(W(lu + h, h, top), W(lu + h, -h, top), W(lu - h, -h, top), W(lu - h, h, top), cc, up);
          stats.chimneys++;
        }
      } else {
        // Flat roof: split the footprint into triangles.
        const top = pts.map(p => ({ x: p.x, z: p.z, a: roofA, o: eaves }));
        let faces;
        if (n === 3) faces = [[0, 1, 2]];
        else if (n === 4) faces = [[0, 1, 2], [0, 2, 3]];
        else {
          faces = earcut(pts.map(p => new THREE.Vector2(p.x, p.z)), []);
          if (!faces.length) { faces = []; for (let i = 1; i < n - 1; i++) faces.push([0, i, i + 1]); }
        }
        for (const [a, c, d] of faces) tri(top[a], top[c], top[d], roofC, up);
      }
      stats.buildings++;
    }

    if (!idx.length) return null;

    const geometry = new THREE.BufferGeometry();
    const V = px.length;
    const position = new Float32Array(V * 3);
    for (let i = 0; i < V; i++) { position[i * 3] = px[i]; position[i * 3 + 2] = pz[i]; }
    geometry.setAttribute('position', new THREE.BufferAttribute(position, 3));
    geometry.setAttribute('normal', new THREE.BufferAttribute(Int8Array.from(nor), 3, true));
    geometry.setAttribute('color', new THREE.BufferAttribute(Uint8Array.from(col), 3, true));
    geometry.setIndex(new THREE.BufferAttribute(Uint32Array.from(idx), 1));
    stats.vertices += V;
    stats.triangles += idx.length / 3;
    return { geometry, anchor: Float32Array.from(anchor), off: Float32Array.from(off) };
  }

  /* ───────── build ───────── */
  function build(buf) {
    const all = parse(buf);

    // Group by 2 km cell of the first vertex.
    const cells = new Map();
    for (const b of all) {
      const key = Math.floor(b.pts[0].x / CHUNK) + ',' + Math.floor(b.pts[0].z / CHUNK);
      if (!cells.has(key)) cells.set(key, []);
      cells.get(key).push(b);
    }

    const earcut = (contour, holes) => THREE.ShapeUtils.triangulateShape(contour, holes);
    const material = new THREE.MeshLambertMaterial({ vertexColors: true });   // front faces only: cheaper

    for (const list of cells.values()) {
      const built = buildChunk(list, earcut);
      if (!built) continue;
      const mesh = new THREE.Mesh(built.geometry, material);
      mesh.name = 'buildings-cell';
      group.add(mesh);
      chunks.push({ mesh, anchor: built.anchor, off: built.off });
    }
    scene.add(group);
    stats.chunks = chunks.length;
    updateHeights();
    return stats;
  }

  /** Re-apply ground heights (call after the terrain exaggeration changes). */
  function updateHeights() {
    const k = getExaggeration();
    for (const c of chunks) {
      const attr = c.mesh.geometry.attributes.position;
      const arr = attr.array;
      for (let i = 0; i < c.anchor.length; i++) {
        arr[i * 3 + 1] = (c.anchor[i] - baseElevation) * k + c.off[i];
      }
      attr.needsUpdate = true;
      c.mesh.geometry.computeBoundingSphere();   // so off-screen cells are still culled correctly
    }
  }

  return {
    build,
    updateHeights,
    stats,
    hasBuildings: () => chunks.length > 0,
    isVisible: () => group.visible,
    setVisible(v) { group.visible = v; },
    toggle() { group.visible = !group.visible; return group.visible; }
  };
}
