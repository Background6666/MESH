import { createHash } from 'node:crypto';
import { agyWriteObserver } from './agy-activity.ts';
import { createReadStream } from 'node:fs';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { normalizeBaseUrl, validModelId } from './api-presets.ts';
import { readOnlyAcpPrompt } from './acp.ts';
import { workspaceProtocolFor } from './workspace.ts';
import { acpHarnessRoute, nativeHarnessRoute } from './harness-route.ts';
import { isExternalProvider, isHarnessProvider, StudioError } from './types.ts';
import type { ExternalProvider, HarnessProvider, Model, ModelExecution, ModelResponse, ProviderQuota, QuotaWindow, ToolMode } from './types.ts';

export type CatalogEntry = { id: string; name: string; efforts?: string[]; variants?: Record<string, string> };
type Connection = { models: CatalogEntry[]; method: string; ownerName?: string; email?: string };
type CliId = 'codex' | 'claude-code' | 'antigravity' | 'grok-build';
const cliProviders = ['codex', 'claude-code', 'antigravity', 'grok-build'] as const;
const isCli = (provider: ExternalProvider): provider is CliId => cliProviders.some(id => id === provider);
// ACP harnesses are neither CLI clients on the host nor APIs: no key, no host executable, MESH-Probe only.
type ApiId = Exclude<ExternalProvider, CliId | HarnessProvider>;
const isApi = (provider: ExternalProvider): provider is ApiId => !isCli(provider) && !isHarnessProvider(provider);
type Json = Record<string, unknown>;
export const externalClients = {
  'grok-build': { name:'Grok Build', kind:'cli', setup:'grok login', url:'https://x.ai/build' },
  'compatible-api': { name:'OpenAI-compatible API', kind:'api', setup:'', url:'' },
  codex: { name:'Codex', kind:'cli', setup:'codex login', url:'https://developers.openai.com/codex/cli/' },
  'claude-code': { name:'Claude Code', kind:'cli', setup:'claude auth login', url:'https://code.claude.com/docs/en/setup' },
  antigravity: { name:'Antigravity', kind:'cli', setup:'agy', url:'https://antigravity.google/download' },
  'openai-api': { name:'OpenAI API', kind:'api', setup:'OPENAI_API_KEY', url:'https://platform.openai.com/api-keys' },
  'anthropic-api': { name:'Claude API', kind:'api', setup:'ANTHROPIC_API_KEY', url:'https://console.anthropic.com/settings/keys' },
  'gemini-api': { name:'Gemini', kind:'api', setup:'GEMINI_API_KEY', url:'https://aistudio.google.com/apikey' },
  'deepseek-api': { name:'DeepSeek', kind:'api', setup:'DEEPSEEK_API_KEY', url:'https://platform.deepseek.com/api_keys' },
  // ACP agent harnesses: run only inside MESH-Probe with the official ACP launch (sandbox/wsl/README.md). The sign-in
  // lives inside the isolated distro; MESH never reads host credentials for them and bills nothing per call.
  'deepseek-harness': { name:'DeepSeek Harness', kind:'harness', setup:'dsh --profile acp（MESH-Probe 内）', url:'https://github.com/deepseek-ai/deepseek-harness' },
  'minimax-code': { name:'MiniMax Code', kind:'harness', setup:'mcode acp（MESH-Probe 内）', url:'https://github.com/MiniMax-AI/minimax-code' },
} as const;

const harnessStateText: Record<string, string> = {
  unavailable: '未配置 MESH-Probe 隔离环境（仅 Windows + MESH_AGENT_SANDBOX=wsl:<发行版> 时可用）',
  sandbox: 'MESH-Probe 隔离环境未通过预检',
  not_installed: 'MESH-Probe 内未安装',
  manifest: 'MESH-Probe 内缺少官方 ACP 启动清单',
  not_signed_in: '未在 MESH-Probe 内登录',
  needs_probe: '需要隔离探测（没有同版本的边界实测证据）',
};

// Status of an ACP harness from the live MESH-Probe preflight. Never from the host and never from the agent itself.
export async function harnessAvailability(provider: HarnessProvider) {
  const route = acpHarnessRoute();
  if (!route) return { state: 'unavailable' as const, level: 'refused' as const, reason: harnessStateText.unavailable };
  try { return await route.availability(provider); }
  catch { return { state: 'sandbox' as const, level: 'refused' as const, reason: harnessStateText.sandbox }; }
}

// Model catalog the isolated harness publishes over ACP. Fails closed: no route, no build, no sign-in or an empty
// catalog all end in an error, and MESH never invents model names (MiniMax-M4 is listed only if mcode reports it).
async function connectHarness(provider: HarnessProvider): Promise<Connection> {
  const route = acpHarnessRoute();
  const name = externalClients[provider].name;
  if (!route) throw new StudioError('MODEL_OFFLINE', name + '：' + harnessStateText.unavailable + '。');
  let found: Awaited<ReturnType<typeof route.catalog>>;
  try { found = await route.catalog(provider); }
  catch (error) {
    if (error instanceof StudioError && error.code === 'HARNESS_DENIED') {
      const stage = String(error.meta?.stage ?? 'sandbox');
      throw new StudioError(stage === 'not_signed_in' ? 'MODEL_AUTH' : 'MODEL_OFFLINE', error.message, { stage, provider });
    }
    throw error;
  }
  const models = catalog(found.models.map(model => ({ id: model.id, name: model.name })));
  if (!models.length) throw new StudioError('MODEL_NOT_FOUND', name + ' 没有通过 ACP 公布可用模型。');
  return { method: name + (found.catalogSource === 'windows' ? ' · Windows ACP 模型目录（仅列出模型，不代表可执行）' : ' · MESH-Probe 隔离运行时 ACP 模型目录'), models };
}

const cloudEndpoints = {
  'openai-api':'https://api.openai.com/v1',
  'anthropic-api':'https://api.anthropic.com/v1',
  'gemini-api':'https://generativelanguage.googleapis.com/v1beta',
  'deepseek-api':'https://api.deepseek.com',
  'compatible-api': '',
};
const maxCliBytes = 2_000_000;
const validModel = validModelId;
const asObject = (value: unknown): Json => value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {};
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;

function catalog(items: CatalogEntry[]) {
  return [...new Map(items.filter(item => validModel.test(item.id)).map(item => [item.id, item])).values()].slice(0, 150);
}

function reasoningEfforts(value: unknown) {
  return [...new Set(['default', ...list(value).map(item => typeof item === 'string' ? item
    : String(asObject(item).reasoningEffort ?? asObject(item).reasoning_effort ?? asObject(item).effort ?? ''))
    .filter(level => /^[a-z][a-z0-9_]{0,19}$/.test(level))])];
}

export function parseAgyCatalog(output: string): CatalogEntry[] {
  const models = new Map<string, CatalogEntry>();
  for (const line of output.split(/\r?\n/)) {
    const [id, label] = line.trim().split('\t', 2);
    if (!label || !validModel.test(id) || id.includes('-orchestrator')) continue;
    const suffix = label.match(/\s*\((low|medium|high|xhigh|max|ultra|minimal)\)\s*$/i);
    const effort = suffix?.[1].toLowerCase() ?? 'default';
    const name = suffix ? label.slice(0, suffix.index).trim() : label;
    const entry = models.get(name) ?? { id, name, efforts: ['default'], variants: {} };
    if (!entry.efforts!.includes(effort)) entry.efforts!.push(effort);
    entry.variants![effort] = id;
    models.set(name, entry);
  }
  return catalog([...models.values()]);
}

export function applyCodexCache(models: CatalogEntry[], cache: unknown): CatalogEntry[] {
  const entries = list(asObject(cache).models).map(asObject);
  return models.map(model => {
    const row = entries.find(item => (item.slug ?? item.model) === model.id);
    const levels = reasoningEfforts(row?.supported_reasoning_levels ?? row?.supported_reasoning_efforts);
    return levels.length > 1 ? { ...model, efforts: levels } : model;
  });
}


export function isGrokDesktopLauncherScript(content: string): boolean {
  return /\bcursor\.exe\b|\bgrok\s+build\.exe\b|(?:^|[\s"'\\/])out[\\/]cli\.js\b|\belectron_run_as_node\b|\bvscode_dev\b/i.test(content);
}

export async function inspectGrokBuildCli(
  sources = {
    profileDir: homedir(), localDataDir: process.env.LOCALAPPDATA, roamingDataDir: process.env.APPDATA,
    searchPath: process.env.PATH ?? '',
  },
): Promise<{ executablePath: string | null; desktopOnlyDetected: boolean }> {
  const windows = process.platform === 'win32';
  const localRoots = [...new Set([sources.localDataDir, join(sources.profileDir, 'AppData', 'Local')].filter((path): path is string => Boolean(path)))];
  const roots = [...new Set([
    join(sources.profileDir, '.grok', 'bin'),
    join(sources.profileDir, '.local', 'bin'),
    ...(windows ? localRoots.map(local => join(local, 'Microsoft', 'WinGet', 'Links')) : []),
    ...localRoots.flatMap(local => [
      join(local, 'Programs', 'grok'),
      join(local, 'Programs', 'grok', 'bin'),
      join(local, 'Programs', 'Grok Build'),
      join(local, 'Programs', 'Grok Build', 'bin'),
      join(local, 'Programs', 'grok-build'),
      join(local, 'Programs', 'grok-build', 'bin'),
    ]),
    ...(windows && sources.roamingDataDir ? [join(sources.roamingDataDir, 'npm')] : []),
    ...sources.searchPath.split(delimiter),
  ].map(root => root.trim().replace(/^"|"$/g, '')).filter(root => isAbsolute(root) && !root.startsWith('\\\\')))];
  const exeNames = windows ? ['grok.exe', 'grok-build.exe'] : ['grok', 'grok-build'];
  for (const root of roots) {
    for (const name of exeNames) {
      const candidate = join(root, name);
      if ((await stat(candidate).catch(() => null))?.isFile()) {
        return { executablePath: candidate, desktopOnlyDetected: false };
      }
    }
  }
  let desktopOnlyDetected = false;
  if (windows) {
    for (const root of roots) {
      for (const name of ['grok.cmd', 'grok-build.cmd']) {
        const candidate = join(root, name);
        if (!(await stat(candidate).catch(() => null))?.isFile()) continue;
        const script = await readFile(candidate, 'utf8').catch(() => '');
        if (!script.trim()) continue;
        if (isGrokDesktopLauncherScript(script)) {
          desktopOnlyDetected = true;
          continue;
        }
        return { executablePath: candidate, desktopOnlyDetected: false };
      }
    }
    if (!desktopOnlyDetected) {
      for (const local of localRoots) {
        if ((await stat(join(local, 'Programs', 'Grok Build', 'Grok Build.exe')).catch(() => null))?.isFile()) {
          desktopOnlyDetected = true;
          break;
        }
      }
    }
  }
  return { executablePath: null, desktopOnlyDetected };
}

export async function findCli(client: CliId) {
  if (client === 'grok-build') return (await inspectGrokBuildCli()).executablePath;
  const exe = {codex:'codex','claude-code':'claude',antigravity:'agy'}[client];
  const home = homedir();
  const windows = process.platform === 'win32';
  const file = windows ? exe + '.exe' : exe;
  const localRoots = [...new Set([process.env.LOCALAPPDATA,join(home,'AppData','Local')].filter((path): path is string => Boolean(path)))];
  const roots = [
    join(home,'.local','bin'),
    ...(windows ? localRoots.map(local => join(local,'Microsoft','WinGet','Links')) : []),
    ...localRoots.flatMap(local => [join(local,'Programs',exe),join(local,'Programs',exe,'bin')]),
    ...(process.env.PATH || '').split(delimiter),
  ].map(root => root.trim().replace(/^"|"$/g, '')).filter(root => isAbsolute(root) && !root.startsWith('\\\\'));
  const paths = roots.map(root => join(root, file));
  if (windows && client === 'codex') paths.push(join(home,'.codex','plugins','.plugin-appserver','codex.exe'));
  if (windows && client === 'antigravity') {
    for (const local of localRoots) {
      const packages = join(local,'Microsoft','WinGet','Packages');
      for (const entry of await readdir(packages,{withFileTypes:true}).catch(() => [])) {
        if (entry.isDirectory() && entry.name.startsWith('Google.AntigravityCLI_')) paths.push(join(packages,entry.name,file));
      }
    }
  }
  for (const path of paths) if ((await stat(path).catch(() => null))?.isFile()) return path;
  return null;
}

function isolatedCodexHome(): string {
  return join(process.env.AI_STUDIO_HOME || fileURLToPath(new URL('../../preview-data/', import.meta.url)), 'codex-home');
}

export function cliEnvironment(client: CliId, codexHome?: string): NodeJS.ProcessEnv {
  const approved = new Set(['PATH','SYSTEMROOT','WINDIR','COMSPEC','PATHEXT','HOME','USERPROFILE','HOMEDRIVE','HOMEPATH',
    'LOCALAPPDATA','APPDATA','PROGRAMFILES','PROGRAMFILES(X86)','PROGRAMDATA','TEMP','TMP','TMPDIR','LANG','LC_ALL',
    client === 'codex' ? 'CODEX_HOME' : client === 'claude-code' ? 'CLAUDE_CONFIG_DIR' : 'XDG_CONFIG_HOME']);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => approved.has(key.toUpperCase())));
  if (client === 'grok-build' && codexHome) Object.assign(env, { GROK_HOME: codexHome, HOME: codexHome, USERPROFILE: codexHome, XDG_CONFIG_HOME: codexHome, APPDATA: codexHome, LOCALAPPDATA: codexHome });
  if (client === 'codex') {
    const customHome = codexHome ?? isolatedCodexHome();
    if (customHome) env.CODEX_HOME = customHome;
  }
  if (client === 'claude-code' && codexHome) env.CLAUDE_CONFIG_DIR = codexHome;
  return env;
}

