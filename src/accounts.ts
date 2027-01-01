import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { apiConnection, compatiblePresets } from './api-presets.ts';
import type { ApiConnection } from './api-presets.ts';
import { discoverAccountModels, externalClients, grokBuildAvailability, openCodexAccountLogin, openOfficialAuthUrlWithInfo, providerQuota, startCliLoginSession } from './external.ts';
import type { CatalogEntry, CliLoginHandle } from './external.ts';
import { isExternalProvider, isHarnessProvider, requiredText, StudioError } from './types.ts';
import type { AccountBinding, BackupBinding, ModelExecution, Provider, ProviderQuota } from './types.ts';
import type { Store } from './store.ts';

type BillingType = 'subscription' | 'payg' | 'local';
type ConnectionStatus = 'connected' | 'reauth_needed' | 'disconnected';
export type Account = {
  id: string;
  providerId: Provider;
  alias: string;
  ownerName: string;
  maskedEmail: string;
  googleAvatarUrl: string | null;
  status: ConnectionStatus;
  billingType: BillingType;
  quotaPoolId: string;
  models: CatalogEntry[];
  unavailableModels: string[];
  authNote?: string;
  userNote?: string;
  port?: number;
  apiConfig?: ApiConnection;
};

const primaryBuiltin: Account = {
  id: 'builtin-mock', providerId: 'mock', alias: '内置模拟', ownerName: '模拟',
  maskedEmail: '', googleAvatarUrl: null, status: 'connected', billingType: 'local',
  quotaPoolId: 'local:mock', models: [{ id: 'mock-v1', name: '内置模拟模型', efforts: ['default'] }],
  unavailableModels: [], authNote: '使用固定模拟回复运行真实工作流。',
};
// Only these clients expose a live quota reading; every other subscription provider is "unsupported", which is
// different from a reading that failed this time. Neither may be presented as an exhausted quota.
export const liveQuotaProviders: readonly Provider[] = ['codex', 'antigravity'];
export type AccountQuotaState = 'ok' | 'exhausted' | 'unsupported' | 'failed' | 'payg' | 'local' | 'offline';
export function accountQuotaState(
  account: Pick<Account, 'providerId' | 'status' | 'billingType'>,
  result: ProviderQuota | null,
  failed = false,
): AccountQuotaState {
  if (account.billingType === 'payg') return 'payg';
  if (account.billingType === 'local' || account.providerId === 'ollama' || account.providerId === 'mock') return 'local';
  if (account.status !== 'connected') return 'offline';
  if (!liveQuotaProviders.includes(account.providerId)) return 'unsupported';
  if (!failed && result?.available === false) return 'exhausted';
  if (failed || !result || result.source !== 'official') return 'failed';
  return result.windows.length ? 'ok' : 'failed';
}

// Why a quota cannot be shown as a number, in words a person can act on. quotaNote explains the whole account,
// shortNote explains a missing 5-hour window when the rest of the reading is fine. null when a number is shown.
export const shortWindowPattern = /5\s*小?时|5\s*(h|hour)/i;
export function quotaReasons(state: AccountQuotaState, result: ProviderQuota | null) {
  const notes: Record<AccountQuotaState, string | null> = {
    ok: null,
    failed: (result?.note || '这次没有读到官方实时额度') + '，稍后会自动重试（不代表额度耗尽）',
    unsupported: '这个供应商没有不消耗额度的实时查询接口，MESH 不会为了查额度去调用模型（不代表额度耗尽）',
    payg: '按量付费账号没有订阅额度窗口，用量由你设的费用上限控制',
    local: '本机运行，不消耗云端额度',
    offline: '账号未连接或需要重新授权，连上后才能读取额度',
    exhausted: '官方返回额度已用尽' + (result?.resetAt ? '，预计 ' + result.resetAt + ' 恢复' : ''),
  };
  let shortNote: string | null = null;
  if (state === 'ok' && result) {
    const short = result.windows.filter(window => shortWindowPattern.test(window.label));
    if (!short.length) shortNote = '官方这次没有返回 5 小时窗口（只返回了：' + result.windows.map(window => window.label).join('、') + '）';
    else if (!short.some(window => typeof window.remainingPercent === 'number')) shortNote = '官方返回了 5 小时窗口，但没有给出剩余百分比';
  }
  return { quotaNote: notes[state], shortNote };
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 24);
const string = (value: unknown, length: number) => typeof value === 'string' ? value.trim().slice(0, length) : '';
const isBillingApi = (provider: Provider) => provider.endsWith('-api');
// ACP harnesses sign in once inside MESH-Probe; every MESH connection to one shares that sign-in and its plan.
// Older releases saved DSH as a subscription. Correct the in-memory view without migrating credentials or user data.
function readAccount(details: unknown): Account {
  const account = JSON.parse(String(details)) as Account;
  if (account.providerId === 'deepseek-harness') account.billingType = 'payg';
  return account;
}

const harnessQuotaPool = (provider: Provider) => provider + ':mesh-probe';

function apiBillingType(provider: Provider, requested: unknown): BillingType {
  if (requested === undefined || requested === 'payg') return 'payg';
  if (requested === 'subscription' && provider === 'compatible-api') return 'subscription';
  throw new StudioError('INVALID_INPUT', '只有 OpenAI 兼容连接支持标记供应商的密钥包月套餐。');
}

const apiQuotaPool = (provider: Provider, key: string, baseUrl?: string) =>
  provider + ':key:' + hash(baseUrl ? baseUrl + '\u0000' + key : key);

function maskedEmail(value: string) {
  const at = value.lastIndexOf('@');
  return at > 0 ? value.slice(0, 1) + '***' + value.slice(at) : '';
}

// Existing connections can have a provider-scoped email digest, a shared
// Windows login, or just a user-editable mask. A matching mask is not proof.
export function compareLoginEmail(account: Account, value: unknown): 'matched' | 'mismatch' | 'unverified' {
  if (typeof value !== 'string' || !/^[^\s@]+@[^\s@]+$/.test(value.trim())) return 'unverified';
  const email = value.trim().toLowerCase();
  const prefix = account.providerId + ':';
  if (account.quotaPoolId.startsWith(prefix) && /^[a-f0-9]{24}$/.test(account.quotaPoolId.slice(prefix.length))) {
    return account.quotaPoolId === prefix + hash(email) ? 'matched' : 'mismatch';
  }
  const mask = account.maskedEmail?.toLowerCase();
  return mask && /^.\*{3}@/.test(mask) && mask !== maskedEmail(email) ? 'mismatch' : 'unverified';
}

async function codexIdentity(dir: string) {
  const auth = JSON.parse(await readFile(join(dir, 'auth.json'), 'utf8'));
  const tokens = auth?.tokens;
  const payload = typeof tokens?.id_token === 'string' ? tokens.id_token.split('.')[1] : null;
  const claims = payload ? JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) : null;
  const key = typeof claims?.sub === 'string' && claims.sub && typeof tokens?.account_id === 'string' && tokens.account_id
    ? JSON.stringify([claims.sub, tokens.account_id]) : null;
  return { key, email: claims?.email, apiKeyOnly: !!auth?.OPENAI_API_KEY && !tokens };
}

