/* ───────── Buildings ─────────
   Reads buildings.bin (written by make_buildings.py) and builds extruded 3D buildings:
   walls, plus a gable roof for rectangular houses and a flat roof for everything else.

   Performance: buildings are merged into one mesh per 2 km grid cell, so there are only a few
   dozen draw calls and the GPU skips every cell that is off screen. Vertex colours and normals
   are stored as 8-bit values to keep memory down.

   Heights: buildings keep their true height in metres (they are not stretched by the terrain
   exaggeration slider). Only the ground they stand on moves, so each building keeps one
   "anchor" elevation and a metre offset, and heights are re-applied when the slider changes.
   Walls are sunk below the lowest ground point under the footprint, so nothing floats on slopes. */

const CHUNK = 2000;          // metres per mesh cell
const SUNK = 1.5;            // walls extend this far below the lowest ground under the footprint
const MAGIC = 'HGB1';

// [r, g, b] palettes by building kind: 0 house, 1 commercial/industrial, 2 apartments,
// 3 church, 4 civic, 5 minor (garages, sheds).
const WALLS = [
  ['#e8dfcf', '#efe6d6', '#dcd3c1', '#f1ebe0', '#d9c9ae', '#e5d5c0'],
  ['#c9ccd0', '#d7d9db', '#bfc3c7'],
  ['#efe9de', '#e2dccf', '#f3efe6', '#d8d2c4'],
  ['#ddd6c8', '#e6dfd0'],
  ['#e7ddc8', '#dcd6c9', '#eadfcb'],
  ['#c8c2b4', '#bdb7aa']
];
const ROOFS = [
  ['#9b5a43', '#a8634a', '#7a4a3c', '#5d6168', '#6b6f76', '#8a5545'],
  ['#9a9ea3', '#b3b6ba', '#858a90'],
  ['#7f8388', '#8f5a47', '#6e7278'],
  ['#4f5560', '#5b616b'],
  ['#6e7278', '#8c5642', '#7b7f85'],
  ['#8a8f94', '#7c8187']
];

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
  const stats = { buildings: 0, vertices: 0, triangles: 0, chunks: 0, skipped: 0 };

  // Palettes as linear 0-255 bytes (vertex colours are interpreted as linear by three.js).
  const toBytes = list => list.map(hex => {
    const c = new THREE.Color(hex);
    return [Math.round(c.r * 255), Math.round(c.g * 255), Math.round(c.b * 255)];
  });
  const wallBytes = WALLS.map(toBytes);
  const roofBytes = ROOFS.map(toBytes);
  const hash = n => (Math.imul(n + 1, 2654435761) >>> 0) / 4294967296;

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
      let x = dv.getUint16(o + 3, true);
      let y = dv.getUint16(o + 5, true);
      o += 7;
      const small = (flags & 32) !== 0;
      const pts = new Array(n);
      pts[0] = localXY(lon0 + x * unit, lat0 + y * unit);
      for (let k = 1; k < n; k++) {
        if (small) { x += dv.getInt8(o); y += dv.getInt8(o + 1); o += 2; }
        else { x += dv.getInt16(o, true); y += dv.getInt16(o + 2, true); o += 4; }
        pts[k] = localXY(lon0 + x * unit, lat0 + y * unit);
      }
      out.push({ pts, gable: (flags & 1) !== 0, kind: (flags >> 2) & 7, height, id: i });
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

    // Triangle from three {x, z, a, o} points; normal from the geometry, flipped to face `ref`.
    const tri = (A, B, C, c, ref) => {
      const ux = B.x - A.x, uy = B.o - A.o, uz = B.z - A.z;
      const vx = C.x - A.x, vy = C.o - A.o, vz = C.z - A.z;
      let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      const len = Math.hypot(nx, ny, nz);
      if (len < 1e-6) return;
      nx /= len; ny /= len; nz /= len;
      if (nx * ref[0] + ny * ref[1] + nz * ref[2] < 0) { [B, C] = [C, B]; nx = -nx; ny = -ny; nz = -nz; }
      const n = [Math.round(nx * 127), Math.round(ny * 127), Math.round(nz * 127)];
      idx.push(vert(A.x, A.z, A.a, A.o, n, c), vert(B.x, B.z, B.a, B.o, n, c), vert(C.x, C.z, C.a, C.o, n, c));
    };

    for (const b of list) {
      let pts = b.pts;
      const n = pts.length;

      // Ground under the footprint: lowest point (for the wall base) and mean (for the roof).
      let gMin = Infinity, gSum = 0, gN = 0, cx = 0, cz = 0;
      for (const p of pts) {
        cx += p.x; cz += p.z;
        const g = heightAt(p.x, p.z);
        if (!Number.isNaN(g)) { gMin = Math.min(gMin, g); gSum += g; gN++; }
      }
      cx /= n; cz /= n;
      const gc = heightAt(cx, cz);
      if (!Number.isNaN(gc)) { gMin = Math.min(gMin, gc); gSum += gc; gN++; }
      if (!gN) { stats.skipped++; continue; }
      const floorA = Math.max(gMin, minElevation);
      const roofA = Math.max(gSum / gN, minElevation);

      // Walls are wound for rings with negative signed area (in x/z), so normalise orientation.
      let s = 0;
      for (let i = 0; i < n; i++) { const p = pts[i], q = pts[(i + 1) % n]; s += p.x * q.z - q.x * p.z; }
      if (s > 0) pts = pts.slice().reverse();

      const wallC = wallBytes[b.kind][Math.floor(hash(b.id * 3) * wallBytes[b.kind].length)];
      const roofC = roofBytes[b.kind][Math.floor(hash(b.id * 3 + 1) * roofBytes[b.kind].length)];

      const gable = b.gable && n === 4;
      let ridgeH = 0, eaves = b.height;
      if (gable) {
        const e0 = Math.hypot(pts[1].x - pts[0].x, pts[1].z - pts[0].z);
        const e1 = Math.hypot(pts[2].x - pts[1].x, pts[2].z - pts[1].z);
        ridgeH = Math.min(4.5, 0.35 * Math.min(e0, e1));
        eaves = Math.max(2.2, b.height - ridgeH);
      }

      // Walls
      for (let i = 0; i < n; i++) {
        const p = pts[i], q = pts[(i + 1) % n];
        const dx = q.x - p.x, dz = q.z - p.z;
        const len = Math.hypot(dx, dz);
        if (len < 0.05) continue;
        const nrm = [Math.round((-dz / len) * 127), 0, Math.round((dx / len) * 127)];
        const base = px.length;
        vert(p.x, p.z, floorA, -SUNK, nrm, wallC);
        vert(q.x, q.z, floorA, -SUNK, nrm, wallC);
        vert(q.x, q.z, roofA, eaves, nrm, wallC);
        vert(p.x, p.z, roofA, eaves, nrm, wallC);
        idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
      }

      const top = pts.map(p => ({ x: p.x, z: p.z, a: roofA, o: eaves }));
      if (gable) {
        // Ridge runs along the longer side, between the midpoints of the two short edges.
        const e0 = Math.hypot(top[1].x - top[0].x, top[1].z - top[0].z);
        const e1 = Math.hypot(top[2].x - top[1].x, top[2].z - top[1].z);
        const t = e0 >= e1 ? top : [top[1], top[2], top[3], top[0]];
        const mid = (a, c) => ({ x: (a.x + c.x) / 2, z: (a.z + c.z) / 2, a: roofA, o: eaves + ridgeH });
        const r1 = mid(t[1], t[2]);
        const r2 = mid(t[3], t[0]);
        const up = [0, 1, 0];
        tri(t[0], t[1], r1, roofC, up); tri(t[0], r1, r2, roofC, up);       // slope 1
        tri(t[2], t[3], r2, roofC, up); tri(t[2], r2, r1, roofC, up);       // slope 2
        tri(t[1], t[2], r1, wallC, [r1.x - cx, 0, r1.z - cz]);               // gable ends
        tri(t[3], t[0], r2, wallC, [r2.x - cx, 0, r2.z - cz]);
      } else {
        // Flat roof: split the footprint into triangles.
        let faces;
        if (n === 3) faces = [[0, 1, 2]];
        else if (n === 4) faces = [[0, 1, 2], [0, 2, 3]];
        else {
          faces = earcut(pts.map(p => new THREE.Vector2(p.x, p.z)), []);
          if (!faces.length) { faces = []; for (let i = 1; i < n - 1; i++) faces.push([0, i, i + 1]); }
        }
        for (const [a, c, d] of faces) tri(top[a], top[c], top[d], roofC, [0, 1, 0]);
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
