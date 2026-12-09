/* ───────── First-flight tutorial ─────────
   A coach card that talks the player through their first real flight. Steps that teach a
   control wait until the player has actually used it; explanation steps have a Next button.
   The flight is never paused: the glide from the ramp is long enough to read everything. */

export function createTutorial({ flight: F, keys, getGameMode, getInput = () => 'keys', info, onClose }) {
  // info: { descent (m), lzRadius (m), cloudBase (m) }
  // getInput(): 'keys' or 'touch'. On touch the wording changes and the speed step is skipped
  // (the phone layout only has left and right).
  const isTouch = () => getInput() === 'touch';

  const HOLD = { steer: 0.6, speed: 0.8 };   // seconds a key must be held to count
  const PAUSE_AFTER_DONE = 0.9;              // let the ticks show before moving on

  const progress = { left: 0, right: 0, up: 0, down: 0 };
  let index = 0;
  let active = false;
  let doneFor = 0;

  /* A thermal or ridge sample from the lift system. Ridge lift is any steady lift that is not
     inside a thermal; this mirrors how the HUD already tells the two apart. */
  const inThermal = () => Boolean(F.air?.thermalId) && (F.air?.thermalQuality ?? 0) > 0;
  const inRidge = () => !F.air?.thermalId && (F.air?.w ?? 0) > 0.3;

  const allSteps = [
    {
      id: 'goal', phase: 'ready', button: 'Next',
      title: () => 'Your objective',
      body: mode => mode === 'endurance'
        ? `<p>Stay in the air as long as you can. The clock starts when you leave the ramp and stops when you touch down, ditch in the lake, crash or leave the flight zone.</p>
           <p>Your glider is always sinking, so the way to stay up is to find rising air. The next few steps show you how.</p>`
        : `<p>Launch from <b>Col de la Forclaz</b> and land at <b>Doussard</b>, inside the cyan ring. You start about ${info.descent} m above it.</p>
           <p>Touch down on flat ground as close to the centre as you can. Within ${info.lzRadius} m is a perfect landing. The lake and steep hillsides don't count. Your closest landing is saved as a personal record.</p>`
    },
    {
      id: 'launch', phase: 'ready',
      title: () => 'Launch',
      body: (m, touch) => touch
        ? `<p>Tap <b>LAUNCH</b> to run off the ramp. Nothing moves until you do.</p>`
        : `<p>Press <kbd>Space</kbd> or the Launch button to run off the ramp. Nothing moves until you do.</p>`
    },
    {
      id: 'steer', phase: 'flying',
      title: () => 'Steer',
      body: (m, touch) => touch
        ? `<p>Hold the <b>◀</b> pad to bank left and the <b>▶</b> pad to bank right. The glider keeps turning while you hold and levels out when you let go.</p>
           <p>Try both.</p>`
        : `<p>Hold <kbd>←</kbd> to bank left and <kbd>→</kbd> to bank right. The glider keeps turning while you hold the key and levels out when you let go.</p>
           <p>Try both.</p>`,
      checks: () => [['Bank left', progress.left >= HOLD.steer], ['Bank right', progress.right >= HOLD.steer]]
    },
    {
      id: 'speed', phase: 'flying', touchSkip: true,
      title: () => 'Speed and sink',
      body: () => `<p><kbd>↑</kbd> slows you down, so you sink less and stay up longer. <kbd>↓</kbd> speeds you up, so you cover ground faster but sink faster.</p>
                   <p>Hold each for a second and watch SPEED and SINK in the flight readouts.</p>`,
      checks: () => [['Slow down ↑', progress.up >= HOLD.speed], ['Speed up ↓', progress.down >= HOLD.speed]]
    },
    {
      id: 'hud', phase: 'flying', button: 'Next',
      title: () => 'Reading the instruments',
      body: mode => `<p><b>ALT</b> is your height above sea level and <b>AGL</b> your height above the ground. <b>SPEED</b> is your airspeed. <b>SINK</b> is your net descent: your own sink minus any lift. A negative number means you are climbing.</p>`
        + (mode === 'endurance'
          ? `<p><b>TIME</b> is your flight clock. That is your score.</p>`
          : `<p><b>TO LZ</b> is the distance to the landing zone, with a check on whether you can glide that far from here. The arrow points to the landing zone relative to your heading.</p>`)
    },
    {
      id: 'ridge', phase: 'flying', button: 'Next',
      title: () => 'Ridge lift',
      body: (m, touch) => `<p>The wind blows from the west-south-west. When it meets a slope facing into it, the air is pushed up the hillside. That is <b>ridge lift</b>, and steeper slopes give stronger lift.</p>
                   <p>Fly along a windward slope to stay in it. It slows your sink, and a strong one can lift you.${touch ? '' : ' Press <kbd>T</kbd> to show or hide the lift markers.'}</p>`,
      live: () => inRidge()
        ? { tone: 'good', text: 'You are in ridge lift right now. Your sink is reduced.' }
        : { tone: 'idle', text: 'No ridge lift here. Try following a slope that faces the wind.' }
    },
    {
      id: 'thermal', phase: 'flying', button: 'Next',
      title: () => 'Thermals',
      body: (m, touch) => `<p><b>Thermals</b> are columns of warm air rising from sun-heated ground. Weak ones only slow your sink; strong ones out-climb it. They stop rising at cloud base, around ${info.cloudBase} m. They are in different places every flight.</p>
                   <p>Fly into one and hold a turn to circle inside it. The readout moves from thermal nearby, to good lift, to thermal centred as you reach the core. The lift is strongest in the middle, so tighten your circle around it.</p>
                   <p>Listen as well as look. The <b>vario</b> beeps while you climb, faster and higher as the lift gets stronger, and ticks softly when you are in lift but still sinking. ${touch ? 'Tap <b>☰</b> to turn sound off.' : 'Press <kbd>V</kbd> to turn sound off.'}</p>`,
      live: () => {
        const q = inThermal() ? (F.air.thermalQuality ?? 0) : 0;
        if (q > 0.75) return { tone: 'good', text: 'Thermal centred. Keep circling and climb.' };
        if (q > 0.4) return { tone: 'good', text: 'Good lift. Keep circling.' };
        if (q > 0) return { tone: 'warn', text: 'Thermal nearby. Turn in towards it.' };
        return { tone: 'idle', text: 'No thermal here. Look for the rising wisps.' };
      }
    },
    {
      id: 'final', phase: 'flying', button: 'Start flying',
      title: () => 'Over to you',
      body: (mode, touch) => mode === 'endurance'
        ? `<p>Link ridge lift and thermals to stay up as long as you can. ${touch ? 'Tap <b>☰</b> for the map view.' : 'Press <kbd>M</kbd> for the map view and <kbd>R</kbd> to restart.'} Your longest flight is saved as a personal record.</p>`
        : `<p>Glide to the cyan ring at Doussard, using ridge lift and thermals to stretch your glide. ${touch ? 'Tap <b>☰</b> for the map view.' : 'Press <kbd>M</kbd> for the map view and <kbd>R</kbd> to restart.'}</p>
           <p>Pick a flat spot to touch down. Your closest landing is saved as a personal record, and a new game mode unlocks after this flight.</p>`
    }
  ];

  // The steps actually shown (a touch player skips the speed step). Chosen again on every start().
  let steps = allSteps;
  let LAUNCH_INDEX = steps.findIndex(s => s.id === 'launch');
  let FIRST_FLYING = steps.findIndex(s => s.phase === 'flying');
  function planSteps() {
    steps = allSteps.filter(s => !(s.touchSkip && isTouch()));
    LAUNCH_INDEX = steps.findIndex(s => s.id === 'launch');
    FIRST_FLYING = steps.findIndex(s => s.phase === 'flying');
  }

  /* ───────── DOM ───────── */
  const root = document.createElement('aside');
  root.className = 'hg-coach';
  root.hidden = true;
  root.setAttribute('role', 'region');
  root.setAttribute('aria-label', 'Flight tutorial');
  root.setAttribute('aria-live', 'polite');
  root.innerHTML = `
    <div class="hg-coach-head"><h2 class="hg-coach-title"></h2><span class="hg-coach-count"></span></div>
    <div class="hg-coach-body"></div>
    <ul class="hg-checks"></ul>
    <p class="hg-live"></p>
    <div class="hg-coach-actions">
      <button type="button" class="hg-btn quiet" data-act="skip">Skip tutorial</button>
      <button type="button" class="hg-btn primary" data-act="next">Next</button>
    </div>`;
  document.body.appendChild(root);

  const $title = root.querySelector('.hg-coach-title');
  const $count = root.querySelector('.hg-coach-count');
  const $body = root.querySelector('.hg-coach-body');
  const $checks = root.querySelector('.hg-checks');
  const $live = root.querySelector('.hg-live');
  const $next = root.querySelector('[data-act="next"]');
  let checkEls = [];

  /* ───────── Flow ───────── */
  function resetProgress() {
    progress.left = progress.right = progress.up = progress.down = 0;
  }

  function show(i) {
    index = i;
    doneFor = 0;
    const s = steps[index];
    if (s.id === 'steer') { progress.left = 0; progress.right = 0; }
    if (s.id === 'speed') { progress.up = 0; progress.down = 0; }

    const mode = getGameMode();
    $title.textContent = s.title(mode);
    $count.textContent = `Step ${index + 1} of ${steps.length}`;
    $body.innerHTML = s.body(mode, isTouch());

    $next.hidden = !s.button;
    $next.textContent = s.button || '';

    $checks.textContent = '';
    checkEls = [];
    if (s.checks) {
      for (const [label] of s.checks()) {
        const li = document.createElement('li');
        li.textContent = label;
        $checks.appendChild(li);
        checkEls.push(li);
      }
    }
    $checks.hidden = !s.checks;
    refresh();
  }

  function refresh() {
    const s = steps[index];
    if (s.checks) {
      s.checks().forEach(([, done], n) => checkEls[n].classList.toggle('done', done));
    }
    const live = s.live ? s.live() : null;
    $live.hidden = !live;
    if (live) {
      if ($live.textContent !== live.text) $live.textContent = live.text;
      $live.dataset.tone = live.tone;
    }
  }

  function next() {
    if (index >= steps.length - 1) close('completed');
    else show(index + 1);
  }

  function close(reason) {
    active = false;
    root.hidden = true;
    onClose?.(reason);
  }

  root.addEventListener('click', e => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    btn.blur();   // otherwise Space would "click" it again, on top of launching
    if (btn.dataset.act === 'skip') close('skipped');
    else next();
  });

  return {
    isActive: () => active,

    start() {
      planSteps();
      active = true;
      resetProgress();
      root.hidden = false;
      show(F.state === 'flying' ? FIRST_FLYING : 0);
    },

    /** Hide the card without recording anything (used when a flight ends). */
    stop() {
      active = false;
      root.hidden = true;
    },

    update(dt) {
      if (!active || F.state === 'ended') return;
      const s = steps[index];

      // The player launched early (Space on the first card), or reset mid-tutorial.
      if (F.state === 'flying' && s.phase === 'ready') { show(FIRST_FLYING); return; }
      if (F.state === 'ready' && s.phase === 'flying') { resetProgress(); show(LAUNCH_INDEX); return; }

      if (F.state === 'flying') {
        if (s.id === 'steer') {
          if (keys.ArrowLeft) progress.left += dt;
          if (keys.ArrowRight) progress.right += dt;
        } else if (s.id === 'speed') {
          if (keys.ArrowUp) progress.up += dt;
          if (keys.ArrowDown) progress.down += dt;
        }
      }

      if (s.checks && s.checks().every(([, done]) => done)) {
        doneFor += dt;
        if (doneFor >= PAUSE_AFTER_DONE) { next(); return; }
      }
      refresh();
    }
  };
}
