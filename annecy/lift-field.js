// lift-field.js
// The air: thermals and ridge lift. Pure maths, no THREE, so it can be tested on its own.
//
// Coordinates match the simulator: x = east, z = south, bearing 0 = north,
// so a bearing b points along (sin b, -cos b). Altitudes are real metres above sea level.
//
// Vertical air speed w is positive UP. The glider's net climb rate is  w - sink.

export const TAU = Math.PI * 2;
export const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
export const smoothstep = (x, a, b) => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};

// Small seeded random generator, so tests (and replays) can be repeatable
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Wind is described by where it blows FROM (compass degrees) and its speed (m/s).
// Returns the unit vector it blows TOWARDS in simulator coordinates.
export function makeWind(fromDeg = 250, speed = 6) {
  const toRad = (((fromDeg + 180) % 360) * Math.PI) / 180;
  return { fromDeg, speed, x: Math.sin(toRad), z: -Math.cos(toRad) };
}

/* ─────────────── Thermals ─────────────── */
// A thermal is a rising column of warm air:
//   * strongest in the core, fading to the edge, with a ring of gentle sink around it
//   * weak just above the ground, strongest through the middle, dying out toward the top
//   * leaning downwind as it rises
//   * has a life: it grows, lasts a few minutes, then fades away

export function thermalCentre(th, alt) {
  const shift = th.tilt * Math.max(0, alt - th.baseAlt);
  return { x: th.x + th.wind.x * shift, z: th.z + th.wind.z * shift };
}

export function thermalRadiusAt(th, alt) {
  const frac = clamp((alt - th.baseAlt) / (th.topAlt - th.baseAlt), 0, 1);
  return th.radius * (0.8 + 0.5 * frac); // widens as it rises
}

export function thermalLifeFactor(th) {
  const fadeIn = th.fadeIn ?? 20;
  const fadeOut = th.fadeOut ?? 30;
  return smoothstep(th.age, 0, fadeIn) * (1 - smoothstep(th.age, th.life - fadeOut, th.life));
}

export function thermalLift(th, x, z, alt) {
  const span = th.topAlt - th.baseAlt;
  const h = alt - th.baseAlt;
  if (h < 0 || h > span) return 0;
  const frac = h / span;
  const vertical = smoothstep(h, 0, 120) * (1 - smoothstep(frac, 0.72, 1));
  const c = thermalCentre(th, alt);
  const rn = Math.hypot(x - c.x, z - c.z) / thermalRadiusAt(th, alt);
  if (rn > 1.7) return 0;
  const core = Math.pow(1 - smoothstep(rn, 0, 1), 1.25);
  const halo = smoothstep(rn, 0.95, 1.15) * (1 - smoothstep(rn, 1.15, 1.7));
  return th.strength * (core - 0.3 * halo) * vertical * thermalLifeFactor(th);
}

/* ─────────────── Ridge (slope) lift ─────────────── */
// Wind blowing up a slope is forced upward. Lift is the wind speed times the slope
// facing the wind (rise per metre along the wind), strongest close to the slope and
// fading with height above it. The downwind (lee) side gets a milder sink.
//
// `terrain(x, z)` returns ground height in metres (NaN outside the map).

export const RIDGE_DEFAULTS = {
  probe: 60,        // metres either side used to measure the slope (smooths DEM noise)
  maxAgl: 320,      // no ridge lift above this height over the ground
  falloff: 110,     // e-folding height of the lift above the slope
  efficiency: 1,    // multiplies the lift
  lee: 0.5,         // lee-side sink as a fraction of the windward lift
  maxUp: 4,         // m/s
  maxDown: 2        // m/s
};

export function slopeAlongWind(terrain, wind, x, z, probe) {
  const gxp = terrain(x + probe, z);
  const gxm = terrain(x - probe, z);
  const gzp = terrain(x, z + probe);
  const gzm = terrain(x, z - probe);
  if (!Number.isFinite(gxp + gxm + gzp + gzm)) return NaN;
  const gx = (gxp - gxm) / (2 * probe);
  const gz = (gzp - gzm) / (2 * probe);
  return clamp(gx * wind.x + gz * wind.z, -1, 1);
}

