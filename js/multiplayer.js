// js/multiplayer.js — Online 1v1 multiplayer client for Solstice Rooms Worker.

export const DEFAULT_MP_URL = 'https://solstice-rooms.javahax.workers.dev';
const PROD_ORIGIN = 'https://solstice-chess.pages.dev';
const TOKEN_PREFIX = 'solstice-mp-token:';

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

export async function createOnlineRoom({ color = 'random', timeControl = '5+3' } = {}) {
  const base = getWorkerBaseUrl();
  const res = await fetch(`${base}/api/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ color, timeControl }),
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

  function clearTimers() {
    clearTimeout(retryTimer);
    clearInterval(pingTimer);
    retryTimer = 0;
    pingTimer = 0;
  }

  function openSocket() {
    if (closedByUser) return;
    clearTimers();
    const token = storedSeatToken(cleanCode);
    const wsUrl = new URL(`${wsBase}/api/rooms/${encodeURIComponent(cleanCode)}/ws`);
    if (token) wsUrl.searchParams.set('token', token);

    try {
      ws = new WebSocket(wsUrl.toString());
    } catch {
      scheduleReconnect();
      return;
    }

    ws.addEventListener('open', () => {
      retryAttempt = 0;
      handlers.onOpen?.();
      pingTimer = window.setInterval(() => {
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'ping' }));
        }
      }, 25_000);
    });

    ws.addEventListener('message', (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (msg.type === 'welcome') {
        if (msg.token) saveSeatToken(cleanCode, msg.token);
        handlers.onState?.(msg.state, { welcome: true });
      } else if (msg.type === 'state') {
        handlers.onState?.(msg.state, { welcome: false });
      } else if (msg.type === 'presence') {
        handlers.onPresence?.(msg.presence);
      } else if (msg.type === 'rejected') {
        if (msg.state) handlers.onState?.(msg.state, { welcome: false });
        handlers.onRejected?.(msg.error);
      } else if (msg.type === 'room_full') {
        closedByUser = true;
        handlers.onFatal?.('room_full', msg.message || 'This room is already full.');
      } else if (msg.type === 'error') {
        if (msg.code === 'not_found') closedByUser = true;
        handlers.onFatal?.(msg.code || 'error', msg.message || 'Unable to join this room.');
      }
    });

    ws.addEventListener('close', (event) => {
      clearTimers();
      if (closedByUser) return;
      if (event.code === 4003 || event.code === 4004) {
        closedByUser = true;
        return;
      }
      handlers.onDisconnect?.();
      scheduleReconnect();
    });

    ws.addEventListener('error', () => {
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
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify(payload));
    return true;
  }

  openSocket();

  return {
    sendMove(move) {
      return send({ type: 'move', from: move.from, to: move.to, promo: move.promo || null });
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
      if (ws) {
        try { ws.close(1000, 'Left room'); } catch {}
        ws = null;
      }
    },
  };
}
