const encoder = new TextEncoder();
const maxFrame = 512 * 1024;
const idleLifetime = 30 * 24 * 60 * 60_000;
const tokenShape = /^[A-Za-z0-9_-]{43}$/;

function randomToken(size) {
  const bytes = crypto.getRandomValues(new Uint8Array(size));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function digest(value) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
}

function sameDigest(a, b) {
  let different = 0;
  for (let i = 0; i < 32; i++) different |= a[i] ^ b[i];
  return different === 0;
}

async function provisioned(request, env) {
  const credential = request.headers.get('authorization') || '';
  return Boolean(env.MESH_REMOTE_RELAY_TOKEN) && credential.length <= 512 && sameDigest(
    await digest(credential), await digest('Bearer ' + env.MESH_REMOTE_RELAY_TOKEN),
  );
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    const revoking = request.method === 'POST' ? path.match(/^\/v1\/mobile-link\/([A-Za-z0-9_-]{32})\/revoke$/)?.[1] : undefined;
    if (revoking) {
      if (!await provisioned(request, env)) return new Response('Unauthorized', { status: 401 });
      return env.ROOMS.getByName(revoking).fetch('https://room/revoke', { method: 'POST' });
    }
    if (request.method === 'POST' && path === '/v1/mobile-link') {
      if (!await provisioned(request, env)) return new Response('Unauthorized', { status: 401 });
      const room = randomToken(24);
      const desktop = randomToken(32);
      const phone = randomToken(32);
      const result = await env.ROOMS.getByName(room).fetch('https://room/init', {
        method: 'POST', body: JSON.stringify({ desktop, phone }),
      });
      if (!result.ok) return new Response('Could not provision room', { status: 502 });
      return Response.json({ room, desktop, phone }, { headers: { 'Cache-Control': 'no-store' } });
    }
    const room = path.match(/^\/v1\/mobile-link\/([A-Za-z0-9_-]{32})$/)?.[1];
    if (!room || request.method !== 'GET' || request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Not found', { status: 404 });
    }
    const [protocol, token, extra] = (request.headers.get('sec-websocket-protocol') || '').split(',').map(part => part.trim());
    if (protocol !== 'mesh-mobile-v1' || !tokenShape.test(token || '') || extra !== undefined) {
      return new Response('Unauthorized', { status: 401 });
    }
    return env.ROOMS.getByName(room).fetch(request);
  },
};

export class MobileRoom {
  constructor(context) {
    this.context = context;
    this.rate = new WeakMap();
  }

  async fetch(request) {
    const path = new URL(request.url).pathname;
    const tokens = await this.context.storage.get('tokens');
    if (path === '/revoke' && request.method === 'POST') {
      // Close every connection first so an offline-then-online phone learns that this pairing is gone.
      for (const current of this.context.getWebSockets()) current.close(4003, 'Pairing revoked');
      await this.context.storage.deleteAlarm();
      await this.context.storage.deleteAll();
      return new Response(null, { status: 204 });
    }
    if (path === '/init' && request.method === 'POST' && !tokens) {
      const { desktop, phone } = await request.json();
      await this.context.storage.put('tokens', { desktop: await digest(desktop), phone: await digest(phone) });
      await this.context.storage.setAlarm(Date.now() + idleLifetime);
      return new Response(null, { status: 204 });
    }
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') return new Response('Not found', { status: 404 });
    if (!tokens) {
      // Revoked, expired and never-issued rooms answer identically, so a stale phone can clear its saved pairing.
      const gone = new WebSocketPair();
      gone[1].accept();
      gone[1].close(4003, 'Pairing revoked');
      return new Response(null, { status: 101, webSocket: gone[0], headers: { 'Sec-WebSocket-Protocol': 'mesh-mobile-v1' } });
    }
    const candidate = await digest((request.headers.get('sec-websocket-protocol') || '').split(',')[1].trim());
    const role = sameDigest(candidate, tokens.desktop) ? 'desktop' : sameDigest(candidate, tokens.phone) ? 'phone' : null;
    if (!role) return new Response('Unauthorized', { status: 401 });
    const pair = new WebSocketPair();
    for (const current of this.context.getWebSockets(role)) current.close(4001, 'Connection replaced');
    this.context.acceptWebSocket(pair[1], [role]);
    if (role === 'desktop') await this.context.storage.setAlarm(Date.now() + idleLifetime);
    return new Response(null, { status: 101, webSocket: pair[0], headers: { 'Sec-WebSocket-Protocol': 'mesh-mobile-v1' } });
  }

  webSocketMessage(socket, frame) {
    if (typeof frame !== 'string' || frame.length > maxFrame) {
      socket.close(1009, 'Message too large');
      return;
    }
    const window = Math.floor(Date.now() / 1000);
    const previous = this.rate.get(socket);
    const count = previous?.window === window ? previous.count + 1 : 1;
    this.rate.set(socket, { window, count });
    if (count > 30) {
      socket.close(1008, 'Too many messages');
      return;
    }
    const target = this.context.getTags(socket).includes('desktop') ? 'phone' : 'desktop';
    for (const peer of this.context.getWebSockets(target)) {
      if (peer.readyState === WebSocket.OPEN) peer.send(frame);
    }
  }

  async alarm() {
    if (this.context.getWebSockets('desktop').some(socket => socket.readyState === WebSocket.OPEN)) {
      await this.context.storage.setAlarm(Date.now() + idleLifetime);
      return;
    }
    for (const socket of this.context.getWebSockets()) socket.close(4002, 'Room expired');
    await this.context.storage.deleteAll();
  }
}
