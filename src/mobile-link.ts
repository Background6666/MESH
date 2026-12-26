import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { StudioError } from './types.ts';
import type { MobileSession } from './mobile-bridge.ts';
import { configuredApplePush } from './mobile-apple-push.ts';
import { createLinkCipher, encodeLinkInvite, newLinkSecret, relayOrigin, relaySocketUrl } from '../web/mobile-link-crypto.js';

type Pairing = {
  relay: string; room: string; desktop: string; phone: string; secret: string; expires: number;
  approved?: { id: string; name: string; createdAt: string; pushToken?: string; notifiedThrough?: number };
};
type Command = { id: string; at: number; type: string; deviceId: string; name?: string; method?: string; path?: string; body?: unknown; token?: string };
type Reply = { status: number; data: unknown };
type Handler = (req: IncomingMessage, res: ServerResponse, session: MobileSession) => void;

const tenMinutes = 10 * 60_000;
// Tests may shorten the pairing window; it can never be longer than ten minutes.
const inviteLifetime = () => {
  const value = Number(process.env.MESH_LINK_INVITE_TTL_MS);
  return Number.isFinite(value) && value >= 1000 && value <= tenMinutes ? value : tenMinutes;
};
const guid = /^[a-f0-9-]{36}$/;
const allowedContent = /^\/api\/mobile\/projects\/[a-f0-9-]+\/content$/;
const allowedPost = /^\/api\/projects\/[a-f0-9-]+\/(?:runs(?:\/[a-f0-9-]+\/(?:steer|pause|stop|resume|approve-plan|staffing-approval|budget|rework))?|approvals\/[a-f0-9-]+\/resolve|draft-brief)$/;
const allowedGet = /^\/api\/projects\/[a-f0-9-]+(?:\/runs\/[a-f0-9-]+\/checkpoint)?$/;
const mobileReads = new Set(['/api/mobile/me', '/api/mobile/projects', '/api/mobile/blockers', '/api/health', '/api/state', '/api/accounts', '/api/reminders']);
// Reminders are shared with the phone: it may add, snooze, dismiss and delete them.
const allowedReminder = /^\/api\/reminders(?:\/[a-f0-9-]+\/(?:dismiss|snooze|delete))?$/;

export class MobileLink {
  private readonly db: DatabaseSync;
  private readonly handler: Handler;
  private readonly relay: string | undefined;
  private readonly provisionToken: string | undefined;
  private readonly loopbackSecret = newLinkSecret();
  private readonly applePush: ReturnType<typeof configuredApplePush>;
  private notifying = false;
  private socket?: WebSocket;
  private listener?: Server;
  private listenerReady?: Promise<number>;
  private reconnect?: ReturnType<typeof setTimeout>;
  private expiry?: ReturnType<typeof setTimeout>;
  private revokeRetry?: ReturnType<typeof setTimeout>;
  private flushing = false;
  private clock?: ReturnType<typeof setInterval>;
  private attempt = 0;
  private lastVersion = '';
  private lastContact = 0;
  private lastPhoneMessage = 0;
  private listening = false;
  private pairing: Pairing | undefined;
  private pending?: { id: string; name: string };

  constructor(db: DatabaseSync, handler: Handler, relay?: string, provisionToken?: string) {
    this.db = db;
    this.handler = handler;
    this.relay = relay;
    this.provisionToken = provisionToken;
    try { this.applePush = configuredApplePush(); }
    catch { console.warn('MESH iPhone 通知配置无法加载。'); }
    db.exec(`
      CREATE TABLE IF NOT EXISTS studio_mobile_link (
        id INTEGER PRIMARY KEY CHECK(id=1), pairing TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS studio_mobile_link_commands (
        room TEXT NOT NULL, id TEXT NOT NULL, fingerprint TEXT NOT NULL, reply TEXT, created INTEGER NOT NULL,
        PRIMARY KEY (room,id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS studio_mobile_link_revocations (
        room TEXT PRIMARY KEY, relay TEXT NOT NULL, created INTEGER NOT NULL
      ) STRICT;
    `);
    const row = db.prepare('SELECT pairing FROM studio_mobile_link WHERE id=1').get();
    if (typeof row?.pairing === 'string') this.pairing = JSON.parse(row.pairing);
    if (this.pairing && !this.pairing.approved && this.pairing.expires <= Date.now()) this.revoke();
    if (this.pairing && (this.pairing.approved || this.pairing.expires > Date.now())) {
      this.armExpiry(this.pairing);
      void this.connect(this.pairing).catch(() => console.warn('MESH iPhone 远程通道无法初始化。'));
    }
    void this.flushRevocations();
  }

