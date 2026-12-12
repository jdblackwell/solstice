// js/gamereview.js — runs the engine over a game and classifies every move.
import { START, parseFen, fen as toFen, legalMoves, makeMove, inCheck, san, moveName } from './chess.js';
import { classifyMove, summarize } from './review.js';
import { uciToMove, sameMove, isSacrifice } from './coach.js';

// FENs of every position in the game, plus the verified full move objects. Stops at the first illegal move.
export function positionsOf(moves) {
  const pos = parseFen(START);
  const fens = [toFen(pos)];
  const played = [];
  for (const m of moves) {
    const full = legalMoves(pos).find((x) => sameMove(x, m));
    if (!full) break;
    played.push({ move: full, san: san(pos, full), sacrifice: isSacrifice(pos, full), color: pos.turn });
    makeMove(pos, full);
    fens.push(toFen(pos));
  }
  const last = parseFen(fens[fens.length - 1]);
  const over = legalMoves(last).length === 0 ? (inCheck(last, last.turn) ? 'mate' : 'stalemate') : null;
  return { fens, played, over };
}

export class AnalysisCache {
  constructor(engine, { depth = 14, multipv = 3 } = {}) {
    this.engine = engine;
    this.depth = depth;
    this.multipv = multipv;
    this.byFen = new Map();
  }

  // Position keys ignore the move counters so transpositions share work.
  static key(fen) {
    return fen.split(' ').slice(0, 4).join(' ');
  }

  get(fen) {
    return this.byFen.get(AnalysisCache.key(fen)) || null;
  }

  async ensure(fen, depth = this.depth) {
    const k = AnalysisCache.key(fen);
    const hit = this.byFen.get(k);
    if (hit && (hit.lines.length === 0 || hit.depth >= depth - 2)) return hit;
    const result = await this.engine.analyze(fen, { depth, multipv: this.multipv });
    this.byFen.set(k, result);
    return result;
  }
}

/**
 * Classify moves[from..to) of a game. Needs analysis of every position it touches.
 * rows[i] describes the move that was played from position i.
 */
export async function reviewGame(cache, moves, { levelId = 'c', from = 0, to = moves.length, onProgress = () => {} } = {}) {
  const { fens, played, over } = positionsOf(moves);
  const end = Math.min(to, played.length);
  const rows = [];
  let opponentLoss = 0;
  for (let i = Math.max(0, from - 1); i < end; i++) {
    const before = await cache.ensure(fens[i]);
    const after = i + 1 < fens.length ? await cache.ensure(fens[i + 1]) : { lines: [] };
    onProgress(i + 1, end);
    if (i < from) {
      // one extra look-back move only to learn how much the opponent threw away
      opponentLoss = looseLoss(before, after, moveName(played[i].move));
      continue;
    }
    const playedUci = moveName(played[i].move);
    const terminal = i === played.length - 1 ? over : null;
    const verdict = classifyMove({
      before: before.lines, after: after.lines, playedUci, terminal, levelId,
      sacrifice: played[i].sacrifice, opponentLoss,
    });
    rows.push({ ply: i, color: played[i].color, san: played[i].san, uci: playedUci, fenBefore: fens[i], before: before.lines, after: after.lines, ...verdict });
    opponentLoss = verdict.loss;
  }
  return { rows, summary: summarize(rows), over };
}

function looseLoss(before, after, playedUci) {
  const quick = classifyMove({ before: before.lines, after: after.lines, playedUci, levelId: 'a' });
  return quick.loss;
}

export { uciToMove };
