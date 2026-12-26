import { fileEvidenceKey } from './evidence.ts';
import { spawn } from 'node:child_process';
import { accessSync, closeSync, constants as fsConstants, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, extname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { StudioError } from './types.ts';

export type WorkspaceFileEntry = {
  path: string;
  size: number;
};

export type FileDirective =
  | { kind: 'LIST'; path?: string; depth?: number }
  | { kind: 'SEARCH'; query: string; subPath?: string }
  | { kind: 'READ'; path: string; startLine?: number; endLine?: number }
  | { kind: 'GIT'; action: 'status' | 'diff' | 'log'; path?: string }
  | { kind: 'CMD'; command: string; cwd?: string }
  | { kind: 'WRITE'; path: string; content: string }
  | { kind: 'EDIT'; path: string; find: string; replace: string }
  | { kind: 'DELETE'; path: string }
  | { kind: 'WEB_SEARCH'; query: string; limit?: number }
  | { kind: 'WEB_FETCH'; url: string; maxChars?: number }
  | { kind: 'EVIDENCE_READ'; code: string }
  | { kind: 'BROWSER'; action: 'open' | 'read' | 'screenshot' | 'click' | 'type' | 'scroll'; url: string; savePath?: string; selector?: string; text?: string; delta?: number };

export type SearchMatch = {
  path: string;
  line: number;
  text: string;
};

export type CommandOutcome = {
  command: string;
  exitCode: number | null;
  timedOut: boolean;
  summary: string;
  fullLog: string;
  durationMs: number;
};

export type AppliedFileChange = {
  relPath: string;
  action: 'CREATE' | 'MODIFY' | 'DELETE';
  existed: boolean;
  beforeContent: string | null;
  afterContent: string | null;
  diffText: string;
};

export type FileOpFailure = {
  kind: 'WRITE' | 'EDIT' | 'DELETE';
  path: string;
  reason: string;
  currentContent?: string;
};

const IGNORED_DIRS = new Set([
  '.git',
  '.mesh-worktrees',
  'node_modules',
  '.next',
  '.nuxt',
  'dist',
  'build',
  'out',
  'coverage',
  '.cache',
  '__pycache__',
  '.venv',
  'venv',
  '.idea',
  '.vs',
  '.turbo',
  'target',
]);

const MAX_READ_BYTES = 256 * 1024;
const MAX_EDIT_BYTES = 2 * 1024 * 1024;
const MAX_WRITE_BYTES = 2 * 1024 * 1024;
const MAX_DIFF_LINE_CHARS = 400;
const MAX_DIFF_PREVIEW_CHARS = 16 * 1024;
const workspaceLocks = new Map<string, Promise<void>>();

const WINDOWS_MISSING_SEARCH_CLIS = new Set(['rg', 'ripgrep', 'grep', 'egrep', 'fgrep', 'ag', 'fd']);

function splitWindowsPathEnv(raw: string): string[] {
  const dirs: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (ch === ';' && !inQuotes) {
      const cleaned = cur.trim();
      if (cleaned) dirs.push(cleaned);
      cur = '';
      continue;
    }
    cur += ch;
  }
  const tail = cur.trim();
  if (tail) dirs.push(tail);
  return dirs;
}

