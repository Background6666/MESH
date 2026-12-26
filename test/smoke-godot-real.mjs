// Real AI + real Godot acceptance. A temporary MESH service (isolated data dir and port) asks the logged-in Codex
// subscription CLI to change a temporary Godot project; MESH's delivery gate runs the real Godot checks; a second
// Codex model reviews; the isolated copy is merged. Bounded by a deadline, a token budget and a call limit. No
// pay-per-use API, no notifications, no user project is touched. Exit 2 when Godot or Codex is not available.
// Usage: node test/smoke-godot-real.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { findGodotExecutable } from '../src/godot.ts';

const DEADLINE_MS = 300_000;
const TOKEN_LIMIT = 120_000;
const CALL_LIMIT = 10;
const godot = findGodotExecutable();
if (!godot) {
  console.log('[UNVERIFIED] 本机没有找到 Godot，未做真实 AI + Godot 验收。');
  process.exit(2);
}
const temp = realpathSync(tmpdir());
const sandbox = mkdtempSync(join(temp, 'mesh-godot-real-'));
let service;
let origin = '';
let runBase = '';
const started = Date.now();
const seconds = () => ((Date.now() - started) / 1000).toFixed(1) + 's';

async function freePort() {
  const server = createServer();
  await new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok));
  const port = server.address().port;
  await new Promise(ok => server.close(ok));
  return port;
}
async function api(path, payload) {
  const res = await fetch(origin + path, {
    ...(payload === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify(payload) }),
    signal: AbortSignal.timeout(35_000),
  });
  const data = await res.json();
  assert.ok(res.ok, path + ' HTTP ' + res.status + ' ' + (data.error ?? data.message ?? ''));
  return data;
}
function pick(account, preferred) {
  assert.equal(account?.status, 'connected', '需要已登录的 Codex 官方 CLI');
  assert.equal(account.billingType, 'subscription', '只能使用订阅 CLI');
  const model = preferred.map(id => account.models.find(entry => entry.id === id)).find(Boolean) ?? account.models[0];
  assert.ok(model, 'Codex 没有可用模型');
  const effort = model.efforts?.includes('low') ? 'low' : 'default';
  return { providerId: account.providerId, accountId: account.id, modelId: model.id, effort };
}

const PLAYER = 'extends Node2D\n\nvar speed := 120.0\n\nfunc _process(delta: float) -> void:\n\tposition.x += speed * delta\n';
const MAIN = '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://scripts/player.gd" id="1"]\n\n[node name="Main" type="Node2D"]\nscript = ExtResource("1")\n';

function seedGodotRepo() {
  const root = join(sandbox, 'game');
  mkdirSync(join(root, 'scripts'), { recursive: true });
  mkdirSync(join(root, 'scenes'), { recursive: true });
  writeFileSync(join(root, 'project.godot'), 'config_version=5\n\n[application]\n\nconfig/name="MESH Godot Acceptance"\nrun/main_scene="res://scenes/main.tscn"\nconfig/features=PackedStringArray("4.3")\n');
  writeFileSync(join(root, '.gitignore'), '.godot/\n');
  writeFileSync(join(root, 'scripts', 'player.gd'), PLAYER);
  writeFileSync(join(root, 'scenes', 'main.tscn'), MAIN);
  const gitBin = existsSync('D:/AI Studio/runtime/git/cmd/git.exe') ? 'D:/AI Studio/runtime/git/cmd/git.exe' : 'git';
  const git = (...args) => execFileSync(gitBin, ['-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8', cwd: root, windowsHide: true, timeout: 10_000 }).trim();
  git('init', '-b', 'main');
  git('config', 'user.name', 'MESH smoke');
  git('config', 'user.email', 'mesh-smoke@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.autocrlf', 'false');
  git('add', '.');
  git('commit', '-m', 'Godot fixture');
  return { root, git, before: git('rev-parse', 'HEAD') };
}

