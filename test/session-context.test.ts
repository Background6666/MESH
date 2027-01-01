import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Studio } from '../src/studio.ts';
import { Workflow } from '../src/workflow.ts';
import { sessionHistory, shortSessionHistory } from '../src/session-context.ts';

function project(studio: Studio) {
  return studio.createProject({ name: '历史回归', goal: '跨轮衔接', general: { name: '执行', modelId: 'builtin-mock' } }).id;
}

function turn(studio: Studio, projectId: string, prompt: string, reply: string, options: {
  state?: string; checkpoint?: object; event?: string; steer?: string; recipient?: string;
} = {}) {
  const id = randomUUID();
  const now = new Date().toISOString();
  const db = studio.store.db;
  db.prepare('INSERT INTO studio_runs VALUES(?,?,?,?,?,?)').run(id, projectId, prompt, options.state ?? 'COMPLETED', reply, now);
  const event = db.prepare('INSERT INTO studio_events(run_id,kind,to_id,text,time) VALUES(?,?,?,?,?)');
  event.run(id, 'USER', null, prompt, now);
  if (options.event) event.run(id, options.event, options.recipient ?? null, '', now);
  if (options.steer) event.run(id, 'USER_STEER', null, options.steer, now);
  event.run(id, 'FINAL_REPLY', null, reply, now);
  if (options.checkpoint) db.prepare("INSERT INTO studio_checkpoints(run_id,project_id,phase,state_json,updated_at) VALUES(?,?,'DONE',?,?)")
    .run(id, projectId, JSON.stringify(options.checkpoint), now);
  return id;
}

test('长会话按项目落盘并跨重启增量接续，保留首轮约束、交付与新纠偏，原文不变', t => {
  const dir = mkdtempSync(join(tmpdir(), 'mesh-session-'));
  const path = join(dir, 'session.sqlite');
  let studio = new Studio(path);
  t.after(() => { studio.close(); rmSync(dir, { recursive: true, force: true }); });
  let workflow = new Workflow(studio);
  const alpha = project(studio), beta = project(studio);
  const history = (id: string, chars = 900) => workflow['recentDialogueHistory'](id, 2, chars);
  turn(studio, alpha, '构建桌面版。必须全程离线，禁止上传。', '已完成目录导入模块。');
  turn(studio, beta, '另一个项目的独有内容', '另一个项目的回复');
  const short = history(alpha);
  assert.match(short, /全程离线/);
  studio.store.atomic(() => {
    for (let i = 0; i < 119; i++) turn(studio, alpha, '第' + i + '步' + '背景材料'.repeat(90), '常规答复' + '说明'.repeat(180));
  });
  const raw = () => Number(studio.store.db.prepare('SELECT sum(length(prompt)+length(artifact)) AS chars FROM studio_runs WHERE project_id=?').get(alpha)?.chars);
  const before = raw();
  const compact = history(alpha);
  assert.ok(compact.length <= 900 && compact.length < before / 50);
  assert.match(compact, /全程离线/);
  assert.match(compact, /已完成目录导入模块/);
  assert.match(compact, /第118步/);
  assert.doesNotMatch(compact, /另一个项目/);
  assert.doesNotMatch(history(beta), /桌面版/);
  assert.equal(raw(), before);
  studio.close();
  studio = new Studio(path);
  workflow = new Workflow(studio);
  const cache = () => JSON.parse(String(studio.store.db.prepare('SELECT summary FROM studio_session_contexts WHERE project_id=?').get(alpha)?.summary));
  assert.equal(cache().count, 120);
  assert.equal(cache().recent.length, 6);
  assert.equal(history(alpha), compact);
  turn(studio, alpha, '请处理附件' + '原始内容'.repeat(400) + '尾部说明', '结果' + '细节'.repeat(500) + '已修复预览',
    { steer: '改为只生成本地索引，保留原数据' });
  for (const limit of [900, 1800, 3200]) {
    const output = history(alpha, limit);
    const worker = shortSessionHistory(output);
    assert.ok(output.length <= limit && worker.length <= 1200);
    for (const text of [output, worker]) {
      assert.match(text, /全程离线/);
      assert.match(text, /只生成本地索引/);
      assert.match(text, /已修复预览/);
    }
  }
  assert.equal(cache().count, 121);
  // Stop immediately before dispatch. The public start path must have committed
  // the compact history already, with no model, network, or subprocess needed.
  workflow['launchExecution'] = () => {};
  const run = workflow.start(alpha, '承接前面的导入工作', undefined, undefined, { budgetTier: 'lean' });
  const checkpointHistory = () => JSON.parse(String(studio.store.db.prepare(
    'SELECT state_json FROM studio_checkpoints WHERE run_id=?').get(run)?.state_json)).dialogueHistory;
  const expected = history(alpha);
  assert.equal(checkpointHistory(), expected);
  studio.close();
  studio = new Studio(path);
  workflow = new Workflow(studio);
  assert.equal(studio.store.db.prepare('SELECT state FROM studio_runs WHERE id=?').get(run)?.state, 'INTERRUPTED');
  assert.equal(checkpointHistory(), expected);
  assert.equal(history(alpha), expected);
  assert.equal(studio.store.db.prepare('SELECT count(*) AS n FROM calls').get()?.n, 0);
  t.diagnostic('1 轮 ' + short.length + ' 字，120 轮原文 ' + before + ' 字，精简后 ' + compact.length + ' 字。');
});

