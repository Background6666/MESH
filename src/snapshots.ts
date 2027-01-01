import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { Store } from './store.ts';
import { StudioError } from './types.ts';
import { resolveSafeWorkspacePath } from './workspace.ts';

export type ChangedFileEntry = {
  path: string;
  action: 'CREATE' | 'MODIFY' | 'DELETE';
};

export type StepSnapshotRecord = {
  id: string;
  projectId: string;
  runId: string;
  stepSeq: number;
  taskKey: string;
  memberId: string;
  memberName: string;
  label: string;
  workspaceDir: string;
  kind: 'git' | 'files';
  changedFiles: ChangedFileEntry[];
  diffSummary: string;
  reverted: boolean;
  createdAt: string;
  revertedAt: string | null;
  canRevert: boolean;
  coverageNote: string | null;
};

type FileEntryData = {
  hash: string;
  base64: string;
};

type PendingSnapshotHandle = {
  projectId: string;
  runId: string;
  taskKey: string;
  memberId: string;
  memberName: string;
  label: string;
  workspaceDir: string;
  kind: 'git' | 'files';
  beforeTree?: string;
  beforeFiles?: DirectoryCapture;
};

type DirectoryCapture = { files: Map<string, FileEntryData>; omitted: string[]; limited: boolean; note: string | null };

const IGNORED_DIRS = new Set([
  '.git',
  '.mesh-worktrees',
  'node_modules',
  'dist',
  'build',
  '.next',
  '.nuxt',
  '.cache',
  'coverage',
  'target',
  '__pycache__',
  '.venv',
  'venv',
]);

const MAX_SNAPSHOT_FILES = 350;
const MAX_SNAPSHOT_FILE_BYTES = 1_500_000;

function resolveGitExecutable(): string {
  if (process.platform === 'win32') {
    const bundled = join(dirname(process.execPath), 'git', 'cmd', 'git.exe');
    const localApp = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Programs', 'Git', 'cmd', 'git.exe') : '';
    for (const candidate of [bundled, localApp, 'C:\\Program Files\\Git\\cmd\\git.exe', 'C:\\Program Files (x86)\\Git\\cmd\\git.exe']) {
      if (candidate && existsSync(candidate)) return candidate;
    }
  }
  return 'git';
}

