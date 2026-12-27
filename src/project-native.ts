// Only local, project-scoped calls can use this route. Never promote the Windows tool or team runner.
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { findCli } from './external.ts';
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

export function localProjectGate(checks: Pick<AgentChecks, 'require'>, runtime: Pick<HarnessRuntime, 'grant'>) {
  return async (signal?: AbortSignal) => {
    const [host] = await checks.require(['claude-code'], 'read_only').catch(() => {
      throw new StudioError('AGENT_UNVERIFIED', 'Claude Code 本机版本未通过只读检测，请重新核对登录和版本。');
    });
    if (host.basis !== 'probe' || host.probes.length !== 7 || host.probes.some(p => p.outcome !== 'passed')) {
      throw new StudioError('AGENT_UNVERIFIED', 'Claude Code 缺少当前版本的完整检测记录。');
    }
    await runtime.grant('claude-code', 'execute', signal);
  };
}

// The host level is displayed separately and is never modified by this check.
export async function withProjectStatus(check: AgentCheck, runtime: HarnessRuntime | null) {
  if (check.provider !== 'claude-code' && check.provider !== 'codex') return check;
  const eligible = check.level !== 'refused' && (check.provider === 'codex' ||
    (check.basis === 'probe' && check.probes.length === 7 && check.probes.every(p => p.outcome === 'passed')));
  const sandbox = eligible && runtime ? await runtime.availability(check.provider) : null;
  return { ...check, projectNative: { ready: sandbox?.state === 'ready' && sandbox.level === 'execute',
    reason: sandbox?.reason || (eligible ? '未连接隔离环境。' : '当前版本缺少有效检测记录。') } };
}
