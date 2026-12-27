import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { installBeta } from '../beta-upgrade.mjs';
import { Store } from '../src/store.ts';

const repo = resolve(import.meta.dirname, '..');
const read = path => readFileSync(path, 'utf8');
const parse = path => JSON.parse(read(path));
const v1 = '1.8.23-beta.2', v2 = '1.8.23-beta.10';

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mesh 升级-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  const home = join(dir, 'old.local'), source = join(dir, 'zip'), installRoot = join(dir, 'install');
  mkdirSync(source);
  for (const name of ['src', 'web', 'start-beta.mjs', 'beta-upgrade.mjs'])
    cpSync(join(repo, name), join(source, name), { recursive: true });
  const setVersion = version => writeFileSync(join(source, 'package.json'),
    JSON.stringify({ ...parse(join(repo, 'package.json')), version }));
  setVersion(v1);
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = socket.address().port;
  await new Promise(done => socket.close(done));
  return { home, source, installRoot, port, setVersion, pointer: join(installRoot, 'current.json'),
    original: join(home, 'studio.sqlite'), versions: join(installRoot, 'versions') };
}

// Model a stopped process with committed data still in its WAL, without a shared-memory file.
function seed(f) {
  const temp = join(f.source, 'synthetic.sqlite');
  const store = new Store(temp);
  try {
    store.db.exec("INSERT INTO projects(id,name,goal) VALUES ('p','灰盒','保留项目');" +
      "CREATE TABLE ui_preferences(key TEXT PRIMARY KEY,value TEXT NOT NULL);" +
      "INSERT INTO ui_preferences VALUES ('name','\"演示\"');" +
      "CREATE TABLE studio_mesh_core_settings(name TEXT PRIMARY KEY, config TEXT NOT NULL);" +
      "INSERT INTO studio_mesh_core_settings VALUES ('settings','{}');" +
      "CREATE TABLE account_connections(id TEXT PRIMARY KEY,details TEXT NOT NULL,credential TEXT);" +
      "INSERT INTO account_connections VALUES ('a','{}','synthetic-only');" +
      "CREATE TABLE studio_mobile_link(id INTEGER PRIMARY KEY,pairing TEXT NOT NULL);" +
      "INSERT INTO studio_mobile_link VALUES (1,'not-json-must-be-excluded');");
    mkdirSync(f.home);
    for (const suffix of ['', '-wal']) copyFileSync(temp + suffix, f.original + suffix);
  } finally { store.close(); }
}

function data(f) {
  return readdirSync(f.home).sort().map(name => [name, readFileSync(join(f.home, name))]);
}

