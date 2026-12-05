// lift.js
// Thermals and ridge lift for the hang-glider sim: the air field (lift-field.js), how it
// looks, and a variometer readout.
//
//   const lift = createLiftSystem({ THREE, scene, renderer, terrain, sy, getExaggeration,
//                                   baseElevation, lakeLevel, bounds, route, sunDir });
//   lift.reseed();                      // new thermals (call for each new flight)
//   const air = lift.sample(x, z, alt); // { w, thermal, ridge }  w = vertical air speed, + is up
//   lift.update(dt, { camera, focusX, focusZ, mapView, advance, air });   // every frame
//   lift.toggleVisible();               // hide / show the wisps and ribbons
//
// What you see:
//   * Thermals - three translucent helical ribbons spiralling up the column (the inner one
//     spins and flows faster), plus drifting wisps that rise quicker in the strong core.
//     Warm colours, deeper orange for stronger thermals.
//   * Ridge lift - pale blue wisps streaming up and along the windward slopes.

import {
  ThermalField, makeWind, ridgeCells, ridgeLift, thermalLifeFactor, smoothstep, clamp, TAU
} from './lift-field.js';

const RIBBON_VERT = /* glsl */ `
  attribute float aH;
  attribute float aV;
  uniform float uTime, uExag, uBase;
  uniform float uBaseAlt, uHeight, uRadius, uTurns, uPhase, uOmega, uBand, uTilt;
  uniform vec2 uCentre, uWind;
  varying float vH;
  varying float vV;
  varying float vDist;
  void main() {
    float h = aH * uHeight + aV * uBand * 0.5;
    float hc = clamp(h, 0.0, uHeight);
    float ang = uPhase + uTurns * 6.2831853 * aH + uOmega * uTime;
    float rad = uRadius * (0.8 + 0.5 * aH) * (1.0 + 0.06 * sin(aH * 9.0 + uTime * 0.7));
    vec2 xz = uCentre + rad * vec2(cos(ang), sin(ang)) + uWind * uTilt * hc;
    float y = (uBaseAlt + h - uBase) * uExag;
    vec4 mv = viewMatrix * vec4(xz.x, y, xz.y, 1.0);
    vH = aH;
    vV = aV;
    vDist = -mv.z;
    gl_Position = projectionMatrix * mv;
  }
`;

const RIBBON_FRAG = /* glsl */ `
  uniform vec3 uColor;
  uniform float uAlpha, uTime, uFlow, uFade;
  varying float vH;
  varying float vV;
  varying float vDist;
  void main() {
    float edge = pow(1.0 - abs(vV), 1.5);
    float flow = 0.55 + 0.45 * sin(vH * 70.0 - uTime * uFlow);
    float ends = smoothstep(0.0, 0.08, vH) * (1.0 - smoothstep(0.75, 1.0, vH));
    float far = 1.0 - smoothstep(14000.0, 26000.0, vDist);
    gl_FragColor = vec4(uColor, uAlpha * uFade * edge * flow * ends * far);
  }
`;

const WISP_VERT = /* glsl */ `
  attribute float aAlpha;
  attribute float aSize;
  uniform float uPixelScale, uMaxPx;
  varying float vAlpha;
  void main() {
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    float dist = max(-mv.z, 1.0);
    gl_Position = projectionMatrix * mv;
    gl_PointSize = min(aSize * uPixelScale / dist, uMaxPx);
    vAlpha = aAlpha * (1.0 - smoothstep(14000.0, 26000.0, dist));
  }
`;

const WISP_FRAG = /* glsl */ `
  uniform vec3 uColor;
  varying float vAlpha;
  void main() {
    float d = length(gl_PointCoord - 0.5);
    float a = smoothstep(0.5, 0.05, d);
    gl_FragColor = vec4(uColor, a * vAlpha);
  }
`;

