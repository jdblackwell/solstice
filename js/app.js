import {
  START, parseFen, fen, legalMoves, makeMove, san, inCheck, kingSquare, immobileReason,
  outcome, positionKey, squareName,
} from './chess.js';
import { chooseMove, LEVELS, levelById } from './ai.js';
import { readHintsSetting, writeHintsSetting, illegalHintsEnabled } from './hints.js';
import { pieceMarkup } from './pieces.js';
import { createFollow } from './follow.js';
import {
  parseJournal, remember, forget, resultTitle, resultNote,
} from './journal.js';
import { createAmbient } from './ambient.js';
import {
  createOnlineRoom, connectRoom, shareUrlForRoom, formatClock,
  storedPlayerName, savePlayerName,
} from './multiplayer.js';

const SEASONS = {
  spring: { name: 'Spring', verse: 'Blossom on the stone, and the game begins again.' },
  summer: { name: 'Summer', verse: 'The day is long, and the board is warm.' },
  autumn: { name: 'Autumn', verse: 'The leaves are deciding. So are you.' },
  winter: { name: 'Winter', verse: 'Quiet pieces, and snow at the glass.' },
};
const NAMES = { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king' };
const WORTH = { q: 9, r: 5, b: 3, n: 3, p: 1 };
const ORDER = { q: 0, r: 1, b: 2, n: 3, p: 4 };
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

const $ = (id) => document.getElementById(id);
const board = $('board');
const ranksEl = $('ranks');
const filesEl = $('files');
const capsTop = $('caps-top');
const capsBottom = $('caps-bottom');
const artA = $('art-a');
const artB = $('art-b');
const canvas = $('particles');
const paint = canvas.getContext('2d');

const JOURNAL_KEY = 'solstice-journal';
const REPLAY_MS = 680;

const state = {
  id: null,
  moves: [],
  human: null,
  flipped: false,
  season: 'auto',
  sound: true,
  ambient: true,
  ambientVolume: 0.28,
  ambientMode: 'isochronic',
  ambientBeat: 'calm',
  level: 'c',
  over: null,
  selected: null,
  cursor: 12,
};

let live = null;
let review = null;
let playing = false;
let replayTimer = 0;
let persistNewId = false;
let token = 0;
let thinking = false;
let drag = null;
let pending = null;
let keyboard = false;
let resignTimer = 0;
let shownArt = 'a';
let previewSeason = null;
const pieceEls = new Map();
const squares = [];
let placed = new Map();
let bits = [];
let audioCtx = null;
let userGestured = false;
let online = null;
let hintsSetting = readHintsSetting(localStorage);
let mpNoticeTimer = 0;
let clockTimer = 0;
let friendChoice = { color: 'random', clock: '5+3' };

function seasonOf(date) {
  const month = date.getMonth();
  if (month >= 2 && month <= 4) return 'spring';
  if (month >= 5 && month <= 7) return 'summer';
  if (month >= 8 && month <= 10) return 'autumn';
  return 'winter';
}

function visibleSeason() {
  if (previewSeason) return previewSeason;
  if (state.season && state.season !== 'auto') return state.season;
  return seasonOf(new Date());
}

function screenOf(sq, flipped) {
  let file = sq & 7;
  let rank = sq >> 3;
  if (flipped) {
    file = 7 - file;
    rank = 7 - rank;
  }
  return { col: file, row: 7 - rank };
}

function squareFromScreen(col, row, flipped) {
  const rankPrime = 7 - row;
  const rank = flipped ? 7 - rankPrime : rankPrime;
  const file = flipped ? 7 - col : col;
  return (rank << 3) + file;
}

function freshRoster() {
  const pieces = [];
  const back = ['r', 'n', 'b', 'q', 'k', 'b', 'n', 'r'];
  back.forEach((type, i) => {
    pieces.push({ id: `w${type}${i}`, color: 'w', type, sq: i, captured: false });
    pieces.push({ id: `b${type}${i}`, color: 'b', type, sq: 56 + i, captured: false });
  });
  for (let i = 0; i < 8; i++) {
    pieces.push({ id: `wp${i}`, color: 'w', type: 'p', sq: 8 + i, captured: false });
    pieces.push({ id: `bp${i}`, color: 'b', type: 'p', sq: 48 + i, captured: false });
  }
  return pieces;
}

function applyRoster(roster, pos, move) {
  const piece = pos.board[move.from];
  let capSq = null;
  if (pos.board[move.to]) capSq = move.to;
  else if (piece[1] === 'p' && pos.ep === move.to && (move.from & 7) !== (move.to & 7)) {
    capSq = piece[0] === 'w' ? move.to - 8 : move.to + 8;
  }
  if (capSq != null) {
    const victim = roster.find((p) => !p.captured && p.sq === capSq);
    if (victim) {
      victim.captured = true;
      victim.sq = -1;
    }
  }
  const mover = roster.find((p) => !p.captured && p.sq === move.from);
  mover.sq = move.to;
  if (move.promo) mover.type = move.promo;
  if (piece[1] === 'k' && Math.abs((move.to & 7) - (move.from & 7)) === 2) {
    const base = move.from & ~7;
    const kingside = (move.to & 7) === 6;
    const rook = roster.find((p) => !p.captured && p.sq === base + (kingside ? 7 : 0));
    rook.sq = base + (kingside ? 5 : 3);
  }
}

function derive(moves) {
  const pos = parseFen(START);
  const roster = freshRoster();
  const sans = [];
  const keys = [positionKey(pos)];
  for (const move of moves) {
    const full = legalMoves(pos).find((m) => m.from === move.from && m.to === move.to && (m.promo || null) === (move.promo || null));
    if (!full) break;
    sans.push(san(pos, full));
    applyRoster(roster, pos, full);
    makeMove(pos, full);
    keys.push(positionKey(pos));
  }
  const over = outcome(pos, keys);
  return { pos, roster, sans, over, movesNow: over ? [] : legalMoves(pos) };
}

function myTurn() {
  if (review || !live || thinking || pending) return false;
  if (online) {
    return !!(!online.fatal && !online.replaced && online.status === 'playing' && !online.over && online.seat && live.pos.turn === online.seat);
  }
  if (state.over || live.over) return false;
  if (state.human && live.pos.turn !== state.human) return false;
  return true;
}

function newId() {
  return crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function viewMoves() {
  if (review) return review.moves.slice(0, review.ply);
  if (online) return online.moves;
  return state.moves;
}

function sideName(color) {
  return color === 'w' ? 'White' : 'Black';
}

function load() {
  const query = new URLSearchParams(location.search).get('season');
  if (SEASONS[query]) previewSeason = query;
  state.id = newId();
  try {
    const data = JSON.parse(localStorage.getItem('solstice') || 'null');
    if (!data || data.v !== 1) return;
    if (typeof data.id === 'string' && data.id) state.id = data.id;
    else persistNewId = true;
    if (data.human === 'w' || data.human === 'b') state.human = data.human;
    state.flipped = !!data.flipped;
    state.sound = data.sound !== false;
    state.ambient = data.ambient !== false;
    if (typeof data.ambientVolume === 'number' && Number.isFinite(data.ambientVolume)) {
      state.ambientVolume = Math.max(0, Math.min(1, data.ambientVolume));
    }
    if (data.ambientMode === 'binaural' || data.ambientMode === 'isochronic') {
      state.ambientMode = data.ambientMode;
    }
    if (data.ambientBeat === 'calm' || data.ambientBeat === 'alert') {
      state.ambientBeat = data.ambientBeat;
    }
    if (['auto', 'spring', 'summer', 'autumn', 'winter'].includes(data.season)) state.season = data.season;
    if (LEVELS.some((level) => level.id === data.level)) state.level = data.level;
    else if ((data.moves && data.moves.length) || data.human) state.level = 'x';
    if (data.over && data.over.kind === 'resign') state.over = data.over;
    const trial = [];
    const pos = parseFen(START);
    for (const move of data.moves || []) {
      const found = legalMoves(pos).find((m) => m.from === move.from && m.to === move.to && (m.promo || null) === (move.promo || null));
      if (!found) break;
      makeMove(pos, found);
      trial.push({ from: move.from, to: move.to, promo: move.promo || null });
    }
    state.moves = trial;
  } catch {
    /* a fresh board */
  }
}

function save() {
  localStorage.setItem('solstice', JSON.stringify({
    v: 1,
    id: state.id,
    moves: state.moves,
    human: state.human,
    flipped: state.flipped,
    season: state.season,
    sound: state.sound,
    ambient: state.ambient,
    ambientVolume: state.ambientVolume,
    ambientMode: state.ambientMode,
    ambientBeat: state.ambientBeat,
    level: state.level,
    over: state.over,
  }));
}

function place(el, sq, animate) {
  const { col, row } = screenOf(sq, state.flipped);
  const size = board.clientWidth / 8;
  const next = `translate(${Math.round(col * size)}px, ${Math.round(row * size)}px)`;
  el.dataset.sq = String(sq);
  if (!animate) {
    el.style.transition = 'none';
    el.style.transform = next;
    el.getBoundingClientRect();
    el.style.transition = '';
    return;
  }
  el.style.transition = 'transform .22s cubic-bezier(.2,.75,.2,1)';
  requestAnimationFrame(() => {
    el.style.transform = next;
  });
}

function layoutSquares() {
  for (let sq = 0; sq < 64; sq++) {
    const { col, row } = screenOf(sq, state.flipped);
    squares[sq].style.setProperty('--c', String(col));
    squares[sq].style.setProperty('--r', String(row));
  }
}

function pieceElAt(sq) {
  if (!live) return null;
  const piece = live.roster.find((p) => !p.captured && p.sq === sq);
  return piece ? pieceEls.get(piece.id) : null;
}

function syncPieces(roster, animate) {
  for (let sq = 0; sq < 64; sq++) squares[sq].classList.remove('mine');
  for (const piece of roster) {
    const el = pieceEls.get(piece.id);
    const kind = piece.color + piece.type;
    if (el.dataset.kind !== kind) {
      el.dataset.kind = kind;
      el.innerHTML = pieceMarkup(piece.color, piece.type);
    }
    const prev = placed.get(piece.id);
    const isMine = !piece.captured && myTurn() && piece.color === live.pos.turn;
    el.classList.toggle('mine', isMine);
    if (isMine && squares[piece.sq]) squares[piece.sq].classList.add('mine');
    if (piece.captured) {
      if (animate && prev && !prev.captured) el.classList.add('taking');
      el.classList.add('in-tray');
      el.classList.remove('dragging');
      el.dataset.sq = '';
      if (!el.classList.contains('taking')) el.style.transform = '';
      continue;
    }
    el.classList.remove('in-tray', 'taking');
    if (el.parentElement !== board) board.appendChild(el);
    const glide = !!(animate && prev && !prev.captured && prev.sq !== piece.sq);
    place(el, piece.sq, glide);
  }
  placed = new Map(roster.map((piece) => [piece.id, { sq: piece.sq, captured: piece.captured }]));
}

function paintTrays(roster) {
  const topColor = state.flipped ? 'w' : 'b';
  const captured = roster.filter((piece) => piece.captured).sort((a, b) => ORDER[a.type] - ORDER[b.type]);
  const into = (container, color) => {
    const held = captured.filter((piece) => piece.color !== color && !pieceEls.get(piece.id).classList.contains('taking'));
    container.replaceChildren(...held.map((piece) => pieceEls.get(piece.id)));
  };
  into(capsTop, topColor);
  into(capsBottom, topColor === 'w' ? 'b' : 'w');
  const score = (color) => captured.filter((piece) => piece.color !== color).reduce((sum, piece) => sum + WORTH[piece.type], 0);
  const top = score(topColor);
  const bottom = score(topColor === 'w' ? 'b' : 'w');
  $('diff-top').textContent = top > bottom ? `+${top - bottom}` : '';
  $('diff-bottom').textContent = bottom > top ? `+${bottom - top}` : '';
}

function paintEdges() {
  const rankNums = state.flipped ? [1, 2, 3, 4, 5, 6, 7, 8] : [8, 7, 6, 5, 4, 3, 2, 1];
  const fileChars = state.flipped ? 'hgfedcba' : 'abcdefgh';
  ranksEl.replaceChildren(...rankNums.map((n) => {
    const span = document.createElement('span');
    span.textContent = String(n);
    return span;
  }));
  filesEl.replaceChildren(...[...fileChars].map((ch) => {
    const span = document.createElement('span');
    span.textContent = ch;
    return span;
  }));
}

function paintMarks() {
  const moves = viewMoves();
  const last = moves[moves.length - 1];
  const king = live && inCheck(live.pos, live.pos.turn) ? kingSquare(live.pos, live.pos.turn) : -1;
  for (let sq = 0; sq < 64; sq++) {
    const el = squares[sq];
    el.classList.remove('last', 'check', 'selected', 'hint', 'capture', 'cursor-on', 'hover');
    const piece = live.pos.board[sq];
    const name = piece
      ? `${squareName(sq)}, ${piece[0] === 'w' ? 'white' : 'black'} ${NAMES[piece[1]]}`
      : squareName(sq);
    el.setAttribute('aria-label', name);
    if (last && (sq === last.from || sq === last.to)) el.classList.add('last');
    if (sq === king) el.classList.add('check');
    if (sq === state.selected) el.classList.add('selected');
    if (keyboard && sq === state.cursor) el.classList.add('cursor-on');
  }
  if (state.selected != null) {
    for (const move of live.movesNow) {
      if (move.from !== state.selected) continue;
      const el = squares[move.to];
      el.classList.add('hint');
      const pawn = live.pos.board[move.from][1] === 'p';
      if (live.pos.board[move.to] || (pawn && move.to === live.pos.ep)) el.classList.add('capture');
    }
  }
}

function paintMoves(sans) {
  const list = $('moves');
  const empty = $('empty');
  list.replaceChildren();
  const played = review ? review.ply : sans.length;
  empty.hidden = sans.length > 0;
  if (!sans.length) {
    if (online && !review) {
      if (online.status === 'waiting') {
        empty.textContent = 'Waiting for your friend to join.';
      } else if (online.seat && live.pos.turn !== online.seat) {
        empty.textContent = 'Waiting for White\u2019s first move.';
      } else {
        empty.textContent = 'The first move is yours.';
      }
    } else {
      empty.textContent = state.human && live.pos.turn !== state.human
        ? 'The first move is coming.'
        : 'The first move is yours.';
    }
    return;
  }
  for (let i = 0; i < sans.length; i += 2) {
    const row = document.createElement('li');
    const num = document.createElement('span');
    num.className = 'n';
    num.textContent = String(i / 2 + 1);
    row.append(num, plyCell(sans[i], i, played), plyCell(sans[i + 1] || '', i + 1, played));
    list.append(row);
  }
  const wrap = $('moves-wrap');
  const current = list.querySelector('.now');
  if (!current) {
    wrap.scrollTop = review ? 0 : wrap.scrollHeight;
    return;
  }
  const top = current.offsetTop - list.offsetTop;
  if (top < wrap.scrollTop) wrap.scrollTop = top;
  else if (top + current.offsetHeight > wrap.scrollTop + wrap.clientHeight) {
    wrap.scrollTop = top + current.offsetHeight - wrap.clientHeight;
  }
}

function plyCell(text, index, played) {
  if (!review || !text) {
    const span = document.createElement('span');
    span.textContent = text;
    if (text && index === played - 1) span.className = 'now';
    return span;
  }
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = text;
  button.className = index === played - 1 ? 'now' : index >= played ? 'ahead' : '';
  button.addEventListener('click', () => jumpReview(index + 1));
  return button;
}

function statusText(over) {
  if (over?.kind === 'resign') return `${sideName(over.winner)} wins. ${sideName(over.winner === 'w' ? 'b' : 'w')} resigns.`;
  if (over?.kind === 'mate') return `${sideName(over.winner)} wins by checkmate.`;
  if (over?.kind === 'timeout') return `${sideName(over.winner)} wins on time.`;
  if (over?.kind === 'stalemate') return 'Stalemate. The game is drawn.';
  if (over?.kind === 'fifty') return 'Drawn by the fifty-move rule.';
  if (over?.kind === 'repetition') return 'Drawn by threefold repetition.';
  if (over?.kind === 'material') return 'Drawn by insufficient material.';
  if (over?.kind === 'agreement') return 'Draw by agreement.';
  if (over?.kind === 'timeout_material') return 'Drawn — out of time with insufficient material.';
  return '';
}

function paintStatus() {
  const over = review
    ? (review.ply >= review.moves.length ? review.over : null)
    : online
      ? online.over
      : (state.over || live.over);
  let text = statusText(over);
  if (!review && online?.fatal) {
    text = online.fatalMessage || 'Unable to join room.';
  } else if (!review && online && online.status === 'waiting') {
    text = 'Waiting for your friend to join…';
  } else if (!text && review && review.ply === 0) text = 'The pieces are set.';
  else if (!text && thinking && !review) text = `${sideName(live.pos.turn)} is thinking…`;
  else if (!text && inCheck(live.pos, live.pos.turn)) text = `${sideName(live.pos.turn)} is in check.`;
  else if (!text) text = `${sideName(live.pos.turn)} to move.`;
  $('status').textContent = text;
  $('status').classList.toggle('check', !over && !online?.fatal && !!live && inCheck(live.pos, live.pos.turn));
  if (review) {
    const when = writtenOn(review.at);
    const who = review.online
      ? `Online vs ${review.online.opponent}${review.online.clock ? ` (${review.online.clock})` : ''}`
      : (review.human === 'w' || review.human === 'b'
        ? `against ${levelById(review.level).against}`
        : 'two players');
    $('sub').textContent = `Review · ${when} · ${who}`;
  } else if (online) {
    if (online.fatal) {
      $('sub').textContent = 'Leave this room to return to your local board.';
    } else {
      const you = online.seat === 'w' ? 'You have the white pieces' : online.seat === 'b' ? 'You have the black pieces' : 'Joining table';
      const tc = online.timeControl?.id && online.timeControl.id !== 'none' ? ` · ${online.timeControl.label}` : ' · No clock';
      $('sub').textContent = `${you} · Online vs ${onlineOpponentName()}${tc}`;
    }
  } else {
    const level = levelById(state.level);
    const you = state.human === 'w' ? 'You have the white pieces' : 'You have the black pieces';
    $('sub').textContent = !state.human
      ? 'Two players, one board.'
      : `${you}, against ${level.against}.`;
  }
  $('undo').hidden = !!review || !!online;
  $('undo').disabled = state.moves.length === 0;
  const onlinePlaying = !!(online && !online.fatal && online.status === 'playing' && !online.over);
  $('offer-draw').hidden = !!review || !onlinePlaying;
  if (onlinePlaying) {
    const offeredByMe = online.drawOffer === online.seat;
    $('offer-draw').disabled = offeredByMe;
    $('offer-draw').textContent = offeredByMe ? 'Draw offered' : 'Offer draw';
  }
  $('resign').hidden = !!review || (online ? !onlinePlaying : (!state.human || !!(state.over || live.over)));
  board.classList.toggle('waiting', !myTurn());
  paintOnlineUi();
  paintClocks();
  paintReplay();
}

function refresh(animate) {
  if (board.clientWidth < 40) {
    requestAnimationFrame(() => refresh(animate));
    return;
  }
  const story = derive(review ? review.moves : (online ? online.moves : state.moves));
  live = review ? derive(viewMoves()) : story;
  layoutSquares();
  syncPieces(live.roster, animate);
  paintTrays(live.roster);
  paintMarks();
  paintEdges();
  paintMoves(story.sans);
  paintStatus();
  follow.update();
}

let moveNoteTimer = 0;
let flashTimer = 0;

function showMoveNote(text, bad = false) {
  const el = $('move-note');
  if (!el) return;
  clearTimeout(moveNoteTimer);
  if (!text) {
    el.hidden = true;
    el.textContent = '';
    return;
  }
  // Re-announce even if the same note repeats.
  el.textContent = '';
  el.textContent = text;
  el.classList.toggle('bad', bad);
  el.hidden = false;
  moveNoteTimer = window.setTimeout(() => {
    el.hidden = true;
    el.textContent = '';
  }, 2200);
}

function shakePiece(sq) {
  const el = pieceElAt(sq);
  if (!el || reduceMotion) return;
  el.classList.remove('shake');
  void el.offsetWidth;
  el.classList.add('shake');
  const svg = el.querySelector('svg');
  const done = () => el.classList.remove('shake');
  if (svg) svg.addEventListener('animationend', done, { once: true });
  window.setTimeout(done, 700);
}

function flashSquare(sq, kind) {
  clearTimeout(flashTimer);
  for (const cell of squares) cell.classList.remove('illegal-flash', 'stuck-flash');
  if (sq == null || !squares[sq]) return;
  squares[sq].classList.add(kind);
  flashTimer = window.setTimeout(() => {
    for (const cell of squares) cell.classList.remove('illegal-flash', 'stuck-flash');
  }, 520);
}

// Your colour, or null when both sides are played on this board (local two-player).
function myColor() {
  if (online) return online.seat || null;
  return state.human || null;
}

function gameFinished() {
  if (online) return !!(online.over || online.fatal || online.replaced || online.status !== 'playing');
  return !!(state.over || live.over);
}

// Hints are on in beginner games against the computer, or when the player turns the setting on.
function hintsOn() {
  return illegalHintsEnabled(hintsSetting, { online: !!online, human: state.human, level: state.level });
}

function paintHintsSetting() {
  for (const box of document.querySelectorAll('[data-hints-setting]')) box.checked = hintsSetting;
}

function setHintsSetting(on) {
  hintsSetting = !!on;
  writeHintsSetting(localStorage, hintsSetting);
  paintHintsSetting();
  if (!hintsOn()) showMoveNote('');
}

// Feedback when a piece of the side to move is picked but cannot legally move.
function cueIfStuck(sq) {
  if (!hintsOn()) {
    showMoveNote('');
    return;
  }
  const reason = immobileReason(live.pos, sq);
  if (!reason) {
    showMoveNote('');
    return;
  }
  const text = reason === 'pinned'
    ? 'Pinned — it can\'t move'
    : reason === 'check' ? 'You\'re in check' : 'That piece can\'t move';
  shakePiece(sq);
  flashSquare(sq, 'stuck-flash');
  showMoveNote(text, true);
}

// A click or drop that did not make a move. Explain why instead of ignoring it.
function explainNonMove(sq, from) {
  if (review || !live || sq == null) return;
  if (!hintsOn()) return;
  if (pending || gameFinished()) return;
  const piece = live.pos.board[sq];
  if (!myTurn()) {
    if (thinking) {
      if (piece) showMoveNote('Not your turn');
      return;
    }
    if (online && piece) {
      const mine = myColor();
      showMoveNote(mine && piece[0] !== mine ? 'That\'s your friend\'s piece' : 'Not your turn');
    }
    return;
  }
  if (from == null) {
    if (!piece) return;
    const mine = myColor();
    if (piece[0] !== live.pos.turn) {
      showMoveNote(online && mine ? 'That\'s your friend\'s piece' : 'That\'s not your piece');
    }
    return;
  }
  if (sq === from) return;
  if (piece && piece[0] === live.pos.turn) return; // reselect, handled by the caller
  shakePiece(from);
  flashSquare(from, 'illegal-flash');
  showMoveNote(immobileReason(live.pos, from) === 'check' ? 'Illegal move — you\'re in check' : 'Illegal move', true);
}

function movesBetween(from, to) {
  return live.movesNow.filter((move) => move.from === from && move.to === to);
}

function commit(move) {
  showMoveNote('');
  if (online) {
    state.selected = null;
    closePromo();
    const sent = online.connection?.sendMove({
      from: move.from,
      to: move.to,
      promo: move.promo || null,
      ply: online.moves.length,
    });
    if (!sent) {
      refresh(false);
      showMpNotice('Could not send move right now.');
      return;
    }
    paintMarks();
    return;
  }
  const notation = san(live.pos, move);
  state.moves.push({ from: move.from, to: move.to, promo: move.promo || null });
  state.selected = null;
  state.over = null;
  closePromo();
  refresh(true);
  playSound(notation);
  save();
  syncJournal();
  scheduleAi();
}

function attempt(from, to) {
  const options = movesBetween(from, to);
  if (!options.length || !myTurn()) return false;
  if (options.length > 1 || options[0].promo) {
    openPromo(live.pos.turn, from, to);
    return true;
  }
  commit(options[0]);
  return true;
}

function select(sq, cue = true) {
  state.selected = sq;
  state.cursor = sq;
  paintMarks();
  if (!cue) return;
  if (myTurn()) cueIfStuck(sq);
  else showMoveNote('');
}

function clearSelection() {
  state.selected = null;
  paintMarks();
}

function squareAt(event) {
  const rect = board.getBoundingClientRect();
  const x = event.clientX - rect.left;
  const y = event.clientY - rect.top;
  if (x < 0 || y < 0 || x >= rect.width || y >= rect.height) return null;
  const col = Math.min(7, Math.floor((x / rect.width) * 8));
  const row = Math.min(7, Math.floor((y / rect.height) * 8));
  return squareFromScreen(col, row, state.flipped);
}

function openPromo(color, from, to) {
  pending = { from, to };
  const title = document.createElement('p');
  title.id = 'promo-title';
  title.textContent = 'Promote to';
  const row = document.createElement('div');
  row.className = 'promo-row';
  for (const type of ['q', 'r', 'b', 'n']) {
    const button = document.createElement('button');
    button.type = 'button';
    button.setAttribute('aria-label', NAMES[type]);
    button.innerHTML = pieceMarkup(color, type);
    button.addEventListener('click', () => choosePromo(type));
    row.append(button);
  }
  $('promo').replaceChildren(title, row);
  $('promo').hidden = false;
  $('shade').hidden = false;
  row.querySelector('button').focus();
  paintStatus();
}

function closePromo() {
  pending = null;
  $('promo').hidden = true;
  $('shade').hidden = true;
  $('promo').replaceChildren();
}

function choosePromo(type) {
  if (!pending) return;
  const { from, to } = pending;
  closePromo();
  const move = live.movesNow.find((m) => m.from === from && m.to === to && m.promo === type);
  if (move) commit(move);
  else refresh(true);
}

function onPointerDown(event) {
  if (event.button !== 0) return;
  const sqEl = event.target.closest('.sq');
  const sq = sqEl ? Number(sqEl.dataset.sq) : squareAt(event);
  if (sq == null || Number.isNaN(sq)) return;
  const piece = live.pos.board[sq];
  if (piece && myTurn() && piece[0] === live.pos.turn) {
    select(sq);
    const pieceEl = pieceElAt(sq);
    if (pieceEl) {
      drag = { el: pieceEl, from: sq, x: event.clientX, y: event.clientY, moved: false, pointerId: event.pointerId };
      try { board.setPointerCapture(event.pointerId); } catch {}
    }
    return;
  }
  const from = state.selected;
  if (from != null && attempt(from, sq)) return;
  explainNonMove(sq, from);
  // With hints on, keep the selection after an illegal click so its legal squares stay visible.
  // With hints off, clear it, as before the hints were added.
  if (hintsOn() && from != null && myTurn() && sq !== from && !(piece && piece[0] === live.pos.turn)) return;
  clearSelection();
}

function onPointerMove(event) {
  if (!drag || event.pointerId !== drag.pointerId) return;
  const dx = event.clientX - drag.x;
  const dy = event.clientY - drag.y;
  if (!drag.moved && dx * dx + dy * dy < 36) return;
  drag.moved = true;
  drag.el.classList.add('dragging');
  board.classList.add('dragging');
  const rect = board.getBoundingClientRect();
  const size = rect.width / 8;
  drag.el.style.transition = 'none';
  drag.el.style.transform = `translate(${event.clientX - rect.left - size / 2}px, ${event.clientY - rect.top - size / 2}px)`;
  for (const el of squares) el.classList.remove('hover');
  const sq = squareAt(event);
  if (sq != null && movesBetween(drag.from, sq).length) squares[sq].classList.add('hover');
}

function onPointerUp(event) {
  if (!drag || event.pointerId !== drag.pointerId) return;
  const info = drag;
  drag = null;
  try {
    if (board.hasPointerCapture(event.pointerId)) board.releasePointerCapture(event.pointerId);
  } catch {}
  for (const el of squares) el.classList.remove('hover');
  info.el.classList.remove('dragging');
  board.classList.remove('dragging');
  if (!info.moved) return;
  const sq = squareAt(event);
  if (sq != null && attempt(info.from, sq)) return;
  place(info.el, info.from, true);
  if (sq != null && sq !== info.from) {
    const target = live.pos.board[sq];
    if (target && target[0] === live.pos.turn && myTurn()) {
      // Dropped onto another of your own pieces: treat it like clicking that piece.
      select(sq);
      return;
    }
    explainNonMove(sq, info.from);
  }
}

function undo() {
  if (review || online || !state.moves.length || pending) return;
  token += 1;
  thinking = false;
  state.over = null;
  state.selected = null;
  disarmResign();
  const before = derive(state.moves);
  const replied = state.human && before.pos.turn === state.human && state.moves.length >= 2;
  state.moves.pop();
  if (replied) state.moves.pop();
  refresh(true);
  save();
  syncJournal();
  if (state.human && live.pos.turn !== state.human && !live.over) scheduleAi();
}

function begin(human) {
  if (online) leaveOnline(false);
  leaveReview(false);
  token += 1;
  thinking = false;
  state.id = newId();
  state.moves = [];
  state.human = human;
  state.flipped = human === 'b';
  state.over = null;
  state.selected = null;
  state.cursor = human === 'b' ? 52 : 12;
  disarmResign();
  if ($('new-dialog').open) $('new-dialog').close();
  follow.reset();
  refresh(false);
  save();
  scheduleAi();
}

function disarmResign() {
  $('resign').dataset.armed = '';
  $('resign').textContent = 'Resign';
  clearTimeout(resignTimer);
}

function scheduleAi() {
  const mine = ++token;
  if (review || online || state.human == null || state.over || live.over || live.pos.turn === state.human) return;
  thinking = true;
  paintStatus();
  const snapshot = fen(live.pos);
  const level = levelById(state.level);
  const pause = reduceMotion ? 0 : Math.min(280, 40 + level.depth * 50);
  window.setTimeout(() => {
    if (mine !== token) return;
    const options = {
      ms: level.ms,
      maxDepth: level.depth,
      book: level.book,
      slip: level.slip,
      noise: level.noise,
      qply: level.qply,
    };
    if (worker) worker.postMessage({ fen: snapshot, depth: level.depth, token: mine, ...options });
    else finishAi(mine, chooseMove(parseFen(snapshot), options));
  }, pause);
}

function finishAi(theirToken, move) {
  if (theirToken !== token || !move) {
    if (theirToken === token) {
      thinking = false;
      paintStatus();
    }
    return;
  }
  thinking = false;
  const fresh = derive(state.moves);
  live = fresh;
  const match = fresh.movesNow.find((m) => m.from === move.from && m.to === move.to && (m.promo || null) === (move.promo || null));
  if (!match) {
    paintStatus();
    return;
  }
  commit(match);
}

let worker = null;
try {
  worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
  worker.onmessage = (event) => finishAi(event.data.token, event.data.move);
  worker.onerror = () => { worker = null; };
} catch {
  worker = null;
}

function ctx() {
  if (!userGestured) return null;
  if (!audioCtx) audioCtx = new AudioContext();
  if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  return audioCtx;
}

const ambient = createAmbient({
  getContext: ctx,
  getSeason: visibleSeason,
  enabled: true,
  volume: 0.28,
  mode: 'isochronic',
  beatPreset: 'calm',
});

function ambientWanted() {
  return state.sound && state.ambient && document.visibilityState !== 'hidden';
}

function applyAmbientPrefs() {
  ambient.setVolume(state.ambientVolume);
  ambient.setMode(state.ambientMode);
  ambient.setBeatPreset(state.ambientBeat);
}

function syncAmbient() {
  applyAmbientPrefs();
  ambient.setEnabled(ambientWanted());
  if (!ambientWanted() || !userGestured) return;
  const context = ctx();
  if (!context) return;
  const kick = () => {
    ambient.start();
    ambient.setSeason();
  };
  if (context.state === 'suspended') {
    Promise.resolve(context.resume()).then(kick).catch(() => {});
  } else {
    kick();
  }
}

const AUDIO_SHELF_KEY = 'solstice-audio-shelf';
let audioShelfOpen = false;

function refreshSoundToggle() {
  const toggle = $('sound-toggle');
  toggle.dataset.muted = state.sound ? 'false' : 'true';
  toggle.setAttribute('aria-label', state.sound ? 'Sound settings' : 'Sound settings, muted');
  toggle.title = state.sound ? 'Sound settings' : 'Sound settings (muted)';
}

function setAudioShelf(open, persist = true) {
  audioShelfOpen = !!open;
  $('audio-shelf').dataset.open = audioShelfOpen ? 'true' : 'false';
  $('sound-toggle').setAttribute('aria-expanded', audioShelfOpen ? 'true' : 'false');
  $('audio-shelf-panel').inert = !audioShelfOpen;
  if (persist) {
    try {
      localStorage.setItem(AUDIO_SHELF_KEY, audioShelfOpen ? 'open' : 'closed');
    } catch {
      /* storage unavailable */
    }
  }
}

function loadAudioShelf() {
  // Always start collapsed so the side panel stays focused on the game;
  // audio preferences themselves remain saved in state.
  setAudioShelf(false, false);
}

function refreshAmbientUi() {
  const on = state.ambient;
  const active = state.sound && on;
  $('ambient').textContent = on ? 'Ambient on' : 'Ambient off';
  $('ambient').setAttribute('aria-pressed', on ? 'true' : 'false');
  $('ambient').disabled = !state.sound;
  const slider = $('ambient-volume');
  slider.value = String(Math.round(state.ambientVolume * 100));
  slider.disabled = !active;
  slider.setAttribute('aria-valuenow', slider.value);
  $('ambient-volume-value').textContent = slider.value;
  refreshSoundToggle();
  for (const button of document.querySelectorAll('[data-ambient-mode]')) {
    const selected = button.dataset.ambientMode === state.ambientMode;
    button.setAttribute('aria-checked', selected ? 'true' : 'false');
    button.disabled = !active;
  }
  for (const button of document.querySelectorAll('[data-ambient-beat]')) {
    const selected = button.dataset.ambientBeat === state.ambientBeat;
    button.setAttribute('aria-checked', selected ? 'true' : 'false');
    button.disabled = !active;
  }
}

function noiseTap(freq, gainValue, dur) {
  if (!state.sound || !userGestured) return;
  const context = ctx();
  if (!context) return;
  const length = Math.floor(context.sampleRate * dur);
  const buffer = context.createBuffer(1, length, context.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < length; i++) data[i] = (Math.random() * 2 - 1) * Math.exp(-i / (length * 0.22));
  const source = context.createBufferSource();
  source.buffer = buffer;
  const filter = context.createBiquadFilter();
  filter.type = 'bandpass';
  filter.frequency.value = freq;
  filter.Q.value = 0.8;
  const gain = context.createGain();
  gain.gain.value = gainValue;
  source.connect(filter);
  filter.connect(gain);
  gain.connect(context.destination);
  source.start();
}

function tone(freq, dur, gainValue) {
  if (!state.sound || !userGestured) return;
  const context = ctx();
  if (!context) return;
  const osc = context.createOscillator();
  const gain = context.createGain();
  osc.type = 'sine';
  osc.frequency.value = freq;
  gain.gain.setValueAtTime(gainValue, context.currentTime);
  gain.gain.exponentialRampToValueAtTime(0.001, context.currentTime + dur);
  osc.connect(gain);
  gain.connect(context.destination);
  osc.start();
  osc.stop(context.currentTime + dur);
}

function playSound(notation) {
  if (!userGestured) return;
  if (ambientWanted()) {
    syncAmbient();
    ambient.duck();
  }
  if (notation.includes('#')) {
    tone(392, 0.16, 0.05);
    window.setTimeout(() => tone(523, 0.2, 0.045), 90);
    window.setTimeout(() => tone(659, 0.36, 0.04), 190);
  } else if (notation.includes('+')) {
    noiseTap(480, 0.16, 0.07);
    tone(466, 0.14, 0.03);
  } else if (notation.includes('x')) noiseTap(230, 0.2, 0.09);
  else if (notation.startsWith('O-O')) {
    noiseTap(520, 0.12, 0.05);
    window.setTimeout(() => noiseTap(340, 0.12, 0.06), 70);
  } else noiseTap(440, 0.14, 0.06);
}

function showArt(src) {
  const on = shownArt === 'a' ? artA : artB;
  const off = shownArt === 'a' ? artB : artA;
  if (on.getAttribute('src') === src && on.classList.contains('on')) return;
  const reveal = () => {
    off.classList.add('on');
    on.classList.remove('on');
    shownArt = shownArt === 'a' ? 'b' : 'a';
    off.onload = null;
  };
  off.onload = reveal;
  off.src = src;
  if (off.complete && off.naturalWidth) reveal();
}

function applySeason(chime) {
  const id = visibleSeason();
  const previous = document.documentElement.dataset.season;
  document.documentElement.dataset.season = id;
  $('verse').textContent = SEASONS[id].verse;
  $('today').textContent = new Date().toLocaleDateString(undefined, { day: 'numeric', month: 'long' });
  const following = !previewSeason && state.season === 'auto';
  $('season-label').textContent = following ? `${SEASONS[id].name}, from the date` : SEASONS[id].name;
  $('follow').hidden = following;
  for (const button of document.querySelectorAll('.seasons button')) {
    button.setAttribute('aria-checked', button.dataset.season === id ? 'true' : 'false');
  }
  showArt(`assets/${id}.jpg`);
  seedParticles(id);
  if (ambientWanted()) ambient.setSeason();
  if (chime && previous && previous !== id) {
    if (ambientWanted()) ambient.duck();
    tone(id === 'winter' ? 392 : 494, 0.2, 0.03);
  }
}

function chooseSeason(id) {
  previewSeason = null;
  state.season = id === seasonOf(new Date()) ? 'auto' : id;
  applySeason(true);
  save();
}

function resizeCanvas() {
  const ratio = Math.min(2, devicePixelRatio || 1);
  canvas.width = Math.floor(innerWidth * ratio);
  canvas.height = Math.floor(innerHeight * ratio);
  canvas.style.width = `${innerWidth}px`;
  canvas.style.height = `${innerHeight}px`;
  paint.setTransform(ratio, 0, 0, ratio, 0, 0);
}

function particleColors() {
  const style = getComputedStyle(document.documentElement);
  return ['--particle-a', '--particle-b', '--particle-c'].map((name) => style.getPropertyValue(name).trim() || '#fff');
}

function born(season, y) {
  return {
    x: Math.random() * innerWidth,
    y,
    r: season === 'winter' ? 1 + Math.random() * 2.2 : 2 + Math.random() * 3.2,
    vy: season === 'summer' ? -(0.12 + Math.random() * 0.28) : 0.22 + Math.random() * (season === 'winter' ? 0.65 : 0.85),
    vx: -0.2 + Math.random() * 0.4,
    rot: Math.random() * 6,
    spin: -0.015 + Math.random() * 0.03,
    phase: Math.random() * Math.PI * 2,
    tint: Math.floor(Math.random() * 3),
  };
}

function seedParticles(season) {
  const count = season === 'winter' ? 80 : season === 'summer' ? 24 : 32;
  bits = Array.from({ length: count }, () => born(season, Math.random() * innerHeight));
}

function frame(time) {
  requestAnimationFrame(frame);
  if (reduceMotion || document.hidden) return;
  paint.clearRect(0, 0, innerWidth, innerHeight);
  const season = visibleSeason();
  const colors = particleColors();
  for (const bit of bits) {
    bit.y += bit.vy;
    bit.x += bit.vx + Math.sin(time / 1000 + bit.phase) * 0.18;
    bit.rot += bit.spin;
    if (bit.y > innerHeight + 16) Object.assign(bit, born(season, -12));
    if (bit.y < -16 && season === 'summer') Object.assign(bit, born(season, innerHeight + 12));
    paint.save();
    paint.translate(bit.x, bit.y);
    paint.rotate(bit.rot);
    paint.fillStyle = colors[bit.tint] || colors[0];
    paint.globalAlpha = season === 'summer' ? 0.35 + (Math.sin(time / 380 + bit.phase) + 1) * 0.28 : 0.8;
    paint.beginPath();
    if (season === 'winter' || season === 'summer') paint.arc(0, 0, bit.r, 0, Math.PI * 2);
    else paint.ellipse(0, 0, bit.r * (season === 'spring' ? 0.65 : 1), bit.r * (season === 'spring' ? 1.15 : 0.62), 0, 0, Math.PI * 2);
    paint.fill();
    paint.restore();
  }
}

function bind() {
  const unlockAudioOnGesture = () => {
    if (userGestured) return;
    userGestured = true;
    window.removeEventListener('pointerdown', unlockAudioOnGesture, true);
    window.removeEventListener('keydown', unlockAudioOnGesture, true);
    window.removeEventListener('click', unlockAudioOnGesture, true);
    if (ambientWanted()) syncAmbient();
  };
  window.addEventListener('pointerdown', unlockAudioOnGesture, { capture: true, passive: true });
  window.addEventListener('keydown', unlockAudioOnGesture, { capture: true, passive: true });
  window.addEventListener('click', unlockAudioOnGesture, { capture: true, passive: true });

  board.addEventListener('pointerdown', onPointerDown);
  board.addEventListener('pointermove', onPointerMove);
  board.addEventListener('pointerup', onPointerUp);
  board.addEventListener('pointercancel', onPointerUp);
  board.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    clearSelection();
  });
  $('shade').addEventListener('click', () => {
    closePromo();
    refresh(true);
  });
  $('new-game').addEventListener('click', () => {
    $('new-dialog').showModal();
    $('level-list').querySelector('[aria-checked="true"]')?.scrollIntoView({ block: 'nearest' });
  });
  $('new-cancel').addEventListener('click', () => $('new-dialog').close());
  $('new-dialog').addEventListener('click', (event) => {
    const button = event.target.closest('[data-human]');
    if (!button) return;
    const human = button.dataset.human;
    begin(human === 'w' || human === 'b' ? human : null);
  });
  $('play-friend').addEventListener('click', () => {
    $('friend-error').hidden = true;
    $('friend-error').textContent = '';
    $('mp-name-input').value = storedPlayerName();
    $('friend-create').disabled = false;
    $('friend-create').textContent = 'Create room';
    $('friend-dialog').showModal();
  });
  $('friend-cancel').addEventListener('click', () => $('friend-dialog').close());
  $('mp-color-choices').addEventListener('click', (event) => {
    const btn = event.target.closest('[data-mp-color]');
    if (!btn) return;
    friendChoice.color = btn.dataset.mpColor;
    for (const el of $('mp-color-choices').querySelectorAll('[data-mp-color]')) {
      el.setAttribute('aria-checked', String(el === btn));
    }
  });
  $('mp-clock-choices').addEventListener('click', (event) => {
    const btn = event.target.closest('[data-mp-clock]');
    if (!btn) return;
    friendChoice.clock = btn.dataset.mpClock;
    for (const el of $('mp-clock-choices').querySelectorAll('[data-mp-clock]')) {
      el.setAttribute('aria-checked', String(el === btn));
    }
  });
  $('friend-create').addEventListener('click', async () => {
    const btn = $('friend-create');
    const errEl = $('friend-error');
    btn.disabled = true;
    btn.textContent = 'Creating…';
    errEl.hidden = true;
    try {
      const created = await createOnlineRoom({
        color: friendChoice.color,
        timeControl: friendChoice.clock,
        name: $('mp-name-input').value,
      });
      $('friend-dialog').close();
      joinOnlineRoom(created.code);
    } catch (err) {
      errEl.textContent = err?.message || 'Could not reach the multiplayer server.';
      errEl.hidden = false;
    } finally {
      btn.disabled = false;
      btn.textContent = 'Create room';
    }
  });
  $('mp-leave').addEventListener('click', () => leaveOnline(true));
  $('mp-name-bar').addEventListener('submit', (event) => {
    event.preventDefault();
    if (!online) return;
    const val = $('mp-join-name').value;
    online.connection?.setName(val);
    online.askName = false;
    paintOnlineUi();
    paintPlayerNames();
  });
  $('mp-join-name-skip').addEventListener('click', () => {
    if (!online) return;
    online.askName = false;
    paintOnlineUi();
  });
  $('mp-copy-link').addEventListener('click', async () => {
    const url = $('mp-share-url').value;
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
    } catch {
      $('mp-share-url').select();
      document.execCommand('copy');
    }
    $('mp-copy-link').textContent = 'Copied';
    window.setTimeout(() => { $('mp-copy-link').textContent = 'Copy'; }, 1400);
  });
  $('mp-native-share').addEventListener('click', async () => {
    const url = $('mp-share-url').value;
    if (!url || !navigator.share) return;
    try {
      await navigator.share({ title: 'Play chess on Solstice', text: 'Join my Solstice chess table:', url });
    } catch {
      // user cancelled native share
    }
  });
  $('offer-draw').addEventListener('click', () => {
    if (online) online.connection?.offerDraw();
  });
  $('mp-draw-accept').addEventListener('click', () => {
    if (online) online.connection?.acceptDraw();
  });
  $('mp-draw-decline').addEventListener('click', () => {
    if (online) online.connection?.declineDraw();
  });
  $('mp-rematch-btn').addEventListener('click', () => {
    if (online) online.connection?.rematch();
  });
  $('undo').addEventListener('click', undo);
  $('flip').addEventListener('click', () => {
    state.flipped = !state.flipped;
    state.selected = null;
    refresh(false);
    save();
  });
  $('sound-toggle').addEventListener('click', () => {
    setAudioShelf(!audioShelfOpen);
  });
  $('sound').addEventListener('click', () => {
    state.sound = !state.sound;
    $('sound').textContent = state.sound ? 'Sound on' : 'Sound off';
    $('sound').setAttribute('aria-pressed', state.sound ? 'true' : 'false');
    refreshAmbientUi();
    syncAmbient();
    save();
    if (state.sound) noiseTap(440, 0.18, 0.06);
  });
  $('ambient').addEventListener('click', () => {
    if (!state.sound) return;
    state.ambient = !state.ambient;
    refreshAmbientUi();
    syncAmbient();
    save();
    if (state.ambient && state.sound) noiseTap(520, 0.12, 0.05);
  });
  $('ambient-volume').addEventListener('input', () => {
    state.ambientVolume = Math.max(0, Math.min(1, Number($('ambient-volume').value) / 100));
    ambient.setVolume(state.ambientVolume);
    refreshAmbientUi();
  });
  $('ambient-volume').addEventListener('change', () => {
    save();
  });
  $('audio-shelf-panel').addEventListener('click', (event) => {
    const modeBtn = event.target.closest('[data-ambient-mode]');
    if (modeBtn && state.sound && state.ambient) {
      state.ambientMode = modeBtn.dataset.ambientMode === 'binaural' ? 'binaural' : 'isochronic';
      ambient.setMode(state.ambientMode);
      refreshAmbientUi();
      syncAmbient();
      save();
      return;
    }
    const beatBtn = event.target.closest('[data-ambient-beat]');
    if (beatBtn && state.sound && state.ambient) {
      state.ambientBeat = beatBtn.dataset.ambientBeat === 'alert' ? 'alert' : 'calm';
      ambient.setBeatPreset(state.ambientBeat);
      refreshAmbientUi();
      syncAmbient();
      save();
    }
  });
  $('resign').addEventListener('click', () => {
    if ($('resign').hidden) return;
    if ($('resign').dataset.armed === '1') {
      disarmResign();
      if (online) {
        online.connection?.resign();
        return;
      }
      state.over = { kind: 'resign', winner: state.human === 'w' ? 'b' : 'w' };
      token += 1;
      thinking = false;
      state.selected = null;
      refresh(false);
      playSound('#');
      save();
      syncJournal();
      return;
    }
    $('resign').dataset.armed = '1';
    $('resign').textContent = 'Resign?';
    resignTimer = window.setTimeout(disarmResign, 2400);
  });
  $('copy').addEventListener('click', async () => {
    const text = fen(live.pos);
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const area = document.createElement('textarea');
      area.value = text;
      document.body.append(area);
      area.select();
      document.execCommand('copy');
      area.remove();
    }
    $('copy').textContent = 'Copied';
    window.setTimeout(() => { $('copy').textContent = 'Copy position'; }, 1200);
  });
  $('help-open').addEventListener('click', () => $('help').showModal());
  $('help-close').addEventListener('click', () => $('help').close());
  $('journal-open').addEventListener('click', openJournal);
  $('journal-close').addEventListener('click', () => $('journal').close());
  $('journal-list').addEventListener('click', (event) => {
    const button = event.target.closest('[data-id]');
    if (!button) return;
    const game = loadJournal().games.find((entry) => entry.id === button.dataset.id);
    if (!game) return;
    $('journal').close();
    openReview(game);
  });
  $('ply-start').addEventListener('click', () => jumpReview(0));
  $('ply-back').addEventListener('click', () => stepReview(-1));
  $('ply-forward').addEventListener('click', () => stepReview(1));
  $('ply-end').addEventListener('click', () => jumpReview(review ? review.moves.length : 0));
  $('ply-play').addEventListener('click', toggleReplay);
  $('review-close').addEventListener('click', () => leaveReview());
  buildLevels();
  paintHintsSetting();
  for (const box of document.querySelectorAll('[data-hints-setting]')) {
    box.addEventListener('change', () => setHintsSetting(box.checked));
  }
  $('level-list').addEventListener('click', (event) => {
    const button = event.target.closest('[data-level]');
    if (!button) return;
    state.level = button.dataset.level;
    paintLevels();
    save();
  });
  for (const button of document.querySelectorAll('.seasons button')) {
    button.addEventListener('click', () => chooseSeason(button.dataset.season));
  }
  $('follow').addEventListener('click', () => {
    previewSeason = null;
    state.season = 'auto';
    applySeason(true);
    save();
  });
  window.addEventListener('keydown', onKey);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && playing) {
      stopReplay();
      paintReplay();
    }
    if (!document.hidden && state.season === 'auto' && !previewSeason) applySeason(false);
  });
  new ResizeObserver(() => {
    if (!live || board.clientWidth < 40) return;
    for (const piece of live.roster) {
      if (!piece.captured) place(pieceEls.get(piece.id), piece.sq, false);
    }
  }).observe(board);
  window.addEventListener('resize', resizeCanvas);
}

