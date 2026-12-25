import { DurableObject } from 'cloudflare:workers';
import {
  IDLE_TTL_MS,
  generateRoomCode,
  isValidRoomCode,
  isAllowedOrigin,
  createRoom,
  claimSeat,
  seatForToken,
  checkTimeout,
  applyMove,
  resignGame,
  offerDraw,
  respondDraw,
  requestRematch,
  nextAlarmAt,
  publicSnapshot,
} from './room-logic.js';

function corsHeaders(origin) {
  const headers = {
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Vary': 'Origin',
  };
  if (origin && isAllowedOrigin(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
  }
  return headers;
}

function jsonResponse(data, status, origin) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...corsHeaders(origin),
    },
  });
}

export class GameRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS room_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          data TEXT NOT NULL
        )
      `);
    });
  }

  loadRoom() {
    const rows = this.ctx.storage.sql
      .exec('SELECT data FROM room_state WHERE id = 1')
      .toArray();
    if (!rows.length) return null;
    try {
      return JSON.parse(rows[0].data);
    } catch {
      return null;
    }
  }

  saveRoom(room) {
    this.ctx.storage.sql.exec(
      'INSERT OR REPLACE INTO room_state (id, data) VALUES (1, ?)',
      JSON.stringify(room),
    );
  }

  async scheduleAlarm(room, now = Date.now()) {
    await this.ctx.storage.setAlarm(nextAlarmAt(room, now));
  }

  currentPresence() {
    const presence = { w: false, b: false };
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment();
      if (att && (att.seat === 'w' || att.seat === 'b')) {
        presence[att.seat] = true;
      }
    }
    return presence;
  }

  broadcastState(room, now = Date.now()) {
    const presence = this.currentPresence();
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment();
      if (!att || !att.token) continue;
      // Resolve seat from token so rematch color swaps stay accurate.
      const seat = seatForToken(room, att.token);
      if (!seat) continue;
      if (att.seat !== seat) {
        ws.serializeAttachment({ seat, token: att.token });
      }
      try {
        ws.send(JSON.stringify({
          type: 'state',
          state: publicSnapshot(room, seat, presence, now),
        }));
      } catch {
        // Socket closing; ignore.
      }
    }
  }

  broadcastPresence(room, now = Date.now()) {
    const presence = this.currentPresence();
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(JSON.stringify({ type: 'presence', presence, serverNow: now }));
      } catch {
        // Ignore closing socket.
      }
    }
  }

  async fetch(request) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '';

    // Internal creation call from Worker router
    if (request.method === 'POST' && url.pathname === '/init') {
      const body = await request.json();
      if (this.loadRoom()) {
        return Response.json({ error: 'already_exists' }, { status: 409 });
      }
      const now = Date.now();
      const allowTestClocks = this.env.ALLOW_TEST_CLOCKS === '1';
      let created;
      try {
        created = createRoom({
          code: body.code,
          color: body.color,
          timeControl: body.timeControl,
          now,
          allowTestClocks,
        });
      } catch (err) {
        return Response.json({ error: err.message || 'bad_request' }, { status: 400 });
      }
      this.saveRoom(created.room);
      await this.scheduleAlarm(created.room, now);
      return Response.json({
        code: created.room.code,
        seat: created.seat,
        token: created.token,
        timeControl: created.room.timeControl,
      });
    }

    // Room metadata check
    if (request.method === 'GET' && url.pathname === '/info') {
      const room = this.loadRoom();
      if (!room) {
        return jsonResponse({ error: 'not_found' }, 404, origin);
      }
      const now = Date.now();
      if (checkTimeout(room, now)) {
        this.saveRoom(room);
        this.broadcastState(room, now);
        await this.scheduleAlarm(room, now);
      }
      return jsonResponse({
        code: room.code,
        status: room.status,
        timeControl: room.timeControl,
        seatsFilled: { w: !!room.seats.w, b: !!room.seats.b },
      }, 200, origin);
    }

    // WebSocket upgrade
    if (request.headers.get('Upgrade')?.toLowerCase() === 'websocket') {
      const room = this.loadRoom();
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);

      if (!room) {
        this.ctx.acceptWebSocket(server);
        server.send(JSON.stringify({ type: 'error', code: 'not_found', message: 'This room was not found or has expired.' }));
        server.close(4004, 'Room not found');
        return new Response(null, { status: 101, webSocket: client });
      }

      const now = Date.now();
      checkTimeout(room, now);

      const tokenParam = url.searchParams.get('token') || '';
      const claimed = claimSeat(room, tokenParam, now);
      if (claimed.error === 'room_full') {
        this.ctx.acceptWebSocket(server);
        server.send(JSON.stringify({ type: 'room_full', message: 'This room is already full.' }));
        server.close(4003, 'Room full');
        return new Response(null, { status: 101, webSocket: client });
      }

      // Close any stale socket held by the same seat token so presence stays 1:1.
      for (const existing of this.ctx.getWebSockets()) {
        const att = existing.deserializeAttachment();
        if (att && att.token === claimed.token) {
          try { existing.close(1000, 'Replaced by new connection'); } catch {}
        }
      }

      this.ctx.acceptWebSocket(server);
      server.serializeAttachment({ seat: claimed.seat, token: claimed.token });

      this.saveRoom(room);
      await this.scheduleAlarm(room, now);

      const presence = this.currentPresence();
      server.send(JSON.stringify({
        type: 'welcome',
        seat: claimed.seat,
        token: claimed.token,
        state: publicSnapshot(room, claimed.seat, presence, now),
      }));

      // Notify opponent (and sync status if room transitioned waiting -> playing).
      this.broadcastState(room, now);

      return new Response(null, { status: 101, webSocket: client });
    }

    return new Response('Not found', { status: 404 });
  }

  async webSocketMessage(ws, raw) {
    const room = this.loadRoom();
    if (!room) {
      ws.send(JSON.stringify({ type: 'error', code: 'not_found', message: 'Room expired.' }));
      ws.close(4004, 'Room expired');
      return;
    }

    const att = ws.deserializeAttachment();
    const seat = att?.token ? seatForToken(room, att.token) : null;
    if (!seat) {
      ws.close(4001, 'Unauthorized');
      return;
    }

    let msg;
    try {
      msg = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw));
    } catch {
      return;
    }

    const now = Date.now();
    if (msg.type === 'ping') {
      ws.send(JSON.stringify({ type: 'pong', serverNow: now }));
      return;
    }

    let changed = false;
    if (msg.type === 'move') {
      const res = applyMove(room, seat, msg, now);
      if (res.ok || res.timedOut) changed = true;
      else {
        ws.send(JSON.stringify({
          type: 'rejected',
          error: res.error,
          state: publicSnapshot(room, seat, this.currentPresence(), now),
        }));
        return;
      }
    } else if (msg.type === 'resign') {
      const res = resignGame(room, seat, now);
      if (res.ok || res.timedOut) changed = true;
    } else if (msg.type === 'offer_draw') {
      const res = offerDraw(room, seat, now);
      if (res.ok || res.timedOut) changed = true;
    } else if (msg.type === 'accept_draw') {
      const res = respondDraw(room, seat, true, now);
      if (res.ok || res.timedOut) changed = true;
    } else if (msg.type === 'decline_draw') {
      const res = respondDraw(room, seat, false, now);
      if (res.ok || res.timedOut) changed = true;
    } else if (msg.type === 'rematch') {
      const res = requestRematch(room, seat, now);
      if (res.ok) changed = true;
    } else if (msg.type === 'sync') {
      if (checkTimeout(room, now)) changed = true;
      else {
        ws.send(JSON.stringify({
          type: 'state',
          state: publicSnapshot(room, seat, this.currentPresence(), now),
        }));
        return;
      }
    }

    if (changed) {
      this.saveRoom(room);
      await this.scheduleAlarm(room, now);
      this.broadcastState(room, now);
    }
  }

  async webSocketClose(ws) {
    const room = this.loadRoom();
    if (!room) return;
    this.broadcastPresence(room, Date.now());
  }

  async webSocketError(ws) {
    try { ws.close(1011, 'Socket error'); } catch {}
    const room = this.loadRoom();
    if (!room) return;
    this.broadcastPresence(room, Date.now());
  }

  async alarm() {
    const room = this.loadRoom();
    if (!room) return;
    const now = Date.now();

    if (checkTimeout(room, now)) {
      this.saveRoom(room);
      this.broadcastState(room, now);
      await this.scheduleAlarm(room, now);
      return;
    }

    if (now >= room.lastActivityAt + IDLE_TTL_MS) {
      for (const ws of this.ctx.getWebSockets()) {
        try { ws.close(1000, 'Room expired'); } catch {}
      }
      await this.ctx.storage.deleteAll();
      return;
    }

    await this.scheduleAlarm(room, now);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '';

    if (request.method === 'OPTIONS') {
      if (origin && !isAllowedOrigin(origin)) {
        return new Response('Forbidden origin', { status: 403 });
      }
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    if (url.pathname === '/health' && request.method === 'GET') {
      return jsonResponse({ ok: true, service: 'solstice-rooms' }, 200, origin);
    }

    // Enforce origin check when Origin header is present (browsers always send it on CORS & WS).
    if (origin && !isAllowedOrigin(origin)) {
      return new Response('Forbidden origin', { status: 403 });
    }

    // POST /api/rooms -> create a new room
    if (url.pathname === '/api/rooms' && request.method === 'POST') {
      let body = {};
      try {
        body = await request.json();
      } catch {
        return jsonResponse({ error: 'invalid_json' }, 400, origin);
      }

      // Retry on vanishingly rare room code collision.
      for (let attempt = 0; attempt < 4; attempt++) {
        const code = generateRoomCode();
        const stub = env.GAME_ROOMS.getByName(code);
        const res = await stub.fetch('https://room/init', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            code,
            color: body.color || 'random',
            timeControl: body.timeControl || '5+3',
          }),
        });
        if (res.status === 409) continue;
        const payload = await res.json();
        return jsonResponse(payload, res.status, origin);
      }
      return jsonResponse({ error: 'could_not_allocate_room' }, 503, origin);
    }

    // GET /api/rooms/:code or /api/rooms/:code/ws
    const match = url.pathname.match(/^\/api\/rooms\/([A-Za-z0-9]+)(\/ws)?$/);
    if (match) {
      const code = match[1].toUpperCase();
      if (!isValidRoomCode(code)) {
        return jsonResponse({ error: 'invalid_room_code' }, 400, origin);
      }
      const stub = env.GAME_ROOMS.getByName(code);
      if (match[2] === '/ws') {
        const wsUrl = new URL(request.url);
        wsUrl.pathname = '/ws';
        return stub.fetch(new Request(wsUrl.toString(), request));
      }
      if (request.method === 'GET') {
        return stub.fetch('https://room/info', {
          method: 'GET',
          headers: origin ? { Origin: origin } : {},
        });
      }
    }

    return jsonResponse({ error: 'not_found' }, 404, origin);
  },
};
