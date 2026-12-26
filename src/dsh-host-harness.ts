// Host-native DeepSeek Harness (DSH) route for MESH.
//
// DSH ships an official automation-only Agent Client Protocol server (`dsh --profile acp`). This module lets MESH use
// the DSH installed on this Windows host as an ACP harness (provider 'deepseek-harness') without the MESH-Probe WSL
// sandbox: MESH speaks ACP JSON-RPC over stdio to a fresh `dsh --profile acp` child process. Every call creates a real
// DSH session (a new conversation in DSH's own store) under the authorized cwd; nothing is bound to an already open
// chat, so this works for any MESH run, not just one DSH conversation. Writes happen directly in `input.workDir`
// (the project-scoped run copy) only when the caller asked for native write-back.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { StudioError } from './types.ts';
import type { AcpHarnessAvailability, AcpHarnessRoute, AcpHarnessRun, RoutedHarnessResult } from './harness-route.ts';

const PROVIDER = 'deepseek-harness';
type Rpc = Record<string, unknown>;
type Pending = { resolve: (value: Rpc) => void; reject: (reason: Error) => void };
type ModelOption = { id: string; name: string; value: string };
type UpdateParams = { sessionId?: unknown; update?: unknown };
type UpdateSink = (params: UpdateParams) => void;

export type DshInstall = { root: string; exe: string; entry: string };

const objectOf = (value: unknown): Rpc => typeof value === 'object' && value !== null && !Array.isArray(value)
  ? value as Rpc : {};

export function findDshHostInstall(env: NodeJS.ProcessEnv = process.env): DshInstall | null {
  const roots: string[] = [];
  if (env.MESH_DSH_HOME) roots.push(env.MESH_DSH_HOME);
  const localAppData = env.LOCALAPPDATA || join(env.USERPROFILE || homedir(), 'AppData', 'Local');
  roots.push(join(localAppData, 'Programs', 'DeepSeek Harness'));
  for (const root of roots) {
    const exe = join(root, 'DeepSeek Harness.exe');
    const inside = join('dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js');
    const archive = join(root, 'resources', 'app.asar');
    const archivedEntry = join(archive, inside);
    const extractedEntry = join(root, 'resources', 'app', inside);
    try {
      if (!existsSync(exe) || !statSync(exe).isFile()) continue;
      // Plain Node cannot stat the app.asar archive's membership; the Electron exe reads it. The extracted app/dsh
      // copy (or app.asar.unpacked) is accepted when the archive itself is absent.
      if (existsSync(archive)) return { root, exe, entry: archivedEntry };
      if (existsSync(extractedEntry)) return { root, exe, entry: extractedEntry };
    } catch { /* Try the next location. */ }
  }
  return null;
}

export function dshHostAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  return findDshHostInstall(env) !== null;
}

// Model option values published by DSH are JSON-encoded provider/model tuples such as
// `["deepseek-official","deepseek-v4-flash"]` (it supports grouped model catalogs). MESH model ids only allow
// `A-Za-z0-9._:/-`, so expose the tuple as `deepseek-official/deepseek-v4-flash` and translate back on selection.
// A value that is already a plain id is passed through unchanged.
export function dshModelId(value: string): string | null {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (Array.isArray(parsed) && parsed.length > 0 && parsed.every(part => typeof part === 'string' && part.length > 0)) {
      const joined = parsed.join('/');
      return /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,139}$/.test(joined) ? joined : null;
    }
  } catch { /* Not a JSON tuple. */ }
  return /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,139}$/.test(value) ? value : null;
}

