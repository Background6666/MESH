// The part of a MESH self-update that must outlive the running server: switch the release pointer, restart, check the
// new version really serves, and go back to the previous version when it does not.
//
// It runs as its own detached process from a copy kept in the data directory, so it neither depends on the release it
// is replacing nor on the one it is starting. It only imports Node built-ins.
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type HelperPlan = {
  id: string;
  releasesDir: string;
  releaseFile: string;
  // The release pointer exactly as it was before the update; written back on rollback.
  releaseBefore: string;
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
  // release pointer still uses writeJson directly. Never unlink the destination.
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

function update(plan: HelperPlan, change: (status: Status) => void) {
  const status = readStatus(plan.statusFile);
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
    env: { ...process.env, AI_STUDIO_RELEASE: version },
    detached: true,
    stdio: ['ignore', fd, fd],
    windowsHide: true,
  });
  closeSync(fd);
  let exited: number | null = null;
  child.on('exit', code => { exited = code ?? -1; });
  child.on('error', () => { exited = -1; });
  child.unref();
  return { pid: child.pid ?? 0, log, exited: () => exited };
}

function tail(file: string) {
  try {
    return readFileSync(file, 'utf8').trim().split(/\r?\n/).slice(-6).join(' / ').slice(0, 600);
  } catch {
    return '';
  }
}

async function getJson(url: string) {
  const response = await fetch(url, { signal: AbortSignal.timeout(3000) });
  if (!response.ok) throw new Error(url + ' 返回 HTTP ' + response.status);
  return response.json() as Promise<Record<string, unknown>>;
}

// Healthy means: the expected version answers, it opened the database (state lists projects) and its page loads.
export async function checkHealth(port: number, version: string, timeoutMs: number, exited: () => number | null) {
  const origin = 'http://127.0.0.1:' + port;
  const end = Date.now() + timeoutMs;
  let last = '服务没有响应';
  while (Date.now() < end) {
    const code = exited();
    // Another server may own the port (the launcher can start the same version): only the answer counts, but a
    // process that died before anything answered is a failure right away.
    try {
      const health = await getJson(origin + '/api/health');
      if (health.ok !== true) last = '健康检查没有返回 ok';
      else if (health.version !== version) last = '端口上运行的是 ' + String(health.version) + '，不是 ' + version;
      else {
        const state = await getJson(origin + '/api/state');
        if (!Array.isArray(state.projects)) last = '服务没有读出项目数据';
        else {
          const page = await fetch(origin + '/', { signal: AbortSignal.timeout(3000) });
          if (page.ok) return { ok: true as const, detail: version + ' 已启动，读出 ' + state.projects.length + ' 个项目，界面可以打开' };
          last = '界面返回 HTTP ' + page.status;
        }
      }
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
      if (code !== null) return { ok: false as const, detail: '新进程已退出（退出码 ' + code + '）' };
    }
    await sleep(500);
  }
  return { ok: false as const, detail: '在 ' + Math.round(timeoutMs / 1000) + ' 秒内没有通过检查：' + last };
}

export async function runHelper(plan: HelperPlan) {
  // 1. Switch the pointer first: a launcher that restarts MESH on its own then starts the new version too.
  const before = JSON.parse(plan.releaseBefore) as Record<string, unknown>;
  writeJson(plan.releaseFile, { ...before, active: plan.to, previous: plan.from, pending: null, updatedAt: new Date().toISOString() });
  step(plan, 'switch', 'done', 'release.json 已指向 ' + plan.to + '（上一个版本 ' + plan.from + '）');

  // 2. The old server exits by itself once it sees the switch; it is stopped only if it hangs.
  step(plan, 'restart', 'running', '等待 ' + plan.from + ' 退出');
  if (!await waitGone(plan.oldPid, plan.exitTimeoutMs)) {
    stop(plan.oldPid);
    await waitGone(plan.oldPid, 10_000);
  }
  const started = startServer(plan, plan.to);
  step(plan, 'restart', 'done', '已启动 ' + plan.to + '（进程 ' + started.pid + '）');

  // 3. Done only after the new version answers.
  step(plan, 'health', 'running', '正在检查 ' + plan.to);
  const health = await checkHealth(plan.port, plan.to, plan.healthTimeoutMs, started.exited);
  if (health.ok) {
    step(plan, 'health', 'done', health.detail);
    update(plan, status => {
      status.result = 'succeeded';
      status.message = '已更新到 ' + plan.to + '，重启后检查通过。';
    });
    return 'succeeded';
  }

  // 4. Roll back: stop the new version, restore the pointer and start the previous version again.
  const reason = health.detail + (tail(started.log) ? '。日志：' + tail(started.log) : '');
  step(plan, 'health', 'failed', reason);
  step(plan, 'rollback', 'running', '正在回到 ' + plan.from);
  stop(started.pid);
  await waitGone(started.pid, 10_000);
  writeJson(plan.releaseFile, before);
  const previous = startServer(plan, plan.from);
  const back = await checkHealth(plan.port, plan.from, plan.healthTimeoutMs, previous.exited);
  if (back.ok) {
    step(plan, 'rollback', 'done', 'release.json 已恢复，' + back.detail);
    update(plan, status => {
      status.result = 'rolled_back';
      status.message = '更新到 ' + plan.to + ' 失败，已自动回到 ' + plan.from + '。原因：' + reason;
    });
    return 'rolled_back';
  }
  step(plan, 'rollback', 'failed', back.detail);
  update(plan, status => {
    status.result = 'operator_required';
    status.message = '更新失败，回到 ' + plan.from + ' 也没有通过检查（' + back.detail + '）。release.json 已恢复为更新前内容，'
      + '数据库没有被改动；请重新打开 MESH，或用备份目录中的文件手动恢复。';
  });
  return 'operator_required';
}

if (import.meta.main) {
  const planFile = process.argv[2];
  if (!planFile || !existsSync(planFile)) process.exit(2);
  const plan = JSON.parse(readFileSync(planFile, 'utf8')) as HelperPlan;
  runHelper(plan).catch(error => {
    try {
      // Nothing was confirmed healthy, so the pointer goes back to what the user had.
      writeJson(plan.releaseFile, JSON.parse(plan.releaseBefore));
      update(plan, status => {
        status.result = 'operator_required';
        status.message = '更新助手意外停止：' + (error instanceof Error ? error.message : String(error))
          + '。release.json 已恢复为更新前内容；请重新打开 MESH。';
      });
    } catch {}
    process.exitCode = 1;
  });
}
