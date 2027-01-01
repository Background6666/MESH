// Real-Godot acceptance for MESH delivery checks. The AI replies are scripted (no model is called); Godot, Git and
// the disk writes are real. Every project is created in a temporary directory and removed afterwards.
// Exit codes: 0 all scenarios passed; 1 a scenario failed; 2 no Godot on this computer, so nothing was verified.
// Usage: node test/smoke-godot.mjs [--keep]
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { findGodotExecutable } from '../src/godot.ts';
import { Studio } from '../src/studio.ts';
import { Workflow } from '../src/workflow.ts';
import { resolveWorkspaceGitExecutable } from '../src/workspace.ts';

const keep = process.argv.includes('--keep');
const godot = findGodotExecutable();
if (!godot) {
  console.log('[UNVERIFIED] 本机没有找到 Godot（PATH、Steam 库或 MESH_GODOT_BIN），没有运行任何 Godot 验收。');
  process.exit(2);
}
const version = execFileSync(godot, ['--headless', '--version'], { encoding: 'utf8', windowsHide: true, timeout: 60_000 }).trim();
console.log(`Godot：${godot}\n版本：${version}`);

const git = (dir, ...args) => execFileSync(resolveWorkspaceGitExecutable(), args, { cwd: dir, encoding: 'utf8', windowsHide: true, stdio: 'pipe' });
const write = (root, rel, body) => { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), body, 'utf8'); };
const studioWrite = (rel, body) => `<<<STUDIO_WRITE path="${rel}">>>\n${body}<<<END_STUDIO_WRITE>>>`;

const PLAYER_OLD = 'extends Node2D\n\nvar speed := 100\n';
const PLAYER_NEW = 'extends Node2D\n\nvar speed := 100\n\nfunc jump() -> float:\n\treturn -400.0\n';
const PLAYER_BAD = 'extends Node2D\n\nvar speed := 100\n\nfunc jump() -> float:\n\treturn -400.0 oops\n';
const MAIN_SCENE = '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://scripts/player.gd" id="1"]\n\n[node name="Main" type="Node2D"]\nscript = ExtResource("1")\n';
const ENEMY_SCENE = '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://scripts/enemy.gd" id="1"]\n\n[node name="Enemy" type="Node2D"]\nscript = ExtResource("1")\n';

function makeProject({ withAsset = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'mesh-smoke-godot-'));
  write(root, 'project.godot', 'config_version=5\n\n[application]\n\nconfig/name="MESH Smoke"\nrun/main_scene="res://scenes/main.tscn"\nconfig/features=PackedStringArray("4.3")\n');
  write(root, '.gitignore', '.godot/\n');
  write(root, 'scripts/player.gd', PLAYER_OLD);
  write(root, 'scenes/main.tscn', MAIN_SCENE);
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.email', 'smoke@mesh.invalid');
  git(root, 'config', 'user.name', 'MESH Smoke');
  if (withAsset) {
    // A committed asset with its .import sidecar, like a real game: a fresh copy must import before scenes load.
    copyFileSync(join(dirname(godot), 'icon.png'), join(root, 'icon.png'));
    execFileSync(godot, ['--headless', '--path', root, '--import'], { windowsHide: true, timeout: 300_000, stdio: 'pipe' });
    rmSync(join(root, '.godot'), { recursive: true, force: true });
  }
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'init');
  return root;
}

async function waitForRunState(workflow, projectId, runId, states, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snap = workflow.snapshot(projectId);
    const run = snap.runs.find(r => r.id === runId);
    if (run && states.includes(run.state)) return { run, snap };
    await delay(50);
  }
  throw new Error('等待运行结束超时');
}

const scenarios = [
  {
    name: '改脚本并接入新场景，真实 Godot 检查通过后送审',
    reviewer: true,
    replies: [studioWrite('scripts/player.gd', PLAYER_NEW) + '\n' + studioWrite('scripts/enemy.gd', 'extends Node2D\n\nfunc hit() -> void:\n\tqueue_free()\n') + '\n' + studioWrite('scenes/enemy.tscn', ENEMY_SCENE)],
    expectState: ['APPROVED'],
    expectVerify: /Godot 引擎检查通过/,
    expectFiles: { 'scripts/player.gd': PLAYER_NEW },
  },
  {
    name: '脚本语法错误：无审查员也不能标完成',
    reviewer: false,
    replies: [studioWrite('scripts/player.gd', PLAYER_BAD)],
    expectState: ['PAUSED'],
    expectVerify: /Godot 检查失败[\s\S]*Parse Error/,
    expectFiles: { 'scripts/player.gd': PLAYER_BAD },
  },
  {
    name: '场景引用不存在的脚本：加载检查拦下',
    reviewer: false,
    replies: [studioWrite('scenes/enemy.tscn', ENEMY_SCENE)],
    expectState: ['PAUSED'],
    expectVerify: /Godot 检查失败[\s\S]*enemy/,
  },
  {
    name: '带导入资源的新隔离副本：先导入再检查，检查后不留生成文件',
    reviewer: true,
    withAsset: true,
    autoWorktree: true,
    replies: [studioWrite('scripts/player.gd', PLAYER_NEW)],
    expectState: ['APPROVED'],
    expectVerify: /Godot 引擎检查通过（1 个文件，真实运行 \d+ 项 Godot 检查，含资源导入）/,
    expectImport: true,
  },
];

