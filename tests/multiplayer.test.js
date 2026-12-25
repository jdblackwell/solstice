import test from 'node:test';
import assert from 'node:assert/strict';
import { parseFen, parseSquare } from '../js/chess.js';
import {
  IDLE_TTL_MS,
  generateRoomCode,
  isValidRoomCode,
  isAllowedOrigin,
  hasInsufficientMatingMaterial,
  MAX_NAME_LENGTH,
  sanitizePlayerName,
  createRoom,
  setPlayerName,
  claimSeat,
  applyMove,
  checkTimeout,
  liveClocks,
  resignGame,
  offerDraw,
  respondDraw,
  requestRematch,
  nextAlarmAt,
  publicSnapshot,
} from '../worker/src/room-logic.js';

function mv(uci) {
  return {
    from: parseSquare(uci.slice(0, 2)),
    to: parseSquare(uci.slice(2, 4)),
    promo: uci[4] || null,
  };
}

test('room code generation and origin allowlist', () => {
  const code = generateRoomCode();
  assert.equal(isValidRoomCode(code), true);
  assert.equal(code.length, 8);

  assert.equal(isAllowedOrigin('https://solstice-chess.pages.dev'), true);
  assert.equal(isAllowedOrigin('https://feat-online-multiplayer.solstice-chess.pages.dev'), true);
  assert.equal(isAllowedOrigin('http://localhost:8734'), true);
  assert.equal(isAllowedOrigin('http://127.0.0.1:8080'), true);
  assert.equal(isAllowedOrigin('https://evil.example.com'), false);
  assert.equal(isAllowedOrigin('https://solstice-chess.pages.dev.evil.com'), false);
  assert.equal(isAllowedOrigin(''), false);
});

test('seat claiming, rejoin by token, and room full for 3rd visitor', () => {
  const t0 = 1_000_000;
  const { room, seat, token } = createRoom({ code: 'ABCD2345', color: 'w', timeControl: '5+3', now: t0 });
  assert.equal(seat, 'w');
  assert.equal(room.status, 'waiting');

  // Rejoin creator
  const r1 = claimSeat(room, token, t0 + 500);
  assert.equal(r1.seat, 'w');
  assert.equal(r1.rejoined, true);
  assert.equal(room.status, 'waiting');

  // Friend joins
  const r2 = claimSeat(room, '', t0 + 1000);
  assert.equal(r2.seat, 'b');
  assert.equal(r2.rejoined, false);
  assert.equal(room.status, 'playing');

  // Third visitor rejected
  const r3 = claimSeat(room, '', t0 + 1500);
  assert.equal(r3.error, 'room_full');

  // Friend rejoins with token
  const r4 = claimSeat(room, r2.token, t0 + 2000);
  assert.equal(r4.seat, 'b');
  assert.equal(r4.rejoined, true);
});

test('move validation, turn order, and Scholar mate', () => {
  const t0 = 1_000_000;
  const { room } = createRoom({ code: 'ABCD2345', color: 'w', timeControl: 'none', now: t0 });
  claimSeat(room, '', t0);

  // Black cannot move first
  assert.equal(applyMove(room, 'b', mv('e7e5'), t0 + 100).error, 'not_your_turn');
  // Illegal white move
  assert.equal(applyMove(room, 'w', mv('e2e5'), t0 + 100).error, 'illegal_move');

  // Scholar's mate: 1. e4 e5 2. Bc4 Nc6 3. Qh5 Nf6 4. Qxf7#
  assert.equal(applyMove(room, 'w', mv('e2e4'), t0 + 100).ok, true);
  assert.equal(applyMove(room, 'b', mv('e7e5'), t0 + 200).ok, true);
  assert.equal(applyMove(room, 'w', mv('f1c4'), t0 + 300).ok, true);
  assert.equal(applyMove(room, 'b', mv('b8c6'), t0 + 400).ok, true);
  assert.equal(applyMove(room, 'w', mv('d1h5'), t0 + 500).ok, true);
  assert.equal(applyMove(room, 'b', mv('g8f6'), t0 + 600).ok, true);
  assert.equal(applyMove(room, 'w', mv('h5f7'), t0 + 700).ok, true);

  assert.equal(room.status, 'finished');
  assert.deepEqual(room.over, { kind: 'mate', winner: 'w' });
});

