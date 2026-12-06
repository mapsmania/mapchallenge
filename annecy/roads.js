/* ───────── Roads ─────────
   Turns a GeoJSON file of road LineStrings into one mesh of flat ribbons draped on the terrain.

   Why ribbons rather than GL lines: GL lines are always 1 px wide, so they vanish at flying
   distances. A ribbon has a real width in metres, so it stays visible from the air and
   shrinks naturally with distance.

   Why the heights come from the terrain *mesh* (heightAt) and not the raw elevation data:
   the terrain is drawn on a coarse grid, so a road placed at the true elevation would sink
   into hillsides or float above them. Sampling the mesh surface keeps the road on it.
   Heights are stored in metres and re-applied whenever terrain exaggeration changes. */

// Road class -> ribbon width (m), colour, and a tiny extra lift so bigger roads win at junctions.
const STYLE = {
  motorway:       { w: 22, c: '#f2c261', lift: 1.2 },
  motorway_link:  { w: 9,  c: '#f2c261', lift: 1.1 },
  trunk:          { w: 18, c: '#f2c261', lift: 1.0 },
  trunk_link:     { w: 8,  c: '#f2c261', lift: 0.9 },
  primary:        { w: 15, c: '#efe2b4', lift: 0.8 },
  primary_link:   { w: 8,  c: '#efe2b4', lift: 0.7 },
  secondary:      { w: 12, c: '#e3dfd3', lift: 0.5 },
  secondary_link: { w: 7,  c: '#e3dfd3', lift: 0.4 },
  tertiary:       { w: 10, c: '#cdc8ba', lift: 0.2 },
  tertiary_link:  { w: 7,  c: '#cdc8ba', lift: 0.1 }
};
const FALLBACK = { w: 8, c: '#cdc8ba', lift: 0 };

const SEGMENT_MAX = 24;      // m: long OSM segments are split so the road follows the terrain
const BASE_LIFT = 3;         // scene units above the terrain surface (helps with depth-buffer shimmer)
const MIN_RUN_POINTS = 2;

/** Roads are decorative, so a missing file must never stop the game: resolves to null instead. */
export async function loadRoadsGeoJSON(urls) {
  for (const url of urls) {
    try {
      const res = await fetch(url);
      if (!res.ok) continue;
      const json = await res.json();
      if (json?.features?.length) return json;
    } catch {
      /* try the next URL */
    }
  }
  return null;
}

