/* ───────── Game-mode picker, personal-records panel and result summary ───────── */
import { formatTime } from './records.js';

const OUTCOME_LABEL = {
  perfect: 'perfect landing',
  good: 'good landing',
  'off-field': 'landed off-field',
  landed: 'touched down',
  splash: 'splashdown',
  crash: 'crash landing',
  oob: 'out of bounds',
  other: 'flight ended'
};

const MODES = [
  { id: 'landing', name: 'Landing', hint: 'Land at Doussard' },
  { id: 'endurance', name: 'Endurance', hint: 'Stay airborne' }
];

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function when(at) {
  if (!at) return '';
  return new Date(at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

export function createPanels({ records, onModeChange, onReplayTutorial }) {
  const $ = id => document.getElementById(id);

  /* ───────── Mode picker (appears once Endurance is unlocked) ───────── */
  const picker = el('div', 'hg-modes');
  picker.id = 'modePicker';
  picker.setAttribute('role', 'radiogroup');
  picker.setAttribute('aria-label', 'Game mode');
  const modeButtons = {};
  for (const m of MODES) {
    const b = el('button', 'hg-mode');
    b.type = 'button';
    b.setAttribute('role', 'radio');
    b.append(el('b', '', m.name), el('small', '', m.hint));
    b.addEventListener('click', () => { b.blur(); onModeChange(m.id); });
    picker.appendChild(b);
    modeButtons[m.id] = b;
  }
  $('launch').before(picker);

  /* ───────── "How to fly" button ───────── */
  const help = el('button', 'hg-btn quiet hg-help', 'How to fly');
  help.type = 'button';
  help.addEventListener('click', () => { help.blur(); onReplayTutorial(); });
  $('mapview').after(help);

  /* ───────── Records panel ───────── */
  const panel = el('section', 'hg-records');
  panel.id = 'records';
  panel.innerHTML = `
    <h2>Personal records</h2>
    <dl class="hg-rows">
      <div><dt>Closest landing</dt><dd data-r="landing">–</dd></div>
      <div data-endurance><dt>Longest flight</dt><dd data-r="endurance">–</dd></div>
    </dl>
    <details>
      <summary>Recent flights</summary>
      <div data-h="landing"><h3>Landing</h3><ol></ol></div>
      <div data-h="endurance" data-endurance><h3>Endurance</h3><ol></ol></div>
      <button type="button" class="hg-btn quiet" data-act="clear">Clear records</button>
    </details>`;
  $('status').before(panel);

  panel.querySelector('[data-act="clear"]').addEventListener('click', e => {
    e.currentTarget.blur();
    if (confirm('Clear your saved records? Unlocked modes are kept.')) {
      records.clearScores();
      refresh();
    }
  });

  function fillHistory(mode) {
    const list = panel.querySelector(`[data-h="${mode}"] ol`);
    list.textContent = '';
    const items = records.history(mode).slice(0, 5);
    if (!items.length) {
      list.appendChild(el('li', 'empty', 'No flights yet'));
      return;
    }
    for (const h of items) {
      const value = mode === 'landing'
        ? (h.dist != null ? `${h.dist} m` : '–')
        : formatTime(h.t, true);
      const li = el('li');
      li.append(el('b', '', value), ` ${OUTCOME_LABEL[h.outcome] || OUTCOME_LABEL.other}`);
      const d = when(h.at);
      if (d) li.append(el('span', 'date', d));
      list.appendChild(li);
    }
  }

  function refresh() {
    const unlocked = records.isEnduranceUnlocked();
    picker.hidden = !unlocked;
    help.hidden = false;

    const lb = records.best('landing');
    const eb = records.best('endurance');
    panel.querySelector('[data-r="landing"]').textContent = lb ? `${lb.dist} m` : '–';
    panel.querySelector('[data-r="endurance"]').textContent = eb ? formatTime(eb.t, true) : '–';
    for (const n of panel.querySelectorAll('[data-endurance]')) n.hidden = !unlocked;

    fillHistory('landing');
    if (unlocked) fillHistory('endurance');

    // Nothing to show until the player has at least one logged flight.
    panel.hidden = records.plays('landing') + records.plays('endurance') === 0;
  }

  function setMode(mode) {
    for (const m of MODES) {
      const on = m.id === mode;
      modeButtons[m.id].classList.toggle('on', on);
      modeButtons[m.id].setAttribute('aria-checked', String(on));
    }
  }

  /** Mode can't change mid-flight. */
  function setBusy(busy) {
    for (const m of MODES) modeButtons[m.id].disabled = busy;
  }

  /* ───────── Result window summary ───────── */
  const extra = el('div', 'hg-result');
  extra.id = 'rExtra';
  $('rText').after(extra);

  function addLine(text, tone) {
    const p = el('p', 'hg-result-line', text);
    if (tone) p.dataset.tone = tone;
    extra.appendChild(p);
  }

  function showResult({ mode, logged, dist, t, unlocked }) {
    extra.textContent = '';
    const { counted, isBest, previousBest, best } = logged;

    if (mode === 'landing') {
      if (isBest) {
        addLine(previousBest
          ? `New personal best: ${dist} m (previous ${previousBest.dist} m).`
          : `New personal best: ${dist} m. That is your first scored landing.`, 'good');
      } else if (counted) {
        addLine(`Your closest landing is ${best.dist} m.`);
      } else {
        addLine('Not scored: only safe landings count towards your record.'
          + (best ? ` Your closest is ${best.dist} m.` : ''), 'idle');
      }
    } else if (isBest) {
      addLine(previousBest
        ? `New personal best: ${formatTime(t, true)} (previous ${formatTime(previousBest.t, true)}).`
        : `New personal best: ${formatTime(t, true)}. That is your first scored flight.`, 'good');
    } else if (best) {
      addLine(`Your longest flight is ${formatTime(best.t, true)}.`);
    }

    if (unlocked) {
      addLine('New mode unlocked: Endurance. Choose it above the Launch button, then try to stay in the air as long as you can.', 'info');
    }
  }

  function clearResult() {
    extra.textContent = '';
  }

  return { refresh, setMode, setBusy, showResult, clearResult };
}