export function createLiftSystem({
  THREE, scene, renderer, terrain, sy, getExaggeration, baseElevation, lakeLevel,
  bounds, route, sunDir, wind: windOpts = {}, options = {}
}) {
  const wind = makeWind(windOpts.fromDeg ?? 250, windOpts.speed ?? 6);
  const rand = Math.random;

  const group = new THREE.Group();
  group.name = 'lift';
  scene.add(group);

  // Uniforms shared by every ribbon / wisp material (one write updates them all)
  const shared = {
    uTime: { value: 0 },
    uExag: { value: getExaggeration() },
    uBase: { value: baseElevation },
    uPixelScale: { value: 800 },
    uMaxPx: { value: 110 }
  };

  const THERMAL_RIBBONS = [
    { f: 0.30, band: 36 },
    { f: 0.62, band: 54 },
    { f: 0.92, band: 72 }
  ];
  const warm = new THREE.Color(0xffe6a8);
  const hot = new THREE.Color(0xff9a3c);

  /* ───────── shared ribbon geometry (the shape is done in the vertex shader) ───────── */
  const SEGMENTS = 150;
  const ribbonGeometry = (() => {
    const verts = (SEGMENTS + 1) * 2;
    const aH = new Float32Array(verts);
    const aV = new Float32Array(verts);
    const idx = [];
    for (let i = 0; i <= SEGMENTS; i++) {
      aH[i * 2] = aH[i * 2 + 1] = i / SEGMENTS;
      aV[i * 2] = -1;
      aV[i * 2 + 1] = 1;
      if (i < SEGMENTS) {
        const a = i * 2;
        idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(verts * 3), 3)); // placeholder
    g.setAttribute('aH', new THREE.BufferAttribute(aH, 1));
    g.setAttribute('aV', new THREE.BufferAttribute(aV, 1));
    g.setIndex(idx);
    return g;
  })();

  function makeRibbonMaterial() {
    return new THREE.ShaderMaterial({
      uniforms: {
        ...shared,
        uBaseAlt: { value: 0 }, uHeight: { value: 1000 }, uRadius: { value: 100 },
        uTurns: { value: 3 }, uPhase: { value: 0 }, uOmega: { value: 0.4 }, uBand: { value: 40 },
        uTilt: { value: 0 }, uCentre: { value: new THREE.Vector2() }, uWind: { value: new THREE.Vector2() },
        uColor: { value: new THREE.Color() }, uAlpha: { value: 0.4 }, uFlow: { value: 3 }, uFade: { value: 1 }
      },
      vertexShader: RIBBON_VERT,
      fragmentShader: RIBBON_FRAG,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide
    });
  }

  function makeWispMaterial(color) {
    return new THREE.ShaderMaterial({
      uniforms: { ...shared, uColor: { value: new THREE.Color(color) } },
      vertexShader: WISP_VERT,
      fragmentShader: WISP_FRAG,
      transparent: true,
      depthWrite: false
    });
  }

  function makeWispPoints(count, material) {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(count * 3), 3));
    geo.setAttribute('aAlpha', new THREE.BufferAttribute(new Float32Array(count), 1));
    geo.setAttribute('aSize', new THREE.BufferAttribute(new Float32Array(count), 1));
    const pts = new THREE.Points(geo, material);
    pts.frustumCulled = false;
    pts.renderOrder = 3;
    return pts;
  }

  /* ───────── one thermal: ribbons + rising wisps ───────── */
  const WISPS_PER_THERMAL = options.wispsPerThermal ?? 70;

  class ThermalVisual {
    constructor(th, strengthRange) {
      this.th = th;
      this.group = new THREE.Group();
      group.add(this.group);
      const height = th.topAlt - th.baseAlt;
      const t01 = clamp((th.strength - strengthRange[0]) / Math.max(1e-6, strengthRange[1] - strengthRange[0]), 0, 1);
      const colour = warm.clone().lerp(hot, t01);

      this.ribbons = THERMAL_RIBBONS.map((r, k) => {
        const mat = makeRibbonMaterial();
        const u = mat.uniforms;
        u.uCentre.value.set(th.x, th.z);
        u.uWind.value.set(th.wind.x, th.wind.z);
        u.uBaseAlt.value = th.baseAlt;
        u.uHeight.value = height;
        u.uRadius.value = th.radius * r.f;
        u.uTurns.value = Math.max(1.5, height / 380);
        u.uPhase.value = rand() * TAU + k * 2.1;
        u.uOmega.value = 0.7 * (1.25 - r.f);  // inner ribbons turn faster
        u.uBand.value = r.band;
        u.uTilt.value = th.tilt;
        u.uFlow.value = 3.5 * (1.45 - r.f);   // ...and flow upward faster
        u.uColor.value.copy(colour);
        u.uAlpha.value = 0.30 + 0.22 * t01;
        const mesh = new THREE.Mesh(ribbonGeometry, mat);
        mesh.frustumCulled = false;
        mesh.renderOrder = 2;
        this.group.add(mesh);
        return mesh;
      });

      this.wispMaterial = makeWispMaterial(colour.clone().lerp(new THREE.Color(0xffffff), 0.35));
      this.wisps = makeWispPoints(WISPS_PER_THERMAL, this.wispMaterial);
      this.group.add(this.wisps);
      this.p = Array.from({ length: WISPS_PER_THERMAL }, () => this.respawn({}, true));
    }

    respawn(p, scatter = false) {
      const th = this.th;
      p.h = scatter ? rand() * (th.topAlt - th.baseAlt) : rand() * 40;
      p.r = th.radius * 0.95 * Math.pow(rand(), 0.8); // more wisps toward the core
      p.a = rand() * TAU;
      return p;
    }

    update(dt) {
      const th = this.th;
      const height = th.topAlt - th.baseAlt;
      const life = thermalLifeFactor(th);
      const pos = this.wisps.geometry.attributes.position;
      const alpha = this.wisps.geometry.attributes.aAlpha;
      const size = this.wisps.geometry.attributes.aSize;

      for (let i = 0; i < this.p.length; i++) {
        const p = this.p[i];
        const rn = p.r / th.radius;
        const core = 1 - smoothstep(rn, 0, 1);
        // rise quicker in the strong inner core; spin gently, a little faster toward the middle
        p.h += (0.4 + 0.6 * core) * th.strength * 3.0 * dt;
        p.a += (0.25 + 0.55 * (1 - rn * 0.8)) * dt;
        if (p.h > height) this.respawn(p);

        const frac = p.h / height;
        const rad = p.r * (0.8 + 0.5 * frac);
        const drift = th.tilt * p.h;
        pos.setXYZ(
          i,
          th.x + th.wind.x * drift + Math.cos(p.a) * rad,
          sy(th.baseAlt + p.h),
          th.z + th.wind.z * drift + Math.sin(p.a) * rad
        );
        alpha.setX(i, life * (0.25 + 0.55 * core) * smoothstep(frac, 0, 0.06) * (1 - smoothstep(frac, 0.75, 1)));
        size.setX(i, 34 + 44 * core);
      }
      pos.needsUpdate = alpha.needsUpdate = size.needsUpdate = true;

      for (const mesh of this.ribbons) mesh.material.uniforms.uFade.value = life;
    }

    dispose() {
      group.remove(this.group);
      for (const m of this.ribbons) m.material.dispose();
      this.wisps.geometry.dispose();
      this.wispMaterial.dispose();
    }
  }

  /* ───────── the field ───────── */
  const strengthRange = options.strengthRange ?? [3.7, 6.8];
  const visuals = new Map();

  const field = new ThermalField({
    terrain,
    bounds,
    wind,
    route,
    sunDir,
    lakeLevel,
    count: options.thermalCount ?? 9,
    maxTop: options.cloudBase ?? 2000,
    strengthRange,
    radiusRange: options.radiusRange ?? [150, 330],
    ridge: options.ridge,
    onSpawn: (th) => visuals.set(th.id, new ThermalVisual(th, strengthRange)),
    onRetire: (th) => {
      visuals.get(th.id)?.dispose();
      visuals.delete(th.id);
    }
  });

  /* ───────── ridge-lift wisps: streams that follow the windward slopes ───────── */
  const cells = ridgeCells({
    terrain,
    wind,
    bounds,
    spacing: 120,
    minSlope: 0.12,
    minGround: lakeLevel + 12
  });
  const cellCount = cells.length / 3;
  const RIDGE_N = cellCount ? (options.ridgeWisps ?? 520) : 0;
  const ridgeMaterial = makeWispMaterial(0xcfeaff);
  const ridgeWisps = makeWispPoints(Math.max(RIDGE_N, 1), ridgeMaterial);
  ridgeWisps.visible = RIDGE_N > 0;
  group.add(ridgeWisps);

  const rp = Array.from({ length: RIDGE_N }, () => ({ x: 0, z: 0, agl: 0, age: 0, life: 1, dead: true }));
  const focus = { x: 0, z: 0, radius: 3200 };

  function respawnRidge(p) {
    for (let tries = 0; tries < 30; tries++) {
      const c = ((rand() * cellCount) | 0) * 3;
      if (rand() > cells[c + 2] / 0.6) continue; // steeper windward slopes are likelier
      const x = cells[c] + (rand() - 0.5) * 120;
      const z = cells[c + 1] + (rand() - 0.5) * 120;
      if (Math.hypot(x - focus.x, z - focus.z) > focus.radius) continue;
      p.x = x;
      p.z = z;
      p.agl = 4 + rand() * 40;
      p.age = 0;
      p.life = 9 + rand() * 7;
      p.dead = false;
      return;
    }
    p.dead = true; // nothing suitable near the focus right now
  }

  const ridgeOpts = { ...field.ridge };
  function updateRidge(dt) {
    if (!RIDGE_N) return;
    const pos = ridgeWisps.geometry.attributes.position;
    const alpha = ridgeWisps.geometry.attributes.aAlpha;
    const size = ridgeWisps.geometry.attributes.aSize;
    for (let i = 0; i < RIDGE_N; i++) {
      const p = rp[i];
      if (p.dead || p.age >= p.life || Math.hypot(p.x - focus.x, p.z - focus.z) > focus.radius * 1.15) respawnRidge(p);
      if (p.dead) {
        alpha.setX(i, 0);
        continue;
      }
      // advect with the wind (slowed for readability), staying on the slope and creeping upward
      p.x += wind.x * wind.speed * 0.55 * dt;
      p.z += wind.z * wind.speed * 0.55 * dt;
      const g = terrain(p.x, p.z);
      if (!Number.isFinite(g)) {
        p.age = p.life;
        alpha.setX(i, 0);
        continue;
      }
      const w = ridgeLift(wind, terrain, p.x, p.z, g + p.agl, ridgeOpts);
      p.age += w < 0.15 ? dt * 4 : dt; // fade quickly once the air stops rising
      p.agl += (1.0 + Math.max(w, 0) * 0.6) * dt;
      const fadeIn = clamp(p.age / 1.5, 0, 1);
      const fadeOut = clamp((p.life - p.age) / 2.0, 0, 1);
      pos.setXYZ(i, p.x, sy(g + p.agl), p.z);
      alpha.setX(i, fadeIn * fadeOut * clamp(w / 2.2, 0.12, 1) * 0.8);
      size.setX(i, 24 + 14 * clamp(w / 3, 0, 1));
    }
    pos.needsUpdate = alpha.needsUpdate = size.needsUpdate = true;
  }

  /* ───────── variometer readout ───────── */
  const vario = document.createElement('div');
  vario.id = 'vario';
  Object.assign(vario.style, {
    position: 'fixed', left: '50%', top: '16%', transform: 'translateX(-50%)',
    padding: '6px 16px', borderRadius: '999px', font: '700 15px system-ui, sans-serif',
    letterSpacing: '.03em', color: '#fff', background: 'rgba(8,20,26,.62)',
    border: '2px solid transparent', pointerEvents: 'none', display: 'none', zIndex: 5,
    transition: 'border-color .2s, color .2s'
  });
  document.body.appendChild(vario);

  function setReadout(air, smoothedLift) {
    if (!air) {
      vario.style.display = 'none';
      return;
    }
    const v = smoothedLift;
    let label = '';
    let colour = '';
    if (air.thermal > 0.6 && air.thermal >= air.ridge) {
      label = 'THERMAL';
      colour = '#ffb347';
    } else if (air.ridge > 0.6) {
      label = 'RIDGE LIFT';
      colour = '#8fd3ff';
    } else if (v < -0.8) {
      label = 'SINK';
      colour = '#ff8a7a';
    }
    if (!label) {
      vario.style.display = 'none';
      return;
    }
    vario.style.display = 'block';
    vario.style.borderColor = colour;
    vario.style.color = colour;
    vario.textContent = `${v >= 0 ? '▲' : '▼'} ${label}  ${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(1)} m/s`;
  }

  /* ───────── public API ───────── */
  let time = 0;
  const tmpSize = new THREE.Vector2();

  return {
    wind,
    field,
    group,

    reseed() {
      field.reseed();
      for (const p of rp) p.dead = true;
    },

    sample(x, z, alt) {
      return field.sample(x, z, alt);
    },

    // advance: age the thermals (only while actually flying). air: current sample for the readout.
    update(dt, { camera, focusX = 0, focusZ = 0, mapView = false, advance = true, air = null, lift = 0 } = {}) {
      time += dt;
      if (advance) field.step(dt);

      shared.uTime.value = time;
      shared.uExag.value = getExaggeration();
      renderer.getDrawingBufferSize(tmpSize);
      shared.uPixelScale.value = (tmpSize.y * 0.5) / Math.tan(THREE.MathUtils.degToRad(camera.fov * 0.5));

      focus.x = focusX;
      focus.z = focusZ;
      focus.radius = mapView ? 16000 : 3200;

      for (const v of visuals.values()) v.update(dt);
      updateRidge(dt);
      setReadout(air, lift);
    },

    toggleVisible() {
      group.visible = !group.visible;
      return group.visible;
    },

    setVisible(v) {
      group.visible = !!v;
    },

    dispose() {
      for (const th of [...field.thermals]) field._retire(th);
      ribbonGeometry.dispose();
      ridgeWisps.geometry.dispose();
      ridgeMaterial.dispose();
      scene.remove(group);
      vario.remove();
    }
  };
}