export function detectMissingWindowsCli(
  command: string,
  opts?: { platform?: string; pathEnv?: string; pathextEnv?: string; existsFn?: (p: string) => boolean },
): string | null {
  const platform = opts?.platform ?? process.platform;
  if (platform !== 'win32') return null;
  const trimmed = command.trim();
  if (!trimmed) return null;
  // Unwrap leading PowerShell call operator `& 'rg' ...` or `& rg ...` before rejecting shell chaining metacharacters
  const psCall = /^&\s+(?:'([^']+)'|"([^"]+)"|(\S+))(?:\s|$)/.exec(trimmed);
  const bodyToCheck = psCall ? trimmed.slice(trimmed.indexOf(psCall[1] ?? psCall[2] ?? psCall[3] ?? '')) : trimmed;
  if (/[;&|<>`\r\n]|\$\(/.test(bodyToCheck)) return null;
  let leading = '';
  if (psCall) {
    leading = (psCall[1] ?? psCall[2] ?? psCall[3] ?? '').trim();
  } else {
    const firstTok = /^(?:'([^']+)'|"([^"]+)"|(\S+))/.exec(trimmed);
    leading = (firstTok?.[1] ?? firstTok?.[2] ?? firstTok?.[3] ?? '').trim();
  }
  if (!leading || /[\\/]/.test(leading)) return null;
  const lowerLeading = leading.toLowerCase();
  const explicitExtMatch = /\.(exe|cmd|bat|com)$/i.exec(lowerLeading);
  const baseName = explicitExtMatch ? lowerLeading.slice(0, -explicitExtMatch[0].length) : lowerLeading;
  if (!WINDOWS_MISSING_SEARCH_CLIS.has(baseName)) return null;

  const pathEnv = opts?.pathEnv ?? process.env.PATH ?? process.env.Path ?? '';
  const pathextRaw = (opts?.pathextEnv ?? process.env.PATHEXT ?? '').trim() || '.COM;.EXE;.BAT;.CMD';
  const checkExists = opts?.existsFn ?? existsSync;
  const exts = pathextRaw
    .split(';')
    .map(e => e.trim())
    .filter(Boolean);
  const dirs = splitWindowsPathEnv(pathEnv);
  if (opts?.pathEnv === undefined) {
    const runtimeDir = dirname(process.execPath);
    if (runtimeDir) dirs.unshift(runtimeDir);
  }

  for (const dir of dirs) {
    if (explicitExtMatch) {
      if (checkExists(join(dir, lowerLeading))) return null;
      continue;
    }
    for (const ext of exts) {
      if (checkExists(join(dir, `${baseName}${ext}`))) return null;
    }
    if (checkExists(join(dir, baseName))) return null;
  }
  return baseName;
}

export const WORKSPACE_PROTOCOL_PROMPT = [
  '【AI Studio 全机 Harness 工具协议（省 Token 优先）】',
  '遵循「先列目录/搜索定位，再按需读取片段，最后精确补丁」原则，尽量避免整文件读取和整文件覆写。',
  '可用标签块（禁止对代码做 JSON 转义，直接写原始文本）：',
  '1) 浏览任意目录结构：<<<STUDIO_LIST path="目录路径（支持绝对路径、~ 或相对路径，可留空）" depth="2">>>',
  '2) 搜索文件定位行号（支持普通关键词与多词正则 | 匹配，无需审批）：<<<STUDIO_SEARCH query="关键词或词A|词B" path="可选目录或文件路径">>>',
  '3) 按需读取文件或行段（推荐带起止行号省 Token）：<<<STUDIO_READ path="文件路径" startLine="1" endLine="120">>>',
  '4) 查看 Git 状态/差异/日志：<<<STUDIO_GIT action="status" path="可选仓库目录">>>（支持 status / diff / log）',
  '5) 精确局部修改（优先使用，支持最大 2 MB 源码文件）：',
  '<<<STUDIO_EDIT path="文件路径">>>',
  '<<<FIND>>>',
  '需要替换的原片段',
  '<<<REPLACE>>>',
  '替换后的新片段',
  '<<<END_STUDIO_EDIT>>>',
  '6) 新建或覆写文件：',
  '<<<STUDIO_WRITE path="文件路径">>>',
  '完整内容',
  '<<<END_STUDIO_WRITE>>>',
  '7) 删除文件：<<<STUDIO_DELETE path="文件路径">>>',
  '8) 运行本机终端命令：<<<STUDIO_CMD command="命令内容" cwd="可选工作目录">>>',
  '9) 互联网实时搜索：<<<STUDIO_WEB_SEARCH query="搜索词" limit="6">>>',
  '10) 抓取网页/文档/接口正文：<<<STUDIO_WEB_FETCH url="https://..." maxChars="12000">>>',
  '11) 展开本轮共享资料：<<<STUDIO_EVIDENCE_READ id="#E1">>>',
  '11) 使用独立浏览器：<<<STUDIO_BROWSER action="open|read|screenshot|click|type|scroll" url="可选 https://..." selector="点击或输入的 CSS 选择器" text="输入内容">>>。登录、验证码、支付或外发由用户接管。',
  '规则：在「完全权限」下支持全电脑任意路径（如 D:\\...、C:\\Users\\...\\Desktop\\...）及联网/浏览器自动放行；在「工作区」模式下限定在绑定的项目目录内；超出当前权限的操作会弹出用户审批卡片或按自定义策略拦截。',
].join('\n');

export function workspaceProtocolFor(permissionLevel: 'read_only' | 'research' | 'workspace' | 'full_access' | 'custom', opts?: { hostWide?: boolean; defaultDir?: string | null }): string {
  const hostNote = opts?.hostWide
    ? `当前已开启【全机路径模式】，所有文件/命令标签均支持绝对路径（如 D:\\...、~/Desktop/...）与相对路径（默认基目录：${opts.defaultDir || homedir()}）。`
    : opts?.defaultDir
      ? `当前路径作用域限定在项目目录：${opts.defaultDir}（请使用相对路径）。`
      : `当前默认基目录：${homedir()}。`;
  const winNote = process.platform === 'win32'
    ? 'Windows 命令提示：搜索代码请直接用 <<<STUDIO_SEARCH>>>（不要用 STUDIO_CMD 调 rg/grep）；每条 <<<STUDIO_CMD>>> 只发单条简单命令（不要用 && 或 ; 拼接，PowerShell 5.1 不支持 &&，且拼接命令会触发人工审批）；使用 --test-name-pattern 含 | 时必须加双引号（如 --test-name-pattern="词A|词B"），避免裸 | 触发管道审批。'
    : '';
  const hint = permissionLevel === 'read_only'
    ? '当前权限挡位：【只读（阅读）】— 仅放行列目录、搜索、读取文件与查看 Git；禁止静默写入、联网与终端命令。'
    : permissionLevel === 'research'
      ? '当前权限挡位：【爬墙（搜集资料）】— 放行只读本地文件 + 公开联网搜索（STUDIO_WEB_SEARCH / 原生搜索）与公开网页读取（STUDIO_WEB_FETCH），共享资料库自动去重；禁止写入文件或执行终端命令。'
      : permissionLevel === 'workspace'
        ? '当前权限挡位：【工作区（小范围工作）】— 放行目录内读写、补丁、本地 Git、构建与测试命令，并启用防冲突写锁与逐步快照；联网、浏览器与远程推送需审批。'
        : permissionLevel === 'full_access'
          ? '当前权限挡位：【完全权限（满血模式 + 平台硬兜底）】— 放行原生工具、MCP/Skills、文件读写、终端命令、Git 与联网；平台在每步自动加独占写锁、记录逐步快照（支持一键回滚上一步）并支持随时暂停。'
          : '当前权限挡位：【自定义】— 按用户自定义策略逐项控制，未配置的操作默认禁止。';
  if (permissionLevel === 'read_only') {
    // Keep the existing permission marker: provider adapters also use it to restrict tool schemas.
    return [
      hint, hostNote,
      '只读工具按需使用，先搜索定位再读行段，属性写在 >>> 内：',
      '<<<STUDIO_LIST path="目录" depth="2">>>',
      '<<<STUDIO_SEARCH query="关键词或词A|词B" path="可选目录或文件">>>',
      '<<<STUDIO_READ path="文件路径" startLine="1" endLine="120">>>',
      '<<<STUDIO_GIT action="status" path="可选仓库目录">>>（status / diff / log）',
      '<<<STUDIO_EVIDENCE_READ id="#E1">>>（展开共享资料）',
    ].join('\n');
  }
  return [WORKSPACE_PROTOCOL_PROMPT, hostNote, winNote, hint].filter(Boolean).join('\n');
}

// Remote team tasks only get the file tags the workflow will accept; commands, Git, network and the browser are denied.
export function teamFileProtocol(paths: string[]): string {
  const listed = paths.slice(0, 60).join('、') + (paths.length > 60 ? ` 等 ${paths.length} 个文件` : '');
  return [
    '【远程小组任务 · MESH 平台文件工具】授权副本可写，由 MESH 平台代为落盘。底层客户端处于只读沙箱是正常的隔离设计，不代表任务只读，请勿因此放弃修改，直接输出下列标签。',
    '只能使用以下标签（属性写在 >>> 内部，代码直接写原始文本，不做 JSON 转义）：',
    '<<<STUDIO_LIST path="目录" depth="2">>> / <<<STUDIO_SEARCH query="关键词" path="可选路径">>> / <<<STUDIO_READ path="文件路径" startLine="1" endLine="120">>>',
    '<<<STUDIO_EDIT path="文件路径">>>\n<<<FIND>>>\n需要替换的原片段\n<<<REPLACE>>>\n替换后的新片段\n<<<END_STUDIO_EDIT>>>',
    '<<<STUDIO_WRITE path="文件路径">>>\n完整内容\n<<<END_STUDIO_WRITE>>>',
    '<<<STUDIO_DELETE path="文件路径">>>（需创建者单次批准）',
    '只能读写这些授权文件（相对路径）：' + listed,
    '本任务不能运行命令、测试、Git、联网或浏览器。创建者会在本机运行必要的命令和测试；交付时说明尚未在本机验收。',
  ].join('\n');
}

function toPosix(pathValue: string): string {
  return pathValue.split(sep).join('/');
}

function normalizePathCase(pathValue: string): string {
  return process.platform === 'win32' ? pathValue.toLowerCase() : pathValue;
}

function isInsideRoot(realRoot: string, targetReal: string): boolean {
  const rel = relative(realRoot, targetReal);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export function validateWorkspaceDir(rawPath: string): string {
  const cleaned = typeof rawPath === 'string' ? rawPath.trim() : '';
  if (!cleaned || cleaned.length > 400 || cleaned.includes('\0')) {
    throw new StudioError('INVALID_WORKSPACE', '请填写有效的本机工作目录绝对路径。');
  }
  if (!isAbsolute(cleaned)) {
    throw new StudioError('INVALID_WORKSPACE', '工作目录必须是绝对路径（例如 D:\\my-project）。');
  }
  const resolved = resolve(cleaned);
  let stats;
  try {
    stats = statSync(resolved);
  } catch {
    throw new StudioError('INVALID_WORKSPACE', `找不到工作目录：${resolved}`);
  }
  if (!stats.isDirectory()) {
    throw new StudioError('INVALID_WORKSPACE', `所选路径不是文件夹：${resolved}`);
  }
  const real = realpathSync(resolved);
  if (parse(real).root === real) {
    throw new StudioError('INVALID_WORKSPACE', '为保障安全，不能直接将整个磁盘根目录设为工作目录，请选择具体项目文件夹。');
  }
  const blocked = [
    process.env.WINDIR,
    process.env.SYSTEMROOT,
    process.env.PROGRAMFILES,
    process.env['PROGRAMFILES(X86)'],
    process.env.PROGRAMDATA,
    homedir(),
    dirname(homedir()),
    '/etc',
    '/usr',
    '/bin',
    '/sbin',
    '/System',
  ]
    .filter((item): item is string => Boolean(item))
    .map(item => {
      try { return normalizePathCase(realpathSync(resolve(item))); } catch { return normalizePathCase(resolve(item)); }
    });
  const normReal = normalizePathCase(real);
  for (const dir of blocked) {
    if (normReal === dir) {
      throw new StudioError('INVALID_WORKSPACE', `为保障系统安全，不能直接使用受保护目录（${real}），请选择其中的具体项目子文件夹。`);
    }
    if ((dir.endsWith('\\windows') || dir.endsWith('\\program files') || dir.endsWith('\\program files (x86)') || dir.endsWith('\\programdata'))
      && normReal.startsWith(dir + sep)) {
      throw new StudioError('INVALID_WORKSPACE', `为保障系统安全，不能将系统目录（${real}）设为工作目录。`);
    }
  }
  return real;
}

export function resolveSafeWorkspacePath(rootDir: string, relPath: string): { absPath: string; relPath: string } {
  const realRoot = validateWorkspaceDir(rootDir);
  const raw = typeof relPath === 'string' ? relPath.trim().replace(/^["'`]|["'`]$/g, '') : '';
  if (!raw || raw.length > 320 || raw.includes('\0')) {
    throw new StudioError('INVALID_FILE_PATH', '文件路径无效。');
  }
  const normalizedInput = raw.replace(/\\/g, '/').replace(/^\.\//, '');
  if (normalizedInput.startsWith('/') || /^[A-Za-z]:/.test(normalizedInput)) {
    throw new StudioError('INVALID_FILE_PATH', `文件路径必须为工作目录内的相对路径：${raw}`);
  }
  const segments = normalizedInput.split('/').filter(Boolean);
  if (!segments.length || segments.some(seg => seg === '.' || seg === '..')) {
    throw new StudioError('INVALID_FILE_PATH', `禁止越界路径：${raw}`);
  }
  if (segments.some(isGitMetadataSegment)) {
    throw new StudioError('INVALID_FILE_PATH', `为保护版本库，禁止直接读写 .git 目录：${raw}`);
  }

  const target = resolve(realRoot, ...segments);
  const rel = relative(realRoot, target);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new StudioError('INVALID_FILE_PATH', `路径超出工作目录范围：${raw}`);
  }

  // Verify nearest existing ancestor does not escape workspace via symlink
  let cursor = target;
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  const realCursor = realpathSync(cursor);
  if (!isInsideRoot(realRoot, realCursor)) {
    throw new StudioError('INVALID_FILE_PATH', `检测到符号链接越界，已阻止访问：${raw}`);
  }
  // Check the resolved path too: a symlink or junction inside the workspace can point at .git on any platform,
  // and Windows also reaches .git through 8.3 short names (GIT~1), which only the native real path expands.
  let nativeRel = '';
  try { nativeRel = relative(realpathSync.native(realRoot), realpathSync.native(cursor)); } catch {}
  if (nativeRel.split(/[\\/]+/).some(isGitMetadataSegment)) {
    throw new StudioError('INVALID_FILE_PATH', `为保护版本库，禁止直接读写 .git 目录：${raw}`);
  }

  return { absPath: target, relPath: toPosix(rel) };
}

// Windows and macOS compare names without case, and Windows drops trailing dots and spaces and reads
// `name::$DATA` as `name`, so `.GIT`, `.git.` and `.git::$INDEX_ALLOCATION` all open the real .git directory.
function isGitMetadataSegment(segment: string): boolean {
  return segment.split(':')[0].replace(/[. ]+$/, '').toLowerCase() === '.git';
}

function isProtectedOsKernelDir(absPath: string): boolean {
  const norm = normalizePathCase(resolve(absPath));
  if (process.platform === 'win32') {
    const winDir = normalizePathCase(resolve(process.env.WINDIR || process.env.SYSTEMROOT || 'C:\\Windows'));
    const blocked = [
      resolve(winDir, 'system32'),
      resolve(winDir, 'syswow64'),
      resolve(winDir, 'winsxs'),
      resolve(winDir, 'boot'),
    ].map(normalizePathCase);
    return blocked.some(b => norm === b || norm.startsWith(b + sep));
  }
  const blockedPosix = ['/bin', '/sbin', '/usr/bin', '/usr/sbin', '/boot', '/sys', '/proc', '/dev', '/System'];
  return blockedPosix.some(b => norm === b || norm.startsWith(b + '/'));
}

export function resolveHostPath(
  baseDir: string | null,
  rawPath: string,
  opts?: { hostWide?: boolean; forWrite?: boolean; allowDir?: boolean },
): { absPath: string; relPath: string } {
  const hostWide = Boolean(opts?.hostWide);
  if (!hostWide) {
    if (!baseDir) {
      throw new StudioError('WORKSPACE_REQUIRED', '当前处于限定工作区模式，请先绑定项目目录或切换到「完全权限」以访问全机文件。');
    }
    return resolveSafeWorkspacePath(baseDir, rawPath);
  }

  let cleaned = typeof rawPath === 'string' ? rawPath.trim().replace(/^["'`]|["'`]$/g, '').trim() : '';
  if (!cleaned || cleaned.length > 500 || cleaned.includes('\0')) {
    throw new StudioError('INVALID_FILE_PATH', '文件路径无效。');
  }
  if (/^file:\/\//i.test(cleaned)) {
    try { cleaned = fileURLToPath(cleaned); } catch {}
  }
  if (cleaned === '~') cleaned = homedir();
  else if (cleaned.startsWith('~/') || cleaned.startsWith('~\\')) {
    cleaned = join(homedir(), cleaned.slice(2));
  }

  const effectiveBase = baseDir && existsSync(baseDir) ? resolve(baseDir) : homedir();
  const absPath = isAbsolute(cleaned) ? resolve(cleaned) : resolve(effectiveBase, cleaned);

  if (opts?.forWrite) {
    if (parse(absPath).root === absPath) {
      throw new StudioError('INVALID_FILE_PATH', `禁止直接修改磁盘根目录：${absPath}`);
    }
    if (isProtectedOsKernelDir(absPath)) {
      throw new StudioError('INVALID_FILE_PATH', `为保护操作系统稳定，禁止写入或删除系统内核目录：${absPath}`);
    }
    const segs = absPath.split(/[\\/]+/).filter(Boolean);
    // Symlinks (any platform) and short names (GIT~1, Windows) only show .git in the native real path
    // of the nearest existing ancestor.
    let nativeSegs: string[] = [];
    let cursor = absPath;
    while (!existsSync(cursor) && dirname(cursor) !== cursor) cursor = dirname(cursor);
    try { nativeSegs = realpathSync.native(cursor).split(/[\\/]+/); } catch {}
    if (segs.some(isGitMetadataSegment) || nativeSegs.some(isGitMetadataSegment)) {
      throw new StudioError('INVALID_FILE_PATH', `为保护版本库元数据，请通过 git 命令操作 .git 目录：${absPath}`);
    }
  }

  let displayRel = toPosix(absPath);
  if (baseDir && existsSync(baseDir)) {
    try {
      const realBase = realpathSync(resolve(baseDir));
      const rel = relative(realBase, absPath);
      if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
        displayRel = toPosix(rel);
      } else if (rel === '' && opts?.allowDir) {
        displayRel = '.';
      }
    } catch {}
  }
  return { absPath, relPath: displayRel };
}

export function listDirectoryEntries(
  baseDir: string | null,
  rawPath?: string,
  opts?: { hostWide?: boolean; maxDepth?: number; limit?: number },
): { dirPath: string; entries: Array<{ path: string; kind: 'dir' | 'file'; size?: number }> } {
  const hostWide = Boolean(opts?.hostWide);
  const effectiveBase = baseDir && existsSync(baseDir) ? resolve(baseDir) : homedir();
  const targetDir = rawPath && rawPath.trim() && rawPath.trim() !== '.'
    ? resolveHostPath(effectiveBase, rawPath, { hostWide, allowDir: true }).absPath
    : effectiveBase;
  let st;
  try {
    st = statSync(targetDir);
  } catch {
    throw new StudioError('FILE_NOT_FOUND', `找不到目录：${targetDir}`);
  }
  if (!st.isDirectory()) {
    throw new StudioError('INVALID_FILE_PATH', `目标不是文件夹：${targetDir}`);
  }

  const maxDepth = Math.max(1, Math.min(4, Math.round(opts?.maxDepth ?? 2)));
  const limit = Math.max(10, Math.min(200, Math.round(opts?.limit ?? 100)));
  const entries: Array<{ path: string; kind: 'dir' | 'file'; size?: number }> = [];

  const walk = (dir: string, depth: number) => {
    if (entries.length >= limit || depth > maxDepth) return;
    let items;
    try {
      items = readdirSync(dir, { withFileTypes: true }).sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
    } catch {
      return;
    }
    for (const item of items) {
      if (entries.length >= limit) break;
      if (item.isSymbolicLink()) continue;
      const full = resolve(dir, item.name);
      const rel = toPosix(relative(targetDir, full));
      if (item.isDirectory()) {
        entries.push({ path: rel + '/', kind: 'dir' });
        if (!IGNORED_DIRS.has(item.name) && depth < maxDepth) {
          walk(full, depth + 1);
        }
      } else if (item.isFile()) {
        try {
          entries.push({ path: rel, kind: 'file', size: statSync(full).size });
        } catch {
          entries.push({ path: rel, kind: 'file' });
        }
      }
    }
  };
  walk(targetDir, 1);
  return { dirPath: toPosix(targetDir), entries };
}

function isProbablyBinary(buf: Buffer): boolean {
  const limit = Math.min(buf.length, 8192);
  for (let i = 0; i < limit; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

export function listWorkspaceFiles(rootDir: string, limit = 250): WorkspaceFileEntry[] {
  const realRoot = validateWorkspaceDir(rootDir);
  const files: WorkspaceFileEntry[] = [];
  const walk = (dir: string) => {
    if (files.length >= limit) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }
    for (const entry of entries) {
      if (files.length >= limit) break;
      if (entry.isSymbolicLink()) continue;
      const full = resolve(dir, entry.name);
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        walk(full);
      } else if (entry.isFile()) {
        try {
          const st = statSync(full);
          files.push({ path: toPosix(relative(realRoot, full)), size: st.size });
        } catch {}
      }
    }
  };
  walk(realRoot);
  return files;
}

export function readWorkspaceFile(
  rootDir: string | null,
  relPath: string,
  maxBytes = MAX_READ_BYTES,
  opts?: { hostWide?: boolean },
): { relPath: string; content: string; size: number } {
  const safe = resolveHostPath(rootDir, relPath, { hostWide: opts?.hostWide });
  let preSt;
  try {
    preSt = statSync(safe.absPath);
  } catch {
    throw new StudioError('FILE_NOT_FOUND', `不存在文件：${safe.relPath}`);
  }
  if (!preSt.isFile()) {
    throw new StudioError('INVALID_FILE_PATH', `目标不是普通文件：${safe.relPath}`);
  }
  const openFlags = fsConstants.O_RDONLY
    | (typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0)
    | (!opts?.hostWide && typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);
  let fd: number;
  try {
    fd = openSync(safe.absPath, openFlags);
  } catch {
    throw new StudioError('FILE_NOT_FOUND', `不存在文件：${safe.relPath}`);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || (preSt.ino && st.ino && preSt.ino !== st.ino)) {
      throw new StudioError('INVALID_FILE_PATH', `目标不是普通文件或读取期间已被替换：${safe.relPath}`);
    }
    if (st.size > maxBytes) {
      throw new StudioError('FILE_TOO_LARGE', `文件 ${safe.relPath} 体积过大（${Math.round(st.size / 1024)} KB），超出单文件读取上限。`);
    }
    const readCap = maxBytes + 1;
    const chunks: Buffer[] = [];
    let total = 0;
    const scratch = Buffer.allocUnsafe(Math.min(65536, readCap));
    while (total < readCap) {
      const n = readSync(fd, scratch, 0, Math.min(scratch.length, readCap - total), null);
      if (n <= 0) break;
      chunks.push(Buffer.from(scratch.subarray(0, n)));
      total += n;
    }
    if (total > maxBytes) {
      throw new StudioError('FILE_TOO_LARGE', `文件 ${safe.relPath} 体积过大（>${Math.round(maxBytes / 1024)} KB），超出单文件读取上限。`);
    }
    const buf = total === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, total);
    if (isProbablyBinary(buf)) {
      throw new StudioError('BINARY_FILE', `文件 ${safe.relPath} 看起来是二进制文件，暂不支持文本读写。`);
    }
    return { relPath: safe.relPath, content: buf.toString('utf8'), size: total };
  } finally {
    try { closeSync(fd); } catch {}
  }
}

const MAX_SNIPPET_SOURCE_BYTES = 4 * 1024 * 1024;

export function readWorkspaceSnippet(
  rootDir: string | null,
  relPath: string,
  opts?: { startLine?: number; endLine?: number; maxLines?: number; maxBytes?: number; hostWide?: boolean },
): { relPath: string; content: string; totalLines: number; startLine: number; endLine: number; truncated: boolean } {
  const file = readWorkspaceFile(rootDir, relPath, MAX_SNIPPET_SOURCE_BYTES, { hostWide: opts?.hostWide });
  const lines = file.content.replace(/\r\n/g, '\n').split('\n');
  const totalLines = lines.length;
  const maxLines = opts?.maxLines ?? 160;
  const start = Math.max(1, Math.min(totalLines, Math.floor(opts?.startLine ?? 1)));
  const requestedEnd = opts?.endLine ? Math.floor(opts.endLine) : Math.min(totalLines, start + maxLines - 1);
  const end = Math.max(start, Math.min(totalLines, requestedEnd, start + maxLines - 1));
  const outMaxBytes = opts?.maxBytes ?? MAX_READ_BYTES;
  const rawSlice = lines.slice(start - 1, end).map((line, idx) => `${start + idx}: ${line}`).join('\n');
  const byteTruncated = Buffer.byteLength(rawSlice, 'utf8') > outMaxBytes;
  const slice = byteTruncated ? Buffer.from(rawSlice, 'utf8').subarray(0, outMaxBytes).toString('utf8') + '\n…（单次片段超出字节上限已截断，请缩小行范围）' : rawSlice;
  return {
    relPath: file.relPath,
    content: slice,
    totalLines,
    startLine: start,
    endLine: end,
    truncated: byteTruncated || end < totalLines || start > 1,
  };
}