function isTypingTarget(t) {
  return !!t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
}

function onKey(event) {
  if (isTypingTarget(event.target)) return;
  if (event.metaKey || event.ctrlKey || event.altKey) {
    if (event.key.toLowerCase() === 'z' && !event.shiftKey) {
      event.preventDefault();
      undo();
    }
    return;
  }
  if ($('new-dialog').open || $('help').open || $('journal').open) return;
  if (!$('promo').hidden) {
    const choice = { q: 'q', r: 'r', b: 'b', n: 'n' }[event.key.toLowerCase()];
    if (choice) choosePromo(choice);
    if (event.key === 'Escape') {
      closePromo();
      refresh(true);
    }
    return;
  }
  if (review && (event.key === 'ArrowLeft' || event.key === 'ArrowRight' || event.key === 'ArrowUp' || event.key === 'ArrowDown' || event.key === 'Home' || event.key === 'End')) {
    event.preventDefault();
    if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') stepReview(-1);
    else if (event.key === 'ArrowRight' || event.key === 'ArrowDown') stepReview(1);
    else if (event.key === 'Home') jumpReview(0);
    else jumpReview(review.moves.length);
    return;
  }
  if (review && event.key === ' ' && (event.target === document.body || event.target === board)) {
    event.preventDefault();
    toggleReplay();
    return;
  }
  const arrows = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
  if (arrows[event.key]) {
    event.preventDefault();
    keyboard = true;
    board.classList.add('keyboard');
    const step = arrows[event.key];
    const screen = screenOf(state.cursor, state.flipped);
    const col = Math.max(0, Math.min(7, screen.col + step[0]));
    const row = Math.max(0, Math.min(7, screen.row + step[1]));
    state.cursor = squareFromScreen(col, row, state.flipped);
    paintMarks();
    return;
  }
  if (event.key === 'Enter') {
    const sq = state.cursor;
    const piece = live.pos.board[sq];
    if (state.selected == null) {
      if (piece && myTurn() && piece[0] === live.pos.turn) select(sq);
      else explainNonMove(sq, null);
    } else if (sq === state.selected) clearSelection();
    else if (!attempt(state.selected, sq)) {
      if (piece && myTurn() && piece[0] === live.pos.turn) select(sq);
      else explainNonMove(sq, state.selected);
    }
    return;
  }
  if (event.key === 'Escape') {
    if (event.target.closest?.('dialog, #promo, #shade')) return;
    if (review) {
      leaveReview();
      return;
    }
    clearSelection();
    disarmResign();
    return;
  }
  const key = event.key.toLowerCase();
  if (key === 'j') openJournal();
  else if (key === 'n') $('new-dialog').showModal();
  else if (key === 'u') undo();
  else if (key === 'f') $('flip').click();
  else if (key === 'm') $('sound').click();
  else if (key === '?') $('help').showModal();
  else if (key === '0') $('follow').click();
  else if ('1234'.includes(key)) chooseSeason(['spring', 'summer', 'autumn', 'winter'][Number(key) - 1]);
}

