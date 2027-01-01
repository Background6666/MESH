#!/usr/bin/env node
// MESH 一键门禁：node test/verify-all.mjs [--fast|--full] [--bail] [--serial] [--studio-shards N] [--min-studio-pass N] [--report <json>]
// --fast（默认）：static-audit → web/*.js 与 test/*.mjs 逐个 --check → invariants.test.ts ∥ agent-harness.test.ts ∥ planned-capabilities.test.ts ∥ studio.test.ts
//   studio.test.ts 默认按顶层用例确定性分片到多个进程并行（test/studio-shards.mjs），汇总器核对每个用例恰好运行一次；
//   --studio-shards N（1-32）指定分片数，1 或 --serial 时按原方式单进程运行 studio.test.ts。
// --full：额外执行脏库和手机离线回归。它们通过后才执行真实订阅 CLI 冒烟。
// --detach：后台执行同一门禁并写报告（默认 <tmp>/mesh-verify-all/<仓库哈希>.json），立即返回。
// --status [--wait 秒]：读取报告，校验其快照指纹与当前工作副本一致后，以报告中的退出码退出；仍在运行返回 3。
// 所有子进程都用 process.execPath 启动，避免 PATH 上的其他 Node 版本混入。
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const full = args.includes('--full');
const bail = args.includes('--bail');
const detach = args.includes('--detach');
const statusMode = args.includes('--status');
const minIndex = args.indexOf('--min-studio-pass');
const minStudioPass = minIndex >= 0 ? Number(args[minIndex + 1]) : 105;
const reportIndex = args.indexOf('--report');
const waitIndex = args.indexOf('--wait');
const waitSeconds = waitIndex >= 0 ? Number(args[waitIndex + 1]) : 0;
const defaultReport = join(tmpdir(), 'mesh-verify-all', `${createHash('sha256').update(root.toLowerCase()).digest('hex').slice(0, 16)}.json`);
// 每次运行（含不带 --detach 的 `node test/verify-all.mjs --fast`）都把退出码与快照指纹写入仓库外的报告，
// 外层工具因时长上限拿不到退出码时，可用 --status 按同一快照取回真实退出码。
const reportPath = reportIndex >= 0 ? resolve(args[reportIndex + 1] || '') : defaultReport;
const serial = args.includes('--serial');
const shardsIndex = args.indexOf('--studio-shards');
const studioShardsArg = shardsIndex >= 0 ? Number(args[shardsIndex + 1]) : null;
const known = new Set(['--fast', '--full', '--bail', '--serial', '--detach', '--status', '--min-studio-pass', '--report', '--wait', '--studio-shards']);
const valueSlots = new Set([minIndex + 1, reportIndex + 1, waitIndex + 1, shardsIndex + 1].filter(k => k > 0));
const unknown = args.filter((a, k) => !known.has(a) && !valueSlots.has(k));
const badShards = shardsIndex >= 0 && !(Number.isInteger(studioShardsArg) && studioShardsArg >= 1 && studioShardsArg <= 32);
if (unknown.length || badShards || !Number.isFinite(minStudioPass) || !Number.isFinite(waitSeconds) || (reportIndex >= 0 && !args[reportIndex + 1])) {
  console.error(`verify-all 参数错误：${unknown.join(' ') || '--min-studio-pass/--wait 需要数字，--studio-shards 需要 1-32 的整数，--report 需要文件路径'}\n用法：node test/verify-all.mjs [--fast|--full] [--bail] [--serial] [--studio-shards N] [--min-studio-pass N] [--report <json>] [--detach] [--status [--wait 秒]]`);
  process.exit(2);
}

// 指纹覆盖桌面、手机和中继源码。忽略安装依赖、打包产物及本地生成的 Xcode 工程。
function snapshotFingerprint() {
  const files = [];
  const generated = new Set(['mobile-ios/dist', 'mobile-ios/ios', 'remote-relay/.wrangler']);
  const walk = dir => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const path = join(dir, entry.name);
      if (generated.has(relative(root, path).split(sep).join('/'))) continue;
      if (entry.isDirectory()) walk(path); else if (entry.isFile()) files.push(path);
    }
  };
  for (const dir of ['src', 'web', 'test', 'mobile-ios', 'remote-relay', 'team-web']) walk(join(root, dir));
  for (const file of ['package.json', 'AGENTS.md', 'start-beta.mjs']) if (existsSync(join(root, file))) files.push(join(root, file));
  const hash = createHash('sha256');
  for (const file of files.map(f => relative(root, f).split(sep).join('/')).sort()) {
    hash.update(`${file}\0`);
    hash.update(readFileSync(join(root, file)));
    hash.update('\0');
  }
  return { sha256: hash.digest('hex'), files: files.length };
}