// Reads the model select out of a DSH session/new (or set_config_option) result. DSH publishes the full config state
// in `configOptions`; the model is the entry with id 'model'. Grouped options ({group, name, options}) are flattened.
export function dshModelOptions(result: Rpc): { current: string | null; currentId: string | null; models: ModelOption[] } {
  const options = Array.isArray(result.configOptions) ? result.configOptions.map(objectOf) : [];
  const entry = options.find(item => item.id === 'model');
  if (!entry || entry.type !== 'select' || !Array.isArray(entry.options)) return { current: null, currentId: null, models: [] };
  const flat: Array<{ raw: Rpc; group: string }> = [];
  for (const item of entry.options.map(objectOf)) {
    if (Array.isArray(item.options)) {
      const grouped = String(item.name ?? item.group ?? '').trim();
      for (const inner of item.options.map(objectOf)) flat.push({ raw: inner, group: grouped });
    } else flat.push({ raw: item, group: '' });
  }
  const models: ModelOption[] = [];
  const seen = new Set<string>();
  for (const { raw, group } of flat) {
    if (typeof raw.value !== 'string') continue;
    const id = dshModelId(raw.value);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : id;
    models.push({ id, name: group ? name + ' · ' + group : name, value: raw.value });
  }
  const currentValue = typeof entry.currentValue === 'string' ? entry.currentValue : null;
  const current = models.find(model => model.value === currentValue);
  return { current: current?.value ?? null, currentId: current?.id ?? null, models };
}

type AcpHandle = {
  request(method: string, params: Rpc): Promise<Rpc>;
  kill(): void;
  exited(): Promise<void>;
};

// Spawns a DSH ACP server for one task. Tool permission prompts raised inside the authorized copy are allowed once;
// client filesystem/terminal requests are refused because DSH uses its own native tools. stderr is drained.
function connectDshAcp(install: DshInstall, cwd: string, timeoutMs: number, signal: AbortSignal | undefined,
  onUpdate: UpdateSink): AcpHandle {
  const child = spawn(install.exe, ['--expose-internals', install.entry, '--profile', 'acp'], {
    cwd, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  const pending = new Map<number, Pending>();
  let sequence = 0;
  let failure: Error | null = null;
  let buffer = '';
  let closed = false;

  const fail = (reason: Error) => {
    if (failure) return;
    failure = reason;
    for (const waiting of pending.values()) waiting.reject(reason);
    pending.clear();
    try { child.kill(); } catch { /* already gone */ }
  };
  const send = (message: Rpc) => {
    if (closed || failure || !child.stdin?.writable) return;
    try {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
    } catch { fail(new StudioError('ACP_OFFLINE', 'DeepSeek Harness ACP 输入已关闭。')); }
  };
  const request = (method: string, params: Rpc) => {
    if (failure) return Promise.reject(failure);
    const id = ++sequence;
    return new Promise<Rpc>((resolve, reject) => {
      pending.set(id, { resolve, reject });
      send({ id, method, params });
    });
  };
  const handleAgentRequest = (message: Rpc) => {
    const id = message.id;
    const method = String(message.method);
    const params = objectOf(message.params);
    if (method === 'session/request_permission') {
      const choices = (Array.isArray(params.options) ? params.options : []).map(objectOf);
      const allow = choices.find(choice => choice.kind === 'allow_once') ?? choices.find(choice => choice.kind === 'allow_always');
      send({ id, result: { outcome: allow && typeof allow.optionId === 'string' ? { outcome: 'selected', optionId: allow.optionId } : { outcome: 'cancelled' } } });
      return;
    }
    if (method === 'fs/read_text_file' || method === 'fs/write_text_file') {
      send({ id, error: { code: -32601, message: 'MESH host ACP client has no fs methods; use native tools.' } });
      return;
    }
    send({ id, error: { code: -32601, message: 'Method not available in MESH host ACP client' } });
  };
  const handle = (message: Rpc) => {
    if (message.jsonrpc !== '2.0') return;
    if (typeof message.method === 'string' && Object.hasOwn(message, 'id')) { handleAgentRequest(message); return; }
    if (message.method === 'session/update') { onUpdate(objectOf(message.params) as UpdateParams); return; }
    if (typeof message.id !== 'number') return;
    const waiting = pending.get(message.id);
    if (!waiting) return;
    pending.delete(message.id);
    if (message.error) {
      const rpc = objectOf(message.error);
      const text = String(rpc.message ?? '');
      const auth = /auth|login|unauthori[sz]ed|api key/i.test(text);
      waiting.reject(new StudioError(auth ? 'MODEL_AUTH' : 'ACP_RPC', auth ? 'DeepSeek Harness 尚未登录（' + text.slice(0, 160) + '）。'
        : 'DeepSeek Harness ACP 方法返回错误：' + text.slice(0, 200)));
    } else waiting.resolve(objectOf(message.result));
  };
  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    buffer += chunk;
    if (buffer.length > 4_000_000) { fail(new StudioError('MODEL_RESPONSE', 'DeepSeek Harness ACP 输出超过大小上限。')); return; }
    for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      if (!line) continue;
      let message: Rpc;
      try { message = objectOf(JSON.parse(line)); } catch { fail(new StudioError('ACP_PROTOCOL', 'DeepSeek Harness ACP 输出无法按 JSON-RPC 解析。')); return; }
      try { handle(message); } catch (error) { fail(error instanceof Error ? error : new Error(String(error))); return; }
    }
  });
  child.stderr?.resume();
  child.stdin?.on('error', () => { /* reported through close */ });
  const exitPromise = new Promise<void>(resolve => {
    child.once('error', error => { fail(new StudioError('ACP_OFFLINE', '无法启动本机 DeepSeek Harness：' + String((error as Error)?.message ?? error).slice(0, 160))); resolve(); });
    child.once('close', () => {
      closed = true;
      if (!failure) {
        failure = new StudioError('ACP_OFFLINE', 'DeepSeek Harness 已退出。');
        for (const waiting of pending.values()) waiting.reject(failure);
        pending.clear();
      }
      resolve();
    });
  });
  const timer = setTimeout(() => fail(new StudioError('MODEL_TIMEOUT', 'DeepSeek Harness ACP 请求超时。')), Math.max(1000, timeoutMs));
  const onAbort = () => fail(new StudioError('RUN_STOPPED', '已停止 DeepSeek Harness 调用。'));
  signal?.addEventListener('abort', onAbort, { once: true });
  return {
    request,
    kill() { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); fail(new StudioError('RUN_STOPPED', '已停止 DeepSeek Harness 调用。')); },
    exited() { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); return exitPromise; },
  };
}

