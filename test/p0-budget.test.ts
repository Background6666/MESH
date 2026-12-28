import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { RunTokenBudget, estimateTokens } from '../src/budget.ts';
import { plainAnswer } from '../src/readonly-reply.ts';
import { Studio } from '../src/studio.ts';
import { StudioError } from '../src/types.ts';
import type { ModelResponse } from '../src/types.ts';
import { Workflow } from '../src/workflow.ts';

test('changing a finite limit never grants extra tokens', () => {
  const budget = new RunTokenBudget({ tier: 'lean', spentInput: 500 });
  budget.setLimit(5500);
  assert.equal(budget.hardLimit, 5500);
  const hold = budget.reserve(4000, 3000);
  assert.equal(hold.amount, 5000);
  assert.equal(budget.remainingTokens, 0);
  budget.release(hold);
  budget.topUp(17200);
  assert.equal(budget.hardLimit, 22700);
  budget.setLimit(1200);
  assert.equal(budget.remainingTokens, 700);
});

test('headroom protects parallel calls but never becomes a charge for unmetered usage', () => {
  const b = new RunTokenBudget({ tier: 'lean', hardLimit: 22700 });
  const request = {
    model: { id: 'm', provider: 'deepseek-api', model: 'chat', name: 'fixture', port: 443, temperature: 0, maxOutput: 4096, timeoutMs: 1000 },
    project: { id: 'p', name: 'test', goal: 'check' },
    member: { id: 'owner', projectId: 'p', role: 'GENERAL_LEADER', name: 'test', function: 'check', modelId: 'm' },
    prompt: 'short', trustedProtocol: '规'.repeat(500), recoveryAllowance: 100, mayHandoff: true, mayUseDeepseek: true,
  } as const;
  const chatMessages = [{ role: 'tool', content: '查'.repeat(2000) }];
  const { reservation, estIn, maxAllowedOutput } = b.reserveCall({ ...request, chatMessages });
  assert.ok(estIn >= estimateTokens(JSON.stringify(chatMessages)) + estimateTokens(request.trustedProtocol));
  assert.equal(maxAllowedOutput, 4096);
  assert.ok(reservation.amount > estIn + maxAllowedOutput);
  assert.throws(() => b.reserveCall({ ...request, chatMessages }), { code: 'TOKEN_BUDGET_EXCEEDED' });
  const { snapshot } = b.settle(reservation, { input: null, output: 5, provider: 'deepseek-api', model: 'chat' },
    { input: estIn, output: 10 });
  assert.equal(snapshot.reservedTokens, 0);
  assert.equal(snapshot.spentTotal, estIn + 5);
  assert.equal(snapshot.estimatedCalls, 1);
});

async function stopped(w: Workflow, project: string, id: string) {
  for (let i = 0; i < 250; i++) {
    const snap = w.snapshot(project);
    const state = snap.runs.find(run => run.id === id)!.state;
    if (state !== 'RUNNING') return { state, budget: snap.runMeta[id].tokenBudget!,
      events: snap.events.filter(e => e.run_id === id), pause: snap.checkpoints[id]?.pauseKind };
    await delay(10);
  }
  throw Error('fixture did not stop');
}

const options = { executionMode: 'fast_direct', permissionLevel: 'read_only', budgetTier: 'lean' } as const;
const answer = '已核对只读检索结果。';

