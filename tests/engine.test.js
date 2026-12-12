import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { Engine } from '../js/engine.js';
import { AnalysisCache, reviewGame, positionsOf } from '../js/gamereview.js';
import { parseSquare } from '../js/chess.js';

// Real-engine test. Set SOLSTICE_SF_JS to a stockfish-19-lite-single.js from a scratch "npm i stockfish" folder
// (NOT the vendored copy: this repo's package.json says "type": "module", which Node would apply to the engine file).
const SF = process.env.SOLSTICE_SF_JS;
const skip = !SF && 'set SOLSTICE_SF_JS to run the real-engine test';

function nodeTransport(file) {
  const child = spawn(process.execPath, [file], { stdio: ['pipe', 'pipe', 'inherit'] });
  const t = { onLine: () => {}, post: (c) => child.stdin.write(c + '\n'), terminate: () => child.kill() };
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      t.onLine(buf.slice(0, i).trim());
      buf = buf.slice(i + 1);
    }
  });
  return t;
}

const mv = (s) => ({ from: parseSquare(s.slice(0, 2)), to: parseSquare(s.slice(2, 4)), promo: s[4] || null });

test('scholar-mate game: 3...Nf6?? is a blunder and 4.Qxf7# is mate', { skip, timeout: 120000 }, async () => {
  const engine = new Engine(nodeTransport(SF));
  const cache = new AnalysisCache(engine, { depth: 10, multipv: 3 });
  const moves = ['e2e4', 'e7e5', 'd1h5', 'b8c6', 'f1c4', 'g8f6', 'h5f7'].map(mv);
  const { rows, summary, over } = await reviewGame(cache, moves, { levelId: 'a' });
  engine.terminate();
  assert.equal(over, 'mate');
  assert.equal(rows.length, 7);
  assert.equal(rows[5].kind, 'blunder', JSON.stringify(rows.map((r) => [r.san, r.kind, Math.round(r.loss)])));
  assert.equal(rows[6].kind === 'best' || rows[6].kind === 'great', true);
  assert.ok(summary.b.accuracy < summary.w.accuracy);
  console.log(rows.map((r) => r.san + ':' + r.kind + ':' + Math.round(r.loss)).join('  '));
});

test('MultiPV returns distinct alternatives', { skip, timeout: 60000 }, async () => {
  const engine = new Engine(nodeTransport(SF));
  const r = await engine.analyze('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1', { depth: 8, multipv: 3 });
  engine.terminate();
  assert.equal(r.lines.length, 3);
  assert.equal(new Set(r.lines.map((l) => l.pv[0])).size, 3);
  assert.equal(positionsOf([]).fens.length, 1);
});
