import { tmpdir } from 'node:os';
import { compareLoginEmail } from './accounts.ts';
import type { Account } from './accounts.ts';
import { externalClients, findCli, grokBuildAvailability, harnessAvailability, parseAgyUsage, parseGrokWhoamiEmail, runCli } from './external.ts';
import { listNativeSessions } from './native-sessions.ts';
import type { NativeSessionProvider } from './native-sessions.ts';
import type { Studio } from './studio.ts';
import { isExternalProvider, isHarnessProvider, StudioError } from './types.ts';
import type { Provider } from './types.ts';

export type AccountReadiness = {
  provider: Provider;
  accountId: string;
  login: 'verified' | 'configured' | 'missing' | 'unknown' | 'mismatch';
  native: boolean;
  sessionCount: number | null;
  sessionScope: 'account' | 'shared' | null;
  latestSuccess: string | null;
  latestProviderSuccess: string | null;
  detail: string;
};

type Cli = Parameters<typeof findCli>[0];
export type AccountReadinessOptions = {
  // Only an explicit local check may inspect login files, launch a status
  // command or enumerate native sessions. The optional functions are test seams.
  probe?: boolean;
  status?: (provider: Cli, args: string[], codexHome?: string) => Promise<string>;
  sessions?: typeof listNativeSessions;
  harness?: typeof harnessAvailability;
};

function supportsNative(provider: Provider): provider is NativeSessionProvider {
  return provider === 'codex' || provider === 'claude-code' || provider === 'antigravity';
}

// A member can switch accounts, and fallback can bypass its primary. Neither
// today's binding nor a matching model name establishes who made an old call.
function successHistory(studio: Studio, account: Account) {
  if (account.providerId === 'mock') return { latestSuccess: null, latestProviderSuccess: null };
  const db = studio.store.db;
  const hasNativeLinks = db.prepare(`SELECT count(*) AS n FROM sqlite_master WHERE type='table'
    AND name IN ('studio_member_native_sessions','studio_tasks','studio_task_calls')`).get()?.n === 3;
  // A linked native workflow enforces the original account and forbids backup.
  const native = hasNativeLinks && supportsNative(account.providerId) ? `OR p.account_id IS NULL AND EXISTS (
    SELECT 1 FROM studio_task_calls l JOIN studio_tasks t ON t.id=l.task_id
    JOIN studio_member_native_sessions s ON s.member_id=t.to_member_id AND s.project_id=t.project_id
    WHERE l.call_id=c.id AND t.project_id=c.project_id AND t.to_member_id=c.member_id
      AND s.provider=c.provider AND s.model_id=c.model_id AND s.account_id=$account AND s.linked_at<=c.started_at
  )` : '';
  const row = db.prepare(`SELECT
    max(CASE WHEN p.account_id=$account ${native} THEN strftime('%Y-%m-%dT%H:%M:%fZ',c.finished_at) END) AS latestSuccess,
    max(strftime('%Y-%m-%dT%H:%M:%fZ',c.finished_at)) AS latestProviderSuccess
    FROM calls c LEFT JOIN account_payg_calls p ON p.call_id=c.id
    WHERE c.provider=$provider AND c.status='SUCCEEDED' AND c.error_code IS NULL AND c.finished_at IS NOT NULL`)
    .get({ $account: account.id, $provider: account.providerId });
  return { latestSuccess: typeof row?.latestSuccess === 'string' ? row.latestSuccess : null,
    latestProviderSuccess: typeof row?.latestProviderSuccess === 'string' ? row.latestProviderSuccess : null };
}

async function officialStatus(provider: Cli, args: string[], codexHome?: string) {
  const grok = provider === 'grok-build' ? await grokBuildAvailability() : null;
  const executable = grok ? grok.executablePath : await findCli(provider);
  if (!executable) throw new StudioError('MODEL_OFFLINE', '未找到官方客户端。');
  if (grok && !grok.loggedIn) throw new StudioError('MODEL_AUTH', '未找到登录配置。');
  return runCli(provider, executable, args, tmpdir(), 8000, '', codexHome);
}

