import {
  START, parseFen, legalMoves, makeMove, outcome, positionKey,
} from '../../js/chess.js';

export const IDLE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
export const MAX_NAME_LENGTH = 24;

export const TIME_CONTROLS = {
  'none':  { id: 'none',  label: 'No clock', initialMs: 0,           incrementMs: 0 },
  '3+2':   { id: '3+2',   label: '3+2',      initialMs: 3 * 60_000,  incrementMs: 2_000 },
  '5+3':   { id: '5+3',   label: '5+3',      initialMs: 5 * 60_000,  incrementMs: 3_000 },
  '10+5':  { id: '10+5',  label: '10+5',     initialMs: 10 * 60_000, incrementMs: 5_000 },
  '15+10': { id: '15+10', label: '15+10',    initialMs: 15 * 60_000, incrementMs: 10_000 },
};

export const TEST_TIME_CONTROLS = {
  'test-3s': { id: 'test-3s', label: '3s test', initialMs: 3_000, incrementMs: 0 },
  'test-2s': { id: 'test-2s', label: '2s test', initialMs: 2_000, incrementMs: 0 },
};

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 8;

export function sanitizePlayerName(raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_NAME_LENGTH);
}

export function generateRoomCode() {
  const bytes = new Uint8Array(CODE_LENGTH);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < CODE_LENGTH; i++) {
    out += CODE_ALPHABET[bytes[i] & 31];
  }
  return out;
}

export function isValidRoomCode(code) {
  return typeof code === 'string' && /^[A-HJ-NP-Z2-9]{6,12}$/.test(code);
}

export function generateToken() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function isAllowedOrigin(origin) {
  if (!origin) return false;
  if (origin === 'https://solstice-chess.pages.dev') return true;
  if (/^https:\/\/[a-z0-9-]+\.solstice-chess\.pages\.dev$/i.test(origin)) return true;
  if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) return true;
  return false;
}

export function resolveTimeControl(id, allowTestClocks = false) {
  if (typeof id !== 'string') return TIME_CONTROLS['5+3'];
  if (Object.prototype.hasOwnProperty.call(TIME_CONTROLS, id)) {
    return TIME_CONTROLS[id];
  }
  if (allowTestClocks && Object.prototype.hasOwnProperty.call(TEST_TIME_CONTROLS, id)) {
    return TEST_TIME_CONTROLS[id];
  }
  return null;
}

export function hasInsufficientMatingMaterial(pos, color) {
  let minors = 0;
  for (let i = 0; i < 64; i++) {
    const p = pos.board[i];
    if (!p || p[0] !== color) continue;
    const type = p[1];
    if (type === 'k') continue;
    if (type === 'p' || type === 'r' || type === 'q') return false;
    minors += 1;
    if (minors > 1) return false;
  }
  return true;
}

export function replayMoves(moves) {
  const pos = parseFen(START);
  const keys = [positionKey(pos)];
  for (const m of moves) {
    const found = legalMoves(pos).find(
      (cand) => cand.from === m.from && cand.to === m.to && (cand.promo || null) === (m.promo || null),
    );
    if (!found) break;
    makeMove(pos, found);
    keys.push(positionKey(pos));
  }
  return { pos, keys };
}

export function createRoom({
  code,
  color = 'random',
  timeControl = '5+3',
  creatorName = '',
  now = Date.now(),
  allowTestClocks = false,
  randomBit = null,
}) {
  const tc = resolveTimeControl(timeControl, allowTestClocks);
  if (!tc) throw new Error('Invalid time control');

  let creatorColor;
  if (color === 'w' || color === 'b') {
    creatorColor = color;
  } else {
    const bit = randomBit != null
      ? (randomBit & 1)
      : (crypto.getRandomValues(new Uint8Array(1))[0] & 1);
    creatorColor = bit === 0 ? 'w' : 'b';
  }

  const creatorToken = generateToken();
  const seats = { w: null, b: null };
  seats[creatorColor] = creatorToken;

  const names = { w: '', b: '' };
  names[creatorColor] = sanitizePlayerName(creatorName);

  const room = {
    v: 1,
    code,
    createdAt: now,
    lastActivityAt: now,
    gameNumber: 1,
    status: 'waiting', // 'waiting' | 'playing' | 'finished'
    timeControl: { ...tc },
    seats,
    names,
    moves: [],
    recentMoveIds: [],
    over: null,
    drawOffer: null, // 'w' | 'b' | null
    rematch: { w: false, b: false },
    clocks: {
      w: tc.initialMs,
      b: tc.initialMs,
      running: null, // 'w' | 'b' | null
      lastTickAt: null,
    },
  };

  return { room, seat: creatorColor, token: creatorToken };
}