function paintLevels() {
  const level = levelById(state.level);
  $('level-line').textContent = level.blurb;
  for (const button of $('level-list').querySelectorAll('button')) {
    button.setAttribute('aria-checked', button.dataset.level === level.id ? 'true' : 'false');
  }
}

function buildLevels() {
  const list = $('level-list');
  list.replaceChildren(...LEVELS.map((level) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.role = 'radio';
    button.dataset.level = level.id;
    button.setAttribute('aria-label', `${level.name}, ${level.range}. ${level.blurb}`);
    const name = document.createElement('span');
    name.className = 'level-name';
    name.textContent = level.name;
    const range = document.createElement('span');
    range.className = 'level-range';
    range.textContent = level.range;
    button.append(name, range);
    return button;
  }));
  paintLevels();
}

function loadJournal() {
  return parseJournal(localStorage.getItem(JOURNAL_KEY));
}

function syncJournal() {
  const current = loadJournal();
  const over = state.over || live?.over;
  let next = current;
  if (over && state.moves.length && state.id) {
    next = remember(current, {
      id: state.id,
      at: Date.now(),
      moves: state.moves,
      human: state.human,
      level: state.level,
      over,
      season: visibleSeason(),
    });
  } else if (state.id) next = forget(current, state.id);
  if (next !== current) localStorage.setItem(JOURNAL_KEY, JSON.stringify(next));
}

