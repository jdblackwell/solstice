// js/multiplayer.js — Online 1v1 multiplayer client for Solstice Rooms Worker.

export const DEFAULT_MP_URL = 'https://solstice-rooms.javahax.workers.dev';
const PROD_ORIGIN = 'https://solstice-chess.pages.dev';
const TOKEN_PREFIX = 'solstice-mp-token:';
const NAME_KEY = 'solstice-mp-name';
const MAX_NAME_LENGTH = 24;
const CLOSE_REPLACED = 4009;
const PING_INTERVAL_MS = 25_000;
const PONG_TIMEOUT_MS = 60_000;
const ACK_RETRY_MS = 3_500;

export function sanitizeName(raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_NAME_LENGTH);
}

export function storedPlayerName() {
  try {
    return sanitizeName(localStorage.getItem(NAME_KEY) || '');
  } catch {
    return '';
  }
}

export function savePlayerName(name) {
  const clean = sanitizeName(name);
  try {
    if (clean) localStorage.setItem(NAME_KEY, clean);
    else localStorage.removeItem(NAME_KEY);
  } catch {
    // storage unavailable
  }
  return clean;
}

export function getWorkerBaseUrl() {
  try {
    const param = new URLSearchParams(location.search).get('mp');
    if (param && /^https?:\/\//i.test(param)) {
      return param.replace(/\/+$/, '');
    }
  } catch {
    // non-browser context
  }
  return DEFAULT_MP_URL;
}

export function shareUrlForRoom(code) {
  const clean = String(code || '').trim().toUpperCase();
  const params = new URLSearchParams(location.search);
  const mpOverride = params.get('mp');
  const isProd = location.origin === PROD_ORIGIN;
  const base = isProd ? PROD_ORIGIN + '/' : (location.origin + location.pathname);
  const url = new URL(base);
  url.searchParams.set('room', clean);
  if (mpOverride && !isProd) {
    url.searchParams.set('mp', mpOverride);
  }
  return url.toString();
}

