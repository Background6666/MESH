import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { request } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { intBetween, requiredText, StudioError } from './types.ts';

type Fields = Record<string, unknown>;

function fields(value: unknown): value is Fields {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

// Only the three read/inference operations. A direct loopback socket avoids
// proxy settings, redirects, and the workflow's tool-enabled model adapters.
async function ollama(port: number, path: '/api/tags' | '/api/show' | '/api/chat', payload?: Fields, cancel?: AbortSignal) {
  const timeout = AbortSignal.timeout(path === '/api/chat' ? 120_000 : 5_000);
  const signal = cancel ? AbortSignal.any([timeout, cancel]) : timeout;
  const body = payload && JSON.stringify(payload);
  try {
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = request({
        hostname: '127.0.0.1', port, path, agent: false, signal,
        method: body ? 'POST' : 'GET',
        headers: body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {},
      }, resolve);
      req.on('error', reject);
      req.end(body);
    });
    if (response.statusCode !== 200) {
      response.destroy();
      throw new StudioError('MODEL_HTTP', `本机 Ollama 返回 HTTP ${response.statusCode}。请检查端口、模型和可用内存。`);
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.length;
      if (size > 4 * 1024 * 1024) throw new StudioError('MODEL_RESPONSE', '本机 Ollama 响应过大。');
      chunks.push(chunk);
    }
    const data: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!fields(data) || data.error) throw new StudioError('MODEL_RESPONSE', '本机 Ollama 未返回有效结果。');
    return data;
  } catch (error) {
    if (cancel?.aborted) throw new StudioError('RUN_STOPPED', '已取消本地总监请求。');
    if (timeout.aborted) throw new StudioError('MODEL_TIMEOUT', '本机 Ollama 响应超时。请缩短问题或检查本机资源。');
    if (error instanceof StudioError) throw error;
    if (error instanceof SyntaxError) throw new StudioError('MODEL_RESPONSE', '本机 Ollama 未返回有效 JSON。');
    throw new StudioError('MODEL_OFFLINE', `无法连接本机 Ollama。请确认服务已启动并检查端口 ${port}。`);
  }
}

function localTag(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 200
    && /^[a-z0-9][a-z0-9_.-]*(\/[a-z0-9][a-z0-9_.-]*)?(:[a-z0-9][a-z0-9_.-]*)?$/i.test(value)
    && !/(^|[:/_.-])cloud($|[:/_.-])/i.test(value);
}

function remote(data: Fields) {
  return Boolean(data.remote_host || data.remote_model || data.remote || data.cloud);
}

export async function localDirectorModels(port = 11434, signal?: AbortSignal) {
  intBetween(port, '本机 Ollama 端口', 1, 65535);
  const data = await ollama(port, '/api/tags', undefined, signal);
  if (!Array.isArray(data.models)) throw new StudioError('MODEL_RESPONSE', 'Ollama 未返回本机模型列表。');
  const models = new Set<string>();
  for (const row of data.models) {
    if (!fields(row) || remote(row) || typeof row.size !== 'number' || !(row.size > 0)) continue;
    const tag = row.name ?? row.model;
    if (localTag(tag) && (!row.model || row.model === tag)) models.add(tag);
  }
  return { port, models: [...models].sort((a,b) => Number(b === 'qwen3:4b-instruct') - Number(a === 'qwen3:4b-instruct')) };
}

function dialogue(history: unknown = []) {
  if (!Array.isArray(history) || history.length > 8 || history.length % 2 !== 0) {
    throw new StudioError('INVALID_INPUT', '仅支持最近四轮完整对话。');
  }
  let total = 0;
  return history.map((turn: unknown, i) => {
    const role = i % 2 === 0 ? 'user' : 'assistant';
    if (!fields(turn) || turn.role !== role || Object.keys(turn).some(k => k !== 'role' && k !== 'content')) {
      throw new StudioError('INVALID_INPUT', '历史对话只接受交替的用户和助手文本。');
    }
    const content = requiredText(turn.content as string, '历史对话', 24_000);
    total += content.length;
    if (total > 24_000) throw new StudioError('INVALID_INPUT', '历史对话过长，请开始新对话。');
    return { role, content };
  });
}

const instruction = '你是 MESH 本地总监。仅根据本对话用用户的语言给出简明纯文本。你没有工具、文件访问、网络、派工或执行权限。禁止输出工具调用或声称已经执行。';

