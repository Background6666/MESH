import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { RunTokenBudget, restoreTokenBudget } from '../src/budget.ts';
import { detectCoordinationLinks, detectOwnedPathConflicts, overlapPairs } from '../src/coordination.ts';
import { Studio } from '../src/studio.ts';
import { Workflow } from '../src/workflow.ts';
import { StudioError } from '../src/types.ts';
import type { RunOptions } from '../src/types.ts';

// Adapters are in-process fakes. No account, workspace, socket or CLI is used.
async function fixture(opts: RunOptions, failure?: string, tokens = 15) {
  const calls: string[] = [];
  const studio = new Studio(':memory:', { 'openai-api': {
    async check() {},
    async complete(_model, { prompt, member }) {
      calls.push(member.name);
      if (failure) throw new StudioError(failure, '模拟错误');
      const answer = prompt.includes('general:plan') ? '{"summary":"计划","assignments":[]}' : '完成';
      return { input: tokens, output: 5, answer };
    },
  } });
  try {
    const model = studio.saveExternal('openai-api', 'mock-routing', '模拟');
    const project = studio.createProject({ name: '离线', goal: '离线测试', general: { name: '主力', modelId: model.id } });
    const leader = studio.addMember(project.id, { role: 'LEADER', function: '统筹', name: '组长', modelId: model.id });
    studio.addMember(project.id, { role: 'PARTICIPANT', function: '翻译', name: '协作', modelId: model.id, leaderId: leader.id });
    const workflow = new Workflow(studio, { autoResumeDelayMs: 20 });
    const id = workflow.start(project.id, '把按钮文案改成继续', undefined, undefined, opts);
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      await delay(30);
      const snap = workflow.snapshot(project.id);
      const run = snap.runs.find(r => r.id === id)!;
      if (run.state === 'RUNNING') continue;
      if (run.state === 'PAUSED') await delay(150);
      const row = studio.store.db.prepare('SELECT state_json FROM studio_checkpoints WHERE run_id=?').get(id)!;
      return { calls, state: JSON.parse(String(row.state_json)), events: workflow.snapshot(project.id).events.map(e => e.kind), status: run.state };
    }
    throw new Error('离线测试超时');
  } finally { studio.close(); }
}

test('简单任务自动直达且预算精简，明确团队和预算优先', async () => {
  const simple = await fixture({}, undefined, 2_000_000);
  assert.equal(simple.status, 'COMPLETED');
  assert.deepEqual(simple.calls, ['主力']);
  assert.equal(simple.state.budgetTier, 'lean');
  assert.equal(simple.state.directExecution, true);
  const zero = await fixture({ customTokenBudget: 0 }, undefined, 2_000_000);
  assert.equal(zero.state.budgetTier, 'lean');
  const team = await fixture({ executionMode: 'team', budgetTier: 'deep' }, undefined, 2_000_000);
  assert.equal(team.state.budgetTier, 'deep');
  assert.equal(team.state.executionMode, 'team');
  assert.ok(team.calls.includes('组长'));
  for (const result of [simple, zero, team]) {
    assert.equal(result.status, 'COMPLETED');
    assert.equal(result.state.tokenBudget.hardLimit, null);
    assert.ok(result.state.tokenBudget.spentTotal >= 2_000_000);
    assert.equal(result.events.includes('BUDGET_WARNING'), false);
  }
});

test('恢复旧预设时保留已用统计，旧自定义及新手填同值上限继续生效', () => {
  const old = new RunTokenBudget({ tier: 'standard', spentInput: 470000, hardLimit: 500000 }).snapshot();
  assert.equal(restoreTokenBudget(old).hardLimit, 500000);
  delete old.limitSource;
  assert.equal(restoreTokenBudget(old).hardLimit, 500000);
  const restored = restoreTokenBudget({ ...old, label: '标准（默认）', warned: true });
  assert.equal(restored.unlimited, true);
  assert.equal(restored.warned, false);
  assert.equal(restored.spentInput, 470000);
  assert.equal(restored.usagePercent, null);
  assert.equal(restoreTokenBudget(restored).hardLimit, null);
});

test('同项目与空契约不协商，接口、信号、文件冲突合并为一对', () => {
  const tasks = ['a', 'b'].map((memberId, i) => ({
    memberId, scope: '单独开发', ownedPaths: [memberId + '.js'], deliverables: [], avoidOverlapWith: [],
    coordinationWith: [i ? 'a' : 'b'], sharedContracts: ['同一项目', '同属一个项目', 'same repository', '统一代码风格', ''],
  }));
  assert.deepEqual(detectCoordinationLinks(tasks), []);
  tasks[0].sharedContracts.push('GET /v1/items', 'signal   health_changed');
  tasks[1].sharedContracts.push('GET /v1/items', 'signal health_changed');
  tasks[1].ownedPaths = tasks[0].ownedPaths;
  const pairs = overlapPairs(detectOwnedPathConflicts(tasks), detectCoordinationLinks(tasks));
  assert.equal(pairs.length, 1);
  assert.deepEqual(pairs[0].sharedContracts, ['GET /v1/items', 'signal health_changed']);
  assert.deepEqual(pairs[0].paths, ['a.js']);
});

test('单次模型重试后不能再自动续跑或改派', async () => {
  const result = await fixture({}, 'MODEL_BUSY');
  assert.equal(result.status, 'PAUSED');
  assert.deepEqual(result.calls, ['主力', '主力']);
  assert.equal(result.state.automaticRecoveries['general:direct_exec'], 'retry');
  assert.ok(!result.events.some(k => ['AUTO_RESUME_SCHEDULED', 'AUTO_FAILOVER'].includes(k)));
});

test('小额上限在首次调用前生效，不自动放宽至默认值', async () => {
  const result = await fixture({ customTokenBudget: 30 });
  assert.equal(result.status, 'PAUSED');
  assert.equal(result.state.tokenBudget.hardLimit, 30);
  assert.deepEqual(result.calls, []);
});

test('首次结算直接越限时仍记录预警并暂停', async () => {
  const result = await fixture({ customTokenBudget: 10000 }, undefined, 12000);
  assert.equal(result.status, 'PAUSED');
  assert.equal(result.state.tokenBudget.warned, true);
  assert.equal(result.events.filter(k => k === 'BUDGET_WARNING').length, 1);
  assert.deepEqual(result.calls, ['主力']);
});

test('并发预留不可超额，到 80% 只提醒一次，错误缓存数不得抵扣过往输入', () => {
  const b = new RunTokenBudget({ tier: 'lean', hardLimit: 1000 });
  const first = b.reserve(700, 100);
  assert.throws(() => b.reserve(190, 100), { code: 'TOKEN_BUDGET_EXCEEDED' });
  const actual = { input: 700, output: 100, provider: 'mock' as const, model: 'fake' };
  assert.equal(b.settle(first, actual, actual).warningTriggered, true);
  const second = b.reserve(20, 80);
  assert.equal(b.settle(second, { ...actual, input: 20, output: 80, cached: 5000 }, actual).warningTriggered, false);
  assert.equal(b.spentCached, 20);
  assert.equal(b.remainingTokens, 118);
  b.topUp(1);
  assert.equal(b.remainingTokens, 119);
  assert.throws(() => b.reserve(120, 10), { code: 'TOKEN_BUDGET_EXCEEDED' });
});
