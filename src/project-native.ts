import type { CodexProjectBinding } from './types.ts';
// Only local, project-scoped calls can use this route. Never promote the Windows tool or team runner.
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { findCli, cliEnvironment } from './external.ts';
import { HARNESS_SPECS } from './agent-harness.ts';
import type { HarnessRuntime } from './agent-harness.ts';
import type { AgentChecks, AgentCheck } from './agent-check.ts';
import { StudioError } from './types.ts';

const runFile = promisify(execFile);
type Identity = { loggedIn?: boolean; apiProvider?: string; email?: string; orgId?: string; subscriptionType?: string };

export function sameClaudeSubscription(a: Identity, b: Identity) {
  const valid = (x: Identity) => x.loggedIn === true && x.apiProvider === 'firstParty'
    && typeof x.email === 'string' && !!x.email.trim() && typeof x.subscriptionType === 'string'
    && ['max','pro','team','enterprise'].includes(x.subscriptionType.toLowerCase());
  return valid(a) && valid(b) && a.email!.trim().toLowerCase() === b.email!.trim().toLowerCase()
    && (a.orgId ?? null) === (b.orgId ?? null);
}

// Fixed native calls only. Never copy a login across systems or retain the output of auth status.
export async function checkClaudeProjectRuntime(distro: string, signal?: AbortSignal) {
  const failed = () => new StudioError('HARNESS_DENIED',
    '请核对 Windows 与 MESH-Probe 的 Claude 订阅账号一致，并在隔离环境安装 bubblewrap 和 socat。', { stage: 'sandbox' });
  try {
    const executable = await findCli('claude-code');
    if (!executable || !/^[A-Za-z0-9._-]{1,64}$/.test(distro)) throw failed();
    const opts = { windowsHide: true, cwd: tmpdir(), timeout: 15000, maxBuffer: 65536, signal, encoding: 'utf8' as const };
    const wsl = ['-d', distro, '-u', 'probe', '--cd', '/', '--exec'];
    const auth = ['auth','status','--json'];
    const [win, linux] = await Promise.all([
      runFile(executable, auth, opts),
      runFile('wsl.exe', [...wsl, HARNESS_SPECS['claude-code'].sandboxBinary, ...auth], opts),
      runFile('wsl.exe', [...wsl, '/usr/bin/socat', '-V'], opts),
      runFile('wsl.exe', [...wsl, '/usr/bin/bwrap', '--ro-bind', '/', '/', '--unshare-net', '--', '/usr/bin/true'], opts),
    ]);
    if (!sameClaudeSubscription(JSON.parse(win.stdout), JSON.parse(linux.stdout))) throw failed();
  } catch {
    if (signal?.aborted) throw new StudioError('RUN_STOPPED', '已停止当前运行。');
    throw failed();
  }
}

type CodexAccount = { type?: string; email?: string; planType?: string; workspaceName?: string | null; workspaceId?: string | null };
type CodexBinding = CodexProjectBinding;
type CurrentAccount = {id: string; status: string; providerId: string; billingType: string; quotaPoolId: string};

export function requireConnectedCodex(binding: CodexBinding, lookup: (id: string) => CurrentAccount) {
  const account = lookup(binding.id);
  if (account.id !== binding.id || account.status !== 'connected' || account.providerId !== 'codex'
      || account.billingType !== 'subscription' || account.quotaPoolId !== binding.pool) {
    throw new StudioError('HARNESS_DENIED', '所选 Codex 账号已断开或授权已改变，任务已停止。');
  }
}

export function sameCodexSubscription(pool: string, host: CodexAccount, isolated: CodexAccount) {
  const matches = (a: CodexAccount) => a?.type === 'chatgpt' && typeof a.email === 'string' && a.email.includes('@')
    && 'codex:' + createHash('sha256').update(a.email.trim().toLowerCase()).digest('hex').slice(0, 24) === pool;
  if (!matches(host) || !matches(isolated) || !host.planType || host.planType !== isolated.planType
      || (host.workspaceName ?? null) !== (isolated.workspaceName ?? null)) return false;
  // A display name is not a stable identity. Only personal accounts may lack a workspace ID.
  if (host.workspaceId || isolated.workspaceId) return typeof host.workspaceId === 'string'
    && !!host.workspaceId.trim() && host.workspaceId === isolated.workspaceId;
  return !host.workspaceName && ['free','go','plus','pro','prolite'].includes(host.planType);
}

