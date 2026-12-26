import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { readdir, stat, open, readFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { StudioError } from './types.ts';
import { findCli, runCli } from './external.ts';

export type NativeSessionProvider = 'codex' | 'claude-code' | 'antigravity';
export type NativeSessionCandidate = {
  provider: NativeSessionProvider;
  accountId: string;
  sessionId: string;
  title: string;
  cwd: string;
  updatedAt: string;
};

const maxFiles = 2400;
const maxCandidateBytes = 32 * 1024;
const text = (value: unknown, limit = 180) => typeof value === 'string'
  ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, limit) : '';

export function antigravitySessionDirectories(
  cache: Record<string, unknown>,
  scratchRoot = join(tmpdir(), 'AI-Studio-agent-runs'),
): Map<string, string> {
  const normalizedScratch = resolve(scratchRoot).toLowerCase();
  const isScratch = (dir: string) => {
    const normalized = resolve(dir).toLowerCase();
    return normalized === normalizedScratch
      || normalized.startsWith(normalizedScratch + '\\')
      || normalized.startsWith(normalizedScratch + '/');
  };
  const directories = new Map<string, string>();
  for (const [dir, id] of Object.entries(cache)) {
    if (!isAbsolute(dir) || typeof id !== 'string' || !id.trim() || isScratch(dir)) continue;
    directories.set(id.trim(), dir);
  }
  return directories;
}

type CodexThread = { name?: unknown; title?: unknown; thread_source?: unknown };

async function codexTitleIndex(home: string) {
  const titles = new Map<string, string>();
  const path = join(home, 'session_index.jsonl');
  try {
    if ((await stat(path)).size > 16 * 1024 * 1024) return titles;
    const content = await readFile(path, 'utf8');
    for (const line of content.split(/\r?\n/)) {
      try {
        const record = JSON.parse(line);
        const title = text(record?.thread_name);
        if (typeof record?.id === 'string' && title) titles.set(record.id, title);
      } catch { /* The last line may still be getting written. */ }
    }
  } catch { /* Older CLI profiles may not have a name index. */ }
  return titles;
}

async function openCodexThreadMetadata(home: string) {
  const entries = await readdir(home, { withFileTypes: true }).catch(() => []);
  const files = entries.filter(entry => entry.isFile() && /^state_\d+\.sqlite$/.test(entry.name))
    .map(entry => entry.name).sort((a, b) => Number(b.match(/\d+/)![0]) - Number(a.match(/\d+/)![0]));
  for (const file of files) {
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(join(home, file), { readOnly: true });
      const fields = new Set(db.prepare("SELECT name FROM pragma_table_info('threads')").all().map(row => row.name));
      if (!fields.has('id')) { db.close(); continue; }
      const columns = ['name', 'title', 'thread_source'].filter(field => fields.has(field));
      if (!columns.length) { db.close(); continue; }
      const lookup = db.prepare(`SELECT ${columns.join(', ')} FROM threads WHERE id=?`);
      return {
        get(id: string): CodexThread | undefined {
          try { return lookup.get(id) as CodexThread | undefined; } catch { return undefined; }
        },
        close: () => db?.close(),
      };
    } catch { db?.close(); }
  }
  return undefined;
}

async function jsonlHead(path: string) {
  const file = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(maxCandidateBytes);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    return buffer.toString('utf8', 0, bytesRead).split(/\r?\n/).filter(Boolean).slice(0, 180)
      .flatMap(line => {
        try {
          const row = JSON.parse(line);
          return row && typeof row === 'object' ? [row as Record<string, unknown>] : [];
        } catch { return []; }
      });
  } finally { await file.close(); }
}

async function jsonlFiles(root: string) {
  const found: string[] = [];
  const pending = [root];
  while (pending.length && found.length < maxFiles) {
    const dir = pending.pop()!;
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory() && !entry.isSymbolicLink() && entry.name !== 'subagents') pending.push(path);
      else if (entry.isFile() && entry.name.toLowerCase().endsWith('.jsonl')) found.push(path);
      if (found.length >= maxFiles) break;
    }
  }
  return found;
}

