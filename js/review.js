// js/review.js — pure move-review maths for "Following the match".
// No DOM, no engine, no network: everything here is unit-testable under node:test.
//
// Conventions
//   * An engine "line" is { multipv, depth, cp|null, mate|null, pv: ['e2e4', ...] }
//     with the score from the point of view of the SIDE TO MOVE in the analysed position
//     (that is how UCI reports it).
//   * "Win%" is the Lichess logistic curve (0..100) from a given side's point of view.

export const MATE_CP = 10000;

// Lichess: https://lichess.org/page/accuracy
export function winPercent(cp) {
  const c = Math.max(-MATE_CP, Math.min(MATE_CP, cp));
  return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * c)) - 1);
}

// Score of a line for the side to move, as a single centipawn-like number.
export function lineCp(line) {
  if (!line) return 0;
  if (line.mate != null) {
    return line.mate > 0 ? MATE_CP - line.mate : -MATE_CP - line.mate; // mate -3 => -9997
  }
  return line.cp ?? 0;
}

export function lineWin(line) {
  return winPercent(lineCp(line));
}

// Pawns from White's point of view, for display ("+0.42", "-1.3", "M3", "-M2").
export function evalText(line, turn) {
  if (!line) return '—';
  const sign = turn === 'w' ? 1 : -1;
  if (line.mate != null) {
    const m = line.mate * sign;
    return m > 0 ? 'M' + m : '-M' + Math.abs(m);
  }
  const pawns = ((line.cp ?? 0) * sign) / 100;
  return (pawns > 0 ? '+' : '') + pawns.toFixed(Math.abs(pawns) >= 10 ? 0 : 1);
}

// Chess.com makes its labels more generous for newer players (rating-aware expected points).
// Solstice's "over-the-board" experience classes drive the same idea: the cut-offs below are
// the Lichess 5 / 10 / 15 win-chance points multiplied by "scale".
export const COACH_LEVELS = {
  e: { scale: 2.0, voice: 'plain', noteEvery: true },
  d: { scale: 1.6, voice: 'plain', noteEvery: true },
  c: { scale: 1.3, voice: 'friendly', noteEvery: false },
  b: { scale: 1.1, voice: 'friendly', noteEvery: false },
  a: { scale: 1.0, voice: 'technical', noteEvery: false },
  x: { scale: 0.9, voice: 'technical', noteEvery: false },
  m: { scale: 0.8, voice: 'terse', noteEvery: false },
  s: { scale: 0.7, voice: 'terse', noteEvery: false },
};

export function coachLevel(id) {
  return COACH_LEVELS[id] || COACH_LEVELS.c;
}

export const BASE_CUTS = { inaccuracy: 5, mistake: 10, blunder: 15 };

export function cutsFor(levelId) {
  const { scale } = coachLevel(levelId);
  return {
    inaccuracy: BASE_CUTS.inaccuracy * scale,
    mistake: BASE_CUTS.mistake * scale,
    blunder: BASE_CUTS.blunder * scale,
  };
}

// Ordered worst-to-best for sorting and legends.
export const KIND_ORDER = ['blunder', 'miss', 'mistake', 'inaccuracy', 'good', 'excellent', 'best', 'great', 'brilliant'];

export const KIND_GLYPH = {
  brilliant: '!!', great: '!', best: '★', excellent: '✓', good: '·',
  inaccuracy: '?!', miss: '×', mistake: '?', blunder: '??',
};

export const KIND_LABEL = {
  brilliant: 'Brilliant', great: 'Great move', best: 'Best move', excellent: 'Excellent', good: 'Good',
  inaccuracy: 'Inaccuracy', miss: 'Missed chance', mistake: 'Mistake', blunder: 'Blunder',
};

