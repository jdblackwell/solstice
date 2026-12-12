import test from 'node:test';
import assert from 'node:assert/strict';
import { parseFen, fen, legalMoves, san, parseSquare, START } from '../js/chess.js';
import { parseInfo } from '../js/engine.js';
import {
  pvToSan, allowedSans, validateNote, segments, templateNote, nudgeText, uciToMove, isSacrifice, buildFacts, explain,
} from '../js/coach.js';
import { classifyMove } from '../js/review.js';

const AFTER_E4 = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1';

test('parseInfo reads multipv, score and pv', () => {
  const a = parseInfo('info depth 12 seldepth 18 multipv 2 score cp -35 nodes 1000 nps 9 time 5 pv e7e5 g1f3 b8c6');
  assert.deepEqual(a, { depth: 12, multipv: 2, cp: -35, mate: null, pv: ['e7e5', 'g1f3', 'b8c6'] });
  const m = parseInfo('info depth 9 multipv 1 score mate 3 pv d1h5');
  assert.equal(m.mate, 3);
  assert.equal(parseInfo('info depth 9 multipv 1 score cp 12 lowerbound pv d1h5'), null);
  assert.equal(parseInfo('info string NNUE evaluation using nn.bin'), null);
});

test('pvToSan walks a variation and stops at an illegal move', () => {
  assert.deepEqual(pvToSan(START, ['e2e4', 'e7e5', 'g1f3']), ['e4', 'e5', 'Nf3']);
  assert.deepEqual(pvToSan(START, ['e2e4', 'e2e4', 'g1f3']), ['e4']);
});

test('uciToMove handles promotion', () => {
  const pos = parseFen('8/P7/8/8/8/8/8/k6K w - - 0 1');
  assert.ok(uciToMove(pos, 'a7a8q'));
  assert.equal(uciToMove(pos, 'a7a8'), null);
});

function facts() {
  const before = [
    { multipv: 1, depth: 14, cp: 35, mate: null, pv: ['e7e5', 'g1f3', 'b8c6'] },
    { multipv: 2, depth: 14, cp: 20, mate: null, pv: ['c7c5', 'g1f3'] },
  ];
  const after = [{ multipv: 1, depth: 13, cp: -10, mate: null, pv: ['g1f3', 'b8c6'] }];
  const verdict = classifyMove({ before, after, playedUci: 'a7a6', levelId: 'c' });
  return buildFacts({ fenBefore: AFTER_E4, playedUci: 'a7a6', before, after, verdict, levelId: 'c', season: 'winter', human: 'b', ply: 1 });
}

test('facts contain only verified moves', () => {
  const f = facts();
  assert.equal(f.played.san, 'a6');
  assert.equal(f.engine_best.san, 'e5');
  assert.deepEqual(f.engine_lines[0].line, ['e5', 'Nf3', 'Nc6']);
  const allowed = allowedSans(f);
  assert.ok(allowed.has('Nf3'));
  assert.ok(allowed.has('Nc6'));
});

test('validation rejects hallucinated moves and accepts verified ones', () => {
  const allowed = allowedSans(facts());
  assert.equal(validateNote({ headline: 'x', explanation: 'Try [[e5]] then [[Nf3]].', mentioned_moves: ['e5'] }, allowed).ok, true);
  assert.equal(validateNote({ headline: 'x', explanation: 'Try [[Qh4]].', mentioned_moves: [] }, allowed).ok, false); // illegal here
  assert.equal(validateNote({ headline: 'x', explanation: 'Better was Bb5 and then it wins.' }, allowed).ok, false); // unmarked, not in lines
  assert.equal(validateNote({ headline: 'x', explanation: 'Control the centre on e5 and d4.' }, allowed).ok, true); // squares are fine
  assert.equal(validateNote({ headline: 'x', explanation: 'ok', mentioned_moves: ['Zz9'] }, allowed).ok, false);
});

test('segments split markers for clickable moves', () => {
  assert.deepEqual(segments('Play [[Nf3]] now'), [{ text: 'Play ' }, { san: 'Nf3' }, { text: ' now' }]);
});

test('template and nudge work without a model', () => {
  const f = facts();
  const t = templateNote(f);
  assert.ok(t.headline.length > 0);
  assert.equal(validateNote(t, allowedSans(f)).ok, true);
  assert.ok(nudgeText(f).length > 10);
});

test('explain falls back to the template when Grok names an illegal move', async () => {
  const f = facts();
  const bad = async () => ({ ok: true, json: async () => ({ data: { headline: 'h', explanation: 'Play [[Qh4]]!', idea: '', mentioned_moves: ['Qh4'] } }) });
  const out = await explain('move', f, { fetchImpl: bad });
  assert.equal(out.source, 'template');
  const f2 = { ...f, position_before: { ...f.position_before, fen: f.position_before.fen + ' ' } }; // new cache key
  const good = async () => ({ ok: true, json: async () => ({ data: { headline: 'h', explanation: 'Prefer [[e5]].', idea: '', mentioned_moves: ['e5'] } }) });
  const out2 = await explain('move', f2, { fetchImpl: good });
  assert.equal(out2.source, 'grok');
  const down = async () => { throw new Error('offline'); };
  const f3 = { ...f, played: { ...f.played, uci: 'zzzz' } };
  assert.equal((await explain('move', f3, { fetchImpl: down })).source, 'template');
});

test('sacrifice heuristic: a queen to an attacked square', () => {
  const pos = parseFen('4k3/8/8/3p4/8/8/8/3QK3 w - - 0 1'); // Qd1xd5?? no: Qd1-h5 safe; Qd1xd5 is attacked by nothing.
  const move = legalMoves(pos).find((m) => m.from === parseSquare('d1') && m.to === parseSquare('d5'));
  assert.equal(isSacrifice(pos, move), false);
  const pos2 = parseFen('4k3/8/2p5/8/8/8/8/3QK3 w - - 0 1');
  const m2 = legalMoves(pos2).find((m) => m.from === parseSquare('d1') && m.to === parseSquare('d5'));
  assert.equal(isSacrifice(pos2, m2), true); // c6 pawn attacks d5
});

test('recap validation only allows key-moment moves', async () => {
  const { buildRecapFacts, allowedRecapSans, validateRecap } = await import('../js/coach.js');
  const rows = [{ ply: 5, color: 'b', san: 'Nf6', kind: 'blunder', loss: 53, bestUci: 'c6d4', fenBefore: 'r1bqkbnr/pppp1ppp/2n5/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR b KQkq - 3 3' }];
  const summary = { w: { accuracy: 90, counts: {} }, b: { accuracy: 50, counts: { blunder: 1 } }, key: [rows[0]] };
  const facts = buildRecapFacts({ rows, summary, over: 'mate', levelId: 'c', human: 'b' });
  assert.equal(facts.key_moments[0].engine_best_san, 'Nd4');
  const allowed = allowedRecapSans(facts);
  const good = { summary: 'Watch for [[Nd4]].', did_well: 'x', practise: [], key_moment_notes: [{ ply: 5, note: 'Instead of [[Nf6]]' }], next_step: 'y', mentioned_moves: ['Nd4', 'Nf6'] };
  assert.equal(validateRecap(good, allowed).ok, true);
  assert.equal(validateRecap({ ...good, summary: 'Try [[Qxf7]].' }, allowed).ok, false);
});
