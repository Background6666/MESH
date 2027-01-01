import assert from 'node:assert/strict';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { Studio } from '../src/studio.ts';
import { Workflow } from '../src/workflow.ts';
import { supervisionEvidence } from '../src/supervision.ts';

const now = Date.parse('2026-12-24T20:10:00Z');
const ago = (seconds: number) => new Date(now - seconds * 1000).toISOString();

function fixture(t: TestContext) {
  const studio = new Studio(':memory:');
  t.after(() => studio.close());
  new Workflow(studio);
  const general = { name: '主管', modelId: 'builtin-mock' };
  const project = studio.createProject({ name: '隔离测试', goal: '监督', general, reviewer: { ...general, name: '审查' } });
  const pid = project.id;
  const [a,b] = studio.members(pid).map(m => m.id);
  const { db } = studio.store;
  for (const run of ['old','run']) {
    db.prepare("INSERT INTO studio_runs (id,project_id,prompt,state,started) VALUES (?,?,'SECRET',?,?)")
      .run(run, pid, run === 'old' ? 'COMPLETED' : 'RUNNING', ago(700));
  }
  let seq = 0;
  const task = (member: string, status = 'IN_PROGRESS', summary = '', at = ago(500), run = 'run') => {
    const id = String(++seq);
    db.prepare(`INSERT INTO studio_tasks (id,project_id,run_id,task_code,task_key,to_member_id,label,status,summary,created_at,updated_at)
      VALUES (?,?,?,?,'worker',?,'完成领域任务',?,?,?,?)`).run(id,pid,run,'T-00'+id,member,status,summary,ago(600),at);
    return id;
  };
  const event = (member: string, kind: string, elapsed = 480, incoming = false) => {
    db.prepare("INSERT INTO studio_events(run_id,from_id,to_id,kind,text,time) VALUES ('run',?,?,?,'SECRET',?)")
      .run(incoming ? null : member, incoming ? member : null, kind, ago(elapsed));
  };
  const command = (member: string, code: number | null, cmd = 'node --test SECRET', run='run') =>
    db.prepare("INSERT INTO studio_command_logs VALUES (?,?,?,?,'A',?,?,'SECRET','SECRET',20,?)")
      .run(String(++seq), pid, run, member, cmd, code, ago(99));
  const evidence = () => supervisionEvidence(studio, pid, 'run', now);
  return { studio, db, pid, a,b,task,event,command,evidence };
}

test('progress counts use the selected run only, omit prompt/log text, and do not modify the database', t => {
  const { studio, db, pid,a,b,task,event,command,evidence } = fixture(t);
  task(a,'COMPLETED','所有测试通过 SECRET', ago(20));
  command(a,1); command(a,1); command(a,1); command(a,0,'node --test','old');
  command(b,null);
  event(a,'FILE_READ'); event(b,'MEMBER_RUN_NOTE'); event(b,'SCOPE_WARNING');
  const insert = db.prepare("INSERT INTO studio_file_changes VALUES (?,?, 'run',?,'A',?,'CREATE',0,NULL,NULL,'SECRET',?,?)");
  insert.run('1', pid, a, 'a.ts',0,ago(50));
  insert.run('2', pid, a, 'removed',1,ago(40));
  db.prepare(`INSERT INTO studio_step_snapshots(id,project_id,run_id,step_seq,task_key,member_id,member_name,label,workspace_dir,kind,before_ref,changed_files_json,created_at)
    VALUES ('snap',?,'run',1,'key',?,'A','label','SECRET','git','orig',?,?)`)
    .run(pid,a,JSON.stringify([{path:'a.ts'},{path:'SECRET.ts'}]), ago(30));
  db.exec('PRAGMA query_only=ON');
  const data = evidence();
  assert.equal(data.members[a].commands,3);
  assert.equal(data.members[a].failures,3);
  assert.equal(data.members[a].files,2);
  assert.match(data.members[a].flags.join(), /连续失败 3 次/);
  assert.match(data.members[a].flags.join(), /需核对/);
  assert.ok(data.members[a].recent.length <= 6);
  assert.equal(data.members[b].failures,0);
  assert.equal(data.members[b].lastAt,ago(99));
  assert.match(data.members[b].flags.join(), /范围/);
  assert.doesNotMatch(JSON.stringify(data), /SECRET/);
  assert.throws(() => supervisionEvidence(studio,'other','run'),{code:'RUN_NOT_FOUND'});
});