function writeReport(data) {
  mkdirSync(dirname(reportPath), { recursive: true });
  writeFileSync(reportPath, `${JSON.stringify(data, null, 2)}\n`);
}

if (statusMode) {
  const deadline = Date.now() + Math.max(0, waitSeconds) * 1000;
  let data = null;
  for (;;) {
    try { data = JSON.parse(readFileSync(reportPath, 'utf8')); } catch { data = null; }
    if (data?.state === 'done' || Date.now() >= deadline) break;
    await new Promise(r => setTimeout(r, 1000));
  }
  if (!data) { console.log(`verify-all status · 未找到报告 ${reportPath}`); process.exit(1); }
  const current = snapshotFingerprint();
  console.log(`verify-all status · 报告 ${reportPath}`);
  console.log(`模式 ${data.mode} · 状态 ${data.state} · 开始 ${data.startedAt}${data.finishedAt ? ` · 结束 ${data.finishedAt}` : ''} · node ${data.node}`);
  for (const s of data.steps || []) console.log(`${s.skipped ? 'SKIP' : s.ok ? 'PASS' : 'FAIL'}  ${s.name.padEnd(14)} ${(s.ms / 1000).toFixed(1).padStart(7)}s  ${s.detail}`);
  const same = data.snapshot?.sha256 === current.sha256;
  console.log(`快照指纹 报告=${data.snapshot?.sha256?.slice(0, 16)} 当前=${current.sha256.slice(0, 16)} (${current.files} 个文件) · ${same ? '一致' : '不一致'}`);
  if (data.state !== 'done') { console.log('verify-all status · 仍在运行（退出码 3）'); process.exit(3); }
  if (!same) { console.log('verify-all status · 报告不属于当前快照，需重跑（退出码 1）'); process.exit(1); }
  console.log(`verify-all ${data.exitCode === 0 ? 'PASS' : 'FAIL'} · 退出码 ${data.exitCode} · 总耗时 ${data.totalSeconds}s`);
  process.exit(data.exitCode);
}

if (detach) {
  const childArgs = [fileURLToPath(import.meta.url), ...args.filter(a => a !== '--detach')];
  if (reportIndex < 0) childArgs.push('--report', reportPath);
  mkdirSync(dirname(reportPath), { recursive: true });
  writeReport({ tool: 'verify-all', mode: full ? 'full' : 'fast', state: 'running', node: process.version, startedAt: new Date().toISOString(), snapshot: snapshotFingerprint(), steps: [] });
  const logPath = reportPath.replace(/\.json$/i, '') + '.log';
  const log = openSync(logPath, 'w');
  const child = spawn(process.execPath, childArgs, { cwd: root, detached: true, windowsHide: true, stdio: ['ignore', log, log] });
  child.unref();
  closeSync(log);
  console.log(`verify-all 已后台启动 pid=${child.pid}\n报告 ${reportPath}\n日志 ${logPath}\n查询：node test/verify-all.mjs --status --wait 25${reportIndex >= 0 ? ` --report ${reportPath}` : ''}`);
  process.exit(0);
}
const runSnapshot = snapshotFingerprint();
const startedAt = new Date().toISOString();
if (reportPath) writeReport({ tool: 'verify-all', mode: full ? 'full' : 'fast', state: 'running', node: process.version, startedAt, snapshot: runSnapshot, steps: [] });

