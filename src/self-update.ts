// MESH self-update, the part that runs inside the server: check a new build, copy and verify it into its own release
// folder, back up the release pointer and the database, then hand over to the detached helper
// (self-update-helper.ts) that switches, restarts, checks health and rolls back.
//
// Progress is what really happened: bytes copied, files verified, steps finished. "Done" is written only by the helper,
// after the new version answered. Nothing here downloads anything; the source is a folder on this computer.
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { copyFile, readFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { StudioError } from './types.ts';
import { DatabaseSync } from 'node:sqlite';
import { clearOwner, lockRelease, readOwner, recoverRelease, saveOwner, writeUpdateStatus } from './self-update-helper.ts';
import type { HelperPlan } from './self-update-helper.ts';

// Build output and local state that never belong in a release.
export const skippedNames = new Set(['.git', 'node_modules', '.mesh-worktrees', '.wrangler', 'tmp', '.godot', '.claude']);

export type StepKey = 'inspect' | 'copy' | 'verify' | 'backup' | 'switch' | 'restart' | 'health' | 'rollback';
export type UpdateStep = { key: StepKey; state: 'pending' | 'running' | 'done' | 'failed' | 'skipped'; detail: string; done?: number; total?: number };
export type UpdateStatus = {
  id: string; from: string; to: string; source: string; startedAt: string; updatedAt: string;
  result: 'running' | 'succeeded' | 'rolled_back' | 'failed' | 'operator_required';
  message: string; steps: UpdateStep[]; backupDir: string | null;
};
export type InstallLayout = { root: string; releasesDir: string; releaseFile: string; current: string; dataDir: string };
export type UpdateCheck = {
  from: string; to: string; source: string; files: number; bytes: number; reuse: boolean; problems: string[];
};

const stepOrder: StepKey[] = ['inspect', 'copy', 'verify', 'backup', 'switch', 'restart', 'health', 'rollback'];
const versionPattern = /^\d+\.\d+\.\d+(?:[-.][0-9A-Za-z.-]+)?$/;

// MESH runs from <root>/releases/<version>/src. Anything else (a development checkout) cannot update itself.
export function findInstall(srcDir: string, env: NodeJS.ProcessEnv = process.env): InstallLayout | string {
  const currentDir = resolve(srcDir, '..');
  const releasesDir = dirname(currentDir);
  const root = dirname(releasesDir);
  const releaseFile = join(root, 'release.json');
  if (basename(releasesDir) !== 'releases' || !existsSync(releaseFile)) {
    return '当前 MESH 不是从正式安装目录（releases/<版本>）运行的，例如开发副本，不能自更新。';
  }
  let active: unknown;
  try {
    active = JSON.parse(readFileSync(releaseFile, 'utf8').replace(/^﻿/, '')).active;
  } catch {
    return 'release.json 无法读取，不能自更新。';
  }
  if (active !== basename(currentDir)) {
    return '正在运行的 ' + basename(currentDir) + ' 不是 release.json 指定的版本（' + String(active) + '），为避免切错版本，不能自更新。';
  }
  return { root, releasesDir, releaseFile, current: basename(currentDir), dataDir: env.AI_STUDIO_HOME || join(root, 'data') };
}

export function listBuildFiles(source: string) {
  const files: Array<{ rel: string; size: number }> = [];
  const walk = (dir: string, prefix: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (skippedNames.has(entry.name) || entry.isSymbolicLink()) continue;
      const rel = prefix ? prefix + '/' + entry.name : entry.name;
      if (entry.isDirectory()) walk(join(dir, entry.name), rel);
      else if (entry.isFile()) files.push({ rel, size: lstatSync(join(dir, entry.name)).size });
    }
  };
  walk(source, '');
  return files;
}

