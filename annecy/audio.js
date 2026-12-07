/* ───────── Audio ─────────
   Everything is synthesised with the Web Audio API, so there are no sound files to host.

   Variometer (the instrument hang-glider pilots listen to instead of staring at a dial):
     * Climbing   -> beeps. The stronger the climb, the faster and higher they get.
     * In lift but still sinking (ridge lift, the edge of a thermal) -> a soft, low tick, so
       you can hear lift before it is strong enough to climb in.
     * Heavy sink -> a low, steady growl. Ordinary gliding is silent: the glider always sinks
       about 3.4 m/s, so a tone for that would just be noise.
   Wind: pink noise whose pitch and loudness rise with airspeed, and swell a little in a turn.
   Landing: a soft thud on the ground, a splash in the lake, a harder crunch for a crash.

   Browsers only allow audio after a user gesture, so call unlock() from a click or key press.
   Scheduling uses an internal clock rather than reading the audio clock directly, which keeps
   it deterministic (and testable with an OfflineAudioContext). */

const MASTER_VOLUME = 0.8;

// Vario tuning (m/s of actual climb)
const CLIMB_MIN = 0.1;            // beeping starts here
const LIFT_TICK_MIN = 0.5;        // air lift that is worth a tick even though you are still sinking
const SINK_ALARM = 5.5;           // net sink faster than this growls

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const quiet = p => p?.catch?.(() => {});     // resume()/suspend() can reject; that is never worth an error

