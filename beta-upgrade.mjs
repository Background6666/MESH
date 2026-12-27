// Offline installer for a trusted, extracted public Beta. Only current.json selects a build.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';

const folders = ['src', 'web', 'team-web', 'test', 'sandbox'];
const files = ['package.json', 'start-beta.mjs', 'beta-upgrade.mjs', 'install-beta.mjs',
  'Install-MESH.cmd', 'Start-MESH.cmd', 'README.md', 'LICENSE', 'THIRD_PARTY_NOTICES.txt'];
const validPort = p => Number.isInteger(p) && p >= 1024 && p <= 65534 && ![41841,41842,41843].includes(p);
const mkdir = path => mkdirSync(path, { recursive: true, mode: 0o700 });

function parts(version) {
  if (typeof version !== 'string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-beta\.(0|[1-9]\d*)$/.test(version))
    throw Error('无效的 Beta 版本号');
  return version.split(/\.|-beta\./).map(n => BigInt(n));
}

// lstat also catches broken links and Windows junctions. Never follow a linked parent.
function check(path, directory = false) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) throw Error('拒绝符号链接或 junction: ' + path);
  if (stat && !(directory ? stat.isDirectory() : stat.isFile())) throw Error('路径类型错误: ' + path);
  return stat;
}

function root(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || path.split(/[\\/]/).includes('..') ||
      (process.platform === 'win32' && (!/^[a-z]:[\\/]/i.test(path) || /[:*?"<>|]|[. ](?:[\\/]|$)/.test(path.slice(2)))))
    throw Error('需要本机绝对路径');
  path = resolve(path);
  if (dirname(path) === path) throw Error('不能使用磁盘根目录');
  const chain = [];
  for (let p = path; dirname(p) !== p; p = dirname(p)) chain.unshift(p);
  for (const p of chain) check(p, true);
  return path;
}

function contains(a, b) {
  const rel = relative(a, b);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}

function copyBuild(source, dest) {
  function copy(dir, name, out, directory) {
    const from = join(dir, name), to = join(out, name);
    if (!check(from, directory)) return;
    if (!directory) return copyFileSync(from, to);
    mkdir(to);
    for (const entry of readdirSync(from, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) throw Error('拒绝符号链接或 junction: ' + join(from, entry.name));
      if (/^(?:\.|node_modules$|__pycache__$|tmp$)|\.(?:sqlite3?|db)(?:-.+)?$|\.log$/i.test(entry.name)) continue;
      copy(from, entry.name, to, entry.isDirectory());
    }
  }
  mkdir(dest);
  for (const name of folders) copy(source, name, dest, true);
  for (const name of files) copy(source, name, dest, false);
}

function sameBuild(a, b) {
  const names = readdirSync(a);
  if (names.length !== readdirSync(b).length) return false;
  return names.every(name => {
    const x = join(a, name), y = join(b, name);
    const dir = lstatSync(x).isDirectory();
    if (!check(y, dir)) return false;
    return dir ? sameBuild(x, y) : readFileSync(x).equals(readFileSync(y));
  });
}

async function reserve(port) {
  const server = createServer(socket => socket.destroy());
  server.listen(port, '127.0.0.1');
  try { await once(server, 'listening'); }
  catch (cause) { throw Error('端口 ' + port + ' 不可用，请先停止本地服务', { cause }); }
  return server;
}

const has = (db, name) => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
const preserved = ['projects', 'ui_preferences', 'studio_mesh_core_settings', 'ui_groups', 'ui_projects', 'settings'];
function snapshot(db, before) {
  const result = {};
  for (const name of preserved) {
    if (!has(db, name)) {
      if (before && (name in before || ['projects','ui_preferences','studio_mesh_core_settings'].includes(name)))
        throw Error('候选数据库缺失表 ' + name);
      continue;
    }
    if (before && !(name in before)) continue;
    // Compare old columns only, allowing additive schema migrations.
    const columns = before?.[name].columns ?? db.prepare('SELECT name FROM pragma_table_info(?)').all(name)
      .map(row => '"' + row.name.replaceAll('"', '""') + '"').join(',');
    const rows = db.prepare('SELECT ' + columns + ' FROM ' + name).all().map(row => JSON.stringify(row)).sort();
    result[name] = { columns, rows };
    if (before && JSON.stringify(rows) !== JSON.stringify(before[name].rows))
      throw Error('候选版本未保留项目或设置: ' + name);
  }
  return result;
}

function fingerprint(path) {
  return ['', '-wal', '-shm', '-journal'].map(suffix => {
    const s = check(path + suffix);
    return s ? [s.ino, s.size, s.mtimeMs, s.ctimeMs].join('/') : '';
  }).join('|');
}

async function prepareDatabase(original, probe, work, backups) {
  const stamp = fingerprint(original);
  if (!check(original)) {
    if (stamp !== '|||') throw Error('数据目录缺失 studio.sqlite 主文件');
    return { stamp, before: {}, backupPath: null };
  }
  // Even opening a WAL database read-only can create -shm. Rebuild the index in private
  // storage from the stopped database and its committed WAL, then use SQLite backup.
  for (const suffix of ['', '-wal', '-journal']) {
    if (check(original + suffix)) copyFileSync(original + suffix, probe + suffix);
  }
  if (stamp !== fingerprint(original)) throw Error('数据库仍在使用中');
  const db = new DatabaseSync(probe);
  try {
    if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok' || !has(db, 'projects'))
      throw Error('不是有效的 MESH 项目数据库');
    if (has(db,'studio_runs') && db.prepare("SELECT 1 FROM studio_runs WHERE state='RUNNING' LIMIT 1").get()) throw Error('Stop ongoing runs before updating.');
    const before = snapshot(db);
    const staged = join(work, 'backup.sqlite');
    await backup(db, staged);
    mkdir(backups);
    const backupPath = join(backups, randomUUID() + '.sqlite');
    renameSync(staged, backupPath);
    // MobileLink can reconnect on construction even with schedules disabled.
    db.exec('PRAGMA foreign_keys=OFF; PRAGMA secure_delete=ON; BEGIN');
    for (const name of ['account_connections', 'studio_gmail_letters', 'studio_gmail_accounts',
      'studio_gmail_app', 'studio_mobile_link', 'studio_mobile_link_revocations', 'studio_mobile_sessions']) {
      if (has(db, name)) db.exec('DELETE FROM ' + name);
    }
    db.exec('COMMIT');
    return { stamp, before, backupPath };
  } finally { db.close(); }
}

async function verify(code, profile, version) {
  let port;
  do {
    const socket = await reserve(0);
    port = socket.address().port;
    await new Promise(done => socket.close(done));
  } while (!validPort(port));
  const url = 'http://127.0.0.1:' + port;
  const child = spawn(process.execPath, ['--permission', '--allow-fs-read=' + code,
    '--allow-fs-read=' + profile, '--allow-fs-write=' + profile, join(code, 'start-beta.mjs')], {
    cwd: code, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    env: { SystemRoot: process.env.SystemRoot, HOME: profile, USERPROFILE: profile, APPDATA: profile,
      LOCALAPPDATA: profile, TMPDIR: profile, TEMP: profile, TMP: profile,
      MESH_BETA_HOME: profile, MESH_BETA_PORT: String(port), MESH_DISABLE_AUTOMATIONS: '1', MESH_AUTODETECT: '0' },
  });
  let output = '', failure;
  child.stdout.on('data', chunk => { output = (output + chunk).slice(-4096); });
  child.on('error', error => { failure = error; });
  const closed = new Promise(done => child.once('close', done));
  try {
    const deadline = Date.now() + 20000;
    while (!output.includes(url)) {
      if (failure || child.exitCode !== null || child.signalCode || Date.now() >= deadline)
        throw Error('候选 Beta 启动失败或超时', { cause: failure });
      await delay(40);
    }
    const response = await fetch(url + '/api/health', { redirect: 'error', signal: AbortSignal.timeout(5000) });
    const status = await response.json();
    if (!response.ok || status.ok !== true || status.port !== port || status.version !== 'v' + version ||
        child.exitCode !== null || child.signalCode) throw Error('候选 Beta 健康检查失败');
  } finally {
    if (child.pid && child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
    await closed;
  }
}

export async function installBeta({ source, installRoot, home, port }) {
  [source, installRoot, home] = [source, installRoot, home].map(root);
  for (const [a,b] of [[source,installRoot], [source,home], [installRoot,home]]) {
    if (contains(a,b) || contains(b,a)) throw Error('源码、安装根和外置数据目录不能重叠');
  }
  if (!validPort(port)) throw Error('无效的 Beta 端口');
  const manifest = join(source, 'package.json');
  if (!check(manifest) || !check(join(source, 'start-beta.mjs'))) throw Error('缺少 Beta 源码入口');
  const { version } = JSON.parse(readFileSync(manifest, 'utf8'));
  const next = parts(version);
  const versions = join(installRoot, 'versions'), backups = join(installRoot, 'backups');
  const pointer = join(installRoot, 'current.json'), original = join(home, 'studio.sqlite');
  for (const dir of [versions, backups]) check(dir, true);
  for (const file of ['start-beta.mjs', 'release.json', 'studio.sqlite']) {
    if (check(join(installRoot, file))) throw Error('需要专用 Beta 安装根目录');
  }
  const readPointer = () => check(pointer) ? readFileSync(pointer, 'utf8') : undefined;
  const initial = readPointer();
  const old = initial === undefined ? undefined : JSON.parse(initial);
  if (initial !== undefined) {
    const prev = parts(old?.version);
    if (old.previousVersion !== undefined) parts(old.previousVersion);
    if (relative(root(old.home), home) || !validPort(old.port)) throw Error('已有安装的 home 或端口不匹配');
    const i = prev.findIndex((n, i) => n !== next[i]);
    if (i >= 0 && next[i] < prev[i]) throw Error('拒绝降级 Beta');
    check(join(versions, old.version), true);
  }
  const previousVersion = old?.version === version ? old.previousVersion : old?.version;
  const target = join(versions, version);
  const held = [];
  let work;
  try {
    for (const p of new Set([old?.port ?? port, port])) held.push(await reserve(p));
    mkdir(versions);
    work = mkdtempSync(join(installRoot, '.upgrade-'));
    const code = join(work, 'code'), profile = join(work, 'profile');
    const probe = join(profile, 'studio.sqlite');
    mkdir(profile);
    copyBuild(source, code);
    for (const asset of ['index.html', 'studio.js', 'studio.css']) {
      if (!check(join(code, 'web', asset))?.size) throw Error('缺少 Beta 网页文件: ' + asset);
    }
    const reuse = check(target, true);
    if (reuse && !sameBuild(code, target)) throw Error('同版本文件不同，拒绝覆盖已有版本');
    const { before, stamp, backupPath } = await prepareDatabase(original, probe, work, backups);
    await verify(code, profile, version);
    const db = new DatabaseSync(probe, { readOnly: true });
    try { snapshot(db, before); } finally { db.close(); }
    const current = { version, home, port, previousVersion };
    const tmp = join(work, 'current.json');
    writeFileSync(tmp, JSON.stringify(current, null, 2) + '\n', { flag: 'wx', mode: 0o600, flush: true });
    root(versions);
    root(home);
    if (stamp !== fingerprint(original) || initial !== readPointer()) throw Error('安装期间数据或当前版本已更改');
    if (reuse ? !check(target, true) || !sameBuild(code, target) : check(target, true))
      throw Error('安装期间版本目录已更改');
    if (!reuse) renameSync(code, target);
    renameSync(tmp, pointer);
    return { ...current, backupPath };
  } finally {
    for (const server of held) server.close();
    if (work) {
      try { rmSync(work, { recursive: true, force: true, maxRetries: 4 }); }
      catch { process.emitWarning('无法清理 Beta 临时目录 ' + work); }
    }
  }
}