function sanitizeDiagnostic(output: string): string {
  const lines = output
    .replace(/\x1b\[[0-9;]*m/g, '')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line && !line.startsWith('{') && !/^[\[\]{}],?$/.test(line) && !/^"[^"]+"\s*:/.test(line) && !/^at\s+\S/.test(line));
  let pick = lines.find(line => /error|fail|limit|quota|auth|denied|unauthoriz|forbidden|invalid|unknown|timeout|refused|max turns/i.test(line)) || lines.at(-1) || '';
  if (!pick) {
    for (const line of output.split(/\r?\n/).reverse()) {
      if (!line.trim().startsWith('{')) continue;
      try {
        const parsed = asObject(JSON.parse(line));
        const err = asObject(parsed.error);
        const msg = err.message || parsed.message || parsed.error || parsed.result;
        if (typeof msg === 'string' && msg.trim()) { pick = msg.trim(); break; }
      } catch {}
    }
  }
  return pick
    .replace(/(?:sk|AIza|ghp|xox[a-z])[-A-Za-z0-9_]{10,}/g, '[REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/\s+/g, ' ')
    .slice(0, 180);
}

function parseResetHint(output: string): { resetAt: string | null; retryAfterMs: number | null } {
  const iso = output.match(/\b(20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))\b/);
  if (iso) {
    const ts = Date.parse(iso[1]);
    if (Number.isFinite(ts) && ts > 0) {
      return { resetAt: new Date(ts).toISOString(), retryAfterMs: Math.max(0, ts - Date.now()) };
    }
  }
  const epoch = output.match(/resets?_?at["'\s:=]+(\d{10,13})/i);
  if (epoch) {
    const raw = Number(epoch[1]);
    const ms = raw > 1e12 ? raw : raw * 1000;
    if (Number.isFinite(ms) && ms > 1e11) {
      return { resetAt: new Date(ms).toISOString(), retryAfterMs: Math.max(0, ms - Date.now()) };
    }
  }
  const rel = output.match(/(?:retry|try again|resets?)\s+(?:in|after)\s+(\d+)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours)\b/i);
  if (rel) {
    const value = Number(rel[1]);
    const unit = rel[2].toLowerCase();
    const mult = unit.startsWith('h') ? 3600_000 : unit.startsWith('m') ? 60_000 : 1000;
    const ms = value * mult;
    if (Number.isFinite(ms) && ms > 0) {
      return { resetAt: new Date(Date.now() + ms).toISOString(), retryAfterMs: ms };
    }
  }
  return { resetAt: null, retryAfterMs: null };
}

export function classifyCliFailure(output: string, provider?: ExternalProvider, includeDetail = true) {
  if (provider === 'grok-build') {
    // Prefer terminal result fields to intermediate model messages.
    try {
      const envelope = JSON.parse(output.trim());
      const detail = [envelope.error?.message, envelope.error, envelope.message,
        envelope.result, ...(Array.isArray(envelope.errors) ? envelope.errors : [])]
        .filter(x => typeof x === 'string' && x.trim()).join(' ');
      if (detail) output = detail;
      else if (envelope.subtype === 'error') output = 'Grok Build returned an error without details';
    } catch { output = output.split('\n').filter(line => !/"(?:thought|thinking)"\s*:/.test(line)).join('\n'); }
    if (/max(?:imum)?[ _-]+turns? (?:reached|exceeded)|error_max_turns/i.test(output)) {
      return new StudioError('MODEL_CLI', 'Grok Build 达到本次调用轮次上限，尚未完成交付。请拆分任务或从检查点续跑。', {provider, detail:'max turns reached'});
    }
  }
  const detail = includeDetail ? sanitizeDiagnostic(output) : '';
  // The CLI may wrap a per-model credits requirement in a 429. Retrying, switching
  // accounts or marking the entire subscription as exhausted would be misleading.
  if (provider === 'claude-code' && /\brequires? (?:additional )?usage credits\b/i.test(output)) {
    return new StudioError('MODEL_CREDITS_REQUIRED',
      'Claude 提示当前模型需要额外使用额度（usage credits）。请在 Claude 中检查额度或另选模型。' + (detail ? '（' + detail + '）' : ''),
      { provider, detail:detail || null });
  }
  const { resetAt, retryAfterMs } = parseResetHint(output);
  const hasServerError = /\b5\d\d\b|internal server error|deadline_exceeded/i.test(output);
  const meta = { resetAt, retryAfterMs, detail: detail || null, provider: provider ?? null, ...(hasServerError ? { hasServerError: true } : {}) };
  if (/model[_ ]not[_ ]found|(?:model|模型).{0,150}(?:not supported|not available|does not exist)|(?:no access to|not have access to).{0,100}model/i.test(output)) {
    return new StudioError('MODEL_NOT_FOUND', '当前账号无法调用这个模型，请刷新清单并重新选择。', meta);
  }
  if (/not logged in|not authenticated|unauthorized|forbidden|login required|authentication required|invalid api key|loggedIn["\s:]+false|\b401\b|\b403\b/i.test(output)) {
    return new StudioError('MODEL_AUTH', '授权或权限不足：请先在官方工具里重新登录或检查权限。' + (detail ? `（${detail}）` : ''), meta);
  }
  if (/usage[_ ]?limit|insufficient[_ ]?quota|\bquota\b|exceeded your|credit balance|billing|out of (?:credits|quota|usage)|limit reached|weekly limit|5[- ]?hour limit|usage exhausted/i.test(output)) {
    const resetTip = resetAt ? `预计重置时间：${resetAt}。` : '';
    return new StudioError('MODEL_QUOTA', `账号额度不足。${resetTip}` + (detail ? `（${detail}）` : ''), meta);
  }
  if (/rate[_ ]?limit|too many requests|overloaded|try again later|temporarily unavailable|\b429\b|\b503\b/i.test(output)) {
    return new StudioError('MODEL_BUSY', '服务暂时繁忙或触发频率限制，可稍后重试。' + (detail ? `（${detail}）` : ''), meta);
  }
  if (/failed to connect|econnrefused|enotfound|network|socket|connection refused/i.test(output)) {
    return new StudioError('MODEL_CONNECTION', '外部工具暂时连接不上网络或服务。' + (detail ? `（${detail}）` : ''), meta);
  }
  return new StudioError('MODEL_CLI', '外部客户端执行失败。请确认安装版本、参数与授权状态。' + (detail ? `（${detail}）` : ''), meta);
}

function cliFailure(output: string, provider?: ExternalProvider) {
  return classifyCliFailure(output, provider);
}

async function scratch<T>(run: (cwd: string) => Promise<T>) {
  const root = join(tmpdir(),'AI-Studio-agent-runs');
  await mkdir(root,{recursive:true});
  const cwd = await mkdtemp(join(root,'job-'));
  try { return await run(cwd); }
  finally { await rm(cwd,{recursive:true,force:true}).catch(() => {}); }
}

function killProcessTree(child: ReturnType<typeof spawn>) {
  if (process.platform === 'win32' && child.pid) {
    try {
      const killer = spawn(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
        ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      killer.on('error', () => { try { child.kill(); } catch {} });
      killer.on('close', code => { if (code !== 0) { try { child.kill(); } catch {} } });
      return;
    } catch {}
  }
  try { child.kill(); } catch {}
}


function cliLaunch(executable: string, args: string[]) {
  if (process.platform !== 'win32' || !/\.cmd$/i.test(executable)) {
    return { executable, args, windowsVerbatimArguments: false };
  }
  // CMD metacharacters must never come from model or user text. Grok prompts use a separate file.
  const words = [executable, ...args];
  if (!isAbsolute(executable) || words.some(word => /["%&|<>^!\r\n\0]/.test(word))) {
    throw new StudioError('INVALID_INPUT', 'CMD 启动器的路径或参数包含不支持的字符。');
  }
  const command = '"' + words.map(word => '"' + word + '"').join(' ') + '"';
  return {
    executable: join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe'),
    args: ['/d', '/v:off', '/s', '/c', command],
    windowsVerbatimArguments: true,
  };
}

type CliOutput = {
  stdout?: (chunk: string) => void;
  stderr?: (chunk: string) => void;
  deadlineMs?: number;
  progress?: ReturnType<typeof cliProgress>;
};

export function runCli(client: CliId, executable: string, args: string[], cwd: string, timeout: number, input = '', codexHome?: string, signal?: AbortSignal, output?: CliOutput) {
  return new Promise<string>((resolve, reject) => {
    if (signal?.aborted) return reject(new StudioError('RUN_STOPPED', '已停止当前运行。'));
    const launch = cliLaunch(executable, args);
    const child = spawn(launch.executable, launch.args, {
      cwd, env: cliEnvironment(client, codexHome), windowsHide: true, windowsVerbatimArguments: launch.windowsVerbatimArguments,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const progress = output?.progress;
    let stdoutSize = 0, frameSize = 0;
    // Verbose Claude emits many JSON frames per answer. Keep the original
    // bound on individual records, and cap the discarded envelope separately.
    const verbose = progress?.verbose === true;
    let settled = false;
    const idleTimeout = timeout >= 300_000 ? Math.min(timeout, 480_000) : timeout;
    const hardCapTimeout = timeout >= 300_000 ? Math.max(timeout, 25 * 60_000) : Math.max(timeout, timeout * 2);
    // A timed one-shot may be quiet until its final answer. Let the workflow abort it
    // at the absolute deadline, still bounded by the independent process hard cap.
    const remaining = (output?.deadlineMs ?? 0) - Date.now();
    const timedReply = !!signal && timeout >= 300_000 && remaining > 0 && remaining <= hardCapTimeout;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    const finish = (err: Error | null, out?: string) => {
      if (settled) return;
      settled = true;
      if (idleTimer) clearTimeout(idleTimer);
      clearTimeout(hardTimer);
      signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(out!);
    };
    // taskkill is asynchronous on Windows. Do not release the caller's write lock until close.
    const onAbort = () => { killProcessTree(child); };
    signal?.addEventListener('abort', onAbort, { once: true });
    const resetIdleTimer = () => {
      if (settled || timedReply) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        killProcessTree(child);
        finish(new StudioError('MODEL_TIMEOUT', '外部工具长时间无输出，请求超时。'));
      }, idleTimeout);
    };
    const hardTimer = setTimeout(() => {
      killProcessTree(child);
      finish(new StudioError('MODEL_TIMEOUT', '外部工具请求超时。'));
    }, hardCapTimeout);
    resetIdleTimer();
    const append = (value: string, chunk: string, size = value.length + chunk.length) => {
      if (settled) return value;
      resetIdleTimer();
      if (size > maxCliBytes) {
        killProcessTree(child);
        finish(new StudioError('MODEL_RESPONSE', '外部工具输出超过上限。'));
        return value;
      }
      return value + chunk;
    };
    child.stdout.setEncoding('utf8').on('data', chunk => {
      // Do not buffer Claude's verbose transcript or a second copy of the AGY stream.
      stdoutSize += chunk.length;
      if (verbose) {
        for (const line of chunk.split(/(?<=\n)/)) {
          frameSize += line.length;
          if (frameSize > maxCliBytes || stdoutSize > 16 * maxCliBytes) {
            if (!settled) killProcessTree(child);
            return finish(new StudioError('MODEL_OUTPUT_LIMIT', 'Claude 流式响应超过上限，已停止，不自动重发。'));
          }
          if (line.endsWith('\n')) frameSize = 0;
        }
      }
      stdout = append(stdout, progress?.discardTranscript ? '' : chunk, verbose ? frameSize : stdoutSize);
      if (!settled && !signal?.aborted) {
        progress?.push(chunk);
        output?.stdout?.(chunk);
      }
    });
    child.stderr.setEncoding('utf8').on('data', chunk => {
      stderr = append(stderr, chunk);
      if (!settled && !signal?.aborted) output?.stderr?.(chunk);
    });
    child.stdin.on('error',() => {});
    child.once('error',() => finish(new StudioError('MODEL_OFFLINE', '无法启动官方客户端。')));
    child.once('close',code => {
      if (settled) return;
      if (signal?.aborted) return finish(new StudioError('RUN_STOPPED', '已停止当前运行。'));
      if (progress) {
        try {
          progress.flush();
          if (signal?.aborted) return finish(new StudioError('RUN_STOPPED', '已停止当前运行。'));
          if (code !== 0) return finish(progress.failure(stderr));
          const result = progress.result(stdout);
          if (signal?.aborted) return finish(new StudioError('RUN_STOPPED', '已停止当前运行。'));
          return finish(null, result);
        } catch (err) {
          return finish(err instanceof StudioError ? err : new StudioError('MODEL_RESPONSE', '外部工具未返回有效的结构化数据。'));
        }
      }
      if (code === 0) finish(null, args[0] === 'login' ? stdout+'\n'+stderr : stdout);
      else finish(cliFailure(stdout + '\n' + stderr, client));
    });
    child.stdin.end(input);
  });
}

const codexConfig = [
  '-c','model_provider="openai"',
  '-c','forced_login_method="chatgpt"',
  '-c','cli_auth_credentials_store="file"',
  '-c','approval_policy="never"',
  '-c','web_search="disabled"',
  '-c','features.shell_tool=false',
  '-c','features.shell_snapshot=false',
  '-c','features.hooks=false',
  '-c','features.apps=false',
  '-c','features.multi_agent=false',
  '-c','features.memories=false',
  '-c','features.remote_plugin=false',
];
// Verified with codex-cli 0.167: these default to on, the overrides take effect, and unknown feature keys are ignored.
const codexLocalReadOff = [
  '-c','features.view_image=false',
  '-c','features.computer_use=false',
  '-c','features.browser_use=false',
  '-c','features.browser_use_external=false',
  '-c','features.in_app_browser=false',
  '-c','features.plugins=false',
];

// Codex native_full in a project-scoped run (the MESH-Probe route, and the Linux host's own workspace-write sandbox).
// Every Codex feature that stays inside the tool sandbox is on; each one that does not is off, with the reason:
// - shell_tool on: bounded by --sandbox workspace-write, writable_roots limited to the run copy, network_access=false.
// - web_search "cached", not "live": in this mode the shell can read files, and live search/fetch would let the model
//   put what it read into third-party URLs, a way out that network_access=false does not cover. Cached search is
//   answered from OpenAI's index and does not fetch model-chosen URLs.
// - view_image stays at its default (on): workspace-write does not restrict reads, so it adds no read access the
//   shell does not already have, and it writes nothing.
// - multi_agent only when MESH explicitly allows native sub-agents (the MESH Boss coordinates parallel work; parallel
//   native agents in one copy would conflict). Sub-agents run in the same process under the same sandbox policy.
// - hooks off: hook commands run outside the tool sandbox, and project-level hook files can be written by the agent.
// - apps off: ChatGPT connectors reach accounts and data outside the project.
// - memories off: persisted across sessions in CODEX_HOME, which every project shares (cross-project leak).
// - remote_plugin / plugins off: remote or installed plugin code widens the tool surface beyond the sandbox.
// - computer_use / browser_use / browser_use_external / in_app_browser off: they drive the desktop or a browser with
//   its signed-in sessions, outside the sandbox.
// - shell_snapshot off: snapshots the login shell environment; no capability gain, possible host env capture.
// Never danger-full-access, never the user's config (--ignore-user-config, checked again by mesh-probe-run.py).
export function codexScopedFullConfig(allowNativeSubagents: boolean): string[] {
  return [
    '-c', 'model_provider="openai"',
    '-c', 'forced_login_method="chatgpt"',
    '-c', 'cli_auth_credentials_store="file"',
    '-c', 'approval_policy="never"',
    '-c', 'web_search="cached"',
    '-c', 'features.shell_tool=true',
    '-c', 'features.shell_snapshot=false',
    '-c', 'features.hooks=false',
    '-c', 'features.apps=false',
    '-c', `features.multi_agent=${allowNativeSubagents ? 'true' : 'false'}`,
    '-c', 'features.memories=false',
    '-c', 'features.remote_plugin=false',
    '-c', 'features.plugins=false',
    '-c', 'features.computer_use=false',
    '-c', 'features.browser_use=false',
    '-c', 'features.browser_use_external=false',
    '-c', 'features.in_app_browser=false',
  ];
}

export type NativeCliToolOptions = {
  allowNativeSubagents?: boolean;
  maxTurns?: number;
  hasWorkDir?: boolean;
  projectOnly?: boolean;
  // The platform the CLI itself runs on. Defaults to this host; the MESH-Probe harness builds Linux argv on Windows.
  targetPlatform?: NodeJS.Platform;
};

// Claude Code's configuration isolation. Shared with the agent-check sandbox driver, which must launch exactly
// the command MESH runs.
export function claudeIsolationArgs(useUserConfig: boolean): string[] {
  return useUserConfig
    ? ['--permission-mode', 'bypassPermissions']
    : [
      '--setting-sources','','--disable-slash-commands',
      '--strict-mcp-config','--mcp-config','{"mcpServers":{}}','--disallowedTools','mcp__*',
      '--permission-mode','dontAsk',
    ];
}

function claudeOutputArgs(stream = false) {
  return stream
    ? ['-p', '--output-format', 'stream-json', '--include-partial-messages', '--verbose']
    : ['-p', '--output-format', 'json'];
}

export function claudePrintArgs(tools: { args: string[]; useUserConfig: boolean }, system: string,
  options: { persist?: boolean; effort?: string | null; model?: string; stream?: boolean } = {}): string[] {
  return [
    ...claudeOutputArgs(options.stream),...(options.persist ? [] : ['--no-session-persistence']),...tools.args,
    ...claudeIsolationArgs(tools.useUserConfig),
    '--system-prompt',system,
    ...(options.effort ? ['--effort',options.effort] : []),
    ...(!options.model || options.model === 'default' ? [] : ['--model',options.model]),
  ];
}

export function nativeCliTools(provider: CliId, mode: ToolMode, options?: NativeCliToolOptions) {
  if (provider === 'grok-build') return {
    args: buildGrokPlatformArgs('<prompt>', '<system>', 'default'), agentTools: [] as string[],
    useUserConfig: false, useWorkDir: false, subagents: false,
  };
  const native = mode !== 'platform';
  const full = mode === 'native_full';
  const subagents = full && Boolean(options?.allowNativeSubagents);
  const maxTurns = full
    ? Math.max(4, Math.min(30, options?.maxTurns ?? 10))
    : native ? 6 : 1;

  if (provider === 'codex') {
    if (full) {
      const fullConfig = [
        '-c', 'model_provider="openai"',
        '-c', 'forced_login_method="chatgpt"',
        '-c', 'cli_auth_credentials_store="file"',
        '-c', 'approval_policy="never"',
        '-c', 'web_search="live"',
        '-c', 'features.shell_tool=true',
        '-c', 'features.hooks=true',
        '-c', 'features.apps=true',
        '-c', 'features.memories=true',
        '-c', 'features.remote_plugin=true',
        '-c', `features.multi_agent=${subagents ? 'true' : 'false'}`,
      ];
      const scoped = options?.projectOnly === true;
      const target = options?.targetPlatform ?? process.platform;
      const winScoped = scoped && target === 'win32';
      const winFull = !scoped && target === 'win32';
      const config = scoped ? codexScopedFullConfig(subagents) : fullConfig;
      return {
        args: ['--sandbox', options?.hasWorkDir && !winFull ? 'workspace-write' : 'danger-full-access', ...config,
          ...(scoped && !winScoped ? ['-c', 'sandbox_workspace_write.writable_roots=[]', '-c', 'sandbox_workspace_write.network_access=false',
            '-c', 'sandbox_workspace_write.exclude_tmpdir_env_var=true', '-c', 'sandbox_workspace_write.exclude_slash_tmp=true'] : [])],
        agentTools: [],
        useUserConfig: !scoped || winScoped,
        useWorkDir: Boolean(options?.hasWorkDir),
        subagents,
      };
    }
    const config = codexConfig.map(item => item === 'web_search="disabled"' && native ? 'web_search="live"' : item);
    return {
      // The read-only sandbox blocks writes, not reads: built-in image, browser and computer tools could still
      // read local files outside the authorized copy, so platform and research modes switch them off.
      args: ['--sandbox', 'read-only', ...config, ...codexLocalReadOff],
      agentTools: [],
      useUserConfig: false,
      useWorkDir: false,
      subagents: false,
    };
  }
  if (provider === 'antigravity') {
    return {
      args: [],
      agentTools: full
        ? ['search_web', 'read_file', 'grep_search', 'write_file', 'edit_file', 'run_command']
        : native ? ['search_web'] : [],
      useUserConfig: full,
      useWorkDir: full && Boolean(options?.hasWorkDir),
      subagents,
    };
  }
  const tools = full
    ? ['WebSearch', 'WebFetch', 'Read', 'Edit', 'Write', 'Glob', 'Grep', 'Bash', ...(subagents ? ['Agent'] : [])]
    : native ? ['WebSearch'] : [];
  return {
    args: ['--max-turns', String(maxTurns), '--tools', tools.join(','),
      ...(tools.length ? ['--allowedTools', ...tools] : [])],
    agentTools: tools,
    useUserConfig: full,
    useWorkDir: full && Boolean(options?.hasWorkDir),
    subagents,
  };
}

function codexCatalog(executable: string, cwd: string, codexHome?: string) {
  return new Promise<Connection>((resolve, reject) => {
    const child = spawn(executable,['app-server','--listen','stdio://',...codexConfig],
      {cwd,env:cliEnvironment('codex',codexHome),windowsHide:true,stdio:['pipe','pipe','pipe']});
    const reader = createInterface({input:child.stdout});
    let bytes = 0;
    let stderr = '';
    let email: string | undefined;
    const finish = (error: Error | null, result?: Connection) => {
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(result!);
      reader.close();
      child.stdin.destroy();
      child.kill();
    };
    const timer = setTimeout(() => finish(new StudioError('MODEL_TIMEOUT', '读取 Codex 模型清单超时。')),20000);
    const send = (method: string, id?: number, params?: Json) => child.stdin.write(JSON.stringify({id,method,params})+'\n');
    child.stdin.on('error',() => {});
    child.stderr.setEncoding('utf8').on('data',chunk => { if (stderr.length < 12000) stderr += chunk; });
    child.stdout.on('data',chunk => {
      bytes += chunk.length;
      if (bytes > maxCliBytes) finish(new StudioError('MODEL_RESPONSE', 'Codex 模型清单超过上限。'));
    });
    child.once('error',() => finish(new StudioError('MODEL_OFFLINE', '无法启动 Codex。')));
    child.once('close',() => finish(cliFailure(stderr, 'codex')));
    reader.on('line',line => {
      let wire: Json;
      try { wire = asObject(JSON.parse(line)); } catch { return; }
      if (![1,2,3].includes(Number(wire.id))) return;
      if (wire.error) return finish(cliFailure(String(asObject(wire.error).message || ''), 'codex'));
      const result = asObject(wire.result);
      if (wire.id === 1) {
        send('initialized');
        send('account/read',2,{refreshToken:false});
      } else if (wire.id === 2) {
        const account = asObject(result.account);
        const type = account.type;
        if (type !== 'chatgpt' && type !== 'chatgptPersonalAccessToken') {
          return finish(new StudioError('MODEL_AUTH', '请用 ChatGPT 账号登录官方 Codex。API 密钥请使用 OpenAI API 入口。'));
        }
        email = typeof account.email === 'string' ? account.email : undefined;
        send('model/list',3,{limit:100,includeHidden:false});
      } else {
        const models = catalog(list(result.data).map(value => {
          const item = asObject(value);
          return { id:String(item.model || ''), name:String(item.displayName || item.model || '').slice(0,120),
            efforts: reasoningEfforts(item.supportedReasoningEfforts) };
        }));
        if (!models.length) return finish(new StudioError('MODEL_RESPONSE','Codex 未返回可用模型。'));
        finish(null,{method:'ChatGPT 授权',models,email});
      }
    });
    send('initialize',1,{clientInfo:{name:'ai_studio',title:'AI Studio',version:'0.4.0'}});
  });
}

function parseJson(output: string) {
  try { return asObject(JSON.parse(output)); }
  catch { throw new StudioError('MODEL_RESPONSE', '外部工具未返回有效的结构化数据。'); }
}

export function buildCodexResumeArgs(
  sessionId: string,
  tools: { args: string[]; useUserConfig: boolean },
  model: string,
  effort?: string | null,
): string[] {
  const resumeToolArgs: string[] = [];
  for (let i = 0; i < tools.args.length; i++) {
    const arg = tools.args[i];
    if (arg === '--sandbox') {
      const val = tools.args[i + 1];
      i += 1;
      if (val === 'danger-full-access') {
        resumeToolArgs.push('--dangerously-bypass-approvals-and-sandbox');
      } else if (val === 'read-only') {
        resumeToolArgs.push('-c', 'sandbox_mode="read-only"');
      }
      continue;
    }
    resumeToolArgs.push(arg);
  }
  return [
    'exec', 'resume', '--json', '--all',
    ...(tools.useUserConfig ? [] : ['--ignore-user-config']),
    '--skip-git-repo-check',
    ...resumeToolArgs,
    '--model', model,
    ...(effort ? ['-c', 'model_reasoning_effort=' + JSON.stringify(effort)] : []),
    sessionId, '-',
  ];
}

export function parseCodexOutput(output: string, fileReply = false): ModelResponse { return parseCodex(output, fileReply); }
export function parseClaudeOutput(output: string): ModelResponse { return parseClaude(output); }

// Codex may emit an edit in commentary, followed by a summary or a native tool error.
// Drafts are never actions. Require the final response itself to carry the protocol.
const fileReplySchema = {
  type: 'object', additionalProperties: false, required: ['mesh_response'],
  properties: { mesh_response: { type: 'string', description: 'Exact MESH plain text reply. For an operation put the complete authorized STUDIO block here, then stop and wait for its receipt.' } },
};

function codexFileAnswer(text: string) {
  let reply: Json = {};
  try { reply = asObject(JSON.parse(text)); } catch { return ''; }
  return typeof reply.mesh_response === 'string' && Object.keys(reply).length === 1 ? reply.mesh_response : '';
}

function parseCodex(output: string, fileReply = false): ModelResponse {
  let answer = '';
  let usage: Json = {};
  let completed = false;
  let sessionId: string | null = null;
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const event = parseJson(line);
    const item = asObject(event.item);
    if (event.type === 'thread.started' && typeof event.thread_id === 'string' && event.thread_id.trim()) {
      if (sessionId && sessionId !== event.thread_id.trim()) throw new StudioError('MODEL_SESSION_RESUME','Codex 在同一响应中返回不同会话编号，已停止。');
      sessionId = event.thread_id.trim();
    }
    if (event.type === 'item.completed' && item.type === 'agent_message' && (item.phase == null || item.phase === 'final_answer') && typeof item.text === 'string') answer = item.text;
    if (event.type === 'turn.completed') { completed = true; usage = asObject(event.usage); }
    if (event.type === 'turn.failed') throw cliFailure(JSON.stringify(event.error), 'codex');
  }
  if (!completed || !answer.trim()) throw new StudioError('MODEL_RESPONSE', 'Codex 没有返回完整答复。');
  if (fileReply) {
    answer = codexFileAnswer(answer);
    if (!answer.trim()) {
      throw new StudioError('MODEL_RESPONSE', 'Codex 最终答复未满足文件协议，未执行任何草稿。');
    }
  }
  return {
    answer,
    input: count(usage.input_tokens),
    output: count(usage.output_tokens),
    cached: count(usage.cached_input_tokens ?? asObject(usage.input_tokens_details).cached_tokens),
    ...(sessionId ? { sessionId } : {}),
  };
}

function parseClaude(output: string): ModelResponse {
  const response = parseJson(output);
  if (response.is_error) throw cliFailure(String(response.result || ''), 'claude-code');
  const usage = asObject(response.usage);
  const input = count(usage.input_tokens);
  const cacheRead = count(usage.cache_read_input_tokens);
  const sessionId = typeof response.session_id === 'string' && response.session_id.trim() ? response.session_id.trim() : null;
  return {
    ...answerOf(
      response.result,
      input === null ? null : input + (count(usage.cache_creation_input_tokens) ?? 0) + (cacheRead ?? 0),
      usage.output_tokens,
      cacheRead,
    ),
    ...(sessionId ? { sessionId } : {}),
  };
}

export function parseAgyAnswer(response: Json): ModelResponse {
  const usage = asObject(response.usage);
  const input = count(usage.input_tokens);
  const uncachedInput = usage.cached_tokens == null
    && (usage.cache_read_input_tokens != null || usage.cache_read_tokens != null);
  const cached = count(usage.cached_tokens ?? usage.cache_read_input_tokens ?? usage.cache_read_tokens);
  const cacheCreation = count(usage.cache_creation_input_tokens);
  return answerOf(response.response, input === null ? null : input + (uncachedInput ? (cached ?? 0) + (cacheCreation ?? 0) : 0), usage.output_tokens, cached);
}

function answerOf(answer: unknown, input: unknown, output: unknown, cached: unknown = null): ModelResponse {
  if (typeof answer !== 'string' || !answer.trim()) throw new StudioError('MODEL_RESPONSE', '模型没有返回可用正文。');
  return { answer, input: count(input), output: count(output), cached: count(cached) };
}

const sessionKeys = new Map<ApiId,string>();
const connectionCache = new Map<ExternalProvider,Connection>();
const cliChecks = new Map<CliId,Promise<Connection>>();
const cliErrors = new Map<CliId,string>();
const quotaCache = new Map<string,{ value: ProviderQuota; at: number }>();

function validResetIso(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 1e9) {
    const ms = value > 1e12 ? value : value * 1000;
    return new Date(ms).toISOString();
  }
  if (typeof value === 'string' && value.trim()) {
    const ts = Date.parse(value);
    if (Number.isFinite(ts) && ts > 86400_000) return new Date(ts).toISOString();
  }
  return null;
}

export function parseCodexRateLimits(payload: unknown): ProviderQuota {
  const checkedAt = new Date().toISOString();
  const root = asObject(payload);
  const limits = asObject(root.rateLimits);
  const windows: QuotaWindow[] = [];
  const addWindow = (id: string, label: string, raw: unknown) => {
    const item = asObject(raw);
    const used = typeof item.usedPercent === 'number' && Number.isFinite(item.usedPercent) ? Math.max(0, Math.min(100, Math.round(item.usedPercent))) : null;
    if (used === null) return;
    const remaining = Math.max(0, 100 - used);
    windows.push({
      id,
      label,
      usedPercent: used,
      remainingPercent: remaining,
      resetAt: validResetIso(item.resetsAt),
      exhausted: used >= 100,
    });
  };
  addWindow('primary', '5 小时额度', limits.primary);
  addWindow('secondary', '7 天额度', limits.secondary);
  const exhaustedWindows = windows.filter(w => w.exhausted);
  const reached = root.ordinaryUsageAllowed === false || Boolean(limits.rateLimitReachedType) || exhaustedWindows.length > 0;
  const resetCandidates = (exhaustedWindows.length ? exhaustedWindows : windows).map(w => w.resetAt).filter((v): v is string => Boolean(v)).sort();
  return {
    provider: 'codex',
    checkedAt,
    source: windows.length ? 'official' : 'unavailable',
    available: windows.length ? !reached : null,
    resetAt: reached ? (resetCandidates[0] ?? null) : (windows[0]?.resetAt ?? null),
    windows,
    note: typeof limits.planType === 'string' ? `官方 Codex（${limits.planType}）实时窗口` : undefined,
  };
}

export function parseAgyUsage(output: string): ProviderQuota {
  const checkedAt = new Date().toISOString();
  const parsed = parseJson(output);
  const data = asObject(asObject(parsed.command).data);
  const groups = list(data.groups).map(asObject);
  const windows: QuotaWindow[] = [];
  for (const group of groups) {
    const groupName = String(group.name || '');
    for (const rawBucket of list(group.buckets)) {
      const bucket = asObject(rawBucket);
      const frac = typeof bucket.remaining_fraction === 'number' && Number.isFinite(bucket.remaining_fraction) ? bucket.remaining_fraction : null;
      const remaining = frac === null ? null : Math.max(0, Math.min(100, Math.round(frac * 100)));
      const win = String(bucket.window || bucket.id || '');
      const label = `${groupName ? groupName + ' · ' : ''}${win === '5h' ? '5 小时' : win === 'weekly' ? '周额度' : String(bucket.name || win)}`;
      windows.push({
        id: String(bucket.id || label),
        label,
        group: groupName || null,
        remainingPercent: remaining,
        usedPercent: remaining === null ? null : 100 - remaining,
        resetAt: validResetIso(bucket.reset_time),
        exhausted: remaining !== null && remaining <= 0,
      });
    }
  }
  const exhaustedWindows = windows.filter(w => w.exhausted);
  const resetCandidates = exhaustedWindows.map(w => w.resetAt).filter((v): v is string => Boolean(v)).sort();
  return {
    provider: 'antigravity',
    checkedAt,
    source: windows.length ? 'official' : 'unavailable',
    available: windows.length ? exhaustedWindows.length === 0 : null,
    resetAt: resetCandidates[0] ?? (windows.map(w => w.resetAt).filter((v): v is string => Boolean(v)).sort()[0] ?? null),
    windows,
    note: '官方 Antigravity 实时窗口',
  };
}

function codexRateLimits(executable: string, cwd: string, codexHome?: string): Promise<ProviderQuota> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable,['app-server','--listen','stdio://',...codexConfig],
      {cwd,env:cliEnvironment('codex',codexHome),windowsHide:true,stdio:['pipe','pipe','pipe']});
    const reader = createInterface({input:child.stdout});
    let stderr = '';
    let settled = false;
    const finish = (error: Error | null, result?: ProviderQuota) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(result!);
      reader.close();
      child.stdin.destroy();
      child.kill();
    };
    const timer = setTimeout(() => finish(new StudioError('MODEL_TIMEOUT', '读取 Codex 实时额度超时。')), 15000);
    const send = (method: string, id?: number, params?: Json) => child.stdin.write(JSON.stringify({id,method,params})+'\n');
    child.stdin.on('error',() => {});
    child.stderr.setEncoding('utf8').on('data',chunk => { if (stderr.length < 12000) stderr += chunk; });
    child.once('error',() => finish(new StudioError('MODEL_OFFLINE', '无法启动 Codex。')));
    child.once('close',() => finish(cliFailure(stderr, 'codex')));
    reader.on('line',line => {
      let wire: Json;
      try { wire = asObject(JSON.parse(line)); } catch { return; }
      if (![1,2].includes(Number(wire.id))) return;
      if (wire.error) return finish(cliFailure(String(asObject(wire.error).message || ''), 'codex'));
      if (wire.id === 1) {
        send('initialized');
        send('account/rateLimits/read',2,{});
      } else {
        finish(null, parseCodexRateLimits(wire.result));
      }
    });
    send('initialize',1,{clientInfo:{name:'ai_studio',title:'AI Studio',version:'0.4.2'}});
  });
}