function writtenOn(at) {
  const date = new Date(at);
  const opts = { day: 'numeric', month: 'long' };
  if (date.getFullYear() !== new Date().getFullYear()) opts.year = 'numeric';
  return date.toLocaleDateString(undefined, opts);
}

function journalMeta(entry) {
  const season = SEASONS[entry.season]?.name;
  const note = resultNote(entry.over);
  const count = entry.moves.length === 1 ? '1 move' : `${entry.moves.length} moves`;
  const who = entry.online
    ? `Online vs ${entry.online.opponent}${entry.online.clock ? ` (${entry.online.clock})` : ''}`
    : (entry.human === 'w' || entry.human === 'b'
      ? `Against ${levelById(entry.level).against}`
      : 'Two players');
  return [season, note, count, who].filter(Boolean).join(' · ');
}

function paintJournal() {
  const games = loadJournal().games;
  const list = $('journal-list');
  if (!games.length) {
    const note = document.createElement('p');
    note.className = 'journal-empty';
    note.textContent = 'Nothing is written here yet.';
    list.replaceChildren(note);
    return;
  }
  list.replaceChildren(...games.map((game) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.id = game.id;
    const top = document.createElement('span');
    top.className = 'journal-top';
    const result = document.createElement('span');
    result.className = 'journal-result';
    result.textContent = resultTitle(game.over);
    const when = document.createElement('span');
    when.className = 'journal-when';
    when.textContent = writtenOn(game.at);
    top.append(result, when);
    const meta = document.createElement('span');
    meta.className = 'journal-meta';
    meta.textContent = journalMeta(game);
    button.append(top, meta);
    return button;
  }));
}

