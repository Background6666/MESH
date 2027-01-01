// The part of a MESH self-update that must outlive the running server: switch the release pointer, restart, check the
// new version really serves, and go back to the previous version when it does not.
//
// It runs as its own detached process from a copy kept in the data directory, so it neither depends on the release it
// is replacing nor on the one it is starting. It only imports Node built-ins.
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from 'node:net';

export type HelperPlan = {
  id: string;
  releasesDir: string;
  releaseFile: string;
  // The release pointer exactly as it was before the update; written back on rollback.
  releaseBefore: string;
  releaseAfter: string;
  projectIds?: string[];
  from: string;
  to: string;
  port: number;
  oldPid: number;
  nodePath: string;
  statusFile: string;
  logDir: string;
  healthTimeoutMs: number;
  exitTimeoutMs: number;
};

type Status = {
  result: string; message: string; updatedAt: string;
  steps: Array<{ key: string; state: string; detail: string; done?: number; total?: number }>;
  [key: string]: unknown;
};

const sleep = (ms: number) => new Promise(done => setTimeout(done, ms));

function readStatus(file: string): Status {
  return JSON.parse(readFileSync(file, 'utf8')) as Status;
}

// Written to a temporary file first, so a reader never sees half a status.
function writeJson(file: string, value: unknown, replace: (temp: string, dest: string) => void = renameSync) {
  const temp = file + '.' + process.pid + '.tmp';
  writeFileSync(temp, JSON.stringify(value, null, 2));
  replace(temp, file);
}

export function writeUpdateStatus(file: string, value: unknown,
  rename: (temp: string, dest: string) => void = renameSync, platform = process.platform) {
  // On Windows a concurrent status poll can briefly prevent replacement. The
  // release pointer has its own ownership check. Never unlink the destination.
  writeJson(file, value, (temp, dest) => {
    for (let delay = 5; ; delay *= 2) {
      try {
        rename(temp, dest);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (platform !== 'win32' || delay > 80 || !['EPERM', 'EBUSY', 'EACCES'].includes(code ?? '')) {
          try { unlinkSync(temp); } catch {} // Preserve the original error for rollback.
          throw error;
        }
        // Synchronous for both writers, with at most 155 ms of backoff in total.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
      }
    }
  });
}

// A dedicated empty SQLite file supplies an OS-backed writer lock. Never unlink it:
// closing the connection (including a crash) releases the lock automatically.
export function lockRelease(file: string, waitForReader = false) {
  const db = new DatabaseSync(file + '.lock.sqlite');
  try {
    // A status poll can briefly acquire the lock during the handoff.
    if (waitForReader) db.exec('PRAGMA busy_timeout=2000');
    db.exec('BEGIN IMMEDIATE');
    return db;
  } catch (error) {
    db.close();
    if ((error as { errcode?: number }).errcode === 5) return null;
    throw error;
  }
}

type UpdateOwner = Pick<HelperPlan, 'id' | 'releaseBefore' | 'releaseAfter' | 'statusFile'> & {
  handoffUntil?: number; parentPid?: number;
};
export function readOwner(file: string): UpdateOwner | null {
  const path = file + '.update.json';
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
}

export function saveOwner(file: string, owner: UpdateOwner) {
  writeUpdateStatus(file + '.update.json', owner);
}

export function clearOwner(file: string, id: string) {
  if (readOwner(file)?.id === id) unlinkSync(file + '.update.json');
}

// All pointer mutations require the installation lock, the exact expected bytes and the same transaction.
export function replacePointer(file: string, expected: string, next: string, id: string) {
  const temp = file + '.' + process.pid + '.tmp';
  writeFileSync(temp, next);
  try {
    if (readOwner(file)?.id !== id || readFileSync(file, 'utf8') !== expected) throw Error('发布指针或更新归属已变化。');
    renameSync(temp, file);
  } catch (error) {
    try { unlinkSync(temp); } catch {}
    throw error;
  }
}

// Called with the writer lock held. A short reservation bridges the parent closing
// its connection and the detached helper opening its own. Never replay a saved plan.
export function recoverRelease(file: string, statusFile: string, cancelId?: string) {
  const owner = readOwner(file);
  if (!owner) return;
  if (cancelId && owner.id !== cancelId) return;
  if (!cancelId && (owner.handoffUntil ?? 0) > Date.now() && alive(owner.parentPid ?? 0)) throw Error('正在交接更新助手。');
  if (owner.statusFile !== statusFile) throw Error('请在发起更新的数据目录中恢复上一次更新。');
  const status = existsSync(statusFile) ? readStatus(statusFile) : null;
  const ours = status?.id === owner.id;
  const switched = readFileSync(file, 'utf8') === owner.releaseAfter;
  if (switched && !(ours && status?.result === 'succeeded')) {
    replacePointer(file, owner.releaseAfter, owner.releaseBefore, owner.id);
  }
  if (status && ours && status.result === 'running') {
    status.result = switched ? 'operator_required' : 'failed';
    status.message = switched ? '更新助手中断，已恢复原版本指针，请重新打开 MESH。' : '更新助手中断，未确认切换。';
    status.updatedAt = new Date().toISOString();
    for (const step of status.steps) if (step.state === 'running') step.state = 'failed';
    writeUpdateStatus(statusFile, status);
  }
  clearOwner(file, owner.id);
}