export function changeSecret(value: string, decrypt = false): Promise<string> {
  if (process.platform !== 'win32') throw new StudioError('SECRET_STORE', '此预览使用 Windows 凭据加密。');
  const method = decrypt ? 'Unprotect' : 'Protect';
  return new Promise((resolve, reject) => {
    const script = "Add-Type -AssemblyName System.Security; " +
      "$v=[Convert]::FromBase64String([Console]::In.ReadToEnd()); " +
      `[Console]::Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::${method}($v,$null,'CurrentUser')))`;
    const proc = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true });
    let result = '';
    proc.stdout.setEncoding('utf8').on('data', chunk => { result += chunk; });
    proc.stderr.resume();
    proc.stdin.on('error', () => {});
    const timer = setTimeout(() => proc.kill(), 10000);
    const failed = () => reject(new StudioError('SECRET_STORE', '无法使用当前 Windows 用户的凭据存储。'));
    proc.once('error', failed);
    proc.once('close', code => {
      clearTimeout(timer);
      if (code !== 0 || !result.trim()) return failed();
      resolve(decrypt ? Buffer.from(result, 'base64').toString('utf8') : result);
    });
    proc.stdin.end(decrypt ? value : Buffer.from(value, 'utf8').toString('base64'));
  });
}

async function ollamaCatalog(port: number): Promise<CatalogEntry[]> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/tags`, { signal: AbortSignal.timeout(4000), redirect: 'error' });
    if (!response.ok) throw new Error('Ollama');
    const { models } = await response.json();
    if (!Array.isArray(models)) throw new Error('Ollama');
    return [...new Set<string>(models.filter(row => !row.remote_model && !row.remote_host)
      .map(row => string(row.name ?? row.model, 140)).filter(Boolean))]
      .map(id => ({ id, name: id, efforts: ['default'] }));
  } catch {
    throw new StudioError('MODEL_OFFLINE', '无法扫描此端口的本机 Ollama 模型。');
  }
}

export type LoginSessionView = {
  sessionId: string;
  providerId: Provider;
  status: 'pending' | 'completed' | 'failed' | 'cancelled';
  authUrl: string | null;
  browserOpenError?: string;
  needsCode?: boolean;
  isReauth?: boolean;
  message: string;
  account?: Account;
  error?: string;
};

type LoginSession = {
  sessionId: string;
  providerId: Provider;
  status: 'pending' | 'completed' | 'failed' | 'cancelled';
  message: string;
  handle?: CliLoginHandle;
  tempAccountId?: string;
  targetAccountId?: string;
  isReauth?: boolean;
  account?: Account;
  error?: string;
  createdAt: number;
};

type AccountServices = {
  discover?: typeof discoverAccountModels;
  quota?: typeof providerQuota;
  openLogin?: typeof openCodexAccountLogin;
  startCliLogin?: typeof startCliLoginSession;
  ollamaCatalog?: typeof ollamaCatalog;
  codexLocalHomes?: () => string[];
  grokAvailability?: typeof grokBuildAvailability;
};

const defaultProviderAlias: Record<string, string> = {
  codex: 'Codex',
  antigravity: 'Antigravity',
  'claude-code': 'Claude Code',
  'openai-api': 'OpenAI API',
  'anthropic-api': 'Claude API',
  'gemini-api': 'Gemini API',
  'deepseek-api': 'DeepSeek API',
  'grok-build': 'Grok Build',
  'compatible-api': 'OpenAI-compatible',
  'deepseek-harness': 'DeepSeek Harness',
  'minimax-code': 'MiniMax Code',
  ollama: '本机 Ollama',
};

function defaultOwnerFromEmail(email: string | undefined, fallback: string) {
  if (email && email.includes('@')) {
    const prefix = email.slice(0, email.indexOf('@')).trim();
    if (prefix) return prefix.slice(0, 32);
  }
  return fallback;
}

export class Accounts {
  private readonly store: Store;
  private readonly root: string | null;
  private readonly services: AccountServices;
  private readonly secrets = new Map<string, string>();
  private readonly loginSessions = new Map<string, LoginSession>();
  private detecting: Promise<{ detected: Account[]; accounts: Account[] }> | null = null;

  constructor(store: Store, root: string | null, services: AccountServices = {}) {
    this.store = store;
    this.root = root;
    this.services = services;
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS account_connections (
        id TEXT PRIMARY KEY, details TEXT NOT NULL, credential TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS account_member_bindings (
        member_id TEXT PRIMARY KEY REFERENCES members(id) ON DELETE CASCADE,
        primary_json TEXT NOT NULL, backup_json TEXT, backups_json TEXT
      ) STRICT;
    `);
    if (!store.db.prepare("SELECT 1 FROM pragma_table_info('account_member_bindings') WHERE name='backups_json'").get()) {
      store.db.exec('ALTER TABLE account_member_bindings ADD COLUMN backups_json TEXT');
    }
  }

  list(): Account[] {
    return [primaryBuiltin, ...this.store.db.prepare('SELECT details FROM account_connections ORDER BY rowid')
      .all().map(row => readAccount(row.details))];
  }

  get(id: string): Account {
    if (id === primaryBuiltin.id) return primaryBuiltin;
    const row = this.store.db.prepare('SELECT details FROM account_connections WHERE id=?').get(id);
    if (!row) throw new StudioError('ACCOUNT_NOT_FOUND', '找不到此账号连接。');
    return readAccount(row.details);
  }

  private save(account: Account, credential?: string | null) {
    if (credential === undefined) {
      this.store.db.prepare('INSERT INTO account_connections(id,details) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET details=excluded.details')
        .run(account.id, JSON.stringify(account));
    } else {
      this.store.db.prepare('INSERT INTO account_connections VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET details=excluded.details,credential=excluded.credential')
        .run(account.id, JSON.stringify(account), credential);
    }
    return account;
  }

  private home(id: string, provider: 'codex' | 'claude-code' = 'codex') {
    if (!this.root || !/^[a-f0-9-]{36}$/.test(id)) throw new StudioError('ACCOUNT_NOT_FOUND', '未配置独立账号存储。');
    return join(this.root, 'accounts', id, provider === 'claude-code' ? 'claude' : 'codex');
  }

  async execution(account: Account): Promise<ModelExecution> {
    if (account.providerId === 'codex') return { codexHome: this.home(account.id) };
    if (account.providerId === 'claude-code' && this.root) {
      const home = this.home(account.id, 'claude-code');
      const hasCred = existsSync(join(home, '.credentials.json')) || existsSync(join(home, 'credentials.json'));
      if (hasCred) return { claudeHome: home };
    }
    if (!isBillingApi(account.providerId)) return {};
    let apiKey = this.secrets.get(account.id);
    if (!apiKey) {
      const row = this.store.db.prepare('SELECT credential FROM account_connections WHERE id=?').get(account.id);
      if (typeof row?.credential === 'string') {
        apiKey = await changeSecret(row.credential, true);
        this.secrets.set(account.id, apiKey);
      }
    }
    if (!apiKey) throw new StudioError('MODEL_AUTH', '这个 API 连接需要重新提供密钥。');
    return { apiKey, ...account.apiConfig };
  }

  hasApiCredential(account: Account): boolean {
    return isBillingApi(account.providerId) && (this.secrets.has(account.id) || !!this.store.db.prepare(
      "SELECT 1 FROM account_connections WHERE id=? AND length(trim(credential))>0").get(account.id));
  }

  async codexLoginMatch(account: Account): Promise<ReturnType<typeof compareLoginEmail> | 'missing' | 'unknown'> {
    if (account.providerId !== 'codex') throw new StudioError('INVALID_PROVIDER', '请选择 Codex 连接。');
    try {
      const profile = await codexIdentity(this.home(account.id));
      return profile.apiKeyOnly ? 'mismatch' : compareLoginEmail(account, profile.email);
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unknown';
    }
  }

  async codexSessionHomes(account: Account) {
    const home = this.home(account.id);
    const envHome = !this.services.codexLocalHomes && process.env.CODEX_HOME;
    const homes = [...new Set([home, ...this.localCodexCandidateHomes(), ...(envHome ? [envHome] : [])].map(dir => resolve(dir)))];
    const identity = async (dir: string) => (await codexIdentity(dir).catch(() => null))?.key;
    const selected = await identity(home);
    if (!selected) return [home];
    const matches = await Promise.all(homes.slice(1).map(async dir => await identity(dir) === selected ? dir : null));
    return [home, ...matches.filter((dir): dir is string => dir !== null)];
  }

  async connect(input: Record<string, unknown>) {
    const provider = input.providerId;
    if (provider !== 'ollama' && !isExternalProvider(provider)) throw new StudioError('INVALID_PROVIDER', '请选择实际供应商。');
    const shared = provider === 'antigravity' || provider === 'grok-build';
    if (shared && this.list().some(account => account.providerId === provider && account.status !== 'disconnected')) {
      throw new StudioError('SHARED_LOGIN', '此客户端使用当前 Windows 用户的共享官方登录，请从现有连接刷新或重新授权。');
    }
    if (isHarnessProvider(provider) && this.list().some(account => account.providerId === provider && account.status !== 'disconnected')) {
      throw new StudioError('SHARED_LOGIN', '此 Harness 使用 MESH-Probe 隔离环境内的官方登录，请从现有连接刷新。');
    }
    const id = randomUUID();
    const port = input.port == null || input.port === '' ? 11434 : Number(input.port);
    if (provider === 'ollama' && (!Number.isInteger(port) || port < 1 || port > 65535)) throw new StudioError('INVALID_PORT', '请输入有效的本机端口。');
    const userNote = string(input.userNote, 120);
    const account: Account = {
      id, providerId: provider, alias: requiredText(input.alias as string, '账号简称', 60),
      ownerName: string(input.ownerName, 80), maskedEmail: maskedEmail(string(input.email, 254)),
      googleAvatarUrl: null, status: 'reauth_needed', billingType: provider === 'ollama' ? 'local' : isBillingApi(provider) ? apiBillingType(provider, input.billingType) : provider === 'deepseek-harness' ? 'payg' : 'subscription',
      quotaPoolId: shared ? `${provider}:windows-user` : provider === 'ollama' ? `ollama:${port}`
        : isHarnessProvider(provider) ? harnessQuotaPool(provider) : `${provider}:pending`,
      models: [], unavailableModels: [], ...(userNote ? { userNote } : {}), ...(provider === 'ollama' ? { port } : {}),
      ...(isBillingApi(provider) ? { apiConfig: apiConnection(provider, input) } : {}),
    };
    if (provider === 'codex') {
      await (this.services.openLogin ?? openCodexAccountLogin)(this.home(id), () => { void this.refresh(id).catch(() => {}); });
      return this.save({ ...account, authNote: '在官方页面完成授权后，点击刷新模型。' });
    }
    return this.refreshAccount(account, input.key);
  }

  async reauth(id: string, key?: unknown) {
    const account = this.get(id);
    if (id === primaryBuiltin.id) return account;
    if (account.providerId === 'codex') {
      await (this.services.openLogin ?? openCodexAccountLogin)(this.home(id), () => { void this.refresh(id).catch(() => {}); });
      return this.save({ ...account, status: 'reauth_needed', authNote: '在官方页面完成授权后，点击刷新模型。' });
    }
    const keyChanged = typeof key === 'string' && isBillingApi(account.providerId)
      && apiQuotaPool(account.providerId, key, account.apiConfig?.baseUrl) !== account.quotaPoolId;
    return this.refreshAccount(keyChanged ? { ...account, billingType: 'payg' } : account, key);
  }

  disconnect(id: string) {
    const account = this.get(id);
    if (id === primaryBuiltin.id) throw new StudioError('IMMUTABLE_ACCOUNT', '内置模型无需断开。');
    this.secrets.delete(id);
    return this.save({ ...account, status: 'disconnected', authNote: '已断开此平台连接。' }, null);
  }

  updateProfile(id: string, input: Record<string, unknown>) {
    const account = this.get(id);
    if (id === primaryBuiltin.id) throw new StudioError('IMMUTABLE_ACCOUNT', '内置模拟账号不支持修改备注。');
    const alias = input.alias === undefined ? account.alias : requiredText(input.alias as string, '账号简称', 60);
    const ownerName = input.ownerName === undefined ? account.ownerName : string(input.ownerName, 80);
    const rawEmail = input.maskedEmail === undefined ? undefined : string(input.maskedEmail, 120);
    const nextEmail = rawEmail === undefined
      ? account.maskedEmail
      : (rawEmail.includes('@') && !rawEmail.includes('***') ? maskedEmail(rawEmail) : rawEmail);
    const userNote = input.userNote === undefined ? account.userNote : string(input.userNote, 120);
    const billingType = isBillingApi(account.providerId) && input.billingType !== undefined
      ? apiBillingType(account.providerId, input.billingType) : account.billingType;
    return this.save({
      ...account,
      alias,
      ownerName,
      maskedEmail: nextEmail,
      billingType,
      userNote: userNote || undefined,
    });
  }

  async refresh(id: string) {
    const account = this.get(id);
    if (id === primaryBuiltin.id) return account;
    if (account.status === 'disconnected') throw new StudioError('MODEL_AUTH', '请先重新授权。');
    return this.refreshAccount(account);
  }

  private async refreshAccount(account: Account, inputKey?: unknown) {
    try {
      if (inputKey !== undefined && (!isBillingApi(account.providerId) || typeof inputKey !== 'string' || !/^[\x21-\x7E]{8,1000}$/.test(inputKey))) {
        throw new StudioError('INVALID_INPUT', '请输入有效的 API 密钥。');
      }
      const execution = typeof inputKey === 'string' ? { apiKey: inputKey, ...account.apiConfig } : await this.execution(account);
      const found = account.providerId === 'ollama'
        ? { method: '本机 Ollama', models: await ollamaCatalog(account.port ?? 11434) }
        : await (this.services.discover ?? discoverAccountModels)(account.providerId as Exclude<Provider, 'ollama' | 'mock'>, execution);
      const credential = typeof inputKey === 'string' ? await changeSecret(inputKey) : undefined;
      if (typeof inputKey === 'string') this.secrets.set(account.id, inputKey);
      const identity = 'email' in found ? found.email : undefined;
      const pool = identity ? `${account.providerId}:${hash(identity.toLowerCase())}`
        : execution.apiKey ? apiQuotaPool(account.providerId, execution.apiKey, execution.baseUrl) : account.quotaPoolId;
      const models = found.models.map(model => ({ ...model, efforts: model.efforts?.length ? model.efforts : ['default'] }));
      return this.save({
        ...account, quotaPoolId: pool, status: 'connected', authNote: found.method,
        maskedEmail: identity ? maskedEmail(identity) : account.maskedEmail,
        models: models.filter(model => !account.unavailableModels.includes(model.id)),
      }, credential);
    } catch (err) {
      if (err instanceof StudioError && ['MODEL_AUTH','MODEL_NOT_FOUND'].includes(err.code) &&
          this.store.db.prepare('SELECT 1 FROM account_connections WHERE id=?').get(account.id) && inputKey === undefined) {
        this.save({ ...account, status: 'reauth_needed', authNote: err.message });
      }
      throw err;
    }
  }

  async quota(account: Account, model?: string, refresh = false): Promise<ProviderQuota | null> {
    if (account.status !== 'connected' || (account.providerId !== 'codex' && account.providerId !== 'antigravity')) return null;
    return (this.services.quota ?? providerQuota)(account.providerId, {
      refresh, model, codexHome: account.providerId === 'codex' ? this.home(account.id) : undefined,
    });
  }

  validate(raw: unknown): AccountBinding {
    const value = raw as Partial<AccountBinding> | null;
    if (!value || typeof value.accountId !== 'string' || typeof value.modelId !== 'string') throw new StudioError('MODEL_NOT_FOUND', '请先选择账号及可用模型。');
    const account = this.get(value.accountId);
    const model = account.models.find(item => item.id === value.modelId);
    if (account.status !== 'connected' || !model || (value.providerId && value.providerId !== account.providerId)) {
      throw new StudioError('MODEL_UNAVAILABLE', '当前账号或模型不可用，请更换或重新授权。');
    }
    const effort = value.effort || (model.efforts?.includes('medium') ? 'medium' : 'default');
    if (!(model.efforts ?? ['default']).includes(effort)) throw new StudioError('INVALID_EFFORT', '请选择此账号模型支持的推理强度。');
    return { providerId: account.providerId, accountId: account.id, modelId: model.id, effort };
  }

  validateBackup(primary: AccountBinding, raw: unknown): BackupBinding | null {
    if (raw == null) return null;
    const backup = this.validate(raw);
    const requested = raw as Partial<BackupBinding>;
    const account = this.get(backup.accountId);
    if (account.id === primary.accountId || account.quotaPoolId === this.get(primary.accountId).quotaPoolId) {
      throw new StudioError('SAME_QUOTA_POOL', '请选择有独立额度的备用连接。');
    }
    const autoSwitchOnQuota = requested.autoSwitchOnQuota === true;
    if (autoSwitchOnQuota && backup.providerId === primary.providerId && account.billingType === this.get(primary.accountId).billingType) {
      throw new StudioError('SHARED_PROVIDER_LIMIT', '自动接力请选择另一家 AI 或官方独立计费渠道。');
    }
    const limit = requested.costLimitUsd;
    if (account.billingType === 'payg' && (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0 || limit > 10000)) {
      throw new StudioError('INVALID_COST_LIMIT', '按量备用连接必须设置本轮费用上限。');
    }
    return { ...backup, autoSwitchOnQuota, costLimitUsd: account.billingType === 'payg' ? limit! : null };
  }

  validateBackups(primary: AccountBinding, rawBackups: unknown, rawSingle?: unknown): BackupBinding[] {
    const items = Array.isArray(rawBackups) ? rawBackups : (rawSingle != null ? [rawSingle] : []);
    const result: BackupBinding[] = [];
    const usedAccounts = new Set<string>([primary.accountId]);
    const usedPools = new Set<string>([this.get(primary.accountId).quotaPoolId]);
    for (const raw of items) {
      if (raw == null) continue;
      const valid = this.validateBackup(primary, raw);
      if (!valid) continue;
      const acct = this.get(valid.accountId);
      if (usedAccounts.has(acct.id) || usedPools.has(acct.quotaPoolId)) {
        throw new StudioError('DUPLICATE_BACKUP', '请不要重复添加同一账号或共用额度池的备用连接。');
      }
      usedAccounts.add(acct.id);
      usedPools.add(acct.quotaPoolId);
      result.push(valid);
    }
    return result;
  }

  bind(memberId: string, primary: AccountBinding, backup: BackupBinding | null, backups?: BackupBinding[]) {
    const list = Array.isArray(backups) ? backups : (backup ? [backup] : []);
    const first = list[0] ?? null;
    this.store.db.prepare('INSERT INTO account_member_bindings(member_id,primary_json,backup_json,backups_json) VALUES (?,?,?,?) ON CONFLICT(member_id) DO UPDATE SET primary_json=excluded.primary_json,backup_json=excluded.backup_json,backups_json=excluded.backups_json')
      .run(memberId, JSON.stringify(primary), first ? JSON.stringify(first) : null, list.length ? JSON.stringify(list) : null);
  }

  unbind(memberId: string) {
    this.store.db.prepare('DELETE FROM account_member_bindings WHERE member_id=?').run(memberId);
  }

  binding(memberId: string): { primary: AccountBinding; backup: BackupBinding | null; backups: BackupBinding[] } | null {
    const row = this.store.db.prepare('SELECT primary_json,backup_json,backups_json FROM account_member_bindings WHERE member_id=?').get(memberId);
    if (!row) return null;
    const primary = JSON.parse(String(row.primary_json)) as AccountBinding;
    const backup = row.backup_json == null ? null : JSON.parse(String(row.backup_json)) as BackupBinding;
    const backups = row.backups_json != null
      ? (JSON.parse(String(row.backups_json)) as BackupBinding[])
      : (backup ? [backup] : []);
    return { primary, backup: backups[0] ?? null, backups };
  }

  markModelUnavailable(binding: AccountBinding) {
    if (binding.accountId === primaryBuiltin.id) return;
    const account = this.get(binding.accountId);
    this.save({ ...account, models: account.models.filter(model => model.id !== binding.modelId),
      unavailableModels: [...new Set([...account.unavailableModels, binding.modelId])] });
  }

  setGoogleIdentity(id: string, profile: { name: unknown; email: unknown; avatar: string | null }) {
    const account = this.get(id);
    if (account.status === 'disconnected' || account.id === primaryBuiltin.id) {
      throw new StudioError('ACCOUNT_NOT_FOUND', '此连接已断开。');
    }
    return this.save({ ...account, ownerName: string(profile.name, 80) || account.ownerName,
      maskedEmail: account.maskedEmail || maskedEmail(string(profile.email, 254)), googleAvatarUrl: profile.avatar });
  }

  private localCodexCandidateHomes(): string[] {
    if (this.services.codexLocalHomes) return this.services.codexLocalHomes();
    const dirs: string[] = [];
    if (this.root) dirs.push(join(this.root, 'codex-home'));
    dirs.push(join(homedir(), '.codex'));
    return [...new Set(dirs)].filter(dir => existsSync(join(dir, 'auth.json')));
  }

  private async copyCodexAuth(sourceDir: string, targetDir: string) {
    await mkdir(targetDir, { recursive: true });
    await copyFile(join(sourceDir, 'auth.json'), join(targetDir, 'auth.json'));
    const cacheFile = join(sourceDir, 'models_cache.json');
    if (existsSync(cacheFile)) {
      await copyFile(cacheFile, join(targetDir, 'models_cache.json')).catch(() => {});
    }
  }

  private async copyClaudeAuth(sourceDir: string, targetDir: string) {
    await mkdir(targetDir, { recursive: true });
    for (const name of ['.credentials.json', 'credentials.json']) {
      const src = join(sourceDir, name);
      if (existsSync(src)) {
        await copyFile(src, join(targetDir, name)).catch(() => {});
        break;
      }
    }
  }

  private pruneLoginSessions() {
    const cutoff = Date.now() - 10 * 60_000;
    for (const [id, session] of this.loginSessions.entries()) {
      if (session.status !== 'pending' && session.createdAt < cutoff) {
        this.loginSessions.delete(id);
      }
    }
  }

  private sessionView(session: LoginSession): LoginSessionView {
    return {
      sessionId: session.sessionId,
      providerId: session.providerId,
      status: session.status,
      authUrl: session.handle?.getAuthUrl() ?? null,
      browserOpenError: session.handle?.browserResult?.()?.error,
      needsCode: Boolean(session.handle?.needsCode?.()),
      ...(session.isReauth ? { isReauth: true } : {}),
      message: session.message,
      ...(session.account ? { account: session.account } : {}),
      ...(session.error ? { error: session.error } : {}),
    };
  }

  private defaultAliasFor(provider: Provider, email?: string) {
    const base = defaultProviderAlias[provider] ?? provider;
    const existing = this.list().filter(a => a.providerId === provider && a.status !== 'disconnected');
    if (!existing.length) return base;
    if (email && email.includes('@')) {
      const prefix = email.slice(0, email.indexOf('@')).slice(0, 16);
      if (prefix) return `${base} · ${prefix}`;
    }
    return `${base} #${existing.length + 1}`;
  }

  private async importLocalCodex(options?: { includeDisconnected?: boolean; allowExistingDuplicate?: boolean }): Promise<Account[]> {
    const imported: Account[] = [];
    if (!this.root) return imported;
    const discover = this.services.discover ?? discoverAccountModels;
    const candidates = this.localCodexCandidateHomes();
    for (const sourceDir of candidates) {
      try {
        const found = await discover('codex', { codexHome: sourceDir });
        if (!found.models.length) continue;
        const identity = 'email' in found ? found.email : undefined;
        const pool = identity ? `codex:${hash(identity.toLowerCase())}` : `codex:local:${hash(sourceDir.toLowerCase())}`;
        const masked = identity ? maskedEmail(identity) : '';
        const models = found.models.map(m => ({ ...m, efforts: m.efforts?.length ? m.efforts : ['default'] }));
        const current = this.list();
        const existingPool = current.find(a => a.providerId === 'codex' && a.quotaPoolId === pool);
        if (existingPool) {
          if (existingPool.status === 'disconnected' && !options?.includeDisconnected) continue;
          const targetDir = this.home(existingPool.id);
          await this.copyCodexAuth(sourceDir, targetDir);
          const updated = this.save({
            ...existingPool,
            status: 'connected',
            maskedEmail: masked || existingPool.maskedEmail,
            models: models.filter(m => !existingPool.unavailableModels.includes(m.id)),
            authNote: found.method,
          });
          if (options?.allowExistingDuplicate || existingPool.status !== 'connected') imported.push(updated);
          continue;
        }
        // 如果存在用户刚建但尚未完成授权的空 Codex 账号且邮箱匹配或留空，直接承接并激活
        const pendingMatch = current.find(a =>
          a.providerId === 'codex' &&
          a.status === 'reauth_needed' &&
          a.quotaPoolId === 'codex:pending' &&
          !existsSync(join(this.home(a.id), 'auth.json')) &&
          (!a.maskedEmail || !masked || a.maskedEmail.toLowerCase() === masked.toLowerCase())
        );
        const targetId = pendingMatch ? pendingMatch.id : randomUUID();
        await this.copyCodexAuth(sourceDir, this.home(targetId));
        const account: Account = pendingMatch
          ? {
            ...pendingMatch,
            status: 'connected',
            quotaPoolId: pool,
            maskedEmail: masked || pendingMatch.maskedEmail,
            ownerName: pendingMatch.ownerName || defaultOwnerFromEmail(identity, 'Codex'),
            models: models.filter(m => !pendingMatch.unavailableModels.includes(m.id)),
            authNote: '已自动导入本机 Codex 登录',
          }
          : {
            id: targetId,
            providerId: 'codex',
            alias: this.defaultAliasFor('codex', identity),
            ownerName: defaultOwnerFromEmail(identity, 'Codex'),
            maskedEmail: masked,
            googleAvatarUrl: null,
            status: 'connected',
            billingType: 'subscription',
            quotaPoolId: pool,
            models,
            unavailableModels: [],
            authNote: '已自动导入本机 Codex 登录',
          };
        imported.push(this.save(account));
      } catch {}
    }
    return imported;
  }

  backfillLegacyBindings() {
    const connected = this.list().filter(a => a.status === 'connected' && a.models.length > 0);
    if (!connected.length) return 0;
    const rows = this.store.db.prepare(`
      SELECT m.id AS member_id, m.effort AS member_effort, mo.provider AS provider, mo.model AS model_id
      FROM members m
      JOIN models mo ON mo.id = m.model_id
      LEFT JOIN account_member_bindings b ON b.member_id = m.id
      WHERE b.member_id IS NULL
    `).all() as Array<{ member_id: string; member_effort: string | null; provider: Provider; model_id: string }>;
    let count = 0;
    for (const row of rows) {
      const account = connected.find(a => a.providerId === row.provider);
      if (!account) continue;
      const model = account.models.find(item => item.id === row.model_id) ?? account.models[0];
      if (!model) continue;
      const efforts = model.efforts?.length ? model.efforts : ['default'];
      const effort = row.member_effort && efforts.includes(row.member_effort)
        ? row.member_effort
        : (efforts.includes('medium') ? 'medium' : efforts[0]);
      const primary: AccountBinding = {
        providerId: account.providerId,
        accountId: account.id,
        modelId: model.id,
        effort,
      };
      this.store.db.prepare('INSERT OR IGNORE INTO account_member_bindings(member_id,primary_json,backup_json,backups_json) VALUES (?,?,NULL,NULL)')
        .run(row.member_id, JSON.stringify(primary));
      count += 1;
    }
    return count;
  }

  async autoDetect(options?: { includeDisconnected?: boolean }): Promise<{ detected: Account[]; accounts: Account[] }> {
    if (this.detecting) return this.detecting;
    const run = (async () => {
      const detected: Account[] = [];
      const includeDisconnected = Boolean(options?.includeDisconnected);
      const discover = this.services.discover ?? discoverAccountModels;
      const scanOllama = this.services.ollamaCatalog ?? ollamaCatalog;
      const checkGrok = this.services.grokAvailability ?? grokBuildAvailability;

      const codexImported = await this.importLocalCodex({ includeDisconnected });
      detected.push(...codexImported);

      const sharedProviders: Array<'antigravity' | 'claude-code' | 'grok-build'> = ['antigravity', 'claude-code', 'grok-build'];
      await Promise.allSettled(sharedProviders.map(async provider => {
        const existing = this.list().find(a => a.providerId === provider);
        if (existing) {
          if (existing.status === 'connected') return;
          if (existing.status === 'disconnected' && !includeDisconnected) return;
        }
        if (provider === 'grok-build') {
          const availability = await checkGrok().catch(() => null);
          if (!availability?.installed || !availability.loggedIn) return;
        }
        const found = await discover(provider, {});
        if (!found.models.length) return;
        const identity = 'email' in found ? found.email : undefined;
        const models = found.models.map(m => ({ ...m, efforts: m.efforts?.length ? m.efforts : ['default'] }));
        const saved = this.save(existing ? {
          ...existing,
          status: 'connected',
          maskedEmail: identity ? maskedEmail(identity) : existing.maskedEmail,
          models: models.filter(m => !existing.unavailableModels.includes(m.id)),
          authNote: found.method,
        } : {
          id: randomUUID(),
          providerId: provider,
          alias: this.defaultAliasFor(provider, identity),
          ownerName: defaultOwnerFromEmail(identity, defaultProviderAlias[provider] ?? provider),
          maskedEmail: identity ? maskedEmail(identity) : '',
          googleAvatarUrl: null,
          status: 'connected',
          billingType: 'subscription',
          quotaPoolId: `${provider}:windows-user`,
          models,
          unavailableModels: [],
          authNote: found.method,
        });
        detected.push(saved);
      }));

      // 检测默认端口 11434 的本机 Ollama
      try {
        const existingOllama = this.list().find(a => a.providerId === 'ollama' && (a.port ?? 11434) === 11434);
        if (!existingOllama || (existingOllama.status === 'disconnected' && includeDisconnected)) {
          const models = await scanOllama(11434);
          if (models.length > 0) {
            const saved = this.save(existingOllama ? {
              ...existingOllama,
              status: 'connected',
              models,
              authNote: '本机 Ollama',
            } : {
              id: randomUUID(),
              providerId: 'ollama',
              alias: '本机 Ollama',
              ownerName: '本机',
              maskedEmail: '',
              googleAvatarUrl: null,
              status: 'connected',
              billingType: 'local',
              quotaPoolId: 'ollama:11434',
              models,
              unavailableModels: [],
              authNote: '本机 Ollama',
              port: 11434,
            });
            detected.push(saved);
          }
        }
      } catch {}

      this.backfillLegacyBindings();
      return { detected, accounts: this.list() };
    })();
    this.detecting = run;
    try { return await run; }
    finally { this.detecting = null; }
  }

  async startLogin(input: Record<string, unknown>): Promise<LoginSessionView> {
    this.pruneLoginSessions();
    const targetAccount = typeof input.accountId === 'string' && input.accountId.trim()
      ? this.get(input.accountId.trim())
      : null;
    if (targetAccount?.id === primaryBuiltin.id) {
      throw new StudioError('IMMUTABLE_ACCOUNT', '内置模拟账号无需重新授权。');
    }
    const provider = targetAccount ? targetAccount.providerId : input.providerId;
    if (provider !== 'ollama' && !isExternalProvider(provider)) {
      throw new StudioError('INVALID_PROVIDER', '请选择要连接的 AI 平台。');
    }
    const isReauth = Boolean(targetAccount);
    const discover = this.services.discover ?? discoverAccountModels;
    const scanOllama = this.services.ollamaCatalog ?? ollamaCatalog;
    const startCli = this.services.startCliLogin ?? startCliLoginSession;
    const sessionId = randomUUID();

    // 发起新登录前，自动取消同一平台的旧挂起登录，避免 Codex 1455 端口自冲突
    for (const old of this.loginSessions.values()) {
      if (old.status === 'pending' && old.providerId === provider) {
        await this.cancelLoginSession(old.sessionId).catch(() => {});
      }
    }

    // 1. 按量 API 密钥接入（一步验证密钥并返回进入命名设定 / 原地更新）
    if (isBillingApi(provider)) {
      const key = input.key;
      if (typeof key !== 'string' || !/^[\x21-\x7E]{8,1000}$/.test(key.trim())) {
        throw new StudioError('INVALID_INPUT', '请输入有效的 API 密钥。');
      }
      const trimmedKey = key.trim();
      const config = apiConnection(provider, input, targetAccount?.apiConfig);
      const quotaPoolId = apiQuotaPool(provider, trimmedKey, config.baseUrl);
      const previousBilling = targetAccount?.quotaPoolId === quotaPoolId ? targetAccount.billingType : undefined;
      const billingType = apiBillingType(provider, input.billingType ?? previousBilling);
      const found = await discover(provider, { apiKey: trimmedKey, ...config });
      const vendor = config.preset ? compatiblePresets[config.preset].name : externalClients[provider].name;
      const encrypted = await changeSecret(trimmedKey);
      const id = targetAccount ? targetAccount.id : randomUUID();
      this.secrets.set(id, trimmedKey);
      const models = found.models.map(m => ({ ...m, efforts: m.efforts?.length ? m.efforts : ['default'] }));
      const account = this.save(targetAccount ? {
        ...targetAccount,
        apiConfig: config,
        status: 'connected',
        quotaPoolId,
        billingType,
        models: models.filter(m => !targetAccount.unavailableModels.includes(m.id)),
        authNote: found.method,
      } : {
        id,
        providerId: provider,
        alias: this.defaultAliasFor(provider),
        ownerName: vendor,
        maskedEmail: '',
        googleAvatarUrl: null,
        status: 'connected',
        billingType,
        apiConfig: config,
        quotaPoolId,
        models,
        unavailableModels: [],
        authNote: found.method,
      }, encrypted);
      this.backfillLegacyBindings();
      const session: LoginSession = {
        sessionId, providerId: provider, status: 'completed', isReauth,
        message: `已连接 ${vendor}，模型 ${models.length} 个。`,
        account, createdAt: Date.now(),
      };
      this.loginSessions.set(sessionId, session);
      return this.sessionView(session);
    }

    // 2. 本地 Ollama 扫描接入
    if (provider === 'ollama') {
      const port = input.port == null || input.port === '' ? (targetAccount?.port ?? 11434) : Number(input.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new StudioError('INVALID_PORT', '请输入有效的本机端口。');
      }
      const models = await scanOllama(port);
      if (!models.length) throw new StudioError('MODEL_OFFLINE', `端口 ${port} 的 Ollama 暂未发现已下载的本地模型。`);
      const existing = targetAccount ?? this.list().find(a => a.providerId === 'ollama' && (a.port ?? 11434) === port);
      const account = this.save(existing ? {
        ...existing,
        port,
        status: 'connected',
        models,
        authNote: '本机 Ollama',
      } : {
        id: randomUUID(),
        providerId: 'ollama',
        alias: port === 11434 ? '本机 Ollama' : `本机 Ollama (${port})`,
        ownerName: '本机',
        maskedEmail: `127.0.0.1:${port}`,
        googleAvatarUrl: null,
        status: 'connected',
        billingType: 'local',
        quotaPoolId: `ollama:${port}`,
        models,
        unavailableModels: [],
        authNote: '本机 Ollama',
        port,
      });
      this.backfillLegacyBindings();
      const session: LoginSession = {
        sessionId, providerId: 'ollama', status: 'completed', isReauth,
        message: `已连接本机 Ollama（端口 ${port}），发现 ${models.length} 个模型。`,
        account, createdAt: Date.now(),
      };
      this.loginSessions.set(sessionId, session);
      return this.sessionView(session);
    }

    // 3. Codex：支持导入本机已登录 或 发起全新/原地独立账号浏览器 OAuth 登录（不依赖桌面端登录）
    if (provider === 'codex') {
      if (input.importLocal === true && !targetAccount) {
        const imported = await this.importLocalCodex({ includeDisconnected: true, allowExistingDuplicate: true });
        const picked = imported[0];
        if (!picked) {
          throw new StudioError('MODEL_AUTH', '未在本机找到可用的 Codex 已登录凭据，请点击直接登录新账号。');
        }
        this.backfillLegacyBindings();
        const session: LoginSession = {
          sessionId, providerId: 'codex', status: 'completed',
          message: '已导入本机 Codex 登录并读取可用模型。',
          account: picked, createdAt: Date.now(),
        };
        this.loginSessions.set(sessionId, session);
        return this.sessionView(session);
      }

      const workId = targetAccount ? targetAccount.id : randomUUID();
      const codexHome = this.home(workId);
      const handle = await startCli('codex', codexHome);
      const session: LoginSession = {
        sessionId,
        providerId: 'codex',
        status: 'pending',
        isReauth,
        message: isReauth
          ? `已为「${targetAccount!.alias}」发起 OpenAI 浏览器授权，登录你的邮箱账号后将自动完成。`
          : '已发起 OpenAI 浏览器官方登录（无需桌面端先登录），在浏览器登录你的邮箱账号后将自动返回。',
        handle,
        ...(targetAccount ? { targetAccountId: targetAccount.id } : { tempAccountId: workId }),
        createdAt: Date.now(),
      };
      this.loginSessions.set(sessionId, session);

      void handle.done.then(async () => {
        if (session.status !== 'pending') return;
        const found = await discover('codex', { codexHome });
        const identity = 'email' in found ? found.email : undefined;
        const pool = identity ? `codex:${hash(identity.toLowerCase())}` : `codex:${workId}`;
        const masked = identity ? maskedEmail(identity) : '';
        const models = found.models.map(m => ({ ...m, efforts: m.efforts?.length ? m.efforts : ['default'] }));
        let saved: Account;
        if (targetAccount) {
          saved = this.save({
            ...targetAccount,
            status: 'connected',
            quotaPoolId: pool,
            maskedEmail: masked || targetAccount.maskedEmail,
            ownerName: targetAccount.ownerName || defaultOwnerFromEmail(identity, 'Codex'),
            models: models.filter(m => !targetAccount.unavailableModels.includes(m.id)),
            authNote: found.method,
          });
        } else {
          const existingSame = this.list().find(a => a.providerId === 'codex' && a.quotaPoolId === pool);
          if (existingSame) {
            await this.copyCodexAuth(codexHome, this.home(existingSame.id));
            await rm(dirname(codexHome), { recursive: true, force: true }).catch(() => {});
            saved = this.save({
              ...existingSame,
              status: 'connected',
              maskedEmail: masked || existingSame.maskedEmail,
              models: models.filter(m => !existingSame.unavailableModels.includes(m.id)),
              authNote: found.method,
            });
          } else {
            saved = this.save({
              id: workId,
              providerId: 'codex',
              alias: this.defaultAliasFor('codex', identity),
              ownerName: defaultOwnerFromEmail(identity, 'Codex'),
              maskedEmail: masked,
              googleAvatarUrl: null,
              status: 'connected',
              billingType: 'subscription',
              quotaPoolId: pool,
              models,
              unavailableModels: [],
              authNote: found.method,
            });
          }
        }
        this.backfillLegacyBindings();
        session.status = 'completed';
        session.account = saved;
        session.message = 'Codex 浏览器授权成功，已读取账号信息与模型清单。';
      }).catch(err => {
        if (session.status !== 'pending') return;
        if (!targetAccount) void rm(dirname(codexHome), { recursive: true, force: true }).catch(() => {});
        session.status = 'failed';
        session.error = err instanceof StudioError ? err.message : 'Codex 登录未完成，请重试。';
        session.message = session.error;
      });
      return this.sessionView(session);
    }

    // 3b. Claude Code：每个账号一个独立 CLAUDE_CONFIG_DIR，官方 claude auth login（浏览器授权，复用已登录会话一键通过，无需密码）。
    if (provider === 'claude-code') {
      const workId = targetAccount ? targetAccount.id : randomUUID();
      const claudeHome = this.home(workId, 'claude-code');
      const handle = await startCli('claude-code', claudeHome);
      const session: LoginSession = {
        sessionId, providerId: 'claude-code', status: 'pending', isReauth,
        message: isReauth
          ? `已为「${targetAccount!.alias}」发起 Claude 官方登录，在浏览器完成授权后将自动返回。`
          : '已发起 Claude Code 浏览器官方登录（复用已登录会话即可一键授权，无需密码），完成后自动返回。',
        handle,
        ...(targetAccount ? { targetAccountId: targetAccount.id } : { tempAccountId: workId }),
        createdAt: Date.now(),
      };
      this.loginSessions.set(sessionId, session);
      void handle.done.then(async () => {
        if (session.status !== 'pending') return;
        const found = await discover('claude-code', { claudeHome });
        const identity = 'email' in found ? found.email : undefined;
        const pool = identity ? `claude-code:${hash(identity.toLowerCase())}` : `claude-code:${workId}`;
        const masked = identity ? maskedEmail(identity) : '';
        const models = found.models.map(m => ({ ...m, efforts: m.efforts?.length ? m.efforts : ['default'] }));
        let saved: Account;
        if (targetAccount) {
          saved = this.save({
            ...targetAccount,
            status: 'connected',
            quotaPoolId: pool,
            maskedEmail: masked || targetAccount.maskedEmail,
            ownerName: targetAccount.ownerName || defaultOwnerFromEmail(identity, 'Claude Code'),
            models: models.filter(m => !targetAccount.unavailableModels.includes(m.id)),
            authNote: found.method,
          });
        } else {
          const existingSame = this.list().find(a => a.providerId === 'claude-code' && a.quotaPoolId === pool);
          if (existingSame) {
            await this.copyClaudeAuth(claudeHome, this.home(existingSame.id, 'claude-code'));
            await rm(dirname(claudeHome), { recursive: true, force: true }).catch(() => {});
            saved = this.save({
              ...existingSame,
              status: 'connected',
              maskedEmail: masked || existingSame.maskedEmail,
              models: models.filter(m => !existingSame.unavailableModels.includes(m.id)),
              authNote: found.method,
            });
          } else {
            saved = this.save({
              id: workId,
              providerId: 'claude-code',
              alias: this.defaultAliasFor('claude-code', identity),
              ownerName: defaultOwnerFromEmail(identity, 'Claude Code'),
              maskedEmail: masked,
              googleAvatarUrl: null,
              status: 'connected',
              billingType: 'subscription',
              quotaPoolId: pool,
              models,
              unavailableModels: [],
              authNote: found.method,
            });
          }
        }
        this.backfillLegacyBindings();
        session.status = 'completed';
        session.account = saved;
        session.message = 'Claude Code 授权成功，已读取账号信息与模型清单。';
      }).catch(err => {
        if (session.status !== 'pending') return;
        if (!targetAccount) void rm(dirname(claudeHome), { recursive: true, force: true }).catch(() => {});
        session.status = 'failed';
        session.error = err instanceof StudioError ? err.message : 'Claude Code 登录未完成，请重试。';
        session.message = session.error;
      });
      return this.sessionView(session);
    }

    // 4. ACP Harness（DeepSeek Harness / MiniMax Code）：登录在 MESH-Probe 隔离发行版内完成，MESH 不在宿主机启动登录，
    // 也不读取或复制宿主凭据。这里只读取隔离运行时经 ACP 公布的模型目录；不可用时直接报出原因，不保存“已连接”。
    if (isHarnessProvider(provider)) {
      const found = await discover(provider, {});
      const models = found.models.map(m => ({ ...m, efforts: ['default'] }));
      const existing = targetAccount ?? this.list().find(a => a.providerId === provider);
      const account = this.save(existing ? {
        ...existing, status: 'connected', authNote: found.method,
        models: models.filter(m => !existing.unavailableModels.includes(m.id)),
      } : {
        id: randomUUID(), providerId: provider, alias: this.defaultAliasFor(provider),
        ownerName: 'MESH-Probe', maskedEmail: '', googleAvatarUrl: null, status: 'connected',
        billingType: provider === 'deepseek-harness' ? 'payg' : 'subscription', quotaPoolId: harnessQuotaPool(provider), models, unavailableModels: [], authNote: found.method,
      });
      this.backfillLegacyBindings();
      const session: LoginSession = {
        sessionId, providerId: provider, status: 'completed', isReauth,
        message: `已从 MESH-Probe 隔离运行时读取 ${externalClients[provider].name} 的模型目录，共 ${models.length} 个。`,
        account, createdAt: Date.now(),
      };
      this.loginSessions.set(sessionId, session);
      return this.sessionView(session);
    }

    // 5. Antigravity / Claude Code
    const existingShared = targetAccount ?? this.list().find(a => a.providerId === provider);
    // 非重新授权时，先检查是否已登录；Claude Code 重新授权时直接发起新的浏览器 OAuth 流程
    const skipPrecheck = isReauth && provider === 'claude-code';
    if (!skipPrecheck) {
      try {
        const found = await discover(provider, {});
        if (found.models.length > 0) {
          const identity = 'email' in found ? found.email : undefined;
          const models = found.models.map(m => ({ ...m, efforts: m.efforts?.length ? m.efforts : ['default'] }));
          const saved = this.save(existingShared ? {
            ...existingShared,
            status: 'connected',
            maskedEmail: identity ? maskedEmail(identity) : existingShared.maskedEmail,
            models: models.filter(m => !existingShared.unavailableModels.includes(m.id)),
            authNote: found.method,
          } : {
            id: randomUUID(),
            providerId: provider,
            alias: this.defaultAliasFor(provider, identity),
            ownerName: defaultOwnerFromEmail(identity, defaultProviderAlias[provider] ?? provider),
            maskedEmail: identity ? maskedEmail(identity) : '',
            googleAvatarUrl: null,
            status: 'connected',
            billingType: 'subscription',
            quotaPoolId: `${provider}:windows-user`,
            models,
            unavailableModels: [],
            authNote: found.method,
          });
          this.backfillLegacyBindings();
          const session: LoginSession = {
            sessionId, providerId: provider, status: 'completed', isReauth,
            message: `已检测到 ${externalClients[provider].name} 官方登录，加载 ${models.length} 个模型。`,
            account: saved, createdAt: Date.now(),
          };
          this.loginSessions.set(sessionId, session);
          return this.sessionView(session);
        }
      } catch (err) {
        if (err instanceof StudioError && err.code === 'MODEL_OFFLINE') throw err;
      }
    }

    const handle = await startCli(provider);
    const session: LoginSession = {
      sessionId,
      providerId: provider,
      status: 'pending',
      isReauth,
      message: provider === 'claude-code'
        ? '已发起 Claude Code 浏览器官方登录（无需桌面端先登录），完成授权后自动返回；若网页给出授权码可粘贴在下方。'
        : provider === 'grok-build'
          ? '已启动 Grok Build 官方登录，完成授权后会自动连接。'
          : '已打开 Antigravity 客户端，完成 Google 登录后此处会自动连接。',
      handle,
      ...(targetAccount ? { targetAccountId: targetAccount.id } : {}),
      createdAt: Date.now(),
    };
    this.loginSessions.set(sessionId, session);

    void handle.done.then(async () => {
      if (session.status !== 'pending') return;
      const found = await discover(provider, {});
      const identity = 'email' in found ? found.email : undefined;
      const models = found.models.map(m => ({ ...m, efforts: m.efforts?.length ? m.efforts : ['default'] }));
      const latestExisting = targetAccount ?? this.list().find(a => a.providerId === provider);
      const saved = this.save(latestExisting ? {
        ...latestExisting,
        status: 'connected',
        maskedEmail: identity ? maskedEmail(identity) : latestExisting.maskedEmail,
        models: models.filter(m => !latestExisting.unavailableModels.includes(m.id)),
        authNote: found.method,
      } : {
        id: randomUUID(),
        providerId: provider,
        alias: this.defaultAliasFor(provider, identity),
        ownerName: defaultOwnerFromEmail(identity, defaultProviderAlias[provider] ?? provider),
        maskedEmail: identity ? maskedEmail(identity) : '',
        googleAvatarUrl: null,
        status: 'connected',
        billingType: 'subscription',
        quotaPoolId: `${provider}:windows-user`,
        models,
        unavailableModels: [],
        authNote: found.method,
      });
      this.backfillLegacyBindings();
      session.status = 'completed';
      session.account = saved;
      session.message = `${externalClients[provider].name} 登录成功，已读取模型清单。`;
    }).catch(err => {
      if (session.status !== 'pending') return;
      session.status = 'failed';
      session.error = err instanceof StudioError ? err.message : `${externalClients[provider].name} 登录未完成，请重试。`;
      session.message = session.error;
    });
    return this.sessionView(session);
  }

  submitLoginCode(sessionId: string, code: unknown): LoginSessionView {
    const session = this.loginSessions.get(sessionId);
    if (!session || session.status !== 'pending') {
      throw new StudioError('SESSION_NOT_FOUND', '当前没有正在等待授权码的登录会话。');
    }
    if (typeof code !== 'string' || !code.trim()) {
      throw new StudioError('INVALID_INPUT', '请粘贴浏览器页面显示的授权码。');
    }
    const ok = session.handle?.submitCode?.(code.trim());
    if (!ok) {
      throw new StudioError('INVALID_INPUT', '当前登录流程无需粘贴授权码，请直接在浏览器完成授权。');
    }
    session.message = '已提交授权码，正在完成验证并读取模型…';
    return this.sessionView(session);
  }

  async openLoginUrl(sessionId: string) {
    const session = this.loginSessions.get(sessionId);
    if (!session || session.status !== 'pending') {
      throw new StudioError('SESSION_NOT_FOUND', '登录会话已结束，请重新发起登录。');
    }
    const authUrl = session.handle?.getAuthUrl();
    if (!authUrl) {
      throw new StudioError('INVALID_INPUT', '暂未获取到官方登录链接，请稍等 1 秒后重试。');
    }
    const { url, ...result } = await openOfficialAuthUrlWithInfo(authUrl);
    return { ...result, authUrl: url };
  }

  async remove(id: string) {
    const account = this.get(id);
    if (id === primaryBuiltin.id) throw new StudioError('IMMUTABLE_ACCOUNT', '内置模拟账号不能删除。');
    if (account.status === 'connected') {
      throw new StudioError('ACCOUNT_CONNECTED', '请先断开此账号连接，再删除卡片。');
    }
    this.secrets.delete(id);
    this.store.db.prepare('DELETE FROM account_connections WHERE id=?').run(id);
    if (this.root && /^[a-f0-9-]{36}$/.test(id)) {
      await rm(join(this.root, 'accounts', id), { recursive: true, force: true }).catch(() => {});
    }
    return { deleted: true, id };
  }

  getLoginSession(sessionId: string): LoginSessionView {
    this.pruneLoginSessions();
    const session = this.loginSessions.get(sessionId);
    if (!session) throw new StudioError('SESSION_NOT_FOUND', '登录会话不存在或已过期。');
    return this.sessionView(session);
  }

  async cancelLoginSession(sessionId: string): Promise<LoginSessionView> {
    const session = this.loginSessions.get(sessionId);
    if (!session) throw new StudioError('SESSION_NOT_FOUND', '登录会话不存在或已过期。');
    if (session.status === 'pending') {
      session.status = 'cancelled';
      session.message = '已取消登录。';
      session.handle?.cancel();
      if (session.tempAccountId && this.root) {
        const exists = this.store.db.prepare('SELECT 1 FROM account_connections WHERE id=?').get(session.tempAccountId);
        if (!exists) {
          await rm(join(this.root, 'accounts', session.tempAccountId), { recursive: true, force: true }).catch(() => {});
        }
      }
    }
    return this.sessionView(session);
  }
}