test('stall detection follows each running member and excludes pending approvals, paused runs and lock waits', t => {
  const { db,pid,a,b,task,event,evidence } = fixture(t);
  const key = task(a);
  task(b,'COMPLETED');
  const stalled = () => evidence().members[a].flags.some(s => /无新进展/.test(s));
  assert.ok(stalled());
  assert.deepEqual(evidence().members[b].flags,[]);
  event(a,'LOCK_WAIT'); assert.ok(!stalled());
  event(a,'LOCK_ACQUIRED',470); assert.ok(stalled());
  event(a,'MEMBER_PAUSE',460,true); assert.ok(!stalled());
  event(a,'MEMBER_RESUME',450,true); assert.ok(stalled());
  db.prepare("INSERT INTO studio_approvals VALUES('pending',?,'run',?,'A','read','SECRET','','','PENDING',?,NULL)").run(pid,a,ago(420));
  assert.ok(!stalled());
  db.exec("UPDATE studio_approvals SET status='DENIED'");
  db.prepare("UPDATE studio_tasks SET status='WAITING_APPROVAL' WHERE id=?").run(key);
  assert.ok(!stalled());
  db.prepare("UPDATE studio_tasks SET status='IN_PROGRESS' WHERE id=?").run(key);
  db.exec("UPDATE studio_runs SET state='PAUSED' WHERE id='run'"); assert.ok(!stalled());
  db.exec("UPDATE studio_runs SET state='RUNNING' WHERE id='run'");
  event(a,'MEMBER_QUERY',20,true);
  assert.ok(stalled());
  assert.equal(evidence().members[a].recent[0].kind,'MEMBER_QUERY');
  event(a,'FILE_READ',10);
  assert.ok(!stalled());
});

test('call totals do not attribute older runs or unknown usage, latest successful rerun clears repeated failure', t => {
  const { db,pid,a,b,task,command,evidence } = fixture(t);
  const current = task(a,'COMPLETED','测试全部通过',ago(1));
  const prior = task(a,'COMPLETED','', ago(10),'old');
  for (const [id,key] of [['a',current],['b',current],['c',prior]]) {
    db.prepare(`INSERT INTO calls(id,project_id,member_id,member_name,role,model_id,model_name,provider,model,started_at,status,input_tokens,output_tokens,cost_usd)
      VALUES (?,?,?,'A','GENERAL_LEADER','builtin-mock','test','mock','test',?,'SUCCEEDED',20,30,.23)`).run(id,pid,a,ago(10));
    db.prepare("INSERT INTO studio_task_calls (call_id,task_id) VALUES (?,?)").run(id,key);
  }
  for (const code of [1,1,1,0]) command(a,code);
  assert.deepEqual(evidence().members[a].usage,{calls:2,input:40,output:60,estimatedUsd:0.46});
  assert.equal(evidence().members[b].usage.input,null);
  assert.deepEqual(evidence().members[a].flags,[]);
  db.exec("UPDATE calls SET input_tokens=NULL,cost_usd=NULL WHERE id='a'");
  assert.deepEqual(evidence().members[a].usage,{calls:2,input:null,output:60,estimatedUsd:null});
});

test('only latest review decision shown, distinguishes platform gate from independent reviewer', t => {
  const { db,pid,evidence } = fixture(t);
  assert.equal(evidence().review.status,'none');
  const insert = db.prepare(`INSERT INTO studio_deliverable_versions
    (id,project_id,run_id,version_no,rework_round,summary,changed_files_json,diff_text,test_evidence_json,review_status,approval_meta_json,created_at)
    VALUES (?,?,'run',?,?,'SECRET','[]','SECRET',?,?,?,?)`);
  insert.run('a',pid,1,0,'{"failed":true}', 'rejected','{"review":{"reviewerId":"platform-gate","method":"independent"}}',ago(50));
  assert.match(evidence().review.notes,/平台门禁/);
  insert.run('b',pid,2,1,'{"failed":false,"checks":[{}]}','approved','{"review":{"method":"independent","notes":"SECRET"}}',ago(10));
  assert.equal(evidence().review.status,'approved');
  assert.match(evidence().review.notes,/v2 · 独立审查/);
  const eventId = db.prepare("INSERT INTO studio_events(run_id,kind,text,time) VALUES ('run','DELIVERY_CHECK','SECRET',?)").run(ago(4)).lastInsertRowid;
  insert.run('c',pid,3,2,'{"failed":false}', 'pending',JSON.stringify({submitEventId:eventId}),ago(3));
  assert.equal(evidence().review.status,'none');
  assert.match(evidence().review.notes,/平台门禁/);
  assert.doesNotMatch(JSON.stringify(evidence()), /SECRET/);
});

test('a negative statement or an earlier task failing a test is not a false success claim', t => {
  const { db,a,task,command,evidence } = fixture(t);
  const id = task(a,'COMPLETED','不是所有测试通过', ago(10));
  command(a,1);
  assert.deepEqual(evidence().members[a].flags,[]);
  db.prepare("UPDATE studio_tasks SET summary='测试全部通过',created_at=? WHERE id=?").run(ago(21),id);
  assert.deepEqual(evidence().members[a].flags,[]);
});

test('fresh model output clears the no-progress flag for the corresponding member only',t=>{
  const {studio,pid,a,b,task,evidence}=fixture(t);
  task(a); task(b);
  t.mock.method(Date,'now',()=>now-500);
  const progress=studio.progress.start(pid,'run','live',a,'codex',1);
  progress.report({kind:'answer',chars:1});
  assert.equal(evidence().members[a].flags.some(s=>/无新进展/.test(s)),false);
  assert.equal(evidence().members[b].flags.some(s=>/无新进展/.test(s)),true);
  progress.finish('RUN_STOPPED');
});
