import test from 'node:test';
import assert from 'node:assert/strict';
import {
  winPercent, lineCp, evalText, classifyMove, cutsFor, moveAccuracy, summarize,
} from '../js/review.js';

const line = (cp, uci, extra = {}) => ({ multipv: 1, depth: 14, cp, mate: null, pv: [uci], ...extra });

test('win percent matches the Lichess curve', () => {
  assert.equal(Math.round(winPercent(0)), 50);
  assert.ok(Math.abs(winPercent(900) - 96.5) < 0.2); // Lichess blog example: +9.0 -> 96.5%
  assert.ok(Math.abs(winPercent(500) - 86.3) < 0.2); // +5.0 -> 86.3%
  assert.ok(Math.abs(winPercent(200) - 67.6) < 0.2); // +2.0 -> 67.6%
});

test('mate scores sort above any centipawn score', () => {
  assert.ok(lineCp({ mate: 1 }) > lineCp({ mate: 5 }));
  assert.ok(lineCp({ mate: 5 }) > 9000);
  assert.ok(lineCp({ mate: -1 }) < lineCp({ mate: -5 }));
});

test('eval text is shown from White point of view', () => {
  assert.equal(evalText(line(42, 'e2e4'), 'w'), '+0.4');
  assert.equal(evalText(line(42, 'e7e5'), 'b'), '-0.4');
  assert.equal(evalText({ mate: 3, pv: ['a'] }, 'w'), 'M3');
  assert.equal(evalText({ mate: 2, pv: ['a'] }, 'b'), '-M2');
});

test('same centipawn loss is judged by the drop in winning chances', () => {
  // +5.0 -> +2.0 is a blunder; +11.0 -> +8.0 is nothing. (Lichess blog examples.)
  const blunder = classifyMove({ before: [line(500, 'a2a3')], after: [line(-200, 'a7a6')], playedUci: 'b2b3', levelId: 'a' });
  assert.equal(blunder.kind, 'blunder');
  const fine = classifyMove({ before: [line(1100, 'a2a3')], after: [line(-800, 'a7a6')], playedUci: 'b2b3', levelId: 'a' });
  assert.ok(['good', 'excellent', 'best'].includes(fine.kind), fine.kind);
});

test('beginners get wider cut-offs than senior masters', () => {
  assert.ok(cutsFor('e').blunder > cutsFor('s').blunder);
  const args = { before: [line(100, 'a2a3')], after: [line(30, 'a7a6')], playedUci: 'b2b3' }; // +1.0 -> -0.3: about 14.6 win points
  assert.equal(classifyMove({ ...args, levelId: 'e' }).kind, 'inaccuracy');
  assert.equal(classifyMove({ ...args, levelId: 's' }).kind, 'blunder');
});

test('best move and only move', () => {
  const only = classifyMove({
    before: [line(300, 'g1f3'), { ...line(-400, 'a2a3'), multipv: 2 }],
    after: [line(-300, 'a7a6')], playedUci: 'g1f3',
  });
  assert.equal(only.kind, 'great');
  assert.equal(only.onlyMove, true);
  const plain = classifyMove({ before: [line(30, 'g1f3'), { ...line(20, 'e2e4'), multipv: 2 }], after: [line(-30, 'a7a6')], playedUci: 'g1f3' });
  assert.equal(plain.kind, 'best');
});

test('a played move that is a lower multipv line is compared at equal depth', () => {
  const r = classifyMove({ before: [line(100, 'e2e4'), { ...line(55, 'd2d4'), multipv: 2 }], after: [], playedUci: 'd2d4' });
  assert.equal(r.kind, 'good');
  assert.ok(r.loss > 0);
});

test('missed chance after an opponent error', () => {
  const r = classifyMove({
    before: [line(400, 'd1h5')], after: [line(-150, 'a7a6')], playedUci: 'a2a3', levelId: 'c', opponentLoss: 20,
  });
  assert.equal(r.kind, 'miss');
});

test('brilliant needs a sacrifice that still works', () => {
  const r = classifyMove({ before: [line(60, 'd1h5')], after: [line(-55, 'a7a6')], playedUci: 'd1h5', sacrifice: true });
  assert.equal(r.kind, 'brilliant');
  const already = classifyMove({ before: [line(1500, 'd1h5')], after: [line(-1500, 'a7a6')], playedUci: 'd1h5', sacrifice: true });
  assert.notEqual(already.kind, 'brilliant');
});

test('accuracy and summary', () => {
  assert.equal(Math.round(moveAccuracy(50, 50)), 100);
  assert.ok(moveAccuracy(80, 30) < 25);
  const rows = [
    { ply: 0, color: 'w', kind: 'best', loss: 0, bestWin: 50, playedWin: 50 },
    { ply: 1, color: 'b', kind: 'blunder', loss: 30, bestWin: 50, playedWin: 20 },
    { ply: 2, color: 'w', kind: 'great', loss: 0, bestWin: 80, playedWin: 80 },
  ];
  const s = summarize(rows);
  assert.equal(s.w.counts.best, 1);
  assert.equal(s.b.counts.blunder, 1);
  assert.equal(s.key.length, 2);
  assert.ok(s.w.accuracy > s.b.accuracy);
});