const results = [];
let failed = 0;
for (const scenario of scenarios) {
  const started = Date.now();
  const root = makeProject({ withAsset: scenario.withAsset });
  let replies = 0;
  const adapter = {
    async check() {},
    async complete(_model, { member }) {
      const reply = answer => ({ answer, input: 100, output: 40, toolMode: 'platform' });
      if (member.role === 'REVIEWER') return reply('{"decision":"APPROVE","notes":"已核对 Godot 检查结果与改动"}');
      replies++;
      return reply(scenario.replies[replies - 1] ?? '已根据工具回执完成。');
    },
  };
  const studio = new Studio(':memory:', { codex: adapter, antigravity: adapter });
  const workflow = new Workflow(studio);
  try {
    const codex = studio.saveExternal('codex', 'gpt-6-luna', 'Codex');
    const reviewer = studio.saveExternal('antigravity', 'gemini-4-neon', '审查');
    const project = studio.createProject({
      name: 'smoke-godot', goal: 'Godot 真实验收', workMode: 'work', workspaceDir: root,
      general: { name: '总负责人', modelId: codex.id }, ...(scenario.reviewer ? { reviewer: { name: '审查', modelId: reviewer.id } } : {}),
    });
    const runId = workflow.start(project.id, '给 Godot 项目加入跳跃与敌人场景', undefined, undefined, {
      autoWorktree: Boolean(scenario.autoWorktree), permissionLevel: 'workspace', toolMode: 'platform', executionMode: 'fast_direct',
    });
    const { run, snap } = await waitForRunState(workflow, project.id, runId, ['COMPLETED', 'APPROVED', 'REJECTED', 'FAILED', 'STOPPED', 'PAUSED'], 600_000);
    const verify = snap.events.filter(e => e.kind === 'SELF_VERIFY_RESULT').map(e => e.text).join('\n');
    const execDir = workflow.worktrees.get(project.id, runId)?.worktreePath ?? root;
    assert.ok(scenario.expectState.includes(run.state), `状态 ${run.state}\n${snap.events.slice(-5).map(e => e.kind + ' ' + e.text.slice(0, 300)).join('\n')}`);
    assert.match(verify, scenario.expectVerify);
    for (const [rel, body] of Object.entries(scenario.expectFiles ?? {})) assert.equal(readFileSync(join(execDir, rel), 'utf8'), body.trimEnd(), rel);
    if (scenario.expectImport) assert.match(verify, /含资源导入/);
    // Godot's own side effects must be gone: no .godot cache in a copy that had none, no generated .uid/.import.
    const status = git(execDir, 'status', '--porcelain', '--untracked-files=all');
    assert.doesNotMatch(status, /\.uid$|\.import$/m, '检查生成的文件没有清理：\n' + status);
    if (scenario.autoWorktree) assert.equal(existsSync(join(execDir, '.godot')), false, '隔离副本留下了 .godot 缓存');
    results.push({ scenario: scenario.name, ok: true, state: run.state, seconds: Math.round((Date.now() - started) / 100) / 10 });
  } catch (error) {
    failed++;
    results.push({ scenario: scenario.name, ok: false, error: String(error?.message ?? error).slice(0, 1200), seconds: Math.round((Date.now() - started) / 100) / 10 });
  } finally {
    studio.close();
    if (!keep) try { rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }); } catch {}
  }
}
for (const result of results) console.log(`${result.ok ? '[PASS]' : '[FAIL]'} ${result.scenario} · ${result.seconds}s${result.ok ? ' · ' + result.state : '\n' + result.error}`);
console.log(`smoke-godot ${failed ? 'FAIL' : 'PASS'} · ${results.length - failed}/${results.length} · 真实 Godot，脚本化 AI 回复`);
process.exit(failed ? 1 : 0);