async function main() {
  for (const key of Object.keys(process.env)) if (key.startsWith('MESH_APNS_') || key.startsWith('MESH_REMOTE_RELAY_')) delete process.env[key];
  process.env.AI_STUDIO_HOME = join(sandbox, 'state');
  process.env.AI_STUDIO_PORT = String(await freePort());
  process.env.AI_STUDIO_MOBILE_PORT = String(await freePort());
  process.env.AI_STUDIO_SKILLS_DIR = join(sandbox, 'skills');
  process.env.AI_STUDIO_RELEASE = '';
  if (process.platform === 'win32') process.env.Path = dirname(process.execPath) + delimiter + (process.env.Path ?? '');
  origin = 'http://127.0.0.1:' + process.env.AI_STUDIO_PORT;
  const { startDesktop } = await import('../src/desktop.ts');
  service = await startDesktop({ databaseName: 'acceptance.sqlite', autoDetect: false, disableAutomations: true });
  const login = await api('/api/accounts/login/start', { providerId: 'codex', importLocal: true });
  if (login.status !== 'completed') {
    console.log('[UNVERIFIED] Codex 官方 CLI 未登录，未做真实 AI 验收。');
    process.exitCode = 2;
    return;
  }
  const reviewer = pick(login.account, ['gpt-6.2-sol', 'gpt-6-luna', 'gpt-6.2-astra']);
  const general = pick(login.account, ['gpt-6-luna', 'gpt-6.2-astra', 'gpt-6.2-sol'].filter(id => id !== reviewer.modelId).concat(reviewer.modelId));
  console.log(`Godot：${godot}\n工程师：codex ${general.modelId} · 审查：codex ${reviewer.modelId}`);
  const fixture = seedGodotRepo();
  const project = await api('/api/projects', {
    name: 'Godot real acceptance', goal: 'Change a Godot project and verify it with real Godot', workspaceDir: fixture.root, workMode: 'work',
    seats: [
      { baseRole: 'GENERAL_LEADER', displayName: 'Engineer', responsibility: 'Edit the Godot scripts and scenes in the isolated repository', primary: general },
      { baseRole: 'REVIEWER', displayName: 'Reviewer', responsibility: 'Independently verify the real changes and the Godot check results', primary: reviewer },
    ],
  });
  const base = '/api/projects/' + project.id;
  const prompt = 'This is a Godot 4 project. 1) In scripts/player.gd add a function `func jump() -> float:` that returns -400.0; keep the existing code. '
    + '2) Create scripts/coin.gd (extends Area2D, with `func collect() -> void:` that calls queue_free()) and a scene scenes/coin.tscn whose root node is an Area2D named Coin using that script. '
    + 'Do not touch project.godot. Godot itself is run by the platform after your edits; you do not need to run it. Report the files you changed.';
  const { id } = await api(base + '/runs', {
    prompt, customTokenBudget: TOKEN_LIMIT, maxReworkRounds: 1,
    deadlineAt: new Date(Date.now() + DEADLINE_MS).toISOString(),
    externalConsent: { providers: ['codex'], limit: CALL_LIMIT },
  });
  runBase = base + '/runs/' + id;
  let lastEvent = 0;
  const end = Date.now() + DEADLINE_MS + 5_000;
  let snapshot = null;
  while (Date.now() < end) {
    const result = await api(base);
    const run = result.runs.find(item => item.id === id);
    const events = result.events.filter(event => event.run_id === id);
    for (const event of events.filter(event => event.id > lastEvent)) {
      console.log(`  ${seconds()} ${event.kind} ${String(event.text ?? '').split('\n')[0].slice(0, 140)}`);
      lastEvent = event.id;
    }
    if (run.state !== 'RUNNING') { snapshot = result; break; }
    await delay(1000);
  }
  assert.ok(snapshot, '超过截止时间仍未结束');
  const run = snapshot.runs.find(item => item.id === id);
  const events = snapshot.events.filter(event => event.run_id === id);
  const verify = events.filter(event => event.kind === 'SELF_VERIFY_RESULT').map(event => event.text);
  const calls = service.studio.store.db.prepare('SELECT provider, model, status, input_tokens + output_tokens AS tokens FROM calls WHERE project_id=?').all(project.id);
  console.log(`结果：${run.state} · 自检 ${verify.length} 次 · 模型调用 ${calls.length} 次 · Token ${calls.reduce((sum, call) => sum + (call.tokens ?? 0), 0)}`);
  for (const text of verify) console.log('  自检：' + text.split('\n')[0]);
  assert.equal(run.state, 'APPROVED', '运行没有过审：' + JSON.stringify(events.slice(-6).map(e => [e.kind, String(e.text).slice(0, 300)])));
  assert.ok(calls.every(call => call.provider === 'codex'), '只能调用 Codex 订阅 CLI');
  assert.ok(calls.length <= CALL_LIMIT);
  assert.match(verify.at(-1), /Godot 引擎检查通过/);
  const worktree = await api(runBase + '/worktree');
  const versions = await api(runBase + '/deliverables');
  const latest = Math.max(...(Array.isArray(versions) ? versions : versions.versions ?? []).map(v => v.versionNo ?? v.version_no ?? 1), 1);
  const deliverable = await api(runBase + '/deliverables/' + latest);
  assert.equal(deliverable.testEvidence.status, 'passed');
  const changed = deliverable.changedFiles.map(file => file.path);
  for (const file of ['scripts/player.gd', 'scripts/coin.gd', 'scenes/coin.tscn']) assert.ok(changed.includes(file), '缺少改动 ' + file + '：' + changed.join(','));
  assert.match(readFileSync(join(worktree.worktreePath, 'scripts', 'player.gd'), 'utf8'), /func jump\(\)\s*->\s*float/);
  // An independent real Godot pass over the delivered copy, outside MESH.
  for (const script of ['res://scripts/player.gd', 'res://scripts/coin.gd']) {
    execFileSync(godot, ['--headless', '--path', worktree.worktreePath, '--check-only', '--script', script], { windowsHide: true, timeout: 120_000, stdio: 'pipe' });
  }
  const preview = await api(runBase + '/worktree/preview', {});
  assert.equal(preview.mergePreview.canMerge, true, JSON.stringify(preview.mergePreview));
  const merged = await api(runBase + '/worktree/merge', {});
  assert.equal(merged.status, 'merged');
  assert.notEqual(fixture.git('rev-parse', 'HEAD'), fixture.before);
  assert.equal(fixture.git('status', '--porcelain'), '');
  runBase = '';
  console.log(`PASS 真实 Codex + 真实 Godot：改动落盘、Godot 检查、独立审查与合并全部完成，用时 ${seconds()}。`);
}

let failure;
try {
  await main();
} catch (error) {
  failure = error;
} finally {
  if (runBase) await api(runBase + '/stop', {}).catch(() => {});
  if (service) {
    service.schedules?.stop();
    service.server.closeAllConnections();
    await new Promise(ok => service.server.close(() => ok()));
    service.studio.close();
  }
  if (dirname(sandbox) === temp && basename(sandbox).startsWith('mesh-godot-real-')) {
    for (let i = 0; i < 40; i++) {
      try { rmSync(sandbox, { recursive: true, force: true }); break; } catch { await delay(250); }
    }
  }
}
if (failure) {
  console.error('FAIL ' + (failure.stack ?? failure));
  process.exit(1);
}