  status(includeInvite = false) {
    const item = this.pairing;
    return {
      configured: Boolean(this.relay && this.provisionToken),
      enabled: Boolean(item),
      online: this.socket?.readyState === WebSocket.OPEN,
      device: item?.approved?.name ?? null,
      pending: this.pending ?? null,
      invite: includeInvite && item && !item.approved && item.expires > Date.now()
        ? encodeLinkInvite({ relay: item.relay, room: item.room, token: item.phone, secret: item.secret, expires: item.expires }) : null,
      expires: item?.expires ?? null,
    };
  }

  async invite() {
    if (!this.relay || !this.provisionToken) throw new StudioError('INVALID_INPUT', '请先配置远程中继地址与部署凭据。');
    if (this.pairing?.approved || this.listening) throw new StudioError('INVALID_STATE', '请先撤销已绑定的设备，或等待本次配对码生成。');
    this.listening = true;
    try {
      const relay = relayOrigin(this.relay, true);
      const result = await fetch(new URL('/v1/mobile-link', relay), {
        method: 'POST', headers: { Authorization: 'Bearer ' + this.provisionToken },
        signal: AbortSignal.timeout(7000), redirect: 'error',
      });
      if (!result.ok) throw new StudioError('INVALID_STATE', '远程中继未能生成配对码。');
      const { room, desktop, phone } = await result.json() as Partial<Pairing>;
      if (!room || !desktop || !phone || !/^[A-Za-z0-9_-]{32}$/.test(room)
        || !/^[A-Za-z0-9_-]{43}$/.test(desktop) || !/^[A-Za-z0-9_-]{43}$/.test(phone)) {
        throw new StudioError('INVALID_STATE', '远程中继返回了无效的配对数据。');
      }
      this.revoke();
      const pairing = { relay, room, desktop, phone, secret: newLinkSecret(), expires: Date.now() + inviteLifetime() };
      this.save(pairing);
      this.armExpiry(pairing);
      await this.connect(pairing);
      return this.status(true);
    } finally {
      this.listening = false;
    }
  }

  approve(deviceId: unknown) {
    const item = this.pairing;
    if (!item || item.approved || item.expires <= Date.now() || !this.pending || this.pending.id !== deviceId) {
      throw new StudioError('INVALID_STATE', '该配对请求已失效。');
    }
    // Retain the object identity used by the connection's lifecycle guard.
    clearTimeout(this.expiry);
    item.approved = { ...this.pending, createdAt: new Date().toISOString() };
    this.pending = undefined;
    this.save(item);
    return this.status();
  }

  revoke() {
    const old = this.pairing;
    this.close();
    if (old) {
      this.db.prepare('DELETE FROM studio_mobile_link_commands WHERE room=?').run(old.room);
      // The relay room is deleted too, so the old phone is disconnected and can never operate again.
      this.db.prepare('INSERT OR REPLACE INTO studio_mobile_link_revocations (room,relay,created) VALUES (?,?,?)').run(old.room, old.relay, Date.now());
    }
    this.db.prepare('DELETE FROM studio_mobile_link WHERE id=1').run();
    this.pairing = undefined;
    this.pending = undefined;
    void this.flushRevocations();
    return this.status();
  }