const MAX_SEARCH_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SEARCH_TOTAL_BYTES = 24 * 1024 * 1024;

function readSearchableTextBounded(absPath: string, maxBytes: number): { text: string | null; bytesRead: number } | null {
  let fd: number | null = null;
  try {
    fd = openSync(absPath, 'r');
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return null;
    const toRead = Math.min(st.size, maxBytes);
    const buf = Buffer.allocUnsafe(toRead);
    let offset = 0;
    while (offset < toRead) {
      const n = readSync(fd, buf, offset, toRead - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    const slice = offset === toRead ? buf : buf.subarray(0, offset);
    if (slice.includes(0)) return { text: null, bytesRead: slice.length };
    return { text: slice.toString('utf8'), bytesRead: slice.length };
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch {}
    }
  }
}

function splitTopLevelAlternation(expr: string): string[] | null {
  const parts: string[] = [];
  let cur = '';
  let depth = 0;
  let inClass = false;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (ch === '\\' && i + 1 < expr.length) {
      cur += ch + expr[i + 1];
      i++;
      continue;
    }
    if (ch === '[' && !inClass) { inClass = true; cur += ch; continue; }
    if (ch === ']' && inClass) { inClass = false; cur += ch; continue; }
    if (!inClass) {
      if (ch === '(') depth++;
      else if (ch === ')') {
        depth--;
        if (depth < 0) return null;
      } else if (ch === '|' && depth === 0) {
        parts.push(cur);
        cur = '';
        continue;
      }
    }
    cur += ch;
  }
  if (depth !== 0 || inClass) return null;
  parts.push(cur);
  return parts;
}

function unescapeSimpleLiterals(term: string): string {
  return term.replace(/\\([./\-+*$^?|()[\]{}\\])/g, '$1');
}

function expandSimpleGroups(branch: string, maxBranches: number): string[] | null {
  // Expand at most one flat non-nested parenthesized alternation group `(a|b)` or `(?:a|b)`
  const m = /\((?:\?:)?([^()[\]\\|]+(?:\|[^()[\]\\|]+)+)\)/.exec(branch);
  if (!m) return [branch];
  const prefix = branch.slice(0, m.index);
  const suffix = branch.slice(m.index + m[0].length);
  if (/[()]/.test(prefix) || /[()]/.test(suffix)) return null;
  const alts = m[1].split('|');
  if (alts.some(a => !a.trim())) return null;
  const out: string[] = [];
  for (const a of alts) {
    out.push(prefix + a + suffix);
    if (out.length > maxBranches) return null;
  }
  return out;
}

function buildLinearSearchMatcher(needle: string): (line: string) => number {
  const lowerNeedle = needle.toLowerCase();
  const rawParts = needle.length <= 200 ? splitTopLevelAlternation(needle) : null;
  const hasWildcard = /\.\*|\.\+/.test(needle);
  const branchSegments: string[][] = [];

  if (rawParts && (rawParts.length > 1 || hasWildcard)) {
    // Reject empty or whitespace-only alternatives (so `a || b`, `|foo`, `foo|` stay pure literal!)
    const validParts = rawParts.every(p => p.trim().length > 0);
    if (validParts) {
      const expanded: string[] = [];
      let ok = true;
      for (const p of rawParts) {
        const exp = expandSimpleGroups(p, 24);
        if (!exp) { ok = false; break; }
        for (const item of exp) {
          expanded.push(item);
          if (expanded.length > 24) { ok = false; break; }
        }
        if (!ok) break;
      }
      if (ok) {
        for (const item of expanded) {
          // Reject unsupported regex syntax (nested groups, lookarounds, quantifiers, char classes)
          if (/[()[\]{}?^$]/.test(item.replace(/\\./g, ''))) continue;
          const pieces = item.split(/\.\*|\.\+/);
          if (pieces.length > 3) continue; // max 2 wildcards per branch
          const segs = pieces.map(seg => unescapeSimpleLiterals(seg).toLowerCase()).filter(s => s.length > 0);
          if (!segs.length) continue;
          // Reject single-char noise branches when using alternation so one-letter terms don't flood matches
          if (expanded.length > 1 && segs.every(s => s.trim().length < 2)) continue;
          branchSegments.push(segs);
        }
      }
    }
  }

  return (line: string): number => {
    const lowerLine = line.toLowerCase();
    const litIdx = lowerLine.indexOf(lowerNeedle);
    if (litIdx !== -1) return litIdx;
    for (const segs of branchSegments) {
      let pos = 0;
      let firstHit = -1;
      let matched = true;
      for (const seg of segs) {
        const idx = lowerLine.indexOf(seg, pos);
        if (idx === -1) { matched = false; break; }
        if (firstHit === -1) firstHit = idx;
        pos = idx + seg.length;
      }
      if (matched) return firstHit;
    }
    return -1;
  };
}

function formatSearchExcerpt(line: string, hitIndex: number, maxLen = 180): string {
  const trimmed = line.trim();
  if (trimmed.length <= maxLen) return trimmed;
  if (hitIndex <= maxLen - 40) return trimmed.slice(0, maxLen);
  const start = Math.max(0, hitIndex - 60);
  const slice = line.slice(start, start + maxLen).trim();
  return (start > 0 ? '…' : '') + slice;
}

export function searchWorkspaceFiles(
  rootDir: string | null,
  query: string,
  opts?: { subPath?: string; maxMatches?: number; maxFiles?: number; hostWide?: boolean; allowedFile?: (relPath: string) => boolean },
): SearchMatch[] {
  const needle = query.trim();
  if (!needle) throw new StudioError('INVALID_INPUT', '搜索关键词不能为空。');
  const hostWide = Boolean(opts?.hostWide);
  const maxMatches = opts?.maxMatches ?? 40;
  const matchLine = buildLinearSearchMatcher(needle);
  const allowedFile = opts?.allowedFile;

  const realRootDir = rootDir && existsSync(rootDir) ? (() => { try { return realpathSync(resolve(rootDir)); } catch { return resolve(rootDir); } })() : null;
  const searchSingleFile = (absPath: string, displayPath: string): SearchMatch[] => {
    let realTarget: string;
    try { realTarget = realpathSync(absPath); } catch { return []; }
    if (!hostWide && realRootDir && !isInsideRoot(realRootDir, realTarget)) return [];
    const canonicalPath = realRootDir && isInsideRoot(realRootDir, realTarget)
      ? toPosix(relative(realRootDir, realTarget))
      : toPosix(realTarget);
    if (allowedFile && !allowedFile(canonicalPath)) return [];
    const loaded = readSearchableTextBounded(realTarget, MAX_SEARCH_FILE_BYTES);
    if (!loaded || loaded.text === null) return [];
    const lines = loaded.text.replace(/\r\n/g, '\n').split('\n');
    const hits: SearchMatch[] = [];
    for (let i = 0; i < lines.length && hits.length < maxMatches; i++) {
      const hitIdx = matchLine(lines[i]);
      if (hitIdx !== -1) {
        hits.push({ path: hostWide ? displayPath : canonicalPath, line: i + 1, text: formatSearchExcerpt(lines[i], hitIdx) });
      }
    }
    return hits;
  };

  let searchRoot: string;
  let walkRoot: string;
  if (hostWide) {
    const base = rootDir && existsSync(rootDir) ? resolve(rootDir) : homedir();
    if (opts?.subPath && opts.subPath.trim()) {
      const target = resolveHostPath(base, opts.subPath, { hostWide: true, allowDir: true }).absPath;
      const st = existsSync(target) ? statSync(target) : null;
      if (!st) throw new StudioError('FILE_NOT_FOUND', `找不到搜索路径：${opts.subPath}`);
      if (st.isFile()) {
        const displayPath = rootDir && isInsideRoot(resolve(rootDir), target)
          ? toPosix(relative(resolve(rootDir), target))
          : toPosix(target);
        return searchSingleFile(target, displayPath);
      }
      searchRoot = target;
      walkRoot = target;
    } else {
      searchRoot = base;
      walkRoot = base;
    }
  } else {
    if (!rootDir) throw new StudioError('WORKSPACE_REQUIRED', '请先绑定工作目录或切换到全机权限。');
    searchRoot = validateWorkspaceDir(rootDir);
    if (opts?.subPath && opts.subPath.trim()) {
      const target = resolveSafeWorkspacePath(searchRoot, opts.subPath);
      if (!existsSync(target.absPath)) return [];
      const st = statSync(target.absPath);
      if (st.isFile()) {
        return searchSingleFile(target.absPath, target.relPath);
      }
      walkRoot = target.absPath;
    } else {
      walkRoot = searchRoot;
    }
  }

  const maxFiles = opts?.maxFiles ?? 400;
  const files: WorkspaceFileEntry[] = [];
  const walk = (dir: string, depth: number) => {
    if (files.length >= maxFiles || (hostWide && depth > 6)) return;
    let items;
    try { items = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); }
    catch { return; }
    for (const item of items) {
      if (files.length >= maxFiles) break;
      if (item.isSymbolicLink()) continue;
      const full = resolve(dir, item.name);
      if (item.isDirectory()) {
        if (IGNORED_DIRS.has(item.name)) continue;
        walk(full, depth + 1);
      } else if (item.isFile()) {
        try {
          files.push({ path: toPosix(relative(searchRoot, full)), size: statSync(full).size });
        } catch {}
      }
    }
  };
  walk(walkRoot, 0);

  const matches: SearchMatch[] = [];
  let scannedBytes = 0;

  for (const file of files) {
    if (matches.length >= maxMatches) break;
    if (file.size > MAX_SEARCH_FILE_BYTES) continue;
    if (scannedBytes >= MAX_SEARCH_TOTAL_BYTES) break;
    try {
      let verifiedAbs: string;
      let displayPath: string;
      let canonicalPath: string;
      if (hostWide) {
        const rawAbs = resolveHostPath(searchRoot, file.path, { hostWide: true, allowDir: false }).absPath;
        verifiedAbs = realpathSync(rawAbs);
        canonicalPath = realRootDir && isInsideRoot(realRootDir, verifiedAbs)
          ? toPosix(relative(realRootDir, verifiedAbs))
          : toPosix(verifiedAbs);
        displayPath = canonicalPath;
      } else {
        const verified = resolveSafeWorkspacePath(searchRoot, file.path);
        verifiedAbs = realpathSync(verified.absPath);
        if (realRootDir && !isInsideRoot(realRootDir, verifiedAbs)) continue;
        canonicalPath = realRootDir ? toPosix(relative(realRootDir, verifiedAbs)) : verified.relPath;
        displayPath = canonicalPath;
      }
      if (allowedFile && !allowedFile(canonicalPath)) continue;
      const remainingBudget = Math.min(MAX_SEARCH_FILE_BYTES, MAX_SEARCH_TOTAL_BYTES - scannedBytes);
      if (remainingBudget <= 0) break;
      const loaded = readSearchableTextBounded(verifiedAbs, remainingBudget);
      if (!loaded) continue;
      // Count ALL actually read bytes (including skipped binary NUL files) against total scan budget
      scannedBytes += loaded.bytesRead;
      if (loaded.text === null) continue;
      const lines = loaded.text.replace(/\r\n/g, '\n').split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (matches.length >= maxMatches) break;
        const hitIdx = matchLine(lines[i]);
        if (hitIdx !== -1) {
          matches.push({ path: displayPath, line: i + 1, text: formatSearchExcerpt(lines[i], hitIdx) });
        }
      }
    } catch {}
  }
  return matches;
}

