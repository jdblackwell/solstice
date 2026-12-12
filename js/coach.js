// js/coach.js — turns engine output into verified facts, asks Grok to explain them, and
// refuses to show anything Grok says about moves that are not on the verified list.
//
// Rule of the house: THE ENGINE CHOOSES MOVES, GROK ONLY EXPLAINS.
// Every move Grok may mention comes from facts.moves (built here with Solstice's own chess.js),
// and every move it does mention is checked again before the text reaches the screen.

import {
  START, parseFen, fen as toFen, legalMoves, makeMove, unmakeMove, san, inCheck, parseSquare,
  squareName, isAttacked, moveName,
} from './chess.js';
import { lineWin, evalText, KIND_LABEL, coachLevel } from './review.js';

const VALUE = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
const LEVEL_NAMES = { e: 'Beginner', d: 'Class D', c: 'Class C', b: 'Class B', a: 'Class A', x: 'Expert', m: 'National Master', s: 'Senior Master' };

export function uciToMove(pos, uci) {
  if (!uci || uci.length < 4) return null;
  const from = parseSquare(uci.slice(0, 2));
  const to = parseSquare(uci.slice(2, 4));
  const promo = uci[4] || null;
  return legalMoves(pos).find((m) => m.from === from && m.to === to && (m.promo || null) === promo) || null;
}

export function sameMove(a, b) {
  return !!a && !!b && a.from === b.from && a.to === b.to && (a.promo || null) === (b.promo || null);
}

// Walk a UCI principal variation on a copy of the position; stop at the first illegal move.
export function pvToSan(fenText, pv, max = 6) {
  const pos = parseFen(fenText);
  const sans = [];
  for (const uci of pv.slice(0, max)) {
    const move = uciToMove(pos, uci);
    if (!move) break;
    sans.push(san(pos, move));
    makeMove(pos, move);
  }
  return sans;
}

export function materialBalance(pos) {
  let w = 0;
  let b = 0;
  for (const piece of pos.board) {
    if (!piece) continue;
    if (piece[0] === 'w') w += VALUE[piece[1]];
    else b += VALUE[piece[1]];
  }
  return { white: w, black: b, diff: w - b };
}

// Did the mover give up material on purpose? (A heuristic, used only to unlock the "Brilliant" label.)
export function isSacrifice(pos, move) {
  const piece = pos.board[move.from];
  if (!piece || piece[1] === 'k' || piece[1] === 'p') return false;
  const captured = pos.board[move.to];
  const gain = captured ? VALUE[captured[1]] : 0;
  const undo = makeMove(pos, move);
  const attacked = isAttacked(pos, move.to, pos.turn);
  unmakeMove(pos, move, undo);
  return attacked && VALUE[piece[1]] - gain >= 2;
}

export function describeMove(pos, move) {
  const piece = pos.board[move.from];
  const captured = pos.board[move.to] || (piece[1] === 'p' && move.to === pos.ep && (move.from & 7) !== (move.to & 7) ? 'p' : null);
  const text = san(pos, move);
  const undo = makeMove(pos, move);
  const check = inCheck(pos, pos.turn);
  const replies = legalMoves(pos).length;
  unmakeMove(pos, move, undo);
  return {
    san: text,
    uci: moveName(move),
    piece: piece[1],
    from: squareName(move.from),
    to: squareName(move.to),
    capture: !!captured,
    castle: piece[1] === 'k' && Math.abs((move.to & 7) - (move.from & 7)) === 2,
    promotion: move.promo || null,
    check,
    mate: check && replies === 0,
  };
}

/**
 * Everything Grok is allowed to know about one move, assembled from engine output and rules code.
 * Nothing in here comes from a language model.
 */