function filterQuotaForModel(quota: ProviderQuota, model?: string): ProviderQuota {
  if (!model || quota.provider !== 'antigravity' || !quota.windows.length) return quota;
  const isThirdParty = /^(claude|gpt)/i.test(model);
  const matching = quota.windows.filter(w => {
    const g = (w.group || w.label || '').toLowerCase();
    return isThirdParty ? g.includes('claude') || g.includes('gpt') : g.includes('gemini');
  });
  if (!matching.length) return quota;
  const exhausted = matching.filter(w => w.exhausted);
  const resetCandidates = (exhausted.length ? exhausted : matching).map(w => w.resetAt).filter((v): v is string => Boolean(v)).sort();
  return {
    ...quota,
    available: exhausted.length === 0,
    resetAt: exhausted.length ? (resetCandidates[0] ?? null) : (matching[0]?.resetAt ?? null),
    windows: matching,
  };
}

export async function providerQuota(provider: ExternalProvider, options?: { refresh?: boolean; model?: string; codexHome?: string }): Promise<ProviderQuota> {
  const checkedAt = new Date().toISOString();
  const cacheKey = options?.codexHome ?? provider;
  const cached = quotaCache.get(cacheKey);
  if (!options?.refresh && cached && Date.now() - cached.at < 15_000) {
    return filterQuotaForModel(cached.value, options?.model);
  }
  let result: ProviderQuota;
  if (provider === 'codex' || provider === 'antigravity') {
    const executable = await findCli(provider);
    if (!executable) {
      result = { provider, checkedAt, source: 'unavailable', available: null, resetAt: null, windows: [], note: '未检测到官方客户端' };
    } else {
      try {
        result = await scratch(async cwd => {
          if (provider === 'codex') return codexRateLimits(executable, cwd, options?.codexHome);
          const output = await runCli(provider, executable, ['usage', '--json'], cwd, 15000);
          return parseAgyUsage(output);
        });
      } catch (error) {
        result = {
          provider,
          checkedAt,
          source: 'unavailable',
          available: null,
          resetAt: error instanceof StudioError ? (error.meta?.resetAt ?? null) : null,
          windows: [],
          note: error instanceof StudioError ? error.message : '无法读取官方实时额度',
        };
      }
    }
  } else {
    result = { provider, checkedAt, source: 'unavailable', available: null, resetAt: null, windows: [], note: '官方暂未提供免调用的实时额度查询接口' };
  }
  quotaCache.set(cacheKey, { value: result, at: Date.now() });
  return filterQuotaForModel(result, options?.model);
}

export async function allProviderQuotas(refresh = false): Promise<Record<string, ProviderQuota>> {
  const targets: ExternalProvider[] = ['codex', 'antigravity'];
  const entries = await Promise.all(targets.map(async provider => [provider, await providerQuota(provider, { refresh })] as const));
  return Object.fromEntries(entries);
}

export async function desktopInstallations(studioRoot: string) {
  const home = homedir();
  const localRoots = [...new Set([process.env.LOCALAPPDATA,join(home,'AppData','Local')].filter((path): path is string => Boolean(path)))];
  const locations = [...localRoots.map(local=>join(local,'Programs')), ...(process.env.ProgramFiles ? [process.env.ProgramFiles] : [])];
  const aliases = (file: string) => localRoots.map(local=>join(local,'Microsoft','WindowsApps',file));
  const entries = await readdir(studioRoot,{withFileTypes:true}).catch(() => []);
  const checks: Record<string,string[]> = {
    codex: [...aliases('codex.exe'), ...locations.map(dir=>join(dir,'Codex','Codex.exe'))],
    'claude-code': [...localRoots.map(local=>join(local,'AnthropicClaude','Claude.exe')), ...aliases('claude.exe'), ...locations.map(dir=>join(dir,'Claude','Claude.exe'))],
    antigravity: [...aliases('agy.exe'), join(home,'.local','bin','agy.exe'), ...locations.map(dir=>join(dir,'Antigravity','Antigravity.exe'))],
    dsh: locations.map(dir=>join(dir,'DeepSeek Harness','DeepSeek Harness.exe')),
    ollama: [
      ...locations.map(dir=>join(dir,'Ollama','ollama.exe')),
      ...entries.filter(entry=>entry.isDirectory() && /^ollama-[\d.]+$/.test(entry.name)).map(entry=>join(studioRoot,entry.name,'ollama.exe')),
    ],
  };
  const matches = await Promise.all(Object.entries(checks).map(async ([id, paths]) => [id,(await Promise.all(paths.map(async path => (await stat(path).catch(()=>null))?.isFile() || false))).some(Boolean)] as const));
  const result = Object.fromEntries(matches);
  const [codex,claude,agy] = await Promise.all([findCli('codex'),findCli('claude-code'),findCli('antigravity')]);
  result.antigravity ||= Boolean(agy);
  result.codex ||= Boolean(codex);
  result['claude-code'] ||= Boolean(claude);
  return result;
}
function credential(provider: ApiId) {
  return sessionKeys.get(provider) || process.env[externalClients[provider].setup]?.trim();
}