export function buildDigest(source: string, options?: { excludeMobileDist?: boolean }) {
  const hash = createHash('sha256');
  for (const { rel } of listBuildFiles(source)) {
    if (options?.excludeMobileDist && rel.startsWith('mobile-ios/dist/')) continue;
    const bytes = readFileSync(join(source, rel));
    hash.update(JSON.stringify([rel, bytes.length])).update(bytes);
  }
  return hash.digest('hex');
}

const sha256 = async (file: string) => createHash('sha256').update(await readFile(file)).digest('hex');

function exactRelease(target: string, files: ReturnType<typeof listBuildFiles>) {
  if (lstatSync(target).isSymbolicLink()) return false;
  const expected = new Set(files.map(f => f.rel));
  const walk = (prefix: string): boolean => readdirSync(join(target, prefix), { withFileTypes: true }).every(entry => {
    const rel = prefix ? prefix + '/' + entry.name : entry.name;
    return entry.isDirectory() ? walk(rel) : entry.isFile() && expected.delete(rel);
  });
  return walk('') && !expected.size;
}

export class SelfUpdate {
  private readonly layout: InstallLayout | string;
  private readonly srcDir: string;
  private readonly initialPointer?: string;
  private lock?: DatabaseSync;
  private readonly deps: {
    port: number;
    busyRuns: () => string[];
    backupDatabase: (file: string) => void;
    shutdown: () => void;
    oldPid?: number;
    healthTimeoutMs?: number;
    exitTimeoutMs?: number;
    switchTimeoutMs?: number;
  };
  private running: Promise<void> | null = null;

  constructor(deps: SelfUpdate['deps'], srcDir = fileURLToPath(new URL('.', import.meta.url)), env: NodeJS.ProcessEnv = process.env) {
    this.deps = deps;
    this.srcDir = srcDir;
    this.layout = findInstall(srcDir, env);
    if (typeof this.layout !== 'string') {
      this.initialPointer = readFileSync(this.layout.releaseFile, 'utf8');
      this.recover();
    }
  }

  private get statusFile() {
    return typeof this.layout === 'string' ? '' : join(this.layout.dataDir, 'self-update', 'status.json');
  }

  private recover() {
    if (typeof this.layout === 'string' || this.running || this.lock) return;
    const file = this.layout.releaseFile;
    if (!existsSync(file + '.update.json')) return;
    try {
      const lock = lockRelease(file);
      if (!lock) return;
      try { recoverRelease(file, this.statusFile); } finally { lock.close(); }
    } catch { /* A live handoff or unresolved recovery must keep new updates blocked. */ }
  }

  private pointerChanged() {
    if (typeof this.layout === 'string') return false;
    try {
      const current = readFileSync(this.layout.releaseFile, 'utf8');
      return current !== this.initialPointer || JSON.parse(current.replace(/^\uFEFF/, '')).active !== this.layout.current;
    } catch { return true; }
  }

  availability() {
    return typeof this.layout === 'string'
      ? { available: false, reason: this.layout, current: null }
      : { available: true, reason: '', current: this.layout.current, releasesDir: this.layout.releasesDir };
  }

  status(): (UpdateStatus & { stale: boolean }) | null {
    this.recover();
    if (!this.statusFile || !existsSync(this.statusFile)) return null;
    try {
      const status = JSON.parse(readFileSync(this.statusFile, 'utf8')) as UpdateStatus;
      // A "running" update nobody has touched for 15 minutes stopped somewhere; it must not block the next one.
      const stale = status.result === 'running' && !this.running && Date.now() - Date.parse(status.updatedAt) > 15 * 60_000;
      return { ...status, stale };
    } catch {
      return null;
    }
  }

