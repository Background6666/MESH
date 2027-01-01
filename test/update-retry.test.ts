import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { SelfUpdate, buildDigest } from '../src/self-update.ts';
import { checkHealth, lockRelease, readOwner, saveOwner, writeUpdateStatus } from '../src/self-update-helper.ts';

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'mesh-status-retry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'status.json');
  writeFileSync(file, '{"step":1}');
  const step = (path: string) => JSON.parse(readFileSync(path, 'utf8')).step;
  return { dir, file, step };
}

test('Windows transient sharing failures retry only the atomic status rename', t => {
  const { dir, file, step } = fixture(t);
  const locks = ['EPERM', 'EACCES', 'EBUSY'];
  let calls = 0;
  writeUpdateStatus(file, { step: 2 }, (temp, dest) => {
    assert.equal(dest, file);
    assert.equal(step(file), 1);
    assert.equal(step(temp), 2);
    const code = locks[calls++];
    if (code) throw Object.assign(new Error('locked'), { code });
    renameSync(temp, dest);
  }, 'win32');
  assert.equal(calls, 4);
  assert.equal(step(file), 2);
  assert.deepEqual(readdirSync(dir), ['status.json']);
});

test('a permanent lock rethrows after bounded retries and leaves the previous status intact', t => {
  const { dir, file, step } = fixture(t);
  let tries = 0;
  const failure = Object.assign(new Error('locked'), { code: 'EPERM' });
  assert.throws(() => writeUpdateStatus(file, { step: 2 }, () => { tries++; throw failure; }, 'win32'), e => e === failure);
  assert.ok(tries > 1 && tries <= 7);
  assert.equal(step(file), 1);
  assert.deepEqual(readdirSync(dir), ['status.json']);
});

test('unrelated IO errors and non-Windows permission errors are never retried', t => {
  const { dir, file, step } = fixture(t);
  for (const [platform, code] of [['win32', 'ENOSPC'], ['linux', 'EPERM']] as const) {
    const failure = Object.assign(new Error('non-transient'), { code });
    let tries = 0;
    assert.throws(() => writeUpdateStatus(file, { step: 2 }, () => { tries++; throw failure; }, platform), e => e === failure);
    assert.equal(tries, 1);
    assert.equal(step(file), 1);
    assert.deepEqual(readdirSync(dir), ['status.json']);
  }
});

function installation(t: TestContext) {
  const { dir } = fixture(t);
  const pointer = join(dir, 'release.json');
  const before = '{"active":"v1.8.19","previous":null}\n';
  const after = '{"active":"v1.8.21","meshUpdateId":"u"}';
  writeFileSync(pointer, before);
  const src = join(dir, 'releases', 'v1.8.19', 'src');
  const source = join(dir, 'source');
  const target = join(dir, 'releases', 'v1.8.21');
  const home = join(dir, 'data');
  const statusFile = join(home, 'self-update', 'status.json');
  mkdirSync(src, {recursive:true});
  mkdirSync(join(home, 'self-update'), {recursive:true});
  for (const folder of [source,target]) {
    mkdirSync(join(folder, 'src'), {recursive:true});
    writeFileSync(join(folder, 'package.json'), '{"version":"1.8.21"}');
    writeFileSync(join(folder, 'src', 'desktop.ts'), '// fixture');
  }
  const updater = (base = src) => new SelfUpdate({
    port: 0, busyRuns: () => [], backupDatabase: path => writeFileSync(path, 'fixture'),
    shutdown: () => assert.fail('unexpected shutdown'), switchTimeoutMs: 30000,
  }, base, { AI_STUDIO_HOME: home });
  return {src, pointer, before, after, source, target, statusFile, updater};
}

test('reuse requires equal file sets even for a previously installed release', async t => {
  const { source, target, updater } = installation(t);
  const app = updater();
  assert.equal((await app.check(source)).reuse, true);
  writeFileSync(join(target,'extra.ts'), 'leftover');
  assert.equal((await app.check(source)).reuse, false);
  await assert.rejects(app.start(source), {code:'UPDATE_BLOCKED'});
  mkdirSync(join(source,'mobile-ios','dist'), {recursive:true});
  const digest = buildDigest(source);
  writeFileSync(join(source,'mobile-ios','dist','index.html'), 'generated');
  assert.equal(buildDigest(source,{excludeMobileDist:true}), digest);
  assert.notEqual(buildDigest(source), digest);
});

test('an independent writer and a stale launcher snapshot both block publication', async t => {
  const { pointer, source, updater } = installation(t);
  const app = updater();
  const lock = lockRelease(pointer)!;
  try { await assert.rejects(app.start(source), {code:'UPDATE_BLOCKED'}); }
  finally { lock.close(); }
  writeFileSync(pointer, '{"active":"v1.8.19","previous":"foreign"}');
  await assert.rejects(app.start(source), {code:'UPDATE_BLOCKED'});
  assert.equal(JSON.parse(readFileSync(pointer,'utf8')).previous,'foreign');
});

test('a crashed helper restores only its own exact unconfirmed pointer and frees the lock', t => {
  const { pointer, before, after, target, statusFile, updater } = installation(t);
  for (const foreign of [true,false]) {
    const value = foreign ? after + '\n' : after;
    writeFileSync(pointer, value);
    writeUpdateStatus(statusFile,{id:'u',result:'running',steps:[]});
    saveOwner(pointer,{id:'u',releaseBefore:before,releaseAfter:after,statusFile});
    const app = updater(join(target,'src'));
    assert.equal(readFileSync(pointer,'utf8'), foreign ? value : before);
    assert.equal(readOwner(pointer),null);
    assert.equal(app.status()?.result,foreign ? 'failed' : 'operator_required');
  }
});

test('a helper exiting before handoff cannot strand the owner or shut down the old service', async t => {
  const { src, source, pointer, before, updater } = installation(t);
  writeFileSync(join(src,'self-update-helper.ts'), 'process.exit(2);');
  const app = updater();
  await app.start(source);
  await app.wait();
  assert.equal(app.status()?.result,'failed');
  assert.equal(readFileSync(pointer,'utf8'),before);
  assert.equal(readOwner(pointer),null);
  assert.equal(app.switching,false);
});

test('health rejects a dead child, a different process, a stale update and missing projects', async t => {
  let processId = process.pid;
  let updateId = 'u';
  const projects: {id:string}[] = [];
  t.mock.method(globalThis,'fetch',async (url:string) => Response.json(
    url.endsWith('/api/state') ? {projects} : {ok:true,version:'v1',processId,updateId}));
  const identity = {pid:process.pid,id:'u',legacy:false,projectIds:['kept']};
  const run = async (exited:()=>number|null) => (await checkHealth(0,'v1',1000,exited,identity)).ok;
  assert.equal(await run(()=>null),false);
  projects.push({id:'kept'});
  assert.equal(await run(()=>1),false);
  processId++;
  assert.equal(await run(()=>null),false);
  processId--;
  updateId='old';
  assert.equal(await run(()=>null),false);
  updateId='u';
  let checks=0;
  assert.equal(await run(()=>++checks === 1 ? null : 0),false);
  assert.equal(await run(()=>null),true);
});