function run(argv, { timeoutMs, inherit = false, env = {} } = {}) {
  return new Promise(done => {
    const started = performance.now();
    const child = spawn(process.execPath, argv, { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0', ...env } });
    let output = '';
    child.stdout?.on('data', chunk => {
      const text = chunk.toString('utf8');
      output += text;
      if (inherit) process.stdout.write(text);
    });
    child.stderr?.on('data', chunk => {
      const text = chunk.toString('utf8');
      output += text;
      if (inherit) process.stderr.write(text);
    });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, timeoutMs);
    child.on('error', error => { output += String(error); });
    child.on('close', code => {
      clearTimeout(timer);
      done({ code: timedOut ? 124 : code ?? 1, output, timedOut, ms: Math.round(performance.now() - started) });
    });
  });
}

function tail(text, count = 60) {
  return text.trimEnd().split(/\r?\n/).slice(-count).map(line => `    ${line}`).join('\n');
}

function tapSummary(output) {
  const value = name => {
    const m = output.match(new RegExp(`^# ${name} (\\d+)\\s*$`, 'm'));
    return m ? Number(m[1]) : null;
  };
  return { tests: value('tests'), pass: value('pass'), fail: value('fail'), cancelled: value('cancelled'), skipped: value('skipped'), todo: value('todo') };
}

function judgeTap(result, minPass) {
  const s = tapSummary(result.output);
  const detail = `tests=${s.tests} pass=${s.pass} fail=${s.fail} cancelled=${s.cancelled} skipped=${s.skipped} todo=${s.todo}`;
  if (result.timedOut) return { ok: false, detail: `超时 · ${detail}` };
  if (s.pass === null) return { ok: false, detail: `未解析到 TAP 汇总（退出码 ${result.code}）` };
  const problems = [];
  if (result.code !== 0) problems.push(`退出码 ${result.code}`);
  if (s.fail) problems.push(`${s.fail} 个失败`);
  if (s.cancelled) problems.push(`${s.cancelled} 个取消`);
  if (s.skipped) problems.push(`${s.skipped} 个跳过`);
  if (s.todo) problems.push(`${s.todo} 个 todo`);
  if (s.pass < minPass) problems.push(`通过数 ${s.pass} 低于下限 ${minPass}`);
  return { ok: problems.length === 0, detail: problems.length ? `${problems.join('，')} · ${detail}` : detail };
}

const steps = [
  {
    name: 'static-audit',
    async exec() {
      const r = await run([join('test', 'static-audit.mjs')], { timeoutMs: 5 * 60_000 });
      const last = r.output.trimEnd().split(/\r?\n/).pop() || '';
      return { ok: r.code === 0, detail: last, output: r.output, showOnFail: r.output };
    },
  },
  {
    name: 'web-check',
    async exec() {
      const webDir = join(root, 'web');
      if (!existsSync(webDir)) return { ok: false, detail: '缺少 web/ 目录' };
      const files = [
        ...(existsSync(join(root, 'start-beta.mjs')) ? ['start-beta.mjs'] : []),
        ...readdirSync(webDir).filter(f => /\.(m?js)$/.test(f)).sort().map(f => join('web', f)),
        ...readdirSync(join(root, 'team-web')).filter(f => /\.(m?js)$/.test(f)).sort().map(f => join('team-web', f)),
        ...readdirSync(join(root, 'test')).filter(f => /\.mjs$/.test(f)).sort().map(f => join('test', f)),
      ];
      const failed = [];
      for (const file of files) {
        const r = await run(['--check', file], { timeoutMs: 60_000 });
        if (r.code !== 0) failed.push(`${file.replace(/\\/g, '/')}\n${tail(r.output, 12)}`);
      }
      return { ok: failed.length === 0 && files.length > 0, detail: `${files.length - failed.length}/${files.length} 个 web/*.js 与 test/*.mjs 通过 --check`, showOnFail: failed.join('\n') };
    },
  },
  {
    name: 'invariants',
    group: 'tests',
    async exec() {
      if (!existsSync(join(root, 'test', 'invariants.test.ts'))) return { ok: false, detail: '缺少 test/invariants.test.ts' };
      const r = await run(['--test', '--test-reporter=tap', join('test', 'invariants.test.ts')], { timeoutMs: 10 * 60_000 });
      const verdict = judgeTap(r, 1);
      return { ...verdict, showOnFail: r.output };
    },
  },
  {
    // MESH Agent Harness（MESH-Probe 原生路由、ACP 客户端、授权与撤权、Harness 提供方模型目录、旧 v3 数据库保存 Harness 模型的
    // 向后兼容、DSH/MiniMax Code 的 ACP 边界探测驱动与 fail-closed、Codex 项目内满血配置的完整 argv/禁网/多 Agent 默认关闭）。
    // 全部用进程内假传输与假 Agent，不启动真实 Agent 或模型。
    name: 'agent-harness',
    group: 'tests',
    async exec() {
      if (!existsSync(join(root, 'test', 'agent-harness.test.ts'))) return { ok: false, detail: '缺少 test/agent-harness.test.ts' };
      const r = await run(['--test', '--test-reporter=tap', join('test', 'agent-harness.test.ts')], { timeoutMs: 5 * 60_000 });
      const verdict = judgeTap(r, 24);
      return { ...verdict, showOnFail: r.output };
    },
  },
  {
    name: 'planned-capabilities',
    group: 'tests',
    async exec() {
      const r = await run(['--test', '--test-reporter=tap', join('test', 'planned-capabilities.test.ts')], { timeoutMs: 2 * 60_000 });
      const verdict = judgeTap(r, 20);
      return { ...verdict, showOnFail: r.output };
    },
  },
  {
    name: 'member-supervision',
    group: 'tests',
    async exec() {
      const r = await run(['--test', '--test-reporter=tap', join('test','member-control.test.ts'), join('test','supervision.test.ts'), join('test','update-retry.test.ts')], {timeoutMs: 120000});
      return {...judgeTap(r,15), showOnFail:r.output};
    },
  },
  {
    name: 'desktop-beta',
    group: 'tests',
    async exec() {
      const files = [
        'test/session-hub.test.ts',
        'test/conversation-import.test.ts',
        'test/account-readiness.test.ts',
        'test/model-progress.test.ts',
        'test/cli-progress.test.ts',
        'test/dsh-readiness.test.ts',
        'test/dsh-wire.test.ts',
        'test/diagnostic-export.test.ts',
        'test/fault-reports.test.ts',
        'test/agent-diagnostics.test.ts',
        'test/p0-budget.test.ts',
        'test/p0-delivery.test.ts',
        'test/p0-director.test.ts',
        'test/preview-beta.test.ts',
        'test/adaptive-routing.test.ts',
        'test/beta-recovery.test.ts',
        'test/session-context.test.ts',
        'test/lean-context.test.ts',
        'test/context-reuse.test.ts',
        'test/handoff-mcp.test.ts',
        'test/routing-budget.test.ts',
        'test/run-usage.test.ts',
        'test/voice-input.test.ts',
        'test/local-godot-proof.test.ts'
      ];
      const r = await run(['--test','--test-concurrency=1','--test-reporter=tap', ...files], {timeoutMs: 300000});
      return {...judgeTap(r, 24), showOnFail:r.output};
    },
  },
  {
    name: 'studio-test',
    group: 'tests',
    async exec() {
      // 分片辅助模块按需动态加载：v1.6.10 的用例会把本文件单独复制到临时目录跑 --status，那里没有辅助文件。
      const shardModule = serial || studioShardsArg === 1 ? null : await import('./studio-shards.mjs');
      const count = shardModule ? (studioShardsArg ?? shardModule.defaultShardCount()) : 1;
      if (!shardModule || count === 1) {
        const r = await run(['--test', '--test-reporter=tap', join('test', 'studio.test.ts')], { timeoutMs: 30 * 60_000 });
        const verdict = judgeTap(r, minStudioPass);
        return { ...verdict, showOnFail: r.output };
      }
      return shardModule.runStudioShards({ root, count, run, timeoutMs: 30 * 60_000, minPass: minStudioPass });
    },
  },
];
if (full) {
  const collectPassLines = output => String(output || '')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.startsWith('PASS '));
  steps.push({
    name: 'smoke-dirty',
    requiresGreen: true,
    async exec() {
      if (!existsSync(join(root, 'test', 'smoke-dirty-flow.mjs'))) return { ok: false, detail: '缺少 test/smoke-dirty-flow.mjs' };
      const r = await run([join('test', 'smoke-dirty-flow.mjs')], { timeoutMs: 5 * 60_000, inherit: true });
      const assertions = collectPassLines(r.output);
      return {
        ok: r.code === 0,
        detail: r.timedOut ? '超时' : `退出码 ${r.code}（${assertions.length} 项断言通过）`,
        assertions,
      };
    },
  });
  steps.push({
    name: 'mobile-regression',
    requiresGreen: true,
    async exec() {
      const r = await run([join('test', 'verify-mobile.mjs')], { timeoutMs: 6 * 60_000, inherit: true });
      const assertions = collectPassLines(r.output);
      return {
        ok: r.code === 0,
        detail: r.timedOut ? '超时' : `退出码 ${r.code}（${assertions.length} 项断言通过）`,
        assertions,
      };
    },
  });
  steps.push({
    name: 'smoke-real',
    requiresGreen: true,
    async exec() {
      if (!existsSync(join(root, 'test', 'smoke-real.mjs'))) return { ok: false, detail: '缺少 test/smoke-real.mjs' };
      if (runSnapshot.sha256 !== snapshotFingerprint().sha256) {
        return { ok: false, detail: '检查期间源码已变化，取消真实模型验收。请对同一份源码重跑。' };
      }
      const r = await run([join('test', 'smoke-real.mjs')], { timeoutMs: 90 * 60_000, inherit: true });
      const assertions = collectPassLines(r.output);
      return {
        ok: r.code === 0,
        detail: r.timedOut ? '超时' : `退出码 ${r.code}（${assertions.length} 项断言通过）`,
        assertions,
      };
    },
  });
}