export function summarizeCommandLog(rawLog: string, exitCode: number | null, maxChars = 2200): string {
  const cleaned = rawLog.replace(/\x1b\[[0-9;]*m/g, '').trim();
  if (!cleaned) return exitCode === 0 ? '命令执行成功，无输出。' : `命令退出码：${exitCode ?? '未知'}（无输出）。`;
  if (cleaned.length <= maxChars) return cleaned;

  const lines = cleaned.split(/\r?\n/);
  const important = new Set<number>();
  const errorRe = /error|fail|exception|assert|syntaxerror|typeerror|cannot find|not found|✖|✗|failed/i;
  for (let i = 0; i < lines.length; i++) {
    if (errorRe.test(lines[i])) {
      for (let k = Math.max(0, i - 1); k <= Math.min(lines.length - 1, i + 2); k++) important.add(k);
    }
  }
  const headIndices = [0, 1, 2].filter(i => i < lines.length);
  const tailStart = Math.max(0, lines.length - 12);
  for (const i of headIndices) important.add(i);
  for (let i = tailStart; i < lines.length; i++) important.add(i);

  const sorted = [...important].sort((a, b) => a - b);
  const out: string[] = [];
  let prev = -1;
  for (const idx of sorted) {
    if (prev !== -1 && idx > prev + 1) out.push(`...（省略 ${idx - prev - 1} 行，可在运行日志按需展开完整日志）...`);
    out.push(lines[idx]);
    prev = idx;
  }
  const summary = out.join('\n');
  return summary.length > maxChars
    ? `${summary.slice(0, maxChars)}\n...（日志已摘要截断，完整日志共 ${cleaned.length} 字符）`
    : summary;
}

export function resolveWorkspaceGitExecutable(): string {
  if (process.platform === 'win32') {
    const bundled = join(dirname(process.execPath), 'git', 'cmd', 'git.exe');
    const localApp = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Programs', 'Git', 'cmd', 'git.exe') : '';
    const meshRuntime = 'D:\\AI Studio\\runtime\\git\\cmd\\git.exe';
    for (const candidate of [bundled, meshRuntime, localApp, 'C:\\Program Files\\Git\\cmd\\git.exe', 'C:\\Program Files (x86)\\Git\\cmd\\git.exe']) {
      if (candidate && existsSync(candidate)) return candidate;
    }
  }
  return 'git';
}

export function runWorkspaceGit(
  rootDir: string | null,
  action: 'status' | 'diff' | 'log',
  opts?: { hostWide?: boolean; targetPath?: string },
): Promise<CommandOutcome> {
  let cwd: string;
  if (opts?.hostWide) {
    const base = rootDir && existsSync(rootDir) ? resolve(rootDir) : homedir();
    cwd = opts.targetPath ? resolveHostPath(base, opts.targetPath, { hostWide: true, allowDir: true }).absPath : base;
  } else {
    if (!rootDir) throw new StudioError('WORKSPACE_REQUIRED', '请先绑定工作目录或切换到全机权限。');
    cwd = validateWorkspaceDir(rootDir);
  }
  const args = action === 'status'
    ? ['status', '--short', '--branch']
    : action === 'diff'
      ? ['diff', '--stat', '--patch']
      : ['log', '-n', '15', '--oneline'];
  const gitExe = resolveWorkspaceGitExecutable();
  const started = Date.now();
  return new Promise((resolvePromise) => {
    const child = spawn(gitExe, args, {
      cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, 15_000);
    const append = (cur: string, chunk: string) => cur.length > 200_000 ? cur : cur + chunk;
    child.stdout.setEncoding('utf8').on('data', c => { out = append(out, c); });
    child.stderr.setEncoding('utf8').on('data', c => { err = append(err, c); });
    child.once('error', (spawnErr: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      const codeInfo = spawnErr?.code ? ` (${spawnErr.code})` : '';
      const fullLog = `未能启动 git 命令（可执行文件：${gitExe}，目录：${cwd}）${codeInfo}：${spawnErr?.message || '未知错误'}。请确认 Git 路径可用，或重启桌面端刷新环境。`;
      resolvePromise({ command: `git ${args.join(' ')}`, exitCode: 1, timedOut: false, summary: fullLog, fullLog, durationMs: Date.now() - started });
    });
    child.once('close', code => {
      clearTimeout(timer);
      const fullLog = [out, err].filter(Boolean).join('\n').trim();
      resolvePromise({
        command: `git ${args.join(' ')}`,
        exitCode: code,
        timedOut,
        summary: summarizeCommandLog(fullLog, code, 2600),
        fullLog,
        durationMs: Date.now() - started,
      });
    });
  });
}

export function runWorkspaceCommand(
  rootDir: string | null,
  command: string,
  timeoutMs = 30_000,
  opts?: { hostWide?: boolean; cwd?: string; nodeArgs?: string[]; directInvocation?: { file: string; args: string[] }; signal?: AbortSignal },
): Promise<CommandOutcome> {
  const hostWide = Boolean(opts?.hostWide);
  let effectiveCwd: string;
  if (hostWide) {
    const base = rootDir && existsSync(rootDir) ? resolve(rootDir) : homedir();
    effectiveCwd = opts?.cwd ? resolveHostPath(base, opts.cwd, { hostWide: true, allowDir: true }).absPath : base;
    if (!existsSync(effectiveCwd) || !statSync(effectiveCwd).isDirectory()) {
      throw new StudioError('INVALID_WORKSPACE', `命令工作目录不存在：${effectiveCwd}`);
    }
  } else {
    if (!rootDir) throw new StudioError('WORKSPACE_REQUIRED', '请先绑定工作目录或切换到全机权限。');
    effectiveCwd = validateWorkspaceDir(rootDir);
  }
  const trimmed = command.trim();
  const maxCmdLen = hostWide ? 2000 : 400;
  if (!trimmed || trimmed.length > maxCmdLen) {
    throw new StudioError('INVALID_INPUT', `命令长度无效（最多 ${maxCmdLen} 字符）。`);
  }
  const isTestLike = /(?:--test\b|verify-all\.mjs|smoke-(?:real|dirty-flow)\.mjs|\bnpm\s+(?:test|run\s+(?:test|verify))|\b(?:vitest|jest|pytest|cargo\s+test|go\s+test|dotnet\s+test)\b)/i.test(trimmed);
  const effectiveTimeout = Math.max(timeoutMs, hostWide ? 60_000 : 0, isTestLike ? 600_000 : 0);
  const started = Date.now();
  const safeEnvKeys = new Set(['PATH', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP', 'TMPDIR', 'USERPROFILE', 'HOME', 'NODE_ENV', 'LANG', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMDATA']);
  const env: Record<string, string | undefined> = hostWide
    ? { ...process.env }
    : Object.fromEntries(Object.entries(process.env).filter(([k]) => safeEnvKeys.has(k.toUpperCase())));
  const runtimeDir = dirname(process.execPath);
  const bundledGitCmd = join(runtimeDir, 'git', 'cmd');
  const extraPaths = existsSync(bundledGitCmd) ? `${runtimeDir}${delimiter}${bundledGitCmd}` : runtimeDir;
  const pathKey = Object.keys(env).find(k => k.toUpperCase() === 'PATH') || 'PATH';
  env[pathKey] = env[pathKey] ? `${extraPaths}${delimiter}${env[pathKey]}` : extraPaths;
  if (opts?.nodeArgs) {
    delete env.NODE_OPTIONS;
    delete env.NODE_TEST_CONTEXT;
  }
  const direct = opts?.directInvocation;
  const safeFile = direct && /^[a-z0-9_.-]+$/i.test(direct.file) ? direct.file : null;
  const safeArgs = safeFile ? direct!.args : null;
  if (direct && !safeFile) throw new StudioError('INVALID_INPUT', '安全命令的可执行文件无效。');
  const psLiteral = (value: string) => "'" + value.replace(/'/g, "''") + "'";
  const psDirectScript = safeArgs
    ? `$meshArgs = @(${safeArgs.map(psLiteral).join(',')}); & ${psLiteral(safeFile!)} @meshArgs; exit $LASTEXITCODE`
    : null;
  const shellExe = opts?.nodeArgs
    ? process.execPath
    : direct && process.platform !== 'win32'
      ? safeFile!
      : process.platform === 'win32' ? 'powershell.exe' : '/bin/sh';
  const shellArgs = opts?.nodeArgs
    ? opts.nodeArgs
    : direct
      ? process.platform === 'win32'
        ? ['-NoProfile', '-NonInteractive', '-Command', psDirectScript!]
        : safeArgs!
      : process.platform === 'win32'
        ? ['-NoProfile', '-NonInteractive', '-Command', trimmed]
        : ['-lc', trimmed];

  return new Promise((resolvePromise) => {
    const child = spawn(shellExe, opts?.nodeArgs ?? shellArgs, {
      cwd: effectiveCwd,
      signal: opts?.signal,
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    let timedOut = false;
    let settled = false;
    let exited = false;
    let exitCodeVal: number | null = null;
    let exitDrainTimer: ReturnType<typeof setTimeout> | null = null;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (exitDrainTimer) clearTimeout(exitDrainTimer);
      try { child.stdout?.destroy(); } catch {}
      try { child.stderr?.destroy(); } catch {}
      const fullLog = [out, err].filter(Boolean).join('\n').trim();
      const summary = timedOut
        ? `命令执行超时（>${Math.round(effectiveTimeout / 1000)}s）。\n${summarizeCommandLog(fullLog, code, 1800)}`
        : summarizeCommandLog(fullLog, code, 2200);
      resolvePromise({
        command: trimmed,
        exitCode: code,
        timedOut,
        summary,
        fullLog,
        durationMs: Date.now() - started,
      });
    };
    const armExitDrain = () => {
      if (!exited || settled) return;
      if (exitDrainTimer) clearTimeout(exitDrainTimer);
      exitDrainTimer = setTimeout(() => finish(exitCodeVal), 400);
    };
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, effectiveTimeout);
    const append = (cur: string, chunk: string) => cur.length > 300_000 ? cur : cur + chunk;
    child.stdout.setEncoding('utf8').on('data', c => { out = append(out, c); armExitDrain(); });
    child.stderr.setEncoding('utf8').on('data', c => { err = append(err, c); armExitDrain(); });
    child.once('error', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (exitDrainTimer) clearTimeout(exitDrainTimer);
      const fullLog = '无法启动沙箱命令执行环境。';
      resolvePromise({ command: trimmed, exitCode: 1, timedOut: false, summary: fullLog, fullLog, durationMs: Date.now() - started });
    });
    // On Windows, detached grandchild processes (e.g. `verify-all.mjs --detach`) can inherit pipe handles
    // and delay `close` long after the direct child has exited. Resolve only after pipes stay idle for 400ms post-exit.
    child.once('exit', code => {
      if (settled) return;
      exited = true;
      exitCodeVal = code;
      armExitDrain();
    });
    child.once('close', code => finish(code));
  });
}

export function detectRelevantWorkspaceFiles(
  files: WorkspaceFileEntry[],
  hintTexts: string[],
  extraPaths: string[] = [],
  maxFiles = 12,
  explicit?: Set<string>,
): string[] {
  const corpus = hintTexts.join('\n').toLowerCase();
  const selected: string[] = [];
  const seen = new Set<string>();
  const add = (p: string) => {
    const key = normalizePathCase(p);
    if (seen.has(key) || selected.length >= maxFiles) return;
    seen.add(key);
    selected.push(p);
  };

  for (const extra of extraPaths) {
    const clean = extra.trim().replace(/\\/g, '/').replace(/^\.\//, '');
    const match = files.find(f => normalizePathCase(f.path) === normalizePathCase(clean));
    if (match) add(match.path);
  }

  // Exact relative path mention
  for (const file of files) {
    if (corpus.includes(file.path.toLowerCase()) || corpus.includes(file.path.replace(/\//g, '\\').toLowerCase())) {
      add(file.path);
    }
  }

  // Basename mention when unambiguous or reasonable
  const byBase = new Map<string, WorkspaceFileEntry[]>();
  for (const file of files) {
    const base = file.path.split('/').pop() || file.path;
    if (base.length < 4 || !base.includes('.')) continue;
    const key = base.toLowerCase();
    const list = byBase.get(key) ?? [];
    list.push(file);
    byBase.set(key, list);
  }
  for (const [base, matches] of byBase.entries()) {
    if (matches.length <= 2 && corpus.includes(base)) {
      for (const m of matches) add(m.path);
    }
  }

  for (const path of selected) explicit?.add(path);
  // If workspace is compact (<= 10 small files, <= 45 KB total), preload them for instant context
  const totalSmallBytes = files.reduce((sum, f) => sum + (f.size <= 32 * 1024 ? f.size : 0), 0);
  if (files.length <= 10 && totalSmallBytes <= 45 * 1024) {
    for (const file of files) {
      if (file.size <= 32 * 1024) add(file.path);
    }
  }
  return selected;
}

// One instance per live run. Cache only raw files, never prompts, member notes or access decisions.
export class RunWorkspaceReads {
  private files = new Map<string, ReturnType<typeof readWorkspaceFile>>();
  hits = 0;
  read(root: string, path: string, maxBytes: number) {
    const safe = resolveHostPath(root, path);
    const version = fileEvidenceKey(safe.absPath, 'full');
    const existing = this.files.get(version.key);
    if (existing && existing.size <= maxBytes) {
      accessSync(safe.absPath, fsConstants.R_OK);
      this.hits++;
      return { ...existing, cached: true };
    }
    const file = readWorkspaceFile(root, path, maxBytes);
    if (version.key !== fileEvidenceKey(safe.absPath, 'full').key) {
      throw new StudioError('FILE_CHANGED', '读取时文件已更改，请重新读取。');
    }
    if (file.size <= 65536) {
      if (this.files.size >= 64) this.files.delete(this.files.keys().next().value!);
      this.files.set(version.key, file);
    }
    return { ...file, cached: false };
  }
}

const workspaceGuidanceFile = /(^|\/)(?:agents|claude|gemini|readme|contributing)\.md$/i;

// Use only the already-authorized entries, never raw hints or a fresh directory listing.
function workspaceFileIndex(files: WorkspaceFileEntry[], relevant: string[], compact: boolean): string {
  if (compact && files.length > 16) {
    const paths = new Set(relevant);
    const entries = new Map<string, string>();
    for (const { path } of files) {
      if (workspaceGuidanceFile.test(path) && paths.size < 16) paths.add(path);
      const dir = dirname(path);
      if (!entries.has(dir)) entries.set(dir, path);
    }
    // Show a cross-section of directories before filling spare slots alphabetically.
    for (const path of [...entries.values(), ...files.map(f => f.path)]) {
      if (paths.size >= 16) break;
      paths.add(path);
    }
    return [
      `目录文件清单（可见样本 ${files.length} 个，列出 ${paths.size} 个）`,
      '其余文件可按需用 STUDIO_LIST 列目录、STUDIO_SEARCH 检索、STUDIO_READ 分段读取。',
      ...Array.from(paths, path => `- ${path}`),
    ].join('\n');
  }
  const treeLines = files.length
    ? files.map(f => `- ${f.path} (${f.size < 1024 ? `${f.size} B` : `${(f.size / 1024).toFixed(1)} KB`})`).join('\n')
    : '（当前工作目录为空，可直接新建文件）';
  return `目录文件清单（共 ${files.length} 个）：\n${treeLines}`;
}

export function buildWorkspaceContext(
  rootDir: string,
  hintTexts: string[],
  opts?: { readOnly?: boolean; canQueryFiles?: boolean; extraPaths?: string[]; maxPreloadBytes?: number; allowedFile?: (path: string) => boolean;
    reads?: RunWorkspaceReads; canDefer?: (path: string) => boolean; preloaded?: Set<string> },
): string {
  const realRoot = validateWorkspaceDir(rootDir);
  const files = listWorkspaceFiles(realRoot, 200).filter(file => opts?.allowedFile?.(file.path) ?? true);
  const maxPreloadBytes = opts?.maxPreloadBytes ?? 55_000;
  const explicit = new Set<string>();
  const compact = Boolean(opts?.readOnly && opts.canQueryFiles);
  const relevant = detectRelevantWorkspaceFiles(files, hintTexts, opts?.extraPaths ?? [], compact ? files.length : 12, explicit);

  const fileBlocks: string[] = [];
  let usedBytes = 0;
  for (const rel of relevant.slice(0, 12)) {
    if (usedBytes >= maxPreloadBytes) break;
    try {
      const cap = Math.min(MAX_READ_BYTES, maxPreloadBytes - usedBytes + 2048);
      const read = opts?.reads?.read(realRoot, rel, cap) ?? { ...readWorkspaceFile(realRoot, rel, cap), cached: false };
      // Only incidental small-project neighbours may be shortened. Keep named files,
      // owned paths, instruction files and reviewers' context intact.
      if (read.cached && read.content.length > 1200 && !explicit.has(rel)
          && !workspaceGuidanceFile.test(rel) && opts?.canDefer?.(rel)) {
        const preview = `=== FILE PREVIEW: ${rel} ===\n${read.content.slice(0, 240)}\n…\n${read.content.slice(-120)}\n（共享文件节选，使用 STUDIO_READ 按路径或行号读取完整所需段落。）`;
        if (usedBytes + preview.length <= maxPreloadBytes) {
          fileBlocks.push(preview);
          usedBytes += preview.length;
        }
        continue;
      }
      if (usedBytes + read.content.length > maxPreloadBytes && fileBlocks.length > 0) continue;
      usedBytes += read.content.length;
      opts?.preloaded?.add(read.relPath);
      fileBlocks.push(`=== FILE: ${read.relPath} ===\n${read.content}\n=== END FILE: ${read.relPath} ===`);
    } catch {}
  }

  return [
    `[工作区上下文${opts?.readOnly ? ' · 只读核验' : ' · 可读写'}]`,
    `工作目录：${realRoot}`,
    workspaceFileIndex(files, relevant, compact),
    fileBlocks.length ? `\n已预加载文件内容：\n${fileBlocks.join('\n\n')}` : '',
  ].filter(Boolean).join('\n');
}

function decodeDirectiveEntities(value: string): string {
  return value
    .replace(/&quot;/gi, '"')
    .replace(/&apos;|&#39;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&');
}

const DIRECTIVE_ALLOWED_KEYS: Record<FileDirective['kind'], ReadonlySet<string>> = {
  LIST: new Set(['path', 'depth']),
  SEARCH: new Set(['query', 'path']),
  READ: new Set(['path', 'startLine', 'endLine']),
  GIT: new Set(['action', 'path']),
  CMD: new Set(['command', 'cwd']),
  WRITE: new Set(['path']),
  EDIT: new Set(['path']),
  DELETE: new Set(['path']),
  WEB_SEARCH: new Set(['query', 'limit']),
  WEB_FETCH: new Set(['url', 'maxChars']),
  EVIDENCE_READ: new Set(['id']),
  BROWSER: new Set(['action', 'url', 'selector', 'text', 'delta', 'savePath']),
};

const PATH_ATTR_KEYS = new Set(['path', 'cwd', 'savePath']);

function countPrecedingBackslashes(src: string, idx: number): number {
  let count = 0;
  for (let i = idx - 1; i >= 0 && src[i] === '\\'; i--) count++;
  return count;
}

function readQuotedAttrValue(src: string, startIdx: number, key: string, lineEnd: number): { value: string; endIdx: number } | null {
  const quote = src[startIdx];
  if (quote !== '"' && quote !== "'") return null;
  const isPathKey = PATH_ATTR_KEYS.has(key);
  let out = '';
  let i = startIdx + 1;
  while (i < lineEnd) {
    const ch = src[i];
    if (ch === quote) {
      const bsCount = countPrecedingBackslashes(src, i);
      if (bsCount % 2 === 1) {
        const rest = src.slice(i + 1, lineEnd);
        // For path/cwd attributes, a trailing backslash before closing quote (`cwd="D:\AI Studio\"`) is literal
        // when immediately followed by tag close (`>>>` / `/>>>`), end of line, or whitespace + next `key=` attr.
        const isTrailingPathClose = isPathKey
          && (rest.length === 0 || /^[ \t]*\/?>>>/.test(rest) || /^[ \t]+[a-zA-Z_][a-zA-Z0-9_-]*=/.test(rest));
        if (!isTrailingPathClose) {
          out = out.slice(0, -1) + quote;
          i += 1;
          continue;
        }
      }
      return { value: out, endIdx: i + 1 };
    }
    out += ch;
    i += 1;
  }
  return null;
}

function parseOpeningStudioTag(
  text: string,
  startIdx: number,
): { kind: FileDirective['kind']; attrs: Record<string, string>; hasGarbage: boolean; endIndex: number; wasBare: boolean } | null {
  const headRe = /<<<STUDIO_(LIST|SEARCH|READ|GIT|CMD|WRITE|EDIT|DELETE|WEB_SEARCH|WEB_FETCH|EVIDENCE_READ|BROWSER)(?=[ \t/>])/y;
  headRe.lastIndex = startIdx;
  const head = headRe.exec(text);
  if (!head) return null;
  const kind = head[1] as FileDirective['kind'];
  const allowedKeys = DIRECTIVE_ALLOWED_KEYS[kind];
  let i = headRe.lastIndex;
  let lineEnd = text.length;
  for (let k = i; k < text.length; k++) {
    if (text[k] === '\r' || text[k] === '\n') { lineEnd = k; break; }
  }
  const attrs: Record<string, string> = {};
  let hasGarbage = false;
  let sawAnyToken = false;

  while (i < lineEnd) {
    while (i < lineEnd && (text[i] === ' ' || text[i] === '\t')) i++;
    if (i >= lineEnd) return null;
    if (text.startsWith('>>>', i)) {
      return { kind, attrs, hasGarbage, endIndex: i + 3, wasBare: !sawAnyToken };
    }
    if (text[i] === '/' && text.startsWith('/>>>', i)) {
      return { kind, attrs, hasGarbage, endIndex: i + 4, wasBare: !sawAnyToken };
    }
    if (text[i] === '<' || text[i] === '>') {
      return null;
    }
    sawAnyToken = true;
    const keyMatch = /^[a-zA-Z_][a-zA-Z0-9_-]*/.exec(text.slice(i, lineEnd));
    if (!keyMatch || i + keyMatch[0].length >= lineEnd || text[i + keyMatch[0].length] !== '=') {
      hasGarbage = true;
      // Advance to tag close on this line (respecting quotes) so malformed span doesn't leak
      const closeIdx = text.indexOf('>>>', i);
      if (closeIdx === -1 || closeIdx >= lineEnd) return null;
      return { kind, attrs, hasGarbage: true, endIndex: closeIdx + 3, wasBare: false };
    }
    const key = keyMatch[0];
    if (!allowedKeys.has(key) || Object.prototype.hasOwnProperty.call(attrs, key)) {
      hasGarbage = true;
    }
    i += key.length + 1;
    if (i >= lineEnd) return null;
    if (text[i] === '"' || text[i] === "'") {
      const qVal = readQuotedAttrValue(text, i, key, lineEnd);
      if (!qVal) return null;
      if (!hasGarbage) attrs[key] = decodeDirectiveEntities(qVal.value.trim());
      i = qVal.endIdx;
      if (i < lineEnd && !/[ \t/>]/.test(text[i])) {
        hasGarbage = true;
      }
    } else {
      const start = i;
      while (i < lineEnd && !/[ \t/<>]/.test(text[i])) i++;
      if (i === start) {
        hasGarbage = true;
        i++;
      } else if (!hasGarbage) {
        attrs[key] = decodeDirectiveEntities(text.slice(start, i).trim());
      }
    }
  }
  return null;
}

function hasDuplicateJsonTopLevelKeys(jsonText: string): boolean {
  const seen = new Set<string>();
  let i = 0;
  const len = jsonText.length;
  while (i < len && /\s/.test(jsonText[i])) i++;
  if (jsonText[i] !== '{') return false;
  i++;
  let depth = 1;
  let expectingKey = true;
  while (i < len && depth > 0) {
    while (i < len && /\s/.test(jsonText[i])) i++;
    if (i >= len) break;
    const ch = jsonText[i];
    if (ch === '"') {
      const start = i;
      i++;
      while (i < len) {
        if (jsonText[i] === '\\') { i += 2; continue; }
        if (jsonText[i] === '"') { i++; break; }
        i++;
      }
      if (depth === 1 && expectingKey) {
        try {
          const key = JSON.parse(jsonText.slice(start, i)) as string;
          if (seen.has(key)) return true;
          seen.add(key);
        } catch { return true; }
        expectingKey = false;
      }
      continue;
    }
    if (ch === '{' || ch === '[') { depth++; i++; continue; }
    if (ch === '}' || ch === ']') { depth--; i++; continue; }
    if (ch === ',' && depth === 1) { expectingKey = true; i++; continue; }
    i++;
  }
  return false;
}

function matchTrailingAllowedAttrs(
  tailSlice: string,
  allowed: ReadonlySet<string>,
): { attrs: Record<string, string>; consumed: number; malformed: boolean } {
  const attrs: Record<string, string> = {};
  let offset = 0;
  let malformed = false;
  const lineEnd = tailSlice.length;
  while (offset < lineEnd) {
    const wsMatch = /^[ \t]+/.exec(tailSlice.slice(offset));
    if (!wsMatch) break;
    const afterWs = offset + wsMatch[0].length;
    const keyMatch = /^([a-zA-Z_][a-zA-Z0-9_-]*)=/.exec(tailSlice.slice(afterWs));
    if (!keyMatch) break;
    const key = keyMatch[1];
    if (!allowed.has(key)) break;
    const isDuplicate = Object.prototype.hasOwnProperty.call(attrs, key);
    const valStart = afterWs + keyMatch[0].length;
    if (valStart >= lineEnd || tailSlice[valStart] === ' ' || tailSlice[valStart] === '\t') {
      malformed = true;
      offset = valStart;
      break;
    }
    if (tailSlice[valStart] === '"' || tailSlice[valStart] === "'") {
      const qVal = readQuotedAttrValue(tailSlice, valStart, key, lineEnd);
      if (!qVal) {
        malformed = true;
        offset = lineEnd;
        break;
      }
      const trimmedVal = decodeDirectiveEntities(qVal.value.trim());
      if (isDuplicate || !trimmedVal) malformed = true;
      else attrs[key] = trimmedVal;
      offset = qVal.endIdx;
    } else {
      const bareMatch = /^[^\s<\r\n]+/.exec(tailSlice.slice(valStart));
      if (!bareMatch) {
        malformed = true;
        offset = valStart;
        break;
      }
      if (isDuplicate) malformed = true;
      else attrs[key] = decodeDirectiveEntities(bareMatch[0].trim());
      offset = valStart + bareMatch[0].length;
    }
  }
  return { attrs, consumed: offset, malformed };
}

function scanFileDirectives(text: string): { directives: FileDirective[]; malformed: boolean; spans: Array<[number, number]> } {
  const directives: FileDirective[] = [];
  const spans: Array<[number, number]> = [];
  let malformed = false;
  const openTagRe = /<<<STUDIO_(LIST|SEARCH|READ|GIT|CMD|WRITE|EDIT|DELETE|WEB_SEARCH|WEB_FETCH|EVIDENCE_READ|BROWSER)\b/g;
  let match: RegExpExecArray | null;
  let cursor = 0;

  while ((match = openTagRe.exec(text)) !== null) {
    if (match.index < cursor) continue;
    const tagStart = match.index;
    const full = parseOpeningStudioTag(text, tagStart);
    if (!full) {
      malformed = true;
      cursor = openTagRe.lastIndex;
      continue;
    }
    const kind = full.kind;
    const allowedKeys = DIRECTIVE_ALLOWED_KEYS[kind];
    let attrs = full.attrs;
    let innerHasGarbage = full.hasGarbage;
    let afterOpen = full.endIndex;
    if (full.wasBare && !innerHasGarbage && kind !== 'WRITE' && kind !== 'EDIT') {
      const closeRe = new RegExp(`<<<(?:\\/|END_)STUDIO_${kind}>>>`, 'g');
      closeRe.lastIndex = afterOpen;
      const closeMatch = closeRe.exec(text);
      if (closeMatch && closeMatch.index - afterOpen < 64_000) {
        const inner = text.slice(afterOpen, closeMatch.index).trim();
        if (inner.startsWith('{')) {
          afterOpen = closeMatch.index + closeMatch[0].length;
          if (!inner.endsWith('}') || hasDuplicateJsonTopLevelKeys(inner)) {
            innerHasGarbage = true;
          } else {
            try {
              const parsed = JSON.parse(inner) as Record<string, unknown>;
              const fromJson: Record<string, string> = {};
              for (const [k, v] of Object.entries(parsed)) {
                if (!allowedKeys.has(k) || v === null || typeof v === 'object') { innerHasGarbage = true; break; }
                if (v !== undefined) fromJson[k] = String(v);
              }
              if (!innerHasGarbage) attrs = fromJson;
            } catch {
              innerHasGarbage = true;
            }
          }
        }
      }
    }
    // Recover from bare-tag syntax where attributes were written immediately after `>>>` on the same line,
    // advancing ONLY over contiguous key=val pairs whose keys belong to this directive's allowed schema.
    if (full.wasBare && !Object.keys(attrs).length && !innerHasGarbage) {
      const lineEndIdx = text.indexOf('\n', afterOpen);
      const nextTagIdx = text.indexOf('<<<STUDIO_', afterOpen);
      const candidates = [lineEndIdx, nextTagIdx].filter(idx => idx !== -1);
      const tailEnd = candidates.length ? Math.min(...candidates) : text.length;
      const tailSlice = text.slice(afterOpen, tailEnd);
      const trailing = matchTrailingAllowedAttrs(tailSlice, allowedKeys);
      if (trailing.consumed > 0) {
        afterOpen = afterOpen + trailing.consumed;
        if (trailing.malformed) innerHasGarbage = true;
        else attrs = trailing.attrs;
      }
    }

    if (innerHasGarbage) {
      malformed = true;
      if (kind === 'WRITE' || kind === 'EDIT') {
        const endTag = kind === 'WRITE' ? '<<<END_STUDIO_WRITE>>>' : '<<<END_STUDIO_EDIT>>>';
        const endIndex = text.indexOf(endTag, afterOpen);
        cursor = endIndex !== -1 ? endIndex + endTag.length : afterOpen;
        if (endIndex !== -1) spans.push([tagStart, cursor]);
      } else {
        spans.push([tagStart, afterOpen]);
        cursor = afterOpen;
      }
      openTagRe.lastIndex = cursor;
      continue;
    }

    if (kind === 'EVIDENCE_READ') {
      spans.push([tagStart, afterOpen]);
      if (/^#E[1-9]\d*$/.test(attrs.id || '')) {
        directives.push({ kind, code: attrs.id });
      } else malformed = true;
      cursor = afterOpen;
      openTagRe.lastIndex = cursor;
      continue;
    }
    if (kind === 'LIST') {
      const depthNum = Object.hasOwn(attrs, 'depth') && /^[1-9]\d{0,3}$/.test(attrs.depth) ? Number(attrs.depth) : NaN;
      const badDepth = Object.hasOwn(attrs, 'depth') && (!Number.isSafeInteger(depthNum) || depthNum < 1 || depthNum > 20);
      const badPath = Object.hasOwn(attrs, 'path') && !attrs.path;
      const danglingTrailingAttr = /^[ \t]+(?:depth|path)=(?:""|''|[ \t\r\n]|$)/.test(text.slice(afterOpen));
      spans.push([tagStart, afterOpen]);
      if (badDepth || badPath || danglingTrailingAttr) {
        malformed = true;
        cursor = afterOpen;
        openTagRe.lastIndex = cursor;
        continue;
      }
      const depth = Object.hasOwn(attrs, 'depth') ? depthNum : undefined;
      directives.push({ kind: 'LIST', ...(attrs.path ? { path: attrs.path } : {}), ...(depth ? { depth } : {}) });
      cursor = afterOpen;
      openTagRe.lastIndex = cursor;
      continue;
    }
    if (kind === 'SEARCH') {
      spans.push([tagStart, afterOpen]);
      if (attrs.query) {
        directives.push({ kind: 'SEARCH', query: attrs.query, ...(attrs.path ? { subPath: attrs.path } : {}) });
      } else malformed = true;
      cursor = afterOpen;
      openTagRe.lastIndex = cursor;
      continue;
    }
    if (kind === 'GIT') {
      const act = attrs.action === 'diff' || attrs.action === 'log' ? attrs.action : 'status';
      directives.push({ kind: 'GIT', action: act, ...(attrs.path ? { path: attrs.path } : {}) });
      spans.push([tagStart, afterOpen]);
      cursor = afterOpen;
      openTagRe.lastIndex = cursor;
      continue;
    }
    if (kind === 'CMD') {
      spans.push([tagStart, afterOpen]);
      if (attrs.command) {
        directives.push({ kind: 'CMD', command: attrs.command, ...(attrs.cwd ? { cwd: attrs.cwd } : {}) });
      } else malformed = true;
      cursor = afterOpen;
      openTagRe.lastIndex = cursor;
      continue;
    }
    if (kind === 'WEB_SEARCH') {
      spans.push([tagStart, afterOpen]);
      const limit = attrs.limit && /^\d+$/.test(attrs.limit) ? Number(attrs.limit) : undefined;
      if (attrs.query) {
        directives.push({ kind: 'WEB_SEARCH', query: attrs.query, ...(limit ? { limit } : {}) });
      } else malformed = true;
      cursor = afterOpen;
      openTagRe.lastIndex = cursor;
      continue;
    }
    if (kind === 'WEB_FETCH') {
      spans.push([tagStart, afterOpen]);
      const maxChars = attrs.maxChars && /^\d+$/.test(attrs.maxChars) ? Number(attrs.maxChars) : undefined;
      if (attrs.url) {
        directives.push({ kind: 'WEB_FETCH', url: attrs.url, ...(maxChars ? { maxChars } : {}) });
      } else malformed = true;
      cursor = afterOpen;
      openTagRe.lastIndex = cursor;
      continue;
    }
    if (kind === 'BROWSER') {
      const act = attrs.action;
      const action = act === 'open' || act === 'screenshot' || act === 'click' || act === 'type' || act === 'scroll' ? act : 'read';
      directives.push({ kind: 'BROWSER', action, url: attrs.url || '', ...(attrs.selector ? { selector: attrs.selector } : {}), ...(attrs.text ? { text: attrs.text } : {}),
        ...(attrs.delta ? { delta: Number(attrs.delta) } : {}), ...(attrs.savePath ? { savePath: attrs.savePath } : {}) });
      spans.push([tagStart, afterOpen]);
      cursor = afterOpen;
      openTagRe.lastIndex = cursor;
      continue;
    }
    const rawPath = (attrs.path || '').trim();
    if (!rawPath) {
      malformed = true;
      if (kind === 'WRITE' || kind === 'EDIT') {
        const endTag = kind === 'WRITE' ? '<<<END_STUDIO_WRITE>>>' : '<<<END_STUDIO_EDIT>>>';
        const endIndex = text.indexOf(endTag, afterOpen);
        cursor = endIndex !== -1 ? endIndex + endTag.length : afterOpen;
        if (endIndex !== -1) spans.push([tagStart, cursor]);
      } else {
        spans.push([tagStart, afterOpen]);
        cursor = afterOpen;
      }
      openTagRe.lastIndex = cursor;
      continue;
    }
    if (kind === 'READ') {
      const startLine = attrs.startLine && /^\d+$/.test(attrs.startLine) ? Number(attrs.startLine) : undefined;
      const endLine = attrs.endLine && /^\d+$/.test(attrs.endLine) ? Number(attrs.endLine) : undefined;
      directives.push({ kind: 'READ', path: rawPath, ...(startLine ? { startLine } : {}), ...(endLine ? { endLine } : {}) });
      spans.push([tagStart, afterOpen]);
      cursor = afterOpen;
      openTagRe.lastIndex = cursor;
      continue;
    }
    if (kind === 'DELETE') {
      directives.push({ kind: 'DELETE', path: rawPath });
      spans.push([tagStart, afterOpen]);
      cursor = afterOpen;
      openTagRe.lastIndex = cursor;
      continue;
    }
    if (kind === 'WRITE') {
      const endTag = '<<<END_STUDIO_WRITE>>>';
      const endIndex = text.indexOf(endTag, afterOpen);
      if (endIndex === -1) {
        malformed = true;
        cursor = afterOpen;
        openTagRe.lastIndex = cursor;
        continue;
      }
      let content = text.slice(afterOpen, endIndex);
      if (content.startsWith('\r\n')) content = content.slice(2);
      else if (content.startsWith('\n')) content = content.slice(1);
      if (content.endsWith('\r\n')) content = content.slice(0, -2);
      else if (content.endsWith('\n')) content = content.slice(0, -1);
      directives.push({ kind: 'WRITE', path: rawPath, content });
      cursor = endIndex + endTag.length;
      spans.push([tagStart, cursor]);
      openTagRe.lastIndex = cursor;
      continue;
    }
    if (kind === 'EDIT') {
      const endTag = '<<<END_STUDIO_EDIT>>>';
      const endIndex = text.indexOf(endTag, afterOpen);
      if (endIndex === -1) {
        malformed = true;
        cursor = afterOpen;
        openTagRe.lastIndex = cursor;
        continue;
      }
      const body = text.slice(afterOpen, endIndex);
      const findTag = '<<<FIND>>>';
      const replaceTag = '<<<REPLACE>>>';
      const findIdx = body.indexOf(findTag);
      const replaceIdx = body.indexOf(replaceTag, findIdx === -1 ? 0 : findIdx + findTag.length);
      cursor = endIndex + endTag.length;
      if (findIdx !== -1 && replaceIdx !== -1) {
        let find = body.slice(findIdx + findTag.length, replaceIdx);
        let replace = body.slice(replaceIdx + replaceTag.length);
        if (find.startsWith('\r\n')) find = find.slice(2);
        else if (find.startsWith('\n')) find = find.slice(1);
        if (find.endsWith('\r\n')) find = find.slice(0, -2);
        else if (find.endsWith('\n')) find = find.slice(0, -1);

        if (replace.startsWith('\r\n')) replace = replace.slice(2);
        else if (replace.startsWith('\n')) replace = replace.slice(1);
        if (replace.endsWith('\r\n')) replace = replace.slice(0, -2);
        else if (replace.endsWith('\n')) replace = replace.slice(0, -1);

        directives.push({ kind: 'EDIT', path: rawPath, find, replace });
        spans.push([tagStart, cursor]);
      } else {
        malformed = true;
      }
      openTagRe.lastIndex = cursor;
    }
  }
  return { directives, malformed, spans };
}

export function hasMalformedStudioDirectives(text: string): boolean {
  return scanFileDirectives(text).malformed;
}

export function parseFileDirectives(text: string): FileDirective[] {
  return scanFileDirectives(text).directives;
}

export function stripFileDirectives(text: string): string {
  const { spans } = scanFileDirectives(text);
  if (!spans.length) return text.replace(/\n{3,}/g, '\n\n').trim();
  let out = '';
  let last = 0;
  for (const [start, end] of spans) {
    if (start < last) continue;
    out += text.slice(last, start);
    last = end;
  }
  out += text.slice(last);
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

function clipDiffLine(line: string): string {
  return line.length > MAX_DIFF_LINE_CHARS ? `${line.slice(0, MAX_DIFF_LINE_CHARS)}…（单行已截断）` : line;
}

function clampDiffPreview(lines: string[]): string {
  const joined = lines.join('\n');
  if (joined.length <= MAX_DIFF_PREVIEW_CHARS) return joined;
  return `${joined.slice(0, MAX_DIFF_PREVIEW_CHARS)}\n...（diff 预览超出 ${Math.round(MAX_DIFF_PREVIEW_CHARS / 1024)} KB 上限已截断）`;
}

export function buildUnifiedDiff(relPath: string, before: string | null, after: string | null): string {
  const aLines = before === null ? [] : before.replace(/\r\n/g, '\n').split('\n');
  const bLines = after === null ? [] : after.replace(/\r\n/g, '\n').split('\n');
  const header = [
    `--- ${before === null ? '/dev/null' : `a/${relPath}`}`,
    `+++ ${after === null ? '/dev/null' : `b/${relPath}`}`,
  ];
  if (before === null) {
    return clampDiffPreview([...header, `@@ -0,0 +1,${bLines.length} @@`, ...bLines.slice(0, 120).map(l => '+' + clipDiffLine(l)), ...(bLines.length > 120 ? [`...（其余 ${bLines.length - 120} 行已省略）`] : [])]);
  }
  if (after === null) {
    return clampDiffPreview([...header, `@@ -1,${aLines.length} +0,0 @@`, ...aLines.slice(0, 120).map(l => '-' + clipDiffLine(l)), ...(aLines.length > 120 ? [`...（其余 ${aLines.length - 120} 行已省略）`] : [])]);
  }

  // Fast trim common prefix and suffix
  let prefix = 0;
  while (prefix < aLines.length && prefix < bLines.length && aLines[prefix] === bLines[prefix]) prefix++;
  let suffix = 0;
  while (suffix < (aLines.length - prefix) && suffix < (bLines.length - prefix)
    && aLines[aLines.length - 1 - suffix] === bLines[bLines.length - 1 - suffix]) suffix++;

  const aMid = aLines.slice(prefix, aLines.length - suffix);
  const bMid = bLines.slice(prefix, bLines.length - suffix);
  if (!aMid.length && !bMid.length) return [...header, '（文件内容无变化）'].join('\n');

  type DiffOp = { type: ' ' | '-' | '+'; line: string };
  let ops: DiffOp[] = [];

  if (aMid.length === 0) {
    ops = bMid.slice(0, 160).map(line => ({ type: '+' as const, line }));
  } else if (bMid.length === 0) {
    ops = aMid.slice(0, 160).map(line => ({ type: '-' as const, line }));
  } else if (aMid.length * bMid.length <= 250_000) {
    const m = aMid.length;
    const n = bMid.length;
    const dp = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i][j] = aMid[i] === bMid[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0, j = 0;
    while (i < m && j < n) {
      if (aMid[i] === bMid[j]) { ops.push({ type: ' ', line: aMid[i] }); i++; j++; }
      else if (dp[i + 1][j] >= dp[i][j + 1]) { ops.push({ type: '-', line: aMid[i] }); i++; }
      else { ops.push({ type: '+', line: bMid[j] }); j++; }
    }
    while (i < m) ops.push({ type: '-', line: aMid[i++] });
    while (j < n) ops.push({ type: '+', line: bMid[j++] });
  } else {
    ops = [
      ...aMid.slice(0, 80).map(line => ({ type: '-' as const, line })),
      ...bMid.slice(0, 80).map(line => ({ type: '+' as const, line })),
    ];
  }

  const ctxBefore = aLines.slice(Math.max(0, prefix - 3), prefix).map(line => ({ type: ' ' as const, line }));
  const ctxAfter = aLines.slice(aLines.length - suffix, Math.min(aLines.length, aLines.length - suffix + 3)).map(line => ({ type: ' ' as const, line }));
  const allOps = [...ctxBefore, ...ops, ...ctxAfter];
  const startOld = Math.max(1, prefix - ctxBefore.length + 1);
  const countOld = ctxBefore.length + aMid.length + ctxAfter.length;
  const countNew = ctxBefore.length + bMid.length + ctxAfter.length;
  const body = allOps.slice(0, 160).map(o => `${o.type}${clipDiffLine(o.line)}`);
  const omitted = Math.max(0, (ctxBefore.length + aMid.length + bMid.length + ctxAfter.length) - body.length);
  if (allOps.length > 160 || aMid.length > 160 || bMid.length > 160) {
    body.push(`...（其余 ${omitted || Math.max(allOps.length - 160, 1)} 行 diff 已省略）`);
  }
  return clampDiffPreview([...header, `@@ -${startOld},${countOld} +${startOld},${countNew} @@`, ...body]);
}

async function withWorkspaceLock<T>(rootDir: string | null, work: () => T | Promise<T>, hostWide = false): Promise<T> {
  const key = hostWide
    ? '__host_wide__'
    : normalizePathCase(validateWorkspaceDir(rootDir || ''));
  const previous = workspaceLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolveLock => { release = resolveLock; });
  const tail = previous.then(() => current);
  workspaceLocks.set(key, tail);
  await previous;
  try {
    return await work();
  } finally {
    release();
    if (workspaceLocks.get(key) === tail) workspaceLocks.delete(key);
  }
}

export async function applyFileDirectives(
  rootDir: string | null,
  directives: FileDirective[],
  opts?: { hostWide?: boolean },
): Promise<{ applied: AppliedFileChange[]; failures: FileOpFailure[] }> {
  const hostWide = Boolean(opts?.hostWide);
  const writeOps = directives.filter(
    (d): d is Extract<FileDirective, { kind: 'WRITE' | 'EDIT' | 'DELETE' }> =>
      d.kind === 'WRITE' || d.kind === 'EDIT' || d.kind === 'DELETE',
  );
  if (!writeOps.length) return { applied: [], failures: [] };

  return withWorkspaceLock(rootDir, () => {
    const applied: AppliedFileChange[] = [];
    const failures: FileOpFailure[] = [];

    for (const op of writeOps) {
      try {
        const safe = resolveHostPath(rootDir, op.path, { hostWide, forWrite: true });
        if (op.kind === 'WRITE') {
          if (Buffer.byteLength(op.content, 'utf8') > MAX_WRITE_BYTES) {
            failures.push({ kind: 'WRITE', path: safe.relPath, reason: '写入内容超过单文件 2 MB 上限。' });
            continue;
          }
          const existed = existsSync(safe.absPath);
          const beforeContent = existed ? readWorkspaceFile(rootDir, safe.relPath, MAX_EDIT_BYTES, { hostWide }).content : null;
          if (existed && beforeContent === op.content) continue;
          const diffText = buildUnifiedDiff(safe.relPath, beforeContent, op.content);
          mkdirSync(dirname(safe.absPath), { recursive: true });
          writeFileSync(safe.absPath, op.content, 'utf8');
          applied.push({
            relPath: safe.relPath,
            action: existed ? 'MODIFY' : 'CREATE',
            existed,
            beforeContent,
            afterContent: op.content,
            diffText,
          });
          continue;
        }

        if (op.kind === 'EDIT') {
          if (!op.find) {
            failures.push({ kind: 'EDIT', path: safe.relPath, reason: 'FIND 查找内容不能为空。' });
            continue;
          }
          if (!existsSync(safe.absPath)) {
            failures.push({ kind: 'EDIT', path: safe.relPath, reason: `文件不存在：${safe.relPath}（新建文件请使用 STUDIO_WRITE）。` });
            continue;
          }
          const current = readWorkspaceFile(rootDir, safe.relPath, MAX_EDIT_BYTES, { hostWide }).content;
          let nextContent: string | null = null;
          const exactIdx = current.indexOf(op.find);
          if (exactIdx !== -1) {
            const secondIdx = current.indexOf(op.find, exactIdx + op.find.length);
            if (secondIdx !== -1) {
              failures.push({
                kind: 'EDIT',
                path: safe.relPath,
                reason: 'FIND 片段在文件中出现了多处，请提供更多上下文行以唯一匹配。',
                currentContent: current.slice(0, 12000),
              });
              continue;
            }
            nextContent = current.slice(0, exactIdx) + op.replace + current.slice(exactIdx + op.find.length);
          } else {
            // CRLF-tolerant normalized match
            const usesCrlf = current.includes('\r\n');
            const normCurrent = current.replace(/\r\n/g, '\n');
            const normFind = op.find.replace(/\r\n/g, '\n');
            const normReplace = op.replace.replace(/\r\n/g, '\n');
            const normIdx = normCurrent.indexOf(normFind);
            if (normIdx === -1) {
              failures.push({
                kind: 'EDIT',
                path: safe.relPath,
                reason: '未在文件中找到与 FIND 完全匹配的文本片段，请核对最新文件内容后重试。',
                currentContent: current.slice(0, 12000),
              });
              continue;
            }
            const normSecond = normCurrent.indexOf(normFind, normIdx + normFind.length);
            if (normSecond !== -1) {
              failures.push({
                kind: 'EDIT',
                path: safe.relPath,
                reason: 'FIND 片段在文件中出现了多处，请提供更多上下文行以唯一匹配。',
                currentContent: current.slice(0, 12000),
              });
              continue;
            }
            const replacedNorm = normCurrent.slice(0, normIdx) + normReplace + normCurrent.slice(normIdx + normFind.length);
            nextContent = usesCrlf ? replacedNorm.replace(/\n/g, '\r\n') : replacedNorm;
          }
          if (nextContent === current) continue;
          if (Buffer.byteLength(nextContent, 'utf8') > MAX_WRITE_BYTES) {
            failures.push({ kind: 'EDIT', path: safe.relPath, reason: '修改后文件超过单文件 2 MB 上限。' });
            continue;
          }
          const diffText = buildUnifiedDiff(safe.relPath, current, nextContent);
          writeFileSync(safe.absPath, nextContent, 'utf8');
          applied.push({
            relPath: safe.relPath,
            action: 'MODIFY',
            existed: true,
            beforeContent: current,
            afterContent: nextContent,
            diffText,
          });
          continue;
        }

        if (op.kind === 'DELETE') {
          if (!existsSync(safe.absPath)) {
            failures.push({ kind: 'DELETE', path: safe.relPath, reason: `文件不存在，无法删除：${safe.relPath}` });
            continue;
          }
          const beforeContent = readWorkspaceFile(rootDir, safe.relPath, MAX_EDIT_BYTES, { hostWide }).content;
          const diffText = buildUnifiedDiff(safe.relPath, beforeContent, null);
          unlinkSync(safe.absPath);
          applied.push({
            relPath: safe.relPath,
            action: 'DELETE',
            existed: true,
            beforeContent,
            afterContent: null,
            diffText,
          });
        }
      } catch (error) {
        failures.push({
          kind: op.kind,
          path: op.path,
          reason: error instanceof StudioError ? error.message : '文件操作失败。',
        });
      }
    }
    return { applied, failures };
  }, hostWide);
}

export async function revertFileChangeOnDisk(
  rootDir: string | null,
  change: { relPath: string; action: 'CREATE' | 'MODIFY' | 'DELETE'; existed: boolean; beforeContent: string | null; afterContent?: string | null },
): Promise<void> {
  await revertFileChangesOnDisk(rootDir, [change]);
}

export async function revertFileChangesOnDisk(rootDir: string | null, changes: Array<{
  relPath: string; action: 'CREATE' | 'MODIFY' | 'DELETE'; existed: boolean;
  beforeContent: string | null; afterContent?: string | null;
}>) {
  const isHostAbsolute = (path: string) => isAbsolute(path) || /^[A-Za-z]:[\\/]/.test(path);
  return withWorkspaceLock(rootDir, () => {
    const reverted = new Map<string, { path: string; content: Buffer | null }>();
    for (const change of changes) {
      const safe = resolveHostPath(rootDir, change.relPath, { hostWide: !rootDir || isHostAbsolute(change.relPath), forWrite: true });
      const key = process.platform === 'win32' ? safe.absPath.toLowerCase() : safe.absPath;
      const current = reverted.has(key) ? reverted.get(key)!.content : existsSync(safe.absPath) ? readFileSync(safe.absPath) : null;
      if (change.afterContent !== undefined) {
        const expected = change.afterContent === null ? null : Buffer.from(change.afterContent, 'utf8');
        if (expected === null ? current !== null : !current?.equals(expected)) {
          throw new StudioError('UNDO_CONFLICT', `文件已在运行后变更，已取消撤销：${change.relPath}`);
        }
      }
      const content = !change.existed || change.action === 'CREATE' ? null : Buffer.from(change.beforeContent ?? '', 'utf8');
      reverted.set(key, { path: safe.absPath, content });
    }
    for (const { path, content } of reverted.values()) {
      if (content === null) {
        if (existsSync(path)) unlinkSync(path);
      } else {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, content);
      }
    }
  }, !rootDir || changes.some(change => isHostAbsolute(change.relPath)));
}

export function pickFolderDialog(initialDir?: string): Promise<{ path: string | null; cancelled: boolean }> {
  if (process.platform !== 'win32') {
    throw new StudioError('UNSUPPORTED_PLATFORM', '当前系统暂不支持系统弹窗选择文件夹，请使用应用内目录浏览或直接粘贴路径。');
  }
  let initDir = '';
  if (initialDir && initialDir.trim()) {
    try {
      const candidate = resolve(initialDir.trim());
      if (existsSync(candidate)) {
        initDir = statSync(candidate).isDirectory() ? candidate : dirname(candidate);
      }
    } catch {}
  }
  const safeInit = initDir.replace(/'/g, "''");
  const script = [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    'Add-Type -AssemblyName System.Windows.Forms',
    "$cs = @'",
    'using System;',
    'using System.Runtime.InteropServices;',
    'public static class MeshModernFolderPicker {',
    '    [DllImport("user32.dll")]',
    '    private static extern bool SetForegroundWindow(IntPtr hWnd);',
    '    [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]',
    '    private static extern void SHCreateItemFromParsingName(',
    '        [In] string pszPath, [In] IntPtr pbc,',
    '        [In, MarshalAs(UnmanagedType.LPStruct)] Guid riid,',
    '        [Out, MarshalAs(UnmanagedType.Interface)] out IShellItem ppv);',
    '    [ComImport, Guid("DC1C5A9C-E88A-4DDE-A5A1-60F82A20AEF7")]',
    '    private class FileOpenDialogRCW {}',
    '    [ComImport, Guid("42F85136-DB7E-439C-85F1-E4075D135FC8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
    '    private interface IFileDialog {',
    '        [PreserveSig] int Show([In] IntPtr parent);',
    '        void SetFileTypes(uint cFileTypes, IntPtr rgFilterSpec);',
    '        void SetFileTypeIndex(uint iFileType);',
    '        void GetFileTypeIndex(out uint piFileType);',
    '        void Advise(IntPtr pfde, out uint pdwCookie);',
    '        void Unadvise(uint dwCookie);',
    '        void SetOptions(uint fos);',
    '        void GetOptions(out uint pfos);',
    '        void SetDefaultFolder(IShellItem psi);',
    '        void SetFolder(IShellItem psi);',
    '        void GetFolder(out IShellItem ppsi);',
    '        void GetCurrentSelection(out IShellItem ppsi);',
    '        void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string pszName);',
    '        void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string pszName);',
    '        void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string pszTitle);',
    '        void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string pszText);',
    '        void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string pszLabel);',
    '        void GetResult(out IShellItem ppsi);',
    '        void AddPlace(IShellItem psi, int alignment);',
    '        void SetDefaultExtension([MarshalAs(UnmanagedType.LPWStr)] string pszDefaultExtension);',
    '        void Close(int hr);',
    '        void SetClientGuid(ref Guid guid);',
    '        void ClearClientData();',
    '        void SetFilter(IntPtr pFilter);',
    '    }',
    '    [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
    '    private interface IShellItem {',
    '        void BindToHandler(IntPtr pbc, ref Guid bhid, ref Guid riid, out IntPtr ppv);',
    '        void GetParent(out IShellItem ppsi);',
    '        void GetDisplayName(uint sigdnName, [MarshalAs(UnmanagedType.LPWStr)] out string ppszName);',
    '        void GetAttributes(uint sfgaoMask, out uint psfgaoAttribs);',
    '        void Compare(IShellItem psi, uint hint, out int piOrder);',
    '    }',
    '    public static void FocusWindow(IntPtr hWnd) { try { SetForegroundWindow(hWnd); } catch {} }',
    '    public static string Pick(IntPtr ownerHwnd, string title, string initialDir) {',
    '        IFileDialog dialog = (IFileDialog)new FileOpenDialogRCW();',
    '        try {',
    '            uint opts;',
    '            dialog.GetOptions(out opts);',
    '            dialog.SetOptions(opts | 0x00000020u | 0x00000040u | 0x00000800u);',
    '            if (!string.IsNullOrEmpty(title)) dialog.SetTitle(title);',
    '            if (!string.IsNullOrEmpty(initialDir) && System.IO.Directory.Exists(initialDir)) {',
    '                try {',
    '                    IShellItem item;',
    '                    SHCreateItemFromParsingName(initialDir, IntPtr.Zero, typeof(IShellItem).GUID, out item);',
    '                    if (item != null) dialog.SetFolder(item);',
    '                } catch {}',
    '            }',
    '            int hr = dialog.Show(ownerHwnd);',
    '            if (hr == unchecked((int)0x800704C7)) return null;',
    '            if (hr != 0) Marshal.ThrowExceptionForHR(hr);',
    '            IShellItem result;',
    '            dialog.GetResult(out result);',
    '            if (result == null) return null;',
    '            string path;',
    '            result.GetDisplayName(0x80058000u, out path);',
    '            return path;',
    '        } finally {',
    '            Marshal.ReleaseComObject(dialog);',
    '        }',
    '    }',
    '}',
    "'@",
    'try { Add-Type -TypeDefinition $cs -Language CSharp -ErrorAction Stop } catch {}',
    '$owner = New-Object System.Windows.Forms.Form',
    '$owner.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen',
    '$owner.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None',
    '$owner.ShowInTaskbar = $false',
    '$owner.Opacity = 0',
    '$owner.Width = 1',
    '$owner.Height = 1',
    '$owner.TopMost = $true',
    '$picked = $null',
    'try {',
    '  $owner.Show()',
    '  $owner.Activate()',
    '  try { [MeshModernFolderPicker]::FocusWindow($owner.Handle) } catch {}',
    `  $init = '${safeInit}'`,
    "  $title = '选择 MESH · 脉思 项目工作目录'",
    '  if ([System.Type]::GetType("MeshModernFolderPicker")) {',
    '    try { $picked = [MeshModernFolderPicker]::Pick($owner.Handle, $title, $init) } catch { $picked = $null }',
    '  } else {',
    '    $dialog = New-Object System.Windows.Forms.FolderBrowserDialog',
    '    $dialog.Description = $title',
    '    $dialog.ShowNewFolderButton = $true',
    '    if ($init) { $dialog.SelectedPath = $init }',
    '    if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { $picked = $dialog.SelectedPath }',
    '  }',
    '} finally {',
    '  try { $owner.Close() } catch {}',
    '  try { $owner.Dispose() } catch {}',
    '}',
    'if ($picked) { Write-Output $picked }',
  ].join('\r\n');

  const encoded = Buffer.from(script, 'utf16le').toString('base64');

  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-STA', '-EncodedCommand', encoded], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill();
      rejectPromise(new StudioError('TIMEOUT', '选择文件夹已超时，请重试或改用应用内目录浏览。'));
    }, 120_000);
    child.stdout.setEncoding('utf8').on('data', chunk => { out += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { err += chunk; });
    child.once('error', () => {
      clearTimeout(timer);
      rejectPromise(new StudioError('CLI_ERROR', '无法打开系统文件夹选择窗口，请使用应用内目录浏览或粘贴路径。'));
    });
    child.once('close', code => {
      clearTimeout(timer);
      const selected = out.trim().split(/\r?\n/).at(-1)?.trim() || '';
      if (code === 0 && selected) resolvePromise({ path: selected, cancelled: false });
      else if (code === 0) resolvePromise({ path: null, cancelled: true });
      else rejectPromise(new StudioError('CLI_ERROR', err.trim() || '文件夹选择窗口未能正常返回。'));
    });
  });
}

export type BrowseFolderEntry = {
  name: string;
  path: string;
  kind: 'drive' | 'dir';
};

type FolderShortcutKind = 'drives' | 'desktop' | 'documents' | 'home' | 'studio' | 'dev';

export type BrowseFoldersResult = {
  currentPath: string | null;
  parentPath: string | null;
  entries: BrowseFolderEntry[];
  shortcuts: Array<{ label: string; path: string; kind: FolderShortcutKind }>;
};

function listWindowsDrives(): BrowseFolderEntry[] {
  const drives: BrowseFolderEntry[] = [];
  for (let code = 65; code <= 90; code += 1) {
    const letter = String.fromCharCode(code);
    const root = `${letter}:\\`;
    try {
      if (existsSync(root)) drives.push({ name: `${letter}: 盘`, path: root, kind: 'drive' });
    } catch {}
  }
  return drives;
}

export function browseLocalDirectories(rawDir?: string): BrowseFoldersResult {
  const home = homedir();
  const shortcuts: BrowseFoldersResult['shortcuts'] = [];
  const pushShortcut = (kind: FolderShortcutKind, label: string, target: string) => {
    try {
      if (target && existsSync(target) && statSync(target).isDirectory()) {
        if (!shortcuts.some(s => s.path.toLowerCase() === target.toLowerCase())) {
          shortcuts.push({ kind, label, path: target });
        }
      }
    } catch {}
  };
  if (process.platform === 'win32') {
    shortcuts.push({ kind: 'drives', label: '本机磁盘', path: '__DRIVES__' });
  }
  pushShortcut('desktop', '桌面', join(home, 'Desktop'));
  pushShortcut('documents', '文档', join(home, 'Documents'));
  pushShortcut('home', '用户目录', home);
  pushShortcut('studio', 'AI Studio', 'D:\\AI Studio');
  pushShortcut('dev', '开发副本', 'D:\\AI Studio\\dev');

  const trimmed = (rawDir || '').trim();
  if (process.platform === 'win32' && (trimmed === '__DRIVES__' || !trimmed)) {
    if (trimmed === '__DRIVES__') {
      return { currentPath: null, parentPath: null, entries: listWindowsDrives(), shortcuts };
    }
  }

  let current: string | null = null;
  if (trimmed) {
    try {
      const candidate = resolve(trimmed);
      if (existsSync(candidate)) {
        current = statSync(candidate).isDirectory() ? candidate : dirname(candidate);
      }
    } catch {}
  }
  if (!current) {
    if (process.platform === 'win32') {
      return { currentPath: null, parentPath: null, entries: listWindowsDrives(), shortcuts };
    }
    current = home;
  }

  const parsed = parse(current);
  const atRoot = current.replace(/[\\/]+$/, '').toLowerCase() === parsed.root.replace(/[\\/]+$/, '').toLowerCase();
  const parentPath = atRoot ? (process.platform === 'win32' ? '__DRIVES__' : null) : dirname(current);

  const entries: BrowseFolderEntry[] = [];
  const skipNames = new Set(['$recycle.bin', 'system volume information', 'config.msi', 'recovery']);
  try {
    const items = readdirSync(current, { withFileTypes: true });
    for (const item of items) {
      if (!item.isDirectory()) continue;
      if (skipNames.has(item.name.toLowerCase())) continue;
      entries.push({
        name: item.name,
        path: join(current, item.name),
        kind: 'dir',
      });
    }
  } catch (error) {
    throw new StudioError('CLI_ERROR', `无法读取目录「${current}」：${error instanceof Error ? error.message : '权限不足'}`);
  }
  entries.sort((a, b) => {
    const aDot = a.name.startsWith('.') ? 1 : 0;
    const bDot = b.name.startsWith('.') ? 1 : 0;
    if (aDot !== bDot) return aDot - bDot;
    return a.name.localeCompare(b.name, 'zh-CN', { numeric: true, sensitivity: 'base' });
  });
  return { currentPath: current, parentPath, entries, shortcuts };
}

export function createLocalDirectory(parentDir: string, folderName: string): { path: string; name: string } {
  const safeParent = validateWorkspaceDir(parentDir);
  const name = folderName.trim();
  if (!name || name === '.' || name === '..' || /[\\/:*?"<>|\0]/.test(name) || name.length > 100) {
    throw new StudioError('INVALID_INPUT', '文件夹名称不合法，请避免包含 \\ / : * ? " < > | 等符号。');
  }
  const target = join(safeParent, name);
  mkdirSync(target, { recursive: true });
  return { path: target, name };
}

const EXECUTABLE_EXTS = new Set(['.exe', '.bat', '.cmd', '.ps1', '.vbs', '.vbe', '.js', '.jse', '.wsf', '.wsh', '.msi', '.msp', '.com', '.scr', '.pif', '.reg', '.lnk']);

export function resolveWorkspaceOpenTarget(
  rootDir: string | null,
  rawTarget: string,
  opts?: { hostWide?: boolean },
): { absPath: string; relPath: string; isDirectory: boolean; revealOnly: boolean } {
  const hostWide = Boolean(opts?.hostWide) || !rootDir;
  const realRoot = rootDir && existsSync(rootDir) ? validateWorkspaceDir(rootDir) : null;
  let cleaned = typeof rawTarget === 'string' ? rawTarget.trim() : '';
  cleaned = cleaned.replace(/^<([\s\S]+)>$/, '$1').trim().replace(/^["'`]|["'`]$/g, '').trim();
  if (!cleaned || cleaned.length > 500 || cleaned.includes('\0')) {
    throw new StudioError('INVALID_FILE_PATH', '文件路径无效。');
  }
  cleaned = cleaned.replace(/#L\d+(?:-L?\d+)?$/i, '').replace(/#.*$/, '');
  if (/^file:\/\//i.test(cleaned)) {
    try {
      cleaned = fileURLToPath(cleaned);
    } catch {
      cleaned = decodeURIComponent(cleaned.replace(/^file:\/\/\/?/i, ''));
    }
  } else {
    try {
      if (/%[0-9A-Fa-f]{2}/.test(cleaned)) cleaned = decodeURIComponent(cleaned);
    } catch {}
  }
  // Strip optional trailing :line or :line:col (keep Windows drive colon like D:\...)
  cleaned = cleaned.replace(/^([A-Za-z]:[\\/][^:]+):\d+(?::\d+)?$/, '$1').replace(/^([^:]+):\d+(?::\d+)?$/, '$1').trim();
  const normalized = cleaned.replace(/\\/g, '/');
  let targetAbs: string;
  let relPath: string;

  if (hostWide) {
    const resolved = resolveHostPath(realRoot, cleaned, { hostWide: true, allowDir: true });
    targetAbs = resolved.absPath;
    relPath = resolved.relPath;
    if (isProtectedOsKernelDir(targetAbs)) {
      throw new StudioError('INVALID_FILE_PATH', '为保护系统安全，禁止直接打开系统内核目录文件。');
    }
  } else if (realRoot && (/^[A-Za-z]:\//.test(normalized) || normalized.startsWith('/'))) {
    const resolvedTarget = resolve(cleaned);
    const rel = relative(realRoot, resolvedTarget);
    if (rel === '') {
      targetAbs = realRoot;
      relPath = '.';
    } else if (rel.startsWith('..') || isAbsolute(rel)) {
      throw new StudioError('INVALID_FILE_PATH', '出于安全限制，只能打开当前项目绑定工作目录内的文件。');
    } else {
      const checked = resolveSafeWorkspacePath(realRoot, toPosix(rel));
      targetAbs = checked.absPath;
      relPath = checked.relPath;
    }
  } else if (realRoot) {
    const trimmedRel = normalized.replace(/^\.\//, '');
    if (!trimmedRel || trimmedRel === '.') {
      targetAbs = realRoot;
      relPath = '.';
    } else {
      const checked = resolveSafeWorkspacePath(realRoot, trimmedRel);
      targetAbs = checked.absPath;
      relPath = checked.relPath;
    }
  } else {
    throw new StudioError('INVALID_FILE_PATH', '无法解析目标文件路径。');
  }
  if (!existsSync(targetAbs)) {
    throw new StudioError('FILE_NOT_FOUND', `未找到文件：${relPath}`);
  }
  const realTarget = realpathSync(targetAbs);
  if (!hostWide && realRoot && !isInsideRoot(realRoot, realTarget)) {
    throw new StudioError('INVALID_FILE_PATH', '检测到符号链接越界，已阻止打开。');
  }
  const stats = statSync(realTarget);
  const ext = extname(realTarget).toLowerCase();
  const revealOnly = !stats.isDirectory() && EXECUTABLE_EXTS.has(ext);
  return { absPath: realTarget, relPath, isDirectory: stats.isDirectory(), revealOnly };
}

export function openWorkspaceTarget(
  rootDir: string | null,
  rawTarget: string,
  opts?: { hostWide?: boolean },
): { opened: true; relPath: string; revealed: boolean } {
  const target = resolveWorkspaceOpenTarget(rootDir, rawTarget, opts);
  if (process.platform === 'win32') {
    const args = target.revealOnly ? ['/select,' + target.absPath] : [target.absPath];
    const child = spawn('explorer.exe', args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
  } else if (process.platform === 'darwin') {
    const args = target.revealOnly ? ['-R', target.absPath] : [target.absPath];
    const child = spawn('open', args, { detached: true, stdio: 'ignore' });
    child.unref();
  } else {
    const openPath = target.revealOnly ? dirname(target.absPath) : target.absPath;
    const child = spawn('xdg-open', [openPath], { detached: true, stdio: 'ignore' });
    child.unref();
  }
  return { opened: true, relPath: target.relPath, revealed: target.revealOnly };
}

export type WorkspacePreflightResult = {
  ok: boolean;
  summary: string;
  issues: string[];
  checkedSampleFile?: string;
  gitBranch?: string;
};

export async function runWorkspacePreflight(
  rootDir: string | null,
  opts?: { checkWrite?: boolean; checkGit?: boolean },
): Promise<WorkspacePreflightResult> {
  const issues: string[] = [];
  if (!rootDir) {
    return { ok: true, summary: '未绑定工作目录（跳过目录体检）', issues: [] };
  }
  let cwd = '';
  try {
    cwd = validateWorkspaceDir(rootDir);
  } catch (err) {
    const msg = err instanceof Error ? err.message : '工作目录不可访问。';
    return { ok: false, summary: `开工前体检未通过：${msg}`, issues: [msg] };
  }

  try {
    accessSync(cwd, opts?.checkWrite ? (fsConstants.R_OK | fsConstants.W_OK) : fsConstants.R_OK);
  } catch (err) {
    const detail = err instanceof Error ? err.message : '权限不足';
    issues.push(`工作目录缺少读写权限（${cwd}）：${detail}`);
  }

  // 挑一个常见源码文件（优先较大文件）验证按行切片能力正常
  let checkedSampleFile: string | undefined;
  try {
    const candidates: Array<{ rel: string; size: number }> = [];
    for (const sub of ['', 'src', 'web', 'test']) {
      const dirAbs = sub ? join(cwd, sub) : cwd;
      if (!existsSync(dirAbs)) continue;
      let entries: string[] = [];
      try { entries = readdirSync(dirAbs); } catch { continue; }
      for (const name of entries.slice(0, 60)) {
        if (name.startsWith('.')) continue;
        const abs = join(dirAbs, name);
        try {
          const st = statSync(abs);
          if (!st.isFile() || st.size === 0 || st.size > MAX_SNIPPET_SOURCE_BYTES) continue;
          const ext = extname(name).toLowerCase();
          if (['.ts', '.js', '.json', '.md', '.css', '.html', '.txt'].includes(ext)) {
            candidates.push({ rel: sub ? `${sub}/${name}` : name, size: st.size });
          }
        } catch {}
      }
    }
    candidates.sort((a, b) => b.size - a.size);
    if (candidates.length) {
      const pick = candidates[0];
      const snip = readWorkspaceSnippet(cwd, pick.rel, { startLine: 1, endLine: 2, maxLines: 2 });
      if (!snip.content && snip.totalLines > 0) {
        issues.push(`按行读取验证失败：${pick.rel} 返回空内容。`);
      } else {
        checkedSampleFile = `${pick.rel}（${Math.round(pick.size / 1024)}KB/${snip.totalLines}行）`;
      }
    }
  } catch (err) {
    issues.push(`按行读取验证失败：${err instanceof Error ? err.message : '读取异常'}`);
  }

  // 若目录是 Git 仓库或 worktree，则验证 Git 可正常启动执行
  let gitBranch: string | undefined;
  const hasGit = existsSync(join(cwd, '.git'));
  if (opts?.checkGit !== false && hasGit) {
    const gitRes = await runWorkspaceGit(cwd, 'status');
    if (gitRes.exitCode !== 0) {
      issues.push(`Git 状态体检失败：${gitRes.summary}`);
    } else {
      const firstLine = gitRes.fullLog.split(/\r?\n/)[0]?.trim() || '';
      if (firstLine.startsWith('## ')) gitBranch = firstLine.slice(3).trim();
    }
  }

  if (issues.length) {
    return {
      ok: false,
      summary: `开工前体检未通过（共 ${issues.length} 项阻塞）：\n- ${issues.join('\n- ')}`,
      issues,
      checkedSampleFile,
      gitBranch,
    };
  }
  const parts = ['工作目录读写正常'];
  if (checkedSampleFile) parts.push(`大文件按行读取正常（实测 ${checkedSampleFile}）`);
  if (hasGit) parts.push(`Git 正常${gitBranch ? `（${gitBranch}）` : ''}`);
  return { ok: true, summary: `开工前体检通过：${parts.join(' · ')}`, issues: [], checkedSampleFile, gitBranch };
}