type LoginCheck = Pick<AccountReadiness, 'login' | 'detail'> & { scan?: boolean };
const missing: LoginCheck = { login: 'missing', detail: '未检测到所选账号的有效登录，请在官方客户端重新授权。' };
const mismatch: LoginCheck = { login: 'mismatch', detail: '当前登录与所选账号不符，已跳过对话读取。请核对账号后重新授权。' };
const unknown: LoginCheck = { login: 'unknown', detail: '无法确认当前登录，请在官方客户端核对登录状态。' };
const verified: LoginCheck = { login: 'verified', detail: '本机客户端已确认登录，账号与连接记录一致。尚未验证模型执行。', scan: true };

async function inspectLogin(studio: Studio, account: Account, options: AccountReadinessOptions): Promise<LoginCheck> {
  const provider = account.providerId;
  if (account.status === 'disconnected') return { login: 'missing', detail: '此连接已断开。' };
  if (account.status === 'reauth_needed') return { login: 'missing', detail: '此连接需要重新授权。' };
  if (provider === 'mock') return { login: 'unknown', detail: '内置模拟无需登录，模拟回复不计入真实调用。' };
  if (provider === 'ollama') return { login: 'configured', detail: '本地 Ollama 无需账号登录，尚未验证服务和模型是否可用。' };
  if (externalClients[provider].kind === 'api') {
    return studio.accounts.hasApiCredential(account)
      ? { login: 'configured', detail: '已保存 API 凭据，未解密，未向供应商验证密钥或模型权限。' }
      : { login: 'missing', detail: '此 API 连接没有已保存的凭据。' };
  }
  if (options.probe !== true) return { login: 'configured', detail: '已保存连接，尚未检测本机登录和对话。' };
  if (isHarnessProvider(provider)) {
    const { state } = await (options.harness ?? harnessAvailability)(provider);
    if (state === 'not_installed') return { login:'unknown', detail:'MESH-Probe 未安装对应的 Linux Harness。Windows 模型目录不能用于执行。' };
    if (state === 'manifest') return { login:'unknown', detail:'MESH-Probe 的 ACP 启动清单缺失或无效，请检查安装。' };
    if (state === 'not_signed_in') return { login: 'missing', detail: 'Harness 运行环境未登录。' };
    if (state === 'ready' || state === 'needs_probe') return { login: 'configured',
      detail: state === 'ready' ? 'Harness 预检通过，账号身份和模型调用尚未验证。' : 'Harness 仍需独立执行检测，尚未验证账号身份。' };
    return { login: 'unknown', detail: 'Harness 运行环境不可用，无法确认登录。' };
  }

  const status = options.status ?? officialStatus;
  if (provider === 'codex') {
    const match = await studio.accounts.codexLoginMatch(account);
    if (match === 'missing') return missing;
    if (match === 'mismatch') return mismatch;
    if (match === 'unknown') return unknown;
    const { codexHome } = await studio.accounts.execution(account);
    if (!codexHome) return unknown;
    const output = await status(provider, ['login', 'status', '-c', 'cli_auth_credentials_store="file"'], codexHome);
    if (/not logged in|not authenticated/i.test(output)) return missing;
    if (/logged in using (?:an? )?api key/i.test(output)) return mismatch;
    if (!/^\s*logged in using ChatGPT\b/im.test(output)) return unknown;
    const current = await studio.accounts.codexLoginMatch(account);
    if (current !== match) return current === 'mismatch' ? mismatch : current === 'missing' ? missing : unknown;
    return match === 'matched' ? verified
      : { login: 'configured', detail: '独立目录已登录 ChatGPT，缺少原账号身份依据，无法确认对话归属。' };
  }

  let email: unknown;
  if (provider === 'claude-code') {
    const info = JSON.parse(await status(provider, ['auth', 'status', '--json']));
    if (info?.loggedIn === false) return missing;
    if (info?.error || info?.loggedIn !== true) return unknown;
    if (/^api[_-]?key$/i.test(info.authMethod ?? '')) return mismatch;
    email = info.email;
  } else if (provider === 'antigravity') {
    const output = await status(provider, ['usage', '--json']);
    const info = JSON.parse(output);
    const data = info?.command?.data;
    if (info?.loggedIn === false || data?.loggedIn === false) return missing;
    if (info?.error || info?.command?.error || parseAgyUsage(output).source !== 'official') return unknown;
    email = data?.email ?? data?.account?.email;
  } else if (provider === 'grok-build') {
    const output = (await status(provider, ['whoami'])).replace(/\x1b\[[0-9;]*m/g, '').trim();
    if (/not logged in|not authenticated|login required|unauthorized/i.test(output)) return missing;
    if (output.startsWith('{')) {
      const info = JSON.parse(output);
      if (info.loggedIn === false || info.authenticated === false) return missing;
      if (info.error || info.success === false) return unknown;
      email = info.email ?? info.user?.email ?? info.account?.email;
    } else {
      if (/\b(error|failed|unavailable|unsupported|denied)\b/i.test(output)) return unknown;
      email = parseGrokWhoamiEmail(output);
    }
    if (!email) return unknown;
  } else return unknown;

  const identity = compareLoginEmail(account, email);
  if (identity === 'mismatch') return mismatch;
  if (identity === 'matched') return verified;
  if (!supportsNative(provider)) return { login: 'configured', detail: '共享客户端有登录迹象，无法核对原账号身份。此客户端不支持接续原生对话。' };
  return { login: 'configured', scan: true,
    detail: '共享客户端有登录迹象，无法核对原账号身份。对话数量仅代表当前客户端。' };
}

export async function accountReadiness(studio: Studio, accountId: string, options: AccountReadinessOptions = {}): Promise<AccountReadiness> {
  const account = studio.accounts.get(accountId);
  const provider = account.providerId;
  if (account.id !== accountId || !(provider === 'mock' || provider === 'ollama' || isExternalProvider(provider))) {
    throw new StudioError('INVALID_INPUT', '此连接信息无效。');
  }
  const result: AccountReadiness = {
    provider, accountId, native: supportsNative(provider), sessionCount: null, sessionScope: null,
    ...successHistory(studio, account), login: 'unknown', detail: unknown.detail,
  };
  let check: LoginCheck;
  try { check = await inspectLogin(studio, account, options); }
  catch (error) {
    check = error instanceof StudioError && error.code === 'MODEL_AUTH' ? missing
      : error instanceof StudioError && error.code === 'MODEL_OFFLINE'
        ? { login: 'unknown', detail: '无法启动官方客户端，尚未验证登录。' } : unknown;
  }
  result.login = check.login;
  result.detail = check.detail;
  // A user can sign out or replace the connection while a CLI or session
  // scan is in flight. Discard evidence for the previous selection.
  const changed = (): AccountReadiness | null => {
    const current = studio.accounts.get(accountId);
    if (current.providerId === provider && current.status === account.status && current.quotaPoolId === account.quotaPoolId
      && current.maskedEmail === account.maskedEmail) return null;
    return { ...result, login: current.status === 'connected' ? 'unknown' : 'missing', sessionCount: null,
      sessionScope: null, detail: '检测期间账号连接已变化，请重新检测。' };
  };
  if (options.probe === true) {
    const stale = changed();
    if (stale) return stale;
  }
  if (check.scan && supportsNative(provider)) {
    try {
      const roots = provider === 'codex' ? await studio.accounts.codexSessionHomes(account) : [process.env.CLAUDE_CONFIG_DIR];
      const ids = new Set<string>();
      for (const root of roots) {
        const rows = await (options.sessions ?? listNativeSessions)(provider, { root, accountId });
        for (const row of rows) if (row.provider === provider && row.accountId === accountId) ids.add(row.sessionId);
        if (ids.size >= 100) break;
      }
      result.sessionCount = Math.min(ids.size, 100);
      result.sessionScope = provider === 'codex' ? 'account' : 'shared';
    } catch {
      result.detail += ' 本次未能读取原生对话列表。';
    }
    if (provider === 'codex') {
      const finalMatch = await studio.accounts.codexLoginMatch(account);
      if (finalMatch !== 'matched') return { ...result, login: finalMatch === 'unverified' ? 'unknown' : finalMatch,
        detail: '读取对话期间登录已变化，请重新检测。', sessionCount: null, sessionScope: null };
    }
    return changed() ?? result;
  }
  return result;
}
