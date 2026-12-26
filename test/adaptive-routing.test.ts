import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Studio } from '../src/studio.ts';
import { Workflow } from '../src/workflow.ts';
import { linkTaskCall } from '../src/run-usage.ts';
import { smartDifficulty, smartPick, smartTeam } from '../src/smart-routing.ts';

const task = '分析同步架构的性能问题，给出优化建议';
function fixture(t: TestContext, workspaceDir?: string) {
  const observed: string[] = [];
  const studio = new Studio(':memory:', { ollama: {
    async check() {},
    async complete(model) {
      observed.push(model.model);
      return { answer: model.model === 'audit'
        ? JSON.stringify({ decision: 'APPROVE', notes: '已独立复核' }) : '建议先检查同步任务耗时。',
        input: 10, output: 10 };
    },
  } });
  const workflow = new Workflow(studio);
  const { db } = studio.store;
  t.after(() => studio.store.close());
  const local = (model: string) => studio.saveOllama({ name: model, model, port: 11434,
    temperature: 0, maxOutput: 512, timeoutMs: 1000 });
  const main = local('main'), audit = local('audit'), worker = local('worker');
  const { id: projectId } = studio.createProject({
    name: '离线回放', workspaceDir, goal: '验证按首轮验收记录派工',
    general: { name: '负责人', modelId: main.id }, reviewer: { name: '复核', modelId: audit.id },
  });
  const general = studio.members(projectId).find(m => m.role === 'GENERAL_LEADER')!;
  const member = studio.addMember(projectId, { role: 'PARTICIPANT', name: '开发', function: '开发',
    leaderId: general.id, modelId: worker.id });
  let seq = 0;
  function record(team: boolean, pass: boolean, extra: {
    prompt?: string; age?: number; provider?: string; empty?: boolean; calls?: number; skipped?: boolean;
  } = {}) {
    const id = 'run-' + (++seq);
    const time = new Date(Date.now() - (extra.age ?? 1) * 86400000 + seq).toISOString();
    db.prepare('INSERT INTO studio_runs (id,project_id,prompt,state,started) VALUES (?,?,?,?,?)')
      .run(id, projectId, extra.prompt ?? task, pass ? 'APPROVED' : 'REJECTED', time);
    const keys = team ? ['general:plan', 'worker:' + member.id + ':work', 'general:summary'] : ['general:direct_exec'];
    for (let i = 0; i < (extra.calls ?? keys.length); i++) {
      const key = keys[i] ?? keys.at(-1)!;
      const recipient = key.startsWith('worker:') ? member : general;
      const taskId = id + '-' + i;
      db.prepare(`INSERT INTO studio_tasks (id,project_id,run_id,task_code,task_key,to_member_id,
        label,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)`)
        .run(taskId, projectId, id, taskId, key, recipient.id, '测试', extra.skipped ? 'SKIPPED' : 'COMPLETED', time, time);
      const callId = studio.store.startCall(recipient, recipient === general ? main : worker);
      db.prepare("UPDATE calls SET started_at=?,finished_at=?,status='SUCCEEDED',provider=? WHERE id=?")
        .run(time, time, extra.provider ?? 'ollama', callId);
      linkTaskCall(db, taskId, callId, i >= keys.length);
    }
    const status = pass ? 'passed' : 'failed';
    const checks = extra.empty ? [] : [{ command: 'node --test', exitCode: pass ? 0 : 1, status }];
    db.prepare(`INSERT INTO studio_deliverable_versions (id,project_id,run_id,version_no,rework_round,
      summary,changed_files_json,diff_text,test_evidence_json,review_status,approval_meta_json,created_at)
      VALUES (?,?,?,1,0,'','[]','',?,?,'{}',?)`)
      .run(id, projectId, id, JSON.stringify({ status, failed: !pass, checks }), pass ? 'approved' : 'rejected', time);
    return id;
  }
  function seed(directCalls = 1, teamPasses = 1) {
    for (let i = 0; i < 4; i++) {
      record(false, true, { calls: directCalls });
      record(true, i < teamPasses);
    }
  }
  const route = (prompt = task, project = projectId) => smartTeam(prompt, smartDifficulty(prompt), 80,
    3, 0, false, 4, { db, projectId: project });
  return { db, workflow, projectId, record, seed, route, observed };
}

test('同项目双侧各四轮验收才可由团队缩为直达，保留理由和实际调用中位数', t => {
  const { record, route, projectId } = fixture(t);
  const baseline = smartTeam(task, 'complex', 80, 3, 0, false, 4);
  assert.deepEqual(route(), baseline);
  for (let i = 0; i < 4; i++) record(false, true);
  for (let i = 0; i < 3; i++) record(true, i === 0);
  assert.deepEqual(route(), baseline);
  record(true, false);
  assert.equal(route().team, false);
  assert.equal(route().limit, 0);
  assert.match(route().reason, /直达 4\/4、团队 1\/4.*中位数 1 对 3/);
  assert.deepEqual(route(task, projectId + '-other'), baseline);
});