function openJournal() {
  stopReplay();
  paintReplay();
  paintJournal();
  $('journal').showModal();
}

function openReview(game) {
  stopReplay();
  token += 1;
  thinking = false;
  state.selected = null;
  disarmResign();
  closePromo();
  review = {
    id: game.id,
    at: game.at,
    human: game.human,
    level: game.level,
    online: game.online || null,
    over: game.over,
    moves: game.moves.map((move) => ({ from: move.from, to: move.to, promo: move.promo })),
    ply: game.moves.length,
  };
  refresh(false);
}

function leaveReview(resume = true) {
  if (!review) return;
  stopReplay();
  review = null;
  state.selected = null;
  refresh(false);
  if (resume) scheduleAi();
}

function jumpReview(ply) {
  if (!review) return;
  stopReplay();
  const next = Math.max(0, Math.min(review.moves.length, ply));
  const glide = Math.abs(next - review.ply) === 1;
  review.ply = next;
  refresh(glide && !reduceMotion);
}

function stepReview(delta) {
  if (!review) return;
  jumpReview(review.ply + delta);
}

function stopReplay() {
  playing = false;
  clearTimeout(replayTimer);
}

function paintReplay() {
  const on = !!review;
  $('replay').hidden = !on;
  if (!on) return;
  const ply = review.ply;
  const end = review.moves.length;
  $('ply-start').disabled = ply === 0;
  $('ply-back').disabled = ply === 0;
  $('ply-forward').disabled = ply === end;
  $('ply-end').disabled = ply === end;
  $('ply-play').setAttribute('aria-pressed', playing ? 'true' : 'false');
  $('ply-play').setAttribute('aria-label', playing ? 'Pause' : 'Play');
  $('ply-play').title = playing ? 'Pause (Space)' : 'Play (Space)';
  // These are SVG elements, and the `hidden` property only exists on HTML
  // elements, so toggle the attribute itself.
  $('ply-play').querySelector('.when-paused').toggleAttribute('hidden', playing);
  $('ply-play').querySelector('.when-playing').toggleAttribute('hidden', !playing);
}

