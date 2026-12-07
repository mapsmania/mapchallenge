/* ───────── Personal records + player progress (localStorage) ─────────
   Everything lives under one key so it is easy to inspect or wipe from the console:
     localStorage.removeItem('hangglide.records.v1')
   Storage can be unavailable (private browsing, blocked cookies) or hold junk, so every
   read and write is guarded and the game simply carries on without saving. */

const KEY = 'hangglide.records.v1';
const HISTORY_LIMIT = 20;

// Outcomes that count towards the "closest landing" record.
const SAFE_LANDINGS = new Set(['perfect', 'good', 'off-field']);

const blankMode = () => ({ plays: 0, best: null, history: [] });
const blank = () => ({
  tutorialDone: false,
  firstFlightDone: false,
  gameMode: 'landing',
  soundOn: true,
  landing: blankMode(),   // best = { dist (m), t, outcome, at }, lower dist is better
  endurance: blankMode()  // best = { t (s), outcome, at }, higher t is better
});

const isNum = v => typeof v === 'number' && Number.isFinite(v);

function cleanEntry(e) {
  if (!e || typeof e !== 'object' || !isNum(e.t)) return null;
  const out = { at: isNum(e.at) ? e.at : 0, outcome: String(e.outcome || 'other'), t: e.t };
  if (isNum(e.dist)) out.dist = e.dist;
  return out;
}

function cleanMode(m) {
  const out = blankMode();
  if (!m || typeof m !== 'object') return out;
  out.plays = isNum(m.plays) ? Math.max(0, Math.floor(m.plays)) : 0;
  out.best = cleanEntry(m.best);
  if (Array.isArray(m.history)) {
    out.history = m.history.map(cleanEntry).filter(Boolean).slice(0, HISTORY_LIMIT);
  }
  return out;
}

function sanitise(d) {
  const s = blank();
  if (!d || typeof d !== 'object') return s;
  s.tutorialDone = d.tutorialDone === true;
  s.firstFlightDone = d.firstFlightDone === true;
  s.soundOn = d.soundOn !== false;                 // on unless the player turned it off
  s.gameMode = d.gameMode === 'endurance' && s.firstFlightDone ? 'endurance' : 'landing';
  s.landing = cleanMode(d.landing);
  s.endurance = cleanMode(d.endurance);
  return s;
}

function read() {
  try {
    const raw = localStorage.getItem(KEY);
    return raw ? sanitise(JSON.parse(raw)) : blank();
  } catch {
    return blank();
  }
}

/** 252.4 -> "4:12", or "4:12.4" with tenths. */
export function formatTime(seconds, tenths = false) {
  const s = Math.max(0, seconds);
  const whole = Math.floor(s);
  const m = Math.floor(whole / 60);
  const sec = String(whole % 60).padStart(2, '0');
  if (!tenths) return `${m}:${sec}`;
  return `${m}:${sec}.${Math.floor((s - whole) * 10)}`;
}

export function createRecords() {
  let data = read();

  const save = () => {
    try { localStorage.setItem(KEY, JSON.stringify(data)); return true; }
    catch { return false; }
  };

  return {
    isTutorialDone: () => data.tutorialDone,
    markTutorialDone() {
      if (data.tutorialDone) return;
      data.tutorialDone = true;
      save();
    },

    /** Endurance unlocks once the player has finished their first flight. */
    isEnduranceUnlocked: () => data.firstFlightDone,
    /** Returns true only the first time it is called (i.e. the moment of unlocking). */
    markFirstFlightDone() {
      if (data.firstFlightDone) return false;
      data.firstFlightDone = true;
      save();
      return true;
    },

    isSoundOn: () => data.soundOn,
    setSoundOn(on) {
      data.soundOn = Boolean(on);
      save();
    },

    getGameMode: () => data.gameMode,
    setGameMode(mode) {
      if (mode !== 'landing' && mode !== 'endurance') return;
      if (mode === 'endurance' && !data.firstFlightDone) return;
      data.gameMode = mode;
      save();
    },

    best: mode => data[mode].best,
    plays: mode => data[mode].plays,
    history: mode => data[mode].history.slice(),

    /**
     * Log a finished flight.
     *   landing:   only safe landings count; the record is the smallest distance (m).
     *   endurance: every flight counts; the record is the longest time (s).
     * Returns { counted, isBest, previousBest, best }.
     */
    logFlight(mode, { outcome, dist = null, t }) {
      const m = data[mode];
      const entry = { at: Date.now(), outcome, t: Math.round(t * 10) / 10 };
      if (dist != null) entry.dist = Math.round(dist);

      m.plays += 1;
      m.history.unshift(entry);
      m.history.length = Math.min(m.history.length, HISTORY_LIMIT);

      const previousBest = m.best;
      let counted;
      let isBest;
      if (mode === 'landing') {
        counted = SAFE_LANDINGS.has(outcome) && entry.dist != null;
        isBest = counted && (!previousBest || entry.dist < previousBest.dist);
      } else {
        counted = entry.t > 0;
        isBest = counted && (!previousBest || entry.t > previousBest.t);
      }
      if (isBest) m.best = entry;
      save();
      return { counted, isBest, previousBest, best: m.best };
    },

    /** Clears scores and history. Unlocks and tutorial progress are kept. */
    clearScores() {
      data.landing = blankMode();
      data.endurance = blankMode();
      save();
    }
  };
}
