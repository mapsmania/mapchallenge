/* ───────── Flight replay ─────────
   While you fly, the pose of the glider is sampled 10 times a second. After the flight the
   replay plays those samples back and drives the camera. Cameras:
     auto   – starts on the map, swoops in to the glider, then roves between shots
     chase  – follows behind and above
     orbit  – you drag to look around the glider (it keeps following it)
     map    – whole-route overview you can drag around
     pilot  – through the pilot's eyes, with the cockpit frame
   Dragging or scrolling while in auto or chase hands control to you (orbit). */
import { formatTime } from './records.js';

const SAMPLE_DT = 0.1;                 // seconds between recorded samples
const SPEEDS = [1, 2, 4, 8];
const SHOTS = ['chase', 'orbit', 'side', 'high', 'front', 'orbit'];
const SHOT_SECONDS = 8;                // real seconds per auto-camera shot
const INTRO_SECONDS = 7;               // map -> glider zoom at the start of the replay

const CAMS = [
  { id: 'auto', name: 'Auto', hint: 'Cinematic camera' },
  { id: 'chase', name: 'Chase', hint: 'Follow behind the glider' },
  { id: 'orbit', name: 'Orbit', hint: 'Drag to look around the glider' },
  { id: 'map', name: 'Map', hint: 'Overview of the whole route' },
  { id: 'pilot', name: 'Pilot', hint: "Through the pilot's eyes" }
];