  // An unanswered invitation must not leave a usable room on the relay after its short window ends.
  private armExpiry(pairing: Pairing) {
    clearTimeout(this.expiry);
    if (pairing.approved) return;
    this.expiry = setTimeout(() => {
      if (this.pairing === pairing && !pairing.approved) this.revoke();
    }, Math.max(0, pairing.expires - Date.now()) + 50);
    this.expiry.unref();
  }

  private async flushRevocations() {
    if (this.flushing || !this.provisionToken) return;
    const rows = this.db.prepare('SELECT room,relay FROM studio_mobile_link_revocations ORDER BY created LIMIT 20')
      .all() as Array<{ room: string; relay: string }>;
    if (!rows.length) return;
    this.flushing = true;
    let remaining = false;
    try {
      for (const item of rows) {
        try {
          const result = await fetch(new URL(`/v1/mobile-link/${item.room}/revoke`, relayOrigin(item.relay, true)), {
            method: 'POST', headers: { Authorization: 'Bearer ' + this.provisionToken },
            signal: AbortSignal.timeout(7000), redirect: 'error',
          });
          await result.arrayBuffer();
          if (result.ok) this.db.prepare('DELETE FROM studio_mobile_link_revocations WHERE room=?').run(item.room);
          else remaining = true;
        } catch {
          remaining = true;
        }
      }
    } finally {
      this.flushing = false;
    }
    if (remaining || this.db.prepare('SELECT 1 FROM studio_mobile_link_revocations LIMIT 1').get()) {
      clearTimeout(this.revokeRetry);
      this.revokeRetry = setTimeout(() => void this.flushRevocations(), 30_000);
      this.revokeRetry.unref();
    }
  }

  close() {
    clearInterval(this.clock);
    clearTimeout(this.reconnect);
    clearTimeout(this.expiry);
    clearTimeout(this.revokeRetry);
    const socket = this.socket;
    this.socket = undefined;
    socket?.close();
    this.listener?.close();
    this.listener?.closeAllConnections();
    this.listener = undefined;
    this.listenerReady = undefined;
    this.lastPhoneMessage = 0;
    this.lastContact = 0;
    this.attempt = 0;
  }

  private save(pairing: Pairing) {
    this.db.prepare('INSERT OR REPLACE INTO studio_mobile_link (id,pairing) VALUES (1,?)').run(JSON.stringify(pairing));
    this.pairing = pairing;
  }

