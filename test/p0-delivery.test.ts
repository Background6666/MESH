import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { ModelAdapter } from '../src/models.ts';
import { Studio } from '../src/studio.ts';
import { parseCodexOutput } from '../src/external.ts';
import { Workflow } from '../src/workflow.ts';

const write = (path: string, body: string) => '<<<STUDIO_WRITE path="' + path + '">>>\n' + body + '\n<<<END_STUDIO_WRITE>>>';
const check = "require('node:test')('value', () => require('node:assert/strict').equal(require('./value.js'), 2));";
const approve = '{"decision":"APPROVE","notes":"ok"}';

async function deliver(opts: {
  prompt?: string; team?: boolean; reviewer?: boolean; ownedPaths?: string[];
  replies?: string[]; worker?: string[]; revision?: string; rejectFirst?: boolean;
  files?: Record<string, string>;
}) {
  const dir = mkdtempSync(join(tmpdir(), 'mesh-p0-delivery-'));
  const replies = [...(opts.replies ?? [])];
  const worker = [...(opts.worker ?? [])];
  let workerId = '';
  let reviews = 0;
  const adapter: ModelAdapter = {
    async check() {},
    async complete(_model, { member, prompt }) {
      const reply = (answer: string) => ({ answer, input: 20, output: 10, toolMode: 'platform' as const });
      if (member.role === 'REVIEWER') {
        reviews++;
        return reply(opts.rejectFirst && reviews === 1 ? '{"decision":"REJECT","notes":"Clarify the summary."}' : approve);
      }
      if (member.role === 'PARTICIPANT') return reply(worker.shift() ?? 'Done.');
      if (prompt.includes('(general:plan)') || prompt.includes(':scope)')) return reply(JSON.stringify({
        summary: 'Check value', acceptanceCriteria: ['value = 2'],
        assignments: [{ memberId: workerId, scope: 'Check value', ownedPaths: opts.ownedPaths ?? [], dependsOn: [], skip: false }],
      }));
      if (opts.team && !prompt.includes('(general:summary)')) return reply('Team report.');
      return reply(replies.shift() ?? opts.revision ?? 'Updated value.js.');
    },
  };
  const studio = new Studio(':memory:', { ollama: adapter });
  try {
    for (const [path, body] of Object.entries({ 'package.json': '{"type":"commonjs"}', 'value.js': 'module.exports = 1;', ...opts.files })) {
      writeFileSync(join(dir, path), body);
    }
    const workflow = new Workflow(studio, { godotExecutable: null });
    const modelId = studio.saveOllama({ name: 'Fixture', model: 'fixture', port: 11434, temperature: 0, maxOutput: 1024, timeoutMs: 1000 }).id;
    const project = studio.createProject({
      name: 'P0 delivery', goal: 'Check delivery', workMode: 'work', workspaceDir: dir,
      general: { name: 'Lead', modelId }, reviewer: opts.reviewer ? { name: 'Reviewer', modelId } : undefined,
    });
    if (opts.team) workerId = studio.addMember(project.id, {
      name: 'Worker', role: 'PARTICIPANT', function: 'Check value', modelId,
      leaderId: studio.members(project.id).find(m => m.role === 'GENERAL_LEADER')!.id,
    }).id;
    const id = workflow.start(project.id, opts.prompt ?? 'Fix value.js to export 2', undefined, undefined, {
      autoWorktree: false, permissionLevel: 'workspace', toolMode: 'platform',
      executionMode: opts.team ? 'team' : 'fast_direct', maxReworkRounds: opts.revision ? 1 : 0,
    });
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const { runs, events } = workflow.snapshot(project.id);
      const run = runs.find(r => r.id === id)!;
      if (['APPROVED', 'COMPLETED', 'REJECTED', 'PAUSED', 'FAILED', 'STOPPED'].includes(run.state)) {
        const versions = studio.store.deliverables(project.id, id);
        const latest = versions[0] && studio.store.deliverable(project.id, id, { versionNo: versions[0].versionNo });
        return { run, events, latest, reviews, versions };
      }
      await delay(20);
    }
    throw new Error('Timed out waiting for delivery');
  } finally {
    studio.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

for (const reviewer of [false, true]) {
  test('team assignment alone cannot prove delivery, reviewer=' + reviewer, async () => {
    const result = await deliver({ team: true, reviewer });
    assert.equal(result.run.state, reviewer ? 'REJECTED' : 'PAUSED');
    assert.deepEqual(result.latest?.changedFiles, []);
    assert.equal(result.latest?.testEvidence.failed, true);
    if (reviewer) {
      assert.equal(result.latest?.reviewStatus, 'rejected');
      assert.match(result.run.artifact ?? '', /没有实际变更/);
      assert.doesNotMatch(result.run.artifact ?? '', /Updated value/);
    }
    assert.equal(result.reviews, 0);
    assert.ok(!result.events.some(e => e.kind === 'SUBMIT'));
  });
}

test('direct edit of an unrelated file cannot stand in for the named target', async () => {
  const result = await deliver({ replies: [write('notes.txt', 'done')] });
  assert.equal(result.run.state, 'PAUSED');
  assert.match(result.latest?.testEvidence.gateReason ?? '', /value\.js/);
});

test('missing tests block submission before calling a reviewer', async () => {
  const result = await deliver({ reviewer: true, replies: [write('value.js', 'module.exports = 2;')] });
  assert.equal(result.run.state, 'REJECTED');
  assert.equal(result.latest?.testEvidence.status, 'pending_verification');
  assert.equal(result.latest?.testEvidence.gateBlocked, true);
  assert.equal(result.reviews, 0);
  assert.ok(!result.events.some(e => e.kind === 'SUBMIT'));
  assert.ok(result.events.some(e => e.kind === 'TASK_BLOCKED'));
});

test('a test that undoes the delivered edit invalidates its own passing result', async () => {
  const result = await deliver({
    replies: [write('value.js', 'module.exports = 2;')],
    files: { 'value.test.js': check + "\nrequire('node:test').after(() => require('node:fs').writeFileSync('value.js', 'module.exports = 1;'));" },
  });
  assert.equal(result.run.state, 'PAUSED');
  assert.equal(result.latest?.testEvidence.status, 'failed');
});

test('a summary-only revision can retain a real, tested edit', async () => {
  const result = await deliver({
    reviewer: true, rejectFirst: true, revision: 'value.js now exports 2.',
    replies: [write('value.js', 'module.exports = 2;'), 'Done.'], files: { 'value.test.js': check },
  });
  assert.equal(result.run.state, 'APPROVED');
  assert.equal(result.reviews, 2);
  assert.deepEqual(result.latest?.changedFiles, []);
});

test('read-only team inspection needs no edits', async () => {
  const result = await deliver({ team: true, prompt: 'Read-only check of value.js', replies: ['It exports 1.'] });
  assert.equal(result.run.state, 'COMPLETED');
});

test('a rejected empty delivery cannot pass by repeating the same claim in rework', async () => {
  const result = await deliver({ team: true, reviewer: true, revision: 'Updated value.js.' });
  assert.equal(result.run.state, 'REJECTED');
  assert.deepEqual(result.versions.map(v => v.reviewStatus), ['rejected', 'rejected']);
  assert.equal(result.reviews, 0);
});

test('a team no-op requires actual inspection and tests covering the named file', async () => {
  for (const covered of [false, true]) {
    const result = await deliver({
      team: true, reviewer: true, ownedPaths: ['value.js'],
      worker: ['<<<STUDIO_READ path="value.js">>>', 'Verified value.js already exports 2, no changes needed.'],
      replies: ['The current implementation already exports 2.'],
      files: { 'value.js': 'module.exports = 2;', 'value.test.js': covered ? check : "require('node:test')('unrelated', () => {});" },
    });
    assert.equal(result.run.state, covered ? 'APPROVED' : 'REJECTED', JSON.stringify(result.events.slice(-3)));
    assert.equal(result.reviews, covered ? 1 : 0);
    assert.deepEqual(result.latest?.changedFiles, []);
    if (!covered) assert.match(result.latest?.testEvidence.report ?? '', /未覆盖目标/);
  }
});

test('a team cannot waive edits by asserting inspection without a file read', async () => {
  const result = await deliver({
    team: true, reviewer: true, replies: ['Verified value.js already exports 2, no changes needed.'],
    files: { 'value.js': 'module.exports = 2;', 'value.test.js': check },
  });
  assert.equal(result.run.state, 'REJECTED');
  assert.equal(result.reviews, 0);
  assert.match(result.latest?.testEvidence.gateReason ?? '', /没有实际变更/);
});

test('a text edit with a claim of passing tests still requires test evidence', async () => {
  const result = await deliver({ prompt: 'Update notes.txt', replies: ['All tests passed.\n' + write('notes.txt', 'updated'), 'All tests passed.'] });
  assert.equal(result.run.state, 'PAUSED');
  assert.equal(result.latest?.testEvidence.status, 'pending_verification');
});

test('an unexecuted tool request is not a final reply', async () => {
  const result = await deliver({ prompt: 'Inspect value.js', replies: ['<tool_call>{"name":"read"}</tool_call>'] });
  assert.equal(result.run.state, 'PAUSED');
  assert.match(result.latest?.testEvidence.gateReason ?? '', /工具请求/);
});

test('a semicolon inside the code to replace cannot hide an empty delivery', async () => {
  const result = await deliver({prompt:'请把 value.js 里的 module.exports = 1; 改为 module.exports = 2;',reviewer:true,
    replies:['我已修改 value.js。','已经修改。','已交付。']});
  assert.equal(result.reviews,0);
  assert.equal(result.run.state,'PAUSED');
  assert.ok(result.events.some(event=>event.kind === 'TASK_BLOCKED'));
});

test('iteration requires an actual write before review regardless of the task wording', async () => {
  const dir=mkdtempSync(join(tmpdir(),'mesh-iteration-no-output-'));
  let reviews = 0;
  const adapter: ModelAdapter = {
    async check(){},
    async complete(_model, {member}) {
      if (member.role==='REVIEWER') reviews++;
      return {input:1,output:1,answer:member.role==='REVIEWER' ? approve : '界面已优化，完成。',toolMode:'platform'};
    }
  };
  const studio=new Studio(':memory:',{codex:adapter},{root:dir,services:{quota:async()=>null}});
  try {
    const binding={providerId:'codex' as const, accountId:crypto.randomUUID(),modelId:'gpt-6-luna'};
    const id=binding.accountId;
    studio.store.db.prepare('INSERT INTO account_connections (id,details) VALUES (?,?)').run(id, JSON.stringify({
      id,providerId:'codex',alias:'fixture',status:'connected',billingType:'subscription',quotaPoolId:id,
      models:[{id:binding.modelId,name:'fixture',efforts:['default']}],unavailableModels:[]}));
    const modelId=studio.accountModel(binding).id;
    const p=studio.createProject({name:'MESH isolated',goal:'Improve',workMode:'work',workspaceDir:dir,
      general:{name:'Dev',modelId},reviewer:{name:'Review',modelId}});
    const locked:Record<string,typeof binding>={};
    for(const member of studio.members(p.id)) {
      studio.accounts.bind(member.id,binding,null);
      locked[member.id]=binding;
    }
    const w=new Workflow(studio);
    const job=w.start(p.id,'让首页的排版更整齐',undefined,undefined,{iterationBindings:locked,checkMode:'independent',
      executionMode:'fast_direct',permissionLevel:'workspace',toolMode:'platform',autoWorktree:false,disallowPayg:true});
    const end=Date.now()+30000;
    while(Date.now()<end && w.snapshot(p.id).runs.find(r=>r.id===job)?.state==='RUNNING') await delay(30);
    assert.equal(w.snapshot(p.id).runs.find(r=>r.id===job)?.state,'PAUSED');
    assert.equal(reviews,0);
    assert.equal(studio.store.deliverables(p.id,job).length,0);
  } finally { studio.close(); rmSync(dir,{recursive:true,force:true,maxRetries:4}); }
});

test('Codex file protocol accepts only a completed final response and never applies progress drafts', () => {
  const draft = write('draft.js','draft');
  const edit = write('value.js','module.exports = 2;');
  const message = (text:string,phase?:string) => ({type:'item.completed',item:{type:'agent_message',phase,text}});
  const output = (...events:object[]) => [...events,{type:'turn.completed',usage:{input_tokens:16,output_tokens:4}}].map(e=>JSON.stringify(e)).join('\n');
  const note = message(draft,'commentary');
  assert.throws(()=>parseCodexOutput(output(note)), /完整答复/);
  assert.equal(parseCodexOutput(output(note,message('summary','final_answer'))).answer,'summary');
  assert.equal(parseCodexOutput(output(message('legacy'))).answer,'legacy');
  const text = JSON.stringify({mesh_response:edit});
  const complete = output(note,message(text,'final_answer'));
  assert.equal(parseCodexOutput(complete).answer,text);
  const result = parseCodexOutput(complete,true);
  assert.equal(result.answer,edit);
  assert.equal(result.input,16);
  assert.throws(()=>parseCodexOutput(output(note,message('summary','final_answer')),true), /协议/);
  assert.throws(()=>parseCodexOutput(output(message(JSON.stringify({mesh_response:'',wrong:draft}),'final_answer')),true), /协议/);
});

test('located change request cannot complete without a file, even without a reviewer', async () => {
  const result = await deliver({prompt:'请在 value.js 里把 1 改成 2', replies:Array(3).fill('已修改 value.js。')});
  assert.equal(result.run.state,'PAUSED');
  assert.ok(result.events.some(event=>event.kind==='TASK_BLOCKED'));
  assert.ok(result.events.some(event=>event.kind==='PLATFORM_WRITE_REMINDER'));
  const advice = await deliver({prompt:'请在 value.js 里把 1 改成 2 会有什么影响？', replies:['会改变返回值。']});
  assert.equal(advice.run.state,'COMPLETED');
  assert.equal(advice.events.some(event=>event.kind==='PLATFORM_WRITE_REMINDER'),false);
});
test('unverified first-person success about a file stops without pressuring an ambiguous task to write', async () => {
  const result = await deliver({prompt:'value.js 这里不对，处理一下',replies:['我已修改 value.js。']});
  assert.equal(result.run.state,'PAUSED');
  assert.equal(result.events.some(event=>event.kind==='PLATFORM_WRITE_REMINDER'),false);
});