function toggleReplay() {
  if (!review) return;
  if (playing) {
    stopReplay();
    paintReplay();
    return;
  }
  if (review.ply >= review.moves.length) {
    review.ply = 0;
    refresh(false);
  }
  playing = true;
  paintReplay();
  replayTimer = window.setTimeout(tickReplay, reduceMotion ? 900 : REPLAY_MS);
}

function tickReplay() {
  if (!review || !playing) return;
  if (review.ply >= review.moves.length) {
    stopReplay();
    paintReplay();
    return;
  }
  review.ply += 1;
  refresh(!reduceMotion);
  if (!review || review.ply >= review.moves.length) {
    stopReplay();
    paintReplay();
    return;
  }
  replayTimer = window.setTimeout(tickReplay, reduceMotion ? 900 : REPLAY_MS);
}


function onlineOpponentName() {
  if (!online || !online.seat) return 'Friend';
  const opp = online.seat === 'w' ? 'b' : 'w';
  return online.names?.[opp] || 'Friend';
}

function showMpNotice(text) {
  const el = $('mp-notice');
  if (!el) return;
  clearTimeout(mpNoticeTimer);
  if (!text) {
    el.hidden = true;
    el.textContent = '';
    return;
  }
  el.textContent = text;
  el.hidden = false;
  mpNoticeTimer = window.setTimeout(() => {
    el.hidden = true;
    el.textContent = '';
  }, 3800);
}

