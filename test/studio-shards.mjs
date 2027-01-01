#!/usr/bin/env node
// studio.test.ts 确定性分片：计划、运行与汇总（供 test/verify-all.mjs 动态加载）。
//
// 原理：每个分片进程都完整求值 studio.test.ts，studio-shard-hook.mjs + studio-shard-node-test.mjs 登记全部顶层 test() 调用，
// 再按 planShards() 只把属于本分片的用例交给 node:test。计划只取决于“登记顺序 + 用例名 + 权重文件 + 分片数”，
// 因此各分片算出同一份计划；汇总器再用同样输入独立重算一遍，核对：
//   - 各分片登记清单完全一致（同一份源码、同一顺序），权重文件指纹一致；
//   - 每个分片实际运行的顶层用例（TAP 第 0 层结果行）与计划分配的用例完全一致；
//   - 全部分片合起来，每个登记的用例恰好运行一次（遗漏、重复、多余都判失败）；
//   - 任一分片超时、非零退出、缺 TAP 汇总、fail/cancelled/skipped/todo 非零、出现 SKIP/TODO 指令，都判失败。
//
// 维护权重（只影响负载均衡，不影响正确性）：
//   node --test --test-reporter=tap test/studio.test.ts > studio.tap
//   node test/studio-shards.mjs --write-weights studio.tap [更多 tap 文件...]
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_WEIGHTS = join(here, 'studio-shard-weights.json');
export const MAX_SHARDS = 32;

// 默认分片数：用例本身会启动大量 git/node 子进程，CPU 很快饱和；部分 Git 工作流用例自带等待超时，饱和后会误失败。
// Windows 16 逻辑核实测：6 分片结果与串行一致；7 分片 4 次中 1 次多出计时用例失败；8 分片 CPU 87–100%，
// 稳定多出 4 个超时/EPERM 失败；12 分片多出 15 个。因此取逻辑核数的 3/8，上限 6。机器更忙时可用 --studio-shards N 下调。
export function defaultShardCount(parallelism = availableParallelism()) {
  return Math.max(1, Math.min(6, Math.floor(parallelism * 3 / 8)));
}

export function loadWeights(path) {
  if (!path || !existsSync(path)) return { tests: {}, sha256: null };
  const raw = readFileSync(path);
  const data = JSON.parse(raw.toString('utf8'));
  const tests = {};
  for (const [name, ms] of Object.entries(data?.tests || {})) {
    const value = Math.round(Number(ms));
    if (Number.isFinite(value) && value >= 0) tests[name] = value;
  }
  return { tests, sha256: createHash('sha256').update(raw).digest('hex') };
}

// LPT（最长处理时间优先）贪心：按权重降序、同权重按登记序号，依次放到当前负载最小的分片（同负载取编号小的）。
// 未知用例（新增或改名）取已知权重的中位数。返回每个登记序号对应的分片编号。
export function planShards(names, count, weights = {}) {
  const known = names.map(n => weights[n]).filter(v => Number.isFinite(v)).sort((a, b) => a - b);
  const fallback = known.length ? known[Math.floor(known.length / 2)] : 1000;
  const items = names.map((name, ordinal) => ({ ordinal, weight: Number.isFinite(weights[name]) ? weights[name] : fallback }));
  items.sort((a, b) => b.weight - a.weight || a.ordinal - b.ordinal);
  const load = new Array(count).fill(0);
  const plan = new Array(names.length);
  for (const item of items) {
    let best = 0;
    for (let k = 1; k < count; k++) if (load[k] < load[best]) best = k;
    plan[item.ordinal] = best;
    load[best] += Math.max(1, item.weight);
  }
  return plan;
}

// TAP 用例名与登记名的比较键：Node 的 TAP 报告会转义 \、#、换行等字符。两边统一把控制字符换成字母转义再去掉反斜杠，
// 得到一致的比较键（只用于对账，不用于展示）。
export function nameKey(name) {
  return String(name)
    .replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t')
    .replace(/\f/g, '\\f').replace(/\v/g, '\\v').replace(/\x08/g, '\\b')
    .replace(/\\/g, '')
    .trim();
}

export function tapSummary(output) {
  const value = name => {
    const m = String(output).match(new RegExp(`^# ${name} (\\d+)\\s*$`, 'm'));
    return m ? Number(m[1]) : null;
  };
  return { tests: value('tests'), pass: value('pass'), fail: value('fail'), cancelled: value('cancelled'), skipped: value('skipped'), todo: value('todo') };
}