test('server-authoritative clocks with increment and flag timeout', () => {
  const t0 = 1_000_000;
  const { room } = createRoom({ code: 'ABCD2345', color: 'w', timeControl: '3+2', now: t0 });
  claimSeat(room, '', t0);

  // Ply 0: clocks not running yet
  assert.equal(room.clocks.running, null);
  assert.equal(applyMove(room, 'w', mv('e2e4'), t0 + 5_000).ok, true);
  assert.equal(room.clocks.w, 180_000);
  assert.equal(room.clocks.running, 'b');

  // Black takes 10s -> 180s - 10s + 2s = 172s
  assert.equal(applyMove(room, 'b', mv('e7e5'), t0 + 15_000).ok, true);
  assert.equal(room.clocks.b, 172_000);
  assert.equal(room.clocks.running, 'w');

  // Live clock check after 5s
  const live = liveClocks(room, t0 + 20_000);
  assert.equal(live.w, 175_000);
  assert.equal(live.b, 172_000);
  assert.equal(live.running, 'w');

  // Alarm should be scheduled at flag deadline
  const alarm = nextAlarmAt(room, t0 + 20_000);
  assert.equal(alarm, t0 + 15_000 + 180_000);

  // Flag White after 180s
  assert.equal(checkTimeout(room, t0 + 15_000 + 180_000), true);
  assert.equal(room.status, 'finished');
  assert.deepEqual(room.over, { kind: 'timeout', winner: 'b' });
  assert.equal(room.clocks.w, 0);

  // Next alarm after game end is 24h idle TTL
  const idleAlarm = nextAlarmAt(room, t0 + 195_000);
  assert.equal(idleAlarm, t0 + 195_000 + IDLE_TTL_MS);
});

test('timeout vs insufficient mating material results in a draw', () => {
  assert.equal(hasInsufficientMatingMaterial(parseFen('4k3/8/8/8/8/8/8/4K3 w - - 0 1'), 'w'), true);
  assert.equal(hasInsufficientMatingMaterial(parseFen('4k3/8/8/8/8/8/4N3/4K3 w - - 0 1'), 'w'), true);
  assert.equal(hasInsufficientMatingMaterial(parseFen('4k3/8/8/8/8/8/4B3/4K3 w - - 0 1'), 'w'), true);
  assert.equal(hasInsufficientMatingMaterial(parseFen('4k3/8/8/8/8/8/4P3/4K3 w - - 0 1'), 'w'), false);
  assert.equal(hasInsufficientMatingMaterial(parseFen('4k3/8/8/8/8/8/3NN3/4K3 w - - 0 1'), 'w'), false);
});

test('draw offers, decline, accept, and resign', () => {
  const t0 = 1_000_000;
  const { room } = createRoom({ code: 'ABCD2345', color: 'w', timeControl: '5+3', now: t0 });
  claimSeat(room, '', t0);

  assert.equal(offerDraw(room, 'w', t0 + 100).ok, true);
  assert.equal(room.drawOffer, 'w');

  // Proposer cannot accept own draw
  assert.equal(respondDraw(room, 'w', true, t0 + 200).error, 'no_offer');

  // Opponent declines
  assert.equal(respondDraw(room, 'b', false, t0 + 300).ok, true);
  assert.equal(room.drawOffer, null);
  assert.equal(room.status, 'playing');

  // Offer again and accept
  offerDraw(room, 'b', t0 + 400);
  const acc = respondDraw(room, 'w', true, t0 + 500);
  assert.equal(acc.ok, true);
  assert.equal(acc.accepted, true);
  assert.equal(room.status, 'finished');
  assert.deepEqual(room.over, { kind: 'agreement' });

  // Resign in a fresh game
  const { room: room2 } = createRoom({ code: 'WXYZ2345', color: 'w', timeControl: 'none', now: t0 });
  claimSeat(room2, '', t0);
  assert.equal(resignGame(room2, 'w', t0 + 100).ok, true);
  assert.deepEqual(room2.over, { kind: 'resign', winner: 'b' });
});

test('rematch requires both players and swaps colors', () => {
  const t0 = 1_000_000;
  const { room, token: creatorToken } = createRoom({ code: 'ABCD2345', color: 'w', timeControl: '3+2', now: t0 });
  const { token: friendToken } = claimSeat(room, '', t0);

  applyMove(room, 'w', mv('e2e4'), t0 + 100);
  resignGame(room, 'b', t0 + 200);
  assert.equal(room.status, 'finished');

  // One player requests rematch -> not started yet
  const r1 = requestRematch(room, 'w', t0 + 300);
  assert.equal(r1.ok, true);
  assert.equal(r1.started, false);
  assert.equal(room.rematch.w, true);
  assert.equal(room.rematch.b, false);

  // Second player accepts -> colors swap, moves reset, clocks reset
  const r2 = requestRematch(room, 'b', t0 + 400);
  assert.equal(r2.ok, true);
  assert.equal(r2.started, true);
  assert.equal(room.gameNumber, 2);
  assert.equal(room.status, 'playing');
  assert.equal(room.moves.length, 0);
  assert.equal(room.over, null);
  assert.equal(room.seats.w, friendToken);
  assert.equal(room.seats.b, creatorToken);
  assert.equal(room.clocks.w, 180_000);
  assert.equal(room.clocks.b, 180_000);

  // Public snapshot never leaks tokens
  const snap = publicSnapshot(room, 'w', { w: true, b: true }, t0 + 500);
  assert.equal('seats' in snap, false);
  assert.equal(snap.seat, 'w');
});