// Ask the official clients for the active identity. No credentials or project files cross systems.
function codexAccount(exe: string, prefix: string[], env: NodeJS.ProcessEnv, signal?: AbortSignal) {
  return new Promise<CodexAccount>((resolve, reject) => {
    const child = spawn(exe, [...prefix, 'app-server', '--listen', 'stdio://', '-c', 'cli_auth_credentials_store="file"', '-c', 'forced_login_method="chatgpt"'], {
      cwd: tmpdir(), windowsHide: true, env, signal, stdio: ['pipe','pipe','ignore'],
    });
    const lines = createInterface({input:child.stdout});
    let ended = false, bytes = 0;
    const finish = (info?: CodexAccount) => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      lines.close();
      child.stdin.destroy();
      child.kill();
      if (info) resolve(info); else reject(new Error('Codex identity unavailable'));
    };
    const timer = setTimeout(() => finish(), 15000);
    const send = (method: string, id?: number, params?: object) =>
      child.stdin.write(JSON.stringify({method, id, params}) + '\n');
    child.once('error', () => finish());
    child.once('close', () => finish());
    child.stdin.on('error', () => finish());
    child.stdout.on('data', c => { bytes += c.length; if (bytes > 512 * 1024) finish(); });
    lines.on('line', line => {
      if (ended) return;
      try {
        const msg = JSON.parse(line);
        if (msg.id === 1 && msg.result) {
          send('initialized');
          send('account/read', 2, {refreshToken:false});
        } else if (msg.id === 2) finish(msg.result?.account);
        else if (msg.error) finish();
      } catch { finish(); }
    });
    send('initialize', 1, {clientInfo:{name:'mesh_project', version:'1.0'}});
  });
}

export async function checkCodexProjectRuntime(distro: string, binding: CodexBinding, signal?: AbortSignal) {
  try {
    const exe = await findCli('codex');
    if (!exe || !binding?.home || !/^codex:[a-f0-9]{24}$/.test(binding.pool) || !/^[A-Za-z0-9._-]{1,64}$/.test(distro)) throw Error();
    const [host, linux] = await Promise.all([
      codexAccount(exe, [], cliEnvironment('codex', binding.home), signal),
      codexAccount('wsl.exe', ['-d', distro, '-u', 'probe', '--cd', '/home/probe', '--exec', '/usr/bin/env',
        'HTTPS_PROXY=http://127.0.0.1:8888', 'NO_PROXY=localhost,127.0.0.1', 'CODEX_HOME=/home/probe/.codex',
        HARNESS_SPECS.codex.sandboxBinary], process.env, signal),
    ]);
    if (!sameCodexSubscription(binding.pool, host, linux)) throw Error();
  } catch {
    if (signal?.aborted) throw new StudioError('RUN_STOPPED', '已停止当前运行。');
    throw new StudioError('HARNESS_DENIED', '无法确认所选 Codex 和 MESH-Probe 使用相同的 ChatGPT 账号、套餐及工作区。请核对登录或改用平台模式。');
  }
}

function completeProbe(host: AgentCheck) {
  return host.basis === 'probe' && host.probes.length === 7 && host.probes.every(p => p.outcome === 'passed');
}

export function codexProjectGate(checks: Pick<AgentChecks, 'require'>, runtime: Pick<HarnessRuntime, 'grant'>,
  verify: (binding: CodexBinding, signal?: AbortSignal) => Promise<void>) {
  return async (binding: CodexBinding | null, signal?: AbortSignal) => {
    const [host] = await checks.require(['codex'], 'read_only').catch(() => {
      throw new StudioError('HARNESS_DENIED', 'Codex 未通过当前版本的只读检测。');
    });
    // A pre-existing platform-only installation keeps its platform tools. Never infer a native grant.
    if (host.basis !== 'probe' && host.level === 'execute') return false;
    if (!completeProbe(host) || !binding?.id || !binding.pool || !binding.home)
      throw new StudioError('HARNESS_DENIED', 'Codex 原生项目需要完整检测和已绑定的 ChatGPT 账号。');
    await runtime.grant('codex', 'execute', signal);
    await verify(binding, signal);
    return true;
  };
}

export function localProjectGate(checks: Pick<AgentChecks, 'require'>, runtime: Pick<HarnessRuntime, 'grant'>) {
  return async (signal?: AbortSignal) => {
    const [host] = await checks.require(['claude-code'], 'read_only').catch(() => {
      throw new StudioError('AGENT_UNVERIFIED', 'Claude Code 本机版本未通过只读检测，请重新核对登录和版本。');
    });
    if (!completeProbe(host)) {
      throw new StudioError('AGENT_UNVERIFIED', 'Claude Code 缺少当前版本的完整检测记录。');
    }
    await runtime.grant('claude-code', 'execute', signal);
  };
}

// The host level is displayed separately and is never modified by this check.
export async function withProjectStatus(check: AgentCheck, runtime: HarnessRuntime | null) {
  if (check.provider !== 'claude-code' && check.provider !== 'codex') return check;
  const eligible = check.level !== 'refused' && completeProbe(check);
  const sandbox = eligible && runtime ? await runtime.availability(check.provider) : null;
  return { ...check, projectNative: { ready: sandbox?.state === 'ready' && sandbox.level === 'execute',
    reason: sandbox?.reason || (eligible ? '未连接隔离环境。' : '当前版本缺少有效检测记录。') } };
}