function runGit(cwd: string, args: string[], envExtra?: Record<string, string>, input?: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise(resolvePromise => {
    const child = execFile(resolveGitExecutable(), args, {
      cwd,
      env: { ...process.env, ...envExtra },
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
      timeout: 15_000,
    }, (error, stdout, stderr) => {
      const code = error && typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === 'number'
        ? Number((error as NodeJS.ErrnoException & { code?: unknown }).code)
        : (error ? 1 : 0);
      resolvePromise({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
    if (input !== undefined) {
      child.stdin?.on('error', () => {});
      child.stdin?.end(input);
    }
  });
}

async function isGitWorkspace(workDir: string): Promise<boolean> {
  const res = await runGit(workDir, ['rev-parse', '--show-toplevel']);
  return res.code === 0 && normalizedRoot(res.stdout.trim()) === normalizedRoot(workDir);
}

export async function captureGitTree(workDir: string): Promise<string> {
  if (!await isGitWorkspace(workDir)) throw new StudioError('SNAPSHOT_FAILED', '工作目录不是 Git 仓库根目录。');
  const tempIndex = join(tmpdir(), `ai-studio-idx-${randomUUID()}`);
  try {
    const env = { GIT_INDEX_FILE: tempIndex };
    const head = await runGit(workDir, ['rev-parse', '--verify', '--quiet', 'HEAD^{tree}']);
    const loaded = await runGit(workDir, ['read-tree', head.code === 0 ? head.stdout.trim() : '--empty'], env);
    if (loaded.code !== 0) throw new StudioError('SNAPSHOT_FAILED', '无法读取 Git 初始树。');
    const add = await runGit(workDir, ['add', '-A'], env);
    if (add.code !== 0) {
      throw new StudioError('SNAPSHOT_FAILED', `无法抓取 Git 工作区快照：${add.stderr.trim() || 'git add 失败'}`);
    }
    const write = await runGit(workDir, ['write-tree'], env);
    if (write.code !== 0 || !write.stdout.trim()) {
      throw new StudioError('SNAPSHOT_FAILED', `无法写入 Git 快照树：${write.stderr.trim() || 'git write-tree 失败'}`);
    }
    return write.stdout.trim();
  } finally {
    try { rmSync(tempIndex, { force: true }); } catch {}
  }
}

async function diffGitTrees(workDir: string, beforeTree: string, afterTree: string): Promise<{
  changedFiles: ChangedFileEntry[];
  diffSummary: string;
}> {
  if (beforeTree === afterTree) return { changedFiles: [], diffSummary: '' };
  const statusRes = await runGit(workDir, ['diff', '--no-renames', '--name-status', '-z', beforeTree, afterTree]);
  if (statusRes.code !== 0) throw new StudioError('SNAPSHOT_FAILED', '无法读取快照差异。快照对象可能已失效。');
  const changedFiles: ChangedFileEntry[] = [];
  if (statusRes.code === 0 && statusRes.stdout) {
    const tokens = statusRes.stdout.split('\0').filter(Boolean);
    for (let i = 0; i < tokens.length; i += 2) {
      const flag = tokens[i]?.[0];
      const filePath = (tokens[i + 1] || '').replace(/\\/g, '/');
      if (!filePath) continue;
      const action: ChangedFileEntry['action'] = flag === 'A' ? 'CREATE' : flag === 'D' ? 'DELETE' : 'MODIFY';
      changedFiles.push({ path: filePath, action });
    }
  }
  const statRes = await runGit(workDir, ['diff', '--stat', beforeTree, afterTree]);
  const patchRes = await runGit(workDir, ['diff', '--unified=2', beforeTree, afterTree]);
  const statText = statRes.stdout.trim();
  const patchText = patchRes.stdout.trim().slice(0, 2600);
  const diffSummary = [statText, patchText].filter(Boolean).join('\n\n').slice(0, 3200);
  return { changedFiles, diffSummary };
}

function snapshotPath(workDir: string, path: string): string {
  const safe = resolveSafeWorkspacePath(workDir, path);
  const root = realpathSync(workDir);
  let part = root;
  for (const segment of safe.relPath.split('/')) {
    part = join(part, segment);
    try {
      if (lstatSync(part).isSymbolicLink()) throw new StudioError('UNDO_CONFLICT', `路径已变为符号链接：${path}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return safe.absPath;
}

function diskContent(path: string): Buffer | null {
  try {
    if (!lstatSync(path).isFile()) throw new StudioError('UNDO_CONFLICT', `目标已变为非普通文件：${path}`);
    return readFileSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function sameContent(a: Buffer | null, b: Buffer | null) {
  return a === null ? b === null : b !== null && a.equals(b);
}

type RestoreEntry = { path: string; absolute: string; before: Buffer | null; expected: Buffer | null };

function restoreEntries(
  workDir: string,
  entries: RestoreEntry[],
  matchesAfter: (entry: RestoreEntry) => boolean,
  matchesBefore = (_entry: RestoreEntry) => true,
) {
  const pending: RestoreEntry[] = [];
  const conflicts: string[] = [];
  for (const entry of entries) {
    if (sameContent(entry.expected, entry.before) && matchesBefore(entry)) continue;
    if (matchesAfter(entry)) pending.push(entry);
    else conflicts.push(entry.path);
  }
  if (conflicts.length) {
    throw new StudioError('UNDO_CONFLICT', '文件已在步骤结束后被修改，已取消回滚：' + conflicts.join('、'));
  }
  const verify = (entry: RestoreEntry) => {
    if (!sameContent(diskContent(snapshotPath(workDir, entry.path)), entry.expected)) {
      throw new StudioError('UNDO_CONFLICT', `文件已在步骤结束后被修改，已取消回滚：${entry.path}`);
    }
  };
  for (const entry of entries) verify(entry);
  const applied: RestoreEntry[] = [];
  const put = (entry: RestoreEntry, contents: Buffer | null) => {
    if (contents === null) {
      if (existsSync(entry.absolute)) unlinkSync(entry.absolute);
    } else {
      mkdirSync(dirname(entry.absolute), { recursive: true });
      const temp = join(dirname(entry.absolute), '.ai-studio-restore-' + randomUUID());
      const originalMode = existsSync(entry.absolute) ? statSync(entry.absolute).mode : undefined;
      try {
        writeFileSync(temp, contents, { flag: 'wx', mode: originalMode });
        renameSync(temp, entry.absolute);
      } finally {
        rmSync(temp, { force: true });
      }
    }
  };
  try {
    for (const entry of pending) {
      verify(entry);
      put(entry, entry.before);
      applied.push(entry);
    }
  } catch (error) {
    let failedRecovery = false;
    for (const entry of applied.reverse()) {
      try {
        if (sameContent(diskContent(snapshotPath(workDir, entry.path)), entry.before)) put(entry, entry.expected);
        else failedRecovery = true;
      } catch {
        failedRecovery = true;
      }
    }
    if (failedRecovery) throw new StudioError('SNAPSHOT_REVERT_FAILED', '回滚中断且部分文件无法恢复，请先核对磁盘。');
    throw error;
  }
}

async function gitChangedPaths(workDir: string, baseline: string, current: string) {
  if (baseline === current) return new Set<string>();
  const diff = await runGit(workDir, ['diff', '--no-renames', '--name-only', '-z', baseline, current, '--']);
  if (diff.code !== 0) throw new StudioError('SNAPSHOT_REVERT_FAILED', '无法核对 Git 快照对应的现有文件。');
  return new Set(diff.stdout.split('\0').filter(Boolean).map(path => path.replace(/\\/g, '/')));
}

async function restoreGitTree(
  workDir: string, beforeTree: string, afterTree: string, afterHashes?: Record<string, string | null>,
  rawBefore?: Record<string, string>,
): Promise<ChangedFileEntry[]> {
  if (!await isGitWorkspace(workDir)) throw new StudioError('INVALID_WORKSPACE', '工作目录已不再是该 Git 仓库的根目录。');
  const { changedFiles } = await diffGitTrees(workDir, beforeTree, afterTree);
  const base = resolve(tmpdir());
  const stage = mkdtempSync(join(base, 'ai-studio-restore-'));
  try {
    const env = { GIT_INDEX_FILE: join(stage, 'index') };
    const readRes = await runGit(workDir, ['read-tree', beforeTree], env);
    if (readRes.code !== 0) {
      throw new StudioError('SNAPSHOT_REVERT_FAILED', `无法读取历史快照树：${readRes.stderr.trim()}`);
    }
    const output = join(stage, 'files');
    mkdirSync(output);
    const selected = changedFiles.filter(file => file.action !== 'CREATE' && !Object.hasOwn(rawBefore ?? {}, file.path)).map(file => file.path);
    const checkoutRes = selected.length
      ? await runGit(workDir, ['checkout-index', '--prefix=' + output.replace(/\\/g, '/') + '/', '--stdin', '-z'], env, selected.join('\0') + '\0')
      : { code: 0, stderr: '' };
    if (checkoutRes.code !== 0) {
      throw new StudioError('SNAPSHOT_REVERT_FAILED', `恢复快照文件失败：${checkoutRes.stderr.trim()}`);
    }
    const beforeVersions = changedFiles.map(file => ({
      ...file, before: file.action === 'CREATE' ? null : Object.hasOwn(rawBefore ?? {}, file.path)
        ? Buffer.from(rawBefore![file.path], 'base64') : diskContent(snapshotPath(output, file.path)),
    }));
    if (beforeVersions.some(file => file.action !== 'CREATE' && file.before === null)) {
      throw new StudioError('SNAPSHOT_REVERT_FAILED', 'Git 快照缺少待还原的文件。');
    }
    const currentTree = await captureGitTree(workDir);
    const [changedBefore, changedAfter] = await Promise.all([
      gitChangedPaths(workDir, beforeTree, currentTree),
      gitChangedPaths(workDir, afterTree, currentTree),
    ]);
    const freshEntries = beforeVersions.map(entry => {
      const absolute = snapshotPath(workDir, entry.path);
      return { ...entry, absolute, expected: diskContent(absolute) };
    });
    restoreEntries(workDir, freshEntries,
      entry => !changedAfter.has(entry.path) && (!afterHashes ||
        (Object.hasOwn(afterHashes, entry.path) && afterHashes[entry.path] === fileHash(entry.expected))),
      entry => !changedBefore.has(entry.path),
    );
    return changedFiles;
  } finally {
    if (dirname(stage) === base) {
      try { rmSync(stage, { recursive: true, force: true, maxRetries: 2 }); } catch {}
    }
  }
}

export function approvalDirectoryFingerprint(workDir: string): string | null {
  const snapshot = captureDirectoryFiles(workDir);
  // Git's private metadata is not executable workspace input. Other omitted inputs cannot be verified.
  if (snapshot.limited || snapshot.omitted.some(path => path !== '.git' && path !== '.mesh-worktrees')) return null;
  const entries = [...snapshot.files.entries()].map(([path, file]) => [path, file.hash]).sort(([a], [b]) => a.localeCompare(b));
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}

function fileHash(content: Buffer | null) {
  return content === null ? null : createHash('sha256').update(content).digest('hex');
}

function captureDirectoryFiles(workDir: string): DirectoryCapture {
  const result = new Map<string, FileEntryData>();
  let overflow = false;
  const root = resolve(workDir);
  const omitted: string[] = [];
  const exclude = (path: string) => omitted.push(relative(root, path).replace(/\\/g, '/'));
  const walk = (dir: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      exclude(dir);
      return;
    }
    for (const entry of entries) {
      const abs = join(dir, entry.name);
      if (result.size >= MAX_SNAPSHOT_FILES) {
        overflow = true;
        break;
      }
      if (entry.isSymbolicLink()) {
        exclude(abs);
        continue;
      }
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) {
          exclude(abs);
          continue;
        }
        walk(abs);
        continue;
      }
      if (!entry.isFile()) continue;
      try {
        const st = statSync(abs);
        if (st.size > MAX_SNAPSHOT_FILE_BYTES) {
          exclude(abs);
          continue;
        }
        const buf = readFileSync(abs);
        const rel = relative(root, abs).replace(/\\/g, '/');
        result.set(rel, {
          hash: createHash('sha256').update(buf).digest('hex'),
          base64: buf.toString('base64'),
        });
      } catch { exclude(abs); }
    }
  };
  walk(root);
  const note = [overflow ? `达到 ${MAX_SNAPSHOT_FILES} 个文件的快照上限` : '',
    omitted.length ? `另有 ${omitted.length} 项被忽略、超过 1.5 MB 或无法读取` : ''].filter(Boolean).join('，');
  return { files: result, omitted, limited: overflow, note: note || null };
}

function diffFileMaps(before: DirectoryCapture, after: DirectoryCapture): {
  changedFiles: ChangedFileEntry[];
  beforeSubset: Record<string, string | null>;
  afterHashes: Record<string, string | null>;
  diffSummary: string;
} {
  const changedFiles: ChangedFileEntry[] = [];
  const beforeSubset: Record<string, string | null> = Object.create(null);
  const afterHashes: Record<string, string | null> = Object.create(null);
  const lines: string[] = [];
  const canConfirmMissing = (capture: DirectoryCapture, path: string) => !capture.limited &&
    !capture.omitted.some(omitted => !omitted || path === omitted || path.startsWith(omitted + '/'));

  for (const [path, afterData] of after.files.entries()) {
    const prev = before.files.get(path);
    if (!prev) {
      if (!canConfirmMissing(before, path)) continue;
      changedFiles.push({ path, action: 'CREATE' });
      beforeSubset[path] = null;
      afterHashes[path] = afterData.hash;
      lines.push(`+ [CREATE] ${path}`);
    } else if (prev.hash !== afterData.hash) {
      changedFiles.push({ path, action: 'MODIFY' });
      beforeSubset[path] = prev.base64;
      afterHashes[path] = afterData.hash;
      lines.push(`~ [MODIFY] ${path}`);
    }
  }
  for (const [path, prevData] of before.files.entries()) {
    if (!after.files.has(path) && canConfirmMissing(after, path)) {
      changedFiles.push({ path, action: 'DELETE' });
      beforeSubset[path] = prevData.base64;
      afterHashes[path] = null;
      lines.push(`- [DELETE] ${path}`);
    }
  }
  return {
    changedFiles,
    beforeSubset,
    afterHashes,
    diffSummary: lines.slice(0, 60).join('\n').slice(0, 3200),
  };
}

/**
 * Exclusive workspace write lock so multiple AI members never clobber files concurrently.
 * Supports AbortSignal so pausing or stopping immediately releases queued waiters.
 */
function normalizedRoot(path: string): string {
  const root = realpathSync(resolve(path));
  return process.platform === 'win32' ? root.toLowerCase() : root;
}

function overlaps(a: string | null, b: string | null) {
  if (a === null || b === null) return true;
  const within = (root: string, path: string) => {
    const rel = relative(root, path);
    return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
  };
  return within(a, b) || within(b, a);
}

export class WorkspaceWriteGate {
  private readonly active = new Set<{ ownerId: string; root: string | null }>();
  private readonly queue: Array<{
    ownerId: string;
    root: string | null;
    resolve: (release: () => void) => void;
    cleanup: () => void;
  }> = [];

  get currentOwner(): string | null {
    return this.active.values().next().value?.ownerId ?? null;
  }

  async acquire(ownerId: string, signal?: AbortSignal, workspaceDir?: string | null): Promise<() => void> {
    if (signal?.aborted) {
      throw new StudioError('RUN_STOPPED', '已停止当前运行。');
    }
    const root = workspaceDir ? normalizedRoot(workspaceDir) : null;
    return new Promise<() => void>((resolvePromise, rejectPromise) => {
      const onAbort = () => {
        const idx = this.queue.findIndex(item => item.resolve === resolvePromise);
        if (idx >= 0) this.queue.splice(idx, 1);
        rejectPromise(new StudioError('RUN_STOPPED', '已停止当前运行。'));
        this.pump();
      };
      const cleanup = () => {
        signal?.removeEventListener('abort', onAbort);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.queue.push({ ownerId, root, resolve: resolvePromise, cleanup });
      this.pump();
    });
  }

  private pump() {
    for (let index = 0; index < this.queue.length;) {
      const next = this.queue[index];
      if ([...this.active].some(item => overlaps(item.root, next.root)) ||
          this.queue.slice(0, index).some(item => overlaps(item.root, next.root))) {
        index++;
        continue;
      }
      this.queue.splice(index, 1);
      next.cleanup();
      const running = { ownerId: next.ownerId, root: next.root };
      this.active.add(running);
      next.resolve(() => { if (this.active.delete(running)) this.pump(); });
    }
  }
}

export const workspaceWriteGate = new WorkspaceWriteGate();

export class StepSnapshotStore {
  private readonly store: Store;

  constructor(store: Store) {
    this.store = store;
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS studio_step_snapshots (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        run_id TEXT NOT NULL REFERENCES studio_runs(id),
        step_seq INTEGER NOT NULL,
        task_key TEXT NOT NULL,
        member_id TEXT NOT NULL,
        member_name TEXT NOT NULL,
        label TEXT NOT NULL,
        workspace_dir TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('git', 'files')),
        before_ref TEXT NOT NULL,
        after_ref TEXT,
        changed_files_json TEXT NOT NULL DEFAULT '[]',
        diff_summary TEXT NOT NULL DEFAULT '',
        reverted INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        reverted_at TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS project_step_snapshots ON studio_step_snapshots (project_id, run_id, step_seq);
      CREATE TABLE IF NOT EXISTS studio_snapshot_blobs (
        id TEXT PRIMARY KEY,
        snapshot_id TEXT NOT NULL REFERENCES studio_step_snapshots(id) ON DELETE CASCADE,
        phase TEXT NOT NULL CHECK (phase IN ('before', 'after')),
        data_json TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS snapshot_blobs_lookup ON studio_snapshot_blobs (snapshot_id, phase);
      CREATE TABLE IF NOT EXISTS studio_snapshot_coverage (
        snapshot_id TEXT PRIMARY KEY REFERENCES studio_step_snapshots(id) ON DELETE CASCADE,
        note TEXT NOT NULL
      ) STRICT;
    `);
  }

  async beginStep(input: {
    projectId: string;
    runId: string;
    taskKey: string;
    memberId: string;
    memberName: string;
    label: string;
    workspaceDir: string;
  }): Promise<PendingSnapshotHandle | null> {
    if (!input.workspaceDir || !existsSync(input.workspaceDir)) return null;
    const useGit = await isGitWorkspace(input.workspaceDir);
    if (useGit) {
      const beforeTree = await captureGitTree(input.workspaceDir);
      return { ...input, kind: 'git', beforeTree, beforeFiles: captureDirectoryFiles(input.workspaceDir) };
    }
    const beforeFiles = captureDirectoryFiles(input.workspaceDir);
    return { ...input, kind: 'files', beforeFiles };
  }

  async finishStep(handle: PendingSnapshotHandle | null): Promise<{
    changed: boolean;
    changedFiles: ChangedFileEntry[];
    diffSummary: string;
    snapshot: StepSnapshotRecord | null;
    coverageNote: string | null;
  }> {
    if (!handle || !existsSync(handle.workspaceDir)) throw new StudioError('SNAPSHOT_FAILED', '工作目录无法读取，未完成步骤快照。');
    const db = this.store.db;
    const now = new Date().toISOString();

    if (handle.kind === 'git' && handle.beforeTree) {
      const afterTree = await captureGitTree(handle.workspaceDir);
      const { changedFiles, diffSummary } = await diffGitTrees(handle.workspaceDir, handle.beforeTree, afterTree);
      const ignored = await runGit(handle.workspaceDir, ['status', '--porcelain', '--ignored=matching', '--untracked-files=normal']);
      const rawBefore = Object.fromEntries(changedFiles.flatMap(file => {
        const entry = handle.beforeFiles?.files.get(file.path);
        return entry ? [[file.path, entry.base64]] : [];
      }));
      const notes = [
        ignored.code !== 0 || /^!! /m.test(ignored.stdout) ? 'Git 忽略项和仓库外改动不在回滚范围。' : '',
        changedFiles.some(file => file.action !== 'CREATE' && !Object.hasOwn(rawBefore, file.path))
          ? '部分文件按 Git 签出格式还原。' : '',
      ].filter(Boolean);
      const coverageNote = notes.join(' ') || null;
      if (!changedFiles.length) return { changed: false, changedFiles: [], diffSummary: '', snapshot: null, coverageNote };
      const afterHashes = Object.fromEntries(changedFiles.map(file => [
        file.path, fileHash(diskContent(snapshotPath(handle.workspaceDir, file.path))),
      ]));
      const id = randomUUID();
      const seqRow = db.prepare('SELECT COALESCE(MAX(step_seq), 0) AS max_seq FROM studio_step_snapshots WHERE run_id=?').get(handle.runId) as { max_seq?: number } | undefined;
      const stepSeq = Number(seqRow?.max_seq ?? 0) + 1;
      this.store.atomic(() => {
        db.prepare(`
          INSERT INTO studio_step_snapshots
            (id, project_id, run_id, step_seq, task_key, member_id, member_name, label, workspace_dir, kind, before_ref, after_ref, changed_files_json, diff_summary, reverted, created_at, reverted_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'git', ?, ?, ?, ?, 0, ?, NULL)
        `).run(id, handle.projectId, handle.runId, stepSeq, handle.taskKey, handle.memberId, handle.memberName, handle.label, handle.workspaceDir, handle.beforeTree, afterTree, JSON.stringify(changedFiles), diffSummary, now);
        const saveBlob = db.prepare('INSERT INTO studio_snapshot_blobs (id, snapshot_id, phase, data_json) VALUES (?, ?, ?, ?)');
        saveBlob.run(randomUUID(), id, 'before', JSON.stringify(rawBefore));
        saveBlob.run(randomUUID(), id, 'after', JSON.stringify(afterHashes));
        if (coverageNote) db.prepare('INSERT INTO studio_snapshot_coverage VALUES (?,?)').run(id, coverageNote);
      });
      return {
        changed: true,
        changedFiles,
        diffSummary,
        coverageNote,
        snapshot: {
          id,
          projectId: handle.projectId,
          runId: handle.runId,
          stepSeq,
          taskKey: handle.taskKey,
          memberId: handle.memberId,
          memberName: handle.memberName,
          label: handle.label,
          workspaceDir: handle.workspaceDir,
          kind: 'git',
          changedFiles,
          diffSummary,
          reverted: false,
          createdAt: now,
          revertedAt: null,
          canRevert: true,
          coverageNote,
        },
      };
    }

    if (handle.kind === 'files' && handle.beforeFiles) {
      const afterFiles = captureDirectoryFiles(handle.workspaceDir);
      const { changedFiles, beforeSubset, afterHashes, diffSummary } = diffFileMaps(handle.beforeFiles, afterFiles);
      const notes = [...new Set([handle.beforeFiles.note, afterFiles.note].filter(Boolean))];
      const coverageNote = notes.length ? `快照仅覆盖已读取文件：${notes.join('；')}。` : null;
      if (!changedFiles.length) return { changed: false, changedFiles: [], diffSummary: '', snapshot: null, coverageNote };
      const id = randomUUID();
      const blobId = randomUUID();
      const afterId = randomUUID();
      const seqRow = db.prepare('SELECT COALESCE(MAX(step_seq), 0) AS max_seq FROM studio_step_snapshots WHERE run_id=?').get(handle.runId) as { max_seq?: number } | undefined;
      const stepSeq = Number(seqRow?.max_seq ?? 0) + 1;
      this.store.atomic(() => {
        db.prepare(`
          INSERT INTO studio_step_snapshots
            (id, project_id, run_id, step_seq, task_key, member_id, member_name, label, workspace_dir, kind, before_ref, after_ref, changed_files_json, diff_summary, reverted, created_at, reverted_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'files', ?, ?, ?, ?, 0, ?, NULL)
        `).run(id, handle.projectId, handle.runId, stepSeq, handle.taskKey, handle.memberId, handle.memberName, handle.label, handle.workspaceDir, blobId, afterId, JSON.stringify(changedFiles), diffSummary, now);
        const saveBlob = db.prepare('INSERT INTO studio_snapshot_blobs (id, snapshot_id, phase, data_json) VALUES (?, ?, ?, ?)');
        saveBlob.run(blobId, id, 'before', JSON.stringify(beforeSubset));
        saveBlob.run(afterId, id, 'after', JSON.stringify(afterHashes));
        if (coverageNote) db.prepare('INSERT INTO studio_snapshot_coverage VALUES (?,?)').run(id, coverageNote);
      });
      return {
        changed: true,
        changedFiles,
        diffSummary,
        coverageNote,
        snapshot: {
          id,
          projectId: handle.projectId,
          runId: handle.runId,
          stepSeq,
          taskKey: handle.taskKey,
          memberId: handle.memberId,
          memberName: handle.memberName,
          label: handle.label,
          workspaceDir: handle.workspaceDir,
          kind: 'files',
          changedFiles,
          diffSummary,
          reverted: false,
          createdAt: now,
          revertedAt: null,
          canRevert: true,
          coverageNote,
        },
      };
    }

    throw new StudioError('SNAPSHOT_FAILED', '找不到步骤开始前的快照。');
  }

  list(projectId: string, runId?: string): StepSnapshotRecord[] {
    const db = this.store.db;
    const select = `
      SELECT s.*, c.note AS coverage_note FROM studio_step_snapshots s
      LEFT JOIN studio_snapshot_coverage c ON c.snapshot_id=s.id WHERE s.project_id=?
    `;
    const rows = (runId
      ? db.prepare(select + ' AND s.run_id=? ORDER BY s.step_seq DESC LIMIT 80').all(projectId, runId)
      : db.prepare(select + ' ORDER BY s.rowid DESC LIMIT 80').all(projectId)
    ) as Array<{
      id: string; project_id: string; run_id: string; step_seq: number; task_key: string;
      member_id: string; member_name: string; label: string; workspace_dir: string;
      kind: 'git' | 'files'; changed_files_json: string; diff_summary: string;
      reverted: number; created_at: string; reverted_at: string | null; after_ref: string | null; coverage_note: string | null;
    }>;
    return rows.map(row => {
      let changedFiles: ChangedFileEntry[] = [];
      try { changedFiles = JSON.parse(row.changed_files_json); } catch {}
      return {
        id: row.id,
        projectId: row.project_id,
        runId: row.run_id,
        stepSeq: row.step_seq,
        taskKey: row.task_key,
        memberId: row.member_id,
        memberName: row.member_name,
        label: row.label,
        workspaceDir: row.workspace_dir,
        kind: row.kind,
        changedFiles,
        diffSummary: row.diff_summary,
        reverted: Boolean(row.reverted),
        createdAt: row.created_at,
        revertedAt: row.reverted_at,
        canRevert: !row.reverted && Boolean(row.after_ref),
        coverageNote: row.coverage_note ?? (!row.after_ref ? '旧快照缺少写后校验数据，只能查看。' : null),
      };
    });
  }

  async revertStep(
    projectId: string,
    runId: string,
    snapshotId?: string,
    opts?: { allowWhileRunning?: boolean; onCommitted?: (snapshotId: string) => void },
  ): Promise<{
    reverted: boolean;
    snapshotId: string;
    stepSeq: number;
    label: string;
    memberName: string;
    files: ChangedFileEntry[];
  }> {
    const db = this.store.db;
    const selected = (snapshotId
      ? db.prepare('SELECT id,workspace_dir FROM studio_step_snapshots WHERE project_id=? AND run_id=? AND id=?').get(projectId, runId, snapshotId)
      : db.prepare('SELECT id,workspace_dir FROM studio_step_snapshots WHERE project_id=? AND run_id=? AND reverted=0 ORDER BY step_seq DESC LIMIT 1').get(projectId, runId)
    ) as { id: string; workspace_dir: string } | undefined;
    if (!selected) throw new StudioError('NOT_FOUND', '本轮没有可回滚的逐步快照。');
    if (!existsSync(selected.workspace_dir)) throw new StudioError('INVALID_WORKSPACE', '快照的工作目录不存在。');
    const release = await workspaceWriteGate.acquire(runId, undefined, selected.workspace_dir);
    try {
      if (!opts?.allowWhileRunning && db.prepare("SELECT 1 FROM studio_runs WHERE project_id=? AND state='RUNNING' LIMIT 1").get(projectId)) {
        throw new StudioError('BUSY', '项目正在运行中，请先暂停或停止后再回滚。');
      }
      return await this.restoreStep(projectId, runId, selected.id, opts?.onCommitted);
    } finally {
      release();
    }
  }

  private async restoreStep(projectId: string, runId: string, snapshotId: string, onCommitted?: (snapshotId: string) => void) {
    const db = this.store.db;
    const row = db.prepare('SELECT * FROM studio_step_snapshots WHERE project_id=? AND run_id=? AND id=?')
      .get(projectId, runId, snapshotId) as {
      id: string; step_seq: number; label: string; member_name: string; workspace_dir: string;
      kind: 'git' | 'files'; before_ref: string; after_ref: string | null;
      changed_files_json: string; reverted: number;
    } | undefined;

    if (!row) throw new StudioError('NOT_FOUND', '本轮没有可回滚的逐步快照。');
    if (row.reverted) throw new StudioError('ALREADY_REVERTED', '该步骤快照已经回滚过了。');
    if (!row.after_ref) throw new StudioError('SNAPSHOT_UNVERIFIED', '旧快照缺少写后校验数据，无法安全回滚。');
    if (db.prepare('SELECT 1 FROM studio_step_snapshots WHERE run_id=? AND reverted=0 AND step_seq>?').get(runId, row.step_seq)) {
      throw new StudioError('UNDO_ORDER', '请先逐步回滚后续快照，再回滚这一步。');
    }
    if (!existsSync(row.workspace_dir)) {
      throw new StudioError('INVALID_WORKSPACE', `目标工作目录不存在：${row.workspace_dir}`);
    }

    let files: ChangedFileEntry[] = [];
    try { files = JSON.parse(row.changed_files_json); } catch {}

    const afterBlob = db.prepare("SELECT data_json FROM studio_snapshot_blobs WHERE snapshot_id=? AND phase='after'")
      .get(row.id) as { data_json?: string } | undefined;
    const afterHashes = afterBlob?.data_json ? JSON.parse(afterBlob.data_json) as Record<string, string | null> : undefined;
    if (row.kind === 'git') {
      const raw = db.prepare("SELECT data_json FROM studio_snapshot_blobs WHERE snapshot_id=? AND phase='before'")
        .get(row.id) as { data_json?: string } | undefined;
      files = await restoreGitTree(row.workspace_dir, row.before_ref, row.after_ref, afterHashes,
        raw?.data_json ? JSON.parse(raw.data_json) as Record<string, string> : undefined);
    } else {
      const blob = db.prepare('SELECT data_json FROM studio_snapshot_blobs WHERE id=? AND snapshot_id=?').get(row.before_ref, row.id) as { data_json?: string } | undefined;
      if (!blob?.data_json || !afterHashes || !files.length) throw new StudioError('SNAPSHOT_REVERT_FAILED', '未找到该步骤的完整文件快照数据。');
      const beforeSubset = JSON.parse(blob.data_json) as Record<string, string | null>;
      const entries = files.map(file => {
        if (!Object.hasOwn(beforeSubset, file.path) || !Object.hasOwn(afterHashes, file.path)) {
          throw new StudioError('SNAPSHOT_REVERT_FAILED', `快照不完整：${file.path}`);
        }
        const absolute = snapshotPath(row.workspace_dir, file.path);
        const before = beforeSubset[file.path];
        return { path: file.path, absolute, before: before === null ? null : Buffer.from(before, 'base64'), expected: diskContent(absolute) };
      });
      restoreEntries(row.workspace_dir, entries, entry => fileHash(entry.expected) === afterHashes[entry.path]);
    }

    const now = new Date().toISOString();
    this.store.atomic(() => {
      db.prepare('UPDATE studio_step_snapshots SET reverted=1, reverted_at=? WHERE id=?').run(now, row.id);
      onCommitted?.(row.id);
    });
    return {
      reverted: true,
      snapshotId: row.id,
      stepSeq: row.step_seq,
      label: row.label,
      memberName: row.member_name,
      files,
    };
  }
}