test('fresh install, WAL backup, numeric upgrade and immutable repeat', async t => {
  const f = await fixture(t);
  const { source, home, port, pointer, versions } = f;
  writeFileSync(join(source, 'private.txt'), 'ignored');
  writeFileSync(join(source, 'src', '.env'), 'ignored');
  const first = await installBeta(f);
  assert.deepEqual(first, { version: v1, home, port, previousVersion: undefined, backupPath: null });
  assert.deepEqual(parse(pointer), { version: v1, home, port });
  assert.ok(!existsSync(home));
  assert.ok(!existsSync(join(versions, v1, 'private.txt')));
  assert.ok(!existsSync(join(versions, v1, 'src', '.env')));
  seed(f);
  const before = data(f);
  f.setVersion(v2);
  const upgraded = await installBeta(f);
  assert.equal(upgraded.previousVersion, v1);
  assert.deepEqual(parse(pointer), { version: v2, home, port, previousVersion: v1 });
  assert.deepEqual(data(f), before);
  const recovery = new DatabaseSync(upgraded.backupPath, { readOnly: true });
  try {
    assert.equal(recovery.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.equal(recovery.prepare('SELECT name FROM projects').get().name, '灰盒');
    assert.equal(recovery.prepare('SELECT value FROM ui_preferences').get().value, '"演示"');
    assert.equal(recovery.prepare('SELECT credential FROM account_connections').get().credential, 'synthetic-only');
  } finally { recovery.close(); }
  const repeated = await installBeta(f);
  assert.equal(repeated.previousVersion, v1);
  assert.notEqual(repeated.backupPath, upgraded.backupPath);
  assert.equal(parse(join(versions, v1, 'package.json')).version, v1);
  writeFileSync(join(source, 'start-beta.mjs'), 'throw Error()');
  await assert.rejects(installBeta(f), /拒绝覆盖/);
  f.setVersion(v1);
  await assert.rejects(installBeta(f), /降级/);
  assert.equal(parse(pointer).version, v2);
  assert.deepEqual(data(f), before);
});

test('failed boot, wrong health or destructive migration never switches or changes the source', async t => {
  const f = await fixture(t);
  const entry = join(f.source, 'start-beta.mjs'), original = read(entry);
  writeFileSync(entry, 'process.exit(1)');
  await assert.rejects(installBeta(f), /启动失败/);
  assert.ok(!existsSync(f.pointer));
  writeFileSync(entry, original);
  seed(f);
  await installBeta(f);
  const before = data(f), pointer = read(f.pointer);
  f.setVersion(v2);
  for (const table of ['projects', 'ui_preferences', 'studio_mesh_core_settings']) {
    writeFileSync(entry, "import { DatabaseSync } from 'node:sqlite';\n" +
      "const db = new DatabaseSync(join(process.env.MESH_BETA_HOME, 'studio.sqlite'));\n" +
      "db.exec('DELETE FROM " + table + "'); db.close();\n" + original);
    await assert.rejects(installBeta(f), /未保留/);
  }
  writeFileSync(entry, original);
  const runtime = join(f.source, 'src', 'runtime-context.ts');
  writeFileSync(runtime, read(runtime).replace('v${manifest.version}', 'v0.0.0'));
  await assert.rejects(installBeta(f), /健康检查/);
  assert.equal(read(f.pointer), pointer);
  assert.deepEqual(data(f), before);
  assert.deepEqual(readdirSync(f.versions), [v1]);
  assert.ok(!readdirSync(f.installRoot).some(name => name.startsWith('.upgrade-')));
});

test('reject invalid roots, busy ports, junctions and malformed databases', async t => {
  const f = await fixture(t);
  await assert.rejects(installBeta({ ...f, source: '.' }), /绝对路径/);
  await assert.rejects(installBeta({ ...f, home: join(f.installRoot, 'home') }), /重叠/);
  await assert.rejects(installBeta({ ...f, port: 41842 }), /端口/);
  const busy = createServer().listen(f.port, '127.0.0.1');
  await once(busy, 'listening');
  try { await assert.rejects(installBeta(f), /停止本地服务/); }
  finally { await new Promise(done => busy.close(done)); }
  f.setVersion('../escape');
  await assert.rejects(installBeta(f), /版本号/);
  f.setVersion(v1);
  const page = join(f.source, 'web', 'index.html');
  writeFileSync(page, '');
  await assert.rejects(installBeta(f), /网页文件/);
  copyFileSync(join(repo, 'web', 'index.html'), page);
  mkdirSync(f.home);
  writeFileSync(f.original, 'broken');
  await assert.rejects(installBeta(f));
  assert.equal(read(f.original), 'broken');
  const linkedVersion = join(f.versions, v1);
  symlinkSync(f.home, linkedVersion, 'junction');
  await assert.rejects(installBeta(f), /junction/);
  const link = join(f.source, 'src', 'nested');
  symlinkSync(f.home, link, 'junction');
  await assert.rejects(installBeta(f), /junction/);
  await assert.rejects(installBeta({ ...f, installRoot: join(link, 'x') }), /junction/);
  assert.ok(!existsSync(f.pointer));
});