function paintPlayerNames() {
  const topEl = $('name-top');
  const botEl = $('name-bottom');
  if (!topEl || !botEl) return;
  if (!online || online.fatal || review) {
    topEl.hidden = true;
    botEl.hidden = true;
    return;
  }
  const topColor = state.flipped ? 'w' : 'b';
  const botColor = topColor === 'w' ? 'b' : 'w';
  const labelFor = (color) => {
    const raw = online.names?.[color] || '';
    if (online.seat === color) return raw || 'You';
    if (online.status === 'waiting' && !online.seatsFilled?.[color]) return 'Waiting…';
    return raw || 'Friend';
  };
  topEl.textContent = labelFor(topColor);
  botEl.textContent = labelFor(botColor);
  topEl.hidden = false;
  botEl.hidden = false;
}

function syncOnlineJournal() {
  if (!online || !online.over || !online.moves.length) return;
  const entryId = `mp-${online.code}-g${online.gameNumber || 1}`;
  const current = loadJournal();
  const next = remember(current, {
    id: entryId,
    at: Date.now(),
    moves: online.moves,
    human: online.seat,
    level: null,
    online: {
      opponent: onlineOpponentName(),
      clock: online.timeControl?.id && online.timeControl.id !== 'none' ? online.timeControl.label : null,
    },
    over: online.over,
    season: visibleSeason(),
  });
  if (next !== current) localStorage.setItem(JOURNAL_KEY, JSON.stringify(next));
}

function paintOnlineUi() {
  const strip = $('mp-strip');
  const share = $('mp-share');
  const nameBar = $('mp-name-bar');
  const drawBanner = $('mp-draw-banner');
  const rematchBanner = $('mp-rematch-banner');
  if (!online || review) {
    strip.hidden = true;
    share.hidden = true;
    if (nameBar) nameBar.hidden = true;
    showMpNotice('');
    drawBanner.hidden = true;
    rematchBanner.hidden = true;
    paintPlayerNames();
    return;
  }

  strip.hidden = false;
  $('mp-code').textContent = online.code;
  const dot = $('mp-presence-dot');
  const label = $('mp-presence-text');
  dot.classList.remove('online', 'reconnecting');

  const oppName = onlineOpponentName();

  if (online.fatal) {
    if (online.fatal === 'replaced') label.textContent = 'Opened in another tab';
    else if (online.fatal === 'room_full') label.textContent = 'Room full';
    else label.textContent = 'Unavailable';
  } else if (!online.connected) {
    dot.classList.add('reconnecting');
    label.textContent = online.reconnecting ? 'Reconnecting…' : 'Connecting…';
  } else if (online.status === 'waiting') {
    label.textContent = 'Waiting for friend';
  } else {
    const opp = online.seat === 'w' ? 'b' : 'w';
    const oppHere = !!online.presence?.[opp];
    if (oppHere) {
      dot.classList.add('online');
      label.textContent = `${oppName} online`;
    } else {
      label.textContent = `${oppName} offline`;
    }
  }

  const showShare = !online.fatal && online.status === 'waiting';
  share.hidden = !showShare;
  if (showShare) {
    const url = shareUrlForRoom(online.code);
    if ($('mp-share-url').value !== url) $('mp-share-url').value = url;
    $('mp-native-share').hidden = typeof navigator.share !== 'function';
  }

  if (nameBar) {
    const myServerName = online.seat ? (online.names?.[online.seat] || '') : '';
    const showNamePrompt = !online.fatal && online.connected && !!online.askName && !myServerName;
    nameBar.hidden = !showNamePrompt;
  }

  const incomingDraw = !online.fatal && online.status === 'playing' && !online.over
    && online.drawOffer && online.drawOffer !== online.seat;
  drawBanner.hidden = !incomingDraw;
  if (incomingDraw) {
    $('mp-draw-text').textContent = `${oppName} offers a draw.`;
  }

  const showRematch = !online.fatal && online.status === 'finished'
    && online.seatsFilled?.w && online.seatsFilled?.b;
  rematchBanner.hidden = !showRematch;
  if (showRematch) {
    const mine = !!online.rematch?.[online.seat];
    const opp = online.seat === 'w' ? 'b' : 'w';
    const theirs = !!online.rematch?.[opp];
    const btn = $('mp-rematch-btn');
    if (mine) {
      $('mp-rematch-text').textContent = `Rematch requested. Waiting for ${oppName}…`;
      btn.textContent = 'Waiting…';
      btn.disabled = true;
    } else if (theirs) {
      $('mp-rematch-text').textContent = `${oppName} wants a rematch (colors swapped).`;
      btn.textContent = 'Accept rematch';
      btn.disabled = false;
    } else {
      $('mp-rematch-text').textContent = 'Play again with colors swapped?';
      btn.textContent = 'Rematch';
      btn.disabled = false;
    }
  }

  paintPlayerNames();
}