const started = performance.now();
console.log(`MESH verify-all · ${full ? '--full' : '--fast'} · node ${process.version} · ${process.execPath}`);
const results = [];
async function execStep(step) {
  const t0 = performance.now();
  let result;
  try {
    result = await step.exec();
  } catch (error) {
    result = { ok: false, detail: `门禁脚本异常：${error?.stack || error}` };
  }
  return { name: step.name, ...result, ms: Math.round(performance.now() - t0) };
}
function report(result) {
  results.push(result);
  console.log(`[${result.ok ? 'PASS' : 'FAIL'}] ${result.name} · ${result.detail} · ${(result.ms / 1000).toFixed(1)}s`);
  if (!result.ok && result.showOnFail) {
    const failures = result.showOnFail.match(/^not ok [^\n]*(?:\n [^\n]*){0,28}/gm);
    console.log(failures?.length ? failures.slice(0,8).join('\n').slice(0,12000) : tail(result.showOnFail, 80));
  }
}
for (let index = 0; index < steps.length; index++) {
  const step = steps[index];
  const green = results.every(r => r.ok);
  if ((bail && !green) || (step.requiresGreen && !green)) {
    results.push({ name: step.name, ok: false, skipped: true, detail: '前序步骤失败，未执行', ms: 0 });
    console.log(`[SKIP] ${step.name} · 前序步骤失败，未执行`);
    continue;
  }
  // 同组且互不依赖的测试并行执行（invariants 只在临时目录跑 static-audit，与 studio.test.ts 无共享状态）；--serial 可关闭。
  const batch = [step];
  while (!serial && step.group && steps[index + 1]?.group === step.group) batch.push(steps[++index]);
  console.log(`[RUN ] ${batch.map(s => s.name).join(' + ')} ...`);
  for (const result of await Promise.all(batch.map(execStep))) report(result);
}
const sameSnapshot = runSnapshot.sha256 === snapshotFingerprint().sha256;
if (!sameSnapshot) console.error('检查期间源码已变化，本次结果不能用于交付。');
const ok = sameSnapshot && results.every(r => r.ok);
const exitCode = ok ? 0 : 1;
const totalSec = ((performance.now() - started) / 1000).toFixed(1);
console.log('—'.repeat(40));
for (const r of results) console.log(`${r.skipped ? 'SKIP' : r.ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(14)} ${(r.ms / 1000).toFixed(1).padStart(7)}s`);
if (reportPath) {
  writeReport({ tool: 'verify-all', mode: full ? 'full' : 'fast', state: 'done', node: process.version, execPath: process.execPath, cwd: root, startedAt, finishedAt: new Date().toISOString(), totalSeconds: Number(totalSec), exitCode, snapshot: runSnapshot, steps: results.map(({ showOnFail, output, ...r }) => r) });
  console.log(`报告已写入 ${reportPath}`);
}
console.log(`verify-all ${ok ? 'PASS' : 'FAIL'} · ${results.filter(r => r.ok).length}/${results.length} 步通过 · 退出码 ${exitCode} · 总耗时 ${totalSec}s`);
process.exitCode = exitCode;