function ownedStatus(plan: HelperPlan) {
  const status = readStatus(plan.statusFile);
  if (readOwner(plan.releaseFile)?.id !== plan.id || status.id !== plan.id || status.from !== plan.from
    || status.to !== plan.to || status.result !== 'running') throw Error('本次更新已失去归属。');
  return status;
}

function update(plan: HelperPlan, change: (status: Status) => void) {
  const status = ownedStatus(plan);
  change(status);
  status.updatedAt = new Date().toISOString();
  writeUpdateStatus(plan.statusFile, status);
}

function step(plan: HelperPlan, key: string, state: string, detail: string) {
  update(plan, status => {
    const entry = status.steps.find(item => item.key === key);
    if (entry) Object.assign(entry, { state, detail });
  });
}

function alive(pid: number) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function stop(pid: number) {
  if (!alive(pid)) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  else {
    try { process.kill(pid, 'SIGTERM'); } catch {}
  }
}

async function waitGone(pid: number, ms: number) {
  const end = Date.now() + ms;
  while (alive(pid) && Date.now() < end) await sleep(200);
  return !alive(pid);
}

function startServer(plan: HelperPlan, version: string) {
  const log = join(plan.logDir, 'server-' + version + '-' + plan.id + '.log');
  const fd = openSync(log, 'a');
  const child = spawn(plan.nodePath, [join(plan.releasesDir, version, 'src', 'desktop.ts')], {
    cwd: join(plan.releasesDir, version),
    // The environment is inherited from the server that started this helper; it is never written to disk.
    env: { ...process.env, AI_STUDIO_RELEASE: version, AI_STUDIO_PORT: String(plan.port), MESH_UPDATE_ID: plan.id },
    detached: true,
    stdio: ['ignore', fd, fd],
    windowsHide: true,
  });
  closeSync(fd);
  let exited: number | null = null;
  child.on('exit', code => { exited = code ?? -1; });
  child.on('error', () => { exited = -1; });
  child.unref();
  return { pid: child.pid ?? 0, log, exited: () => exited ?? child.exitCode ?? (child.signalCode ? -1 : null) };
}

function tail(file: string) {
  try {
    return readFileSync(file, 'utf8').trim().split(/\r?\n/).slice(-6).join(' / ').slice(0, 600);
  } catch {
    return '';
  }
}

async function getJson(url: string) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(3000) });
  if (!response.ok) throw new Error(url + ' 返回 HTTP ' + response.status);
  return response.json() as Promise<Record<string, unknown>>;
}

type Identity = { pid: number; id: string; projectIds?: string[]; legacy: boolean };
export async function checkHealth(port: number, version: string, timeoutMs: number, exited: () => number | null, expected?: Identity) {
  const origin = 'http://127.0.0.1:' + port;
  const end = Date.now() + timeoutMs;
  let last = '服务没有响应';
  const dead = () => exited() !== null || Boolean(expected && !alive(expected.pid));
  const gone = { ok: false as const, detail: '新进程已退出，无法确认本次启动。' };
  while (Date.now() < end) {
    if (dead()) return gone;
    try {
      const health = await getJson(origin + '/api/health');
      if (health.ok !== true || health.version !== version) throw Error('服务或版本不匹配。');
      if (expected && (!expected.legacy || health.processId !== undefined || health.updateId !== undefined)
        && (health.processId !== expected.pid || health.updateId !== expected.id)) {
        return { ok: false as const, detail: '端口响应不属于本次启动。' };
      }
      const state = await getJson(origin + '/api/state');
      if (!Array.isArray(state.projects)) throw Error('服务没有读出项目数据');
      const ids = new Set(state.projects.map(p => p?.id));
      if (expected?.projectIds?.some(id => !ids.has(id))) return { ok: false as const, detail: '备份中的项目未全部读出。' };
      const page = await fetch(origin + '/', { redirect: 'error', signal: AbortSignal.timeout(3000) });
      await page.body?.cancel();
      if (!page.ok) throw Error('界面返回 HTTP ' + page.status);
      // Allow legacy servers (no PID in health) time to report a failed bind.
      if (expected?.legacy) await sleep(300);
      if (dead()) return gone;
      return { ok: true as const, detail: version + ' 已启动，读出 ' + state.projects.length + ' 个项目，界面可以打开' };
    } catch (error) {
      if (dead()) return gone;
      last = error instanceof Error ? error.message : String(error);
    }
    await sleep(250);
  }
  return { ok: false as const, detail: '在 ' + Math.round(timeoutMs / 1000) + ' 秒内没有通过检查：' + last };
}