function codexCandidate(rows: Array<Record<string, unknown>>, updatedAt: Date, accountId: string,
  titles: Map<string, string>, metadata?: Awaited<ReturnType<typeof openCodexThreadMetadata>>): NativeSessionCandidate | null {
  const meta = rows.find(row => row.type === 'session_meta');
  const payload = meta?.payload && typeof meta.payload === 'object' ? meta.payload as Record<string, unknown> : {};
  const sessionId = text(payload.id ?? payload.session_id, 96);
  const cwd = typeof payload.cwd === 'string' ? payload.cwd : '';
  if (!/^[a-z0-9_-]{8,96}$/i.test(sessionId) || !isAbsolute(cwd) || cwd.includes('\0')) return null;
  const thread = metadata?.get(sessionId);
  if (thread?.thread_source === 'guardian_review' || payload.thread_source === 'guardian_review') return null;
  const first = rows.find(row => row.type === 'event_msg' && (row.payload as Record<string, unknown> | undefined)?.type === 'user_message');
  const firstPayload = first?.payload as Record<string, unknown> | undefined;
  const title = text(thread?.name) || titles.get(sessionId) || text(payload.title) || text(thread?.title)
    || text(firstPayload?.message) || '未命名 Codex 对话';
  return { provider: 'codex', accountId, sessionId, title, cwd: resolve(cwd), updatedAt: updatedAt.toISOString() };
}

async function claudeCandidate(path: string, updatedAt: Date, accountId: string): Promise<NativeSessionCandidate | null> {
  // Claude appends renames anywhere in a transcript. Stream lines without retaining the conversation.
  const input = createReadStream(path, { encoding: 'utf8' });
  const lines = createInterface({ input, crlfDelay: Infinity });
  let sessionId = '';
  let cwd = '';
  let fallback = '';
  let content = '';
  const titles = new Map<string, string>();
  try {
    for await (const line of lines) {
      if (sessionId && (content || fallback) && !line.includes('"customTitle"')) continue;
      let row: Record<string, unknown>;
      try { row = JSON.parse(line); } catch { continue; }
      if (!row || typeof row !== 'object') continue;
      const id = row.sessionId ?? row.session_id;
      if (typeof id !== 'string' || !/^[a-z0-9_-]{8,96}$/i.test(id)) continue;
      if (row.type === 'custom-title' && text(row.customTitle)) titles.set(id, text(row.customTitle));
      if (!sessionId && typeof row.cwd === 'string' && isAbsolute(row.cwd) && !row.cwd.includes('\0')) {
        sessionId = id;
        cwd = resolve(row.cwd);
        fallback = text(row.customTitle) || text(row.slug);
      }
      if (id !== sessionId || content || row.type !== 'user') continue;
      const message = row.message as Record<string, unknown> | undefined;
      content = Array.isArray(message?.content)
        ? text(message.content.filter(item => item?.type === 'text').map(item => text(item.text)).join(' '))
        : text(message?.content);
    }
  } finally { input.destroy(); }
  if (!sessionId) return null;
  const title = titles.get(sessionId) || fallback || content || `Claude Code 对话 · ${updatedAt.toLocaleString()}`;
  return { provider: 'claude-code', accountId, sessionId, title, cwd, updatedAt: updatedAt.toISOString() };
}

