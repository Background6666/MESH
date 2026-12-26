// Real acceptance of MESH self-update with the real MESH server, in a throwaway install. Nothing here touches
// D:/AI Studio/release.json, the real releases, the 41842 service or the real database, and no model is called.
//
// It copies this checkout into <tmp>/releases/v9.9.1, starts it through its normal entry point, creates a project, then
// updates through the HTTP API exactly as the UI does: once to a good build (v9.9.2) and once to a build that cannot
// start (v9.9.3), which must roll back to v9.9.2. Each time it checks the project is still there.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listBuildFiles } from '../src/self-update.ts';

const repo = fileURLToPath(new URL('..', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'mesh-self-update-real-'));
const started = Date.now();
let port = 0;
const origin = () => 'http://127.0.0.1:' + port;

async function freePort() {
  const server = createServer();
  await new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok));
  const value = server.address().port;
  await new Promise(ok => server.close(ok));
  return value;
}
function copyBuild(target, version, breakStart = false) {
  for (const file of listBuildFiles(repo)) {
    mkdirSync(dirname(join(target, file.rel)), { recursive: true });
    copyFileSync(join(repo, file.rel), join(target, file.rel));
  }
  const pkg = JSON.parse(readFileSync(join(target, 'package.json'), 'utf8'));
  writeFileSync(join(target, 'package.json'), JSON.stringify({ ...pkg, version }, null, 2));
  if (breakStart) writeFileSync(join(target, 'src', 'desktop.ts'), "throw new Error('smoke: this build cannot start');\n" + readFileSync(join(target, 'src', 'desktop.ts'), 'utf8'));
}
async function api(path, payload) {
  const res = await fetch(origin() + path, {
    ...(payload === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json', origin: origin() }, body: JSON.stringify(payload) }),
    signal: AbortSignal.timeout(20_000),
  });
  const data = await res.json();
  assert.ok(res.ok, path + ' HTTP ' + res.status + ' ' + (data.error ?? ''));
  return data;
}
async function waitHealth(version, ms = 60_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const health = await api('/api/health');
      if (health.version === version) return;
    } catch {}
    await new Promise(ok => setTimeout(ok, 300));
  }
  throw new Error(version + ' did not answer');
}
// Polls like the UI: errors while the server restarts are expected.
async function waitResult(ms = 150_000) {
  const end = Date.now() + ms;
  let restartPolls = 0;
  while (Date.now() < end) {
    try {
      const info = await api('/api/self-update');
      if (info.status && info.status.result !== 'running') return { status: info.status, restartPolls };
    } catch {
      restartPolls += 1;
    }
    await new Promise(ok => setTimeout(ok, 500));
  }
  throw new Error('update did not finish');
}
function serverPid() {
  try {
    const status = JSON.parse(readFileSync(join(root, 'data', 'self-update', 'status.json'), 'utf8'));
    return status;
  } catch {
    return null;
  }
}