export function createAudio({ ctx: injected = null, win = globalThis, enabled = true } = {}) {
  let ctx = injected;
  let graph = null;                 // nodes, built on first unlock
  let on = enabled;

  // Clocks and vario state
  let sim = 0, base = null;
  let nextBeep = 0, nextTick = 0, lastEnd = 0;
  let climbSmooth = 0, lastSink = -1, lastWind = 0, lastWindParams = null;
  let landed = false;

  const available = () => Boolean(ctx && graph);

  /** The scheduling time: our own clock, but never in the past of the audio clock. */
  const timeNow = () => Math.max(ctx.currentTime + 0.005, (base ?? ctx.currentTime) + sim);

  function makeNoiseBuffer(c) {
    // Pink noise (Paul Kellet's filter): much more wind-like than white noise.
    const length = c.sampleRate * 2;
    const buffer = c.createBuffer(1, length, c.sampleRate);
    const data = buffer.getChannelData(0);
    let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
    let seed = 12345;
    const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296) * 2 - 1;
    for (let i = 0; i < length; i++) {
      const white = rnd();
      b0 = 0.99886 * b0 + white * 0.0555179;
      b1 = 0.99332 * b1 + white * 0.0750759;
      b2 = 0.96900 * b2 + white * 0.1538520;
      b3 = 0.86650 * b3 + white * 0.3104856;
      b4 = 0.55000 * b4 + white * 0.5329522;
      b5 = -0.7616 * b5 - white * 0.0168980;
      data[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.11;
      b6 = white * 0.115926;
    }
    return buffer;
  }

  function build() {
    const master = ctx.createGain();
    master.gain.value = on ? MASTER_VOLUME : 0;
    const comp = ctx.createDynamicsCompressor();          // keeps beep + wind + thud from clipping
    comp.threshold.value = -14; comp.ratio.value = 6; comp.attack.value = 0.003; comp.release.value = 0.2;
    master.connect(comp); comp.connect(ctx.destination);

    // Vario beeper: one oscillator that is gated by the gain envelope.
    const varioOsc = ctx.createOscillator();
    varioOsc.type = 'triangle';
    varioOsc.frequency.value = 600;
    const varioGain = ctx.createGain();
    varioGain.gain.value = 0;
    varioOsc.connect(varioGain); varioGain.connect(master);
    varioOsc.start();

    // Sink growl
    const sinkOsc = ctx.createOscillator();
    sinkOsc.type = 'sawtooth';
    sinkOsc.frequency.value = 140;
    const sinkFilter = ctx.createBiquadFilter();
    sinkFilter.type = 'lowpass'; sinkFilter.frequency.value = 420;
    const sinkGain = ctx.createGain();
    sinkGain.gain.value = 0;
    sinkOsc.connect(sinkFilter); sinkFilter.connect(sinkGain); sinkGain.connect(master);
    sinkOsc.start();

    // Wind
    const noise = makeNoiseBuffer(ctx);
    const windSrc = ctx.createBufferSource();
    windSrc.buffer = noise; windSrc.loop = true;
    const windFilter = ctx.createBiquadFilter();
    windFilter.type = 'lowpass'; windFilter.frequency.value = 300; windFilter.Q.value = 0.6;
    const windGain = ctx.createGain();
    windGain.gain.value = 0;
    windSrc.connect(windFilter); windFilter.connect(windGain); windGain.connect(master);
    windSrc.start();

    graph = { master, comp, varioOsc, varioGain, sinkOsc, sinkGain, windSrc, windFilter, windGain, noise };

    // Don't burn CPU, or make noise, in a background tab.
    win.document?.addEventListener?.('visibilitychange', () => {
      if (!ctx) return;
      if (win.document.hidden) quiet(ctx.suspend?.()); else if (on) quiet(ctx.resume?.());
    });
  }

  /* ───────── one-shot helpers ───────── */
  function noiseShot(at, { filter, freq, freqEnd, q = 0.7, peak, attack = 0.01, decay, dur }) {
    const src = ctx.createBufferSource();
    src.buffer = graph.noise;
    const f = ctx.createBiquadFilter();
    f.type = filter; f.Q.value = q;
    f.frequency.setValueAtTime(freq, at);
    if (freqEnd) f.frequency.exponentialRampToValueAtTime(freqEnd, at + dur);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, at);
    g.gain.linearRampToValueAtTime(peak, at + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, at + attack + decay);
    src.connect(f); f.connect(g); g.connect(graph.master);
    src.start(at, Math.random() * 1.5);
    src.stop(at + dur + 0.05);
    src.onended = () => { src.disconnect(); f.disconnect(); g.disconnect(); };
  }

  function toneShot(at, { type = 'sine', from, to, peak, decay }) {
    const osc = ctx.createOscillator();
    osc.type = type;
    osc.frequency.setValueAtTime(from, at);
    osc.frequency.exponentialRampToValueAtTime(to, at + decay);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, at);
    g.gain.linearRampToValueAtTime(peak, at + 0.008);
    g.gain.exponentialRampToValueAtTime(0.0001, at + decay);
    osc.connect(g); g.connect(graph.master);
    osc.start(at);
    osc.stop(at + decay + 0.05);
    osc.onended = () => { osc.disconnect(); g.disconnect(); };
  }

  function beep(at, freq, dur, peak) {
    const g = graph.varioGain.gain;
    graph.varioOsc.frequency.setValueAtTime(freq, at);
    g.setValueAtTime(0, at);
    g.linearRampToValueAtTime(peak, at + 0.008);
    g.setValueAtTime(peak, Math.max(at + 0.008, at + dur - 0.025));
    g.linearRampToValueAtTime(0, at + dur);
    lastEnd = at + dur;
  }

  /* ───────── per-frame update ───────── */
  /**
   * @param dt seconds since the last frame
   * @param s  { state: 'ready'|'flying'|'ended', speed (m/s), climb (m/s, + = going up),
   *             lift (m/s, air going up), bank (-1..1 ish) }
   */
  function update(dt, s) {
    if (!available() || !on) return;
    if (base === null) base = ctx.currentTime;
    sim += Math.min(dt, 0.05);
    const at = timeNow();

    if (s.state !== 'flying') {
      quietFlight(at);
      return;
    }
    landed = false;

    // Smooth the climb rate so the beeps don't flutter with every small change in the air.
    climbSmooth += (s.climb - climbSmooth) * Math.min(1, dt * 5);

    // Vario beeps / ticks
    if (climbSmooth >= CLIMB_MIN) {
      const interval = clamp(0.58 - 0.08 * climbSmooth, 0.11, 0.58);
      if (nextBeep <= at + 0.02) {
        const when = Math.max(nextBeep, at, lastEnd + 0.005);
        beep(when, 420 + 95 * Math.min(climbSmooth, 7), Math.min(0.2, interval * 0.55), 0.34);
        nextBeep = when + interval;
      }
    } else if (s.lift >= LIFT_TICK_MIN) {
      const interval = clamp(0.95 - 0.12 * s.lift, 0.45, 0.95);
      if (nextTick <= at + 0.02) {
        const when = Math.max(nextTick, at, lastEnd + 0.005);
        beep(when, 250 + 22 * Math.min(s.lift, 5), 0.07, 0.17);
        nextTick = when + interval;
      }
    }

    // Sink growl
    const sinking = -climbSmooth;
    const sinkTarget = sinking > SINK_ALARM ? Math.min(0.2, 0.06 + (sinking - SINK_ALARM) * 0.07) : 0;
    if (Math.abs(sinkTarget - lastSink) > 0.01) {
      graph.sinkGain.gain.setTargetAtTime(sinkTarget, at, 0.12);
      graph.sinkOsc.frequency.setTargetAtTime(130 + 12 * Math.max(0, sinking - SINK_ALARM), at, 0.2);
      lastSink = sinkTarget;
    }

    // Wind: refreshed about 20 times a second rather than every frame
    lastWind += dt;
    if (lastWind >= 0.05) {
      lastWind = 0;
      const k = clamp((s.speed - 20) / 18, 0, 1);               // 0 at 20 m/s, 1 at top speed
      const turn = clamp(Math.abs(s.bank || 0), 0, 1);
      const gain = (0.05 + 0.42 * k * k) * (1 + 0.3 * turn);
      const freq = 300 + 2400 * k;
      graph.windGain.gain.setTargetAtTime(gain, at, 0.15);
      graph.windFilter.frequency.setTargetAtTime(freq, at, 0.15);
      lastWindParams = { gain, freq };
    }
  }

  function quietFlight(at) {
    climbSmooth = 0;
    nextBeep = nextTick = 0;
    if (lastSink !== 0) { graph.sinkGain.gain.setTargetAtTime(0, at, 0.1); lastSink = 0; }
    if (lastWindParams) {
      graph.windGain.gain.setTargetAtTime(0, at, 0.25);
      lastWindParams = null;
    }
  }

  /** Landing / crash / splash. `outcome` is the game's outcome code. */
  function landing(outcome) {
    if (!available() || !on || landed) return;
    landed = true;
    const at = timeNow() + 0.01;
    quietFlight(at);
    graph.varioGain.gain.cancelScheduledValues(at);
    graph.varioGain.gain.setValueAtTime(0, at);

    if (outcome === 'oob') return;                           // just the wind dying away

    if (outcome === 'splash') {
      noiseShot(at, { filter: 'bandpass', freq: 1500, freqEnd: 450, q: 0.6, peak: 1.0, attack: 0.015, decay: 0.95, dur: 1.0 });
      toneShot(at, { from: 190, to: 80, peak: 0.45, decay: 0.2 });                      // the "plop"
      for (let i = 0; i < 5; i++) {                                                     // trailing drops
        noiseShot(at + 0.12 + Math.random() * 0.7, { filter: 'highpass', freq: 3200, q: 0.7, peak: 0.1, attack: 0.004, decay: 0.05, dur: 0.1 });
      }
    } else if (outcome === 'crash') {
      toneShot(at, { from: 95, to: 38, peak: 1.0, decay: 0.45 });
      noiseShot(at, { filter: 'lowpass', freq: 1800, q: 0.7, peak: 0.75, attack: 0.006, decay: 0.55, dur: 0.6 });
      noiseShot(at, { filter: 'highpass', freq: 2500, q: 0.7, peak: 0.35, attack: 0.003, decay: 0.12, dur: 0.2 });   // the crack
    } else {                                                                            // a normal touchdown
      toneShot(at, { from: 110, to: 45, peak: 0.8, decay: 0.3 });
      noiseShot(at, { filter: 'lowpass', freq: 700, q: 0.7, peak: 0.3, attack: 0.01, decay: 0.28, dur: 0.35 });          // scuff of feet
    }
  }

  /** Cut everything immediately (new flight, reset). */
  function silence() {
    if (!available()) return;
    const at = ctx.currentTime;
    climbSmooth = 0; nextBeep = nextTick = 0; lastSink = -1; lastWindParams = null; landed = false;
    graph.varioGain.gain.cancelScheduledValues(at);
    graph.varioGain.gain.setValueAtTime(0, at);
    graph.sinkGain.gain.cancelScheduledValues(at);
    graph.sinkGain.gain.setValueAtTime(0, at);
    graph.windGain.gain.cancelScheduledValues(at);
    graph.windGain.gain.setValueAtTime(0, at);
  }

  return {
    /** Create / resume the audio context. Must be called from a user gesture (click or key). */
    unlock() {
      if (!ctx) {
        const AC = win.AudioContext || win.webkitAudioContext;
        if (!AC) return false;
        try { ctx = new AC({ latencyHint: 'interactive' }); } catch { return false; }
      }
      if (!graph) build();
      if (ctx.state === 'suspended' && !win.document?.hidden) quiet(ctx.resume?.());
      return true;
    },

    setEnabled(value) {
      on = Boolean(value);
      if (!available()) return;
      const at = ctx.currentTime;
      graph.master.gain.cancelScheduledValues(at);
      graph.master.gain.setTargetAtTime(on ? MASTER_VOLUME : 0, at, 0.05);
      if (!on) silence();
    },
    isEnabled: () => on,
    isReady: available,
    update,
    landing,
    silence
  };
}