export function ridgeLift(wind, terrain, x, z, alt, opts = RIDGE_DEFAULTS) {
  const o = opts === RIDGE_DEFAULTS ? opts : { ...RIDGE_DEFAULTS, ...opts };
  const g = terrain(x, z);
  if (!Number.isFinite(g)) return 0;
  const agl = alt - g;
  if (agl < -5 || agl > o.maxAgl) return 0;
  const s = slopeAlongWind(terrain, wind, x, z, o.probe);
  if (!Number.isFinite(s)) return 0;
  const fall =
    Math.exp(-Math.max(0, agl - 15) / o.falloff) * (1 - smoothstep(agl, 0.7 * o.maxAgl, o.maxAgl));
  const w = wind.speed * s * (s > 0 ? 1 : o.lee) * o.efficiency * fall;
  return clamp(w, -o.maxDown, o.maxUp);
}

// Cells on windward slopes, used to place the ridge-lift wisps.
// Returns a flat Float32Array of [x, z, slope, x, z, slope, ...].
export function ridgeCells({ terrain, wind, bounds, spacing = 120, minSlope = 0.12, minGround = -Infinity, probe = 60 }) {
  const out = [];
  for (let x = bounds.minX; x <= bounds.maxX; x += spacing) {
    for (let z = bounds.minZ; z <= bounds.maxZ; z += spacing) {
      const g = terrain(x, z);
      if (!(g > minGround)) continue;
      const s = slopeAlongWind(terrain, wind, x, z, probe);
      if (s >= minSlope) out.push(x, z, s);
    }
  }
  return new Float32Array(out);
}

/* ─────────────── The field: a set of thermals that come and go ─────────────── */

export class ThermalField {
  constructor(o) {
    this.terrain = o.terrain;
    this.bounds = o.bounds; // { minX, maxX, minZ, maxZ }
    this.wind = o.wind;
    this.rng = o.rng || Math.random;
    this.count = o.count ?? 9;
    this.route = o.route || null; // { from: {x,z}, to: {x,z} } so a couple of thermals are near the flight line
    this.sun = o.sunDir || { x: -0.8, z: 0.6 }; // unit vector (horizontal) pointing TOWARDS the sun
    this.lakeLevel = o.lakeLevel ?? 0;
    this.maxTop = o.maxTop ?? 2000;           // cloud base: thermals stop here (absolute metres)
    this.strengthRange = o.strengthRange ?? [3, 6];
    this.radiusRange = o.radiusRange ?? [130, 300];
    this.minSeparation = o.minSeparation ?? 700;
    this.ridge = { ...RIDGE_DEFAULTS, ...(o.ridge || {}) };
    this.onSpawn = o.onSpawn || (() => {});
    this.onRetire = o.onRetire || (() => {});
    this.thermals = [];
    this._nextId = 1;
  }

  // Where is a thermal likely to start? Sun-facing slopes and dry flat ground, not over
  // the lake, not on cliffs or high snowy ground.
  suitability(x, z, g) {
    if (!Number.isFinite(g)) return 0;
    if (g < this.lakeLevel + 25 || g > 1500) return 0;
    const e = 80;
    const gx = (this.terrain(x + e, z) - this.terrain(x - e, z)) / (2 * e);
    const gz = (this.terrain(x, z + e) - this.terrain(x, z - e)) / (2 * e);
    if (!Number.isFinite(gx + gz)) return 0;
    const slope = Math.hypot(gx, gz);
    if (slope > 0.6) return 0;
    const facing = -gx * this.sun.x - gz * this.sun.z; // downhill direction points at the sun
    let s = 0.4 + 0.6 * clamp(0.5 + facing * 1.5, 0, 1);
    if (slope < 0.06) s = Math.max(s, 0.55);
    return s * (1 - smoothstep(g, 1200, 1500));
  }

