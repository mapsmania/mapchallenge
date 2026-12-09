/* ───────── Touch controls ─────────
   On phones and tablets the page gets an `hg-touch` class (on <html>) and:
     * the big HUD panel is hidden (it can still be opened from the ☰ button)
     * two large steering pads appear while you are flying: hold ◀ to bank left, ▶ to bank right
     * a big LAUNCH button appears on the ramp
   The pads just set the same key flags the keyboard sets (keys.ArrowLeft / keys.ArrowRight), so
   the flight code and the tutorial need no special touch handling.

   Detection: a coarse primary pointer (a finger), which is false for laptops even with a
   touchscreen. To force it on a desktop browser for testing, add ?touch=1 to the URL, or
   ?touch=0 to force it off. */

const MQ = '(pointer: coarse)';
const params = new URLSearchParams(globalThis.location?.search || '');

export function detectTouch() {
  const forced = params.get('touch');
  if (forced === '1') return true;
  if (forced === '0') return false;
  return Boolean(globalThis.matchMedia?.(MQ).matches);
}

// Set the class as soon as this module loads, so the HUD never flashes up on a phone.
const root = globalThis.document?.documentElement;
root?.classList.toggle('hg-touch', detectTouch());

export function createTouchControls({ keys, onLaunch, doc = document }) {
  let touch = detectTouch();
  let lastState = null;
  const listeners = [];

  const ui = doc.createElement('div');
  ui.className = 'hg-touch-ui';
  ui.innerHTML = `
    <button type="button" class="hg-pad hg-pad-left" data-key="ArrowLeft" aria-label="Bank left" hidden>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 4 7 12l8 8" /></svg>
    </button>
    <button type="button" class="hg-pad hg-pad-right" data-key="ArrowRight" aria-label="Bank right" hidden>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 4 8 8-8 8" /></svg>
    </button>
    <div class="hg-launch-wrap" hidden>
      <button type="button" class="hg-btn primary hg-touch-launch">LAUNCH ▶</button>
      <small class="hg-portrait-note">Landscape works best: turn your phone sideways</small>
    </div>
    <button type="button" class="hg-menu-btn" aria-label="Open menu" aria-expanded="false">☰</button>`;
  doc.body.appendChild(ui);

  const pads = [...ui.querySelectorAll('.hg-pad')];
  const launchWrap = ui.querySelector('.hg-launch-wrap');
  const menuBtn = ui.querySelector('.hg-menu-btn');

  /* ───────── steering pads ───────── */
  function release(pad) {
    keys[pad.dataset.key] = false;
    pad.classList.remove('on');
  }
  const releaseAll = () => pads.forEach(release);

  for (const pad of pads) {
    pad.addEventListener('pointerdown', e => {
      e.preventDefault();
      try { pad.setPointerCapture(e.pointerId); } catch { /* not all browsers allow it */ }
      keys[pad.dataset.key] = true;
      pad.classList.add('on');
      globalThis.navigator?.vibrate?.(8);       // a tiny tick on Android; ignored elsewhere
    });
    // With pointer capture the release always arrives here, even if the finger slid off the pad.
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
      pad.addEventListener(type, () => release(pad));
    }
    pad.addEventListener('contextmenu', e => e.preventDefault());     // no long-press menu
  }
  // Switching apps or locking the phone must not leave the glider banking forever.
  globalThis.addEventListener?.('blur', releaseAll);
  globalThis.addEventListener?.('pagehide', releaseAll);
  doc.addEventListener('visibilitychange', () => { if (doc.hidden) releaseAll(); });

  /* ───────── launch + menu ───────── */
  ui.querySelector('.hg-touch-launch').addEventListener('click', () => {
    closeMenu();
    onLaunch();
  });

  function setMenu(open) {
    root.classList.toggle('hg-menu-open', open);
    menuBtn.setAttribute('aria-expanded', String(open));
    menuBtn.setAttribute('aria-label', open ? 'Close menu' : 'Open menu');
    menuBtn.textContent = open ? '✕' : '☰';
  }
  const closeMenu = () => setMenu(false);
  menuBtn.addEventListener('click', () => setMenu(!root.classList.contains('hg-menu-open')));

  /* ───────── touch / not-touch can change (e.g. a tablet gaining a mouse) ───────── */
  function apply(next) {
    if (next === touch) return;
    touch = next;
    root.classList.toggle('hg-touch', touch);
    if (!touch) { closeMenu(); releaseAll(); }
    listeners.forEach(fn => fn(touch));
  }
  if (!params.has('touch')) {
    const mq = globalThis.matchMedia?.(MQ);
    mq?.addEventListener?.('change', () => apply(detectTouch()));
  }

  return {
    isTouch: () => touch,
    onChange(fn) { listeners.push(fn); },
    closeMenu,

    /** Call every frame (cheap: it only does work when the game state changes). */
    update(state) {
      if (state === lastState) return;
      lastState = state;
      launchWrap.hidden = state !== 'ready';
      for (const pad of pads) pad.hidden = state !== 'flying';
      if (state !== 'flying') releaseAll();
      if (state === 'flying') closeMenu();        // get the panel out of the way once you are airborne
    }
  };
}