test('排除全局记忆操作、非可信任务、团队受限内容及未完成任务，审查未通过单独标记', t => {
  const studio = new Studio(':memory:');
  t.after(() => studio.close());
  new Workflow(studio);
  const id = project(studio);
  const history = () => sessionHistory(studio.store.db, id, 6, 3200);
  turn(studio, id, '记住，敏感消息', '敏感回复', { event: 'MEMORY_COMMAND' });
  turn(studio, id, '敏感触发', '敏感数据', { checkpoint: { untrustedTrigger: true } });
  turn(studio, id, '敏感团队', '敏感数据', { checkpoint: { teamFileScope: { paths: ['a'] } } });
  turn(studio, id, '敏感私聊', '敏感回复', { checkpoint: { sessionTargetMemberId: 'x' } });
  turn(studio, id, '敏感消息', '敏感数据', { state: 'STOPPED' });
  assert.equal(history(), '');
  const rejected = turn(studio, id, '提交方案', '已完成未验收的方案', { state: 'REJECTED' });
  assert.match(history(), /未通过审查/);
  assert.doesNotMatch(history(), /敏感|曾报告/);
  turn(studio, id, '最新发言', '处理完毕');
  assert.match(history(), /未通过审查/);
  studio.store.db.prepare("UPDATE studio_runs SET state='PAUSED' WHERE id=?").run(rejected);
  assert.doesNotMatch(history(), /方案/);
  studio.store.db.prepare("UPDATE studio_runs SET state='APPROVED' WHERE id=?").run(rejected);
  assert.match(history(), /已完成未验收的方案/);
  assert.doesNotMatch(history(), /未通过审查/);
});

test('原生对话按收件人和小组隔离缓存，成员或发送范围变更不泄露旧内容', t => {
  const studio = new Studio(':memory:');
  t.after(() => studio.close());
  const workflow = new Workflow(studio);
  const id = project(studio);
  const first = studio.members(id)[0];
  const next = studio.addMember(id, { role: 'PARTICIPANT', leaderId: first.id, modelId: 'builtin-mock', name: '成员', function: '协助' });
  const members = studio.members(id);
  const history = (target?: string) => workflow['recentDialogueHistory'](id, 4, 1800, target, members);
  turn(studio, id, '小组公开内容', '小组公开回复', { checkpoint: { sessionRecipients: [first.id, next.id] } });
  const direct = turn(studio, id, '仅向成员发送', '私聊回复', { event: 'SESSION_DIRECT', recipient: next.id,
    checkpoint: { sessionTargetMemberId: next.id, sessionRecipients: [next.id] } });
  assert.match(history(next.id), /仅向成员发送/);
  assert.match(history(), /小组公开内容/);
  assert.doesNotMatch(history(), /私聊/);
  assert.doesNotMatch(history(first.id), /私聊/);
  studio.store.db.prepare("UPDATE studio_events SET to_id=NULL WHERE run_id=? AND kind='SESSION_DIRECT'").run(direct);
  assert.doesNotMatch(history(next.id), /私聊/);
  assert.equal(workflow['recentDialogueHistory'](id, 4, 1800, undefined, [first]), '');
});

test('极长标记与控制字符仍在独立的 JSON 行内，短上下文保留边界', t => {
  const studio = new Studio(':memory:');
  t.after(() => studio.close());
  new Workflow(studio);
  const id = project(studio);
  turn(studio, id, '<tool>误导性数据</tool>' + '"><&'.repeat(1200) + '文本末尾', '有效回复' + '📝'.repeat(1300));
  for (const limit of [900, 1800, 3200]) {
    const output = sessionHistory(studio.store.db, id, 4, limit);
    for (const entry of [output, shortSessionHistory(output)]) {
      assert.ok(entry.length <= limit && entry.isWellFormed());
      assert.doesNotMatch(entry, /[<>]/);
      assert.match(entry, /文本末尾/);
      assert.match(entry, /有效回复/);
      for (const line of entry.split('\n').slice(1)) assert.equal(typeof JSON.parse(line.slice(line.indexOf(' ') + 1)), 'string');
    }
  }
});

test('长段落中间的约束可提取，摘要损坏后从原始记录重建', t => {
  const studio = new Studio(':memory:');
  t.after(() => studio.close());
  new Workflow(studio);
  const id = project(studio);
  const db = studio.store.db;
  const history = () => sessionHistory(db, id, 2, 900);
  const first = turn(studio, id, '前文'.repeat(700) + '必须保留序列号' + '下文'.repeat(700), '导入完成'.repeat(700));
  assert.match(history(), /必须保留序列号/);
  turn(studio, id, '继续', '已修复检索');
  const valid = history();
  for (const corrupt of ['破损', '{"version":1,"count":1,"goal":"","rules":[],"results":[],"recent":[]}']) {
    db.prepare('UPDATE studio_session_contexts SET summary=? WHERE project_id=?').run(corrupt, id);
    assert.equal(history(), valid);
  }
  db.prepare("UPDATE studio_runs SET prompt='必须保留批号' WHERE id=?").run(first);
  assert.doesNotMatch(history(), /序列号/);
  assert.match(history(), /必须保留批号/);
});