export async function localDirectorChat(input: Fields, signal?: AbortSignal) {
  if (!fields(input) || Object.keys(input).some(k => !['mode', 'model', 'port', 'prompt', 'history'].includes(k))) {
    throw new StudioError('INVALID_INPUT', '本地总监只接受模式、本机模型、端口和对话文本。');
  }
  const { mode, model, port = 11434 } = input;
  if (mode !== 'chat' && mode !== 'breakdown') throw new StudioError('INVALID_INPUT', '请选择对话或任务拆解。');
  if (!localTag(model)) throw new StudioError('MODEL_LOCAL_ONLY', '请选择本机已下载的 Ollama 模型。');
  const prompt = requiredText(input.prompt as string, '问题或任务', 12_000);
  const history = dialogue(input.history);
  const server = intBetween(port as number, '本机 Ollama 端口', 1, 65535);

  // Recheck the exact selection at send time, including aliases of cloud models.
  const { models } = await localDirectorModels(server, signal);
  if (!models.includes(model)) throw new StudioError('MODEL_NOT_INSTALLED', '未找到所选本机模型。请刷新列表并确认模型已下载。');
  const info = await ollama(server, '/api/show', { model }, signal);
  const architecture = fields(info.model_info) && info.model_info['general.architecture'];
  if (remote(info) || typeof architecture !== 'string' || !architecture.trim()) {
    throw new StudioError('MODEL_LOCAL_ONLY', 'Ollama 未确认所选模型具有本地权重。');
  }
  if (!Array.isArray(info.capabilities) || !info.capabilities.includes('completion')) {
    throw new StudioError('MODEL_INCOMPATIBLE', '无法确认文本生成能力。请选择支持对话的本地模型并检查 Ollama 版本。');
  }
  const task = mode === 'breakdown'
    ? '生成可编辑的任务拆解草稿。说明目标，按需列出步骤、依赖与可验证的验收条件。简单任务只列一步，信息不足时标出待确认事项。'
    : '直接回答用户的问题，必要时询问缺少的信息。';
  const qwen = /^qwen3/i.test(architecture) || /(?:^|\/)qwen3(?:[:.-]|$)/i.test(model);
  const result = await ollama(server, '/api/chat', {
    model, stream: false,
    ...(qwen && info.capabilities.includes('thinking') ? { think: false } : {}),
    messages: [{ role: 'system', content: instruction + task }, ...history, { role: 'user', content: prompt }],
    // Keep this lightweight assistant off the GPU used by the user's game.
    options: { temperature: 0.2, num_predict: 1536, ...(qwen ? {num_gpu:0,num_thread:4,num_ctx:8192} : {}) },
  }, signal);
  const message = result.message;
  if (remote(result) || result.model !== model || result.done !== true || (result.done_reason && result.done_reason !== 'stop')
    || !fields(message) || message.role !== 'assistant' || message.function_call
    || (message.tool_calls != null && (!Array.isArray(message.tool_calls) || message.tool_calls.length))
    || typeof message.content !== 'string' || !message.content.trim() || /<<<STUDIO_|<tool_call\b/i.test(message.content)) {
    throw new StudioError('MODEL_RESPONSE', '所选模型未返回完整的纯文本答复。请缩短问题或检查模型兼容性。');
  }
  return { model, mode, text: message.content.trim() };
}

let starting: Promise<void> | undefined;
// Start only MESH's installed, loopback-only runtime on an explicit desktop visit.
// Never trust a user-supplied binary, working directory or model download URL.
async function startInstalledOllama(root: string) {
  const exe = join(root, 'ollama-0.40.19', 'ollama.exe');
  const models = join(root, 'models');
  if (!existsSync(exe) || !existsSync(join(models, 'manifests'))) return;
  const child = spawn(exe, ['serve'], {
    cwd: root, windowsHide: true, stdio:'ignore', detached:true,
    env: {...process.env, OLLAMA_HOST:'127.0.0.1:11434', OLLAMA_MODELS:models, OLLAMA_NO_CLOUD:'1'},
  });
  let failed = false;
  child.once('error', () => { failed = true; });
  child.unref();
  for (let i=0; i<24 && child.exitCode == null && !failed; i++) {
    await delay(250);
    try { await localDirectorModels(); return; }
    catch (err) { if (!(err instanceof StudioError && err.code === 'MODEL_OFFLINE')) throw err; }
  }
}

export async function directorCatalog(root: string | undefined, port: number, signal: AbortSignal) {
  try { return await localDirectorModels(port, signal); }
  catch (err) {
    if (!root || port !== 11434 || signal.aborted || !(err instanceof StudioError && err.code === 'MODEL_OFFLINE')) throw err;
    starting ??= startInstalledOllama(root).finally(() => { starting = undefined; });
    await starting;
    return localDirectorModels(port, signal);
  }
}