let oldServer = null;
try {
  port = await freePort();
  const env = { ...process.env, AI_STUDIO_PORT: String(port), AI_STUDIO_MOBILE_PORT: String(await freePort()),
    AI_STUDIO_SKILLS_DIR: join(root, 'skills'), MESH_AUTODETECT: '0', MESH_DISABLE_AUTOMATIONS: '1', AI_STUDIO_RELEASE: 'v9.9.1' };
  for (const key of Object.keys(env)) if (key.startsWith('MESH_APNS_') || key.startsWith('MESH_REMOTE_RELAY_') || key === 'AI_STUDIO_HOME') delete env[key];
  copyBuild(join(root, 'releases', 'v9.9.1'), '9.9.1');
  writeFileSync(join(root, 'release.json'), JSON.stringify({ active: 'v9.9.1', previous: null, pending: null }, null, 2));
  // Observe before the next process starts: its MobileBridge also revokes sessions on startup.
  writeFileSync(join(root, 'observe-exit.mjs'), `
    import { DatabaseSync } from 'node:sqlite';
    import { writeFileSync } from 'node:fs';
    process.on('exit', () => {
      const db = new DatabaseSync(new URL('./data/studio.sqlite', import.meta.url), {readOnly: true});
      const rows = db.prepare('SELECT id, revoked_at FROM studio_mobile_sessions').all();
      db.close();
      writeFileSync(new URL('./exit.json', import.meta.url), JSON.stringify(rows));
    });
  `);
  oldServer = spawn(process.execPath, ['--import', '../../observe-exit.mjs', join(root, 'releases', 'v9.9.1', 'src', 'desktop.ts')], {
    cwd: join(root, 'releases', 'v9.9.1'), env, detached: true, stdio: 'ignore', windowsHide: true });
  oldServer.unref();
  await waitHealth('v9.9.1');
  const copyMs = Date.now() - started;

  const accounts = await api('/api/accounts');
  const mock = accounts.find(account => account.providerId === 'mock');
  assert.ok(mock?.models?.length, 'built-in mock account');
  const primary = { providerId: 'mock', accountId: mock.id, modelId: mock.models[0].id, effort: mock.models[0].efforts?.[0] ?? 'default' };
  const project = await api('/api/projects', { name: 'Self-update data check', goal: 'Must survive the update',
    seats: [{ baseRole: 'GENERAL_LEADER', displayName: 'Lead', responsibility: 'Nothing', primary }] });

  const info = await api('/api/self-update');
  assert.equal(info.available, true, info.reason);
  assert.equal(info.current, 'v9.9.1');

  // 1. A good build.
  const good = join(root, 'source-good');
  copyBuild(good, '9.9.2');
  const check = await api('/api/self-update/check', { source: good });
  assert.deepEqual([check.from, check.to, check.problems], ['v9.9.1', 'v9.9.2', []]);
  const t1 = Date.now();
  const mobile = await api('/api/mobile/enable', {});
  const paired = await api('/api/mobile/pair', { code: mobile.code, deviceName: 'update-test' });
  assert.ok(paired.session.id);
  const stream = await fetch(origin() + '/api/events/stream', { signal: AbortSignal.timeout(30000) });
  assert.match(stream.headers.get('content-type'), /event-stream/);
  await api('/api/self-update/start', { source: good });
  const first = await waitResult();
  assert.equal(first.status.result, 'succeeded', first.status.message);
  assert.equal(oldServer.exitCode, 0, 'old desktop must close mobile sessions before SQLite shutdown');
  const rows = JSON.parse(readFileSync(join(root, 'exit.json'), 'utf8'));
  assert.ok(rows.some(row => row.id === paired.session.id && row.revoked_at), 'session revoked by old process with desktop events connected');
  await stream.body.cancel().catch(() => {});
  assert.equal((await api('/api/mobile/status')).sessions.length, 0);
  await waitHealth('v9.9.2', 5_000);
  const pointer = JSON.parse(readFileSync(join(root, 'release.json'), 'utf8'));
  assert.deepEqual([pointer.active, pointer.previous], ['v9.9.2', 'v9.9.1']);
  assert.ok((await api('/api/state')).projects.some(entry => entry.id === project.id), 'project kept after update');
  assert.ok(existsSync(join(first.status.backupDir, 'studio.sqlite')), 'database backup written');
  const goodMs = Date.now() - t1;
  console.log('[PASS] 更新到 v9.9.2：' + first.status.steps.map(step => step.key + '=' + step.state).join(' ')
    + '；重启期间界面轮询失败 ' + first.restartPolls + ' 次（服务在重启）；' + (goodMs / 1000).toFixed(1) + ' 秒');

  // 2. A build that cannot start: never reported as updated, back to v9.9.2.
  const broken = join(root, 'source-broken');
  copyBuild(broken, '9.9.3', true);
  const before = readFileSync(join(root, 'release.json'), 'utf8');
  const t2 = Date.now();
  await api('/api/self-update/start', { source: broken });
  const second = await waitResult();
  assert.equal(second.status.result, 'rolled_back', second.status.message);
  await waitHealth('v9.9.2', 5_000);
  assert.equal(readFileSync(join(root, 'release.json'), 'utf8'), before, 'release.json restored');
  assert.ok((await api('/api/state')).projects.some(entry => entry.id === project.id), 'project kept after rollback');
  console.log('[PASS] 坏版本 v9.9.3 自动回退：' + second.status.message.slice(0, 160) + '；' + ((Date.now() - t2) / 1000).toFixed(1) + ' 秒');
  console.log('[PASS] smoke-self-update：真实 MESH 服务、真实重启与回退，0 次模型调用；准备 ' + (copyMs / 1000).toFixed(1) + ' 秒，总计 '
    + ((Date.now() - started) / 1000).toFixed(1) + ' 秒');
} catch (error) {
  console.error('[FAIL] smoke-self-update：' + (error instanceof Error ? error.stack : String(error)));
  const status = serverPid();
  if (status) console.error(JSON.stringify(status, null, 2).slice(0, 3000));
  process.exitCode = 1;
} finally {
  // Stop whatever MESH this test started on its port, then remove the throwaway install.
  try {
    const res = await fetch(origin() + '/api/health', { signal: AbortSignal.timeout(2000) }).catch(() => null);
    if (res) {
      const { execFileSync } = await import('node:child_process');
      const out = execFileSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8' });
      for (const line of out.split(/\r?\n/)) {
        const match = line.match(new RegExp('127\\.0\\.0\\.1:' + port + '\\s+\\S+\\s+LISTENING\\s+(\\d+)'));
        if (match) try { process.kill(Number(match[1])); } catch {}
      }
    }
  } catch {}
  try { if (oldServer?.pid) process.kill(oldServer.pid); } catch {}
  await new Promise(ok => setTimeout(ok, 800));
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