export function buildFacts({ fenBefore, playedUci, before, after, verdict, levelId = 'c', season = 'autumn', human = null, ply }) {
  const pos = parseFen(fenBefore);
  const mover = pos.turn;
  const playedMove = uciToMove(pos, playedUci);
  const bestMove = uciToMove(pos, verdict.bestUci);
  const lines = before.slice(0, 3).map((line, i) => ({
    rank: i + 1,
    first: pvToSan(fenBefore, line.pv, 1)[0],
    eval_white_pov: evalText(line, mover),
    win_chance_for_mover_pct: Math.round(lineWin(line)),
    line: pvToSan(fenBefore, line.pv, 6),
  }));
  const level = coachLevel(levelId);
  return {
    ply,
    move_number: Math.floor(ply / 2) + 1,
    mover: mover === 'w' ? 'White' : 'Black',
    user_is_mover: human == null ? null : human === mover,
    match: { opponent_class: LEVEL_NAMES[levelId] || 'Class C', coaching_voice: level.voice, season },
    position_before: { fen: fenBefore, material_diff_white_minus_black: materialBalance(pos).diff, in_check: inCheck(pos, mover) },
    played: playedMove ? describeMove(pos, playedMove) : { san: playedUci, uci: playedUci },
    verdict: {
      kind: verdict.kind,
      label: KIND_LABEL[verdict.kind],
      win_chance_before_pct: Math.round(verdict.bestWin),
      win_chance_after_pct: Math.round(verdict.playedWin),
      points_lost: Math.round(verdict.loss * 10) / 10,
      was_only_good_move: verdict.onlyMove,
      played_is_engine_best: verdict.isBest,
    },
    engine_best: bestMove ? describeMove(pos, bestMove) : null,
    engine_lines: lines,
    reply_after_played: after?.[0] ? { first: pvToSan(toFenAfter(fenBefore, playedMove), after[0].pv, 1)[0], line: pvToSan(toFenAfter(fenBefore, playedMove), after[0].pv, 5), eval_white_pov: evalText(after[0], mover === 'w' ? 'b' : 'w') } : null,
  };
}

function toFenAfter(fenBefore, move) {
  const pos = parseFen(fenBefore);
  if (move) makeMove(pos, move);
  return toFen(pos);
}

// The set of moves Grok is allowed to name: every legal move now, plus every move in verified lines.
export function allowedSans(facts) {
  const set = new Set();
  const pos = parseFen(facts.position_before.fen);
  for (const m of legalMoves(pos)) set.add(san(pos, m));
  for (const l of facts.engine_lines) for (const s of l.line) set.add(s);
  if (facts.reply_after_played) for (const s of facts.reply_after_played.line) set.add(s);
  if (facts.played?.san) set.add(facts.played.san);
  return set;
}

