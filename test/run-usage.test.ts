import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { Studio } from '../src/studio.ts';
import { Workflow } from '../src/workflow.ts';
import { StudioError } from '../src/types.ts';
import { runUsage, linkTaskCall } from '../src/run-usage.ts';

test('live task calls, adapter retry, snapshot and handoff agree', async () => {
  let attempts = 0;
  const gate = Promise.withResolvers<void>();
  const studio = new Studio(':memory:', { mock: {
    async check() {},
    async complete() {
      await gate.promise;
      if (!attempts++) throw new StudioError('MODEL_BUSY', 'busy');
      return { answer: 'done', input: 50, output: 11, cached: 20 };
    },
  } });
  try {
    const workflow = new Workflow(studio);
    const project = studio.createProject({ name: 'usage', goal: 'test', general: { name: 'A', modelId: 'builtin-mock' } });
    const id = workflow.start(project.id, 'test');
    for (let i = 0; !runUsage(studio.store.db, project.id, id) && i < 300; i++) await delay(10);
    const live = workflow.snapshot(project.id).runMeta[id].usage!;
    gate.resolve();
    assert.equal(live.total.running, 1);
    assert.equal(live.total.input, null);
    for (let i = 0; i < 500 && workflow.snapshot(project.id).runs[0].state === 'RUNNING'; i++) await delay(10);
    const result = workflow.snapshot(project.id).runMeta[id].usage!;
    assert.equal(result.total.running, 0);
    assert.equal(result.total.input, result.total.calls * 50);
    assert.equal(result.total.retries, 1);
    assert.equal(result.total.unmeteredAttempts, 1);
    assert.equal(result.retry.input, 50);
    assert.equal(result.retry.unmeteredAttempts, 0);
    assert.equal(result.models[0].cached, result.total.calls * 20);
    assert.equal(result.tasks[0].member, 'A');
    assert.deepEqual((await workflow.handoffContext(project.id)).usage, { ...result, omittedTasks: 0 });
    assert.equal(runUsage(studio.store.db, 'other', id), null);
  } finally { studio.store.close(); }
});

test('negotiation and correction overlap but never inflate total, missing token counts stay unknown', async () => {
  const studio = new Studio(':memory:');
  try {
    const workflow = new Workflow(studio);
    const project = studio.createProject({ name: 'usage', goal: 'test', general: { name: 'A', modelId: 'builtin-mock' } });
    const db = studio.store.db;
    const member = studio.members(project.id)[0];
    db.prepare("INSERT INTO studio_runs(id,project_id,prompt,state,started) VALUES ('r',?,'test','COMPLETED','now')").run(project.id);
    assert.equal((await workflow.handoffContext(project.id)).usage, null);
    for (let i = 0; i < 13; i++) {
      const task = 'T-' + i;
      db.prepare(`INSERT INTO studio_tasks(id,project_id,run_id,task_code,task_key,to_member_id,label,status,created_at,updated_at)
        VALUES (?,?,'r',?,'negotiate:a:b:ask',?,'plan','COMPLETED','now','now')`).run(task, project.id, task, member.id);
      const call = studio.store.startCall(member, studio.models()[0]);
      linkTaskCall(db, task, call, i === 0);
      if (i === 1) db.prepare("UPDATE calls SET status='FAILED',attempts=1 WHERE id=?").run(call);
      else db.prepare("UPDATE calls SET model=?,status='SUCCEEDED',attempts=1,input_tokens=10,output_tokens=?,cost_usd=0.01 WHERE id=?")
        .run(i === 0 ? 'first' : 'other', i === 2 ? null : 5, call);
    }
    const usage = (await workflow.handoffContext(project.id)).usage!;
    assert.equal(usage.models.length, 3);
    assert.equal(usage.tasks.length, 12);
    assert.equal(usage.omittedTasks, 1);
    assert.equal(usage.total.estimatedUsd, 0.11);
    assert.equal(usage.total.unmeteredAttempts, 2);
    assert.equal(usage.total.cached, null);
    assert.equal(usage.negotiation.failed, 1);
    assert.equal(usage.retry.estimatedUsd, 0.01);
    assert.deepEqual(usage.total, usage.negotiation);
    db.prepare("UPDATE studio_tasks SET status='FAILED' WHERE id='T-12'").run();
    db.prepare(`INSERT INTO studio_tasks(id,project_id,run_id,task_code,task_key,to_member_id,label,status,created_at,updated_at)
      VALUES ('next',?,'r','next','negotiate:a:b:ask',?,'plan','IN_PROGRESS','now','now')`).run(project.id, member.id);
    for (let i = 0; i < 2; i++) {
      const call = studio.store.startCall(member, studio.models()[0]);
      linkTaskCall(db, 'next', call, false);
      db.prepare("UPDATE calls SET status='SUCCEEDED',attempts=1,input_tokens=10,output_tokens=?,cost_usd=0.01 WHERE id=?")
        .run(12 + i, call);
    }
    const resumed = runUsage(db, project.id, 'r')!;
    assert.equal(resumed.tasks.at(-1)?.retries, 1);
    assert.equal(resumed.retry.output, 5 + 12);
    assert.equal(resumed.total.estimatedUsd, 0.13);
  } finally { studio.store.close(); }
});