test('过时、异难度、模拟、空检查、未执行、损坏或重复的记录不提供额外证据', t => {
  const { db, route, record } = fixture(t);
  for (let i = 0; i < 4; i++) record(true, false);
  for (let i = 0; i < 3; i++) record(false, true, { calls: i === 0 ? 10 : 1 });
  record(false, true, { age: 31 });
  record(false, true, { prompt: '改个错字' });
  record(false, true, { provider: 'mock' });
  record(false, true, { skipped: true });
  record(false, true, { empty: true });
  const bad = record(false, true);
  db.prepare("UPDATE studio_deliverable_versions SET test_evidence_json='{' WHERE id=?").run(bad);
  assert.equal(route().team, true);
  record(false, true);
  assert.equal(route().team, false);
});

test('首轮通过率差异不足或直达调用更多时保留原派工', t => {
  const { seed, route } = fixture(t);
  seed(1, 3);
  assert.equal(route().team, true);
  const second = fixture(t);
  second.seed(5);
  assert.equal(second.route().team, true);
});

test('只比较最近各十二轮，512 次调用的回放不写入数据库', t => {
  const { record, route, db } = fixture(t);
  for (let i = 0; i < 32; i++) {
    record(false, i >= 20, { calls: 3 });
    record(true, i < 20, { calls: 13 });
  }
  const changes = () => db.prepare('SELECT total_changes() AS n').get()?.n;
  const before = changes();
  const times: number[] = [];
  for (let i = 0; i < 11; i++) {
    const start = performance.now();
    assert.match(route().reason, /直达 12\/12、团队 0\/12.*中位数 3 对 13/);
    times.push(performance.now() - start);
  }
  assert.equal(changes(), before);
  t.diagnostic('内存库 512 次调用，查询与派工中位数 ' + times.sort((a,b) => a-b)[5].toFixed(2) + ' ms');
});

test('显式分工、单人、额度和席位限制优先于历史表现', t => {
  const { seed, route, db, projectId } = fixture(t);
  seed();
  for (const prefix of ['多模块', '团队完成', '并行开发', '两人配合', '由小组共同', '多个智能体', 'split the work']) {
    assert.equal(route(prefix + task).team, true);
  }
  assert.match(route('指定单人' + task).reason, /指定单人/);
  assert.match(smartTeam(task, 'complex', 10, 3, 0, false, 4, { db, projectId }).reason, /额度/);
  assert.match(smartTeam(task, 'complex', 80, 0, 0, false, 4, { db, projectId }).reason, /协作者/);
});

test('智能模型候选跳过失效、跨家族和按量账户，保留常规任务手选模型', () => {
  const models = [{ id: 'gpt-astra-x', available: false }, { id: 'gpt-astra-y', status: 'unavailable' },
    { id: 'gpt-astra-z' }, { id: 'claude-opus' }, { id: 'gpt-astra' }];
  const blocked = ['gpt-astra-z'];
  assert.equal(smartPick('codex', 'gpt-main', models, null, 'complex', blocked).name, 'gpt-astra');
  assert.equal(smartPick('codex', 'gpt-main', models, null, 'moderate', blocked).name, 'gpt-main');
  assert.equal(smartPick('openai-api', 'gpt-main', models, null, 'complex', blocked).name, 'gpt-main');
  assert.equal(smartPick('codex', 'gpt-main', models, null, 'complex', [...blocked, 'gpt-astra']).name, 'gpt-main');
});

test('真实工作流使用离线适配器，智能缩编后仍按绑定模型执行并独立复核', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mesh-routing-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const { db, seed, workflow, projectId, observed } = fixture(t, dir);
  const run = async (executionMode: 'smart' | 'team' = 'smart', permissionLevel: 'workspace' | 'read_only' = 'workspace') => {
    const id = workflow.start(projectId, task, undefined, undefined, {
      executionMode, permissionLevel, checkMode: 'independent', disallowPayg: true, autoWorktree: false, toolMode: 'platform',
    });
    const status = () => db.prepare('SELECT state FROM studio_runs WHERE id=?').get(id)?.state;
    const deadline = Date.now() + 5000;
    while (status() === 'RUNNING' && Date.now() < deadline) await delay(10);
    const events = db.prepare("SELECT text FROM studio_events WHERE kind='SMART_ROUTING' AND run_id=?").get(id);
    assert.equal(status(), 'APPROVED');
    return { summary: String(events?.text), calls: observed.splice(0) };
  };
  const baseline = await run();
  assert.match(baseline.summary, /团队规划/);
  assert.ok(baseline.calls.includes('worker') && baseline.calls.includes('audit'));
  seed();
  const adaptive = await run();
  assert.match(adaptive.summary, /直达 4\/4、团队 1\/4/);
  assert.deepEqual(adaptive.calls, ['main', 'audit']);
  t.diagnostic('相同请求，原派工 ' + baseline.calls.length + ' 次，历史缩编后 ' + adaptive.calls.length + ' 次');
  const manual = await run('team');
  assert.ok(manual.calls.includes('worker') && manual.calls.includes('audit'));
  const readOnly = await run('smart', 'read_only');
  assert.match(readOnly.summary, /团队规划/);
  assert.ok(readOnly.calls.includes('worker') && readOnly.calls.includes('audit'));
});