/**
 * Classify one played move.
 *
 * @param {object} a
 * @param {Array}  a.before        engine lines for the position BEFORE the move (side to move = the mover)
 * @param {Array}  a.after         engine lines for the position AFTER the move (side to move = the opponent); [] if game over
 * @param {string} a.playedUci     e.g. "g1f3"
 * @param {'mate'|'stalemate'|null} [a.terminal]  how the game ended on this move, if it did
 * @param {string} [a.levelId]     Solstice level id (e/d/c/b/a/x/m/s)
 * @param {boolean} [a.sacrifice]  caller's heuristic: did the mover give up material on purpose?
 * @param {number} [a.opponentLoss] win% the opponent just threw away with their previous move (for "missed chance")
 */
export function classifyMove({ before, after, playedUci, terminal = null, levelId = 'c', sacrifice = false, opponentLoss = 0 }) {
  const top = before[0];
  const second = before[1] || null;
  const bestWin = lineWin(top);
  const bestUci = top?.pv?.[0] ?? null;

  let playedWin;
  const sameLine = before.find((l) => l.pv?.[0] === playedUci);
  if (terminal === 'mate') playedWin = 100;
  else if (terminal === 'stalemate') playedWin = 50;
  else if (sameLine) playedWin = lineWin(sameLine); // same search depth, so the cleanest comparison
  else if (after.length) playedWin = 100 - lineWin(after[0]);
  else playedWin = bestWin;

  const isBest = playedUci === bestUci;
  const loss = isBest ? 0 : Math.max(0, bestWin - playedWin);
  const onlyMove = !!second && bestWin - lineWin(second) >= 15;
  const cuts = cutsFor(levelId);

  let kind;
  if (isBest || loss < 0.3) kind = 'best';
  else if (loss < 2) kind = 'excellent';
  else if (loss < cuts.inaccuracy) kind = 'good';
  else if (loss < cuts.mistake) kind = 'inaccuracy';
  else if (loss < cuts.blunder) kind = 'mistake';
  else kind = 'blunder';

  if ((kind === 'inaccuracy' || kind === 'mistake') && opponentLoss >= cuts.mistake) kind = 'miss';
  if ((kind === 'best' || kind === 'excellent') && onlyMove && bestWin < 98) kind = 'great';
  if ((kind === 'best' || kind === 'excellent' || kind === 'great') && sacrifice && playedWin >= 45 && playedWin <= 92) kind = 'brilliant';

  return { kind, loss, bestWin, playedWin, bestUci, onlyMove, isBest };
}

// Lichess per-move accuracy, https://lichess.org/page/accuracy
export function moveAccuracy(winBefore, winAfter) {
  const drop = Math.max(0, winBefore - winAfter);
  const raw = 103.1668 * Math.exp(-0.04354 * drop) - 3.1669 + 1; // +1: Lichess's "uncertainty bonus"
  return Math.max(0, Math.min(100, raw));
}

/**
 * Summarise a list of classified moves: [{ ply, color:'w'|'b', kind, loss, bestWin, playedWin }]
 * Accuracy here is the plain mean of per-move accuracy (Lichess weights by volatility; this is simpler).
 */
export function summarize(rows) {
  const out = { w: blank(), b: blank(), key: [] };
  for (const r of rows) {
    const side = out[r.color];
    side.counts[r.kind] = (side.counts[r.kind] || 0) + 1;
    side.sum += moveAccuracy(r.bestWin, r.playedWin);
    side.n += 1;
  }
  for (const c of ['w', 'b']) {
    out[c].accuracy = out[c].n ? Math.round((out[c].sum / out[c].n) * 10) / 10 : null;
    delete out[c].sum;
  }
  out.key = rows
    .filter((r) => ['blunder', 'mistake', 'miss', 'great', 'brilliant'].includes(r.kind))
    .sort((a, b) => b.loss - a.loss || a.ply - b.ply)
    .slice(0, 5)
    .sort((a, b) => a.ply - b.ply);
  return out;
}

function blank() {
  return { counts: {}, sum: 0, n: 0, accuracy: null };
}