  async check(sourceInput: unknown): Promise<UpdateCheck> {
    if (typeof this.layout === 'string') throw new StudioError('UPDATE_UNAVAILABLE', this.layout);
    const layout = this.layout;
    const source = typeof sourceInput === 'string' ? sourceInput.trim() : '';
    if (!source || !isAbsolute(source) || !existsSync(join(source, 'package.json')) || !existsSync(join(source, 'src', 'desktop.ts'))) {
      throw new StudioError('INVALID_INPUT', '请填写新版本 MESH 文件夹的完整路径（其中要有 package.json 和 src/desktop.ts）。');
    }
    let version = '';
    try {
      version = String(JSON.parse(readFileSync(join(source, 'package.json'), 'utf8').replace(/^﻿/, '')).version ?? '');
    } catch {}
    const problems: string[] = [];
    if (!versionPattern.test(version)) problems.push('新版本的 package.json 没有有效的版本号。');
    const to = 'v' + version;
    if (to === layout.current) problems.push('新版本号与当前版本相同（' + to + '），无需更新。');
    if (resolve(source) === resolve(layout.releasesDir, layout.current)) problems.push('不能用正在运行的版本更新自己。');
    const files = listBuildFiles(source);
    const bytes = files.reduce((total, file) => total + file.size, 0);
    // An existing folder is reused only if it holds exactly these files; anything else is someone's installed version.
    let reuse = false;
    const target = join(layout.releasesDir, to);
    if (versionPattern.test(version) && existsSync(target)) {
      if (exactRelease(target, files) && buildDigest(target) === buildDigest(source)) reuse = true;
      else problems.push('releases/' + to + ' 已存在且内容与新版本不同，为避免覆盖已安装的版本已停止。');
    }
    const busy = this.deps.busyRuns();
    if (busy.length) problems.push('有 ' + busy.length + ' 个任务正在运行（' + busy.slice(0, 3).join('、') + '），请等它们结束或暂停后再更新。');
    const current = this.status();
    if (this.pointerChanged()) problems.push('release.json 已改变，请重新打开 MESH。');
    if ((current?.result === 'running' && !current.stale) || this.running || readOwner(layout.releaseFile)) problems.push('已有一次更新正在进行。');
    return { from: layout.current, to, source: resolve(source), files: files.length, bytes, reuse, problems };
  }

  get switching() {
    const status = this.status();
    return this.running !== null || (status?.result === 'running' && !status.stale)
      || (typeof this.layout !== 'string' && (this.pointerChanged() || existsSync(this.layout.releaseFile + '.update.json')));
  }

  async start(sourceInput: unknown, expectedDigest?: string) {
    const check = await this.check(sourceInput);
    if (check.problems.length) throw new StudioError('UPDATE_BLOCKED', check.problems.join(' '));
    if (this.running) throw new StudioError('UPDATE_BLOCKED', '已有更新正在进行。');
    if (expectedDigest && buildDigest(check.source) !== expectedDigest) throw new StudioError('UPDATE_BLOCKED', '候选版本与测试结果不符。');
    const now = new Date().toISOString();
    const status: UpdateStatus = {
      id: randomUUID(), from: check.from, to: check.to, source: check.source, startedAt: now, updatedAt: now,
      result: 'running', message: '正在更新到 ' + check.to, backupDir: null,
      steps: stepOrder.map(key => ({ key, state: key === 'inspect' ? 'done' : 'pending', detail: '' })),
    };
    status.steps[0].detail = check.files + ' 个文件，' + (check.bytes / 1048576).toFixed(1) + ' MB';
    const layout = this.layout as InstallLayout;
    const lock = lockRelease(layout.releaseFile);
    if (!lock) throw new StudioError('UPDATE_BLOCKED', '已有一次更新正在进行。');
    const releaseBefore = this.initialPointer!;
    const releaseAfter = JSON.stringify({ ...JSON.parse(releaseBefore.replace(/^\uFEFF/, '')), active: check.to,
      previous: check.from, pending: null, updatedAt: now, meshUpdateId: status.id }, null, 2);
    try {
      this.lock = lock;
      if (readOwner(layout.releaseFile) || this.pointerChanged() || this.deps.busyRuns().length)
        throw new StudioError('UPDATE_BLOCKED', '发布指针或运行状态已改变。');
      saveOwner(layout.releaseFile, { id: status.id, releaseBefore, releaseAfter, statusFile: this.statusFile });
      this.save(status, true);
    } catch (error) {
      this.lock = undefined;
      lock.close();
      throw error;
    }
    this.running = this.run(status, check, releaseBefore, releaseAfter, expectedDigest).catch(error => {
      if (!this.lock) {
        const guard = lockRelease(layout.releaseFile, true);
        if (!guard) return;
        try { recoverRelease(layout.releaseFile, this.statusFile, status.id); }
        finally { guard.close(); }
        return;
      }
      const current = this.status();
      if (current?.id !== status.id || current.result !== 'running') return;
      status.result = 'failed';
      status.message = '更新没有完成：' + (error instanceof Error ? error.message : String(error));
      const active = status.steps.find(step => step.state === 'running');
      if (active) active.state = 'failed';
      this.save(status);
    }).finally(() => {
      try { if (this.lock) clearOwner(layout.releaseFile, status.id); }
      finally { this.lock?.close(); this.lock = undefined; this.running = null; }
    });
    return status;
  }