export function createRoads({ THREE, scene, localXY, heightAt, baseElevation, getExaggeration, minElevation }) {
  let mesh = null;
  let geometry = null;
  let elev = null;     // metres above sea level, one per vertex
  let lift = null;     // scene units, one per vertex
  const stats = { roads: 0, km: 0, tunnelsSkipped: 0, vertices: 0 };

  function build(geojson) {
    const pos = [];
    const elevations = [];
    const lifts = [];
    const colors = [];
    const index = [];
    const color = new THREE.Color();
    let metres = 0;

    function addRun(run, style) {
      const n = run.length;
      const hw = style.w / 2;
      color.set(style.c);
      const base = pos.length / 3;

      for (let i = 0; i < n; i++) {
        const prev = run[Math.max(0, i - 1)];
        const next = run[Math.min(n - 1, i + 1)];
        let tx = next.x - prev.x;
        let tz = next.z - prev.z;
        const len = Math.hypot(tx, tz) || 1;
        tx /= len; tz /= len;

        // Widen on bends so the ribbon keeps its width (capped so tight corners can't spike).
        let scale = 1;
        if (i > 0) {
          const dx = run[i].x - run[i - 1].x;
          const dz = run[i].z - run[i - 1].z;
          const dl = Math.hypot(dx, dz) || 1;
          scale = 1 / Math.max(0.55, (tx * dx + tz * dz) / dl);
        }

        const nx = -tz * hw * scale;
        const nz = tx * hw * scale;
        const p = run[i];
        const lx = p.x + nx, lz = p.z + nz;
        const rx = p.x - nx, rz = p.z - nz;

        // Each edge samples its own height so the ribbon hugs cross-slopes.
        let hl = heightAt(lx, lz);
        let hr = heightAt(rx, rz);
        if (Number.isNaN(hl)) hl = p.h;
        if (Number.isNaN(hr)) hr = p.h;

        for (const [x, z, h] of [[lx, lz, hl], [rx, rz, hr]]) {
          pos.push(x, 0, z);
          elevations.push(Math.max(h, minElevation));
          lifts.push(BASE_LIFT + style.lift);
          colors.push(color.r, color.g, color.b);
        }
      }

      // Left = 2i, right = 2i+1. This winding faces upward.
      for (let i = 0; i < n - 1; i++) {
        const a = base + i * 2, b = a + 1, c = a + 2, d = a + 3;
        index.push(a, c, b, b, c, d);
      }
    }

    function addLine(coords, style) {
      // 1. project and densify
      const dense = [];
      let last = null;
      for (const c of coords) {
        const p = localXY(c[0], c[1]);
        if (last) {
          const dist = Math.hypot(p.x - last.x, p.z - last.z);
          const steps = Math.max(1, Math.ceil(dist / SEGMENT_MAX));
          for (let s = 1; s <= steps; s++) {
            const f = s / steps;
            dense.push({ x: last.x + (p.x - last.x) * f, z: last.z + (p.z - last.z) * f });
          }
          metres += dist;
        } else {
          dense.push(p);
        }
        last = p;
      }

      // 2. split into runs wherever the terrain grid doesn't cover the road
      let run = [];
      for (const p of dense) {
        const h = heightAt(p.x, p.z);
        if (Number.isNaN(h)) {
          if (run.length >= MIN_RUN_POINTS) addRun(run, style);
          run = [];
        } else {
          run.push({ x: p.x, z: p.z, h });
        }
      }
      if (run.length >= MIN_RUN_POINTS) addRun(run, style);
    }

    for (const f of geojson.features || []) {
      const g = f.geometry;
      if (!g) continue;
      const props = f.properties || {};
      // A road in a tunnel is under the mountain, not on it.
      if (props.tunnel === 'yes' || props.tunnel === 'building_passage') {
        stats.tunnelsSkipped++;
        continue;
      }
      const lines = g.type === 'LineString' ? [g.coordinates]
        : g.type === 'MultiLineString' ? g.coordinates : [];
      const style = STYLE[props.highway] || FALLBACK;
      for (const line of lines) {
        if (line.length < 2) continue;
        addLine(line, style);
        stats.roads++;
      }
    }

    if (!pos.length) return stats;

    elev = Float32Array.from(elevations);
    lift = Float32Array.from(lifts);
    geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(Float32Array.from(pos), 3));
    geometry.setAttribute('color', new THREE.BufferAttribute(Float32Array.from(colors), 3));
    geometry.setIndex(new THREE.BufferAttribute(Uint32Array.from(index), 1));

    mesh = new THREE.Mesh(geometry, new THREE.MeshLambertMaterial({
      vertexColors: true,
      side: THREE.DoubleSide,
      polygonOffset: true,          // pull the ribbons towards the camera to beat z-fighting
      polygonOffsetFactor: -4,
      polygonOffsetUnits: -4
    }));
    mesh.frustumCulled = false;
    mesh.name = 'roads';
    scene.add(mesh);

    stats.km = Math.round(metres / 1000);
    stats.vertices = pos.length / 3;
    updateHeights();
    return stats;
  }

  /** Re-apply heights (call after the terrain exaggeration changes). */
  function updateHeights() {
    if (!geometry) return;
    const arr = geometry.attributes.position.array;
    const k = getExaggeration();
    for (let i = 0; i < elev.length; i++) {
      arr[i * 3 + 1] = (elev[i] - baseElevation) * k + lift[i];
    }
    geometry.attributes.position.needsUpdate = true;
    geometry.computeVertexNormals();   // so the roads are shaded like the slope they lie on
  }

  return {
    build,
    updateHeights,
    stats,
    hasRoads: () => Boolean(mesh),
    isVisible: () => (mesh ? mesh.visible : false),
    setVisible(v) { if (mesh) mesh.visible = v; },
    toggle() { if (mesh) mesh.visible = !mesh.visible; return mesh ? mesh.visible : false; }
  };
}