// 第 0 层（顶层）TAP 结果行：`ok N - 名称` / `not ok N - 名称 # SKIP 原因`。子测试有缩进，不计入。
export function tapTopLevel(output) {
  const results = [];
  const lines = String(output).split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(not ok|ok) \d+ - (.*)$/);
    if (!m) continue;
    let rest = m[2];
    let directive = null;
    const d = rest.match(/(?<!\\) # (SKIP|TODO)\b.*$/i);
    if (d) { directive = d[1].toUpperCase(); rest = rest.slice(0, d.index); }
    let durationMs = null;
    for (let j = i + 1; j < Math.min(lines.length, i + 40); j++) {
      if (/^(not ok|ok) \d+ - /.test(lines[j]) || /^# Subtest: /.test(lines[j])) break;
      const dm = lines[j].match(/^ {2}duration_ms: ([\d.]+)/);
      if (dm) { durationMs = Number(dm[1]); break; }
    }
    results.push({ ok: m[1] === 'ok', name: rest, key: nameKey(rest), directive, durationMs });
  }
  return results;
}

export function shardArgv(testFile) {
  return ['--import', pathToFileURL(join(here, 'studio-shard-hook.mjs')).href, '--test', '--test-reporter=tap', testFile];
}

// 并行运行全部分片。run(argv, { timeoutMs, env }) 由调用方提供（verify-all 的子进程封装）。
export async function runStudioShards({ root, count, run, timeoutMs, minPass = 0, weightsPath = DEFAULT_WEIGHTS, testFile = join('test', 'studio.test.ts') }) {
  const work = mkdtempSync(join(tmpdir(), 'mesh-verify-shards-'));
  const target = resolve(root, testFile);
  const weights = loadWeights(weightsPath);
  try {
    const shards = await Promise.all(Array.from({ length: count }, async (_, index) => {
      const manifestPath = join(work, `shard-${index}.json`);
      const env = {
        MESH_SHARD_TARGET: target,
        MESH_SHARD_INDEX: String(index),
        MESH_SHARD_COUNT: String(count),
        MESH_SHARD_MANIFEST: manifestPath,
        MESH_SHARD_WEIGHTS: weightsPath && existsSync(weightsPath) ? weightsPath : '',
      };
      const result = await run(shardArgv(testFile), { timeoutMs, env });
      let manifest = null;
      let manifestError = null;
      try { manifest = JSON.parse(readFileSync(manifestPath, 'utf8')); } catch (error) { manifestError = String(error?.message || error); }
      return { index, result, manifest, manifestError };
    }));
    return aggregateShards({ shards, count, weights, minPass });
  } finally {
    rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}

export function aggregateShards({ shards, count, weights, minPass = 0 }) {
  const problems = [];
  const failedOutputs = [];
  const totals = { tests: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 0 };
  const perShard = [];
  const manifests = shards.filter(s => s.manifest).map(s => s.manifest);
  const reference = manifests[0] || null;
  const registered = reference?.registered || [];
  const expectedPlan = reference ? planShards(registered, count, weights.tests) : [];
  const executed = new Map();
  let slowest = 0;

  if (shards.length !== count) problems.push(`分片结果数 ${shards.length} 与分片数 ${count} 不符`);
  if (!reference) problems.push('没有任何分片写出用例清单');
  else if (!registered.length) problems.push('分片清单中没有登记到任何用例');

  for (const shard of shards) {
    const { index, result, manifest } = shard;
    const own = [];
    const summary = tapSummary(result.output);
    const top = tapTopLevel(result.output);
    slowest = Math.max(slowest, result.ms || 0);
    perShard.push({ index, ms: result.ms, code: result.code, timedOut: !!result.timedOut, ...summary, topLevel: top.length });
    if (result.timedOut) own.push('超时');
    else if (result.code !== 0) own.push(`退出码 ${result.code}`);
    if (summary.pass === null) own.push('未解析到 TAP 汇总');
    for (const key of ['tests', 'pass', 'fail', 'cancelled', 'skipped', 'todo']) totals[key] += summary[key] || 0;
    if (summary.fail) own.push(`${summary.fail} 个失败`);
    if (summary.cancelled) own.push(`${summary.cancelled} 个取消`);
    if (summary.skipped) own.push(`${summary.skipped} 个跳过`);
    if (summary.todo) own.push(`${summary.todo} 个 todo`);
    const notOk = top.filter(t => !t.ok && !t.directive).map(t => t.name);
    if (notOk.length) own.push(`失败用例：${notOk.slice(0, 5).join('；')}${notOk.length > 5 ? ` 等 ${notOk.length} 个` : ''}`);
    const directed = top.filter(t => t.directive).map(t => `${t.name} # ${t.directive}`);
    if (directed.length) own.push(`SKIP/TODO 用例：${directed.slice(0, 5).join('；')}`);
    for (const t of top) executed.set(t.key, (executed.get(t.key) || 0) + 1);

    if (!manifest) own.push(`缺少分片清单（${shard.manifestError || '未写出'}）`);
    else if (reference) {
      if (manifest.index !== index || manifest.count !== count) own.push(`清单编号不符（${manifest.index}/${manifest.count}）`);
      if (JSON.stringify(manifest.registered) !== JSON.stringify(registered)) own.push('登记清单与其他分片不一致（源码或登记顺序不同）');
      if ((manifest.weightsSha256 || null) !== (weights.sha256 || null)) own.push('权重文件指纹不一致');
      const expected = expectedPlan.flatMap((k, ordinal) => (k === index ? [ordinal] : []));
      if (JSON.stringify(manifest.assigned) !== JSON.stringify(expected)) own.push('分片计划与汇总器重算结果不一致');
      // 本分片实际运行的顶层用例必须正好等于计划分给它的用例（多重集合比较）。
      const want = new Map();
      for (const ordinal of expected) { const k = nameKey(registered[ordinal]); want.set(k, (want.get(k) || 0) + 1); }
      const got = new Map();
      for (const t of top) got.set(t.key, (got.get(t.key) || 0) + 1);
      const missing = [...want].filter(([k, n]) => (got.get(k) || 0) < n).map(([k]) => k);
      const extra = [...got].filter(([k, n]) => (want.get(k) || 0) < n).map(([k]) => k);
      if (missing.length) own.push(`未运行分配的 ${missing.length} 个用例：${missing.slice(0, 3).join('；')}`);
      if (extra.length) own.push(`运行了未分配或重复的 ${extra.length} 个用例：${extra.slice(0, 3).join('；')}`);
    }
    if (own.length) {
      problems.push(`分片 ${index + 1}/${count}：${own.join('，')}`);
      failedOutputs.push(`── 分片 ${index + 1}/${count}（${((result.ms || 0) / 1000).toFixed(1)}s）──\n${result.output}`);
    }
  }

  // 全局对账：每个登记用例恰好运行一次。
  const registeredCount = new Map();
  for (const name of registered) { const k = nameKey(name); registeredCount.set(k, (registeredCount.get(k) || 0) + 1); }
  const missing = [...registeredCount].filter(([k, n]) => (executed.get(k) || 0) < n).map(([k]) => k);
  const duplicated = [...registeredCount].filter(([k, n]) => (executed.get(k) || 0) > n).map(([k]) => k);
  const unknown = [...executed.keys()].filter(k => !registeredCount.has(k));
  if (missing.length) problems.push(`遗漏 ${missing.length} 个用例：${missing.slice(0, 5).join('；')}`);
  if (duplicated.length) problems.push(`重复运行 ${duplicated.length} 个用例：${duplicated.slice(0, 5).join('；')}`);
  if (unknown.length) problems.push(`出现未登记的顶层结果 ${unknown.length} 个：${unknown.slice(0, 5).join('；')}`);
  const executedTotal = [...executed.values()].reduce((a, b) => a + b, 0);
  if (totals.pass < minPass) problems.push(`通过数 ${totals.pass} 低于下限 ${minPass}`);

  const exactlyOnce = !missing.length && !duplicated.length && !unknown.length && registered.length > 0;
  const detail = `tests=${totals.tests} pass=${totals.pass} fail=${totals.fail} cancelled=${totals.cancelled} skipped=${totals.skipped} todo=${totals.todo}`
    + ` · ${count} 分片 · 顶层用例 ${executedTotal}/${registered.length}${exactlyOnce ? ' 恰好各一次' : ''} · 最慢分片 ${(slowest / 1000).toFixed(1)}s`;
  return {
    ok: problems.length === 0,
    detail: problems.length ? `${problems.join('；')} · ${detail}` : detail,
    showOnFail: failedOutputs.join('\n'),
    shards: perShard,
    registered: registered.length,
    executed: executedTotal,
  };
}

// CLI：从一个或多个 TAP 输出生成权重文件（顶层用例耗时，毫秒取整；同名取最大值）。
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  if (argv[0] !== '--write-weights' || argv.length < 2) {
    console.error('用法：node test/studio-shards.mjs --write-weights <studio.tap> [更多 tap...]');
    process.exit(2);
  }
  const tests = {};
  for (const file of argv.slice(1)) {
    for (const t of tapTopLevel(readFileSync(file, 'utf8'))) {
      if (!t.ok || t.directive || t.durationMs === null) continue;
      const name = t.name.replace(/\\(.)/g, (_, c) => ({ n: '\n', r: '\r', t: '\t', f: '\f', v: '\v', b: '\b' })[c] ?? c);
      tests[name] = Math.max(tests[name] || 0, Math.round(t.durationMs));
    }
  }
  const sorted = Object.fromEntries(Object.entries(tests).sort((a, b) => b[1] - a[1]));
  writeFileSync(DEFAULT_WEIGHTS, `${JSON.stringify({
    note: 'studio.test.ts 顶层用例耗时（毫秒），只用于分片负载均衡；缺失或过期只影响均衡，不影响正确性。由 node test/studio-shards.mjs --write-weights 生成。',
    generatedAt: new Date().toISOString(),
    node: process.version,
    tests: sorted,
  }, null, 2)}\n`);
  console.log(`已写入 ${DEFAULT_WEIGHTS}（${Object.keys(sorted).length} 个用例）`);
}