  // Resolves once the update has either failed in this process or been handed to the helper.
  wait() {
    return this.running ?? Promise.resolve();
  }

  private save(status: UpdateStatus, first = false) {
    if (!first && this.status()?.id !== status.id) throw Error('更新状态归属已改变。');
    status.updatedAt = new Date().toISOString();
    mkdirSync(dirname(this.statusFile), { recursive: true });
    writeUpdateStatus(this.statusFile, status);
  }

  private async run(status: UpdateStatus, check: UpdateCheck, releaseBefore: string, releaseAfter: string, expectedDigest?: string) {
    const layout = this.layout as InstallLayout;
    const step = (key: StepKey) => status.steps.find(item => item.key === key)!;
    const target = join(layout.releasesDir, check.to);
    const files = listBuildFiles(check.source);

    const copy = step('copy');
    const verify = step('verify');
    if (check.reuse) {
      Object.assign(copy, { state: 'skipped', detail: 'releases/' + check.to + ' 已有完全相同的文件' });
      Object.assign(verify, { state: 'done', detail: '已逐个比对 ' + files.length + ' 个文件的 SHA-256' });
      this.save(status);
    } else {
      const staging = join(layout.releasesDir, '.' + check.to + '.staging-' + status.id.slice(0, 8));
      try {
        Object.assign(copy, { state: 'running', done: 0, total: check.bytes, detail: '0/' + files.length + ' 个文件' });
        this.save(status);
        let saved = Date.now();
        let count = 0;
        for (const file of files) {
          mkdirSync(dirname(join(staging, file.rel)), { recursive: true });
          await copyFile(join(check.source, file.rel), join(staging, file.rel));
          copy.done = (copy.done ?? 0) + file.size;
          count += 1;
          copy.detail = count + '/' + files.length + ' 个文件';
          if (Date.now() - saved > 250) {
            saved = Date.now();
            this.save(status);
          }
        }
        copy.state = 'done';
        Object.assign(verify, { state: 'running', done: 0, total: files.length, detail: '' });
        this.save(status);
        for (const file of files) {
          if (await sha256(join(check.source, file.rel)) !== await sha256(join(staging, file.rel))) {
            throw new Error('复制后的文件与原文件不一致：' + file.rel);
          }
          verify.done = (verify.done ?? 0) + 1;
          if (verify.done % 25 === 0) this.save(status);
        }
        verify.state = 'done';
        verify.detail = '已逐个比对 ' + files.length + ' 个文件的 SHA-256';
        if (expectedDigest && buildDigest(staging) !== expectedDigest) throw new Error('复制结果与通过测试的版本不一致。');
        renameSync(staging, target);
        this.save(status);
      } catch (error) {
        rmSync(staging, { recursive: true, force: true });
        throw error;
      }
    }

    // The database stays where it is and is never rewritten by the update. The copy is only for manual recovery.
    if (!exactRelease(target, files) || buildDigest(target) !== (expectedDigest ?? buildDigest(check.source))) throw new Error('安装目录与通过测试的版本不一致。');
    if (this.deps.busyRuns().length) throw new Error('运行状态发生变化，请等任务结束后重试。');
    const backup = step('backup');
    backup.state = 'running';
    this.save(status);
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '');
    const backupDir = join(layout.root, 'backups', 'pre-' + check.to + '-self-update-' + stamp + '-' + status.id.slice(0, 8));
    mkdirSync(backupDir, { recursive: true });
    if (this.pointerChanged()) throw Error('release.json 已改变。');
    copyFileSync(layout.releaseFile, join(backupDir, 'release.json'));
    const backupFile = join(backupDir, 'studio.sqlite');
    this.deps.backupDatabase(backupFile);
    let projectIds: string[] | undefined;
    if (existsSync(join(layout.dataDir, 'studio.sqlite'))) {
      const db = new DatabaseSync(backupFile, { readOnly: true });
      try { projectIds = db.prepare('SELECT id FROM projects').all().map(row => String(row.id)); }
      finally { db.close(); }
    }
    Object.assign(backup, { state: 'done', detail: backupDir });
    status.backupDir = backupDir;
    step('switch').state = 'running';
    this.save(status);