export function setPlayerName(room, seat, rawName, now = Date.now()) {
  if (seat !== 'w' && seat !== 'b') return { ok: false, changed: false, name: '' };
  if (!room.names || typeof room.names !== 'object') {
    room.names = { w: '', b: '' };
  }
  const clean = sanitizePlayerName(rawName);
  if (room.names[seat] === clean) {
    return { ok: true, changed: false, name: clean };
  }
  room.names[seat] = clean;
  room.lastActivityAt = now;
  return { ok: true, changed: true, name: clean };
}

export function seatForToken(room, token) {
  if (!token || typeof token !== 'string') return null;
  if (room.seats.w && room.seats.w === token) return 'w';
  if (room.seats.b && room.seats.b === token) return 'b';
  return null;
}

export function claimSeat(room, token, now = Date.now()) {
  const existing = seatForToken(room, token);
  if (existing) {
    room.lastActivityAt = now;
    return { seat: existing, token, rejoined: true };
  }
  const open = !room.seats.w ? 'w' : !room.seats.b ? 'b' : null;
  if (!open) {
    return { error: 'room_full' };
  }
  const nextToken = generateToken();
  room.seats[open] = nextToken;
  if (room.seats.w && room.seats.b && room.status === 'waiting') {
    room.status = 'playing';
  }
  room.lastActivityAt = now;
  return { seat: open, token: nextToken, rejoined: false };
}

export function liveClocks(room, now = Date.now()) {
  const w = room.clocks.w;
  const b = room.clocks.b;
  if (
    room.status !== 'playing' ||
    room.over ||
    !room.timeControl.initialMs ||
    !room.clocks.running ||
    room.clocks.lastTickAt == null
  ) {
    return { w, b, running: null };
  }
  const elapsed = Math.max(0, now - room.clocks.lastTickAt);
  if (room.clocks.running === 'w') {
    return { w: Math.max(0, w - elapsed), b, running: 'w' };
  }
  return { w, b: Math.max(0, b - elapsed), running: 'b' };
}

export function checkTimeout(room, now = Date.now()) {
  if (
    room.status !== 'playing' ||
    room.over ||
    !room.timeControl.initialMs ||
    !room.clocks.running ||
    room.clocks.lastTickAt == null
  ) {
    return false;
  }
  const running = room.clocks.running;
  const elapsed = Math.max(0, now - room.clocks.lastTickAt);
  const remaining = room.clocks[running] - elapsed;
  if (remaining > 0) return false;

  room.clocks[running] = 0;
  room.clocks.running = null;
  room.clocks.lastTickAt = now;

  const { pos } = replayMoves(room.moves);
  const winner = running === 'w' ? 'b' : 'w';
  room.over = hasInsufficientMatingMaterial(pos, winner)
    ? { kind: 'timeout_material' }
    : { kind: 'timeout', winner };
  room.status = 'finished';
  room.drawOffer = null;
  room.lastActivityAt = now;
  return true;
}

export function applyMove(room, seat, moveInput, now = Date.now()) {
  const clientMoveId = typeof moveInput?.clientMoveId === 'string' && moveInput.clientMoveId.length > 0
    ? moveInput.clientMoveId.slice(0, 64)
    : null;
  if (clientMoveId && Array.isArray(room.recentMoveIds) && room.recentMoveIds.includes(clientMoveId)) {
    return { ok: true, duplicate: true };
  }

  if (room.status !== 'playing' || room.over) {
    return { ok: false, error: 'not_playing' };
  }
  if (checkTimeout(room, now)) {
    return { ok: false, error: 'timeout', timedOut: true };
  }
  const from = moveInput?.from;
  const to = moveInput?.to;
  const promo = moveInput?.promo || null;
  if (!Number.isInteger(from) || !Number.isInteger(to)) {
    return { ok: false, error: 'invalid_move' };
  }
  if (typeof moveInput?.ply === 'number' && moveInput.ply !== room.moves.length) {
    return { ok: false, error: 'stale_state' };
  }

  const { pos, keys } = replayMoves(room.moves);
  if (pos.turn !== seat) {
    return { ok: false, error: 'not_your_turn' };
  }
  const legal = legalMoves(pos).find(
    (m) => m.from === from && m.to === to && (m.promo || null) === promo,
  );
  if (!legal) {
    return { ok: false, error: 'illegal_move' };
  }

  if (room.timeControl.initialMs > 0) {
    if (room.clocks.running === seat && room.clocks.lastTickAt != null) {
      const elapsed = Math.max(0, now - room.clocks.lastTickAt);
      const remaining = room.clocks[seat] - elapsed;
      if (remaining <= 0) {
        checkTimeout(room, now);
        return { ok: false, error: 'timeout', timedOut: true };
      }
      room.clocks[seat] = remaining + room.timeControl.incrementMs;
    }
  }

  makeMove(pos, legal);
  room.moves.push({ from: legal.from, to: legal.to, promo: legal.promo || null });
  if (clientMoveId) {
    if (!Array.isArray(room.recentMoveIds)) room.recentMoveIds = [];
    room.recentMoveIds.push(clientMoveId);
    if (room.recentMoveIds.length > 8) room.recentMoveIds.shift();
  }
  keys.push(positionKey(pos));
  room.drawOffer = null;
  room.lastActivityAt = now;

  const result = outcome(pos, keys);
  if (result) {
    room.over = result;
    room.status = 'finished';
    room.clocks.running = null;
    room.clocks.lastTickAt = now;
  } else if (room.timeControl.initialMs > 0) {
    room.clocks.running = pos.turn;
    room.clocks.lastTickAt = now;
  }

  return { ok: true };
}