const norm = (s) => s.replace(/[+#!?]/g, '');
const MARKED = /\[\[([^\]]+)\]\]/g;
// A move written with a piece letter, a capture, castling or a promotion. Bare squares ("e4") are not checked.
const LOOSE_SAN = /\b(?:O-O-O|O-O|[KQRBN][a-h]?[1-8]?x?[a-h][1-8](?:=[QRBN])?|[a-h]x[a-h][1-8](?:=[QRBN])?|[a-h][18]=[QRBN])[+#]?/g;

export function validateNote(note, allowed) {
  const ok = new Set([...allowed].map(norm));
  const problems = [];
  const text = [note.headline, note.explanation, note.idea].filter(Boolean).join(' ');
  for (const m of text.matchAll(MARKED)) if (!ok.has(norm(m[1]))) problems.push('unknown marked move ' + m[1]);
  for (const s of note.mentioned_moves || []) if (!ok.has(norm(s))) problems.push('unknown listed move ' + s);
  for (const m of text.replace(MARKED, ' ').matchAll(LOOSE_SAN)) if (!ok.has(norm(m[0]))) problems.push('unmarked move ' + m[0]);
  return { ok: problems.length === 0, problems };
}

// "Play [[Nf3]] now" -> [{text:'Play '},{san:'Nf3'},{text:' now'}] so the UI can make moves clickable (ghost preview).
export function segments(text) {
  const out = [];
  let last = 0;
  for (const m of text.matchAll(MARKED)) {
    if (m.index > last) out.push({ text: text.slice(last, m.index) });
    out.push({ san: m[1] });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out;
}

// Deterministic fallback: no model, no network, still useful. Also what shows while Grok is thinking.
export function templateNote(facts) {
  const v = facts.verdict;
  const best = facts.engine_best;
  const played = facts.played.san;
  const line = facts.engine_lines[0]?.line?.slice(0, 4).map((s) => '[[' + s + ']]').join(' ') || '';
  const bad = ['inaccuracy', 'mistake', 'miss', 'blunder'].includes(v.kind);
  if (bad && best) {
    return {
      headline: v.label + ': ' + played,
      explanation: 'This gave up about ' + Math.round(v.points_lost) + ' points of winning chance (' + v.win_chance_before_pct + '% to ' + v.win_chance_after_pct + '%). The engine preferred [[' + best.san + ']]' + (best.capture ? ', a capture' : '') + (best.check ? ', with check' : '') + '. Main line: ' + line + '.',
      idea: '',
      mentioned_moves: [best.san],
      source: 'template',
    };
  }
  return {
    headline: v.label + ': ' + played,
    explanation: v.played_is_engine_best ? 'This is the engine\'s first choice here.' : 'A sound move; the engine slightly preferred [[' + (best?.san || played) + ']].',
    idea: '',
    mentioned_moves: best ? [best.san] : [],
    source: 'template',
  };
}

// One short, spoiler-light nudge from rules code alone (no model call): hint level 1.
export function nudgeText(facts) {
  const b = facts.engine_best;
  if (!b) return 'Take a breath and check every capture and check first.';
  if (b.mate) return 'There is a forcing finish here. Look at every check.';
  if (b.promotion) return 'A pawn is closer to promotion than it looks.';
  if (b.check) return 'A check changes the position here. Look at your forcing moves.';
  if (b.capture) return 'Something can be won or traded. Look at the captures.';
  if (b.castle) return 'Your king would be happier somewhere else.';
  const word = { n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king', p: 'pawn' }[b.piece];
  return 'A quiet move: think about where your ' + word + ' wants to be.';
}

// Facts for the end-of-game recap, from classified rows (see gamereview.reviewGame).
export function buildRecapFacts({ rows, summary, over, levelId = 'c', season = 'autumn', human = null }) {
  const keyPlies = new Set(summary.key.map((k) => k.ply));
  return {
    match: { opponent_class: LEVEL_NAMES[levelId] || 'Class C', coaching_voice: coachLevel(levelId).voice, season },
    user_color: human,
    result: over || null,
    total_plies: rows.length,
    summary: { w: { accuracy: summary.w.accuracy, counts: summary.w.counts }, b: { accuracy: summary.b.accuracy, counts: summary.b.counts } },
    key_moments: rows.filter((r) => keyPlies.has(r.ply)).map((r) => ({
      ply: r.ply,
      move_number: Math.floor(r.ply / 2) + 1,
      color: r.color === 'w' ? 'White' : 'Black',
      played_san: r.san,
      kind: r.kind,
      points_lost: Math.round(r.loss * 10) / 10,
      engine_best_san: r.bestUci ? pvToSan(r.fenBefore, [r.bestUci], 1)[0] : null,
    })),
  };
}

export function allowedRecapSans(facts) {
  const set = new Set();
  for (const k of facts.key_moments) {
    if (k.played_san) set.add(k.played_san);
    if (k.engine_best_san) set.add(k.engine_best_san);
  }
  return set;
}

export function validateRecap(note, allowed) {
  const text = [note.summary, note.did_well, ...(note.practise || []), ...(note.key_moment_notes || []).map((n) => n.note), note.next_step].join(' ');
  return validateNote({ headline: text, mentioned_moves: note.mentioned_moves }, allowed);
}

const cache = new Map();

/**
 * Ask Grok (through the local proxy) to explain verified facts. Never throws; falls back to the template.
 * kind: 'move' | 'recap'
 */
export async function explain(kind, facts, { endpoint = '/api/coach', fetchImpl = globalThis.fetch, timeoutMs = 25000, signal } = {}) {
  const key = kind + ':' + (facts.position_before?.fen ?? facts.total_plies ?? '') + ':' + (facts.played?.uci ?? facts.summary?.w?.accuracy ?? '') + ':' + (facts.match?.season ?? '');
  if (cache.has(key)) return cache.get(key);
  const fallback = kind === 'move' ? templateNote(facts) : null;
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    signal?.addEventListener('abort', () => ctl.abort());
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind, facts }),
      signal: ctl.signal,
    });
    clearTimeout(timer);
    if (!res.ok) throw new Error('coach proxy ' + res.status);
    const body = await res.json();
    const note = body.data;
    const verdict = kind === 'move' ? validateNote(note, allowedSans(facts)) : validateRecap(note, allowedRecapSans(facts));
    if (!verdict.ok) {
      console.warn('[coach] rejected Grok note:', verdict.problems);
      return fallback;
    }
    const result = { ...note, source: 'grok' };
    cache.set(key, result);
    return result;
  } catch (error) {
    console.warn('[coach] using template:', String(error));
    return fallback;
  }
}

export { START };
