import { dirname, join, resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { isHarnessProvider, StudioError } from './types.ts';
import type { CustomPermissionPolicy, PermissionAction, PermissionLevel, PolicyDecision, Provider, ToolMode } from './types.ts';

export const PERMISSION_LEVEL_LABELS: Record<PermissionLevel, string> = {
  read_only: '只读',
  research: '爬墙',
  workspace: '工作区',
  full_access: '完全权限',
  custom: '自定义',
};

export const PERMISSION_ACTION_LABELS: Record<PermissionAction, string> = {
  file_read: '读取文件',
  file_search: '搜索文件',
  file_write: '修改/新建文件',
  file_delete: '删除文件',
  git_read: '查看 Git 状态与差异',
  git_write: '本地 Git 变更操作',
  git_push: 'Git 远程推送',
  command_build_test: '运行构建与测试命令',
  command_shell: '执行通用终端命令',
  network: '网络访问与远端拉取',
  external_tool: '调用外部工具 / MCP',
};

export const ALL_PERMISSION_ACTIONS: PermissionAction[] = [
  'file_read',
  'file_search',
  'file_write',
  'file_delete',
  'git_read',
  'git_write',
  'git_push',
  'command_build_test',
  'command_shell',
  'network',
  'external_tool',
];

export type EffectivePolicy = {
  level: PermissionLevel;
  custom: CustomPermissionPolicy | null;
};

export type CommandClassification = {
  category: 'build' | 'test' | 'lint' | 'git_read' | 'git_write' | 'git_push' | 'network' | 'general';
  action: PermissionAction;
  scopeDescription: string;
  // Present only for allowlisted commands. The caller executes these parsed arguments instead of reparsing raw text in a shell.
  invocation?: { file: string; args: string[] };
};

export type PolicyEvaluation = {
  decision: PolicyDecision;
  action: PermissionAction;
  scopeDescription: string;
  reason: string;
};

const DECISION_RANK: Record<PolicyDecision, number> = {
  allow: 2,
  ask: 1,
  deny: 0,
};

export function normalizePermissionLevel(value: unknown, fallback: PermissionLevel = 'read_only'): PermissionLevel {
  if (value === 'public_research') return 'research';
  if (value === 'read_only' || value === 'research' || value === 'workspace' || value === 'full_access' || value === 'custom') return value;
  return fallback;
}

export function isResearchPolicy(policy: EffectivePolicy): boolean {
  if (policy.level === 'research') return true;
  return policy.level === 'custom' && policy.custom?.publicWebOnly === true
    && !policy.custom.allowedNetworkHosts?.length && policy.custom.rules?.network === 'allow';
}

export function normalizeToolMode(value: unknown): ToolMode | undefined {
  if (value === undefined || value === null) return undefined;
  if (value === 'platform' || value === 'hybrid_native_search' || value === 'native_full') return value;
  throw new StudioError('INVALID_INPUT', '未知的工具路由模式。');
}

export function resolveToolMode(provider: Provider, policy: EffectivePolicy, requested?: ToolMode): ToolMode {
  if (isHarnessProvider(provider)) {
    return requested === 'native_full' && policy.level === 'workspace' ? 'native_full' : 'platform';
  }
  if (provider !== 'codex' && provider !== 'antigravity' && provider !== 'claude-code') return 'platform';
  if (requested === 'platform') return 'platform';
  if (requested === 'native_full') return policy.level === 'full_access' || policy.level === 'workspace' ? 'native_full' : 'platform';
  if (policy.level === 'full_access') {
    return requested === 'hybrid_native_search' ? 'hybrid_native_search' : 'native_full';
  }
  return isResearchPolicy(policy) ? 'hybrid_native_search' : 'platform';
}

export function sanitizeCustomPolicy(input: unknown): CustomPermissionPolicy | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const raw = input as Record<string, unknown>;
  const rules: Partial<Record<PermissionAction, PolicyDecision>> = {};
  if (raw.rules && typeof raw.rules === 'object' && !Array.isArray(raw.rules)) {
    for (const action of ALL_PERMISSION_ACTIONS) {
      const val = (raw.rules as Record<string, unknown>)[action];
      if (val === 'allow' || val === 'ask' || val === 'deny') {
        rules[action] = val;
      }
    }
  }
  const allowedDirs = Array.isArray(raw.allowedDirs)
    ? raw.allowedDirs.filter((d): d is string => typeof d === 'string' && d.trim().length > 0).map(d => d.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')).slice(0, 30)
    : undefined;
  const validCategories = new Set(['build', 'test', 'lint', 'git_read', 'git_write', 'general']);
  const allowedCommandCategories = Array.isArray(raw.allowedCommandCategories)
    ? raw.allowedCommandCategories.filter((c): c is 'build' | 'test' | 'lint' | 'git_read' | 'git_write' | 'general' => typeof c === 'string' && validCategories.has(c))
    : undefined;
  const allowedNetworkHosts = Array.isArray(raw.allowedNetworkHosts)
    ? raw.allowedNetworkHosts.filter((h): h is string => typeof h === 'string' && h.trim().length > 0).map(h => h.trim().toLowerCase()).slice(0, 30)
    : undefined;
  return {
    rules,
    ...(raw.publicWebOnly === true ? { publicWebOnly: true } : {}),
    ...(allowedDirs?.length ? { allowedDirs } : {}),
    ...(allowedCommandCategories?.length ? { allowedCommandCategories } : {}),
    ...(allowedNetworkHosts?.length ? { allowedNetworkHosts } : {}),
  };
}

export function parseSafeVerifyStatusCommand(command: string): { waitSeconds: number } | null {
  const trimmed = command.trim();
  if (!trimmed || /[\r\n;&|<>`$\u0000]/.test(trimmed)) return null;
  const tokens: string[] = [];
  let i = 0;
  while (i < trimmed.length) {
    while (i < trimmed.length && /\s/.test(trimmed[i])) i++;
    if (i >= trimmed.length) break;
    const q = trimmed[i];
    if (q === '"' || q === "'") {
      let j = i + 1;
      while (j < trimmed.length && trimmed[j] !== q) j++;
      if (j >= trimmed.length) return null;
      tokens.push(trimmed.slice(i + 1, j));
      i = j + 1;
      if (i < trimmed.length && !/\s/.test(trimmed[i])) return null;
    } else {
      let j = i;
      while (j < trimmed.length && !/\s/.test(trimmed[j])) {
        if (trimmed[j] === '"' || trimmed[j] === "'") return null;
        j++;
      }
      tokens.push(trimmed.slice(i, j));
      i = j;
    }
  }
  if (tokens.length < 3) return null;
  if (!/^node(?:\.exe)?$/i.test(tokens[0])) return null;
  if (!/^(?:\.\/)?test\/verify-all\.mjs$/i.test(tokens[1])) return null;
  let hasStatus = false;
  let waitVal: number | null = null;
  for (let idx = 2; idx < tokens.length; idx++) {
    const arg = tokens[idx];
    if (arg === '--status') {
      if (hasStatus) return null;
      hasStatus = true;
    } else if (arg === '--wait') {
      if (waitVal !== null) return null;
      const val = tokens[idx + 1] ?? '';
      if (!/^[1-9]\d{0,2}$/.test(val) || Number(val) > 300) return null;
      waitVal = Number(val);
      idx++;
    } else {
      return null;
    }
  }
  if (!hasStatus) return null;
  return { waitSeconds: waitVal ?? 0 };
}

export function classifyCommand(command: string): CommandClassification {
  const trimmed = command.trim();
  if (!trimmed) {
    return { category: 'general', action: 'command_shell', scopeDescription: '空命令' };
  }
  // Never let PowerShell's Unicode whitespace/quote rules or stop-parsing marker influence our ASCII tokenizer.
  // Safe commands below are also executed from parsed argv, but these remain shell commands and require explicit review.
  if (/[\r\n]|[^\S \t]|[‘’“”]|--%/u.test(command)) {
    return { category: 'general', action: 'command_shell', scopeDescription: '包含 PowerShell 特殊语法或非标准空白的终端命令' };
  }
  // Unwrap a leading PowerShell call operator invoking the trusted node/git binary, e.g. `& 'D:/AI Studio/runtime/node.exe' --test ...`
  let normalized = trimmed;
  let unsafePrefix = false;
  const psCall = /^&\s*(?:'([^']+)'|"([^"]+)"|(\S+))\s+([\s\S]+)$/.exec(trimmed);
  if (psCall) {
    const rawExe = psCall[1] ?? psCall[2] ?? psCall[3] ?? '';
    const rest = psCall[4].trim();
    const normExe = rawExe.replace(/\\/g, '/').toLowerCase();
    const trustedNode = resolve(process.execPath).replace(/\\/g, '/').toLowerCase();
    const bundledGit = resolve(join(dirname(process.execPath), 'git', 'cmd', 'git.exe')).replace(/\\/g, '/').toLowerCase();
    const localAppGit = process.env.LOCALAPPDATA
      ? resolve(join(process.env.LOCALAPPDATA, 'Programs', 'Git', 'cmd', 'git.exe')).replace(/\\/g, '/').toLowerCase()
      : '';
    const trustedGits = new Set([
      bundledGit,
      localAppGit,
      'd:/ai studio/runtime/git/cmd/git.exe',
      'c:/program files/git/cmd/git.exe',
      'c:/program files (x86)/git/cmd/git.exe',
    ].filter(Boolean));
    const resolvedExe = /^[a-z0-9_.:/\\ -]+$/i.test(rawExe) ? resolve(rawExe).replace(/\\/g, '/').toLowerCase() : '';
    if (!resolvedExe) {
      unsafePrefix = true;
    } else if (normExe === 'node' || normExe === 'node.exe' || resolvedExe === trustedNode || resolvedExe === 'd:/ai studio/runtime/node.exe') {
      normalized = `node ${rest}`;
    } else if (normExe === 'git' || normExe === 'git.exe' || (trustedGits.has(resolvedExe) && existsSync(resolvedExe))) {
      normalized = `git ${rest}`;
    } else {
      unsafePrefix = true;
    }
  }
  // Detect dangerous shell metacharacters or chaining that could smuggle network/destructive commands.
  // Tokenize respecting balanced quotes; ONLY allow literal regex `|` inside an actual top-level `--test-name-pattern`
  // argument of `node --test`, with zero shell/expansion/escape metacharacters.
  const isNodeTestCmd = /^node(?:\.exe)?\s+(?:(?:--no-warnings|--experimental-strip-types)\s+)*--test\b/i.test(normalized);
  let hasChaining = unsafePrefix || /[`\r\n]|\$\(/.test(normalized);
  // A quoted argument with shell metacharacters outside the allowed `--test-name-pattern` slot: not a safe build/test command.
  let quotedArgUnsafe = false;
  const parsedTokens: string[] = [];
  const safeInvocation = () => ({ file: parsedTokens[0], args: parsedTokens.slice(1) });
  if (!hasChaining) {
    type Tok = { raw: string; value: string; quoted: '"' | "'" | null; flagWithQuotedVal?: { flag: string; quote: '"' | "'"; val: string } };
    const tokens: Tok[] = [];
    let i = 0;
    const len = normalized.length;
    while (i < len) {
      while (i < len && /[ \t]/.test(normalized[i])) i++;
      if (i >= len) break;
      const start = i;
      if (normalized[i] === '"' || normalized[i] === "'") {
        const q = normalized[i] as '"' | "'";
        i++;
        let val = '';
        let closed = false;
        while (i < len) {
          if (normalized[i] === q) { closed = true; i++; break; }
          if (q === '"' && normalized[i] === '$') { hasChaining = true; break; }
          val += normalized[i++];
        }
        if (!closed || hasChaining || (i < len && !/[ \t]/.test(normalized[i]))) { hasChaining = true; break; }
        tokens.push({ raw: normalized.slice(start, i), value: val, quoted: q });
      } else {
        let word = '';
        let flagQuoted: Tok['flagWithQuotedVal'];
        while (i < len && !/[ \t]/.test(normalized[i])) {
          const ch = normalized[i];
          if (ch === '"' || ch === "'") {
            const q = ch as '"' | "'";
            if (word === '--test-name-pattern=' && !flagQuoted) {
              i++;
              let val = '';
              let closed = false;
              while (i < len) {
                if (normalized[i] === q) { closed = true; i++; break; }
                if (q === '"' && normalized[i] === '$') { hasChaining = true; break; }
                val += normalized[i++];
              }
              if (!closed || hasChaining || (i < len && !/[ \t]/.test(normalized[i]))) { hasChaining = true; break; }
              flagQuoted = { flag: '--test-name-pattern', quote: q, val };
              break;
            }
            // Quote embedded mid-token outside `--test-name-pattern="..."` -> fall back to strict metachar check
            hasChaining = true;
            break;
          }
          if (ch === '$') { hasChaining = true; break; }
          word += ch;
          i++;
        }
        if (hasChaining) break;
        // Keep the quoted pattern value in the parsed argv; dropping it would silently run the whole suite.
        tokens.push({ raw: normalized.slice(start, i), value: flagQuoted ? word + flagQuoted.val : word, quoted: null, ...(flagQuoted ? { flagWithQuotedVal: flagQuoted } : {}) });
      }
    }
    if (!hasChaining) {
      // Embedded quotes are rejected because Windows PowerShell 5.1 passes them to native argv unescaped, changing the arguments.
      const safePatternVal = (val: string) => val.length > 0 && !/[$`\\;&<>()%"'\r\n]/.test(val);
      // Any other quoted argument may hold spaces, but not shell metacharacters/quotes or a trailing backslash (which escapes the
      // closing quote PowerShell adds); such commands are never treated as safe build/test commands.
      const unsafeQuotedArg = (val: string) => /[;&|<>(){}$`%"'\r\n]/.test(val) || val.endsWith('\\');
      let afterEndOfOptions = false;
      for (let t = 0; t < tokens.length; t++) {
        const tok = tokens[t];
        parsedTokens.push(tok.value);
        if (!afterEndOfOptions && tok.quoted === null && tok.value === '--') {
          afterEndOfOptions = true;
          continue;
        }
        if (isNodeTestCmd && !afterEndOfOptions && tok.flagWithQuotedVal && safePatternVal(tok.flagWithQuotedVal.val)) {
          continue;
        }
        if (isNodeTestCmd && !afterEndOfOptions && tok.quoted !== null && t > 0 && tokens[t - 1].quoted === null && tokens[t - 1].value === '--test-name-pattern' && safePatternVal(tok.value)) {
          continue;
        }
        const quotedVal = tok.flagWithQuotedVal?.val ?? (tok.quoted !== null ? tok.value : null);
        if (quotedVal !== null && unsafeQuotedArg(quotedVal)) quotedArgUnsafe = true;
        // Unquoted PowerShell parentheses run subexpressions, e.g. `git status (Remove-Item x)`.
        if (tok.quoted === null && /[;&|<>(){}]/.test(tok.raw)) {
          hasChaining = true;
          break;
        }
      }
    }
  }
  const lower = normalized.toLowerCase();

  // Extract the actual Git subcommand even across global options like `-C <dir>`, `-c <k=v>`, `--git-dir=...`, or quoted subcommands
  const extractGitSubcommand = (toks: string[]): { sub: string; rest: string[] } | null => {
    if (toks.length < 2 || !/^git(?:\.exe)?$/i.test(toks[0])) return null;
    const globalFlagsWithValue = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env', '--exec-path']);
    let idx = 1;
    while (idx < toks.length) {
      const arg = toks[idx];
      if (arg === '--version' || arg === '-v') return { sub: arg, rest: toks.slice(idx + 1) };
      if (globalFlagsWithValue.has(arg)) { idx += 2; continue; }
      if (/^--(?:git-dir|work-tree|namespace|super-prefix|config-env|exec-path)=/i.test(arg)) { idx += 1; continue; }
      if (/^-c./.test(arg) || /^--(?:no-pager|paginate|bare|no-replace-objects|literal-pathspecs|glob-pathspecs|noglob-pathspecs|icase-pathspecs|no-optional-locks)$/i.test(arg) || arg === '-p' || arg === '-P') {
        idx += 1;
        continue;
      }
      if (arg.startsWith('-')) return null;
      return { sub: arg, rest: toks.slice(idx + 1) };
    }
    return null;
  };

  if (hasChaining) {
    return { category: 'general', action: 'command_shell', scopeDescription: '在工作区执行复合/重定向终端命令（包含管道、拼接或重定向）' };
  }

  const gitCmd = extractGitSubcommand(parsedTokens);
  if (gitCmd && /^push$/i.test(gitCmd.sub)) {
    return { category: 'git_push', action: 'git_push', scopeDescription: '向远端 Git 仓库推送变更（默认关闭）' };
  }
  if (gitCmd && /^(?:clone|fetch|pull)$/i.test(gitCmd.sub)) {
    return { category: 'network', action: 'network', scopeDescription: '访问网络或拉取/发布远程资源（默认关闭）' };
  }
  if (gitCmd && /^remote$/i.test(gitCmd.sub) && /^add$/i.test(gitCmd.rest[0] ?? '')) {
    return { category: 'network', action: 'network', scopeDescription: '访问网络或拉取/发布远程资源（默认关闭）' };
  }
  if (/\b(curl|wget|invoke-webrequest|invoke-restmethod|iwr|irm|ssh|scp|sftp|ftp|telnet|nc|ncat|npm(?:\.exe)?\s+(?:install|i|ci|publish|add)|pnpm\s+(?:install|add|publish)|yarn\s+(?:install|add|publish)|pip\s+install|winget|choco)\b/i.test(normalized)
    || /https?:\/\//i.test(normalized)) {
    return { category: 'network', action: 'network', scopeDescription: '访问网络或拉取/发布远程资源（默认关闭）' };
  }
  if (gitCmd && parsedTokens[1] === gitCmd.sub) {
    const sub = gitCmd.sub;
    const rest = gitCmd.rest;
    if (rest.length === 0 && (sub === '--version' || sub === '-v')) {
      return { category: 'git_read', action: 'git_read', scopeDescription: '只读查看 Git 版本' };
    }
    const hasGitReadUnsafeArg = rest.some(arg =>
      /^--(?:output|ext-diff|textconv|exec-path|no-index)(?:=|$)/i.test(arg)
      || arg === '-o'
      || arg === '-c'
      || /^-c./.test(arg)
      || arg.includes('\\')
      || /^([a-z]:[\\/]|\/|\\\\|~)/i.test(arg)
      || /(^|[\\/])\.\.([\\/]|$)/.test(arg),
    );
    if (!hasGitReadUnsafeArg && /^(?:status|diff|log|show|rev-parse)$/i.test(sub)) {
      return { category: 'git_read', action: 'git_read', scopeDescription: '只读查看 Git 状态、差异或提交记录', invocation: safeInvocation() };
    }
    if (!hasGitReadUnsafeArg && /^branch$/i.test(sub)) {
      const readOnlyBranchFlags = new Set(['-a', '--all', '-r', '--remotes', '-v', '-vv', '--list', '--show-current', '--merged', '--no-merged', '--contains']);
      const isReadOnlyBranch = rest.length === 0 || rest.every(arg => readOnlyBranchFlags.has(arg));
      if (isReadOnlyBranch) {
        return { category: 'git_read', action: 'git_read', scopeDescription: '只读查看 Git 分支列表', invocation: safeInvocation() };
      }
      return { category: 'git_write', action: 'git_write', scopeDescription: '修改本地 Git 分支引用', invocation: safeInvocation() };
    }
    if (/^(?:add|commit|checkout|switch|restore|stash|merge|rebase|reset|tag)$/i.test(sub)) {
      return { category: 'git_write', action: 'git_write', scopeDescription: '修改本地 Git 工作树或提交历史', invocation: safeInvocation() };
    }
  }
  if (parsedTokens.length === 2) {
    const bin = parsedTokens[0].toLowerCase().replace(/\.exe$/i, '');
    const flag = parsedTokens[1];
    const safeVersionFlags: Record<string, ReadonlySet<string>> = {
      node: new Set(['--version', '-v']),
      npm: new Set(['--version', '-v']),
      npx: new Set(['--version', '-v']),
      tsc: new Set(['--version', '-v']),
      python: new Set(['--version', '-V']),
      python3: new Set(['--version', '-V']),
      pytest: new Set(['--version', '-V']),
      cargo: new Set(['--version', '-V']),
      rustc: new Set(['--version', '-V']),
      dotnet: new Set(['--version']),
      go: new Set(['version']),
    };
    if (safeVersionFlags[bin]?.has(flag)) {
      return { category: 'lint', action: 'command_build_test', scopeDescription: '只读查看本地开发工具版本', invocation: safeInvocation() };
    }
  }
  const hasUnsafeNodeFlag = /^node(?:\.exe)?$/i.test(parsedTokens[0] ?? '') && parsedTokens.slice(1).some(arg =>
    /^(?:-r|-e|-p|--require|--import|--eval|--print|--loader|--experimental-loader|--env-file(?:-if-exists)?|--config|--experimental-(?:default-)?config-file|--redirect-warnings|--diagnostic-dir|--cpu-prof(?:-dir|-name|-interval)?|--heap-prof(?:-dir|-name|-interval)?|--test-reporter-destination|--inspect(?:-brk|-wait)?|--watch(?:-path)?)(?:=|$)/i.test(arg),
  );
  const isSafeVerifyAllArgs = (args: string[]): boolean => {
    if (args.includes('--status') || args.includes('--wait')) {
      return parseSafeVerifyStatusCommand(command) !== null;
    }
    const simpleFlags = new Set(['--fast', '--full', '--bail', '--serial', '--detach']);
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (simpleFlags.has(arg)) continue;
      if (arg === '--min-studio-pass') {
        const val = args[i + 1] ?? '';
        if (!/^[1-9]\d{0,4}$/.test(val)) return false;
        i++;
        continue;
      }
      return false;
    }
    return true;
  };
  const isNodeBin = /^node(?:\.exe)?$/i.test(parsedTokens[0] ?? '');
  const scriptToken = parsedTokens[1] ?? '';
  const isSafeVerifyScript = isNodeBin && (
    (/^(?:\.\/)?test\/(?:static-audit|smoke-dirty-flow)\.mjs$/i.test(scriptToken) && parsedTokens.length === 2)
    || (/^(?:\.\/)?test\/verify-all\.mjs$/i.test(scriptToken) && isSafeVerifyAllArgs(parsedTokens.slice(2)))
  );
  const hasUnsafeVerifyArg = /^npm(?:\.exe)?$/i.test(parsedTokens[0] ?? '')
    && /^run$/i.test(parsedTokens[1] ?? '')
    && /^verify(?::static|:full)?$/i.test(parsedTokens[2] ?? '')
    && parsedTokens.length > 3;
  if (!hasUnsafeNodeFlag && !hasUnsafeVerifyArg && !quotedArgUnsafe && (
    isSafeVerifyScript
    || /^(?:node(?:\.exe)?\s+(?:(?:--no-warnings|--experimental-strip-types)\s+)*(?:--test\b|--check\b)|npm\s+(?:test|run\s+(?:test|build|lint|typecheck|check|verify(?::static|:full)?))\b|npx\s+(?:tsc|vitest|jest|eslint)\b|tsc\b|vitest\b|jest\b|pytest\b|python\s+-m\s+(?:unittest|pytest)\b|cargo\s+(?:test|build|check|clippy)\b|go\s+(?:test|build|vet)\b|dotnet\s+(?:build|test)\b)/i.test(lower)
  )) {
    const cat = /lint|eslint|clippy|vet|--check|typecheck|static-audit/.test(lower)
      ? 'lint'
      : /test|vitest|jest|pytest|unittest|verify|smoke-/.test(lower)
        ? 'test'
        : 'build';
    return { category: cat, action: 'command_build_test', scopeDescription: '在工作区沙箱内运行构建、语法检查或测试命令', invocation: safeInvocation() };
  }
  return { category: 'general', action: 'command_shell', scopeDescription: '在工作区执行通用终端命令（超出标准构建测试范围）' };
}

function decisionForLevel(level: PermissionLevel, custom: CustomPermissionPolicy | null, action: PermissionAction): PolicyDecision {
  if (level === 'full_access') return 'allow';
  if (level === 'read_only') {
    if (action === 'file_read' || action === 'file_search' || action === 'git_read') return 'allow';
    return 'ask';
  }
  if (level === 'research') {
    if (action === 'file_read' || action === 'file_search' || action === 'git_read' || action === 'network') return 'allow';
    return 'deny';
  }
  if (level === 'workspace') {
    if (
      action === 'file_read'
      || action === 'file_search'
      || action === 'file_write'
      || action === 'file_delete'
      || action === 'git_read'
      || action === 'git_write'
      || action === 'command_build_test'
    ) {
      return 'allow';
    }
    return 'ask';
  }
  // Custom level: unconfigured actions default strictly to 'deny'
  return custom?.rules?.[action] ?? 'deny';
}

export function evaluatePermission(
  policy: EffectivePolicy,
  action: PermissionAction,
  context?: { relPath?: string; command?: string; networkHost?: string; publicWeb?: boolean },
): PolicyEvaluation {
  let decision = decisionForLevel(policy.level, policy.custom, action);
  let scopeDescription = PERMISSION_ACTION_LABELS[action];
  let reason = `${PERMISSION_LEVEL_LABELS[policy.level]}权限策略`;

  if (policy.level === 'research') {
    if (action === 'network' && !context?.publicWeb) {
      return { decision: 'deny', action, scopeDescription, reason: '爬墙（搜集资料）模式仅放行公开网页搜索与读取，禁止任意命令行联网。' };
    }
    if (decision === 'deny') {
      return { decision: 'deny', action, scopeDescription, reason: `爬墙（搜集资料）模式为只读调研挡位，禁止「${PERMISSION_ACTION_LABELS[action]}」。` };
    }
  }

  if (policy.level === 'custom' && policy.custom) {
    if (action === 'network' && policy.custom.publicWebOnly && !context?.publicWeb) {
      return { decision: 'deny', action, scopeDescription, reason: '公开网页权限仅覆盖平台内置的搜索和网页读取。' };
    }
    // Check directory restriction for file actions
    if (
      (action === 'file_read' || action === 'file_search' || action === 'file_write' || action === 'file_delete')
      && context?.relPath
      && policy.custom.allowedDirs?.length
    ) {
      const normRel = context.relPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
      const insideAllowed = policy.custom.allowedDirs.some(dir => normRel === dir || normRel.startsWith(dir + '/'));
      if (!insideAllowed) {
        decision = 'deny';
        reason = `自定义策略仅允许访问目录：${policy.custom.allowedDirs.join('、')}`;
      }
    }
    // Check command category restriction
    if (
      (action === 'command_build_test' || action === 'command_shell' || action === 'git_read' || action === 'git_write')
      && context?.command
      && policy.custom.allowedCommandCategories?.length
    ) {
      const cls = classifyCommand(context.command);
      if (cls.category === 'network' || cls.category === 'git_push' || !policy.custom.allowedCommandCategories.includes(cls.category)) {
        if (decision === 'allow') decision = 'deny';
        reason = `自定义策略未放行命令类别「${cls.category}」`;
      }
    }
    // Chained/redirected commands smuggling git push or network calls must also obey git_push/network rules in custom policy
    if (action === 'command_shell' && context?.command && decision === 'allow') {
      const cmd = context.command;
      const rank: Record<PolicyDecision, number> = { allow: 0, ask: 1, deny: 2 };
      const maybeRestrict = (subAction: 'git_push' | 'network', label: string) => {
        if (subAction === 'network' && policy.custom?.publicWebOnly) {
          decision = 'deny';
          reason = '公开网页权限仅覆盖平台内置的搜索和网页读取，禁止复合命令联网。';
          return;
        }
        const subDec = policy.custom?.rules?.[subAction] ?? 'deny';
        if (rank[subDec] > rank[decision]) {
          decision = subDec;
          reason = `复合命令包含「${label}」，按自定义策略受限。`;
        }
      };
      if (/\bgit(?:\.exe)?\b[\s\S]*\bpush\b/i.test(cmd)) maybeRestrict('git_push', 'Git 推送');
      if (/\b(curl|wget|invoke-webrequest|invoke-restmethod|iwr|irm|ssh|scp|sftp|ftp|telnet|nc|ncat|git(?:\.exe)?\b[\s\S]*\b(?:clone|fetch|pull|remote\s+add)|npm(?:\.exe)?\s+(?:install|i|ci|publish|add)|pnpm\s+(?:install|add|publish)|yarn\s+(?:install|add|publish)|pip\s+install|winget|choco)\b/i.test(cmd) || /https?:\/\//i.test(cmd)) {
        maybeRestrict('network', '网络访问');
      }
    }
    // Check network host restriction
    if (action === 'network' && context?.networkHost && policy.custom.allowedNetworkHosts?.length) {
      const host = context.networkHost.toLowerCase();
      const matched = policy.custom.allowedNetworkHosts.some(allowed => host === allowed || host.endsWith('.' + allowed));
      if (!matched) {
        decision = 'deny';
        reason = `自定义策略仅允许访问主机：${policy.custom.allowedNetworkHosts.join('、')}`;
      }
    }
  }

  if (policy.level === 'read_only' && decision === 'ask') {
    scopeDescription = `从「只读」临时放宽至：${PERMISSION_ACTION_LABELS[action]}`;
    reason = `当前为只读权限，「${PERMISSION_ACTION_LABELS[action]}」需要扩大授权范围。`;
  } else if (policy.level === 'workspace' && decision === 'ask') {
    scopeDescription = `从「工作区沙箱」临时放宽至：${PERMISSION_ACTION_LABELS[action]}`;
    reason = `工作区模式默认关闭联网、远端推送与非白名单终端命令，需逐次确认。`;
  } else if (policy.level === 'custom' && decision === 'deny' && reason === '自定义权限策略') {
    reason = policy.custom?.rules?.[action] === 'deny'
      ? `自定义策略已明确禁止「${PERMISSION_ACTION_LABELS[action]}」。`
      : `自定义策略未配置「${PERMISSION_ACTION_LABELS[action]}」，按默认安全规则禁止。`;
  } else if (policy.level === 'custom' && decision === 'ask') {
    scopeDescription = `自定义策略逐次确认：${PERMISSION_ACTION_LABELS[action]}`;
    reason = `自定义策略要求对「${PERMISSION_ACTION_LABELS[action]}」逐次确认。`;
  }

  return { decision, action, scopeDescription, reason };
}

/**
 * Child tasks can ONLY inherit identical or narrower permissions than parent.
 */
export function narrowPolicy(parent: EffectivePolicy, child?: Partial<EffectivePolicy> | null): EffectivePolicy {
  if (!child || (!child.level && !child.custom)) {
    return {
      level: parent.level,
      custom: parent.custom ? sanitizeCustomPolicy(parent.custom) : null,
    };
  }
  const requested: EffectivePolicy = {
    level: normalizePermissionLevel(child.level, parent.level),
    custom: child.custom ? sanitizeCustomPolicy(child.custom) : null,
  };
  const rules: Partial<Record<PermissionAction, PolicyDecision>> = {};
  for (const action of ALL_PERMISSION_ACTIONS) {
    const pDec = decisionForLevel(parent.level, parent.custom, action);
    const cDec = decisionForLevel(requested.level, requested.custom, action);
    rules[action] = DECISION_RANK[cDec] <= DECISION_RANK[pDec] ? cDec : pDec;
  }
  // Intersect allowedDirs if both specify them, or inherit parent's allowedDirs
  let allowedDirs = parent.custom?.allowedDirs;
  if (requested.custom?.allowedDirs?.length) {
    allowedDirs = allowedDirs?.length
      ? requested.custom.allowedDirs.filter(d => allowedDirs!.some(pd => d === pd || d.startsWith(pd + '/')))
      : requested.custom.allowedDirs;
  }
  return {
    level: 'custom',
    custom: {
      rules,
      ...(parent.level === 'research' || requested.level === 'research' || parent.custom?.publicWebOnly || requested.custom?.publicWebOnly ? { publicWebOnly: true } : {}),
      ...(allowedDirs?.length ? { allowedDirs } : {}),
      ...(parent.custom?.allowedCommandCategories ? { allowedCommandCategories: parent.custom.allowedCommandCategories } : {}),
      ...(parent.custom?.allowedNetworkHosts ? { allowedNetworkHosts: parent.custom.allowedNetworkHosts } : {}),
    },
  };
}

export function canDowngradeTo(current: EffectivePolicy, targetLevel: PermissionLevel): boolean {
  if (targetLevel === 'read_only') return true;
  if (current.level === 'full_access') return true;
  if (current.level === 'research' && targetLevel === 'research') return true;
  if (current.level === 'workspace' && targetLevel === 'workspace') return true;
  if (targetLevel === 'custom') return true;
  return false;
}

export function assertDowngrade(current: EffectivePolicy, next: EffectivePolicy): EffectivePolicy {
  if ((current.level === 'research' || current.custom?.publicWebOnly)
      && next.level !== 'research' && !next.custom?.publicWebOnly
      && decisionForLevel(next.level, next.custom, 'network') !== 'deny') {
    throw new StudioError('POLICY_WIDEN_FORBIDDEN', '实时降权不能移除公开网页限制。');
  }
  if (next.level === 'read_only') {
    return { level: 'read_only', custom: null };
  }
  // Ensure every single action in next is <= current (strictly non-widening)
  for (const action of ALL_PERMISSION_ACTIONS) {
    const curDec = decisionForLevel(current.level, current.custom, action);
    const nextDec = decisionForLevel(next.level, next.custom, action);
    if (DECISION_RANK[nextDec] > DECISION_RANK[curDec]) {
      throw new StudioError('POLICY_WIDEN_FORBIDDEN', `运行中仅允许降权或维持当前权限，不能将「${PERMISSION_ACTION_LABELS[action]}」放宽为 ${nextDec}。`);
    }
  }
  return next;
}