// All connections, quota readings and adapters are in-memory fixtures.
function fallbackRun(t: TestContext, response: Partial<ModelResponse> = {}, { limit = 22700, padding = '', automatic = false, meteredBackup = false } = {}) {
  const calls: string[] = [];
  let savedAtSettlement = false;
  const primary = { providerId: 'claude-code', modelId: 'lead', accountId: 'first', effort: 'default' } as const;
  const backup = { providerId: meteredBackup ? 'deepseek-harness' : 'minimax-code', modelId: 'helper', accountId: 'second',
    effort: 'default', autoSwitchOnQuota: true, costLimitUsd: null } as const;
  const studio = new Studio(':memory:', {
    'claude-code': { async check() {}, async complete() {
      calls.push('primary');
      if (calls.length === 1) throw new StudioError('MODEL_AUTH', 'fixture unavailable');
      return { answer: 'fresh', input: 50, output: 17 };
    } },
    [backup.providerId]: { async check() {}, async complete() {
      calls.push('backup');
      return { answer, input: 23500, output: 5996, ...response };
    } },
  });
  t.after(() => studio.close());
  studio.accounts.execution = async () => ({});
  studio.accounts.quota = async () => null;
  const db = studio.store.db;
  for (const { providerId, modelId, accountId } of [primary, backup]) {
    db.prepare('INSERT INTO account_connections(id, details) VALUES (?,?)').run(accountId, JSON.stringify({
      id: accountId, providerId, alias: accountId, status: 'connected', billingType: 'subscription',
      quotaPoolId: accountId, models: [{ id: modelId, name: modelId, efforts: ['default'] }], unavailableModels: [],
    }));
  }
  const p = studio.createProject({ name: 'offline', goal: '只读检索', general: { name: 'owner', modelId: studio.accountModel(primary).id } });
  const member = studio.members(p.id)[0];
  if (automatic) studio.store.setAutoFallbackAccounts(p.id, true);
  studio.accounts.bind(member.id, primary, automatic ? null : backup);
  const w = new Workflow(studio);
  const read = () => JSON.parse(String(db.prepare('SELECT state_json FROM studio_checkpoints WHERE run_id=?').get(id)?.state_json));
  const run = studio.testMember.bind(studio);
  studio.testMember = async (...args: Parameters<Studio['testMember']>) => {
    const result = await run(...args);
    if (result.provider === backup.providerId) savedAtSettlement = read().heldReadonlyReply?.callId === result.callId;
    return result;
  };
  const id = w.start(p.id, '只读搜索并概括结果。' + padding, undefined, undefined, { ...options, customTokenBudget: limit });
  const resume = async (extraTokens: number) => {
    const next = new Workflow(studio);
    await next.resume(p.id, id, undefined, { extraTokens });
    return stopped(next, p.id, id);
  };
  return { setLimit: (limit: number) => w.updateRunBudget(p.id, id, limit), calls, read, resume, first: stopped(w, p.id, id), saved: () => savedAtSettlement,
    unbindBackup: () => studio.accounts.bind(member.id, primary, null),
    invalidateReceipt: () => db.prepare("UPDATE calls SET status='FAILED' WHERE id=?").run(read().heldReadonlyReply.callId),
    receipts: () => studio.calls(p.id) };
}

test('large search with fallback pauses before dispatch at 5500 and after an explicit top-up to 22700', async t => {
  // Approximately 15,167 tokens under the former prompt + maxOutput estimate.
  const f = fallbackRun(t, {}, { limit: 5500, padding: '例'.repeat(9081) });
  const first = await f.first;
  assert.equal(first.pause, 'BUDGET');
  assert.equal(first.budget.hardLimit, 5500);
  assert.deepEqual(f.calls, []);
  const again = await f.resume(17200);
  assert.equal(again.budget.hardLimit, 22700);
  assert.deepEqual(f.calls, []);
  assert.equal(again.pause, 'BUDGET');
  assert.equal(again.budget.spentTotal, 0);
  assert.equal(again.budget.reservedTokens, 0);
  assert.equal(f.receipts().length, 0);
});

test('settled fallback survives a short top-up and exact funding without a second charge', async t => {
  const f = fallbackRun(t);
  const first = await f.first;
  assert.equal(first.pause, 'BUDGET');
  assert.equal(first.budget.effectiveSpentTotal, 29496);
  assert.equal(first.budget.hardLimit, 22700);
  assert.equal(first.budget.reservedTokens, 0);
  assert.ok(f.saved(), 'fallback was missing at settlement commit');
  assert.equal(first.events.filter(e => e.kind === 'BUDGET_WARNING').length, 1);
  assert.ok(first.events.some(e => e.kind === 'BUDGET_WARNING' && e.text.includes('6,796')));
  assert.ok(!first.events.some(e => e.kind === 'FINAL_REPLY'));
  const short = await f.resume(6795);
  assert.equal(short.pause, 'BUDGET');
  assert.equal(short.budget.hardLimit, 29495);
  assert.equal(short.budget.spentTotal, 29496);
  assert.deepEqual(f.calls, ['primary', 'backup']);
  const done = await f.resume(1);
  assert.equal(done.state, 'COMPLETED');
  assert.equal(done.budget.hardLimit, 29496);
  assert.equal(done.budget.spentTotal, 29496);
  assert.deepEqual(f.calls, ['primary', 'backup']);
  assert.equal(f.receipts().length, 2);
  assert.equal(done.events.filter(e => e.kind === 'READ_REPLY_REUSED').length, 1);
  assert.ok(done.events.some(e => e.kind === 'FINAL_REPLY' && e.text.includes(answer)));
  assert.equal(f.read().heldReadonlyReply, undefined);
});

test('automatic subscription fallback keeps the actual model when reusing a settled reply', async t => {
  const f = fallbackRun(t, {}, { automatic: true });
  assert.equal((await f.first).pause, 'BUDGET');
  assert.equal(f.saved(), true);
  const done = await f.resume(6796);
  assert.equal(done.state, 'COMPLETED');
  assert.deepEqual(f.calls, ['primary', 'backup']);
  assert.equal(done.budget.spentTotal, 29496);
  const modes = f.read().modelToolModes as Record<string, { provider: string }>;
  assert.ok(Object.values(modes).some(mode => mode.provider === 'minimax-code'));
});