  private async connect(pairing: Pairing) {
    const cipher = await createLinkCipher(pairing.secret, pairing.room, 'desktop');
    if (this.pairing !== pairing) return;
    const socket = new WebSocket(relaySocketUrl(pairing), ['mesh-mobile-v1', pairing.desktop]);
    this.socket = socket;
    const send = async (value: unknown) => {
      const frame = await cipher.seal(value);
      if (this.socket === socket && socket.readyState === WebSocket.OPEN && frame.length <= 512 * 1024) socket.send(frame);
    };
    socket.addEventListener('open', () => {
      this.attempt = 0;
      this.lastVersion = '';
      clearInterval(this.clock);
      this.clock = setInterval(() => {
        if (!pairing.approved) return;
        void this.checkNotifications(pairing);
        if (Date.now() - this.lastPhoneMessage > 25_000) return;
        const event = this.db.prepare('SELECT IFNULL(MAX(id),0) AS latest FROM studio_events').get();
        const version = String(event?.latest || 0);
        if (version === this.lastVersion && Date.now() - this.lastContact < 12_000) return;
        this.lastVersion = version;
        this.lastContact = Date.now();
        void send({ type: 'progress', version }).catch(() => {});
      }, 500).unref();
    });
    socket.addEventListener('message', event => {
      if (this.socket !== socket || typeof event.data !== 'string') return;
      void cipher.open(event.data).then(async (command: Command) => {
        if (!command || !guid.test(command.id) || !guid.test(command.deviceId)
          || !Number.isSafeInteger(command.at) || Math.abs(Date.now() - command.at) > 120_000) return;
        const sendReply = async (reply: Reply) => {
          const result = JSON.stringify(reply.data ?? null);
          await send({ type: 'reply', id: command.id, ...(result.length > 115_000
            ? { status: 413, data: { error: '该响应过长，请缩小查看范围。' } } : reply) });
        };
        if (this.pairing !== pairing || this.socket !== socket) return;
        if (!pairing.approved) {
          if (pairing.expires <= Date.now() || command.type !== 'hello') return;
          this.pending ??= { id: command.deviceId, name: typeof command.name === 'string' ? command.name.slice(0, 40) : 'iPhone' };
          return sendReply({ status: 202, data: { pending: true } });
        }
        if (command.deviceId !== pairing.approved.id) return;
        this.lastPhoneMessage = Date.now();
        if (command.type === 'hello') {
          // A (re)connecting phone gets the latest progress marker right away, even if nothing changed while it was away.
          this.lastVersion = '';
          return sendReply({ status: 200, data: { paired: true } });
        }
        if (command.type === 'push-token') {
          if (typeof command.token !== 'string' || !/^[a-fA-F0-9]{64,400}$/.test(command.token)) {
            return sendReply({ status: 400, data: { error: 'iPhone 推送凭据无效。' } });
          }
          if (pairing.approved.pushToken !== command.token) {
            pairing.approved.pushToken = command.token;
            pairing.approved.notifiedThrough = Number(this.db.prepare('SELECT IFNULL(MAX(id),0) AS latest FROM studio_events').get()?.latest || 0);
            this.save(pairing);
          }
          return sendReply({ status: 200, data: { enabled: Boolean(this.applePush) } });
        }
        if (command.type !== 'request') return;
        return sendReply(await this.request(pairing, command));
      }).catch(() => {}); // Invalid envelopes and expired messages never reach the local API.
    });
    socket.addEventListener('close', event => {
      if (this.socket !== socket) return;
      clearInterval(this.clock);
      this.socket = undefined;
      if (this.pairing !== pairing || event.code === 4001 || event.code === 4002 || event.code === 4003
        || (!pairing.approved && pairing.expires <= Date.now())) return;
      const wait = Math.min(1000 * 2 ** this.attempt++, 15_000);
      this.reconnect = setTimeout(() => void this.connect(pairing).catch(() => {}), wait).unref();
    });
  }

  private async checkNotifications(pairing: Pairing) {
    const device = pairing.approved;
    if (!device?.pushToken || !this.applePush || this.notifying) return;
    const events = this.db.prepare(`
      SELECT e.id,e.kind,e.run_id,r.project_id FROM studio_events e JOIN studio_runs r ON r.id=e.run_id
      WHERE e.id>? AND e.kind IN ('FINAL_REPLY','PROJECT_PAUSED','APPROVAL_REQUIRED','PLAN_APPROVAL_REQUIRED','STAFFING_APPROVAL_REQUIRED')
      ORDER BY e.id LIMIT 10
    `).all(device.notifiedThrough ?? 0) as Array<{ id: number; kind: string; run_id: string; project_id: string }>;
    if (!events.length) return;
    this.notifying = true;
    try {
      for (const event of events) {
        if (this.pairing !== pairing) break;
        await this.applePush({ deviceToken: device.pushToken, projectId: event.project_id, runId: event.run_id, kind: event.kind });
        if (this.pairing !== pairing) break;
        device.notifiedThrough = event.id;
        this.save(pairing);
      }
    } catch (error) {
      if ((error as { unregistered?: boolean })?.unregistered && this.pairing === pairing) {
        // Apple says this token is permanently dead; stop retrying and wait for the phone to register again.
        delete device.pushToken;
        this.save(pairing);
        return;
      }
      // Retry with the next polling window after a short backoff.
      await new Promise<void>(resolve => setTimeout(resolve, 30_000).unref());
    } finally {
      this.notifying = false;
    }
  }