export function resignGame(room, seat, now = Date.now()) {
  if (room.status !== 'playing' || room.over) {
    return { ok: false, error: 'not_playing' };
  }
  if (checkTimeout(room, now)) {
    return { ok: false, error: 'timeout', timedOut: true };
  }
  room.over = { kind: 'resign', winner: seat === 'w' ? 'b' : 'w' };
  room.status = 'finished';
  room.clocks.running = null;
  room.clocks.lastTickAt = now;
  room.drawOffer = null;
  room.lastActivityAt = now;
  return { ok: true };
}

export function offerDraw(room, seat, now = Date.now()) {
  if (room.status !== 'playing' || room.over) {
    return { ok: false, error: 'not_playing' };
  }
  if (checkTimeout(room, now)) {
    return { ok: false, error: 'timeout', timedOut: true };
  }
  if (room.drawOffer && room.drawOffer !== seat) {
    return respondDraw(room, seat, true, now);
  }
  room.drawOffer = seat;
  room.lastActivityAt = now;
  return { ok: true, accepted: false };
}

export function respondDraw(room, seat, accept, now = Date.now()) {
  if (room.status !== 'playing' || room.over) {
    return { ok: false, error: 'not_playing' };
  }
  if (!room.drawOffer || room.drawOffer === seat) {
    return { ok: false, error: 'no_offer' };
  }
  if (checkTimeout(room, now)) {
    return { ok: false, error: 'timeout', timedOut: true };
  }
  if (accept) {
    room.over = { kind: 'agreement' };
    room.status = 'finished';
    room.clocks.running = null;
    room.clocks.lastTickAt = now;
    room.drawOffer = null;
    room.lastActivityAt = now;
    return { ok: true, accepted: true };
  }
  room.drawOffer = null;
  room.lastActivityAt = now;
  return { ok: true, accepted: false };
}

export function requestRematch(room, seat, now = Date.now()) {
  if (room.status !== 'finished' || !room.seats.w || !room.seats.b) {
    return { ok: false, error: 'cannot_rematch' };
  }
  room.rematch[seat] = true;
  room.lastActivityAt = now;

  if (room.rematch.w && room.rematch.b) {
    const prevW = room.seats.w;
    room.seats.w = room.seats.b;
    room.seats.b = prevW;
    if (room.names && typeof room.names === 'object') {
      const prevNameW = room.names.w || '';
      room.names.w = room.names.b || '';
      room.names.b = prevNameW;
    }
    room.gameNumber += 1;
    room.status = 'playing';
    room.moves = [];
    room.recentMoveIds = [];
    room.over = null;
    room.drawOffer = null;
    room.rematch = { w: false, b: false };
    room.clocks = {
      w: room.timeControl.initialMs,
      b: room.timeControl.initialMs,
      running: null,
      lastTickAt: null,
    };
    return { ok: true, started: true };
  }

  return { ok: true, started: false };
}

export function nextAlarmAt(room, now = Date.now()) {
  const idleDeadline = room.lastActivityAt + IDLE_TTL_MS;
  if (
    room.status === 'playing' &&
    !room.over &&
    room.timeControl.initialMs > 0 &&
    room.clocks.running &&
    room.clocks.lastTickAt != null
  ) {
    const running = room.clocks.running;
    const flagDeadline = room.clocks.lastTickAt + room.clocks[running];
    return Math.min(idleDeadline, Math.max(now + 25, flagDeadline));
  }
  return Math.max(now + 1_000, idleDeadline);
}

export function publicSnapshot(room, seat, presence, now = Date.now()) {
  return {
    code: room.code,
    gameNumber: room.gameNumber,
    status: room.status,
    seat,
    timeControl: room.timeControl,
    names: {
      w: room.names?.w || '',
      b: room.names?.b || '',
    },
    moves: room.moves,
    over: room.over,
    drawOffer: room.drawOffer,
    rematch: { ...room.rematch },
    clocks: liveClocks(room, now),
    presence: { w: !!presence.w, b: !!presence.b },
    seatsFilled: { w: !!room.seats.w, b: !!room.seats.b },
    serverNow: now,
  };
}