  _pickSite(target, spread) {
    const b = this.bounds;
    const margin = 800;
    let best = null;
    let bestScore = 0;
    for (let i = 0; i < 70; i++) {
      let x;
      let z;
      if (target) {
        const a = this.rng() * TAU;
        const r = Math.sqrt(this.rng()) * spread;
        x = target.x + Math.cos(a) * r;
        z = target.z + Math.sin(a) * r;
      } else {
        x = b.minX + margin + this.rng() * (b.maxX - b.minX - 2 * margin);
        z = b.minZ + margin + this.rng() * (b.maxZ - b.minZ - 2 * margin);
      }
      if (x < b.minX + margin || x > b.maxX - margin || z < b.minZ + margin || z > b.maxZ - margin) continue;
      if (this.thermals.some((t) => Math.hypot(t.x - x, t.z - z) < this.minSeparation)) continue;
      const g = this.terrain(x, z);
      const score = this.suitability(x, z, g) * (0.6 + this.rng() * 0.8);
      if (score > bestScore) {
        best = { x, z, ground: g };
        bestScore = score;
      }
    }
    return best;
  }

  _spawn(site, ageFraction = 0) {
    const r = this.rng;
    const [sMin, sMax] = this.strengthRange;
    const [rMin, rMax] = this.radiusRange;
    const strength = sMin + r() * (sMax - sMin);
    const topAlt = Math.max(site.ground + 500, Math.min(this.maxTop, site.ground + 800 + r() * 900));
    const life = 240 + r() * 220;
    const th = {
      id: this._nextId++,
      x: site.x,
      z: site.z,
      baseAlt: site.ground,
      topAlt,
      radius: rMin + r() * (rMax - rMin),
      strength,
      tilt: clamp(this.wind.speed / (strength * 3), 0, 0.5), // metres of downwind drift per metre of climb
      wind: { x: this.wind.x, z: this.wind.z },
      age: ageFraction * life,
      life,
      fadeIn: 20,
      fadeOut: 30
    };
    this.thermals.push(th);
    this.onSpawn(th);
    return th;
  }

  _retire(th) {
    const i = this.thermals.indexOf(th);
    if (i >= 0) this.thermals.splice(i, 1);
    this.onRetire(th);
  }

  // A fresh set of thermals, e.g. for each new flight
  reseed() {
    for (const th of [...this.thermals]) this._retire(th);
    if (this.route) {
      const { from, to } = this.route;
      for (const [f, spread] of [[0.3, 700], [0.62, 700]]) {
        const site = this._pickSite({ x: from.x + (to.x - from.x) * f, z: from.z + (to.z - from.z) * f }, spread);
        if (site) this._spawn(site, 0.15 + this.rng() * 0.2);
      }
    }
    for (let guard = 0; this.thermals.length < this.count && guard < this.count * 4; guard++) {
      const site = this._pickSite(null, 0);
      if (site) this._spawn(site, this.rng() * 0.6);
    }
  }

  // Thermals age, die, and are replaced by new ones elsewhere
  step(dt) {
    for (const th of [...this.thermals]) {
      th.age += dt;
      if (th.age >= th.life) {
        this._retire(th);
        const site = this._pickSite(null, 0);
        if (site) this._spawn(site, 0);
      }
    }
  }

  
sample(x, z, alt) {
  let thermal = 0;
  let strongest = 0;
  let thermalId = 0;
  let thermalDistance = Infinity;
  let thermalRadius = 0;
  let thermalQuality = 0;

  for (const th of this.thermals) {
    const w = thermalLift(th, x, z, alt);

    thermal += w;

    if (Math.abs(w) > Math.abs(strongest)) {
      strongest = w;
      thermalId = th.id;

      const c = thermalCentre(th, alt);
      const radius = thermalRadiusAt(th, alt);
      const distance = Math.hypot(x - c.x, z - c.z);

      thermalDistance = distance;
      thermalRadius = radius;
      thermalQuality = clamp(1 - distance / radius, 0, 1);
    }
  }

  const ridge = ridgeLift(
    this.wind, this.terrain, x, z, alt, this.ridge
  );

  return {
    w: thermal + ridge,
    thermal,
    ridge,
    thermalId,
    thermalDistance,
    thermalRadius,
    thermalQuality
  };
}
}