export function formatClock(ms) {
  const clamped = Math.max(0, Math.floor(ms || 0));
  if (clamped === 0) return '0:00';
  if (clamped < 10_000) {
    const tenths = Math.floor(clamped / 100);
    const secs = Math.floor(tenths / 10);
    const d = tenths % 10;
    return `0:${String(secs).padStart(2, '0')}.${d}`;
  }
  const totalSec = Math.ceil(clamped / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function storedSeatToken(code) {
  try {
    return localStorage.getItem(TOKEN_PREFIX + String(code).toUpperCase()) || '';
  } catch {
    return '';
  }
}

export function saveSeatToken(code, token) {
  try {
    if (code && token) {
      localStorage.setItem(TOKEN_PREFIX + String(code).toUpperCase(), token);
    }
  } catch {
    // storage unavailable
  }
}

export async function createOnlineRoom({ color = 'random', timeControl = '5+3', name = '' } = {}) {
  const cleanName = sanitizeName(name);
  if (name !== undefined) savePlayerName(cleanName);
  const base = getWorkerBaseUrl();
  const res = await fetch(`${base}/api/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ color, timeControl, name: cleanName }),
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok || !data?.code) {
    throw new Error(data?.error || `Could not create room (${res.status})`);
  }
  saveSeatToken(data.code, data.token);
  return data;
}

export function connectRoom(code, handlers = {}) {
  const cleanCode = String(code || '').trim().toUpperCase();
  const base = getWorkerBaseUrl();
  const wsBase = base.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');

  let ws = null;
  let closedByUser = false;
  let retryAttempt = 0;
  let retryTimer = 0;
  let pingTimer = 0;
  let ackTimer = 0;
  let lastActivityAt = Date.now();
  let moveSeq = 0;
  let pendingMove = null; // { type: 'move', from, to, promo, ply, clientMoveId, attempts }

  function clearAckTimer() {
    clearTimeout(ackTimer);
    ackTimer = 0;
  }

  function clearTimers() {
    clearTimeout(retryTimer);
    clearInterval(pingTimer);
    clearAckTimer();
    retryTimer = 0;
    pingTimer = 0;
  }

  function clearPendingMove() {
    pendingMove = null;
    clearAckTimer();
  }

  function flushPendingMove() {
    if (!pendingMove || closedByUser) return;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const current = pendingMove;
    current.attempts = (current.attempts || 0) + 1;
    try {
      ws.send(JSON.stringify({
        type: 'move',
        from: current.from,
        to: current.to,
        promo: current.promo,
        ply: current.ply,
        clientMoveId: current.clientMoveId,
      }));
    } catch {
      return;
    }
    clearAckTimer();
    ackTimer = window.setTimeout(() => {
      if (!pendingMove || pendingMove.clientMoveId !== current.clientMoveId || closedByUser) return;
      if (pendingMove.attempts < 2 && ws && ws.readyState === WebSocket.OPEN) {
        flushPendingMove();
      } else if (ws) {
        // Socket may be half-open; recycle it so welcome + resend recovers cleanly.
        try { ws.close(4000, 'Ack timeout'); } catch {}
      }
    }, ACK_RETRY_MS);
  }

  function openSocket() {
    if (closedByUser) return;
    clearTimers();
    const token = storedSeatToken(cleanCode);
    const name = storedPlayerName();
    const wsUrl = new URL(`${wsBase}/api/rooms/${encodeURIComponent(cleanCode)}/ws`);
    if (token) wsUrl.searchParams.set('token', token);
    if (name) wsUrl.searchParams.set('name', name);

    let sock;
    try {
      sock = new WebSocket(wsUrl.toString());
    } catch {
      scheduleReconnect();
      return;
    }
    ws = sock;

    sock.addEventListener('open', () => {
      if (sock !== ws) return;
      retryAttempt = 0;
      lastActivityAt = Date.now();
      handlers.onOpen?.();
      pingTimer = window.setInterval(() => {
        if (sock !== ws || sock.readyState !== WebSocket.OPEN) return;
        if (Date.now() - lastActivityAt > PONG_TIMEOUT_MS) {
          try { sock.close(4000, 'Keepalive timeout'); } catch {}
          return;
        }
        try {
          sock.send('ping');
        } catch {
          // close event will trigger reconnect
        }
      }, PING_INTERVAL_MS);
    });

    sock.addEventListener('message', (event) => {
      if (sock !== ws) return;
      lastActivityAt = Date.now();
      if (event.data === 'pong') return;

      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (msg.type === 'pong') return;

      if (msg.type === 'welcome') {
        if (msg.token) saveSeatToken(cleanCode, msg.token);
        if (pendingMove && msg.state) {
          const movesLen = Array.isArray(msg.state.moves) ? msg.state.moves.length : 0;
          if (movesLen > pendingMove.ply || msg.state.status !== 'playing' || msg.state.over) {
            clearPendingMove();
          }
        }
        handlers.onState?.(msg.state, { welcome: true });
        if (pendingMove) flushPendingMove();
      } else if (msg.type === 'ack') {
        if (pendingMove && (!msg.clientMoveId || msg.clientMoveId === pendingMove.clientMoveId)) {
          clearPendingMove();
        }
        if (msg.state) handlers.onState?.(msg.state, { welcome: false });
      } else if (msg.type === 'state') {
        if (pendingMove && msg.state && Array.isArray(msg.state.moves) && msg.state.moves.length > pendingMove.ply) {
          clearPendingMove();
        }
        handlers.onState?.(msg.state, { welcome: false });
      } else if (msg.type === 'presence') {
        handlers.onPresence?.(msg.presence);
      } else if (msg.type === 'rejected') {
        clearPendingMove();
        if (msg.state) handlers.onState?.(msg.state, { welcome: false });
        handlers.onRejected?.(msg.error, msg.message || 'Move could not be played.');
      } else if (msg.type === 'replaced') {
        closedByUser = true;
        clearTimers();
        clearPendingMove();
        handlers.onReplaced?.(msg.message || 'Opened in another tab.');
      } else if (msg.type === 'room_full') {
        closedByUser = true;
        clearTimers();
        clearPendingMove();
        handlers.onFatal?.('room_full', msg.message || 'This room is already full.');
      } else if (msg.type === 'error') {
        if (msg.code === 'not_found') closedByUser = true;
        clearPendingMove();
        handlers.onFatal?.(msg.code || 'error', msg.message || 'Unable to join this room.');
      }
    });

    sock.addEventListener('close', (event) => {
      if (sock !== ws) return;
      clearTimers();
      if (closedByUser) return;
      if (event.code === CLOSE_REPLACED) {
        closedByUser = true;
        clearPendingMove();
        handlers.onReplaced?.(event.reason || 'Opened in another tab.');
        return;
      }
      if (event.code === 4003 || event.code === 4004) {
        closedByUser = true;
        clearPendingMove();
        return;
      }
      handlers.onDisconnect?.();
      scheduleReconnect();
    });

    sock.addEventListener('error', () => {
      // close event follows and triggers reconnect
    });
  }

  function scheduleReconnect() {
    if (closedByUser) return;
    const delay = Math.min(10_000, 1000 * Math.pow(2, retryAttempt));
    retryAttempt = Math.min(retryAttempt + 1, 5);
    retryTimer = window.setTimeout(openSocket, delay);
  }

  function send(payload) {
    if (closedByUser || !ws || ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  openSocket();

  return {
    sendMove(move) {
      if (closedByUser) return false;
      const clientMoveId = `m-${Date.now().toString(36)}-${(++moveSeq).toString(36)}`;
      pendingMove = {
        type: 'move',
        from: move.from,
        to: move.to,
        promo: move.promo || null,
        ply: typeof move.ply === 'number' ? move.ply : undefined,
        clientMoveId,
        attempts: 0,
      };
      flushPendingMove();
      return true;
    },
    setName(name) {
      const clean = savePlayerName(name);
      return send({ type: 'set_name', name: clean });
    },
    resign() { return send({ type: 'resign' }); },
    offerDraw() { return send({ type: 'offer_draw' }); },
    acceptDraw() { return send({ type: 'accept_draw' }); },
    declineDraw() { return send({ type: 'decline_draw' }); },
    rematch() { return send({ type: 'rematch' }); },
    sync() { return send({ type: 'sync' }); },
    close() {
      closedByUser = true;
      clearTimers();
      clearPendingMove();
      if (ws) {
        const closing = ws;
        ws = null;
        try { closing.close(1000, 'Left room'); } catch {}
      }
    },
  };
}
