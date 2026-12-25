// js/follow.js — "Following the match": the coach panel, eval bar, arrows, badges, hints, recap.
// All engine work is async and guarded by a token, so the board never waits on it.

import { parseFen, parseSquare, legalMoves, makeMove, san } from './chess.js';
import { pieceMarkup } from './pieces.js';
import { Engine, workerTransport } from './engine.js';
import { AnalysisCache, positionsOf, reviewGame } from './gamereview.js';
import { KIND_GLYPH, KIND_LABEL, lineWin, evalText } from './review.js';
import { buildFacts, buildRecapFacts, explain, templateNote, nudgeText, segments, uciToMove } from './coach.js';

const KEY = 'solstice-follow';
const ENGINE_URL = new URL('../vendor/stockfish/stockfish-19-lite-single.js', import.meta.url).href;
const NOTABLE = new Set(['brilliant', 'great', 'miss', 'mistake', 'blunder']);
const SVG = 'http://www.w3.org/2000/svg';
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null) el.append(kid.nodeType ? kid : document.createTextNode(kid));
  return el;
}
function s(tag, attrs = {}, ...kids) {
  const el = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  for (const kid of kids) if (kid != null) el.append(kid.nodeType ? kid : document.createTextNode(kid));
  return el;
}

// One badge shape per season. The severity is always carried by the glyph AND the colour, never colour alone.
const SHAPES = {
  spring: '<g><ellipse cx="12" cy="6" rx="4.6" ry="6.4"/><ellipse cx="12" cy="6" rx="4.6" ry="6.4" transform="rotate(72 12 12)"/><ellipse cx="12" cy="6" rx="4.6" ry="6.4" transform="rotate(144 12 12)"/><ellipse cx="12" cy="6" rx="4.6" ry="6.4" transform="rotate(216 12 12)"/><ellipse cx="12" cy="6" rx="4.6" ry="6.4" transform="rotate(288 12 12)"/><circle cx="12" cy="12" r="7"/></g>',
  summer: '<g><circle cx="12" cy="12" r="8"/><g stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><path d="M12 1.2v2.4M12 20.4v2.4M1.2 12h2.4M20.4 12h2.4M4.4 4.4l1.7 1.7M17.9 17.9l1.7 1.7M19.6 4.4l-1.7 1.7M6.1 17.9l-1.7 1.7"/></g></g>',
  autumn: '<path d="M12 .8c1.6 4.2 6.2 6.4 8.2 9.6 2.1 3.2 1.6 7.2-.3 10.2A8.8 8.8 0 0 1 12 23.2a8.8 8.8 0 0 1-7.9-2.6C2.2 17.600 1.700 13.600 3.800 10.400 5.800 7.200 10.400 5 12 .8z"/>',
  winter: '<polygon points="12,.8 15,6.2 21.2,6.4 18,11.8 21.2,17.6 15,17.800 12,23.200 9,17.800 2.800,17.600 6,11.800 2.800,6.400 9,6.200"/>',
};

function ensureDefs() {
  if (document.getElementById('coach-defs')) return;
  const svg = s('svg', { id: 'coach-defs', class: 'defs', 'aria-hidden': 'true' });
  for (const [season, markup] of Object.entries(SHAPES)) {
    const sym = s('symbol', { id: 'shape-' + season, viewBox: '0 0 24 24' });
    sym.innerHTML = markup;
    svg.append(sym);
  }
  const arrow = s('marker', { id: 'coach-head', viewBox: '0 0 10 10', refX: '6.2', refY: '5', markerWidth: '3.2', markerHeight: '3.2', orient: 'auto' });
  arrow.append(s('path', { d: 'M0 0L10 5L0 10z', fill: 'context-stroke' }));
  svg.append(s('defs', {}, arrow));
  document.body.append(svg);
}