function paintClocks() {
  const topEl = $('clock-top');
  const botEl = $('clock-bottom');
  if (!online || online.fatal || review || !online.timeControl || !online.timeControl.initialMs) {
    topEl.hidden = true;
    botEl.hidden = true;
    return;
  }

  const elapsed = online.clocks?.running ? Math.max(0, performance.now() - online.receivedAt) : 0;
  const rem = {
    w: online.clocks.running === 'w' ? Math.max(0, online.clocks.w - elapsed) : (online.clocks.w || 0),
    b: online.clocks.running === 'b' ? Math.max(0, online.clocks.b - elapsed) : (online.clocks.b || 0),
  };

  const topColor = state.flipped ? 'w' : 'b';
  const botColor = topColor === 'w' ? 'b' : 'w';

  const applyClock = (el, color) => {
    const ms = rem[color];
    el.hidden = false;
    el.textContent = formatClock(ms);
    el.classList.toggle('active', online.status === 'playing' && online.clocks.running === color);
    el.classList.toggle('low', online.status === 'playing' && ms > 0 && ms < 30_000);
  };

  applyClock(topEl, topColor);
  applyClock(botEl, botColor);
}

function startClockLoop() {
  clearInterval(clockTimer);
  clockTimer = window.setInterval(() => {
    if (!online) {
      clearInterval(clockTimer);
      clockTimer = 0;
      return;
    }
    paintClocks();
  }, 100);
}

function updateRoomUrl(code) {
  try {
    const url = new URL(location.href);
    if (code) url.searchParams.set('room', code);
    else url.searchParams.delete('room');
    history.replaceState(null, '', url.toString());
  } catch {
    // ignore
  }
}

function joinOnlineRoom(code) {
  const cleanCode = String(code || '').trim().toUpperCase();
  if (!cleanCode) return;
  if (online) leaveOnline(false);
  leaveReview(false);
  token += 1;
  thinking = false;
  state.selected = null;
  disarmResign();
  closePromo();
  updateRoomUrl(cleanCode);

  online = {
    code: cleanCode,
    gameNumber: 1,
    seat: null,
    status: 'waiting',
    timeControl: null,
    names: { w: '', b: '' },
    moves: [],
    over: null,
    drawOffer: null,
    rematch: { w: false, b: false },
    clocks: { w: 0, b: 0, running: null },
    presence: { w: false, b: false },
    seatsFilled: { w: false, b: false },
    receivedAt: performance.now(),
    connected: false,
    reconnecting: false,
    replaced: false,
    askName: !storedPlayerName(),
    fatal: null,
    fatalMessage: '',
    connection: null,
    orientedGame: 0,
  };

  startClockLoop();
  refresh(false);

  online.connection = connectRoom(cleanCode, {
    onOpen() {
      if (!online || online.code !== cleanCode) return;
      online.connected = true;
      online.reconnecting = false;
      paintOnlineUi();
    },
    onState(next) {
      if (!online || online.code !== cleanCode) return;
      const prevMovesLen = online.moves.length;
      const prevOver = online.over;
      const prevGameNum = online.gameNumber;

      online.connected = true;
      online.reconnecting = false;
      online.fatal = null;
      online.seat = next.seat;
      online.gameNumber = next.gameNumber || 1;
      online.status = next.status;
      online.timeControl = next.timeControl;
      online.names = next.names || { w: '', b: '' };
      online.moves = next.moves || [];
      online.over = next.over || null;
      online.drawOffer = next.drawOffer || null;
      online.rematch = next.rematch || { w: false, b: false };
      online.clocks = next.clocks || { w: 0, b: 0, running: null };
      online.presence = next.presence || { w: false, b: false };
      online.seatsFilled = next.seatsFilled || { w: false, b: false };
      online.receivedAt = performance.now();

      if (online.seat && online.orientedGame !== online.gameNumber) {
        state.flipped = online.seat === 'b';
        online.orientedGame = online.gameNumber;
      }

      const moved = online.moves.length > prevMovesLen && online.gameNumber === prevGameNum;
      refresh(moved);

      if (moved && live && live.sans.length) {
        playSound(live.sans[live.sans.length - 1]);
      } else if (online.over && !prevOver) {
        playSound('#');
      }

      if (online.over) {
        syncOnlineJournal();
      }
    },
    onPresence(presence) {
      if (!online || online.code !== cleanCode) return;
      online.presence = presence || { w: false, b: false };
      paintOnlineUi();
    },
    onDisconnect() {
      if (!online || online.code !== cleanCode) return;
      online.connected = false;
      online.reconnecting = true;
      paintStatus();
    },
    onRejected(errCode, message) {
      if (!online || online.code !== cleanCode) return;
      refresh(false);
      showMpNotice(message || 'Move could not be played.');
    },
    onReplaced(message) {
      if (!online || online.code !== cleanCode) return;
      online.connected = false;
      online.reconnecting = false;
      online.replaced = true;
      online.fatal = 'replaced';
      online.fatalMessage = message || 'Opened in another tab.';
      refresh(false);
    },
    onFatal(codeName, message) {
      if (!online || online.code !== cleanCode) return;
      online.connected = false;
      online.reconnecting = false;
      online.fatal = codeName;
      online.fatalMessage = message;
      paintStatus();
    },
  });
}

function leaveOnline(doRefresh = true) {
  if (!online) return;
  online.connection?.close();
  online = null;
  clearInterval(clockTimer);
  clockTimer = 0;
  disarmResign();
  state.selected = null;
  updateRoomUrl(null);
  if (doRefresh) {
    refresh(false);
    scheduleAi();
  }
}

function init() {
  load();
  for (let sq = 0; sq < 64; sq++) {
    const el = document.createElement('div');
    const dark = ((sq & 7) + (sq >> 3)) % 2 === 0;
    el.className = dark ? 'sq dark' : 'sq light';
    el.dataset.sq = String(sq);
    el.setAttribute('role', 'gridcell');
    board.append(el);
    squares[sq] = el;
  }
  for (const piece of freshRoster()) {
    const el = document.createElement('div');
    el.className = 'piece';
    el.dataset.kind = piece.color + piece.type;
    el.innerHTML = pieceMarkup(piece.color, piece.type);
    board.append(el);
    pieceEls.set(piece.id, el);
    el.addEventListener('animationend', () => {
      el.classList.remove('taking');
      if (live) paintTrays(live.roster);
    });
  }
  $('sound').textContent = state.sound ? 'Sound on' : 'Sound off';
  $('sound').setAttribute('aria-pressed', state.sound ? 'true' : 'false');
  applyAmbientPrefs();
  ambient.setEnabled(ambientWanted());
  refreshAmbientUi();
  loadAudioShelf();
  bind();
  applySeason(false);
  resizeCanvas();
  if (!reduceMotion) requestAnimationFrame(frame);
  refresh(false);
  if (persistNewId) save();
  syncJournal();
  const roomParam = new URLSearchParams(location.search).get('room');
  if (roomParam && /^[A-Za-z0-9]{6,12}$/.test(roomParam.trim())) {
    joinOnlineRoom(roomParam.trim());
  } else {
    scheduleAi();
  }
}

const follow = createFollow({
  boardEl: board,
  frameEl: document.querySelector('.frame'),
  mountEl: $('coach-mount'),
  toggleBtn: $('follow-toggle'),
  screenOf,
  movesAll: () => (review ? review.moves : (online ? online.moves : state.moves)),
  viewPly: () => viewMoves().length,
  human: () => (review ? review.human : (online ? online.seat : state.human)),
  flipped: () => state.flipped,
  levelId: () => (review ? review.level : state.level) || 'c',
  season: visibleSeason,
  isOver: () => !!(review ? review.ply >= review.moves.length : (online ? online.over : (state.over || (live && live.over)))),
  inReview: () => !!review,
  busy: () => thinking || !!pending,
  blocked: () => !!online,
  undo,
  dragging: () => !!drag,
});

init();