export function createReplay({
  THREE, camera, controls, glider, cockpit, trailGeo,
  getTrailCount, sy, getExaggeration, groundY, overview,
  hudIds = [], onDeactivate, onResults, onAgain
}) {
  /* ───────── Recording ───────── */
  const S = { t: [], x: [], z: [], alt: [], brg: [], bank: [] };
  let lastT = -1;

  function clearSamples() {
    for (const k in S) S[k].length = 0;
    lastT = -1;
  }

  const duration = () => (S.t.length ? S.t[S.t.length - 1] : 0);

  /* ───────── Playback state ───────── */
  const R = {
    active: false, playing: false, t: 0, speed: 2,
    cam: 'auto', intro: false, clock: 0, shotClock: 0, pitch: 0
  };
  const pose = { x: 0, z: 0, alt: 0, bearing: 0, bank: 0, pitch: 0 };
  const G = new THREE.Vector3();            // glider position in scene space
  const camPos = new THREE.Vector3();       // damped camera position (auto / chase)
  const camTgt = new THREE.Vector3();       // damped look-at point
  const wantPos = new THREE.Vector3();
  const wantTgt = new THREE.Vector3();
  const tmp = new THREE.Vector3();
  const lerp = (a, b, f) => a + (b - a) * f;
  const smooth = u => u * u * (3 - 2 * u);

  function samplePose(rt) {
    const n = S.t.length;
    let i = 0;
    if (rt >= S.t[n - 1]) i = n - 2;
    else {
      let lo = 0, hi = n - 1;
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (S.t[mid] <= rt) lo = mid; else hi = mid;
      }
      i = lo;
    }
    const span = S.t[i + 1] - S.t[i] || 1;
    const f = Math.min(1, Math.max(0, (rt - S.t[i]) / span));
    pose.x = lerp(S.x[i], S.x[i + 1], f);
    pose.z = lerp(S.z[i], S.z[i + 1], f);
    pose.alt = lerp(S.alt[i], S.alt[i + 1], f);
    pose.bearing = lerp(S.brg[i], S.brg[i + 1], f);
    pose.bank = lerp(S.bank[i], S.bank[i + 1], f);
    // Same pitch rule as the live cockpit view: nose follows the glide path.
    const horiz = Math.hypot(S.x[i + 1] - S.x[i], S.z[i + 1] - S.z[i]) || 1;
    pose.pitch = Math.atan2((S.alt[i + 1] - S.alt[i]) * getExaggeration(), horiz) - 0.04;
  }

  /* ───────── DOM ───────── */
  const bar = document.createElement('section');
  bar.className = 'hg-replay';
  bar.hidden = true;
  bar.setAttribute('aria-label', 'Flight replay controls');
  bar.innerHTML = `
    <div class="hg-replay-row">
      <button type="button" class="hg-btn" data-act="play">Pause</button>
      <input class="hg-scrub" type="range" min="0" max="1000" value="0" aria-label="Replay position">
      <span class="hg-time">0:00 / 0:00</span>
    </div>
    <div class="hg-replay-row hg-replay-opts">
      <div class="hg-seg" role="group" aria-label="Playback speed">${
        SPEEDS.map(s => `<button type="button" data-speed="${s}">${s}×</button>`).join('')}</div>
      <div class="hg-seg" role="group" aria-label="Camera">${
        CAMS.map((c, n) => `<button type="button" data-cam="${c.id}" title="${c.hint} (${n + 1})">${c.name}</button>`).join('')}</div>
      <span class="hg-spacer"></span>
      <button type="button" class="hg-btn quiet" data-act="results">Results</button>
      <button type="button" class="hg-btn primary" data-act="again">Fly again</button>
    </div>
    <p class="hg-replay-tip"><span class="hg-tip-keys">Drag to look around · scroll to zoom · Space pause · ← → skip 5 s · 1–5 camera</span><span class="hg-tip-touch">Drag to look around · pinch to zoom</span></p>`;
  document.body.appendChild(bar);

  const $play = bar.querySelector('[data-act="play"]');
  const $scrub = bar.querySelector('.hg-scrub');
  const $time = bar.querySelector('.hg-time');
  const speedBtns = [...bar.querySelectorAll('[data-speed]')];
  const camBtns = [...bar.querySelectorAll('[data-cam]')];
  let scrubbing = false;
  let lastTimeText = '';

  function syncUI() {
    const d = duration();
    const atEnd = R.t >= d - 0.001;
    const label = R.playing ? 'Pause' : atEnd ? 'Replay' : 'Play';
    if ($play.textContent !== label) $play.textContent = label;
    if (!scrubbing) $scrub.value = d ? Math.round(R.t / d * 1000) : 0;
    const text = `${formatTime(R.t)} / ${formatTime(d)}`;
    if (text !== lastTimeText) { $time.textContent = text; lastTimeText = text; }
    for (const b of speedBtns) b.setAttribute('aria-pressed', String(Number(b.dataset.speed) === R.speed));
    for (const b of camBtns) b.setAttribute('aria-pressed', String(b.dataset.cam === R.cam));
  }

  /* ───────── Cameras ───────── */
  function shotPose(name, shotT) {
    const sb = Math.sin(pose.bearing), cb = Math.cos(pose.bearing);
    const fx = sb, fz = -cb;       // forward
    const rx = cb, rz = sb;        // right
    switch (name) {
      case 'chase':
        wantPos.set(G.x - fx * 380, G.y + 140, G.z - fz * 380);
        wantTgt.set(G.x + fx * 60, G.y, G.z + fz * 60);
        break;
      case 'orbit': {
        const a = pose.bearing + Math.PI + shotT * 0.3;
        wantPos.set(G.x + Math.sin(a) * 520, G.y + 170, G.z - Math.cos(a) * 520);
        wantTgt.copy(G);
        break;
      }
      case 'side':
        wantPos.set(G.x + rx * 450, G.y + 40, G.z + rz * 450);
        wantTgt.set(G.x + fx * 40, G.y, G.z + fz * 40);
        break;
      case 'high':
        wantPos.set(G.x - fx * 500, G.y + 1000, G.z - fz * 500);
        wantTgt.copy(G);
        break;
      case 'front':
        wantPos.set(G.x + fx * 650, G.y + 70, G.z + fz * 650);
        wantTgt.copy(G);
        break;
    }
  }

  function keepAboveGround() {
    const floor = groundY(camera.position.x, camera.position.z) + 30;
    if (camera.position.y < floor) camera.position.y = floor;
  }

  function directedCamera(dt) {
    let name, k = 1.5, e = 1, shotT = 0;
    if (R.cam === 'chase') {
      name = 'chase';
      k = 3.5;
    } else {
      R.clock += dt;
      R.shotClock += dt;
      const idx = Math.floor(R.shotClock / SHOT_SECONDS);
      name = SHOTS[idx % SHOTS.length];
      shotT = R.shotClock - idx * SHOT_SECONDS;
      if (R.intro) {
        const u = Math.min(1, R.clock / INTRO_SECONDS);
        e = smooth(u);
        k = 10;
        if (u >= 1) R.intro = false;
      }
    }
    shotPose(name, shotT);
    if (R.intro && R.cam === 'auto') {
      wantPos.lerpVectors(overview.pos, wantPos, e);
      wantTgt.lerpVectors(overview.target, wantTgt, e);
    }
    camPos.lerp(wantPos, 1 - Math.exp(-k * dt));
    camTgt.lerp(wantTgt, 1 - Math.exp(-k * 2 * dt));
    camera.position.copy(camPos);
    keepAboveGround();
    camera.lookAt(camTgt);
  }

  function followOrbit() {
    tmp.copy(G).sub(controls.target);
    camera.position.add(tmp);          // carry the camera along with the glider...
    controls.target.copy(G);           // ...so the player's chosen angle and distance are kept
    controls.update();
    keepAboveGround();
    camera.lookAt(controls.target);
    camTgt.copy(controls.target);
  }

  function pilotCamera(dt) {
    R.pitch += (pose.pitch - R.pitch) * Math.min(1, dt * 4);
    camera.position.set(pose.x, sy(pose.alt), pose.z);
    camera.rotation.set(R.pitch, -pose.bearing, -pose.bank, 'YXZ');
  }

  function setCam(id) {
    if (id === R.cam || !CAMS.some(c => c.id === id)) return;
    const prev = R.cam;

    if (id === 'pilot') {
      cockpit.visible = true; glider.visible = false;
      camera.fov = 70; controls.enabled = false;
      R.pitch = pose.pitch;
    } else {
      cockpit.visible = false; glider.visible = true;
      camera.fov = 50; controls.enabled = true;
    }
    camera.updateProjectionMatrix();

    if (id === 'map') {
      camera.position.copy(overview.pos);
      controls.target.copy(overview.target);
      controls.update();
    } else if (id === 'orbit') {
      const tooClose = camera.position.distanceTo(G) < 100;
      if (prev === 'pilot' || prev === 'map' || tooClose) {
        const sb = Math.sin(pose.bearing), cb = Math.cos(pose.bearing);
        camera.position.set(G.x - sb * 450, G.y + 160, G.z + cb * 450);
      }
      controls.target.copy(G);
      controls.update();
    } else {   // auto, chase: glide from wherever the camera is now
      camPos.copy(camera.position);
      camTgt.copy(prev === 'orbit' || prev === 'map' ? controls.target : G);
      R.clock = 0; R.shotClock = 0; R.intro = false;
    }
    R.cam = id;
    syncUI();
  }

  // Grabbing the view in auto or chase hands the camera to the player.
  controls.addEventListener('start', () => {
    if (R.active && (R.cam === 'auto' || R.cam === 'chase')) setCam('orbit');
  });

  /* ───────── Transport ───────── */
  function seek(seconds) {
    R.t = Math.min(duration(), Math.max(0, R.t + seconds));
  }

  function togglePlay() {
    if (R.t >= duration() - 0.001) {          // finished: play again from the start
      R.t = 0;
      R.playing = true;
      if (R.cam === 'auto') {
        R.intro = true; R.clock = 0; R.shotClock = 0;
        camPos.copy(overview.pos); camTgt.copy(overview.target);
      }
    } else {
      R.playing = !R.playing;
    }
    syncUI();
  }

  /* ───────── Lifecycle ───────── */
  function setHud(visible) {
    for (const id of hudIds) {
      const node = document.getElementById(id);
      if (node) node.style.display = visible ? '' : 'none';
    }
  }

  function deactivate() {
    if (!R.active) return;
    R.active = false;
    bar.hidden = true;
    scrubbing = false;
    controls.minDistance = 250;
    trailGeo.setDrawRange(0, getTrailCount());
    setHud(true);
    onDeactivate?.();     // lets the game put the normal map view back
  }

  bar.addEventListener('click', e => {
    const btn = e.target.closest('button');
    if (!btn) return;
    btn.blur();           // keep Space for play/pause rather than re-clicking this button
    if (btn.dataset.speed) { R.speed = Number(btn.dataset.speed); syncUI(); }
    else if (btn.dataset.cam) setCam(btn.dataset.cam);
    else if (btn.dataset.act === 'play') togglePlay();
    else if (btn.dataset.act === 'results') { deactivate(); onResults?.(); }
    else if (btn.dataset.act === 'again') onAgain?.();
  });

  $scrub.addEventListener('pointerdown', () => { scrubbing = true; });
  const endScrub = () => { scrubbing = false; $scrub.blur(); };
  $scrub.addEventListener('pointerup', endScrub);
  $scrub.addEventListener('pointercancel', endScrub);
  $scrub.addEventListener('input', () => {
    R.t = Number($scrub.value) / 1000 * duration();
  });

  return {
    /** Forget the last flight (new flight, or mode change). Also closes an open replay. */
    reset() {
      deactivate();
      clearSamples();
    },

    /** Called every frame while flying; force = always take a sample (launch, touchdown). */
    record(F, force = false) {
      if (!force && F.t - lastT < SAMPLE_DT) return;
      if (force && F.t === lastT) return;
      lastT = F.t;
      S.t.push(F.t); S.x.push(F.x); S.z.push(F.z);
      S.alt.push(F.alt); S.brg.push(F.bearing); S.bank.push(F.bank);
    },

    canReplay: () => S.t.length >= 2 && duration() > 0,
    isActive: () => R.active,
    cameraMode: () => R.cam,
    /** Where the glider is during replay, for anything that should cluster around it. */
    focus: () => ({ x: pose.x, z: pose.z, close: R.cam !== 'map' }),

    start() {
      if (R.active || S.t.length < 2) return;
      R.active = true;
      R.playing = true;
      R.t = 0;
      R.cam = 'auto';
      R.intro = true;
      R.clock = 0;
      R.shotClock = 0;

      samplePose(0);
      G.set(pose.x, sy(pose.alt) + 4, pose.z);

      cockpit.visible = false;
      glider.visible = true;
      camera.fov = 50;
      camera.updateProjectionMatrix();
      controls.enabled = true;      // so a drag or scroll can take over from the auto camera
      controls.minDistance = 80;    // the live map view's 250 m minimum is too far out for a glider

      camPos.copy(overview.pos);
      camTgt.copy(overview.target);
      camera.position.copy(camPos);
      camera.lookAt(camTgt);

      setHud(false);
      bar.hidden = false;
      lastTimeText = '';
      syncUI();
    },

    exit() {
      if (!R.active) return;
      deactivate();
      onResults?.();
    },

    /** Returns true when the key was used by the replay. */
    handleKey(code) {
      if (!R.active) return false;
      switch (code) {
        case 'Space': togglePlay(); return true;
        case 'ArrowLeft': seek(-5); return true;
        case 'ArrowRight': seek(5); return true;
        case 'Escape': this.exit(); return true;
        case 'KeyM': return true;   // the live view toggle makes no sense here
        default: {
          const m = /^Digit([1-5])$/.exec(code);
          if (m) { setCam(CAMS[Number(m[1]) - 1].id); return true; }
          return false;
        }
      }
    },

    update(dt) {
      if (!R.active) return;

      if (R.playing) {
        R.t += dt * R.speed;
        if (R.t >= duration()) { R.t = duration(); R.playing = false; }
      }

      samplePose(R.t);
      G.set(pose.x, sy(pose.alt) + 4, pose.z);
      glider.position.copy(G);
      glider.rotation.set(0, Math.PI - pose.bearing, pose.bank);

      // The path draws itself as the glider flies it.
      const total = getTrailCount();
      const frac = duration() ? R.t / duration() : 1;
      trailGeo.setDrawRange(0, Math.min(total, Math.floor(total * frac) + 1));

      if (R.cam === 'pilot') pilotCamera(dt);
      else if (R.cam === 'orbit' || R.cam === 'map') {
        if (R.cam === 'orbit') followOrbit();
        else { controls.update(); keepAboveGround(); camera.lookAt(controls.target); }
      } else directedCamera(dt);

      syncUI();
    }
  };
}