async function cloudRequest(provider: ApiId, path: string, timeout: number, data?: object, key = credential(provider), externalSignal?: AbortSignal, baseUrl?: string) {
  if (externalSignal?.aborted) throw new StudioError('RUN_STOPPED', '已停止当前运行。');
  if (!key) throw new StudioError('MODEL_AUTH', '请先在部署页连接此服务。');
  const headers: Record<string,string> = {'Content-Type':'application/json'};
  if (provider === 'anthropic-api') {
    headers['x-api-key'] = key;
    headers['anthropic-version'] = '2023-06-01';
  } else if (provider === 'gemini-api') headers['x-goog-api-key'] = key;
  else headers.Authorization = 'Bearer '+key;
  const timeoutSignal = AbortSignal.timeout(timeout);
  const signal = externalSignal ? AbortSignal.any([timeoutSignal, externalSignal]) : timeoutSignal;
  let response: Response;
  try {
    const endpoint = provider === 'compatible-api' ? normalizeBaseUrl(baseUrl) : cloudEndpoints[provider];
    response = await fetch(endpoint+path,{headers,signal,redirect:'error',
      ...(data ? {method:'POST',body:JSON.stringify(data)} : {})});
  } catch {
    if (externalSignal?.aborted) throw new StudioError('RUN_STOPPED', '已停止当前运行。');
    throw timeoutSignal.aborted ? new StudioError('MODEL_TIMEOUT','外部服务请求超时。')
      : new StudioError('MODEL_CONNECTION','无法连接供应商的官方接口。');
  }
  if (!response.ok) {
    const retryHeader = response.headers.get('retry-after');
    let retryAfterMs: number | null = null;
    let resetAt: string | null = null;
    if (retryHeader) {
      const secs = Number(retryHeader);
      if (Number.isFinite(secs) && secs >= 0) {
        retryAfterMs = Math.round(secs * 1000);
        resetAt = new Date(Date.now() + retryAfterMs).toISOString();
      } else {
        const ts = Date.parse(retryHeader);
        if (Number.isFinite(ts)) {
          resetAt = new Date(ts).toISOString();
          retryAfterMs = Math.max(0, ts - Date.now());
        }
      }
    }
    const rawBody = await response.text().then(t => t.slice(0, 4096)).catch(() => '');
    const detail = sanitizeDiagnostic(rawBody);
    const bodyHint = parseResetHint(rawBody);
    const meta = { resetAt: resetAt ?? bodyHint.resetAt, retryAfterMs: retryAfterMs ?? bodyHint.retryAfterMs, detail: detail || null, provider };
    if ([401,403].includes(response.status)) throw new StudioError('MODEL_AUTH','供应商拒绝授权，请检查凭据权限。' + (detail ? `（${detail}）` : ''), meta);
    if (response.status === 404 && /model/i.test(rawBody)) throw new StudioError('MODEL_NOT_FOUND','当前账号无法调用这个模型，请刷新清单并重新选择。', meta);
    if (response.status === 402 || /insufficient[_ ]?quota|exceeded your|credit balance|billing|\bquota\b|usage[_ ]?limit/i.test(rawBody)) {
      const resetTip = meta.resetAt ? `预计重置时间：${meta.resetAt}。` : '';
      throw new StudioError('MODEL_QUOTA', `账号额度不足。${resetTip}` + (detail ? `（${detail}）` : ''), meta);
    }
    if ([429,503].includes(response.status)) throw new StudioError('MODEL_BUSY','服务暂时繁忙或触发频率限制，可稍后重试。' + (detail ? `（${detail}）` : ''), meta);
    throw new StudioError('MODEL_HTTP',`供应商接口返回 HTTP ${response.status}。` + (detail ? `（${detail}）` : ''), meta);
  }
  let rawText = '';
  try {
    rawText = await response.text();
  } catch {
    if (externalSignal?.aborted) throw new StudioError('RUN_STOPPED', '已停止当前运行。');
    if (timeoutSignal.aborted) throw new StudioError('MODEL_TIMEOUT', '外部服务响应体读取超时。');
    rawText = '';
  }
  const ct = response.headers.get('content-type') || 'unknown';
  if (/text\/event-stream/i.test(ct) || /^\s*(?::[^\r\n]*\r?\n)*data:\s*\{/m.test(rawText)) {
    let contentAcc = '';
    let reasoningAcc = '';
    let finishReason = 'stop';
    let lastUsage: Json = {};
    const toolMap = new Map<number, { id: string; type: string; function: { name: string; arguments: string } }>();
    for (const rawLine of rawText.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      let chunk: Json;
      try { chunk = asObject(JSON.parse(payload)); }
      catch { continue; }
      if (chunk.usage && typeof chunk.usage === 'object') lastUsage = asObject(chunk.usage);
      const ch = asObject(list(chunk.choices)[0]);
      if (typeof ch.finish_reason === 'string' && ch.finish_reason) finishReason = ch.finish_reason;
      const delta = asObject(ch.delta);
      if (typeof delta.content === 'string') contentAcc += delta.content;
      if (typeof delta.reasoning_content === 'string') reasoningAcc += delta.reasoning_content;
      for (const tcRaw of list(delta.tool_calls)) {
        const tc = asObject(tcRaw);
        const idx = typeof tc.index === 'number' ? tc.index : 0;
        const cur = toolMap.get(idx) ?? { id: '', type: 'function', function: { name: '', arguments: '' } };
        if (typeof tc.id === 'string' && tc.id) cur.id += tc.id;
        if (typeof tc.type === 'string' && tc.type) cur.type = tc.type;
        const fn = asObject(tc.function);
        if (typeof fn.name === 'string' && fn.name) cur.function.name += fn.name;
        if (typeof fn.arguments === 'string' && fn.arguments) cur.function.arguments += fn.arguments;
        toolMap.set(idx, cur);
      }
    }
    if (contentAcc || reasoningAcc || toolMap.size > 0 || Object.keys(lastUsage).length > 0) {
      const orderedTools = [...toolMap.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
      return {
        choices: [{
          finish_reason: finishReason,
          message: {
            role: 'assistant',
            content: contentAcc,
            ...(reasoningAcc ? { reasoning_content: reasoningAcc } : {}),
            ...(orderedTools.length ? { tool_calls: orderedTools } : {}),
          },
        }],
        usage: lastUsage,
      };
    }
  }
  try { return asObject(JSON.parse(rawText)); }
  catch {
    const preview = sanitizeDiagnostic(rawText.slice(0, 160));
    throw new StudioError('MODEL_RESPONSE', `供应商未返回有效的结构化数据（HTTP ${response.status}，${ct}，len=${rawText.length}${preview ? `，${preview}` : ''}）。`);
  }
}

async function connectCli(provider: CliId) {
  const pending = cliChecks.get(provider);
  if (pending) return pending;
  const checking = checkCli(provider).then(ready => {
    cliErrors.delete(provider);
    return ready;
  }).catch(error => {
    connectionCache.delete(provider);
    cliErrors.set(provider,error instanceof StudioError ? error.message : '无法验证客户端授权。');
    throw error;
  }).finally(() => cliChecks.delete(provider));
  cliChecks.set(provider,checking);
  return checking;
}


export async function probeAntigravityAcp(signal?: AbortSignal) {
  const executable = await findCli('antigravity');
  if (!executable) throw new StudioError('MODEL_OFFLINE', '未找到支持 ACP 的 Antigravity CLI。');
  const start = Date.now();
  return scratch(async cwd => {
    const agents = join(cwd, '.agents', 'agents');
    await mkdir(agents, { recursive: true });
    await writeFile(join(agents, 'mesh-acp-probe.md'), [
      '---', 'name: mesh-acp-probe', 'description: MESH readonly ACP transport check',
      'tools: []', 'mainAgent: true', 'subagent: false', 'commandExecutionPolicy: off', '---',
      'This session verifies transport only. Do not use tools or read files.',
    ].join('\n'), 'utf8');
    const result = await readOnlyAcpPrompt({
      executable, args: ['acp', '--sandbox', '--agent', 'mesh-acp-probe', '--disable-telemetry', '--log-file', join(cwd, 'acp.log')],
      cwd, env: cliEnvironment('antigravity'), timeoutMs: 35_000, signal, terminate: killProcessTree,
      prompt: 'Transport check. Reply with exactly MESH_ACP_OK and no tools.',
    });
    if (result.answer !== 'MESH_ACP_OK') throw new StudioError('MODEL_RESPONSE', 'ACP 已收到回复，但未匹配试验回执。');
    return { passed: true, protocolVersion: result.protocolVersion, agentName: result.agentName, durationMs: Date.now() - start };
  });
}

const grokModelToken = /^(?:[a-z0-9_-]+\/)?grok(?:-[a-z0-9][a-z0-9._:-]*|[0-9][a-z0-9._:-]*)$/i;
const grokFallbackModels: CatalogEntry[] = [{ id: 'default', name: 'Grok Build 默认模型', efforts: ['default'] }];

export function parseGrokModels(output: string): CatalogEntry[] {
  const cleaned = output.replace(/\x1b\[[0-9;]*m/g, '').trim();
  if (!cleaned) return [];
  if (cleaned.startsWith('[') || cleaned.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(cleaned);
      const rawItems = Array.isArray(parsed)
        ? parsed
        : Array.isArray(asObject(parsed).models)
          ? list(asObject(parsed).models)
          : Array.isArray(asObject(parsed).data)
            ? list(asObject(parsed).data)
            : [];
      const entries = rawItems.flatMap(raw => {
        if (typeof raw === 'string') {
          const id = raw.trim();
          return validModel.test(id) ? [{ id, name: id, efforts: ['default'] }] : [];
        }
        const item = asObject(raw);
        const id = String(item.id ?? item.model ?? item.slug ?? '').trim();
        if (!validModel.test(id)) return [];
        const label = String(item.displayName ?? item.display_name ?? item.name ?? id).trim().slice(0, 120) || id;
        return [{ id, name: label, efforts: ['default'] }];
      });
      return catalog(entries);
    } catch {}
  }
  const entries: CatalogEntry[] = [];
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim().replace(/^[*•>✓✔-]\s+/, '').trim();
    if (!line) continue;
    const tabIdx = line.indexOf('\t');
    let token: string;
    let rest: string;
    if (tabIdx > 0) {
      token = line.slice(0, tabIdx).trim();
      rest = line.slice(tabIdx + 1).trim();
    } else {
      const match = line.match(/^(\S+)(?:\s+(.*))?$/);
      if (!match) continue;
      token = match[1].replace(/[:,]+$/, '');
      rest = (match[2] ?? '').replace(/^[-–—:]\s+/, '').trim();
    }
    if (!grokModelToken.test(token) || !validModel.test(token)) continue;
    const name = rest && !/^\([^)]+\)$/.test(rest) ? rest.slice(0, 120) : token;
    entries.push({ id: token, name, efforts: ['default'] });
  }
  return catalog(entries);
}

export function parseGrokWhoamiEmail(output: string): string | undefined {
  const cleaned = output.replace(/\x1b\[[0-9;]*m/g, '').trim();
  if (!cleaned) return undefined;
  const emailRe = /\b([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/;
  if (cleaned.startsWith('{')) {
    try {
      const parsed = asObject(JSON.parse(cleaned));
      for (const candidate of [parsed.email, asObject(parsed.user).email, asObject(parsed.account).email]) {
        if (typeof candidate === 'string') {
          const hit = candidate.trim().match(emailRe);
          if (hit && hit[1].length <= 254) return hit[1];
        }
      }
    } catch {}
  }
  const match = cleaned.match(emailRe);
  return match && match[1].length <= 254 ? match[1] : undefined;
}

export async function grokBuildAvailability(): Promise<{
  installed: boolean;
  loggedIn: boolean;
  executablePath: string | null;
  desktopOnlyDetected: boolean;
  reason: string;
}> {
  const { executablePath, desktopOnlyDetected } = await inspectGrokBuildCli();
  const installed = Boolean(executablePath);
  const loggedIn = installed && existsSync(join(homedir(), '.grok', 'auth.json'));
  let reason: string;
  if (loggedIn) {
    reason = '已检测到 Grok Build CLI 且已完成本机登录，可直接连接。';
  } else if (installed) {
    reason = '已检测到 Grok Build CLI，但尚未检测到登录凭据，请先在终端运行 grok login。';
  } else if (desktopOnlyDetected) {
    reason = '仅检测到 Grok Build / Cursor 桌面端启动器，未安装官方 grok CLI；请安装官方 CLI（~/.grok/bin/grok.exe）后再连接。';
  } else {
    reason = '未检测到 Grok Build CLI，请先安装官方 grok CLI 并运行 grok login。';
  }
  return { installed, loggedIn, executablePath, desktopOnlyDetected, reason };
}

export async function getGrokCliCatalog(run: (args: string[], timeout: number) => Promise<string>): Promise<Connection> {
  const [modelsRes, whoamiRes] = await Promise.allSettled([
    run(['models'], 10_000),
    run(['whoami'], 8_000),
  ]);
  const isUnauthText = (text: string) => /\b(not logged in|not authenticated|login required|unauthorized)\b/i.test(text);
  for (const res of [modelsRes, whoamiRes]) {
    if (res.status === 'rejected' && res.reason instanceof StudioError && res.reason.code === 'MODEL_AUTH') {
      throw res.reason;
    }
    if (res.status === 'fulfilled' && isUnauthText(res.value)) {
      throw new StudioError('MODEL_AUTH', '请先在官方 Grok Build 运行 grok login，再刷新连接。');
    }
  }
  const parsedModels = modelsRes.status === 'fulfilled' ? parseGrokModels(modelsRes.value) : [];
  const models = parsedModels.length ? parsedModels : grokFallbackModels;
  const email = whoamiRes.status === 'fulfilled' ? parseGrokWhoamiEmail(whoamiRes.value) : undefined;
  return { method: 'Grok Build 本机官方登录', models, ...(email ? { email } : {}) };
}

// Ask the authenticated CLI for the same per-model choices offered by its SDK. Send a
// control frame only, never a user turn. Do not persist a conversation or enable tools.
export async function getClaudeCliCatalog(run: (args: string[], timeout: number, input?: string) => Promise<string>): Promise<Connection> {
  const status = parseJson(await run(['auth','status','--json'], 10000));
  if (status.loggedIn !== true) throw new StudioError('MODEL_AUTH','请先在 Claude Code 完成授权。');
  const email = typeof status.email === 'string' ? status.email.trim() : '';
  const requestId = 'mesh-catalog';
  const input = JSON.stringify({ type:'control_request', request_id:requestId, request:{ subtype:'initialize' } }) + '\n';
  const output = await run([
    '-p', '--no-session-persistence', '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--verbose', '--tools', '', ...claudeIsolationArgs(false),
  ], 15000, input);
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim().startsWith('{')) continue;
    let frame: Json;
    try { frame = parseJson(line); } catch { continue; }
    const response = asObject(frame.response);
    if (frame.type !== 'control_response' || response.request_id !== requestId) continue;
    if (response.subtype !== 'success') break;
    const body = asObject(response.response);
    const identity = asObject(body.account).email;
    if (email && typeof identity === 'string' && identity.trim() && email.toLowerCase() !== identity.trim().toLowerCase()) {
      throw new StudioError('MODEL_RESPONSE', '读取模型时 Claude Code 账号发生变化，请核对登录后重试。');
    }
    const models = catalog(list(body.models).flatMap(item => {
      const row = asObject(item);
      if (typeof row.value !== 'string' || !validModel.test(row.value)) return [];
      const id = row.value;
      const label = typeof row.displayName === 'string' ? row.displayName.trim() : '';
      const name = id === 'default' ? 'Claude Code 默认模型' : label.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 100) || id;
      const levels = row.supportsEffort === false ? [] : list(row.supportedEffortLevels);
      const efforts = ['default', ...['low','medium','high','xhigh','max'].filter(level => levels.includes(level))];
      return [{ id, name, efforts }];
    }));
    if (!models.length) break;
    return { method:'Claude Code 授权', models, ...(email ? { email } : {}) };
  }
  // A transient CLI failure must not overwrite a previously working catalog with guessed aliases.
  throw new StudioError('MODEL_RESPONSE', 'Claude Code 未返回有效的模型目录。请检查客户端版本后刷新模型。');
}

async function checkCli(provider: CliId) {
  if (provider === 'grok-build') {
    const availability = await grokBuildAvailability();
    if (!availability.executablePath) {
      throw new StudioError('MODEL_OFFLINE', availability.desktopOnlyDetected
        ? '仅检测到 Grok Build 桌面端启动器，未安装官方 grok CLI。请先安装官方 CLI 后再连接。'
        : '未找到 Grok Build CLI。请从官网安装，确保 grok-build 或 grok 命令可用后再连接。');
    }
    if (!availability.loggedIn) {
      throw new StudioError('MODEL_AUTH', '请先在官方 Grok Build 运行 grok login，再刷新连接。');
    }
    const executable = availability.executablePath;
    return scratch(cwd => getGrokCliCatalog((args, timeout) => runCli('grok-build', executable, args, cwd, timeout)));
  }
  const executable = await findCli(provider);
  if (!executable) throw new StudioError('MODEL_OFFLINE', '尚未检测到官方客户端，请先安装后刷新。');
  return scratch(async cwd => {
    if (provider === 'codex') return codexCatalog(executable,cwd);
    if (provider === 'antigravity') {
      const output = await runCli(provider,executable,['models'],cwd,15000);
      const models = catalog(output.split(/\r?\n/).flatMap(line => {
        const [id,name] = line.trim().split('\t',2);
        return name && !id.includes('-orchestrator') ? [{id,name}] : [];
      }));
      if (!models.length) throw new StudioError('MODEL_AUTH','请先使用 agy 登录 Google 账户，再重新检测。');
      return {method:'Antigravity CLI 登录',models};
    }
    return getClaudeCliCatalog((args, timeout, input) => runCli(provider, executable, args, cwd, timeout, input));
  });
}