test('a legacy DSH subscription record cannot silently become an automatic paid fallback',async t=>{
  const f=fallbackRun(t, {}, {automatic:true, meteredBackup:true});
  assert.equal((await f.first).pause,'AUTH');
  assert.deepEqual(f.calls,['primary']);
});

test('failed receipt invalidates the settled reply', async t => {
  const f = fallbackRun(t);
  assert.equal((await f.first).pause, 'BUDGET');
  assert.equal(f.saved(), true);
  f.invalidateReceipt();
  const done = await f.resume(30000);
  assert.equal(done.state, 'COMPLETED');
  assert.deepEqual(f.calls, ['primary', 'backup', 'primary']);
  assert.ok(done.events.some(e => e.kind === 'READ_REPLY_EXPIRED'));
});

test('removed backup invalidates the settled reply', async t => {
  const f = fallbackRun(t);
  assert.equal((await f.first).pause, 'BUDGET');
  f.unbindBackup();
  const done = await f.resume(30000);
  assert.equal(done.state, 'COMPLETED');
  assert.deepEqual(f.calls, ['primary', 'backup', 'primary']);
  assert.ok(done.events.some(e => e.kind === 'FINAL_REPLY' && e.text.includes('fresh')));
  assert.ok(!done.events.some(e => e.kind === 'READ_REPLY_REUSED'));
});

test('a fallback tool request in an assistant content block cannot be held or replayed', async t => {
  const f = fallbackRun(t, { assistantMessage: { role: 'assistant', content: [{ type: 'tool_use', name: 'search' }] } });
  assert.equal((await f.first).pause, 'BUDGET');
  assert.equal(f.saved(), false);
  assert.equal(f.read().heldReadonlyReply, undefined);
  const done = await f.resume(30000);
  assert.equal(done.state, 'COMPLETED');
  assert.deepEqual(f.calls, ['primary', 'backup', 'primary']);
  assert.ok(!done.events.some(e => e.kind === 'READ_REPLY_REUSED'));
});

test('only matching, tool-free platform messages qualify for reuse', () => {
  const message = { role: 'assistant', content: answer };
  const reply = { answer, input: 3, output: 2 };
  assert.equal(plainAnswer(answer, { ...reply, assistantMessage: message }), true);
  assert.equal(plainAnswer(answer, { ...reply, sessionId: 'other' }), false);
  assert.equal(plainAnswer(answer, { ...reply, toolCallIds: ['tool'] }), false);
  assert.equal(plainAnswer(answer, { ...reply, assistantMessage: { ...message, tool_calls: [{ id: 'tool' }] } }), false);
  assert.equal(plainAnswer(answer, { ...reply, assistantMessage: { ...message, content: 'other' } }), false);
  assert.equal(plainAnswer('<<<STUDIO_SEARCH query="x">>>'), false);
  assert.equal(plainAnswer('{"tool_calls":[{"name":"search","arguments":{}}]}'), false);
});

test('system instructions and project goal consume input headroom before setting the output cap', async t => {
  const sent: number[] = [];
  const studio = new Studio(':memory:', { ollama: { async check() {}, async complete(model, ctx) {
    assert.equal(model.maxOutput, ctx.execution?.maxOutputTokens);
    sent.push(estimateTokens(ctx.prompt) + estimateTokens(ctx.project.instructions!) + estimateTokens(ctx.project.goal) + model.maxOutput);
    return { answer, input: 25, output: 5 };
  } } });
  t.after(() => studio.close());
  const m = studio.saveOllama({ name: 'offline', model: 'fixture', port: 11434, temperature: 0, maxOutput: 4096, timeoutMs: 1000 });
  const p = studio.createProject({ name: 'metadata', goal: '项'.repeat(2100), instructions: '规'.repeat(3100),
    general: { name: 'owner', modelId: m.id } });
  const w = new Workflow(studio);
  const id = w.start(p.id, '只读检查', undefined, undefined, { ...options, customTokenBudget: 5500 });
  const first = await stopped(w, p.id, id);
  assert.deepEqual(sent, []);
  assert.equal(first.pause, 'BUDGET');
  await w.resume(p.id, id, undefined, { extraTokens: 4000 });
  assert.equal((await stopped(w, p.id, id)).state, 'COMPLETED');
  assert.equal(sent.length, 1);
  assert.ok(sent[0] <= 9500);
  assert.equal(studio.model(m.id).maxOutput, 4096);
});

test('editing the budget on a paused run respects small exact limits', async t => {
  const f = fallbackRun(t, {}, {limit:5500, padding:'例'.repeat(9081)});
  assert.equal((await f.first).state, 'PAUSED');
  assert.equal(f.setLimit(22700).tokenBudget.hardLimit, 22700);
  assert.throws(() => f.setLimit(22700.5));
  assert.throws(() => f.setLimit(20_000_001));
  assert.equal(f.read().tokenBudget.hardLimit, 22700);
});