async function launch(plan: HelperPlan, version: string, pointer: string) {
  // Older releases and the standalone fixture have no process identity endpoint.
  // Never allow an existing listener to stand in for a child about to be started.
  await new Promise<void>((ok, fail) => {
    const server = createServer();
    server.once('error', fail).listen(plan.port, '127.0.0.1', () => server.close(() => ok()));
  });
  ownedStatus(plan);
  if (readFileSync(plan.releaseFile, 'utf8') !== pointer) throw Error('发布指针已改变，停止启动。');
  const legacy = !readFileSync(join(plan.releasesDir, version, 'src', 'desktop.ts'), 'utf8').includes('MESH_UPDATE_ID');
  const child = startServer(plan, version);
  return { ...child, identity: { id: plan.id, pid: child.pid, legacy, projectIds: plan.projectIds } };
}

async function stopChild(child: ReturnType<typeof startServer>) {
  if (child.exited() === null) stop(child.pid);
  if (!await waitGone(child.pid, 10_000)) throw Error('无法停止本次启动的进程。');
}

export async function runHelper(plan: HelperPlan) {
  const lock = lockRelease(plan.releaseFile, true);
  if (!lock) throw Error('已有更新正在进行。');
  let claimed = false;
  let child: Awaited<ReturnType<typeof launch>> | undefined;
  try {
    const owner = readOwner(plan.releaseFile);
    if (!owner || owner.id !== plan.id || owner.statusFile !== plan.statusFile || owner.releaseBefore !== plan.releaseBefore
      || owner.releaseAfter !== plan.releaseAfter || !(Number(owner.handoffUntil) > Date.now())
      || !alive(owner.parentPid ?? 0)) throw Error('更新交接已过期。');
    ownedStatus(plan);
    saveOwner(plan.releaseFile, { ...owner, handoffUntil: 0 });
    claimed = true;
    replacePointer(plan.releaseFile, plan.releaseBefore, plan.releaseAfter, plan.id);
    step(plan, 'switch', 'done', 'release.json 已指向 ' + plan.to + '（上一个版本 ' + plan.from + '）');
    step(plan, 'restart', 'running', '等待 ' + plan.from + ' 退出');
    if (!await waitGone(plan.oldPid, plan.exitTimeoutMs)) throw Error('旧服务没有按时退出。');

    let reason: string;
    try {
      child = await launch(plan, plan.to, plan.releaseAfter);
      step(plan, 'restart', 'done', '已启动 ' + plan.to + '（进程 ' + child.pid + '）');
      step(plan, 'health', 'running', '正在检查 ' + plan.to);
      const health = await checkHealth(plan.port, plan.to, plan.healthTimeoutMs, child.exited, child.identity);
      if (health.ok && child.exited() === null && readFileSync(plan.releaseFile, 'utf8') === plan.releaseAfter) {
        update(plan, status => {
          Object.assign(status.steps.find(s => s.key === 'health')!, {state: 'done', detail: health.detail});
          status.result = 'succeeded';
          status.message = '已更新到 ' + plan.to + '，重启后检查通过。';
        });
        child = undefined;
        return 'succeeded';
      }
      reason = (health.ok ? '进程或指针已改变。' : health.detail) + (tail(child.log) ? ' 日志：' + tail(child.log) : '');
    } catch (error) {
      reason = error instanceof Error ? error.message : String(error);
      if (!child) step(plan, 'restart', 'failed', reason);
    }
    step(plan, 'health', 'failed', reason);
    step(plan, 'rollback', 'running', '正在回到 ' + plan.from);
    if (child) await stopChild(child);
    child = undefined;
    ownedStatus(plan);
    replacePointer(plan.releaseFile, plan.releaseAfter, plan.releaseBefore, plan.id);
    const previous = await launch(plan, plan.from, plan.releaseBefore);
    const back = await checkHealth(plan.port, plan.from, plan.healthTimeoutMs, previous.exited, previous.identity);
    if (!back.ok || readFileSync(plan.releaseFile, 'utf8') !== plan.releaseBefore) {
      step(plan, 'rollback', 'failed', back.detail);
      throw Error('原版本未通过检查，请检查服务和发布指针。' + back.detail);
    }
    update(plan, status => {
      Object.assign(status.steps.find(s => s.key === 'rollback')!, {state: 'done', detail: back.detail});
      status.result = 'rolled_back';
      status.message = '更新到 ' + plan.to + ' 失败，已自动回到 ' + plan.from + '。原因：' + reason;
    });
    return 'rolled_back';
  } catch (error) {
    if (claimed) {
      if (child) await stopChild(child);
      if (readFileSync(plan.releaseFile, 'utf8') === plan.releaseAfter) {
        replacePointer(plan.releaseFile, plan.releaseAfter, plan.releaseBefore, plan.id);
      }
      update(plan, status => {
        status.result = 'operator_required';
        status.message = '更新助手停止，请检查版本并重新打开 MESH。' + String(error);
        for (const step of status.steps) if (step.state === 'running') step.state = 'failed';
      });
    }
    throw error;
  } finally {
    try {
      const final = claimed && readStatus(plan.statusFile);
      if (final && final.id === plan.id && final.result !== 'running') {
        clearOwner(plan.releaseFile, plan.id);
      }
    } finally { lock.close(); }
  }
}

if (import.meta.main) {
  const plan = JSON.parse(readFileSync(process.argv[2], 'utf8')) as HelperPlan;
  runHelper(plan).catch(() => { process.exitCode = 1; });
}