async function connectApi(provider: ApiId, key?: string, config: ModelExecution = {}) {
  if (config.manualModels?.length) {
    return { method: '手动登记模型，调用权限将在首次使用时核验', models: catalog(config.manualModels.map(id => ({ id, name: id }))) };
  }
  const response = await cloudRequest(provider,provider === 'gemini-api' ? '/models?pageSize=100' : '/models',12000,undefined,key,undefined,config.baseUrl);
  const entries = provider === 'gemini-api'
    ? list(response.models).map(asObject).filter(item => list(item.supportedGenerationMethods).includes('generateContent')).map(item => ({
      id:String(item.name || '').replace(/^models\//,''),name:String(item.displayName || item.name || '').slice(0,120),
    }))
    : list(response.data).map(asObject).filter(item => provider !== 'openai-api' || /^(gpt-|o[1-9])/.test(String(item.id))).map(item => ({
      id:String(item.id || ''),name:String(item.display_name || item.name || item.id || '').slice(0,120),
    }));
  const models = catalog(entries);
  if (!models.length) throw new StudioError('MODEL_RESPONSE','供应商未返回可用模型。');
  return {method:'API 密钥',models};
}

export async function externalStatus() {
  return Promise.all(Object.entries(externalClients).map(async ([id, client]) => {
    const provider = id as ExternalProvider;
    if (isHarnessProvider(provider)) {
      // Connected only when the isolated runtime is ready to execute; anything else says what is missing.
      const availability = await harnessAvailability(provider);
      const connected = connectionCache.get(provider);
      return { id, ...client, status: availability.state === 'ready' ? (connected ? 'connected' : 'detected') : availability.state === 'needs_probe' ? 'detected' : 'missing',
        harnessState: availability.state, connection: connected, message: availability.state === 'ready' ? undefined : availability.reason };
    }
    const status = client.kind === 'cli'
      ? (await findCli(provider as CliId) ? 'detected' : 'missing')
      : credential(provider as ApiId) ? 'detected' : 'unconfigured';
    const connected = connectionCache.get(provider);
    return {id,...client,status:connected && status === 'detected' ? 'connected' : status,connection:connected,
      message:client.kind === 'cli' && status === 'detected' ? cliErrors.get(provider as CliId) : undefined};
  }));
}

export async function connectDetectedClients() {
  await Promise.allSettled(cliProviders.map(async provider => {
    if (connectionCache.has(provider) || !await findCli(provider)) return;
    await connectExternal(provider);
  }));
  return externalStatus();
}

export async function connectExternal(provider: unknown, key?: unknown) {
  if (!isExternalProvider(provider)) throw new StudioError('INVALID_PROVIDER','未知的外部工具。');
  const api = isApi(provider);
  if (key !== undefined && (!api || typeof key !== 'string' || !/^[\x21-\x7E]{8,1000}$/.test(key))) {
    throw new StudioError('INVALID_INPUT','请输入有效的 API 密钥。');
  }
  const ready = isHarnessProvider(provider) ? await connectHarness(provider)
    : api ? await connectApi(provider,typeof key === 'string' ? key : undefined) : await connectCli(provider as CliId);
  if (api && typeof key === 'string') sessionKeys.set(provider,key);
  connectionCache.set(provider,ready);
  return ready;
}

export function configuredExternalModel(provider: ExternalProvider, id: string) {
  const model = validModel.test(id) && connectionCache.get(provider)?.models.find(item => item.id === id);
  if (!model) throw new StudioError('MODEL_NOT_FOUND','请先连接工具，再从它的可用模型里选择。');
  return model;
}

export async function discoverAccountModels(provider: ExternalProvider, execution: ModelExecution): Promise<Connection> {
  if (isHarnessProvider(provider)) {
    const found = await connectHarness(provider);
    connectionCache.set(provider, found);
    return found;
  }
  if (!isCli(provider)) {
    if (!execution.apiKey) throw new StudioError('MODEL_AUTH', '请为这个连接输入 API 密钥。');
    return connectApi(provider, execution.apiKey, execution);
  }
  if (provider === 'codex') {
    if (!execution.codexHome) throw new StudioError('MODEL_AUTH', '此连接没有独立 Codex 登录目录。');
    if (!existsSync(join(execution.codexHome, 'auth.json'))) throw new StudioError('MODEL_AUTH', '请先完成这个连接的 Codex 授权。');
    const executable = await findCli('codex');
    if (!executable) throw new StudioError('MODEL_OFFLINE', '未找到官方 Codex。');
    const connection = await scratch(cwd => codexCatalog(executable, cwd, execution.codexHome));
    const cache = await readFile(join(execution.codexHome, 'models_cache.json'), 'utf8').then(JSON.parse).catch(() => null);
    return { ...connection, models: applyCodexCache(connection.models, cache) };
  }
  if (provider === 'antigravity') {
    const executable = await findCli(provider);
    if (!executable) throw new StudioError('MODEL_OFFLINE', '未找到官方 Antigravity。');
    const models = await scratch(async cwd => parseAgyCatalog(await runCli(provider, executable, ['models'], cwd, 15000)));
    if (!models.length) throw new StudioError('MODEL_AUTH', '请在官方 Antigravity 完成登录，再刷新模型。');
    return { models, method: 'Antigravity 官方共享登录' };
  }
  if (provider === 'claude-code') {
    const executable = await findCli('claude-code');
    if (!executable) throw new StudioError('MODEL_OFFLINE', '尚未检测到官方 Claude Code，请先安装后刷新。');
    return scratch(cwd => getClaudeCliCatalog((args, timeout, input) => runCli('claude-code', executable, args, cwd, timeout, input, execution.claudeHome)));
  }
  return checkCli(provider);
}

const allowedAuthHosts = new Set([
  'x.ai', 'console.x.ai', 'accounts.x.ai', 'openrouter.ai', 'www.volcengine.com', 'bailian.console.aliyun.com', 'platform.moonshot.cn', 'open.bigmodel.cn',
  'auth.openai.com',
  'chatgpt.com',
  'platform.openai.com',
  'claude.ai',
  'console.anthropic.com',
  'aistudio.google.com',
  'accounts.google.com',
  'platform.deepseek.com',
]);

export type BrowserChoice = 'auto' | 'chrome' | 'edge' | 'default';

function findWindowsBrowser(choice: BrowserChoice = 'auto'): { exe: string; label: string } | null {
  if (process.platform !== 'win32') return null;
  const localApp = process.env.LOCALAPPDATA || '';
  const chromeCandidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    localApp ? join(localApp, 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
  ].filter(Boolean);
  const edgeCandidates = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    localApp ? join(localApp, 'Microsoft', 'Edge', 'Application', 'msedge.exe') : '',
  ].filter(Boolean);
  const pickFirst = (list: string[], label: string) => {
    for (const exe of list) {
      if (existsSync(exe)) return { exe, label };
    }
    return null;
  };
  if (choice === 'chrome') return pickFirst(chromeCandidates, 'Google Chrome') ?? pickFirst(edgeCandidates, 'Microsoft Edge');
  if (choice === 'edge') return pickFirst(edgeCandidates, 'Microsoft Edge') ?? pickFirst(chromeCandidates, 'Google Chrome');
  if (choice === 'default') return null;
  return pickFirst(chromeCandidates, 'Google Chrome') ?? pickFirst(edgeCandidates, 'Microsoft Edge');
}

function officialAuthUrl(rawUrl: string) {
  let parsed: URL;
  try { parsed = new URL(rawUrl); } catch {
    throw new StudioError('INVALID_INPUT', '无效的官方登录地址。');
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port || !allowedAuthHosts.has(parsed.hostname.toLowerCase())) {
    throw new StudioError('INVALID_INPUT', '仅允许打开官方认证域名链接。');
  }
  return parsed.href;
}

function launchVisible(executable: string, args: string[]): Promise<boolean> {
  return new Promise(resolve => {
    try {
      const child = spawn(executable, args, { detached: true, stdio: 'ignore', windowsHide: false });
      child.once('spawn', () => { child.unref(); resolve(true); });
      child.once('error', () => resolve(false));
    } catch { resolve(false); }
  });
}

export type OfficialBrowserResult = { url: string; opened: boolean; browser: string; error?: string };

export async function openOfficialAuthUrlWithInfo(rawUrl: string, browser: BrowserChoice = 'auto'): Promise<OfficialBrowserResult> {
  const url = officialAuthUrl(rawUrl);
  if (process.env.AI_STUDIO_NO_BROWSER === '1') return { url, opened: false, browser: '', error: '当前环境已禁用自动打开浏览器。' };
  if (process.platform === 'win32') {
    const found = findWindowsBrowser(browser);
    if (found && await launchVisible(found.exe, [url])) return { url, opened: true, browser: found.label };
    if (await launchVisible('rundll32.exe', ['url.dll,FileProtocolHandler', url])) {
      return { url, opened: true, browser: '系统默认浏览器' };
    }
  } else if (await launchVisible(process.platform === 'darwin' ? 'open' : 'xdg-open', [url])) {
    return { url, opened: true, browser: '系统默认浏览器' };
  }
  return { url, opened: false, browser: '', error: '无法启动系统浏览器，可以复制官方链接后在浏览器打开。' };
}

export type CliLoginHandle = {
  authUrl: string | null;
  getAuthUrl: () => string | null;
  browserResult?: () => OfficialBrowserResult | undefined;
  needsCode?: () => boolean;
  submitCode?: (code: string) => boolean;
  done: Promise<void>;
  cancel: () => void;
};

