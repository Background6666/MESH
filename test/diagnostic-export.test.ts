import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { Studio } from '../src/studio.ts';
import { initRunUsage } from '../src/run-usage.ts';
import { buildDiagnosticExport } from '../src/diagnostic-export.ts';

const secret = 'PRIVATE_p@unused.invalid C:\\Users\\PRIVATE\\notes.md sk-PRIVATE https://unused.invalid/a?key=PRIVATE';
const project = 'PRIVATE-project';
const other = 'PRIVATE-other';
const run = 'PRIVATE-run';
const person = 'PRIVATE-member';
const task = 'PRIVATE-task';
const time = (ms = 0) => new Date(Date.UTC(2025, 0, 1) + ms).toISOString();

// Only the persisted columns needed by this projection, plus sensitive decoys.
// No desktop startup, provider discovery, filesystem database or account store.
function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE projects(id TEXT PRIMARY KEY, name TEXT, workspace_dir TEXT);
    CREATE TABLE studio_runs(id TEXT PRIMARY KEY,project_id TEXT,prompt TEXT,state TEXT,artifact TEXT,started TEXT);
    CREATE TABLE studio_events(id INTEGER PRIMARY KEY,run_id TEXT,from_id TEXT,to_id TEXT,kind TEXT,text TEXT,time TEXT);
    CREATE TABLE studio_checkpoints(run_id TEXT PRIMARY KEY,project_id TEXT,phase TEXT,pause_kind TEXT,
      blocked_member_id TEXT,blocked_provider TEXT,updated_at TEXT,state_json TEXT,blocked_task TEXT);
    CREATE TABLE studio_tasks(id TEXT PRIMARY KEY,project_id TEXT,run_id TEXT,to_member_id TEXT,
      status TEXT,created_at TEXT,updated_at TEXT,label TEXT);
    CREATE TABLE calls(id TEXT PRIMARY KEY,project_id TEXT,member_id TEXT,provider TEXT,status TEXT,
      attempts INTEGER,started_at TEXT,finished_at TEXT,error_code TEXT,error_message TEXT,model_name TEXT);
    CREATE TABLE studio_approvals(project_id TEXT,run_id TEXT,member_id TEXT,status TEXT,created_at TEXT,resolved_at TEXT,target TEXT);
    CREATE TABLE studio_command_logs(project_id TEXT,run_id TEXT,full_log TEXT);
  `);
  initRunUsage(db);
  for (const id of [project, other]) db.prepare('INSERT INTO projects VALUES(?,?,?)').run(id, secret, secret);
  const addRun = (id: string, p = project, ms = 0) =>
    db.prepare("INSERT INTO studio_runs VALUES(?,?,?,'PAUSED',?,?)").run(id, p, secret, secret, time(ms));
  const event = (kind: string, text = secret, ms = 0, id = run) =>
    db.prepare('INSERT INTO studio_events(run_id,from_id,to_id,kind,text,time) VALUES(?,?,?,?,?,?)')
      .run(id, person, null, kind, text, time(ms));
  const call = (id: string, p = project, status = 'FAILED', error = 'MODEL_CLI', message = secret) => {
    db.prepare("INSERT INTO calls VALUES(?,?,?,'claude-code',?,2,?,?,?,?,?)")
      .run(id, p, person, status, time(100), time(700), status === 'FAILED' ? error : null, message, secret);
    db.prepare('INSERT INTO studio_task_calls VALUES(?,?,1)').run(id, task);
  };
  const studio = { store: { db } } as unknown as Studio;
  const read = (id?: string) => buildDiagnosticExport(studio, project, id);
  addRun(run);
  db.prepare("INSERT INTO studio_tasks VALUES(?,?,?,?,'WAITING_APPROVAL',?,?,?)")
    .run(task, project, run, person, time(), time(800), secret);
  return { db, addRun, event, call, studio, read };
}

function clean(value: unknown) {
  const json = JSON.stringify(value);
  assert.doesNotMatch(json, /PRIVATE|unused\.invalid|sk-|https?:|@|2025-|\\\\Users|I cannot|permission denied|SECRET|\b9000001\b/i);
  assert.deepEqual(JSON.parse(json), value);
}

test('Claude denial, retries and approval wait correlate through aliases, with no raw payload or writes', t => {
  const { db, read, event, call } = fixture(t);
  db.prepare("INSERT INTO studio_checkpoints VALUES(?,?,'AREAS','APPROVAL',?,'claude-code',?,?,?)")
    .run(run, project, person, time(1000), secret, secret);
  db.prepare("INSERT INTO studio_approvals VALUES(?,?,?,'PENDING',?,NULL,?)").run(project, run, person, time(800), secret);
  db.prepare('INSERT INTO studio_command_logs VALUES(?,?,?)').run(project, run, secret);
  db.prepare("INSERT INTO studio_events VALUES(9000001,?,?,NULL,'USER',?,?)").run(run, person, 'I cannot help ' + secret, time());
  event('MODEL_FAILED', 'permission denied ' + secret, 700);
  event('APPROVAL_REQUIRED', secret, 800);
  event('RUN_ALERT', JSON.stringify({ who: secret, reason: secret, provider: 'claude-code', code: 'MODEL_AUTH' }), 950);
  call('PRIVATE-call', project, 'FAILED', 'MODEL_CLI', 'permission denied ' + secret);
  db.exec('PRAGMA query_only=ON');
  const output = read();
  clean(output);
  assert.equal(read(run).scope, 'single');
  assert.deepEqual(output, { ...read(run), scope: 'recent' });
  assert.match(output.version, /^v?\d+\.\d+\.\d+/);
  const [r] = output.runs;
  assert.equal(r.checkpoint?.pauseKind, 'APPROVAL');
  assert.equal(r.checkpoint?.member, r.calls[0].member);
  assert.equal(r.events[1].from, r.calls[0].member);
  assert.equal(r.tasks[0].id, r.calls[0].task);
  assert.equal(r.approvals[0].member, r.tasks[0].member);
  assert.equal(r.counts.pending, 1);
  assert.equal(r.counts.attempts, 2);
  assert.equal(r.counts.retries, 2);
  assert.equal(r.calls[0].provider, 'claude-code');
  assert.equal(r.calls[0].durationMs, 600);
  assert.equal(r.calls[0].errorCode, 'MODEL_CLI');
  assert.equal(r.calls[0].hint, 'ACCESS_DENIED');
  assert.equal(r.events[0].hint, undefined);
  assert.equal(r.events[3].errorCode, 'MODEL_AUTH');
  assert.deepEqual(r.events.map(e => [e.seq, e.atMs]), [[1,0],[2,700],[3,800],[4,950]]);
  assert.equal(r.lastActivityMs, 1000);
});

test('Claude blocked before the first call preserves check level without claiming a provider refusal', t => {
  const { event, read } = fixture(t);
  const reason = 'Claude Code 没有通过只读所需的检测，MESH 拒绝调用：claude-code：拒绝执行（没有检测依据）。' + secret;
  event('PROJECT_PAUSED', reason);
  event('RUN_ALERT', JSON.stringify({ who: secret, step: secret, reason, targetId: person }));
  event('MODEL_FAILED', reason.replace('只读', '可执行'));
  event('USER', reason);
  const result = read();
  clean(result);
  const [r] = result.runs;
  assert.equal(r.counts.calls, 0);
  for (const item of r.events.slice(0, 3)) {
    assert.equal(item.provider, 'claude-code');
    assert.equal(item.errorCode, 'AGENT_UNVERIFIED');
    assert.equal(item.hint, 'AGENT_CHECK_FAILED');
  }
  assert.deepEqual(r.events.map(e => e.need), ['read_only', 'read_only', 'execute', undefined]);
});

test('successful Claude call with a refusal is distinguishable from approval, transport and policy failures', t => {
  const { event, call, read } = fixture(t);
  call('PRIVATE-ok', project, 'SUCCEEDED');
  event('FINAL_REPLY', "I cannot assist with that request. " + secret);
  event('REPORT', '抱歉，我无法执行该请求。' + secret);
  event('ERROR', 'connection refused ' + secret);
  event('APPROVAL_DENIED', secret);
  event('POLICY_DENIED', secret);
  const result = read(run);
  clean(result);
  const [r] = result.runs;
  assert.equal(r.counts.failedCalls, 0);
  assert.equal(r.events[0].from, r.calls[0].member);
  assert.deepEqual(r.events.map(e => e.hint), ['POSSIBLE_MODEL_REFUSAL', 'POSSIBLE_MODEL_REFUSAL', 'CONNECTION_REFUSED', undefined, undefined]);
  assert.deepEqual(r.events.slice(-2).map(e => e.kind), ['APPROVAL_DENIED', 'POLICY_DENIED']);
});

test('unknown project, invalid selector and cross-project rows fail closed', t => {
  const { studio, addRun, call, db, read, event } = fixture(t);
  addRun('PRIVATE-other-run', other);
  event('LOCK_WAIT', secret, 1, 'PRIVATE-other-run');
  call('PRIVATE-other-call', other);
  db.prepare("INSERT INTO studio_approvals VALUES(?,?,?,'PENDING',?,NULL,?)").run(other, run, person, time(), secret);
  db.prepare("INSERT INTO studio_checkpoints VALUES(?,?,'PLAN','CLI',?,'codex',?,?,?)").run(run, other, person, time(), secret, secret);
  assert.throws(() => buildDiagnosticExport(studio, 'missing'), { code: 'PROJECT_NOT_FOUND' });
  for (const id of ['PRIVATE-other-run', 'missing', '', "' OR 1=1 --"]) assert.throws(() => read(id), { code: 'RUN_NOT_FOUND' });
  const [r] = read().runs;
  assert.equal(r.counts.calls + r.counts.events + r.counts.approvals, 0);
  assert.equal(r.checkpoint, null);
});

test('even enum-like tokens, names, arbitrary alert JSON and untrusted timestamps cannot escape the whitelist', t => {
  const { db, event, call, read } = fixture(t);
  event('SECRET_LOOKS_LIKE_A_CODE');
  event('ERROR', JSON.stringify({ code: 'SECRET_CODE', provider: secret, detail: secret, status: secret }));
  call('PRIVATE-key', project, 'FAILED', 'SECRET_KEY');
  db.prepare('UPDATE calls SET provider=?,started_at=?,status=?').run(secret, secret, secret);
  db.prepare('UPDATE studio_runs SET state=?').run(secret);
  db.prepare('UPDATE studio_tasks SET status=?').run(secret);
  const result = read(run);
  clean(result);
  assert.equal(result.runs[0].calls[0].errorCode, 'OTHER');
  assert.equal(result.runs[0].calls[0].durationMs, null);
  assert.equal(result.runs[0].events[0].kind, 'OTHER');
});

test('five newest rounds by insertion, explicit old round and bounded recent windows with honest omission counts', t => {
  const { addRun, event, call, read } = fixture(t);
  for (let i = 1; i <= 7; i++) addRun('PRIVATE-' + i, project, i * 100);
  for (let i = 0; i < 250; i++) event('LOCK_WAIT', secret, i);
  for (let i = 0; i < 60; i++) call('PRIVATE-' + i);
  const batch = read();
  clean(batch);
  assert.equal(batch.omittedRuns, 3);
  assert.equal(batch.truncated, true);
  assert.deepEqual(batch.runs.map(r => r.startOffsetMs), [400,300,200,100,0]);
  assert.equal(batch.runs.every(r => !r.events.length), true);
  const single = read(run);
  const [r] = single.runs;
  assert.equal(single.omittedRuns, 0);
  assert.equal(single.truncated, true);
  assert.equal(r.events.length, single.limits.events);
  assert.equal(r.events[0].seq, r.omitted.events + 1);
  assert.equal(r.events.at(-1)?.seq, 250);
  assert.equal(r.calls.length + r.omitted.calls, 60);
  assert.ok(JSON.stringify(single).length < 65536);
});
