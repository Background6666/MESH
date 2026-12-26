import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { StudioError } from './types.ts';

type RpcObject = Record<string, unknown>;
type Pending = { resolve: (value: RpcObject) => void; reject: (reason: Error) => void };
type PromptOptions = {
  executable: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  prompt: string;
  signal?: AbortSignal;
  timeoutMs: number;
  terminate: (child: ChildProcess) => void;
};

const object = (value: unknown): RpcObject => typeof value === 'object' && value !== null && !Array.isArray(value)
  ? value as RpcObject : {};

export async function readOnlyAcpPrompt(options: PromptOptions) {
  if (options.signal?.aborted) throw new StudioError('RUN_STOPPED', '已停止 ACP 请求。');
  const child = spawn(options.executable, options.args, {
    cwd: options.cwd, env: options.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  const pending = new Map<number, Pending>();
  let sequence = 0;
  let sessionId = '';
  let body = '';
  let buffer = '';
  let failure: Error | undefined;
  const send = (message: RpcObject) => {
    if (child.stdin.writable) child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  };
  const fail = (reason: Error) => {
    if (failure) return;
    failure = reason;
    for (const request of pending.values()) request.reject(reason);
    pending.clear();
  };
  const cancel = (reason: Error) => {
    if (sessionId) send({ method: 'session/cancel', params: { sessionId } });
    fail(reason);
  };
  const closed = new Promise<void>(done => child.once('close', () => {
    fail(new StudioError('ACP_OFFLINE', 'ACP 客户端已退出。'));
    done();
  }));
  const request = (method: string, params: RpcObject) => {
    if (failure) return Promise.reject(failure);
    const id = ++sequence;
    return new Promise<RpcObject>((resolve, reject) => {
      pending.set(id, { resolve, reject });
      send({ id, method, params });
    });
  };
  const onMessage = (msg: RpcObject) => {
    if (msg.jsonrpc !== '2.0') return;
    if (typeof msg.method === 'string' && Object.hasOwn(msg, 'id')) {
      send(msg.method === 'session/request_permission'
        ? { id: msg.id, result: { outcome: { outcome: 'cancelled' } } }
        : { id: msg.id, error: { code: -32601, message: 'Client tools are disabled' } });
      return;
    }
    if (msg.method === 'session/update') {
      const params = object(msg.params);
      if (params.sessionId !== sessionId || !sessionId) return;
      const update = object(params.update);
      const content = object(update.content);
      if (update.sessionUpdate === 'tool_call') {
        cancel(new StudioError('ACP_POLICY', '只读 ACP 试验不运行客户端工具。'));
      } else if (update.sessionUpdate === 'agent_message_chunk' && content.type === 'text' && typeof content.text === 'string') {
        body += content.text;
        if (body.length > 64_000) cancel(new StudioError('MODEL_RESPONSE', 'ACP 回复超过大小上限。'));
      }
      return;
    }
    if (typeof msg.id !== 'number') return;
    const waiting = pending.get(msg.id);
    if (!waiting) return;
    pending.delete(msg.id);
    if (msg.error) {
      const rpcError = object(msg.error);
      const auth = /\bauthentication required\b|not logged in|unauthorized/i.test(String(rpcError.message));
      waiting.reject(new StudioError(auth ? 'MODEL_AUTH' : 'ACP_RPC', auth
        ? '请先在 Antigravity CLI 完成官方账号登录。'
        : 'ACP 方法返回错误（' + (typeof rpcError.code === 'number' ? rpcError.code : 'unknown') + '）。'));
    } else {
      waiting.resolve(object(msg.result));
    }
  };
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    if (failure) return;
    buffer += chunk;
    if (buffer.length > 1_000_000) {
      cancel(new StudioError('MODEL_RESPONSE', 'ACP 输出超过大小上限。'));
      return;
    }
    for (let lineEnd = buffer.indexOf('\n'); lineEnd >= 0; lineEnd = buffer.indexOf('\n')) {
      const line = buffer.slice(0, lineEnd).trim();
      buffer = buffer.slice(lineEnd + 1);
      if (!line) continue;
      try { onMessage(object(JSON.parse(line))); }
      catch {
        cancel(new StudioError('ACP_PROTOCOL', 'ACP 输出无法按 JSON-RPC 解析。'));
        break;
      }
    }
  });
  child.stderr.resume();
  child.stdin.on('error', () => fail(new StudioError('ACP_OFFLINE', 'ACP 客户端输入已关闭。')));
  child.once('error', () => fail(new StudioError('ACP_OFFLINE', '无法启动 ACP 客户端。')));
  const timer = setTimeout(() => cancel(new StudioError('MODEL_TIMEOUT', 'ACP 请求超时。')), options.timeoutMs);
  const onAbort = () => cancel(new StudioError('RUN_STOPPED', '已停止 ACP 请求。'));
  options.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const info = await request('initialize', {
      protocolVersion: 1, clientInfo: { name: 'MESH', version: '1.0.0' }, clientCapabilities: {},
    });
    if (info.protocolVersion !== 1) throw new StudioError('ACP_PROTOCOL', '当前客户端未协商到 ACP 1。');
    const session = await request('session/new', { cwd: options.cwd, mcpServers: [] });
    if (typeof session.sessionId !== 'string' || !session.sessionId) throw new StudioError('ACP_PROTOCOL', 'ACP 没有返回会话 ID。');
    sessionId = session.sessionId;
    await request('session/set_mode', { sessionId, modeId: 'plan' });
    const completed = await request('session/prompt', { sessionId, prompt: [{ type: 'text', text: options.prompt }] });
    if (completed.stopReason !== 'end_turn' || !body.trim()) throw new StudioError('MODEL_RESPONSE', 'ACP 没有完整返回试验结果。');
    return { protocolVersion: 1, agentName: typeof object(info.agentInfo).name === 'string' ? object(info.agentInfo).name : null, answer: body.trim() };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
    child.stdin.end();
    if (failure) options.terminate(child);
    const exited = await Promise.race([closed.then(() => true), delay(400, false, { ref: false })]);
    if (!exited) {
      options.terminate(child);
      await Promise.race([closed, delay(800, undefined, { ref: false })]);
    }
  }
}
