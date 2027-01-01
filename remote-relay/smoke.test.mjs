import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { generateKeyPairSync } from 'node:crypto';
import { createServer as createHttp2Server } from 'node:http2';
import { createServer } from 'node:net';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { Miniflare } from 'miniflare';
import { createLinkCipher, decodeLinkInvite, relaySocketUrl } from '../web/mobile-link-crypto.js';

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return [41842, 41843].includes(port) ? freePort() : port;
}

async function until(fn, label) {
  for (let n = 0; n < 90; n++) {
    const value = await fn();
    if (value) return value;
    await delay(70);
  }
  throw new Error('Timed out waiting for ' + label);
}

test('remote iPhone pairing, encrypted real transport, content editing, task deduplication, push, offline catch-up and revocation', async t => {
  const relay = new Miniflare({
    host: '127.0.0.1', port: await freePort(), modules: true,
    scriptPath: fileURLToPath(new URL('./worker.mjs', import.meta.url)),
    compatibilityDate: '2026-06-01',
    durableObjects: { ROOMS: { className: 'MobileRoom', useSQLite: true } },
    bindings: { MESH_REMOTE_RELAY_TOKEN: 'fixture-provision-credential' },
  });
  const sandbox = await mkdtemp(join(tmpdir(), 'mesh-mobile-link-test-'));
  // A loopback HTTP/2 stand-in for APNs records what the desktop would send to Apple.
  const pushes = [];
  let pushStatus = 200;
  const apns = createHttp2Server();
  apns.on('stream', (stream, headers) => {
    let body = '';
    stream.on('data', chunk => { body += chunk; });
    stream.on('end', () => {
      pushes.push({ headers, body: JSON.parse(body) });
      stream.respond({ ':status': pushStatus });
      stream.end(pushStatus === 200 ? '' : JSON.stringify({ reason: 'Unregistered' }));
    });
  });
  apns.listen(0, '127.0.0.1');
  await once(apns, 'listening');
  const keyFile = join(sandbox, 'apns-key.p8');
  await writeFile(keyFile, generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }));
  let service;
  const phones = [];
  t.after(async () => {
    for (const current of phones) current.socket.close();
    if (service) {
      service.server.closeAllConnections();
      await new Promise(resolve => service.server.close(resolve));
      service.studio.close();
    }
    apns.close();
    await relay.dispose();
    await rm(sandbox, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 });
  });
  const relayOrigin = (await relay.ready).origin;
  assert.equal((await fetch(relayOrigin + '/v1/mobile-link', { method: 'POST' })).status, 401);
  assert.equal((await fetch(relayOrigin + '/v1/mobile-link/' + 'a'.repeat(32) + '/revoke', { method: 'POST' })).status, 401);
  const port = await freePort();
  const lanPort = await freePort();
  const original = process.env;
  process.env = {
    ...original, AI_STUDIO_PORT: String(port), AI_STUDIO_MOBILE_PORT: String(lanPort), AI_STUDIO_HOME: sandbox,
    AI_STUDIO_RELEASE: '', MESH_REMOTE_RELAY_URL: relayOrigin, MESH_REMOTE_RELAY_TOKEN: 'fixture-provision-credential',
    MESH_APNS_KEY_FILE: keyFile, MESH_APNS_KEY_ID: 'TESTKEY123', MESH_APNS_TEAM_ID: 'TESTTEAM12',
    MESH_APNS_TOPIC: 'com.aistudio.mobile', MESH_APNS_ORIGIN: 'http://127.0.0.1:' + apns.address().port,
    AI_STUDIO_SKILLS_DIR: join(sandbox, 'skills'),
  };
  const { startDesktop } = await import('../src/desktop.ts');
  try {
    service = await startDesktop({ autoDetect: false, disableAutomations: true, databaseName: 'acceptance.sqlite' });
  } finally {
    process.env = original;
  }
  const db = service.studio.store.db;
  const origin = 'http://127.0.0.1:' + port;
  const api = async (path, body) => {
    const response = await fetch(origin + path, body === undefined ? undefined : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const result = await response.json();
    assert.ok(response.ok, JSON.stringify(result));
    return result;
  };
  const project = service.studio.createProject({
    name: 'Remote phone test', goal: 'Before', general: { name: 'Leader', modelId: 'builtin-mock' },
  });
  const runState = projectId => db.prepare('SELECT state FROM studio_runs WHERE project_id=? ORDER BY rowid DESC LIMIT 1').get(projectId)?.state;
  const idle = projectId => until(() => runState(projectId) !== 'RUNNING', 'run to finish');
  const pairingRow = () => {
    const row = db.prepare('SELECT pairing FROM studio_mobile_link WHERE id=1').get();
    return row ? JSON.parse(row.pairing) : null;
  };

  // A phone connection that records replies, live-progress frames and relay close codes.
  const openPhone = async invite => {
    const cipher = await createLinkCipher(invite.secret, invite.room, 'phone');
    const phone = { socket: undefined, replies: new Map(), progress: 0, closes: [], deviceId: crypto.randomUUID() };
    const socket = new WebSocket(relaySocketUrl(invite), ['mesh-mobile-v1', invite.token]);
    phone.socket = socket;
    phones.push(phone);
    socket.addEventListener('message', event => {
      void cipher.open(event.data).then(message => {
        if (message.type === 'reply') phone.replies.set(message.id, message);
        if (message.type === 'progress') phone.progress++;
      });
    });
    socket.addEventListener('close', event => phone.closes.push(event.code));
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', reject, { once: true });
    });
    phone.send = async (fields, id = crypto.randomUUID()) => {
      phone.replies.delete(id);
      socket.send(await cipher.seal({ ...fields, id, deviceId: phone.deviceId, at: Date.now() }));
      return until(() => phone.replies.get(id), fields.path || fields.type);
    };
    return phone;
  };

  // 1. A pairing window that nobody answers closes on the relay instead of lingering for weeks.
  process.env.MESH_LINK_INVITE_TTL_MS = '1500';
  const shortInvite = decodeLinkInvite((await api('/api/mobile/remote/invite', {})).invite);
  delete process.env.MESH_LINK_INVITE_TTL_MS;
  await until(async () => (await api('/api/mobile/remote/status')).online, 'desktop online');
  const early = await openPhone(shortInvite);
  assert.equal((await early.send({ type: 'hello' })).status, 202);
  await until(async () => !(await api('/api/mobile/remote/status')).enabled, 'expired invitation to be withdrawn');
  await until(() => early.closes.includes(4003), 'relay to close the expired phone');
  const late = await openPhone(shortInvite);
  await until(() => late.closes.includes(4003), 'expired room to refuse a late scan');
  assert.equal(late.replies.size, 0);
  await until(() => db.prepare('SELECT COUNT(*) AS n FROM studio_mobile_link_revocations').get().n === 0, 'relay room cleanup');

  // 2. Normal pairing needs explicit approval on the desktop.
  const created = await api('/api/mobile/remote/invite', {});
  const invite = decodeLinkInvite(created.invite);
  await until(async () => (await api('/api/mobile/remote/status')).online, 'desktop online');
  const phone = await openPhone(invite);
  const send = phone.send;
  assert.equal((await send({ type: 'hello' })).status, 202);
  const pending = await api('/api/mobile/remote/status');
  assert.equal(pending.pending.id, phone.deviceId);
  assert.ok(pending.invite); // Until explicit desktop approval.
  await api('/api/mobile/remote/approve', { deviceId: phone.deviceId });
  assert.equal((await api('/api/mobile/remote/status')).invite, null);
  assert.equal((await send({ type: 'hello' })).status, 200);

  // 3. Lock-screen notifications: the desktop sends the phone's registered token to Apple.
  const firstToken = 'ab'.repeat(32);
  assert.deepEqual((await send({ type: 'push-token', token: firstToken })).data, { enabled: true });

  // 4. Editing project content, with a conflict when the desktop changed it first.
  const content = '/api/mobile/projects/' + project.id + '/content';
  const expected = { name: project.name, goal: project.goal, instructions: null };
  const fields = { name: project.name, goal: 'Edited from iPhone', instructions: 'short note', expected };
  assert.equal((await send({ type: 'request', method: 'POST', path: content, body: { ...fields, workspaceDir: sandbox } })).status, 400);
  assert.equal((await send({ type: 'request', method: 'POST', path: content, body: fields })).status, 200);
  assert.equal(service.studio.project(project.id).goal, fields.goal);
  service.studio.updateProject(project.id, { goal: 'Changed on the desktop meanwhile' });
  const conflict = await send({ type: 'request', method: 'POST', path: content, body: { ...fields, goal: 'stale edit', expected: { ...expected, goal: fields.goal } } });
  assert.equal(conflict.status, 409);
  assert.equal(service.studio.project(project.id).goal, 'Changed on the desktop meanwhile');
  assert.equal((await send({ type: 'request', method: 'POST', path: '/api/mobile/remote/revoke', body: {} })).status, 403);

  // 5. Sending a task over mobile data: a retry with the same command id creates exactly one run.
  const command = { type: 'request', method: 'POST', path: '/api/projects/' + project.id + '/runs', body: { prompt: 'Return a result' } };
  const commandId = crypto.randomUUID();
  const accepted = await send(command, commandId);
  assert.equal(accepted.status, 202, JSON.stringify(accepted.data));
  await until(() => phone.progress > 0, 'live progress');
  phone.socket.close();
  const reconnected = await openPhone(invite);
  reconnected.deviceId = phone.deviceId;
  const retried = await reconnected.send(command, commandId);
  assert.equal(retried.data.id, accepted.data.id);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM studio_runs WHERE project_id=?').get(project.id).n, 1);
  await idle(project.id);
  const firstPush = await until(() => pushes.find(item => item.headers[':path'] === '/3/device/' + firstToken), 'APNs request');
  assert.equal(firstPush.headers['apns-topic'], 'com.aistudio.mobile');
  assert.equal(firstPush.headers['apns-push-type'], 'alert');
  assert.match(firstPush.headers.authorization, /^bearer [\w-]+\.[\w-]+\.[\w-]+$/);
  assert.equal(firstPush.body.projectId, project.id);
  assert.equal(firstPush.body.aps.alert.title, 'MESH');
  const first = await reconnected.send({ type: 'request', method: 'GET', path: '/api/projects/' + project.id + '?afterEventId=0' });
  assert.equal(first.status, 200);
  assert.equal(first.data.runs.length, 1);
  const cursor = first.data.events.at(-1).id;

  // 6. Offline: the phone is away while work continues and Apple reports its token as dead.
  const secondToken = 'cd'.repeat(32);
  pushStatus = 410;
  assert.equal((await reconnected.send({ type: 'push-token', token: secondToken })).status, 200);
  reconnected.socket.close();
  await api('/api/projects/' + project.id + '/runs', { prompt: 'Work while the phone is offline' });
  await idle(project.id);
  await until(() => pairingRow()?.approved?.pushToken === undefined, 'dead push token to be dropped');
  pushStatus = 200;

  // 7. Back online: progress resumes and only the missed events are fetched.
  const back = await openPhone(invite);
  back.deviceId = phone.deviceId;
  assert.equal((await back.send({ type: 'hello' })).status, 200);
  await until(() => back.progress > 0, 'progress after reconnect');
  const missed = await back.send({ type: 'request', method: 'GET', path: '/api/projects/' + project.id + '?afterEventId=' + cursor });
  assert.equal(missed.status, 200);
  assert.equal(missed.data.runs.length, 2);
  assert.ok(missed.data.events.length > 0 && missed.data.events.every(event => event.id > cursor));

  // 8. The desktop still enforces permissions and billing for everything the phone asks.
  const paid = service.studio.saveExternal('openai-api', 'gpt-4o', 'OpenAI pay-as-you-go');
  const paidProject = service.studio.createProject({ name: 'Paid project', goal: 'x', general: { name: 'Leader', modelId: paid.id } });
  const paidRun = await back.send({ type: 'request', method: 'POST', path: '/api/projects/' + paidProject.id + '/runs', body: { prompt: 'Spend money', allowPayg: true } });
  assert.equal(paidRun.status, 403);
  assert.equal(paidRun.data.code, 'PAYG_CONFIRM_REQUIRED');
  const memory = await back.send({ type: 'request', method: 'POST', path: '/api/projects/' + project.id + '/runs', body: { prompt: '记住：手机不能写全局记忆' } });
  assert.equal(memory.status, 403);
  assert.equal(memory.data.code, 'MOBILE_MEMORY_DENIED');
  assert.equal((await back.send({ type: 'request', method: 'POST', path: '/api/projects/' + project.id + '/workspace/update', body: { workspaceDir: sandbox } })).status, 403);

  // 9. Revoking from the desktop disconnects the phone and its saved credentials stop working.
  await api('/api/mobile/remote/revoke', {});
  assert.equal((await api('/api/mobile/remote/status')).device, null);
  await until(() => back.closes.includes(4003), 'relay to disconnect the revoked phone');
  const stale = await openPhone(invite);
  await until(() => stale.closes.includes(4003), 'revoked room to refuse the old phone');
  assert.equal(stale.replies.size, 0);
  assert.equal(pairingRow(), null);
  await until(() => db.prepare('SELECT COUNT(*) AS n FROM studio_mobile_link_revocations').get().n === 0, 'relay room cleanup');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM studio_mobile_link_commands').get().n, 0);
});