    // From here on the helper owns the status file.
    const helperDir = join(layout.dataDir, 'self-update');
    const helper = join(helperDir, 'helper-' + status.id.slice(0, 8) + '.ts');
    copyFileSync(join(this.srcDir, 'self-update-helper.ts'), helper);
    const plan: HelperPlan = {
      id: status.id, releasesDir: layout.releasesDir, releaseFile: layout.releaseFile, releaseBefore, releaseAfter, projectIds,
      from: check.from, to: check.to, port: this.deps.port, oldPid: this.deps.oldPid ?? process.pid, nodePath: process.execPath,
      statusFile: this.statusFile, logDir: helperDir,
      healthTimeoutMs: this.deps.healthTimeoutMs ?? 90_000, exitTimeoutMs: this.deps.exitTimeoutMs ?? 20_000,
    };
    const planFile = join(helperDir, 'plan-' + plan.id + '.json');
    writeFileSync(planFile, JSON.stringify(plan, null, 2));
    const deadline = Date.now() + (this.deps.switchTimeoutMs ?? 15_000);
    if (this.pointerChanged() || readOwner(layout.releaseFile)?.id !== status.id || this.status()?.id !== status.id) {
      throw Error('更新交接前发布指针或状态已改变。');
    }
    saveOwner(layout.releaseFile, { id: status.id, releaseBefore, releaseAfter, statusFile: this.statusFile,
      handoffUntil: deadline, parentPid: process.pid });
    this.lock!.close();
    this.lock = undefined;
    const child = spawn(process.execPath, [helper, planFile], { detached: true, stdio: 'ignore', windowsHide: true,
      cwd: helperDir, env: { ...process.env, AI_STUDIO_HOME: resolve(layout.dataDir) } });
    let exited = false;
    child.once('exit', () => { exited = true; });
    child.once('error', () => { exited = true; });
    child.unref();
    while (!exited && Date.now() < deadline) {
      const current = this.status();
      if (!current || current.id !== status.id || current.result !== 'running') break;
      if (current.steps.find(item => item.key === 'switch')?.state === 'done') {
        if (readFileSync(layout.releaseFile, 'utf8') !== releaseAfter || readOwner(layout.releaseFile)?.id !== status.id) break;
        this.deps.shutdown();
        return;
      }
      await new Promise(done => setTimeout(done, 100));
    }
    if (!exited) {
      child.kill();
      for (let n = 0; n < 100 && !exited; n++) await new Promise(done => setTimeout(done, 20));
    }
    throw Error('更新助手未确认切换。');
  }
}