function extractAuthUrl(text: string): string | null {
  const cleaned = text.replace(/\x1b\[[0-9;]*m/g, '');
  for (const match of cleaned.matchAll(/https:\/\/[^\s"'<>]+/g)) {
    try { return officialAuthUrl(match[0].replace(/[.,;)]+$/, '')); } catch {}
  }
  return null;
}

export async function startCliLoginSession(provider: CliId, codexHome?: string, services: {
  findExecutable?: typeof findCli;
  spawnLogin?: typeof spawn;
  openAuth?: typeof openOfficialAuthUrlWithInfo;
} = {}): Promise<CliLoginHandle> {
  const findExecutable = services.findExecutable ?? findCli;
  if (provider === 'antigravity') {
    const executable = await findExecutable('antigravity');
    if (!executable) throw new StudioError('MODEL_OFFLINE', '未找到官方 Antigravity，请先安装 Antigravity 客户端。');
    // 尝试唤起桌面客户端便于用户完成 Google 登录
    const home = homedir();
    const localRoots = [...new Set([process.env.LOCALAPPDATA, join(home, 'AppData', 'Local')].filter((p): p is string => Boolean(p)))];
    const guiCandidates = [
      ...localRoots.map(local => join(local, 'Programs', 'Antigravity', 'Antigravity.exe')),
      ...(process.env.ProgramFiles ? [join(process.env.ProgramFiles, 'Antigravity', 'Antigravity.exe')] : []),
    ];
    const gui = guiCandidates.find(existsSync);
    if (!gui || !await launchVisible(gui, [])) {
      throw new StudioError('MODEL_AUTH', '无法打开 Antigravity 客户端，请在官方客户端登录后重新连接。');
    }
    let cancelled = false;
    let pollTimer: NodeJS.Timeout | null = null;
    const deadline = Date.now() + 300_000;
    const done = new Promise<void>((resolve, reject) => {
      const check = async () => {
        if (cancelled) return reject(new StudioError('LOGIN_CANCELLED', '已取消登录。'));
        try {
          const models = await scratch(async cwd => parseAgyCatalog(await runCli('antigravity', executable, ['models'], cwd, 12000)));
          if (models.length > 0) return resolve();
        } catch {}
        if (Date.now() >= deadline) return reject(new StudioError('MODEL_TIMEOUT', '等待 Antigravity 登录超时，请重试。'));
        pollTimer = setTimeout(() => { void check(); }, 2000);
        pollTimer.unref();
      };
      pollTimer = setTimeout(() => { void check(); }, 1500);
      pollTimer.unref();
    });
    return {
      authUrl: null,
      getAuthUrl: () => null,
      done,
      cancel: () => {
        cancelled = true;
        if (pollTimer) clearTimeout(pollTimer);
      },
    };
  }

  const executable = await findExecutable(provider);
  if (!executable) {
    throw new StudioError('MODEL_OFFLINE', '未找到官方 ' + externalClients[provider].name + ' 客户端。');
  }
  const isolated = (provider === 'codex' || provider === 'claude-code') && codexHome;
  const cwd = isolated ? codexHome as string : tmpdir();
  if (isolated) await mkdir(codexHome, { recursive: true });
  const args = provider === 'codex'
    ? ['login', '-c', 'cli_auth_credentials_store="file"']
    : provider === 'grok-build' ? ['login'] : ['auth', 'login'];

  let authUrl: string | null = null;
  let browserResult: OfficialBrowserResult | undefined;
  let captured = '';
  let cancelled = false;
  let promptedForCode = false;
  let earlyFailure: Error | null = null;
  let resolveUrlReady: (() => void) | null = null;

  const launch = cliLaunch(executable, args);
  const child = (services.spawnLogin ?? spawn)(launch.executable, launch.args, {
    cwd,
    env: cliEnvironment(provider, codexHome),
    windowsHide: true,
    windowsVerbatimArguments: launch.windowsVerbatimArguments,
    stdio: [provider === 'claude-code' ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  });
  child.stdin?.on('error', () => {});

  const onChunk = (stream: 'stdout' | 'stderr') => {
    let unfinished = '';
    child[stream]?.setEncoding('utf8').on('data', (chunk: string) => {
      if (captured.length < 16000) captured += chunk;
      if (/paste code|authorization code|enter code/i.test(captured)) promptedForCode = true;
      if (authUrl || cancelled) return;
      const combined = unfinished + chunk;
      const end = Math.max(combined.lastIndexOf('\n'), combined.lastIndexOf('\r'), combined.search(/\s+$/));
      if (end < 0) { unfinished = combined.slice(-16_000); return; }
      unfinished = combined.slice(end + 1, end + 16_001);
      const found = extractAuthUrl(combined.slice(0, end + 1));
      if (!found) return;
      authUrl = found;
      resolveUrlReady?.();
      resolveUrlReady = null;
      void (services.openAuth ?? openOfficialAuthUrlWithInfo)(found).then(result => {
        browserResult = result;
      }).catch(() => {
        browserResult = { url: found, opened: false, browser: '', error: '无法启动系统浏览器，可以复制官方链接后在浏览器打开。' };
      });
    });
  };
  onChunk('stdout');
  onChunk('stderr');

  const timeout = setTimeout(() => {
    try { child.kill(); } catch {}
  }, 300_000);
  timeout.unref();

  const spawned = new Promise<void>((resolve, reject) => {
    child.once('spawn', () => resolve());
    child.once('error', () => {
      clearTimeout(timeout);
      reject(new StudioError('MODEL_AUTH', `无法启动 ${externalClients[provider].name} 官方登录程序。`));
    });
  });

  const done = new Promise<void>((resolve, reject) => {
    child.once('error', () => {
      clearTimeout(timeout);
      const err = new StudioError('MODEL_AUTH', `无法启动 ${externalClients[provider].name} 官方登录程序。`);
      earlyFailure = err;
      resolveUrlReady?.();
      reject(err);
    });
    child.once('close', code => {
      clearTimeout(timeout);
      if (cancelled) {
        resolveUrlReady?.();
        return reject(new StudioError('LOGIN_CANCELLED', '已取消登录。'));
      }
      if (code === 0) {
        resolveUrlReady?.();
        return resolve();
      }
      const err = provider === 'codex' && /1455|address already in use|eaddrinuse/i.test(captured)
        ? new StudioError('MODEL_AUTH', '检测到已有未结束的 Codex 登录窗口（占用本地端口 1455），请先关闭其他登录进程或稍后重试。')
        : cliFailure(captured || `${externalClients[provider].name} 登录未完成。`, provider);
      earlyFailure = err;
      resolveUrlReady?.();
      reject(err);
    });
  });
  // 防止提前失败触发 unhandledRejection
  done.catch(() => {});

  await spawned;
  if (!authUrl && !earlyFailure) {
    await new Promise<void>(resolve => {
      resolveUrlReady = resolve;
      const waitTimer = setTimeout(() => {
        resolveUrlReady = null;
        resolve();
      }, 2200);
      waitTimer.unref();
    });
  }
  if (earlyFailure) throw earlyFailure;
  return {
    authUrl,
    getAuthUrl: () => authUrl,
    browserResult: () => browserResult,
    needsCode: () => promptedForCode,
    submitCode: (code: string) => {
      const cleaned = code.trim();
      if (!cleaned || !child.stdin || child.stdin.destroyed || !child.stdin.writable) return false;
      child.stdin.write(cleaned + '\n');
      return true;
    },
    done,
    cancel: () => {
      cancelled = true;
      clearTimeout(timeout);
      try { child.stdin?.destroy(); } catch {}
      try { child.kill(); } catch {}
    },
  };
}

const codexLogins = new Set<string>();
export async function openCodexAccountLogin(codexHome: string, authorized?: () => void) {
  const executable = await findCli('codex');
  if (!executable) throw new StudioError('MODEL_OFFLINE', '未找到官方 Codex。');
  await mkdir(codexHome, { recursive: true });
  if (codexLogins.has(codexHome)) return;
  codexLogins.add(codexHome);
  await new Promise<void>((resolve, reject) => {
    const child = spawn(executable, ['login', '-c', 'cli_auth_credentials_store="file"'],
      { cwd: codexHome, env: cliEnvironment('codex', codexHome), windowsHide: true, stdio: 'ignore' });
    const timer = setTimeout(() => child.kill(), 300000);
    timer.unref();
    child.once('spawn', resolve);
    child.once('error', () => {
      clearTimeout(timer);
      codexLogins.delete(codexHome);
      reject(new StudioError('MODEL_AUTH', '无法打开 Codex 官方授权。'));
    });
    child.once('close', code => {
      clearTimeout(timer);
      codexLogins.delete(codexHome);
      if (code === 0) authorized?.();
    });
  });
}

function cliLines(consume: (event: Json) => void) {
  let pending = '';
  function line(text: string) {
    let event: Json;
    try { event = asObject(JSON.parse(text)); } catch { return; }
    consume(event);
  }
  return {
    push(chunk: string) {
      let start = 0;
      for (let end = chunk.indexOf('\n'); end >= 0; end = chunk.indexOf('\n', start)) {
        line(pending + chunk.slice(start, end));
        pending = '';
        start = end + 1;
      }
      pending += chunk.slice(start);
    },
    flush() {
      if (pending.trim()) line(pending);
      pending = '';
    },
  };
}

type ProgressCallback = NonNullable<ModelExecution['onProgress']>;

// One observer per invocation. Deltas and snapshots are two views of the same
// answer. Never add a full assistant message or terminal receipt to the deltas.
function cliProgress(provider: Exclude<CliId, 'grok-build'>, notify: ProgressCallback,
  options: { fileReply?: boolean; claudeStream?: boolean; files?:ReturnType<typeof agyWriteObserver> } = {}) {
  let chars = 0, deltaChars = 0, tokens = 0;
  let failure: StudioError | undefined;
  let terminal: Json | undefined;
  let sessionId = '';
  let invalid: StudioError | undefined;
  const seen = new Set<string>();
  const blocks = new Map<number, 'text' | 'thinking' | 'other'>();
  const emit: ProgressCallback = event => {
    try { Promise.resolve(notify(event)).catch(() => {}); } catch { /* Progress cannot interrupt a request. */ }
  };
  function answer(size: number) {
    if (size <= chars) return;
    chars = size;
    emit({ kind:'answer', chars });
  }
  function delta(text: unknown) {
    if (typeof text !== 'string' || !text) return;
    deltaChars += Array.from(text).length;
    if (text.trim()) answer(deltaChars);
  }
  function usage(value: unknown) {
    const total = count(asObject(value).output_tokens);
    if (total === null || total <= tokens) return;
    tokens = total;
    emit({ kind:'tokens', tokens });
  }
  function receipt(text: unknown, stats?: unknown) {
    if (typeof text !== 'string' || !text.trim()) return;
    answer(Array.from(text).length);
    usage(stats);
  }
  function fail(...details: unknown[]) {
    const text = details.flatMap(value => {
      const error = asObject(value);
      return [value, error.message, error.code, error.status];
    }).filter(value => typeof value === 'string' || typeof value === 'number').join(' ');
    if (failure?.code !== 'MODEL_CREDITS_REQUIRED') failure = classifyCliFailure(text, provider, false);
  }
  function codex(frame: Json) {
    const item = asObject(frame.item);
    if (frame.type === 'turn.failed') return fail(frame.error);
    if (frame.type === 'turn.completed' && chars > 0) return usage(frame.usage);
    if (frame.type !== 'item.started' && frame.type !== 'item.updated' && frame.type !== 'item.completed') return;
    if (item.type === 'reasoning') return emit({ kind:'activity' });
    if (item.type !== 'agent_message' || (item.role != null && item.role !== 'assistant')) return;
    if (item.phase === 'commentary' || frame.type === 'item.started') return emit({ kind:'activity' });
    if ((item.phase == null || item.phase === 'final_answer') && typeof item.text === 'string') {
      receipt(options.fileReply ? codexFileAnswer(item.text) : item.text);
    }
  }
  function antigravity(frame: Json) {
    if (frame.event === 'result') {
      const result = asObject(frame.result);
      if (result.status === 'SUCCESS') receipt(result.response, result.usage);
      else if (typeof result.status === 'string') fail(result.error);
      return;
    }
    if (frame.event !== 'step_update') return;
    const step = asObject(frame.step_update);
    if (step.step_type != null && step.step_type !== 'agent_response') return;
    if ((step.role != null && step.role !== 'assistant' && step.role !== 'model')
        || step.tool_call != null || step.tool_result != null || step.tool_input != null) return;
    if (typeof step.thinking_delta === 'string' && step.thinking_delta.trim()
        && (step.type == null || step.type === 'thinking' || step.type === 'model_response')) {
      return emit({ kind:'reasoning' });
    }
    if (step.type == null || step.type === 'text' || step.type === 'model_response') {
      delta(step.text_delta);
      if (chars > 0) usage(step.usage);
    }
  }
  function claude(frame: Json) {
    if (frame.parent_tool_use_id != null || frame.isReplay || frame.is_replay || frame.isSynthetic) return;
    if (frame.type === 'error') return fail(frame.error, frame.message);
    if (frame.type !== 'result' && frame.type !== 'assistant' && frame.type !== 'stream_event'
        && !(frame.type === 'system' && frame.subtype === 'init')) return;
    if (typeof frame.session_id === 'string' && frame.session_id.trim()) {
      if (sessionId && sessionId !== frame.session_id.trim()) {
        invalid = new StudioError('MODEL_SESSION_RESUME', 'Claude 的会话编号不一致，未接收答复。');
      }
      sessionId = frame.session_id.trim();
    }
    if (invalid) return;
    if (frame.type === 'result') {
      if (terminal) {
        invalid = new StudioError('MODEL_RESPONSE', 'Claude 返回了多个最终结果。');
      } else if (frame.is_error || frame.error || (frame.subtype != null && frame.subtype !== 'success')) {
        fail(frame.result, frame.error, frame.subtype, ...list(frame.errors).slice(0, 8));
      } else {
        terminal = { result: frame.result, usage: frame.usage, session_id: frame.session_id };
        if (!failure) receipt(frame.result, frame.usage);
      }
      return;
    }
    if (terminal || failure || frame.error || frame.is_error) return;
    if (frame.type === 'assistant') {
      const message = asObject(frame.message);
      if (message.role !== 'assistant') return;
      let size = 0;
      for (const part of list(message.content)) {
        const block = asObject(part);
        if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) size += Array.from(block.text).length;
      }
      answer(size);
      return;
    }
    if (frame.type !== 'stream_event') return;
    const event = asObject(frame.event);
    const index = count(event.index) ?? 0;
    if (event.type === 'content_block_start') {
      const block = asObject(event.content_block);
      blocks.set(index, block.type === 'text' || block.type === 'thinking' ? block.type : 'other');
      if (block.type === 'thinking' || block.type === 'text') emit({ kind:'activity' });
    } else if (event.type === 'content_block_delta') {
      const part = asObject(event.delta);
      const block = blocks.get(index);
      if (part.type === 'text_delta' && (!block || block === 'text')) delta(part.text);
      if (part.type === 'thinking_delta' && (!block || block === 'thinking')
          && typeof part.thinking === 'string' && part.thinking.trim()) emit({ kind:'reasoning' });
    } else if (event.type === 'message_delta' && chars > 0) usage(event.usage);
  }
  function observe(frame: Json) {
    if (frame.role != null && frame.role !== 'assistant' && frame.role !== 'model') return;
    if ((frame.type === 'stream_event' || frame.event === 'step_update') && typeof frame.uuid === 'string' && frame.uuid.trim()) {
      const id = createHash('sha256').update(frame.uuid.trim().toLowerCase()).digest('hex');
      if (seen.has(id)) return;
      seen.add(id);
    }
    if (provider === 'codex') codex(frame);
    else if (provider === 'antigravity') antigravity(frame);
    else claude(frame);
  }
  const agy = provider === 'antigravity' ? agyStreamParser(observe, options.files) : undefined;
  const lines = agy ?? cliLines(observe);
  return {
    agy, verbose: !!options.claudeStream, discardTranscript: !!agy || !!options.claudeStream,
    push: lines.push, flush: lines.flush,
    failure(stderr:string) {
      const last = classifyCliFailure(stderr, provider, false);
      if (last.code === 'MODEL_CREDITS_REQUIRED') return last;
      return failure && failure.code !== 'MODEL_CLI' ? failure : last;
    },
    result(stdout: string): string {
      if (provider === 'antigravity') return stdout; // The AGY parser checks its own final receipt.
      if (failure?.code === 'MODEL_CREDITS_REQUIRED') throw failure;
      if (invalid) throw invalid;
      if (failure) throw failure;
      if (provider === 'codex') return stdout;
      if (!options.claudeStream) {
        terminal = parseJson(stdout);
        if (terminal.type != null && terminal.type !== 'result') throw new StudioError('MODEL_RESPONSE', 'Claude 未返回最终结果。');
        if (terminal.is_error || terminal.error || (terminal.subtype != null && terminal.subtype !== 'success')) {
          throw classifyCliFailure(String(terminal.result ?? ''), provider, false);
        }
        receipt(terminal.result, terminal.usage);
      }
      if (!terminal) throw new StudioError('MODEL_RESPONSE', 'Claude 流结束，未收到最终结果。');
      return JSON.stringify(terminal);
    },
  };
}

export function createAgyStreamParser() {
  const { push, finish } = agyStreamParser();
  return { push, finish };
}

function agyStreamParser(observe?: (event: Json) => void, files?: ReturnType<typeof agyWriteObserver>) {
  let conversationId = '';
  let conflicting = false;
  let result: Json | undefined;

  const lines = cliLines(event => {
    const raw = event.event === 'step_update' ? asObject(event.step_update).conversation_id
      : event.event === 'result' ? asObject(event.result).conversation_id : event.conversation_id;
    const ref = typeof raw === 'string' ? raw.trim() : '';
    if (result && (event.event === 'result' || event.event === 'init')) conflicting = true;
    if (conversationId && ref && ref !== conversationId) conflicting = true;
    if (conflicting) files?.close();
    else files?.observe(event.event, ref || undefined);
    if (!conflicting && !result) observe?.(event);
    if (event.event === 'init' && typeof event.conversation_id === 'string' && event.conversation_id.trim()) {
      if (conversationId && conversationId !== event.conversation_id.trim()) conflicting=true;
      conversationId = event.conversation_id.trim();
    }
    if (event.event === 'result' && typeof asObject(event.result).status === 'string') result = asObject(event.result);
  });

  return {
    ...lines,
    initializedId:()=>conversationId,
    finish(): Json {
      lines.flush();
      if (!result) throw new StudioError('MODEL_RESPONSE', 'Antigravity 流结束，未收到最终结果。');
      const finalId = typeof result.conversation_id==='string' ? result.conversation_id.trim() : '';
      if (conflicting || (conversationId && finalId && finalId!==conversationId)
        || (result.conversation_id!=null && typeof result.conversation_id!=='string')) {
        throw new StudioError('MODEL_SESSION_RESUME','Antigravity 的会话编号不一致，未接收答复。');
      }
      return { ...result, conversation_id: finalId || conversationId };
    },
  };
}

// Only the process that launched a fresh turn can authorize cleanup. Never trust
// a final frame alone or let provider-supplied JSON claim a cleanup capability.
const temporaryAgy = new WeakMap<Json,{id:string; ownsSession:(id:string)=>Promise<boolean>}>();
function cleanupAgy(executable:string, response:Json) {
  const info = temporaryAgy.get(response);
  if (!info) return;
  temporaryAgy.delete(response);
  // A separate scratch directory lets the caller release its workspace and
  // deliver the receipt without waiting for the cleanup subprocess to exit.
  void scratch(async cwd=>{
    if (!await info.ownsSession(info.id)) return;
    await runCli('antigravity',executable,['conversations','clean','--yes',info.id],cwd,10000);
  }).catch(()=>{ /* Preserve the session on uncertainty. */ });
}

export async function runAgyPrompt(executable: string, args: string[], cwd: string, timeout: number, prompt: string, signal?: AbortSignal, deadlineMs?: number, onProgress?: ProgressCallback): Promise<Json> {
  const freshTurn = !args.some(a=>/^--(?:conversation|resume)(?:=|$)/.test(a));
  const files = freshTurn
    ? agyWriteObserver(onProgress ? ()=>{ Promise.resolve(onProgress({kind:'client_write'})).catch(()=>{}); } : undefined, signal)
    : undefined;
  const progress = onProgress && cliProgress('antigravity', onProgress, { files });
  const stream = progress?.agy ?? agyStreamParser(undefined,files);
  const input = JSON.stringify({ event: 'user', message: { role: 'user', content: [{ type: 'text', text: prompt }] } }) + '\n';
  let stderr = '';
  try {
    await runCli('antigravity', executable, [
      ...args, '--input-format', 'stream-json', '--output-format', 'stream-json', '--print=',
    ], cwd, timeout, input, undefined, signal, {
      deadlineMs, progress, stdout: progress ? undefined : stream.push,
      stderr: progress ? undefined : chunk => { stderr = (stderr + chunk).slice(-2400); },
    });
    const response:Json = { ...stream.finish(), diagnostic: sanitizeDiagnostic(stderr) };
    const id = stream.initializedId();
    if (files && id && id === response.conversation_id) {
      temporaryAgy.set(response,{id,ownsSession:files.ownsSession});
    }
    return response;
  } finally { files?.close(); }
}

function agyWorkspaceArgs() {
  return [
    '--sandbox', '--mode', 'accept-edits', '--disable-slash-commands',
    '--settings', JSON.stringify({
      allowNonWorkspaceAccess: false,
      permissions: {
        allow: [
          'read_file', 'write_file', 'edit_file', 'grep_search', 'list_directory', 'find_by_name',
          'replace_file_content', 'multi_replace_file_content',
          'command(node --test*)', 'command(node --check *)', 'command(npm test*)',
          'command(git status*)', 'command(git diff*)',
        ],
        ask: [],
        deny: [],
      },
    }),
  ];
}

// Host builds that cannot be confined to the project copy by their own sandbox: Claude Code has no project-scoped
// mode, and Codex's workspace-write sandbox on Windows is rejected or hangs inside an isolated CODEX_HOME. Their
// native tools are therefore never started on the host for a project-scoped run.
export function hostNativeUnscoped(provider: ExternalProvider) {
  return provider === 'claude-code' || (provider === 'codex' && process.platform === 'win32');
}

// Such a run gets native tools only through a verified MESH-Probe route (src/agent-harness.ts), which runs the probed
// Linux build in the isolated distro on a copy of the project and lets MESH validate every change it writes back.
// Without one, the run falls back to MESH platform tools as before.
export function effectiveCliToolMode(provider: ExternalProvider, mode: ToolMode, projectOnly: boolean): ToolMode {
  if (provider === 'grok-build') return 'platform';
  // ACP harnesses write back only for a project-scoped native run (inside MESH-Probe, validated by MESH); every other
  // call is read-only and its answer goes through MESH platform tools.
  // native_full needs the runtime's last live grant for this harness to have reached execute (same check as Codex/Claude).
  if (isHarnessProvider(provider)) {
    return mode === 'native_full' && projectOnly && nativeHarnessRoute(provider) ? 'native_full' : 'platform';
  }
  if (mode === 'native_full' && projectOnly && hostNativeUnscoped(provider)) {
    return nativeHarnessRoute(provider) ? 'native_full' : 'platform';
  }
  return mode;
}

// The marker completeExternal already treats as "native tools unavailable, retry with platform tools".
function harnessUnavailable(provider: ExternalProvider, reason: string) {
  return new StudioError('MODEL_CLI', 'MESH-Probe 原生执行不可用，改用 MESH 平台工具。',
    { detail: 'unsupported sandbox: ' + reason.slice(0, 160), provider });
}

export function buildGrokPlatformArgs(promptPath: string, systemPromptPath: string, modelId: string): string[] {
  return [
    '--system-prompt-file', systemPromptPath,
    '--prompt-file', promptPath,
    '--output-format', 'json',
    '--no-auto-update', '--disable-web-search', '--no-memory',
    '--permission-mode', 'dontAsk',
    '--tools', 'list_dir',
    '--disallowed-tools', 'Agent,list_dir',
    '--deny', 'MCPTool(*)',
    '--max-turns', '16',
    ...(modelId === 'default' ? [] : ['--model', modelId]),
  ];
}

export function splitGrokSystemAndUser(
  system: string,
  user: string,
  trustedProtocol?: string,
): { systemPrompt: string; userPrompt: string } {
  const baseSys = (system || 'You are a helpful engineering assistant inside MESH workbench.').trim();
  const protocol = typeof trustedProtocol === 'string' ? trustedProtocol.trim() : '';
  const rawUser = (user || '').trim();
  // Strict privilege boundary: NEVER slice or promote arbitrary text from user payload into systemPrompt.
  // Only the explicitly platform-supplied trustedProtocol channel is appended to systemPrompt.
  return {
    systemPrompt: protocol ? `${baseSys}\n\n${protocol}` : baseSys,
    userPrompt: rawUser || 'Continue.',
  };
}

export const grokTextDigest = '3ddf1ad1c95698bf3bdc903e50f136cbc5a6007eb120aa926d4224fbfa8916fb';
async function askGrok(executable: string, model: Model, system: string, user: string, signal?: AbortSignal, trustedProtocol?: string) {
  return scratch(async cwd => {
    if (process.platform === 'win32') {
      const digest = createHash('sha256');
      for await (const chunk of createReadStream(executable)) digest.update(chunk);
      if (digest.digest('hex') !== grokTextDigest || !/\\grok[.]exe$/i.test(executable))
        throw new StudioError('AGENT_UNVERIFIED', 'Grok Build 客户端已变更，请重新审核平台模式。');
    }
    const home = join(cwd, 'grok-home');
    await mkdir(home, { mode: 0o700 });
    const credential = await readFile(join(homedir(), '.grok', 'auth.json')).catch(() => null);
    if (!credential) throw new StudioError('MODEL_AUTH', '请先在官方 Grok Build 运行 grok login，再刷新连接。');
    await writeFile(join(home, 'auth.json'), credential, { mode: 0o600 });
    const { systemPrompt, userPrompt } = splitGrokSystemAndUser(system, user, trustedProtocol);
    const systemPromptPath = join(cwd, 'system.txt');
    const promptPath = join(cwd, 'prompt.txt');
    // Match Codex platform mode: explicitly tell Grok it is a text-only MESH worker whose native tools are
    // disabled, so it emits plain-text <<<STUDIO_*>>> blocks instead of calling tools and spending turns trying unavailable tools.
    await writeFile(systemPromptPath, codexPlatformInstructions(systemPrompt), 'utf8');
    await writeFile(promptPath, userPrompt, 'utf8');
    const raw = await runCli('grok-build', executable,
      buildGrokPlatformArgs(promptPath, systemPromptPath, model.model),
      cwd, Math.max(model.timeoutMs, 300_000), '', home, signal);
    const result = parseJson(raw);
    if (result.is_error === true || result.subtype === 'error' || result.subtype === 'error_max_turns') throw classifyCliFailure(raw, 'grok-build');
    const usage = asObject(result.usage);
    const answerText = typeof result.text === 'string' && result.text.trim()
      ? result.text
      : (typeof result.result === 'string' ? result.result : '');
    const cached = usage.cache_read_input_tokens ?? usage.cacheReadTokens;
    return {
      ...answerOf(answerText, usage.input_tokens ?? usage.inputTokens, usage.output_tokens ?? usage.outputTokens, cached),
      toolMode: 'platform' as const,
    };
  });
}

function mergeFallbackIntoUserEnvelope(
  user: string,
  fallbackPrompt?: string,
  rewriteRequest?: (req: string) => string,
): string {
  const applyRewrite = (txt: string) => (rewriteRequest ? rewriteRequest(txt) : txt);
  try {
    const parsed = JSON.parse(user) as Record<string, unknown>;
    if (parsed && typeof parsed === 'object' && typeof parsed.request === 'string') {
      const nextReq = applyRewrite(fallbackPrompt || parsed.request);
      return JSON.stringify({ ...parsed, request: nextReq });
    }
  } catch {}
  return applyRewrite(fallbackPrompt || user);
}

// In platform mode Codex always runs in a read-only sandbox, and without a note it may conclude it cannot change files
// at all and never emit the MESH blocks the platform applies (seen in real team-runner runs). The general note names
// no command block: whether commands are allowed is left to the platform prompt and this run's permissions.
export function codexPlatformHint(requested: ToolMode, effective: ToolMode) {
  if (effective !== 'platform') return '';
  if (requested === 'native_full') {
    return '\n[平台执行提示] 底层 Codex CLI 在当前平台仅以只读沙箱运行，这是正常的隔离设计，请勿因此判定“只读文件系统”而放弃改盘！你的所有文件读写、编辑和命令测试均由 MESH 平台代为在真实工作副本中执行，请直接输出带属性的协议块（注意属性必须写在 >>> 内部）：<<<STUDIO_READ path="文件路径" startLine="1" endLine="200">>> / <<<STUDIO_EDIT path="文件路径">>>...<<<END_STUDIO_EDIT>>> / <<<STUDIO_WRITE path="文件路径">>>...<<<END_STUDIO_WRITE>>> / <<<STUDIO_CMD command="命令">>>。\n';
  }
  return '\n[平台执行提示] 底层 Codex CLI 以只读沙箱运行，这是正常的隔离设计，不代表任务不能改文件。需要修改文件时，请按上文说明直接输出 MESH 协议块（如 <<<STUDIO_EDIT path="文件路径">>>...<<<END_STUDIO_EDIT>>> 或 <<<STUDIO_WRITE path="文件路径">>>...<<<END_STUDIO_WRITE>>>），由 MESH 平台按本次权限代为写入；上文未允许的操作仍不可执行。\n';
}

export function codexPlatformInstructions(system: string) {
  return [
    system,
    'You are a text-only worker in MESH. MESH is responsible for performing permitted workspace operations and reporting the results.',
    'When a task requires an allowed operation, emit the MESH protocol block shown in the task instructions as plain text in your reply. Do not invoke a native tool for it.',
    'The printed block is handled after you respond. If you need a file, output the provided read block. If you already have the contents, output the edit or write block.',
    'Use the current task permissions. Report a change or test as executed only when MESH returns evidence of that operation.',
  ].join('\n\n');
}

async function askCli(provider: Exclude<CliId, 'grok-build'>, model: Model, system: string, user: string, effort?: string | null, execution?: ModelExecution) {
  if (execution?.signal?.aborted) throw new StudioError('RUN_STOPPED', '已停止当前运行。');
  const cliTimeout = Math.max(model.timeoutMs, execution?.toolMode === 'native_full' ? 720_000 : 300_000);
  const sig = execution?.signal;
  const deadlineMs = execution?.cliDeadlineMs;
  const mode = execution?.toolMode ?? 'platform';
  const workDir = execution?.workDir || null;
  // On Windows, Codex `--sandbox workspace-write` inside an isolated CODEX_HOME rejects PowerShell/cmd
  // with "blocked by policy" (or hangs on elevated sandbox setup). Fall back to platform-mode directives
  // for project-scoped Codex runs on Windows so AI Studio's workspace engine handles safe scoped writes & tests.
  const projectOnly = execution?.projectOnly === true;
  const effectiveCliMode = effectiveCliToolMode(provider, mode, projectOnly);
  const onProgress: ProgressCallback | undefined = effectiveCliMode === 'platform' && execution?.onProgress
    ? event => { if (!sig?.aborted) return execution.onProgress?.(event); }
    : undefined;
  if (execution?.isolatedCodexAccount && (provider !== 'codex' || effectiveCliMode !== 'native_full' || !projectOnly || !workDir
      || execution.requireResume || execution.resumeSessionId)) {
    throw new StudioError('HARNESS_DENIED', 'Codex 项目隔离路由不可用，未启动宿主机客户端。');
  }
  if (execution?.requireIsolatedClaude && (provider !== 'claude-code' || effectiveCliMode !== 'native_full' || !projectOnly || !workDir)) {
    throw new StudioError('HARNESS_DENIED', 'Claude 项目隔离路由已失效，未启动宿主机客户端。');
  }
  if (effectiveCliMode === 'native_full' && projectOnly && hostNativeUnscoped(provider)) {
    // Only reachable through a registered MESH-Probe route; the host build's native tools are never started here.
    const route = nativeHarnessRoute(provider);
    if (!route) throw harnessUnavailable(provider, 'no verified MESH-Probe route');
    if (!workDir) throw harnessUnavailable(provider, 'no authorized project copy');
    try {
      const routed = await route.run(provider, {
        system, prompt: mergeFallbackIntoUserEnvelope(user, execution?.resumeFallbackPrompt), model: model.model, effort,
        ...(execution?.isolatedCodexAccount ? { isolatedCodexAccount: execution.isolatedCodexAccount } : {}),
        workDir, maxTurns: execution?.maxTurns, timeoutMs: cliTimeout, signal: sig,
        // Native sub-agents only on MESH's explicit grant for this run; anything else keeps them off.
        allowNativeSubagents: execution?.allowNativeSubagents === true,
      });
      return { ...routed, toolMode: 'native_full' as const, sessionId: null, sessionResumed: false };
    } catch (error) {
      // Refused before anything started: the caller may fall back to MESH platform tools (no native tools on the host).
      if (error instanceof StudioError && error.code === 'HARNESS_DENIED') {
        if (execution?.isolatedCodexAccount || execution?.requireIsolatedClaude) throw error;
        throw harnessUnavailable(provider, error.message);
      }
      // The agent already ran (or was stopped) inside MESH-Probe. Its output must never be read as an "unsupported option"
      // marker, so a timeout, crash or model error ends here instead of starting a second, host-side execution.
      if (error instanceof StudioError && error.code === 'MODEL_CLI') {
        throw new StudioError('MODEL_CLI', error.message, { detail: 'mesh-probe session failed', provider });
      }
      throw error;
    }
  }
  // The host executable is needed only from here on; a MESH-Probe run uses the sandbox build.
  const executable = await findCli(provider);
  if (!executable) throw new StudioError('MODEL_OFFLINE','未找到官方客户端。');
  const tools = nativeCliTools(provider, effectiveCliMode, {
    allowNativeSubagents: execution?.allowNativeSubagents,
    maxTurns: execution?.maxTurns,
    hasWorkDir: Boolean(workDir),
    projectOnly: execution?.projectOnly,
  });
  const runInTarget = async <T>(work: (cwd: string) => Promise<T>): Promise<T> => {
    if (workDir && (tools.useWorkDir || (provider === 'claude-code' && execution?.requireResume))) return work(workDir);
    return scratch(work);
  };
  const resumeRequired = execution?.requireResume === true;
  const resumePassthroughCodes = new Set([
    'RUN_STOPPED', 'MODEL_QUOTA', 'MODEL_AUTH',
    'MODEL_BUSY', 'MODEL_TIMEOUT', 'MODEL_CONNECTION', 'MODEL_NOT_FOUND',
  ]);
  const resumeFailure = (err?: unknown) => {
    if (err instanceof StudioError && err.code==='MODEL_SESSION_RESUME') return err;
    const detail = err instanceof StudioError
      ? (typeof err.meta?.detail === 'string' && err.meta.detail.trim() ? err.meta.detail.trim() : err.message)
      : err instanceof Error ? err.message : '';
    const suffix = detail ? `（${provider} · ${detail.slice(0, 180)}）` : `（${provider} 未获得可用的原会话编号，请检查账号和历史记录。）`;
    return new StudioError('MODEL_SESSION_RESUME', `无法恢复所选的原生对话，本次请求已停止。${suffix}`, {
      provider,
      ...(detail ? { detail } : {}),
    });
  };
  return runInTarget(async cwd => {
    if (provider === 'codex') {
      const status = await runCli(provider,executable,['login','status','-c','cli_auth_credentials_store="file"'],cwd,10000,'',execution?.codexHome,sig);
      if (!/logged in using ChatGPT/i.test(status)) throw new StudioError('MODEL_AUTH','请使用官方 Codex 的 ChatGPT 账号授权。');
      const winScopedHint = codexPlatformHint(mode, effectiveCliMode);
      const fileReply = effectiveCliMode === 'platform' && execution?.platformFileReply === true;
      const progress = onProgress && cliProgress(provider, onProgress, { fileReply });
      const replyArgs: string[] = [];
      let platformSystem = codexPlatformInstructions(system);
      if (fileReply) {
        const schemaPath = join(cwd, 'mesh-response-schema.json');
        await writeFile(schemaPath, JSON.stringify(fileReplySchema), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
        replyArgs.push('--output-schema', schemaPath);
        platformSystem += '\nOnly the final JSON field mesh_response reaches MESH. Never use commentary or native tools. Put the complete permitted block in that field, including literal line breaks in its decoded text. End the turn immediately. MESH gives results in the next turn.';
      }
      const persist = Boolean(execution?.persistSession) && (effectiveCliMode === 'native_full' || resumeRequired);
      const resumeId = persist && typeof execution?.resumeSessionId === 'string' && /^[a-z0-9_-]{8,96}$/i.test(execution.resumeSessionId.trim())
        ? execution.resumeSessionId.trim()
        : null;
      if (resumeId) {
        try {
          const args = buildCodexResumeArgs(resumeId, tools, model.model, effort);
          if (resumeRequired) {
            const instructions = join(cwd, 'mesh-platform-instructions.md');
            await writeFile(instructions, platformSystem, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
            args.splice(-2, 0, ...replyArgs, '-c', 'model_instructions_file=' + JSON.stringify(instructions.replace(/\\/g, '/')));
          }
          const resumedOutput = await runCli(
            provider,
            executable,
            args,
            cwd,
            cliTimeout,
            user,
            execution?.codexHome,
            sig,
            progress ? { deadlineMs, progress } : undefined,
          );
          const parsed = parseCodex(resumedOutput, fileReply);
          if (resumeRequired && parsed.sessionId !== resumeId) throw resumeFailure(new Error(parsed.sessionId?'返回了另一场对话，已阻止串话。':'未收到原会话编号。'));
          return { ...parsed, sessionId: parsed.sessionId ?? resumeId, sessionResumed: true, toolMode: effectiveCliMode };
        } catch (resumeErr) {
          if (resumeErr instanceof StudioError && resumePassthroughCodes.has(resumeErr.code)) {
            throw resumeErr;
          }
          if (resumeRequired) throw resumeFailure(resumeErr);
          // Fall back cleanly to a fresh session with full prompt
        }
      }
      if (resumeRequired) throw resumeFailure();
      const request = mergeFallbackIntoUserEnvelope(user, execution?.resumeFallbackPrompt);
      const instructionArgs: string[] = [];
      if (effectiveCliMode === 'platform') {
        const instructions = join(cwd, 'mesh-platform-instructions.md');
        await writeFile(instructions, platformSystem, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
        instructionArgs.push('-c', 'model_instructions_file=' + JSON.stringify(instructions.replace(/\\/g, '/')));
      }
      const freshPrompt = (instructionArgs.length ? '' : system) + winScopedHint + '\n' + request;
      const output = await runCli(provider,executable,[
        'exec','--json',...(persist ? [] : ['--ephemeral']),
        ...(tools.useUserConfig ? [] : ['--ignore-user-config']),
        '--skip-git-repo-check',
        ...tools.args,
        ...instructionArgs, ...replyArgs,
        '--model',model.model,
        ...(effort ? ['-c', 'model_reasoning_effort=' + JSON.stringify(effort)] : []),'-',
      ],cwd,cliTimeout,freshPrompt,execution?.codexHome,sig,{deadlineMs, progress});
      const parsed = parseCodex(output, fileReply);
      return { ...parsed, sessionId: persist ? parsed.sessionId : null, sessionResumed: false, toolMode: effectiveCliMode };
    }
    if (provider === 'antigravity') {
      if (effectiveCliMode === 'native_full') {
        const persist = Boolean(execution?.persistSession);
        const permissionArgs = projectOnly ? agyWorkspaceArgs() : ['--dangerously-skip-permissions'];
        const resumeId = persist && typeof execution?.resumeSessionId === 'string' && /^[a-f0-9-]{8,64}$/i.test(execution.resumeSessionId.trim())
          ? execution.resumeSessionId.trim()
          : null;
        const isRecoverableSessionFailure = (text: string, errCode?: string, hasServerErr?: boolean) =>
          !hasServerErr
          && /(?:session|conversation|thread)[\s_-]*(?:id\s+)?(?:not found|expired|invalid|missing|unknown|gone|closed|does not exist)|(?:not found|expired|invalid|unknown|no such)[\s_-]+(?:session|conversation|thread)/i.test(text)
          && !/model\s+not\s+found|deadline_exceeded|internal server error|quota|rate[\s_-]*limit|auth|login|unauthorized|\b(?:401|403|429|5\d\d)\b/i.test(text)
          && !['RUN_STOPPED', 'MODEL_QUOTA', 'MODEL_AUTH', 'MODEL_BUSY', 'MODEL_TIMEOUT', 'MODEL_NOT_FOUND'].includes(errCode || '');
        if (resumeId) {
          let nonRecoverableResumeErr: StudioError | null = null;
          try {
            const resumedResp = await runAgyPrompt(executable, [
              '--resume', resumeId, ...permissionArgs,
              '--model', model.model, ...(effort ? ['--effort', effort] : []),
            ], cwd, cliTimeout, user, sig);
            if (resumedResp.status === 'SUCCESS') {
              const nextConvId = typeof resumedResp.conversation_id === 'string' && resumedResp.conversation_id.trim()
                ? resumedResp.conversation_id.trim()
                : resumeId;
              return {
                ...parseAgyAnswer(resumedResp),
                sessionId: nextConvId,
                sessionResumed: true,
                toolMode: effectiveCliMode,
              };
            }
            const errText = typeof resumedResp.error === 'string'
              ? resumedResp.error
              : JSON.stringify(resumedResp.error ?? '');
            const structuredErr = cliFailure(errText, 'antigravity');
            if (!isRecoverableSessionFailure(errText, structuredErr.code, Boolean(structuredErr.meta?.hasServerError))) {
              nonRecoverableResumeErr = structuredErr;
            }
          } catch (resumeErr) {
            const msgText = resumeErr instanceof Error ? resumeErr.message : String(resumeErr ?? '');
            const detailText = resumeErr instanceof StudioError && typeof resumeErr.meta?.detail === 'string' ? resumeErr.meta.detail : '';
            const errCode = resumeErr instanceof StudioError ? resumeErr.code : undefined;
            const hasServerErr = resumeErr instanceof StudioError && Boolean(resumeErr.meta?.hasServerError);
            if (!isRecoverableSessionFailure(`${msgText} ${detailText}`, errCode, hasServerErr)) {
              throw resumeErr;
            }
          }
          if (nonRecoverableResumeErr) throw nonRecoverableResumeErr;
        }
        const freshPrompt = system + '\n' + mergeFallbackIntoUserEnvelope(user, execution?.resumeFallbackPrompt);
        const modelArgs = [...permissionArgs, '--model', model.model, ...(effort ? ['--effort', effort] : [])];
        let response = await runAgyPrompt(executable, modelArgs, cwd, cliTimeout, freshPrompt, sig);
        const initialResponse = response;
        let convId = typeof response.conversation_id === 'string' ? response.conversation_id.trim() : '';
        if (projectOnly && response.status === 'SUCCESS' && !String(response.response ?? '').trim() && /^[a-f0-9-]{8,64}$/i.test(convId)) {
          const recovery = '请根据同一会话已经完成的操作继续当前任务。无需重做已成功的写入。若原生命令需要额外权限，请用 MESH 的 STUDIO_CMD 标签请求工作区执行。请给出实际进展。';
          response = await runAgyPrompt(executable, ['--resume', convId, ...modelArgs], cwd, cliTimeout, recovery, sig);
          if (typeof response.conversation_id === 'string' && /^[a-f0-9-]{8,64}$/i.test(response.conversation_id)) convId = response.conversation_id;
        }
        if (!persist && convId === initialResponse.conversation_id) cleanupAgy(executable,initialResponse);
        if (response.status !== 'SUCCESS') throw cliFailure(String(response.error || ''), 'antigravity');
        if (!String(response.response ?? '').trim() && response.diagnostic) {
          throw new StudioError('MODEL_RESPONSE', 'Antigravity 没有返回正文：' + response.diagnostic);
        }
        return {
          ...parseAgyAnswer(response),
          toolMode: effectiveCliMode,
          sessionResumed: false,
          ...(persist && /^[a-f0-9-]{8,64}$/i.test(convId) ? { sessionId: convId } : { sessionId: null }),
        };
      }
      const agents = join(cwd,'.agents','agents');
      await mkdir(agents,{recursive:true});
      await writeFile(join(agents,'ai-studio-review.md'),[
        '---','name: ai-studio-review','description: Review supplied text for AI Studio.',
        'tools: ' + JSON.stringify(tools.agentTools),'mainAgent: true','subagent: false','commandExecutionPolicy: off','---',
        mode === 'platform' ? 'Answer using only the task material supplied in the prompt.' : 'Use only the listed tools and cite public source URLs.',
      ].join('\n'),'utf8');
      const response = await runAgyPrompt(executable, [
        ...(resumeRequired ? ['--conversation', execution?.resumeSessionId ?? ''] : []),
        '--agent', 'ai-studio-review', '--settings', JSON.stringify({
          toolPermission: 'strict', allowNonWorkspaceAccess: false, permissions: { allow: [], ask: [], deny: [] },
        }),
        '--disable-slash-commands', '--sandbox', '--mode', 'plan',
        '--model', model.model, ...(effort ? ['--effort', effort] : []),
      ], cwd, cliTimeout, system + '\n' + mergeFallbackIntoUserEnvelope(user, execution?.resumeFallbackPrompt), sig, deadlineMs, onProgress);
      const convId = typeof response.conversation_id === 'string' ? response.conversation_id.trim() : '';
      if (resumeRequired) {
        if (response.status !== 'SUCCESS') throw classifyCliFailure(String(response.error || ''), 'antigravity', !onProgress);
        if (!convId || convId !== execution?.resumeSessionId) throw resumeFailure(new Error(convId?'返回了另一场对话，已阻止串话。':'未收到原会话编号。'));
        return { ...parseAgyAnswer(response), sessionId: convId, sessionResumed: true, toolMode: 'platform' as const };
      }
      cleanupAgy(executable,response);
      if (response.status !== 'SUCCESS') throw classifyCliFailure(String(response.error || ''), 'antigravity', !onProgress);
      return parseAgyAnswer(response);
    }
    const isolationArgs = claudeIsolationArgs(tools.useUserConfig);
    const persistClaude = Boolean(execution?.persistSession) && (effectiveCliMode === 'native_full' || resumeRequired);
    const resumeClaudeId = persistClaude && typeof execution?.resumeSessionId === 'string' && /^[a-z0-9_-]{8,96}$/i.test(execution.resumeSessionId.trim())
      ? execution.resumeSessionId.trim()
      : null;
    if (resumeRequired && !resumeClaudeId) throw resumeFailure();
    // Check capabilities without a prompt. Never retry a started turn in another format.
    let stream = false;
    if (onProgress) {
      const help = await runCli(provider, executable, ['--help'], cwd, 10_000, '', undefined, sig)
        .catch(error => {
          if (sig?.aborted || (error instanceof StudioError && error.code === 'RUN_STOPPED')) throw error;
          // Help is an optional capability probe. It does not submit the prompt.
          return '';
        });
      stream = ['--output-format', 'stream-json', '--include-partial-messages', '--verbose'].every(flag => help.includes(flag));
    }
    const progress = onProgress && cliProgress(provider, onProgress, { claudeStream: stream });
    if (resumeClaudeId) {
      try {
        const resumedOut = await runCli(provider, executable, [
          ...claudeOutputArgs(stream), '--resume', resumeClaudeId, ...tools.args,
          ...isolationArgs,
          ...(resumeRequired ? ['--system-prompt', system] : []),
          ...(effort ? ['--effort', effort] : []),
          ...(model.model === 'default' ? [] : ['--model', model.model]),
        ], cwd, cliTimeout, user, execution?.claudeHome, sig, progress ? { deadlineMs, progress } : undefined);
        const parsed = parseClaude(resumedOut);
        if (resumeRequired && parsed.sessionId !== resumeClaudeId) throw resumeFailure(new Error(parsed.sessionId?'返回了另一场对话，已阻止串话。':'未收到原会话编号。'));
        return { ...parsed, sessionId: parsed.sessionId ?? resumeClaudeId, sessionResumed: true };
      } catch (resumeErr) {
        if (resumeErr instanceof StudioError && resumePassthroughCodes.has(resumeErr.code)) {
          throw resumeErr;
        }
        if (resumeRequired) throw resumeFailure(resumeErr);
      }
    }
    const output = await runCli(provider,executable,claudePrintArgs(tools, system, { persist: persistClaude, effort, model: model.model, stream }),cwd,cliTimeout,mergeFallbackIntoUserEnvelope(user, execution?.resumeFallbackPrompt),execution?.claudeHome,sig,{deadlineMs, progress});
    const parsedClaude = parseClaude(output);
    return { ...parsedClaude, sessionId: persistClaude ? parsedClaude.sessionId : null, sessionResumed: false };
  });
}

// ACP harness call (DeepSeek Harness, MiniMax Code). Only through the registered MESH-Probe route; there is no host
// path and no fallback to another provider or to a model API. The model id is the one configured in MESH (for
// MiniMax Code e.g. MiniMax-M4); the runtime selects it the way each harness documents (MiniMax Code: ACP
// session/set_model; DeepSeek Harness: the configOptions id=model select via session/set_config_option) and refuses it
// when the isolated harness does not list it. Writes come back only for a project-scoped native run; any other call is read-only.
async function askHarness(provider: HarnessProvider, model: Model, system: string, user: string, execution?: ModelExecution): Promise<ModelResponse> {
  if (execution?.signal?.aborted) throw new StudioError('RUN_STOPPED', '已停止当前运行。');
  const route = acpHarnessRoute();
  const name = externalClients[provider].name;
  if (!route) throw new StudioError('MODEL_OFFLINE', name + '：' + harnessStateText.unavailable + '，未调用任何模型。', { provider });
  const mode = effectiveCliToolMode(provider, execution?.toolMode ?? 'platform', execution?.projectOnly === true);
  const workDir = execution?.workDir || null;
  const writeBack = mode === 'native_full' && Boolean(workDir);
  try {
    const result = await route.run(provider, {
      system, prompt: mergeFallbackIntoUserEnvelope(user, execution?.resumeFallbackPrompt), model: model.model,
      workDir, writeBack, maxTurns: execution?.maxTurns,
      timeoutMs: Math.max(model.timeoutMs, writeBack ? 720_000 : 300_000), signal: execution?.signal,
    });
    return { ...result, toolMode: writeBack ? 'native_full' : 'platform', sessionId: null, sessionResumed: false };
  } catch (error) {
    // Refused before anything started: report what is missing. Paused as a CLI/auth problem, never retried elsewhere.
    if (error instanceof StudioError && error.code === 'HARNESS_DENIED') {
      const stage = String(error.meta?.stage ?? 'sandbox');
      throw new StudioError(stage === 'not_signed_in' ? 'MODEL_AUTH' : 'MODEL_OFFLINE', error.message, { stage, provider });
    }
    throw error;
  }
}

const STUDIO_TOOL_SCHEMAS = [
  { name: 'STUDIO_LIST', description: 'List directory entries in workspace', params: { path: { type: 'string' }, depth: { type: 'integer' } }, required: [] },
  { name: 'STUDIO_SEARCH', description: 'Search text or regex in workspace files', params: { query: { type: 'string' }, path: { type: 'string' } }, required: ['query'] },
  { name: 'STUDIO_READ', description: 'Read a workspace file or line slice', params: { path: { type: 'string' }, startLine: { type: 'integer' }, endLine: { type: 'integer' } }, required: ['path'] },
  { name: 'STUDIO_EVIDENCE_READ', description: 'Expand a cached evidence code like #E1', params: { id: { type: 'string' } }, required: ['id'] },
  { name: 'STUDIO_GIT', description: 'Run read-only git status, diff, or log', params: { action: { type: 'string', enum: ['status', 'diff', 'log'] }, path: { type: 'string' } }, required: ['action'] },
  { name: 'STUDIO_WRITE', description: 'Create or overwrite a workspace file with full content', params: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] },
  { name: 'STUDIO_EDIT', description: 'Replace an exact snippet inside a workspace file', params: { path: { type: 'string' }, find: { type: 'string' }, replace: { type: 'string' } }, required: ['path', 'find', 'replace'] },
  { name: 'STUDIO_DELETE', description: 'Delete a workspace file', params: { path: { type: 'string' } }, required: ['path'] },
  { name: 'STUDIO_CMD', description: 'Run a single shell command (no && or ; chaining on Windows)', params: { command: { type: 'string' }, cwd: { type: 'string' } }, required: ['command'] },
] as const;

const STUDIO_READ_ONLY_TOOLS = new Set(['STUDIO_LIST', 'STUDIO_SEARCH', 'STUDIO_READ', 'STUDIO_EVIDENCE_READ', 'STUDIO_GIT']);

function selectDeepseekStudioTools(text: string) {
  if (!/<<<STUDIO_(?:LIST|SEARCH|READ|GIT|CMD|WRITE|EDIT|DELETE|EVIDENCE_READ)\b/.test(text)) return null;
  const readOnly = /当前权限挡位：【(?:只读（阅读）|爬墙（搜集资料）)】/.test(text);
  return STUDIO_TOOL_SCHEMAS
    .filter(def => !readOnly || STUDIO_READ_ONLY_TOOLS.has(def.name))
    .map(def => ({
      type: 'function' as const,
      function: {
        name: def.name,
        description: def.description,
        parameters: { type: 'object', properties: def.params, required: def.required },
      },
    }));
}

function escapeStudioAttr(value: unknown): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function formatToolCallsAsDirectives(rawCalls: unknown): { text: string; ids: string[]; calls: unknown[] } {
  const blocks: string[] = [];
  const ids: string[] = [];
  const calls: unknown[] = [];
  for (const item of list(rawCalls)) {
    const itemObj = asObject(item);
    const callId = typeof itemObj.id === 'string' && itemObj.id.trim() ? itemObj.id.trim() : '';
    const fn = asObject(itemObj.function);
    const name = typeof fn.name === 'string' ? fn.name.trim() : '';
    if (!name.startsWith('STUDIO_')) continue;
    let args: Record<string, unknown> = {};
    if (typeof fn.arguments === 'string' && fn.arguments.trim()) {
      try { args = asObject(JSON.parse(fn.arguments)); }
      catch { throw new StudioError('MODEL_RESPONSE', `工具调用参数不是合法 JSON（${name}）。`); }
    } else if (fn.arguments && typeof fn.arguments === 'object') {
      args = asObject(fn.arguments);
    }
    const attrStr = (keys: string[]) => keys
      .filter(k => args[k] !== undefined && args[k] !== null && String(args[k]) !== '')
      .map(k => ` ${k}="${escapeStudioAttr(args[k])}"`)
      .join('');
    let block = '';
    if (name === 'STUDIO_WRITE') {
      const p = String(args.path ?? '').trim();
      const content = String(args.content ?? '');
      if (!p) throw new StudioError('MODEL_RESPONSE', 'STUDIO_WRITE 工具调用缺少 path。');
      block = `<<<STUDIO_WRITE path="${escapeStudioAttr(p)}">>>\n${content}\n<<<END_STUDIO_WRITE>>>`;
    } else if (name === 'STUDIO_EDIT') {
      const p = String(args.path ?? '').trim();
      const find = String(args.find ?? '');
      const replace = String(args.replace ?? '');
      if (!p) throw new StudioError('MODEL_RESPONSE', 'STUDIO_EDIT 工具调用缺少 path。');
      block = `<<<STUDIO_EDIT path="${escapeStudioAttr(p)}">>>\n<<<FIND>>>\n${find}\n<<<REPLACE>>>\n${replace}\n<<<END_STUDIO_EDIT>>>`;
    } else if (name === 'STUDIO_LIST') {
      block = `<<<STUDIO_LIST${attrStr(['path', 'depth'])}>>>`;
    } else if (name === 'STUDIO_SEARCH') {
      block = `<<<STUDIO_SEARCH${attrStr(['query', 'path'])}>>>`;
    } else if (name === 'STUDIO_READ') {
      block = `<<<STUDIO_READ${attrStr(['path', 'startLine', 'endLine'])}>>>`;
    } else if (name === 'STUDIO_EVIDENCE_READ') {
      block = `<<<STUDIO_EVIDENCE_READ${attrStr(['id'])}>>>`;
    } else if (name === 'STUDIO_GIT') {
      block = `<<<STUDIO_GIT${attrStr(['action', 'path'])}>>>`;
    } else if (name === 'STUDIO_DELETE') {
      block = `<<<STUDIO_DELETE${attrStr(['path'])}>>>`;
    } else if (name === 'STUDIO_CMD') {
      block = `<<<STUDIO_CMD${attrStr(['command', 'cwd'])}>>>`;
    }
    if (block) {
      blocks.push(block);
      ids.push(callId);
      calls.push(item);
    }
  }
  return { text: blocks.join('\n'), ids, calls };
}

// A fallback changes the transport, never the grant. Rewrite MESH's generated instructions only,
// keeping the request envelope, project scope and per-member path locks intact.
export function cliPlatformPrompt(system: string, user: string, execution: ModelExecution = {}) {
  const research = execution.toolMode === 'hybrid_native_search' || system.includes('当前权限挡位为「爬墙（搜集资料');
  const platformSystem = system
    .replace(/^(?:已开启(?:完全权限|项目内)满血模式|可用官方原生公开搜索|3\. 如果平台将你运行在临时隔离目录|4\. 当处于完全权限（满血模式）)[^\n]*/gm, '')
    .replaceAll('（当前为完全权限，可自由操作目录内全部原生工具与外部生态）', '')
    .replace(/当前权限挡位为「完全权限（满血模式[^」]*」/g, '仅可请求本次授权的 MESH 平台操作')
    .replaceAll(' + 官方原生联网搜索', '')
    + '\n【MESH 平台模式】客户端工具已关闭。只按本次权限和范围请求平台操作，收到执行结果后再报告完成。';
  const rewrite = (request: string) => {
    let text = request
      .replace(/^(?:【原生工程直通模式】|可在绑定的工作目录内使用允许的原生工具|【平台工具协议（原生不可用或回退时生效）】)[^\n]*/gm, '【平台工具回退模式】仅使用本次授权的 MESH 工具标签。')
      .replaceAll(' 及官方原生公开搜索', '')
      .replaceAll('STUDIO_WEB_SEARCH / 原生搜索', 'STUDIO_WEB_SEARCH');
    if (research) {
      // The general workspace catalog also lists writes, commands and browser control.
      text = text.replace(/^【AI Studio 全机 Harness 工具协议（省 Token 优先）】\r?\n(?:[^\r\n]+\r?\n){1,32}规则：在「完全权限」[^\r\n]*/gm,
        catalog => catalog.split(/\r?\n/).filter(line => /<<<STUDIO_(?:LIST|SEARCH|READ|GIT|EVIDENCE_READ|WEB_SEARCH|WEB_FETCH) /.test(line)).join('\n'))
        .replace(/^Windows 命令提示：搜索代码请直接用 [^\n]*/gm, '');
    }
    if (!research && execution.toolMode === 'native_full' && !text.includes('<<<STUDIO_WRITE')) {
      const hostWide = execution.projectOnly === false;
      text += '\n\n' + workspaceProtocolFor(hostWide ? 'full_access' : 'workspace', { hostWide, defaultDir: execution.workDir });
    }
    return text
      .replaceAll('【AI Studio 全机 Harness 工具协议（省 Token 优先）】', '【MESH 平台工具协议，按本次授权范围使用】')
      .replace(/^规则：在「完全权限」下支持全电脑[^\n]*/gm, '')
      .replace(/^当前权限挡位：【完全权限（满血模式[^\n]*/gm, '仅可请求本次授权的 MESH 平台操作。');
  };
  // completeExternal appends the output limit after the JSON envelope, including on resume.
  const limit = user.match(/\n\[本次调用的输出配额\] [^\n]*$/)?.[0] ?? '';
  const body = limit ? user.slice(0, -limit.length) : user;
  const request = mergeFallbackIntoUserEnvelope(body, execution.resumeFallbackPrompt, rewrite);
  return { system: platformSystem, user: execution.resumeFallbackPrompt?.endsWith(limit) ? request : request + limit };
}

export async function completeExternal(model: Model, system: string, user: string, effort?: string | null, execution?: ModelExecution): Promise<ModelResponse> {
  const {provider, timeoutMs, maxOutput} = model;
  if (!isExternalProvider(provider)) throw new StudioError('INVALID_PROVIDER','未知的外部工具。');
  if (isCli(provider) && execution?.maxOutputTokens !== undefined) {
    const limit = '\n[本次调用的输出配额] 请将可见回答限制在 ' + execution.maxOutputTokens
      + ' Token 内，优先保留需执行的工具标签、关键结果和省略说明。';
    user += limit;
    if (execution.resumeFallbackPrompt) execution = { ...execution, resumeFallbackPrompt: execution.resumeFallbackPrompt + limit };
  }
  if (isHarnessProvider(provider)) return askHarness(provider, model, system, user, execution);
  if (provider === 'grok-build') {
    const executable = await findCli(provider);
    if (!executable) throw new StudioError('MODEL_OFFLINE', '未找到 Grok Build CLI。');
    // Grok's trusted channel must never take content from the user envelope.
    const platform = cliPlatformPrompt(system, execution?.trustedProtocol ?? '');
    return askGrok(executable, model, platform.system, user, execution?.signal, platform.user);
  }
  if (provider === 'codex' || provider === 'claude-code' || provider === 'antigravity') {
    const mode = execution?.toolMode ?? 'platform';
    if (provider === 'antigravity' && mode === 'platform') {
      ({ system, user } = cliPlatformPrompt(system, user, execution));
      execution = { ...execution, resumeFallbackPrompt: undefined };
    }
    try {
      const result = await askCli(provider, model, system, user, effort, execution);
      return { ...result, toolMode: result.toolMode ?? effectiveCliToolMode(provider, mode, execution?.projectOnly === true) };
    } catch (error) {
      if (execution?.requireIsolatedClaude || execution?.isolatedCodexAccount || mode === 'platform' || !(error instanceof StudioError) || error.code !== 'MODEL_CLI'
          || !/unknown (?:argument|option|tool)|unexpected argument|unrecognized (?:option|tool)|unsupported (?:tool|sandbox)/i.test(error.meta?.detail || '')) throw error;
      const fallback = cliPlatformPrompt(system, user, execution);
      return {
        ...await askCli(provider, model, fallback.system, fallback.user, effort, {
          ...execution,
          toolMode: 'platform',
          allowNativeSubagents: false,
          persistSession: false,
          resumeSessionId: null,
          resumeFallbackPrompt: undefined,
        }),
        toolMode: 'platform',
      };
    }
  }
  if (provider === 'gemini-api') {
    const r = await cloudRequest(provider,`/models/${encodeURIComponent(model.model)}:generateContent`,timeoutMs,{
      systemInstruction:{parts:[{text:system}]},contents:[{role:'user',parts:[{text:user}]}],generationConfig:{maxOutputTokens:maxOutput},
    }, execution?.apiKey, execution?.signal);
    const candidate = asObject(list(r.candidates)[0]);
    const answer = list(asObject(candidate.content).parts).map(asObject).filter(part => part.thought !== true).map(part => part.text || '').join('');
    const usage = asObject(r.usageMetadata);
    return answerOf(answer, usage.promptTokenCount, typeof usage.candidatesTokenCount === 'number'
      ? usage.candidatesTokenCount + (typeof usage.thoughtsTokenCount === 'number' ? usage.thoughtsTokenCount : 0)
      : undefined, usage.cachedContentTokenCount);
  }
  if (provider === 'anthropic-api') {
    const r = await cloudRequest(provider,'/messages',timeoutMs,{model:model.model,system,max_tokens:maxOutput,messages:[{role:'user',content:user}]}, execution?.apiKey, execution?.signal);
    const answer = list(r.content).map(asObject).filter(part => part.type === 'text').map(part => part.text || '').join('');
    const usage = asObject(r.usage);
    return answerOf(answer, usage.input_tokens, usage.output_tokens, usage.cache_read_input_tokens);
  }
  if (provider === 'openai-api') {
    const r = await cloudRequest(provider,'/responses',timeoutMs,{model:model.model,instructions:system,input:user,max_output_tokens:maxOutput,store:false}, execution?.apiKey, execution?.signal);
    if (r.status !== 'completed') throw new StudioError('MODEL_RESPONSE','OpenAI 未返回完整响应。');
    const answer = list(r.output).map(asObject).filter(item => item.type === 'message').flatMap(item => list(item.content)).map(asObject)
      .filter(part => part.type === 'output_text').map(part => part.text || '').join('');
    const usage = asObject(r.usage);
    return answerOf(answer, usage.input_tokens, usage.output_tokens, asObject(usage.input_tokens_details).cached_tokens);
  }
  const reqMaxTokens = provider === 'deepseek-api' && execution?.maxOutputTokens === undefined
    ? Math.max(maxOutput, 65536)
    : maxOutput;
  const useChat = provider === 'deepseek-api' && Array.isArray(execution?.chatMessages) && execution.chatMessages.length > 0;
  const probeText = useChat ? (system + '\n' + JSON.stringify(execution!.chatMessages![0] ?? {})) : (system + '\n' + user);
  const dsTools = provider === 'deepseek-api' ? selectDeepseekStudioTools(probeText) : null;
  const dsCanWrite = Boolean(dsTools?.some(t => t.function.name === 'STUDIO_WRITE'));
  const dsSystem = dsTools?.length
    ? system + '\n\n[工具调用说明] 当前会话已提供原生 function tools（STUDIO_*）。需要读/搜/写/改/删文件或执行命令时，请直接调用对应的 function tool，不要手写 XML（<STUDIO_*>）或 DSML 标签。'
      + (dsCanWrite ? '多文件修改请采用增量落盘（每读清 1 个目标文件即先调用 STUDIO_EDIT / STUDIO_WRITE 写入，再处理下一个），不要连续只读十几轮把所有修改攒到最后一轮一次性输出。' : '')
    : system;
  const reqMessages = useChat
    ? [{ role: 'system', content: dsSystem }, ...execution!.chatMessages!]
    : [{ role: 'system', content: dsSystem }, { role: 'user', content: user }];
  const dsTimeoutMs = provider === 'deepseek-api' ? Math.max(timeoutMs, 900_000) : timeoutMs;
  const r = await cloudRequest(provider,'/chat/completions',dsTimeoutMs,{
    model:model.model,max_tokens:reqMaxTokens,messages:reqMessages,
    ...(provider === 'deepseek-api' ? { stream: true, stream_options: { include_usage: true } } : {}),
    ...(dsTools?.length ? { tools: dsTools, tool_choice: 'auto' } : {}),
  }, execution?.apiKey, execution?.signal, execution?.baseUrl);
  const choice = asObject(list(r.choices)[0]);
  const msg = asObject(choice.message);
  const usage = asObject(r.usage);
  const hasToolCalls = provider === 'deepseek-api' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0;
  const parsedCalls = hasToolCalls ? formatToolCallsAsDirectives(msg.tool_calls) : { text: '', ids: [] as string[], calls: [] as unknown[] };
  const textContent = typeof msg.content === 'string' ? msg.content : '';
  const content = parsedCalls.text
    ? (textContent.trim() ? `${textContent.trim()}\n\n${parsedCalls.text}` : parsedCalls.text)
    : textContent;
  if (!content.trim() && choice.finish_reason === 'length') {
    const reasoningTokens = count(asObject(usage.completion_tokens_details).reasoning_tokens);
    const detail = reasoningTokens !== null
      ? `（推理消耗 ${reasoningTokens} / 上限 ${reqMaxTokens} Token）`
      : `（输出触及上限 ${reqMaxTokens} Token）`;
    throw new StudioError('MODEL_RESPONSE', `模型回复被输出上限截断，未产出正文${detail}。`);
  }
  const baseAnswer = answerOf(content, usage.prompt_tokens, usage.completion_tokens, usage.prompt_cache_hit_tokens ?? asObject(usage.prompt_tokens_details).cached_tokens);
  if (useChat) {
    const keptCalls = parsedCalls.calls.filter((_, idx) => Boolean(parsedCalls.ids[idx]));
    const keptIds = parsedCalls.ids.filter(Boolean);
    const assistantMessage: Record<string, unknown> = {
      role: 'assistant',
      content: textContent,
      ...(typeof msg.reasoning_content === 'string' && msg.reasoning_content.length ? { reasoning_content: msg.reasoning_content } : {}),
      ...(keptCalls.length ? { tool_calls: keptCalls } : {}),
    };
    return { ...baseAnswer, assistantMessage, ...(keptIds.length ? { toolCallIds: keptIds } : {}) };
  }
  return baseAnswer;
}