  private loopback() {
    if (this.listenerReady) return this.listenerReady;
    this.listenerReady = new Promise<number>((resolve, reject) => {
      const listener = createServer((req, res) => {
        const peer = this.pairing?.approved;
        const key = req.headers['x-mesh-link-loopback'];
        if (!peer || typeof key !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(key)
          || !timingSafeEqual(Buffer.from(key), Buffer.from(this.loopbackSecret))) {
          res.writeHead(403).end();
          return;
        }
        this.handler(req, res, {
          id: peer.id, deviceName: peer.name, csrfToken: this.loopbackSecret,
          createdAt: peer.createdAt, lastSeenAt: new Date().toISOString(), selectedProjectId: null,
        });
      });
      this.listener = listener;
      listener.once('error', reject);
      listener.listen(0, '127.0.0.1', () => {
        const address = listener.address();
        if (address && typeof address === 'object') resolve(address.port);
        else reject(new Error('无法建立本机远程通道。'));
      });
    });
    return this.listenerReady;
  }

  private async request(pairing: Pairing, command: Command): Promise<Reply> {
    const path = command.path;
    const method = command.method;
    if (typeof path !== 'string' || path.length > 512 || !/^\/api\/[a-zA-Z0-9/_.?=&-]+$/.test(path)) {
      return { status: 400, data: { error: '远程接口无效。' } };
    }
    const route = new URL(path, 'http://127.0.0.1').pathname;
    const edit = allowedContent.test(route);
    const writes = method === 'POST';
    const allowed = method === 'GET' ? mobileReads.has(route) || allowedGet.test(route) : writes && (edit || allowedPost.test(route) || allowedReminder.test(route));
    if (!allowed) return { status: 403, data: { error: '此操作须在桌面端完成。' } };
    const payload = command.body;
    if (writes && (!payload || typeof payload !== 'object' || Array.isArray(payload) || JSON.stringify(payload).length > 64 * 1024)) {
      return { status: 400, data: { error: '远程请求内容无效或过长。' } };
    }
    const body = writes ? JSON.stringify(edit ? payload : { ...payload, allowPayg: false, allowHostWide: false }) : undefined;
    const key = createHash('sha256').update(path + '\n' + (body ?? '')).digest('hex');
    if (writes) {
      const previous = this.db.prepare('SELECT fingerprint,reply FROM studio_mobile_link_commands WHERE room=? AND id=?').get(pairing.room, command.id);
      if (previous) return key === previous.fingerprint && typeof previous.reply === 'string'
        ? JSON.parse(previous.reply) : { status: 409, data: { error: '指令正在处理或状态待确认，请查看当前任务记录。' } };
      this.db.prepare('DELETE FROM studio_mobile_link_commands WHERE room=? AND created<?').run(pairing.room, Date.now() - 7 * 24 * 60 * 60_000);
      this.db.prepare('INSERT INTO studio_mobile_link_commands (room,id,fingerprint,created) VALUES (?,?,?,?)').run(pairing.room, command.id, key, Date.now());
    }
    let reply: Reply;
    try {
      const port = await this.loopback();
      if (this.pairing !== pairing) return { status: 403, data: { error: '该设备已撤销。' } };
      const res = await fetch('http://127.0.0.1:' + port + path, {
        method, body, redirect: 'error',
        headers: { 'x-mesh-link-loopback': this.loopbackSecret, 'x-mesh-csrf': this.loopbackSecret, 'content-type': 'application/json' },
        signal: AbortSignal.timeout(20_000),
      });
      reply = { status: res.status, data: await res.json() };
    } catch {
      // A lost HTTP response can follow a committed write. Keep the request recorded.
      return { status: 503, data: { error: '电脑未确认此操作，请查看该项目的最新状态。' } };
    }
    if (writes && this.pairing === pairing) this.db.prepare('UPDATE studio_mobile_link_commands SET reply=? WHERE room=? AND id=?')
      .run(JSON.stringify(reply), pairing.room, command.id);
    return reply;
  }
}