async function scanNativeSessions(provider: unknown, options: { root?: string; accountId?: string }, sessionId?: string): Promise<NativeSessionCandidate[]> {
  if (provider !== 'codex' && provider !== 'claude-code' && provider !== 'antigravity') {
    throw new StudioError('INVALID_INPUT', '此工具尚不支持在 MESH 中接续旧对话。');
  }
  if (!options.accountId) throw new StudioError('INVALID_INPUT', '请先选择用于接续对话的 AI 账号。');
  if (provider === 'antigravity') {
    const executable = await findCli(provider);
    if (!executable) throw new StudioError('MODEL_OFFLINE', '未找到 Antigravity CLI。');
    const output = await runCli(provider, executable, ['conversations', 'list', '--limit', '0', '--sort', 'age'], tmpdir(), 15000);
    const cachePath = join(homedir(), '.gemini', 'antigravity-cli', 'cache', 'last_conversations.json');
    const cache = await readFile(cachePath, 'utf8').then(raw => JSON.parse(raw) as Record<string, unknown>).catch(() => ({}));
    const directories = antigravitySessionDirectories(cache);
    const items: NativeSessionCandidate[] = [];
    for (const line of output.split(/\r?\n/)) {
      const row = /^\s*([a-f0-9-]{36})\s+\S+\s+\S+\s+(\d{4}-\d\d-\d\d \d\d:\d\d)\s+idle(?:\s+(.*))?$/i.exec(line);
      if (!row || (sessionId && row[1] !== sessionId)) continue;
      const modified = new Date(row[2].replace(' ', 'T'));
      if (Number.isNaN(modified.getTime())) continue;
      items.push({ provider, accountId: options.accountId, sessionId: row[1], cwd: directories.get(row[1]) || '',
        title: text(row[3]) || 'Antigravity 对话', updatedAt: modified.toISOString() });
    }
    return items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 100);
  }
  const home = provider === 'codex' ? options.root || process.env.CODEX_HOME || join(homedir(), '.codex')
    : options.root || process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
  const root = join(home, provider === 'codex' ? 'sessions' : 'projects');
  const paths = await jsonlFiles(root);
  if (!paths.length) return [];
  const [titles, metadata] = provider === 'codex'
    ? await Promise.all([codexTitleIndex(home), openCodexThreadMetadata(home)]) : [new Map<string, string>(), undefined] as const;
  const candidates: NativeSessionCandidate[] = [];
  try {
    for (const path of paths) {
      try {
        const info = await stat(path);
        if (!info.isFile() || info.size < 1) continue;
        const item = provider === 'codex'
          ? codexCandidate(await jsonlHead(path), info.mtime, options.accountId, titles, metadata)
          : await claudeCandidate(path, info.mtime, options.accountId);
        if (sessionId && item?.sessionId === sessionId) return [item];
        if (sessionId) continue;
        if (item && !candidates.some(existing => existing.sessionId === item.sessionId)) candidates.push(item);
      } catch { /* Ignore incomplete or rotated logs. */ }
    }
  } finally {
    metadata?.close();
  }
  return candidates.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 100);
}

export function listNativeSessions(provider: unknown, options: { root?: string; accountId?: string } = {}) {
  return scanNativeSessions(provider, options);
}

export async function findNativeSession(provider: unknown, sessionId: unknown,
  options: { root?: string; accountId?: string } = {}): Promise<NativeSessionCandidate> {
  if (typeof sessionId !== 'string' || !/^[a-z0-9_-]{8,96}$/i.test(sessionId)) throw new StudioError('INVALID_INPUT', '已有会话编号无效。');
  const [found] = await scanNativeSessions(provider, options, sessionId);
  if (!found) throw new StudioError('NOT_FOUND', '这个本机 AI 会话已不存在或无法读取，请重新浏览会话列表。');
  return found;
}

export async function locateNativeSession(provider: unknown, sessionId: unknown, accountId: string, roots: Array<string | undefined>) {
  for (const root of roots) {
    try { return { candidate: await findNativeSession(provider, sessionId, { root, accountId }), root }; }
    catch (error) {
      if (!(error instanceof StudioError) || error.code !== 'NOT_FOUND') throw error;
    }
  }
  throw new StudioError('NOT_FOUND', '这个本机 AI 会话已不存在或无法读取，请重新浏览会话列表。');
}