const tempRootPrefix = 'mesh-dsh-';
function makeTempDir(): string { return mkdtempSync(join(tmpdir(), tempRootPrefix)); }
function cleanupDir(dir: string | null) { if (dir) { try { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* best effort */ } } }

async function withAcp<T>(install: DshInstall, cwd: string, timeoutMs: number, signal: AbortSignal | undefined,
  onUpdate: UpdateSink, body: (handle: AcpHandle) => Promise<T>): Promise<T> {
  const handle = connectDshAcp(install, cwd, timeoutMs, signal, onUpdate);
  try { return await body(handle); }
  finally {
    try { handle.kill(); } catch { /* ignore */ }
    await Promise.race([handle.exited(), new Promise<void>(resolve => setTimeout(resolve, 3_000))]);
  }
}

export function createDshHostAcpRoute(env: NodeJS.ProcessEnv = process.env): AcpHarnessRoute {
  const install = () => findDshHostInstall(env);
  const availability = async (provider: string): Promise<AcpHarnessAvailability> => {
    if (provider !== PROVIDER) return { state: 'sandbox', level: 'refused', reason: '本机路由只服务于 DeepSeek Harness。' };
    if (!install()) return { state: 'not_installed', level: 'refused', reason: '本机没有找到 DeepSeek Harness 安装。' };
    const cred = join(homedir(), '.dsh', '.credentials.yaml');
    if (!existsSync(cred) && !existsSync(join(env.USERPROFILE ?? homedir(), '.dsh', '.credentials.yaml'))) {
      return { state: 'not_signed_in', level: 'refused', reason: '本机 DeepSeek Harness 尚未登录。' };
    }
    return { state: 'ready', level: 'execute', reason: '本机 DeepSeek Harness ACP 可用（每次调用创建独立 DSH 会话）。' };
  };

  const catalog: AcpHarnessRoute['catalog'] = async (provider: string, signal?: AbortSignal) => {
    if (provider !== PROVIDER) throw new StudioError('MODEL_OFFLINE', '本机路由只服务于 DeepSeek Harness。');
    const found = install();
    if (!found) throw new StudioError('MODEL_OFFLINE', '本机没有找到 DeepSeek Harness 安装。');
    const cwd = makeTempDir();
    try {
      return await withAcp(found, cwd, 60_000, signal, () => {}, async (handle) => {
        const init = await handle.request('initialize', { protocolVersion: 1, clientInfo: { name: 'MESH', version: '1.0.0' }, clientCapabilities: {} });
        if (init.protocolVersion !== 1) throw new StudioError('ACP_PROTOCOL', 'DeepSeek Harness ACP 协议版本不匹配。');
        const session = await handle.request('session/new', { cwd, mcpServers: [] });
        const options = dshModelOptions(session);
        const agentInfo = objectOf(init.agentInfo);
        return {
          models: options.models.map(model => ({ id: model.id, name: model.name })),
          currentModelId: options.currentId,
          agentName: typeof agentInfo.name === 'string' ? agentInfo.name : null,
        };
      });
    } finally { cleanupDir(cwd); }
  };

  const run = async (provider: string, input: AcpHarnessRun): Promise<RoutedHarnessResult> => {
    if (provider !== PROVIDER) throw new StudioError('MODEL_OFFLINE', '本机路由只服务于 DeepSeek Harness。');
    if (input.signal?.aborted) throw new StudioError('RUN_STOPPED', '已停止当前运行。');
    const found = install();
    if (!found) throw new StudioError('HARNESS_DENIED', '本机没有找到 DeepSeek Harness 安装。', { stage: 'not_installed' });
    const useWorkDir = input.writeBack === true && input.workDir ? input.workDir : null;
    const temp = useWorkDir ? null : makeTempDir();
    const cwd = useWorkDir ?? temp as string;
    let sessionId = '';
    let body = '';
    const onUpdate: UpdateSink = (params) => {
      if (!sessionId || params.sessionId !== sessionId) return;
      const update = objectOf(params.update);
      const content = objectOf(update.content);
      if (update.sessionUpdate === 'agent_message_chunk' && content.type === 'text' && typeof content.text === 'string') {
        body += content.text;
      }
    };
    try {
      return await withAcp(found, cwd, input.timeoutMs, input.signal, onUpdate, async (handle) => {
        const init = await handle.request('initialize', { protocolVersion: 1, clientInfo: { name: 'MESH', version: '1.0.0' }, clientCapabilities: {} });
        if (init.protocolVersion !== 1) throw new StudioError('ACP_PROTOCOL', 'DeepSeek Harness ACP 协议版本不匹配。');
        const session = await handle.request('session/new', { cwd, mcpServers: [] });
        const sid = typeof session.sessionId === 'string' ? session.sessionId : '';
        if (!sid) throw new StudioError('ACP_PROTOCOL', 'DeepSeek Harness ACP 没有返回会话 ID。');
        sessionId = sid;
        const options = dshModelOptions(session);
        let chosen: string | null = options.current;
        if (input.model && input.model !== 'default') {
          const wanted = options.models.find(model => model.id === input.model)
            ?? options.models.find(model => model.value === input.model);
          if (!wanted) throw new StudioError('MODEL_NOT_FOUND', 'DeepSeek Harness 的模型目录里没有 ' + input.model.slice(0, 120) + '。');
          chosen = wanted.value;
        }
        if (chosen && chosen !== options.current) {
          await handle.request('session/set_config_option', { sessionId: sid, configId: 'model', value: chosen });
        }
        const prompt = input.system?.trim() ? input.system + '\n\n' + input.prompt : input.prompt;
        await handle.request('session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: prompt }] });
        if (body.length > 400_000) throw new StudioError('MODEL_RESPONSE', 'DeepSeek Harness 回复超过大小上限。');
        return { answer: body.trim(), input: null, output: null, cached: null };
      });
    } finally { cleanupDir(temp); }
  };

  const nativeTools = (provider: string): boolean => provider === PROVIDER && install() !== null;
  return { availability, catalog, run, nativeTools };
}