function badgeSvg(kind, season, size = 28) {
  const el = s('svg', { viewBox: '0 0 24 24', width: size, height: size, class: 'badge k-' + kind, role: 'img', 'aria-label': KIND_LABEL[kind] || kind });
  el.append(s('use', { href: '#shape-' + season, fill: 'currentColor', stroke: 'rgba(0,0,0,.35)', 'stroke-width': '.8' }));
  const t = s('text', { x: '12', y: '12.2', 'text-anchor': 'middle', 'dominant-baseline': 'central', class: 'badge-glyph' }, KIND_GLYPH[kind] || '');
  el.append(t);
  return el;
}

function loadSettings() {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || 'null');
    if (v && ['off', 'calm', 'guide'].includes(v.mode)) return { mode: v.mode, evalbar: !!v.evalbar, arrows: v.arrows !== false };
  } catch { /* fall through */ }
  return { mode: 'off', evalbar: false, arrows: true };
}

export function createFollow(host) {
  ensureDefs();
  const settings = loadSettings();
  let engine = null;
  let cache = null;
  let engineFailed = false;
  let run = 0; // bumps whenever the position or game changes; stale async work drops its result
  let hintLevel = 0;
  let current = null; // { ply, fens, row, facts, note }
  let recap = null;
  let ghost = null;

  // ---------- DOM ----------
  const overlay = s('svg', { class: 'coach-overlay', viewBox: '0 0 8 8', 'aria-hidden': 'true' });
  host.boardEl.append(overlay);

  const evalbar = h('div', { class: 'evalbar', hidden: true, role: 'img', 'aria-label': 'Evaluation' },
    h('div', { class: 'evalbar-white' }), h('span', { class: 'evalbar-num' }));
  host.frameEl.append(evalbar);

  const noteEl = h('div', { class: 'coach-note', 'aria-live': 'polite' });
  const hintsEl = h('div', { class: 'coach-hints' });
  const linesEl = h('div', { class: 'coach-lines' });
  const ghostEl = h('div', { class: 'coach-ghost', hidden: true });
  const recapEl = h('div', { class: 'coach-recap', hidden: true });
  const statusEl = h('p', { class: 'coach-status' });
  const modeButtons = ['calm', 'guide'].map((m) =>
    h('button', { type: 'button', role: 'radio', 'data-mode': m, onclick: () => setMode(m) }, m === 'calm' ? 'Calm' : 'Guide'));
  const evalToggle = h('input', { type: 'checkbox', id: 'coach-eval', onchange: (e) => { settings.evalbar = e.target.checked; save(); paint(); } });
  const arrowToggle = h('input', { type: 'checkbox', id: 'coach-arrows', onchange: (e) => { settings.arrows = e.target.checked; save(); paint(); } });
  const panel = h('section', { class: 'coach', id: 'coach', hidden: true, 'aria-label': 'Following the match' },
    h('header', { class: 'coach-head' },
      h('h2', {}, 'Following the match'),
      h('div', { class: 'coach-mode', role: 'radiogroup', 'aria-label': 'How closely to follow' }, modeButtons)),
    hintsEl, noteEl, linesEl, ghostEl, recapEl,
    h('div', { class: 'coach-toggles' },
      h('label', {}, evalToggle, ' Eval bar'),
      h('label', {}, arrowToggle, ' Arrows')),
    statusEl);
  host.mountEl.append(panel);

  function isBlocked() { return !!(host.blocked && host.blocked()); }

  const toggleBtn = host.toggleBtn;
  toggleBtn.addEventListener('click', () => {
    if (isBlocked()) return;
    setMode(settings.mode === 'off' ? 'calm' : 'off');
  });
  window.addEventListener('keydown', (event) => {
    if (isBlocked()) return;
    const t = event.target;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    if (event.ctrlKey || event.metaKey || event.altKey || document.querySelector('dialog[open]')) return;
    if (event.key === 'c' || event.key === 'C') { setMode(settings.mode === 'off' ? 'calm' : 'off'); event.preventDefault(); }
    else if ((event.key === 'h' || event.key === 'H') && settings.mode === 'guide') { nextHint(); event.preventDefault(); }
  });
  new MutationObserver(() => paint()).observe(document.documentElement, { attributes: true, attributeFilter: ['data-season'] });

  // ---------- settings ----------
  function save() { localStorage.setItem(KEY, JSON.stringify(settings)); }

  function setMode(mode) {
    if (isBlocked()) return;
    settings.mode = mode;
    save();
    hintLevel = 0;
    ghost = null;
    if (mode !== 'off') startEngine();
    update();
  }

  function startEngine() {
    if (isBlocked() || engine || engineFailed) return;
    try {
      engine = new Engine(workerTransport(ENGINE_URL));
      cache = new AnalysisCache(engine, { depth: 14, multipv: 3 });
      engine.init().catch(() => failEngine());
    } catch {
      failEngine();
    }
  }

  function failEngine() {
    engineFailed = true;
    engine = null;
    statusEl.textContent = 'The engine could not start. Run scripts/fetch-stockfish.sh, then reload.';
  }

  // ---------- main loop ----------
  function reset() {
    run += 1;
    current = null;
    recap = null;
    ghost = null;
    hintLevel = 0;
    engine?.cancel();
    paint();
  }

  // Call from app.js refresh() after every board change.
  function update() {
    if (isBlocked()) {
      run += 1;
      hintLevel = 0;
      ghost = null;
      engine?.cancel();
      paint();
      return;
    }
    paint();
    if (settings.mode === 'off' || engineFailed) return;
    startEngine();
    const my = ++run;
    hintLevel = 0;
    ghost = null;
    analyseCurrent(my).catch((error) => {
      if (String(error).includes('cancelled')) return;
      console.warn('[follow]', error);
    });
  }

  async function analyseCurrent(my) {
    const all = host.movesAll();
    const ply = host.viewPly();
    const { fens, played, over } = positionsOf(all);
    current = { ply, fens, fenNow: fens[Math.min(ply, fens.length - 1)], row: null, oppRow: null, facts: null, note: null, nowLines: null };
    statusEl.textContent = 'Thinking…';
    paint();
    const nowAnalysis = await cache.ensure(current.fenNow);
    if (my !== run) return;
    current.nowLines = nowAnalysis.lines;
    paint();
    statusEl.textContent = 'Engine ready · depth ' + nowAnalysis.depth;

    if (ply > 0 && played[ply - 1]) {
      // After the computer replies, keep following the player's own last move, and note what the opponent just did.
      const human = host.human();
      const from = human && played[ply - 1].color !== human && ply >= 2 ? ply - 2 : ply - 1;
      const { rows } = await reviewGame(cache, all, { levelId: host.levelId(), from, to: ply });
      if (my !== run) return;
      const row = human ? rows.find((r) => r.color === human) : rows[rows.length - 1];
      current.oppRow = human ? rows.find((r) => r.color !== human) || null : null;
      if (!row) { paint(); return; }
      current.row = row;
      current.facts = buildFacts({
        fenBefore: row.fenBefore, playedUci: row.uci, before: row.before, after: row.after, verdict: row,
        levelId: host.levelId(), season: host.season(), human: host.human(), ply: row.ply,
      });
      current.note = templateNote(current.facts);
      paint();
      if (wantsGrok(row)) {
        const note = await explain('move', current.facts);
        if (my !== run) return;
        current.note = note;
        paint();
      }
    }
    if ((host.isOver() || (host.inReview() && ply === all.length)) && !recap) buildRecap(my, all, over);
  }

  function wantsGrok(row) {
    if (settings.mode === 'guide') return row.color === (host.human() || row.color);
    return NOTABLE.has(row.kind) && (host.human() == null || row.color === host.human());
  }

  async function buildRecap(my, all, over) {
    recap = { progress: 'Reviewing the whole game…' };
    paint();
    const result = await reviewGame(new AnalysisCache(engine, { depth: 12, multipv: 2 }), all, {
      levelId: host.levelId(),
      onProgress: (i, n) => { if (my === run) { recap.progress = 'Reviewing ' + i + ' of ' + n + '…'; paintRecap(); } },
    });
    if (my !== run) return;
    recap = { ...result, over };
    paint();
    const facts = buildRecapFacts({ rows: result.rows, summary: result.summary, over, levelId: host.levelId(), season: host.season(), human: host.human() });
    const note = await explain('recap', facts);
    if (my !== run || !note) return;
    recap.note = note;
    paintRecap();
  }

  // ---------- hints (nudge -> piece -> move) ----------
  function canHint() {
    if (isBlocked()) return false;
    return settings.mode === 'guide' && !host.inReview() && !host.isOver() && !host.busy()
      && current?.nowLines?.length && (host.human() == null || turnOf(current.fenNow) === host.human());
  }

  function nextHint() {
    if (!canHint() || hintLevel >= 3) return;
    hintLevel += 1;
    paint();
  }

  function hintFacts() {
    const line = current.nowLines[0];
    const pos = parseFen(current.fenNow);
    const move = uciToMove(pos, line.pv[0]);
    if (!move) return null;
    const row = { kind: 'best', bestWin: lineWin(line), playedWin: lineWin(line), loss: 0, onlyMove: false, isBest: true, bestUci: line.pv[0] };
    return buildFacts({ fenBefore: current.fenNow, playedUci: line.pv[0], before: current.nowLines, after: [], verdict: row, levelId: host.levelId(), season: host.season(), human: host.human(), ply: current.ply });
  }

  // ---------- painting ----------
  function paint() {
    const blocked = isBlocked();
    toggleBtn.hidden = blocked;
    if (blocked) {
      toggleBtn.setAttribute('aria-pressed', 'false');
      panel.hidden = true;
      document.body.classList.remove('following');
      overlay.replaceChildren();
      evalbar.hidden = true;
      return;
    }
    const on = settings.mode !== 'off';
    toggleBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
    // Update only the label so the <kbd>C</kbd> shortcut badge on the button survives toggling.
    const toggleLabel = toggleBtn.querySelector('.coach-toggle-label');
    if (toggleLabel) toggleLabel.textContent = on ? 'Coach on' : 'Coach';
    else toggleBtn.textContent = on ? 'Following' : 'Follow';
    panel.hidden = !on;
    document.body.classList.toggle('following', on);
    for (const b of modeButtons) b.setAttribute('aria-checked', String(b.dataset.mode === settings.mode));
    evalToggle.checked = settings.evalbar;
    arrowToggle.checked = settings.arrows;
    if (!on) { overlay.replaceChildren(); evalbar.hidden = true; return; }
    paintNote();
    paintHints();
    paintLines();
    paintGhost();
    paintRecap();
    paintEval();
    paintOverlay();
  }

  function paintNote() {
    noteEl.replaceChildren();
    const season = host.season();
    if (engineFailed) { noteEl.append(h('p', { class: 'coach-quiet' }, 'The engine is not available, so there is nothing to follow yet.')); return; }
    if (!current?.row) {
      noteEl.append(h('p', { class: 'coach-quiet' }, settings.mode === 'calm'
        ? 'Following quietly. A note appears when a move deserves one.'
        : 'Following closely. Press H for a hint when it is your move.'));
      return;
    }
    const { row, note, facts } = current;
    const mine = host.human() == null || row.color === host.human();
    const notable = NOTABLE.has(row.kind);
    if (settings.mode === 'calm' && !notable) {
      noteEl.append(h('p', { class: 'coach-quiet' }, h('span', { class: 'coach-chip' }, badgeSvg(row.kind, season, 20), ' ', facts.played.san, ' · ', KIND_LABEL[row.kind])));
      appendSlip(season);
      return;
    }
    const who = mine ? '' : (row.color === 'w' ? 'White' : 'Black') + ' played ';
    const body = h('p', { class: 'coach-text' });
    for (const seg of segments(note.explanation)) {
      if (seg.san) body.append(h('button', { type: 'button', class: 'san', onclick: () => openGhost(facts, seg.san) }, seg.san));
      else body.append(seg.text);
    }
    const actions = h('div', { class: 'coach-actions' });
    if (!row.isBest && ['inaccuracy', 'mistake', 'miss', 'blunder'].includes(row.kind)) {
      actions.append(h('button', { type: 'button', class: 'link', onclick: () => openGhost(facts, facts.engine_best.san) }, 'See the better move'));
      if (mine && !host.inReview() && !host.isOver()) actions.append(h('button', { type: 'button', class: 'link', onclick: () => host.undo() }, 'Try again'));
    }
    noteEl.append(
      h('div', { class: 'coach-card k-' + row.kind },
        badgeSvg(row.kind, season, 34),
        h('div', {},
          h('p', { class: 'coach-kicker' }, who + facts.played.san + ' · ' + KIND_LABEL[row.kind]),
          h('h3', {}, note.headline),
          body,
          note.idea ? h('p', { class: 'coach-idea' }, note.idea) : null,
          actions,
          h('p', { class: 'coach-src' }, note.source === 'grok' ? 'Explained by Grok · moves from the engine' : 'Engine notes'))));
    appendSlip(season);
  }

  function appendSlip(season) {
    const opp = current?.oppRow;
    if (!opp || !['mistake', 'blunder', 'miss'].includes(opp.kind)) return;
    const side = opp.color === 'w' ? 'White' : 'Black';
    noteEl.append(h('p', { class: 'coach-chip opp' }, badgeSvg(opp.kind, season, 22),
      ' ' + side + ' slipped (' + KIND_LABEL[opp.kind].toLowerCase() + ', about ' + Math.round(opp.loss) + ' points).'));
  }

  function paintHints() {
    hintsEl.replaceChildren();
    hintsEl.hidden = settings.mode !== 'guide' || !canHint();
    if (hintsEl.hidden) return;
    const labels = ['Nudge', 'Show the piece', 'Show the move'];
    const f = hintLevel ? hintFacts() : null;
    const row = h('div', { class: 'coach-hintrow', role: 'group', 'aria-label': 'Hints' });
    labels.forEach((text, i) => row.append(h('button', {
      type: 'button', class: 'hint-step' + (hintLevel > i ? ' done' : ''), disabled: hintLevel !== i, onclick: nextHint,
    }, text)));
    hintsEl.append(row);
    if (f && hintLevel >= 1) hintsEl.append(h('p', { class: 'coach-hinttext' }, nudgeText(f)));
    if (f && hintLevel >= 2) hintsEl.append(h('p', { class: 'coach-hinttext' }, 'Look at the ' + { n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king', p: 'pawn' }[f.engine_best.piece] + ' on ' + f.engine_best.from + '.'));
    if (f && hintLevel >= 3) hintsEl.append(h('p', { class: 'coach-hinttext' }, 'The engine would play ', h('button', { type: 'button', class: 'san', onclick: () => openGhost(f, f.engine_best.san) }, f.engine_best.san), '.'));
  }

  function paintLines() {
    linesEl.replaceChildren();
    const f = current?.facts;
    if (!f || !current.row || ['best', 'great', 'brilliant'].includes(current.row.kind) || settings.mode === 'calm' && !NOTABLE.has(current.row.kind)) return;
    linesEl.append(h('p', { class: 'coach-kicker' }, 'Other ideas'));
    for (const l of f.engine_lines) {
      linesEl.append(h('button', { type: 'button', class: 'coach-line', onclick: () => openGhost(f, l.first, l) },
        h('span', { class: 'ev' }, l.eval_white_pov), h('span', { class: 'mv' }, l.line.slice(0, 4).join(' '))));
    }
  }

  // The ghost board: step through a verified line without touching the real game.
  function openGhost(facts, sanText, line = null) {
    const chosen = line || facts.engine_lines.find((l) => l.line.includes(sanText)) || { line: [sanText] };
    const upto = Math.max(1, chosen.line.indexOf(sanText) + 1);
    ghost = { fen: facts.position_before.fen, sans: chosen.line, i: upto };
    paint();
  }

  function ghostPosition() {
    const pos = parseFen(ghost.fen);
    let last = null;
    for (let i = 0; i < ghost.i; i++) {
      const move = legalMoves(pos).find((m) => san(pos, m) === ghost.sans[i]);
      if (!move) break;
      last = move;
      makeMove(pos, move);
    }
    return { pos, last };
  }

  function paintGhost() {
    ghostEl.hidden = !ghost;
    ghostEl.replaceChildren();
    if (!ghost) return;
    const { pos, last } = ghostPosition();
    const grid = h('div', { class: 'mini', role: 'img', 'aria-label': 'Preview of ' + ghost.sans.slice(0, ghost.i).join(' ') });
    const flip = host.flipped();
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        const sq = flip ? (r * 8 + (7 - c)) : ((7 - r) * 8 + c);
        const piece = pos.board[sq];
        const cell = h('div', { class: 'msq ' + (((sq & 7) + (sq >> 3)) % 2 === 0 ? 'dark' : 'light') + (last && (sq === last.from || sq === last.to) ? ' last' : '') });
        if (piece) cell.innerHTML = pieceMarkup(piece[0], piece[1]);
        grid.append(cell);
      }
    }
    ghostEl.append(
      h('p', { class: 'coach-kicker' }, 'Preview, not your game'),
      grid,
      h('p', { class: 'coach-ghostline' }, ghost.sans.map((t, i) => (i < ghost.i ? t : '·')).join(' ')),
      h('div', { class: 'coach-actions' },
        h('button', { type: 'button', class: 'link', onclick: () => { ghost.i = Math.max(1, ghost.i - 1); paint(); }, 'aria-label': 'Previous move in preview' }, '◀'),
        h('button', { type: 'button', class: 'link', onclick: () => { ghost.i = Math.min(ghost.sans.length, ghost.i + 1); paint(); }, 'aria-label': 'Next move in preview' }, '▶'),
        h('button', { type: 'button', class: 'link', onclick: () => { ghost = null; paint(); } }, 'Close')));
    ghostEl.scrollIntoView({ block: 'nearest', behavior: reduceMotion ? 'auto' : 'smooth' });
  }

  function paintRecap() {
    recapEl.hidden = !recap;
    recapEl.replaceChildren();
    if (!recap) return;
    if (recap.progress && !recap.summary) { recapEl.append(h('p', { class: 'coach-quiet' }, recap.progress)); return; }
    const season = host.season();
    const side = (c, name) => {
      const row = h('div', { class: 'recap-side' }, h('strong', {}, name + ' · ' + (recap.summary[c].accuracy ?? '—') + '%'));
      const kinds = h('div', { class: 'recap-kinds' });
      for (const k of ['brilliant', 'great', 'inaccuracy', 'miss', 'mistake', 'blunder']) {
        const n = recap.summary[c].counts[k];
        if (n) kinds.append(h('span', { class: 'recap-count' }, badgeSvg(k, season, 18), ' ' + n));
      }
      row.append(kinds);
      return row;
    };
    recapEl.append(h('p', { class: 'coach-kicker' }, 'Recap'), h('div', { class: 'recap-grid' }, side('w', 'White'), side('b', 'Black')));
    if (recap.note) {
      recapEl.append(h('p', { class: 'coach-text' }, stripMarks(recap.note.summary)), h('p', { class: 'coach-idea' }, stripMarks(recap.note.did_well)));
      for (const t of recap.note.practise || []) recapEl.append(h('p', { class: 'coach-text' }, '• ' + stripMarks(t)));
      if (recap.note.next_step) recapEl.append(h('p', { class: 'coach-idea' }, 'Next: ' + stripMarks(recap.note.next_step)));
    }
    recapEl.append(h('p', { class: 'coach-kicker' }, 'Moments to revisit'));
    for (const k of recap.summary.key) {
      const row = recap.rows.find((r) => r.ply === k.ply);
      recapEl.append(h('button', { type: 'button', class: 'coach-line', onclick: () => {
        const f = buildFacts({ fenBefore: row.fenBefore, playedUci: row.uci, before: row.before, after: row.after, verdict: row, levelId: host.levelId(), season, human: host.human(), ply: row.ply });
        openGhost(f, f.engine_best?.san || f.played.san);
      } }, badgeSvg(row.kind, season, 18), h('span', { class: 'mv' }, (Math.floor(row.ply / 2) + 1) + (row.color === 'w' ? '. ' : '... ') + row.san + ' · ' + KIND_LABEL[row.kind])));
    }
  }

  const turnOf = (fen) => fen.split(' ')[1];
  const stripMarks = (t) => String(t || '').replace(/\[\[([^\]]+)\]\]/g, '$1');

  function paintEval() {
    const show = settings.evalbar && current?.nowLines?.length;
    evalbar.hidden = !show;
    host.frameEl.classList.toggle('has-eval', !!show);
    if (!show) return;
    const line = current.nowLines[0];
    const whiteWin = turnOf(current.fenNow) === 'w' ? lineWin(line) : 100 - lineWin(line);
    evalbar.style.flexDirection = host.flipped() ? 'column' : 'column-reverse';
    evalbar.firstChild.style.height = whiteWin.toFixed(1) + '%';
    const txt = evalText(line, turnOf(current.fenNow));
    evalbar.lastChild.textContent = txt;
    evalbar.setAttribute('aria-label', 'Evaluation ' + txt + ', White winning chances ' + Math.round(whiteWin) + ' percent');
  }

  function center(sq) {
    const { col, row } = host.screenOf(sq, host.flipped());
    return { x: col + 0.5, y: row + 0.5 };
  }

  function arrow(from, to, cls) {
    const a = center(from);
    const b = center(to);
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy) || 1;
    // Stop short of the centre so the head sits on the square, not on the piece.
    return s('line', { x1: a.x, y1: a.y, x2: b.x - (dx / len) * 0.28, y2: b.y - (dy / len) * 0.28, class: 'arrow ' + cls, 'marker-end': 'url(#coach-head)' });
  }

  function paintOverlay() {
    overlay.replaceChildren();
    if (!current || host.dragging()) return;
    const season = host.season();
    const f = current.facts;
    const latest = current.oppRow || current.row;
    if (latest) {
      // badge on the destination square of the most recent move
      const to = parseSquare(latest.uci.slice(2, 4));
      const { col, row } = host.screenOf(to, host.flipped());
      if (!(settings.mode === 'calm' && !NOTABLE.has(latest.kind))) {
        const b = badgeSvg(latest.kind, season, 24);
        b.setAttribute('x', String(col + 0.58));
        b.setAttribute('y', String(row + 0.02));
        b.setAttribute('width', '0.44');
        b.setAttribute('height', '0.44');
        overlay.append(b);
      }
    }
    if (!settings.arrows) return;
    const quietKind = settings.mode === 'calm' && !NOTABLE.has(current.row?.kind);
    if (current.row && f && !quietKind && !['best', 'great', 'brilliant', 'excellent', 'good'].includes(current.row.kind) && f.engine_best) {
      overlay.append(arrow(parseSquare(f.played.uci.slice(0, 2)), parseSquare(f.played.uci.slice(2, 4)), 'played'));
      overlay.append(arrow(parseSquare(f.engine_best.uci.slice(0, 2)), parseSquare(f.engine_best.uci.slice(2, 4)), 'best'));
    }
    if (hintLevel >= 2 && current.nowLines?.length) {
      const m = current.nowLines[0].pv[0];
      const from = parseSquare(m.slice(0, 2));
      const c = center(from);
      overlay.append(s('circle', { cx: c.x, cy: c.y, r: 0.46, class: 'hint-ring' }));
      if (hintLevel >= 3) overlay.append(arrow(from, parseSquare(m.slice(2, 4)), 'best'));
    }
  }

  settings.mode !== 'off' && startEngine();
  paint();
  return { update, reset, setMode, get mode() { return settings.mode; }, redraw: paintOverlay };
}