import { emptyJournal, remember, parseJournal, resultTitle, resultNote } from '../js/journal.js';

test('online journal entries preserve opponent, clock, and timeout/agreement outcomes', () => {
  let j = emptyJournal();
  j = remember(j, {
    id: 'mp-ABCD2345-g1',
    at: 1_700_000_000_000,
    moves: [mv('e2e4'), mv('e7e5')],
    human: 'w',
    level: null,
    online: { opponent: 'Friend', clock: '5+3' },
    over: { kind: 'timeout', winner: 'w' },
    season: 'winter',
  });
  j = remember(j, {
    id: 'mp-ABCD2345-g2',
    at: 1_700_000_005_000,
    moves: [mv('d2d4'), mv('d7d5')],
    human: 'b',
    level: null,
    online: { opponent: 'Friend', clock: null },
    over: { kind: 'agreement' },
    season: 'winter',
  });
  const parsed = parseJournal(JSON.stringify(j));
  assert.equal(parsed.games.length, 2);
  assert.deepEqual(parsed.games[0].online, { opponent: 'Friend', clock: null });
  assert.equal(resultTitle(parsed.games[0].over), 'Drawn');
  assert.equal(resultNote(parsed.games[0].over), 'Draw by agreement');
  assert.deepEqual(parsed.games[1].online, { opponent: 'Friend', clock: '5+3' });
  assert.equal(resultTitle(parsed.games[1].over), 'White wins');
  assert.equal(resultNote(parsed.games[1].over), 'Out of time');
});

test('player names are sanitized, capped at 24 chars, exposed in snapshot, and swapped on rematch', () => {
  assert.equal(sanitizePlayerName('  Java\t\nHax  '), 'Java Hax');
  assert.equal(sanitizePlayerName('A'.repeat(40)).length, MAX_NAME_LENGTH);
  assert.equal(sanitizePlayerName('\u0000\u0007  '), '');
  assert.equal(sanitizePlayerName(null), '');

  const t0 = 1_000_000;
  const { room } = createRoom({
    code: 'NAME2345',
    color: 'w',
    timeControl: '5+3',
    creatorName: '  Java\nBlackwell  ',
    now: t0,
  });
  claimSeat(room, '', t0 + 100);
  const res = setPlayerName(room, 'b', 'Voithos\u0007   Friend', t0 + 200);
  assert.equal(res.ok, true);
  assert.equal(res.changed, true);
  assert.equal(res.name, 'Voithos Friend');

  const snap1 = publicSnapshot(room, 'w', { w: true, b: true }, t0 + 300);
  assert.deepEqual(snap1.names, { w: 'Java Blackwell', b: 'Voithos Friend' });

  // Finish and rematch -> names swap with colors
  resignGame(room, 'w', t0 + 400);
  requestRematch(room, 'w', t0 + 500);
  requestRematch(room, 'b', t0 + 600);
  const snap2 = publicSnapshot(room, 'w', { w: true, b: true }, t0 + 700);
  assert.deepEqual(snap2.names, { w: 'Voithos Friend', b: 'Java Blackwell' });
});

test('applyMove deduplicates resent clientMoveId and rejects stale ply', () => {
  const t0 = 1_000_000;
  const { room } = createRoom({ code: 'IDEM2345', color: 'w', timeControl: 'none', now: t0 });
  claimSeat(room, '', t0);

  const first = applyMove(room, 'w', { ...mv('e2e4'), ply: 0, clientMoveId: 'm-1' }, t0 + 100);
  assert.equal(first.ok, true);
  assert.equal(room.moves.length, 1);

  // Resent after reconnect -> duplicate ok, no second move added
  const dup = applyMove(room, 'w', { ...mv('e2e4'), ply: 0, clientMoveId: 'm-1' }, t0 + 200);
  assert.equal(dup.ok, true);
  assert.equal(dup.duplicate, true);
  assert.equal(room.moves.length, 1);

  // Different clientMoveId with stale ply -> rejected as stale_state
  const stale = applyMove(room, 'b', { ...mv('e7e5'), ply: 0, clientMoveId: 'm-2' }, t0 + 300);
  assert.equal(stale.ok, false);
  assert.equal(stale.error, 'stale_state');
});
