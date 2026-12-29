import { defaultsToPayg } from './types.ts';
import { installSessionBoard, sharedNote, sharedReference } from './session-board.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { MemberControls, enabled as seatEnabled } from './member-control.ts';
import type { SeatState } from './member-control.ts';
import { supervisionEvidence } from './supervision.ts';
import { plainAnswer as isPlainReply, readonlyKey, reusable } from './readonly-reply.ts';
import type { HeldReply } from './readonly-reply.ts';
import type { TextGrant } from './text-channel.ts';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readdirSync, existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { iterationPathAllowed } from './self-iteration.ts';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { effectiveCliToolMode, providerQuota } from './external.ts';
import { createCloudRun, Studio } from './studio.ts';
import type { CloudRun, MeteredModelResponse } from './studio.ts';
import { intBetween, isExternalProvider, isHarnessProvider, pauseKindForError, requiredText, StudioError } from './types.ts';
import type { AccountBinding, BudgetTier, CheckMode, CustomPermissionPolicy, DeliverableTestEvidence, DeliverableVersion, ExecutionMode, ExternalProvider, Member, PauseKind, PermissionAction, PermissionLevel, PolicyDecision, Provider, ProviderQuota, RunOptions, RunWorktree, SelfVerifyStatus, StepOperation, ToolMode } from './types.ts';
import {
  applyFileDirectives,
  detectMissingWindowsCli,
  buildWorkspaceContext,
  RunWorkspaceReads,
  hasMalformedStudioDirectives,
  listDirectoryEntries,
  listWorkspaceFiles,
  parseFileDirectives,
  readWorkspaceFile,
  readWorkspaceSnippet,
  resolveHostPath,
  resolveSafeWorkspacePath,
  resolveWorkspaceGitExecutable,
  revertFileChangeOnDisk,
  revertFileChangesOnDisk,
  runWorkspaceCommand,
  runWorkspaceGit,
  runWorkspacePreflight,
  searchWorkspaceFiles,
  stripFileDirectives,
  workspaceProtocolFor,
  teamFileProtocol,
} from './workspace.ts';
import {
  buildHostEnvironmentSummary,
  extractUrlHost,
  runBrowserAction,
  runWebFetch,
  runWebSearch,
} from './harness-tools.ts';
import {
  assertDowngrade,
  classifyCommand,
  evaluatePermission,
  narrowPolicy,
  normalizePermissionLevel,
  normalizeToolMode,
  parseSafeVerifyStatusCommand,
  PERMISSION_ACTION_LABELS,
  PERMISSION_LEVEL_LABELS,
  sanitizeCustomPolicy,
} from './policy.ts';
import type { EffectivePolicy } from './policy.ts';
import {
  budgetProfile,
  estimateTokens,
  LoopGuard,
  normalizeBudgetTier,
  restoreTokenBudget,
  RunTokenBudget,
} from './budget.ts';
import type { TokenBudgetSnapshot } from './budget.ts';
import { canonicalEvidenceUrl, EvidenceStore, extractNativeSources, fileEvidenceKey, normalizeEvidenceQuery, publicWebCacheKey, summarizeEvidence } from './evidence.ts';
import type { EvidenceRow } from './evidence.ts';
import { dependencyOrder, detectCoordinationLinks, detectOwnedPathConflicts, dispatchCard, mergeAssignmentLinks, overlapExecution, overlapPairs, overlapProposalInstruction, overlapReplyInstruction, parseOverlapProposal, parseOverlapReply, parsePeerMessage, parseTaskPlan, pathInsideOwned, peerInstruction, settleOverlap, taskPlanInstruction } from './coordination.ts';
import type { OverlapAgreement, OverlapProposal, OverlapReply } from './coordination.ts';
import type { PeerMessage, TaskPlan } from './coordination.ts';
import { approvalDirectoryFingerprint, captureGitTree, StepSnapshotStore, workspaceWriteGate } from './snapshots.ts';
import { inspectProjectProfile, ProjectRuleStore } from './project-profile.ts';
import { regressionChecks, regressionFailure, sceneCapture, screenshotScope, verifySceneImage } from './local-godot-proof.ts';
import { findGodotExecutable, godotCheckPlan, godotLoadCheckScript, godotOutputProblems, godotSideEffectGuard, isGodotFile, readGodotProject } from './godot.ts';
import { formatMemoryContext, MemoryStore, readMemoryCommand } from './memory.ts';
import { initializeSessionContext, sessionHistory, shortSessionHistory } from './session-context.ts';
import { Skills } from './skills.ts';
import type { BrowserAgent } from './browser-agent.ts';
import { formatRuntimeContext, platformUpgradeReminder, platformVersion, requestsPlatformUpgrade } from './runtime-context.ts';
import { smartDifficulty, smartPick, smartTeam } from './smart-routing.ts';
import { describeStaffingPoolIssues, rankAccountModels, selectStaffingPool, staffingCandidateKey } from './model-recommendations.ts';
import { RunWorktrees } from './worktree.ts';
import type { NativeSessionCandidate } from './native-sessions.ts';
import {
  buildSimpleTextChanges,
  buildVoiceCorrectionPrompt,
  detectMeaningRiskChanges,
  localTranscriptCleanup,
  parseVoiceCorrectionModelReply,
  resolveVoiceCorrectionTarget,
} from './voice-correction.ts';
import type { VoiceCorrectionResult, VoiceCorrectionServiceInfo } from './voice-correction.ts';
import { initRunUsage, linkTaskCall, runUsage } from './run-usage.ts';
import { buildHandoffContext } from './handoff-context.ts';
import type { HandoffContext } from './handoff-context.ts';

type Event = { id: number; run_id: string; from_id: string | null; to_id: string | null; kind: string; text: string; time: string };
const LIVE_WORKTREE_LIMIT = 3000;

const DELIVERABLE_DIFF_LIMIT = 256 * 1024;
const DELIVERABLE_TRUNCATION = '\n[... truncated ...]\n';
const OMITTED_PROMPT_MIDDLE = '\n[…已压缩中间上下文，保留首尾…]\n';
const CODE_FILE = /\.(?:[cm]?[jt]sx?|py|rb|go|rs|java|kt|cs|c|cpp|h|swift|php|sh|ps1|vue|svelte|html|css|sql|gd|tscn|tres|godot)$/i;
const TEST_FILE = /\.test\.(?:[cm]?js|ts)$/i;
// A writer giving up because it believes it cannot change files: read-only, no edit/write interface, or "could not
// finish". Seen from real Codex and Antigravity runs in platform mode, where MESH writes the files for them.
export const platformWriteSurrender = /(只读|read[- ]?only|无法(?:修改|写入|编辑|落盘|改动)|未能(?:完成|修改|写入)|(?:没有|缺少|无).{0,24}(?:编辑|写入|修改|落盘|命令执行).{0,12}(?:接口|工具|权限|能力)|cannot (?:edit|write|modify)|no (?:file[- ])?(?:edit|write)(?:ing)? (?:tool|access|permission))/i;
const TEST_DIRECTORIES = ['test', 'tests', '__tests__'];
const SKIP_TEST_DIR = new Set(['node_modules', '.mesh-worktrees', '.git']);

function directReadOnlyRequested(task: string) {
  if (/(?:不要|禁止)(?:修改|改动|写入)(?:任何)?(?:代码|源码)|(?:会有|会产生)(?:什么|哪些)影响[?？]?\s*$/.test(task)) return true;
  return /仅(?:做)?只读|只做(?:检查|审查|分析)|(?:不要|禁止)(?:修改|改动|写入)(?:任何)?文件|\b(?:read[- ]only (?:check|review|inspection)|keep (?:it|the workspace) read[- ]only|(?:do not|don't) (?:change|edit|write|modify) (?:any files|files|the (?:code|workspace)))\b/i.test(task);
}

// The target can come before the verb in Chinese, e.g. "在 main.gd 里把速度改为 2".
function locatedEditTarget(command: string) {
  const match = /^(?:只|仅)?在\s*[\x60'"]?([\w./-]+\.[a-z][a-z\d]{0,9})[\x60'"]?\s*(?:里面|里|中|内)\s*(?:(?:把|将).{1,100}(?:改成|改为|替换为|换成|改一下)|(?:修复|修改|新增|添加|删除|写入|更改|实现)(?!方案|建议|思路|计划))/i.exec(command);
  return match ? normalizeRelPath(match[1]) : null;
}

// An unsolicited claim must be checked, but it must never itself trigger a request to write.
function claimsFileEdit(answer: string) {
  return /^(?:(?:我|我们)?(?:已经|已)(?:成功)?(?:修改|修复|改写|编辑|更新|创建|写入|删除)(?:了)?|(?:I|we) (?:have )?(?:modified|fixed|edited|updated|created|deleted|wrote)\s+)[ \t\x60'"*]*[\w./-]+\.[a-z][a-z\d]{0,9}\b/im.test(answer.trim());
}

export function directWriteRequested(task: string) {
  if (directReadOnlyRequested(task)) return false;
  const clauses = task.split(/[。\n]|[；;](?!\s*(?:改成|改为|替换为|换成))|\band\s+(?=(?:fix|edit|patch|modify|implement|update)\b)|(?:再|然后|就)(?=修复|修改|改动|添加|实现)/i);
  return clauses.some(clause => {
    const command = clause.trim().replace(/^(?:(?:[-*]|\d+[.)])\s+)?(?:(?:please|can you|could you)\s+|请(?:帮我|帮忙)?\s*|帮(?:我|忙)\s*)?/i, '');
    if (locatedEditTarget(command)) return true;
    return /^(?:(?:fix|edit|patch|modify|implement|refactor)\s+|(?:add|change|update|create|delete|write|remove|replace)\b[^。\n]{0,100}(?:\b(?:files?|code|tests?|function|module|repository)\b|\.[a-z\d]{1,10}\b))/i.test(command)
      || /^(?:仅|只|直接)?(?:编辑|修正|修复|修改|改动|改写|重构|实现|直接改)(?!方案|建议|思路|意见|计划)|^(?:把|将).{1,90}(?:改成|改为|改一下|替换为|换成)|^(?:新增|添加|删除|更新|创建|写入).{0,70}(?:文件|源码|代码|函数|模块|测试|\.[a-z\d]{1,10}\b)/i.test(command)
      // Colloquial: "改 math.js 为加法", "改一下 player.gd", "math.js 改成加法".
      || /^改(?:一下|下)?\s*[\x60'"]?[\w./-]+\.[a-z\d]{1,10}\b|^[\x60'"]?[\w./-]+\.[a-z\d]{1,10}[\x60'"]?\s*(?:改成|改为|替换为|换成)/i.test(command);
  });
}

function directTargets(task: string) {
  return [...task.matchAll(/(?:^|[\s\x60'"(（,，;；、：\p{Script=Han}])((?:\.?\.?\/)?[\w./-]+\.[a-z\d]{1,10})(?=$|\.(?:\s|$)|[\s\x60'"),，。;；:：、\p{Script=Han}])/giu)]
    .map(match => normalizeRelPath(match[1]));
}

// Only bind paths that are direct objects of an edit. Examples, references and test commands can name other files.
function explicitEditTargets(task: string) {
  const command = task.trim().replace(/^(?:(?:please|can you|could you)\s+|请(?:帮我|帮忙)?\s*|帮(?:我|忙)\s*)/i, '');
  const located = locatedEditTarget(command);
  if (located) return [located];
  const prefix = /^(?:(?:fix|edit|patch|modify|refactor|change|update|create|delete|write|remove|replace)\s+(?:the file\s+)?|(?:仅|只|直接)?(?:编辑|修正|修复|修改|改动|改写|重构|改一下|改|更新|删除|创建|写入|把|将)\s*)/i.exec(command);
  if (!prefix) return [];
  const paths: string[] = [];
  let rest = command.slice(prefix[0].length);
  for (;;) {
    const file = /^[\x60'"]?([\w./-]+\.[a-z][a-z\d]{0,9})[\x60'"]?(?=$|\.(?:\s|$)|[\s,，。;；:：、\p{Script=Han}])/iu.exec(rest);
    if (!file) break;
    paths.push(normalizeRelPath(file[1]));
    const next = /^\s*(?:[,，、]|and\s+|和|与|及)\s*/i.exec(rest.slice(file[0].length));
    if (!next) break;
    rest = rest.slice(file[0].length + next[0].length);
  }
  return paths;
}

export function verifiedDirectNoop(task: string, answer: string, inspected: ReadonlySet<string>) {
  if (!inspected.size) return false;
  const targets = directTargets(task);
  // Without a named target there is nothing to verify against; reading any unrelated file must not waive the write.
  if (!targets.length) return false;
  return targets.every(path => inspected.has(path))
    && /^(?:已核实|经核实|经检查|已核对|已确认|已验证|(?:I )?(?:verified|checked|inspected|confirmed)\b).{1,160}(?:无需(?:修改|改动)|不需要(?:修改|改动)|已满足|no (?:changes?|edits?|modifications?) (?:are )?needed|already satisf)/im.test(answer.trim());
}

function requestsWrittenReply(task: string) {
  // Only for explicit file-content deliverables. Normal writes keep the one-call path.
  if (/(?:不要|不用|无需|不必|禁止|别|请勿).{0,14}(?:贴|列出|给出|返回|附|展示|输出|回复)|\b(?:do not|don't|never|without|no need to)\s+(?:return|show|include|paste|provide|print)/iu.test(task)) return false;
  return /\b(?:return|show|include|paste|provide|print)\s+(?:the\s+)?(?:(?:changed|updated|modified|complete|full|final|entire|file)\s+){1,4}(?:files?|code|contents?|source)\b/i.test(task)
    || /(?:贴出|列出|给出|返回|附上|展示|输出)(?:修改后|改后|更新后|完整|最终|文件|的|全部|所有){0,5}(?:内容|全文|代码|源码|文件)/u.test(task);
}

function needsDirectWrite(task: string, answer: string) {
  if (directWriteRequested(task)) return true;
  // A read-only explanation is not evidence of a failed write request.
  return !directReadOnlyRequested(task) && platformWriteSurrender.test(answer)
    && /(?:修复|修改|改写|改为|改成|换成|替换|写入|实现|新增|创建|删除|\b(?:fix|modify|edit|write|replace|implement|create|delete)\b)/i.test(task);
}

function keepPromptEnds(text: string, limit: number) {
  if (text.length <= limit) return text;
  if (limit < OMITTED_PROMPT_MIDDLE.length + 2) return '';
  const available = limit - OMITTED_PROMPT_MIDDLE.length;
  const head = Math.ceil(available / 2);
  return text.slice(0, head) + OMITTED_PROMPT_MIDDLE + text.slice(-(available - head));
}

function assertTaskPromptFits(text: string, limit: number) {
  if (text.length > limit) throw new StudioError('PROMPT_TOO_LONG',
    '本次输入 ' + text.length.toLocaleString('zh-CN') + '，当前上下文最多容纳 ' + Math.max(0, limit).toLocaleString('zh-CN') + ' 个任务字符。请精简说明、提高预算档位或将详细需求写入项目文件后引用。');
}

function discoverTestPaths(workDir: string) {
  // Node counts an empty file as a passing subtest. Ignore only entirely inert
  // files; scripts that use top-level assertions are valid tests too.
  const hasSource = (path: string) => {
    let source: string;
    try { source = readFileSync(join(workDir, path), 'utf8'); }
    catch { return true; } // let the test runner report unreadable files
    const trivia = /(?:^#![^\r\n]*|\s+|\/\/[^\r\n\u2028\u2029]*|\/\*[\s\S]*?\*\/)/y;
    while (trivia.test(source)) if (trivia.lastIndex === source.length) return false;
    return source.length > 0;
  };
  const mainSuite = 'test/studio.test.ts';
  const root = readdirSync(workDir, { withFileTypes: true });
  const directories = root.filter(entry => entry.isDirectory() && TEST_DIRECTORIES.includes(entry.name));
  if (directories.some(entry => entry.name === 'test')
      && lstatSync(join(workDir, mainSuite), { throwIfNoEntry: false })?.isFile() && hasSource(mainSuite)) return [mainSuite];
  const paths = root.filter(entry => entry.isFile() && TEST_FILE.test(entry.name))
    .map(entry => entry.name.startsWith('-') ? './' + entry.name : entry.name);
  const pending = directories.map(entry => entry.name);
  while (pending.length) {
    const dir = pending.pop()!;
    for (const entry of readdirSync(join(workDir, dir), { withFileTypes: true })) {
      const path = dir + '/' + entry.name;
      if (entry.isDirectory() && !SKIP_TEST_DIR.has(entry.name.toLowerCase())) pending.push(path);
      if (entry.isFile() && TEST_FILE.test(entry.name)) paths.push('./' + path);
    }
  }
  return paths.filter(hasSource).sort();
}

type QuotaResetCandidate = { provider: string; model: string; resetAt: string | null };
function pickCanonicalQuotaReset(candidates: QuotaResetCandidate[]): QuotaResetCandidate | null {
  if (!candidates.length) return null;
  let best: QuotaResetCandidate | null = null;
  let bestMs = Number.POSITIVE_INFINITY;
  for (const item of candidates) {
    if (item.resetAt) {
      const ms = Date.parse(item.resetAt);
      if (Number.isFinite(ms)) {
        if (ms < bestMs) { bestMs = ms; best = item; }
      } else if (!best) {
        best = item;
      }
    }
  }
  return best ?? candidates[0];
}

function normalizeTestPathList(paths: string[]): string[] {
  return [...new Set(paths.map(p => p.trim().replace(/\\/g, '/').replace(/^\.\//, '')).filter(Boolean))].sort();
}

function trustedTestInvocation(command: string, workDir: string, expected: string[]): { paths: string[]; args: string[] } | null {
  let normalized = command.trim();
  const ps = /^&\s*(?:'([^']+)'|"([^"]+)"|(\S+))\s+([^\r\n]+)$/.exec(normalized);
  if (ps) {
    const exe = ps[1] ?? ps[2] ?? ps[3];
    try {
      if (realpathSync(exe).toLowerCase() !== realpathSync(process.execPath).toLowerCase()) return null;
    } catch { return null; }
    normalized = 'node ' + ps[4];
  }
  if (/^node\s+(?:\.\/)?test\/verify-all\.mjs(?:\s+--fast)?$/i.test(normalized) && sameTestPathSet(expected, ['test/studio.test.ts'])) {
    try {
      const script = resolveSafeWorkspacePath(workDir, 'test/verify-all.mjs').absPath;
      const installed = new URL('../test/verify-all.mjs', import.meta.url);
      if (lstatSync(script).isFile() && readFileSync(script).equals(readFileSync(installed))) {
        return { paths: ['test/studio.test.ts'], args: ['test/verify-all.mjs', '--fast'] };
      }
    } catch { /* No bundled verifier to compare with. */ }
    return null;
  }
  const direct = /^node(?:\.exe)?\s+((?:(?:--no-warnings|--experimental-strip-types)\s+)*)--test\s+([a-z0-9_./\\ -]+)$/i.exec(normalized);
  if (!direct) return null;
  const extraFlags = direct[1].trim() ? direct[1].trim().split(/\s+/) : [];
  const paths = direct[2].trim().split(/\s+/);
  if (paths.some(path => path.startsWith('-')) || !sameTestPathSet(paths, expected)) return null;
  return { paths, args: [...extraFlags, '--test', ...paths] };
}

function parseNodeTestExecuted(output: string): { executed: boolean; failed: boolean } {
  // Nested runs may print earlier summaries. Read a single final TAP/spec
  // summary, never a mix of counters from unrelated runs.
  const headers = [...output.matchAll(/^[ℹ#]\s+tests\s+\d+\s*$/gm)];
  if (headers.length) {
    const summary = output.slice(headers.at(-1)!.index);
    const count = (label: string) => {
      const m = summary.match(new RegExp('^[ℹ#]\\s+' + label + '\\s+(\\d+)\\s*$', 'm'));
      return m ? Number(m[1]) : null;
    };
    const tests = count('tests');
    const failed = ['fail', 'cancelled', 'skipped', 'todo'].some(label => count(label) !== 0);
    return { executed: tests !== null && tests > 0 && count('pass') === tests, failed };
  }
  const verifyMatch = output.match(/studio-test\s*·\s*tests=(\d+)\s+pass=(\d+)\s+fail=(\d+)\s+cancelled=(\d+)\s+skipped=(\d+)\s+todo=(\d+)/);
  if (verifyMatch) {
    const vTests = Number(verifyMatch[1]);
    const vPass = Number(verifyMatch[2]);
    const vFail = Number(verifyMatch[3]);
    const vCancelled = Number(verifyMatch[4]);
    const vSkipped = Number(verifyMatch[5]);
    const vTodo = Number(verifyMatch[6]);
    return { executed: vTests > 0 && vPass === vTests, failed: vFail + vCancelled + vSkipped + vTodo > 0 };
  }
  return { executed: false, failed: false };
}

function sameTestPathSet(actual: string[], expected: string[]): boolean {
  const a = normalizeTestPathList(actual);
  const e = normalizeTestPathList(expected);
  return a.length > 0 && a.length === e.length && a.every((item, idx) => item === e[idx]);
}

function normalizeRelPath(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

function pathCoversTarget(owner: string, target: string): boolean {
  const o = normalizeRelPath(owner);
  const t = normalizeRelPath(target);
  return Boolean(o && t) && (t === o || t.startsWith(o + '/'));
}

function deliverableGit(cwd: string, args: string[], maxBuffer = DELIVERABLE_DIFF_LIMIT) {
  return new Promise<{ output: string; ok: boolean; truncated: boolean }>(done => {
    execFile(resolveWorkspaceGitExecutable(), args, {
      cwd, maxBuffer, timeout: 15_000, windowsHide: true,
    }, (error, stdout) => done({ output: stdout, ok: !error, truncated: error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }));
  });
}

// Non-Git snapshots retain the starting bytes and a hash of the resulting file.
function snapshotFilePatch(path: string, before: Buffer | null, after: Buffer | null) {
  const label = (prefix: string) => /[\t\r\n"\\]/.test(path) ? JSON.stringify(prefix + path) : prefix + path;
  const a = before === null ? '/dev/null' : label('a/');
  const b = after === null ? '/dev/null' : label('b/');
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  function textLines(bytes: Buffer | null) {
    if (!bytes?.length) return { lines: [], missingNewline: false };
    if (bytes.includes(0)) throw new Error('binary');
    const text = decoder.decode(bytes);
    const missingNewline = !text.endsWith('\n');
    return { lines: (missingNewline ? text : text.slice(0, -1)).split('\n'), missingNewline };
  }
  let oldFile, newFile;
  try {
    oldFile = textLines(before);
    newFile = textLines(after);
  } catch {
    return `Binary files ${a} and ${b} differ\n`;
  }
  const hunk = (file: ReturnType<typeof textLines>, prefix: string) =>
    file.lines.map(line => prefix + line + '\n').join('') + (file.missingNewline ? '\\ No newline at end of file\n' : '');
  const oldCount = oldFile.lines.length;
  const newCount = newFile.lines.length;
  const header = `diff --git ${label('a/')} ${label('b/')}\n`;
  const mode = before === null ? 'new file mode 100644\n' : after === null ? 'deleted file mode 100644\n' : '';
  if (!oldCount && !newCount) return header + mode;
  return header + mode + `--- ${a}\n+++ ${b}\n@@ -${oldCount ? 1 : 0},${oldCount} +${newCount ? 1 : 0},${newCount} @@\n`
    + hunk(oldFile, '-') + hunk(newFile, '+');
}
type StepOptions = {
  delegatedPaths?: string[];
  hasFailoverCandidate?: boolean;
  extraOwnedPaths?: string[];
  deltaInput?: string;
  isolated?: { dir: string; ownedPaths: string[] };
  readOnly?: boolean;
  strictOwnedPaths?: boolean;
  trustedProtocol?: string;
  platformFileReply?: boolean;
  dependencies?: string[];
};

type RunIssue = {
  kind: 'review' | 'node' | 'edge' | 'run';
  label: string;
  reason: string;
  targetId: string | null;
  eventId?: number;
  fromMemberId?: string;
  toMemberId?: string;
};
type ApprovalWaiter = {
  resolve: (decision: 'APPROVED_ONCE' | 'DENIED') => void;
  reject: (error: Error) => void;
  decisionFor: (policy: EffectivePolicy) => PolicyDecision;
};

type AreaCheckpoint = {
  leadId: string;
  ownerId: string | null;
  scope: string | null;
  taskPlan?: TaskPlan | null;
  workerResults: Record<string, { memberId: string; answer: string }>;
  peerExchanges?: Record<string, { memberId: string; fromMemberId: string; answer: string; message?: PeerMessage; reply?: PeerMessage; messageId?: string; replyId?: string; time?: string }>;
  workerSkipped: Record<string, string>;
  report: string | null;
  skipped?: boolean;
};

type QuotaBlockInfo = {
  resetAt: string | null;
  reason: string;
  since: string;
};

type ReviewVerdict = { decision: string; notes: string; canRevise: boolean; reworkTaskKeys?: string[] };
type StaffingRequest = {
  memberName: string;
  memberFunction: string;
  reason: string;
  leaderId: string;
};
type DifficultyAssessment = {
  difficulty: 'simple' | 'moderate' | 'complex';
  reason: string;
  restedMemberIds: string[];
  staffingRequests: StaffingRequest[];
};
type ReworkRoundState = {
  revisionStarted?: boolean;
  reworkReports?: Record<string, string>;
  workerRevisions?: Record<string, string>;
  revisedCandidate?: string | null;
  review?: ReviewVerdict | null;
};

const DEFAULT_MAX_REWORK_ROUNDS = 2;
const MINUTE_MS = 60_000;
const MAX_TIMEOUT_MS = 2_147_483_647;

function normalizeDeadline(options: RunOptions | undefined, startedAt: number): string | null {
  if (options?.deadlineAt != null) {
    const at = Date.parse(options.deadlineAt);
    if (!Number.isFinite(at) || at <= startedAt) {
      throw new StudioError('INVALID_INPUT', '截止时间必须是晚于当前时间的有效日期。');
    }
    return new Date(at).toISOString();
  }
  if (options?.deadlineMinutes == null) return null;
  const minutes = intBetween(options.deadlineMinutes, '截止闹钟时长（分钟）', 1, 1440);
  return new Date(startedAt + minutes * MINUTE_MS).toISOString();
}

type StopMode = 'pause' | 'stop' | 'deadline';

function normalizeMaxReworkRounds(raw: unknown): number | null {
  if (raw === null || raw === 'unlimited' || raw === -1) return null;
  if (raw === undefined || raw === '') return DEFAULT_MAX_REWORK_ROUNDS;
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_MAX_REWORK_ROUNDS;
  return Math.max(0, Math.min(999, Math.trunc(n)));
}

export type RunCheckpointState = {
  // A restriction only. The paid one-turn grant is never serialized.
  textOnly?: boolean;
  memberControls?: SeatState;
  heldReadonlyReply?: HeldReply;
  iterationBindings?: Record<string, AccountBinding>;
  directExecution?: boolean;
  directNoopTargets?: string[];
  godotProof?: { key: string; checks: DeliverableTestEvidence['checks']; image?: DeliverableTestEvidence['sceneImage']; regressions: number };
  teamFileScope?: NonNullable<RunOptions['teamFileScope']>;
  pendingSteers?: Array<{ id: string; text: string }>;
  appliedSteers?: Array<{ id: string; text: string }>;
  steerReview?: { round: number; candidate: string; needsExecution?: boolean };
  version: 1;
  deadlineAt?: string | null;
  combinedPrompt: string;
  revision: string;
  dialogueHistory?: string;
  usedOnlyMock: boolean;
  plan: string | null;
  taskPlan?: TaskPlan | null;
  areas: Record<string, AreaCheckpoint>;
  missing: string[];
  candidate: string | null;
  review1: ReviewVerdict | null;
  lastReview?: ReviewVerdict | null;
  revisionStarted: boolean;
  reworkReports?: Record<string, string>;
  revisedCandidate: string | null;
  maxReworkRounds?: number | null;
  reworkRound?: number;
  reworkRounds?: Record<string, ReworkRoundState>;
  budgetTotal: number | null;
  budgetSpent: number;
  budgetProviders?: ExternalProvider[];
  quotaBlockedProviders: Record<string, QuotaBlockInfo>;
  activeSlots?: Record<string, 'primary' | 'backup'>;
  activeBackupAccountIds?: Record<string, string>;
  activeSlotTasks?: Record<string, string>;
  activeBackupBindings?: Record<string, AccountBinding>;
  untrustedTrigger?: boolean;
  disallowPayg?: boolean;
  accountBlocks?: Record<string, { resetAt: string | null; reason: string }>;
  permissionLevel?: PermissionLevel;
  customPolicy?: CustomPermissionPolicy | null;
  budgetTier?: BudgetTier;
  tokenBudget?: TokenBudgetSnapshot;
  replayedFromRunId?: string | null;
  requestedToolMode?: ToolMode;
  executionMode?: ExecutionMode;
  smartPlan?: { team: boolean; workers: string[]; picks: Record<string, AccountBinding>; summary: string };
  checkMode?: CheckMode;
  reviewerAtStart?: string | null;
  serialEngineeringFallback?: boolean;
  overlapAgreements?: OverlapAgreement[];
  pendingOverlap?: { signature: string; proposal: OverlapProposal };
  crossFamilyChallenge?: string;
  integratedReport?: string;
  integratedTree?: string | null;
  nativeSessions?: Record<string, {
    provider: string;
    accountId: string | null;
    modelId: string;
    sessionId: string;
    workDir: string | null;
    cumulativeUsage?: { input: number; output: number; cached: number } | null;
    usageVersion?: 2;
  }>;
  sessionReplies?: Record<string, string>;
  sessionTargetMemberId?: string;
  sessionRecipients?: string[];
  sessionTargetBinding?: AccountBinding | null;
  sessionDevelopment?: Record<string, AccountBinding>;
  sharedRevision?: string;
  verifiedSnapshots?: Array<{
    proofVersion?: 3;
    workspaceFingerprint?: string;
    treeHash: string;
    command: string;
    testPaths: string[];
    exitCode: number;
    timedOut: boolean;
    durationMs: number;
    output: string;
    testsExecuted: boolean;
    recordedAt: string;
  }>;
  allowNativeSubagents?: boolean;
  allowHostWide?: boolean;
  requirePlanApproval?: boolean;
  planApproved?: boolean;
  difficultyAssessment?: DifficultyAssessment;
  staffingDecision?: 'pending' | 'approved' | 'rejected' | 'applied';
  // Why the creator's auto-staffing pool could not supply a model (shown on the approval card); null when fine.
  staffingPoolIssue?: string | null;
  addedMemberIds?: string[];
  unattended?: boolean;
  autoResumeCount?: number;
  automaticRecoveries?: Record<string, 'retry' | 'account' | 'member' | 'resume'>;
  modelToolModes?: Record<string, { modelId: string; provider: Provider; toolMode: ToolMode }>;
  pendingRevertSnapshot?: PendingRevertSnapshot | null;
};

type PendingRevertSnapshot = {
  snapshotId: string;
  outside: string[];
  reason: string;
  recordedAt: string;
};

export type CheckpointRow = {
  run_id: string;
  project_id: string;
  phase: string;
  state_json: string;
  pause_kind: string | null;
  blocked_provider: string | null;
  blocked_model: string | null;
  blocked_member_id: string | null;
  blocked_task: string | null;
  reset_at: string | null;
  updated_at: string;
};

export type HandoffRow = {
  id: string;
  run_id: string;
  project_id: string;
  task_key: string;
  task_label: string;
  from_member_id: string;
  from_provider: string;
  to_member_id: string | null;
  to_provider: string | null;
  reason_code: string;
  reason_text: string;
  reset_at: string | null;
  status: string;
  created_at: string;
  resolved_at: string | null;
};

export type QuotaChecker = (provider: ExternalProvider, options?: { refresh?: boolean; model?: string }) => Promise<ProviderQuota>;

export type WorkflowOptions = {
  faultReports?: import('./fault-reports.ts').FaultReports;
  teamLease?: (taskId: string) => boolean;
  maxConcurrency?: number;
  quotaChecker?: QuotaChecker;
  webTools?: { search: typeof runWebSearch; fetch: typeof runWebFetch };
  autoResumeDelayMs?: number;
  selfVerifyTimeoutMs?: number;
  browserAgent?: BrowserAgent;
  // Godot for delivery checks: a path, a launcher ({ file, args } run before Godot's own arguments), null for
  // "not installed", or undefined to search this computer.
  godotExecutable?: string | { file: string; args: string[] } | null;
};

class DispatchStopped extends Error {
  constructor() {
    super('派发已停止');
    this.name = 'DispatchStopped';
  }
}

class PauseStop extends Error {
  readonly member: Member;
  readonly task: string;
  readonly taskKey?: string;
  readonly pauseKind: PauseKind;
  readonly provider: string | null;
  readonly model: string | null;
  readonly resetAt: string | null;
  readonly reason: string;

  constructor(options: {
    member: Member;
    task: string;
    taskKey?: string;
    pauseKind: PauseKind;
    provider?: string | null;
    model?: string | null;
    resetAt?: string | null;
    reason: string;
  }) {
    super(options.task + '：' + options.reason);
    this.name = 'PauseStop';
    this.member = options.member;
    this.task = options.task;
    this.taskKey = options.taskKey;
    this.pauseKind = options.pauseKind;
    this.provider = options.provider ?? null;
    this.model = options.model ?? null;
    this.resetAt = options.resetAt ?? null;
    this.reason = options.reason;
  }
}

class BoundedScheduler {
  private readonly limit: number;
  private active = 0;
  private stopped = false;
  private readonly waiters: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];

  constructor(limit: number) {
    this.limit = Math.max(1, limit);
  }

  get isStopped() {
    return this.stopped;
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    while (this.waiters.length) {
      this.waiters.shift()!.reject(new DispatchStopped());
    }
  }

  private async acquire() {
    if (this.stopped) throw new DispatchStopped();
    if (this.active >= this.limit) {
      await new Promise<void>((resolve, reject) => {
        if (this.stopped) return reject(new DispatchStopped());
        this.waiters.push({ resolve, reject });
      });
    } else this.active++;
    if (this.stopped) throw new DispatchStopped();
  }

  private release() {
    const waiter = !this.stopped && this.waiters.shift();
    if (waiter) waiter.resolve(); // Direct slot transfer avoids double grants.
    else this.active--;
  }

  // Release capacity while a seat is held for a user decision.
  async park(signal: Promise<void>) {
    this.release();
    try {
      await signal;
      await this.acquire();
    } catch (error) {
      this.active++; // Balance the finally in run() after a global stop.
      throw error;
    }
  }

  async run<T>(work: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      if (this.stopped) throw new DispatchStopped();
      return await work();
    } finally {
      this.release();
    }
  }
}

function emptyCheckpointState(combinedPrompt: string, revision: string): RunCheckpointState {
  return {
    version: 1,
    combinedPrompt,
    revision,
    usedOnlyMock: true,
    plan: null,
    areas: {},
    missing: [],
    candidate: null,
    review1: null,
    revisionStarted: false,
    revisedCandidate: null,
    budgetTotal: null,
    budgetSpent: 0,
    quotaBlockedProviders: {},
  };
}

function parseCheckpointState(raw: string | null | undefined, fallbackPrompt: string): RunCheckpointState {
  if (!raw) return emptyCheckpointState(fallbackPrompt, '');
  try {
    const parsed = JSON.parse(raw) as Partial<RunCheckpointState>;
    if (parsed.tokenBudget) parsed.tokenBudget = restoreTokenBudget(parsed.tokenBudget);
    return {
      ...emptyCheckpointState(fallbackPrompt, ''),
      ...parsed,
      combinedPrompt: parsed.combinedPrompt && !fallbackPrompt.startsWith(parsed.combinedPrompt) ? parsed.combinedPrompt : fallbackPrompt,
      areas: parsed.areas && typeof parsed.areas === 'object' ? parsed.areas : {},
      missing: Array.isArray(parsed.missing) ? parsed.missing : [],
      quotaBlockedProviders: parsed.quotaBlockedProviders && typeof parsed.quotaBlockedProviders === 'object'
        ? parsed.quotaBlockedProviders : {},
    };
  } catch {
    return emptyCheckpointState(fallbackPrompt, '');
  }
}

function parseDifficultyAssessment(answer: string, general: Member, leaders: Member[], workers: Member[]): DifficultyAssessment | undefined {
  const blocks = [...answer.matchAll(/^ {0,3}\x60{3}(?:json)?[ \t]*\r?\n([\s\S]*?)^ {0,3}\x60{3}[ \t]*(?=\r?$)/gim)];
  for (const candidate of [answer, ...blocks.reverse().map(match => match[1])]) {
    try {
      const data = JSON.parse(candidate);
      const assessment = data?.difficultyAssessment ?? data;
      const difficulty = assessment?.difficulty;
      if (!['simple', 'moderate', 'complex'].includes(difficulty)) continue;
      const available = new Set([...leaders, ...workers].map(member => member.id));
      available.delete(general.id);
      const rested = new Set<string>(Array.isArray(assessment.restedMemberIds)
        ? assessment.restedMemberIds.filter((id: string) => available.has(id)) : []);
      for (const worker of workers) {
        if (worker.leaderId && rested.has(worker.leaderId)) rested.add(worker.id);
      }
      const leadIds = new Set([general.id, ...leaders.filter(member => !rested.has(member.id)).map(member => member.id)]);
      const clean = (value: unknown, limit: number) => typeof value === 'string' ? value.trim().slice(0, limit) : '';
      const staffingRequests: StaffingRequest[] = [];
      if ((difficulty === 'complex' || difficulty === 'moderate') && Array.isArray(assessment.staffingRequests)) {
        for (const request of assessment.staffingRequests.slice(0, 3)) {
          const memberName = clean(request?.memberName, 80);
          const memberFunction = clean(request?.memberFunction, 120);
          const reason = clean(request?.reason, 300);
          if (!memberName || !memberFunction || !reason || staffingRequests.some(item => item.memberName === memberName)) continue;
          staffingRequests.push({ memberName, memberFunction, reason, leaderId: leadIds.has(request.leaderId) ? request.leaderId : general.id });
        }
      }
      return { difficulty, reason: clean(assessment.reason, 500), restedMemberIds: [...rested], staffingRequests };
    } catch {}
  }
}

function activeRunMembers(members: Member[], state: RunCheckpointState) {
  const rested = new Set(state.difficultyAssessment?.restedMemberIds);
  return members.filter(member => !rested.has(member.id) && !rested.has(member.leaderId ?? ''));
}


function decodeGitQuotedPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!(trimmed.startsWith('"') && trimmed.endsWith('"'))) {
    return trimmed.replace(/^[ab]\//, '');
  }
  const inner = trimmed.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === '\\' && i + 1 < inner.length) {
      const oct = inner.slice(i + 1, i + 4);
      if (/^[0-7]{3}$/.test(oct)) {
        bytes.push(parseInt(oct, 8));
        i += 3;
        continue;
      }
      const next = inner[i + 1];
      const map: Record<string, number> = { n: 10, r: 13, t: 9, b: 8, f: 12, '"': 34, '\\': 92 };
      if (next in map) {
        bytes.push(map[next]);
        i += 1;
        continue;
      }
    }
    const ch = Buffer.from(inner[i], 'utf8');
    for (const b of ch) bytes.push(b);
  }
  return Buffer.from(bytes).toString('utf8').replace(/^[ab]\//, '');
}

function parseGitDiffPath(section: string): string {
  const firstLine = section.split(/\r?\n/, 1)[0] || '';
  const quoted = firstLine.match(/^diff --git ("(?:[^"\\]|\\.)+") ("(?:[^"\\]|\\.)+")$/);
  if (quoted) return decodeGitQuotedPath(quoted[2]) || decodeGitQuotedPath(quoted[1]);
  const plain = firstLine.match(/^diff --git a\/(.+?) b\/(.+?)$/);
  if (plain) return plain[2] || plain[1];
  const plus = section.match(/^\+\+\+ (.+)$/m)?.[1];
  if (plus && plus !== '/dev/null') return decodeGitQuotedPath(plus);
  const minus = section.match(/^--- (.+)$/m)?.[1];
  if (minus && minus !== '/dev/null') return decodeGitQuotedPath(minus);
  return 'unknown';
}

export function formatDiffForReview(
  diffText: string,
  changedFilesOrMax?: Array<string | { path: string; status?: string }> | number,
  maxCharsArg = 14_000,
): string {
  const maxChars = typeof changedFilesOrMax === 'number' ? changedFilesOrMax : maxCharsArg;
  const changedFiles = Array.isArray(changedFilesOrMax) ? changedFilesOrMax : undefined;
  const raw = String(diffText || '').trim();
  const normalizedChanged = (changedFiles ?? [])
    .map(item => typeof item === 'string' ? item : item?.path)
    .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
    .map(p => p.replace(/\\/g, '/'));
  if (!raw && !normalizedChanged.length) return '无文件补丁。';

  const sections = raw
    ? raw.split(/(?=^diff --git )/m).map(part => part.trim()).filter(Boolean)
    : [];

  const byPath = new Map<string, { path: string; adds: number; dels: number; section: string }>();
  for (const section of sections) {
    const path = parseGitDiffPath(section).replace(/\\/g, '/');
    let adds = 0;
    let dels = 0;
    for (const line of section.split(/\r?\n/)) {
      if (line.startsWith('+') && !line.startsWith('+++')) adds++;
      else if (line.startsWith('-') && !line.startsWith('---')) dels++;
    }
    byPath.set(path, { path, adds, dels, section });
  }

  const allPaths = [...new Set([...normalizedChanged, ...byPath.keys()])];
  const isTestPath = (p: string) => /(?:^|\/)test(?:s)?\/|__tests__\/|\.(?:test|spec)\.[^/]+$/i.test(p);
  const testFiles = allPaths.filter(isTestPath);
  const summaryLines = [
    `[变更文件全览（共 ${allPaths.length} 个文件）]`,
    ...allPaths.map(path => {
      const hit = byPath.get(path);
      return hit ? `- ${path} (+${hit.adds} / -${hit.dels})` : `- ${path} (补丁已截断/未展开)`;
    }),
    `[测试文件改动] ${testFiles.length ? testFiles.join('、') : '无（未改动测试文件）'}`,
  ];
  const headerBlock = summaryLines.join('\n');
  if (raw && headerBlock.length + raw.length + 2 <= maxChars && allPaths.every(p => byPath.has(p))) {
    return `${headerBlock}\n\n${raw}`;
  }

  const missingFromDiff = allPaths.filter(p => !byPath.has(p));
  const omittedPaths: string[] = [...missingFromDiff];
  const presentEntries = allPaths.map(p => byPath.get(p)).filter((x): x is NonNullable<typeof x> => Boolean(x));
  const omittedReserve = 240;
  const available = Math.max(400, maxChars - headerBlock.length - omittedReserve);
  const chunks: string[] = [];
  let used = 0;
  const perFileBudget = presentEntries.length ? Math.max(260, Math.floor(available / presentEntries.length)) : 0;

  for (const item of presentEntries) {
    const remaining = available - used;
    if (remaining < 180) {
      omittedPaths.push(item.path);
      continue;
    }
    const limit = Math.min(perFileBudget, remaining);
    let piece = item.section;
    if (piece.length > limit) {
      const head = Math.max(100, Math.floor(limit * 0.72));
      const tail = Math.max(50, limit - head - 48);
      piece = `${piece.slice(0, head)}\n...[${item.path} 中间省略 ${Math.max(0, piece.length - head - tail)} 字符]...\n${piece.slice(-tail)}`;
    }
    chunks.push(piece);
    used += piece.length + 2;
  }

  const omittedNote = omittedPaths.length
    ? `\n[未展开补丁的文件（共 ${omittedPaths.length} 个）] ${omittedPaths.join('、')}（批准前请核对相关测试回执或源码）`
    : '';
  return `${headerBlock}${omittedNote}${chunks.length ? '\n\n' + chunks.join('\n\n') : ''}`;
}

export class Workflow {
  private readonly faultReports?: WorkflowOptions['faultReports'];
  private readonly teamLease?: WorkflowOptions['teamLease'];
  readonly studio: Studio;
  readonly evidence: EvidenceStore;
  readonly snapshots: StepSnapshotStore;
  readonly rules: ProjectRuleStore;
  readonly memories: MemoryStore;
  readonly skills = new Skills();
  readonly worktrees: RunWorktrees;
  readonly maxConcurrency: number;
  private readonly quotaChecker: QuotaChecker;
  private readonly webTools: NonNullable<WorkflowOptions['webTools']>;
  private readonly autoResumeDelayMs?: number;
  private readonly selfVerifyTimeoutMs?: number;
  private readonly godotExecutable?: WorkflowOptions['godotExecutable'];
  private readonly browserAgent?: BrowserAgent;
  private readonly autoResumeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly restoringProjects = new Set<string>();
  private readonly activeRuns = new Map<string, {
    projectId: string;
    policy: EffectivePolicy;
    budget: RunTokenBudget;
    state: RunCheckpointState;
    abortController: AbortController;
    controls: MemberControls;
    pendingApprovals: Map<string, ApprovalWaiter>;
    stop: (mode?: StopMode) => void;
  }>();

  constructor(studio: Studio, options?: WorkflowOptions) {
    this.studio = studio;
    installSessionBoard(studio);
    this.faultReports = options?.faultReports;
    this.teamLease = options?.teamLease;
    this.maxConcurrency = intBetween(options?.maxConcurrency ?? 2, '并发上限', 1, 4);
    this.quotaChecker = options?.quotaChecker ?? providerQuota;
    this.webTools = options?.webTools ?? { search: runWebSearch, fetch: runWebFetch };
    this.autoResumeDelayMs = options?.autoResumeDelayMs;
    this.selfVerifyTimeoutMs = options?.selfVerifyTimeoutMs;
    this.godotExecutable = options?.godotExecutable;
    this.browserAgent = options?.browserAgent;
    const db = studio.store.db;
    this.memories = new MemoryStore(db);
    db.exec(`
      CREATE TABLE IF NOT EXISTS studio_runs (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), prompt TEXT NOT NULL,
        state TEXT NOT NULL, artifact TEXT, started TEXT NOT NULL
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS one_active_run ON studio_runs(project_id) WHERE state='RUNNING';
      CREATE TABLE IF NOT EXISTS studio_events (
        id INTEGER PRIMARY KEY, run_id TEXT NOT NULL REFERENCES studio_runs(id),
        from_id TEXT, to_id TEXT, kind TEXT NOT NULL, text TEXT NOT NULL, time TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS studio_memory_commands ON studio_events (run_id) WHERE kind='MEMORY_COMMAND';
      CREATE TABLE IF NOT EXISTS studio_checkpoints (
        run_id TEXT PRIMARY KEY REFERENCES studio_runs(id),
        project_id TEXT NOT NULL REFERENCES projects(id),
        phase TEXT NOT NULL,
        state_json TEXT NOT NULL,
        pause_kind TEXT,
        blocked_provider TEXT,
        blocked_model TEXT,
        blocked_member_id TEXT,
        blocked_task TEXT,
        reset_at TEXT,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS studio_project_native_sessions (
        project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
        provider TEXT NOT NULL, account_id TEXT, model_id TEXT NOT NULL, session_id TEXT NOT NULL,
        title TEXT NOT NULL, work_dir TEXT NOT NULL, linked_at TEXT NOT NULL,
        UNIQUE(provider, session_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS studio_member_native_sessions (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        member_id TEXT PRIMARY KEY REFERENCES members(id) ON DELETE CASCADE,
        provider TEXT NOT NULL, account_id TEXT, model_id TEXT NOT NULL, session_id TEXT NOT NULL,
        title TEXT NOT NULL, work_dir TEXT NOT NULL, linked_at TEXT NOT NULL,
        UNIQUE(provider, session_id)
      ) STRICT;
      INSERT OR IGNORE INTO studio_member_native_sessions
        SELECT project_id,member_id,provider,account_id,model_id,session_id,title,work_dir,linked_at FROM studio_project_native_sessions;
      CREATE TABLE IF NOT EXISTS studio_handoffs (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES studio_runs(id),
        project_id TEXT NOT NULL REFERENCES projects(id),
        task_key TEXT NOT NULL,
        task_label TEXT NOT NULL,
        from_member_id TEXT NOT NULL,
        from_provider TEXT NOT NULL,
        to_member_id TEXT,
        to_provider TEXT,
        reason_code TEXT NOT NULL,
        reason_text TEXT NOT NULL,
        reset_at TEXT,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        resolved_at TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS project_handoffs ON studio_handoffs (project_id, run_id);
      CREATE TABLE IF NOT EXISTS studio_member_notes (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        member_id TEXT NOT NULL,
        text TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (project_id, member_id) REFERENCES members(project_id, id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS project_member_notes ON studio_member_notes (project_id, member_id);
      CREATE TABLE IF NOT EXISTS studio_run_notes (
        id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES studio_runs(id) ON DELETE CASCADE,
        member_id TEXT NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS studio_file_changes (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        run_id TEXT NOT NULL REFERENCES studio_runs(id),
        member_id TEXT NOT NULL,
        member_name TEXT NOT NULL,
        rel_path TEXT NOT NULL,
        action TEXT NOT NULL CHECK (action IN ('CREATE','MODIFY','DELETE')),
        existed INTEGER NOT NULL,
        before_content TEXT,
        after_content TEXT,
        diff_text TEXT NOT NULL,
        reverted INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS project_file_changes ON studio_file_changes (project_id, run_id);
      CREATE TABLE IF NOT EXISTS studio_approvals (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        run_id TEXT NOT NULL REFERENCES studio_runs(id),
        member_id TEXT NOT NULL,
        member_name TEXT NOT NULL,
        action TEXT NOT NULL,
        target TEXT NOT NULL,
        scope_description TEXT NOT NULL,
        reason TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('PENDING','APPROVED_ONCE','DENIED','EXPIRED')),
        created_at TEXT NOT NULL,
        resolved_at TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS project_approvals ON studio_approvals (project_id, run_id, status);
      CREATE TABLE IF NOT EXISTS studio_tasks (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        run_id TEXT NOT NULL REFERENCES studio_runs(id),
        task_code TEXT NOT NULL,
        task_key TEXT NOT NULL,
        parent_task_code TEXT,
        from_member_id TEXT,
        to_member_id TEXT NOT NULL,
        label TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('SENT','RECEIVED','IN_PROGRESS','WAITING_APPROVAL','RETURNED','COMPLETED','FAILED','SKIPPED')),
        summary TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS project_tasks ON studio_tasks (project_id, run_id);
      CREATE TABLE IF NOT EXISTS studio_command_logs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        run_id TEXT NOT NULL REFERENCES studio_runs(id),
        member_id TEXT NOT NULL,
        member_name TEXT NOT NULL,
        command TEXT NOT NULL,
        exit_code INTEGER,
        summary TEXT NOT NULL,
        full_log TEXT NOT NULL,
        duration_ms INTEGER NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS project_command_logs ON studio_command_logs (project_id, run_id);
    `);

    initRunUsage(db);
    const taskColumns = new Set(db.prepare('PRAGMA table_info(studio_tasks)').all().map(column => column.name));
    if (!taskColumns.has('depends_on_json')) db.exec('ALTER TABLE studio_tasks ADD COLUMN depends_on_json TEXT');
    if (!taskColumns.has('claimed_at')) db.exec('ALTER TABLE studio_tasks ADD COLUMN claimed_at TEXT');
    initializeSessionContext(db);
    this.evidence = new EvidenceStore(studio.store);
    this.snapshots = new StepSnapshotStore(studio.store);
    this.worktrees = new RunWorktrees(studio.store);
    studio.store.initializeDeliverables();
    studio.store.initializeStepOperations();
    this.rules = new ProjectRuleStore(studio.store);
    const interrupted: Array<[string,string]> = [];
    studio.store.atomic(() => {
      for (const row of db.prepare("SELECT id,project_id FROM studio_runs WHERE state='RUNNING'").all()) {
        if(this.faultReports)interrupted.push([String(row.project_id),String(row.id)]);
        const rid = String(row.id);
        this.closeStaleRunTasks(rid, '运行因重启或进程中断而挂起，旧任务已自动收口');
        this.push(rid, null, null, 'ERROR', '上一次运行已中断。可以从检查点续跑，或重新提交提示词。');
      }
      db.exec("UPDATE studio_runs SET state='INTERRUPTED' WHERE state='RUNNING'");
      db.exec("UPDATE studio_approvals SET status='EXPIRED', resolved_at=datetime('now') WHERE status='PENDING' AND action<>'external_confirm'");
    });
    for(const [projectId,runId] of interrupted)this.faultReports?.task(studio,projectId,runId);
  }

  linkNativeSession(projectId: string, memberId: string, candidate: NativeSessionCandidate) {
    const project = this.studio.project(projectId);
    const member = this.studio.store.member(projectId, memberId);
    if (!project || !member) {
      throw new StudioError('INVALID_INPUT', '已有对话必须绑定到项目中的一个成员。');
    }
    const model = this.studio.store.model(member.modelId);
    const binding = this.studio.accounts.binding(memberId);
    if (!model || model.provider !== candidate.provider
      || (binding?.primary?.providerId ?? model.provider) !== candidate.provider
      || binding?.primary?.accountId !== candidate.accountId || binding.backups?.length || binding.backup) {
      throw new StudioError('INVALID_INPUT', '已有对话必须使用原 AI 账号，且不能配置备用账号。');
    }
    const occupied = this.studio.store.db.prepare(`SELECT 1 FROM studio_member_native_sessions
      WHERE provider=? AND session_id=?`).get(candidate.provider, candidate.sessionId);
    if (occupied) throw new StudioError('INVALID_INPUT', '这个对话已连接到 MESH 项目，请从原项目继续。');
    this.studio.store.db.prepare(`INSERT INTO studio_member_native_sessions
      (project_id,member_id,provider,account_id,model_id,session_id,title,work_dir,linked_at)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(projectId, memberId, candidate.provider, binding?.primary?.accountId ?? null,
        model.id, candidate.sessionId, candidate.title, candidate.cwd, new Date().toISOString());
    return { provider: candidate.provider, sessionId: candidate.sessionId, title: candidate.title, workDir: candidate.cwd };
  }

  nativeSessionsForProject(projectId: string) {
    return this.studio.store.db.prepare('SELECT member_id,provider,account_id,model_id,session_id,title,work_dir FROM studio_member_native_sessions WHERE project_id=?')
      .all(projectId) as Array<{ member_id: string; provider: string; account_id: string | null; model_id: string; session_id: string; title: string; work_dir: string }>;
  }

  private closeStaleRunTasks(runId: string, reason: string) {
    this.studio.store.db.prepare(
      `UPDATE studio_tasks
       SET status='SKIPPED',
           summary=COALESCE(NULLIF(summary, ''), ?),
           updated_at=datetime('now')
       WHERE run_id=? AND status IN ('SENT','RECEIVED','IN_PROGRESS','WAITING_APPROVAL')`,
    ).run(reason, runId);
  }

  private clearAutoResume(runId: string) {
    const timer = this.autoResumeTimers.get(runId);
    if (timer) {
      clearTimeout(timer);
      this.autoResumeTimers.delete(runId);
    }
  }

  private scheduleAutoResume(projectId: string, runId: string, attempt: number, taskLabel: string) {
    this.clearAutoResume(runId);
    const delayMs = this.autoResumeDelayMs ?? 15_000;
    this.push(runId, null, null, 'AUTO_RESUME_SCHEDULED',
      `检测到瞬态超时或中断（${taskLabel}），将在 ${Math.max(1, Math.round(delayMs / 1000))} 秒后自动从检查点续跑（第 ${attempt}/1 次自愈）；你也可随时点击「停止」取消。`);
    const timer = setTimeout(() => {
      this.autoResumeTimers.delete(runId);
      void this.resume(projectId, runId, undefined, { autoResumeAttempt: attempt }).catch(error => {
        if (error instanceof StudioError && error.code === 'DEADLINE_EXPIRED') {
          this.push(runId, null, null, 'AUTO_RESUME_SKIPPED', error.message);
        }
      });
    }, delayMs).unref();
    this.autoResumeTimers.set(runId, timer);
  }

  private plannedExternalCalls(members: Member[]) {
    return members.reduce((planned, member) => {
      const provider = this.studio.store.model(member.modelId)?.provider;
      if (isExternalProvider(provider)) {
        const calls = members.length > 1 && (member.role === 'GENERAL_LEADER' || member.role === 'LEADER') ? 2 : 1;
        planned[provider] = (planned[provider] ?? 0) + calls;
      }
      return planned;
    }, {} as Record<string, number>);
  }

  private remainingExternalCalls(members: Member[], state: RunCheckpointState): {
    callsByProvider: Record<string, number>;
    providers: ExternalProvider[];
    completedSteps: number;
    totalSteps: number;
  } {
    members = activeRunMembers(members, state);
    const general = members.find(m => m.role === 'GENERAL_LEADER');
    const reviewer = members.find(m => m.role === 'REVIEWER' && (state.reviewerAtStart === undefined || state.reviewerAtStart === m.id));
    const checker = state.checkMode === 'self' ? general : reviewer;
    const leaders = members.filter(m => m.role === 'LEADER' || (m.role === 'GENERAL_LEADER' && members.some(w => w.leaderId === m.id)));
    const workers = members.filter(m => m.role === 'PARTICIPANT');

    const callsByProvider: Record<string, number> = {};
    const addMemberCall = (member: Member | undefined) => {
      if (!member) return;
      const provider = this.studio.store.model(member.modelId)?.provider;
      if (isExternalProvider(provider)) {
        callsByProvider[provider] = (callsByProvider[provider] ?? 0) + 1;
      }
    };

    if (state.directExecution || state.executionMode === 'fast_direct'
        || (state.checkMode === 'self' && state.executionMode !== 'team' && !leaders.length && !workers.length)) {
      const needsPlanning = Boolean(state.requirePlanApproval);
      if (needsPlanning && state.plan === null) addMemberCall(general);
      if (state.candidate === null) addMemberCall(general);
      if (checker && !state.review1) addMemberCall(checker);
      const nextRework = (state.reworkRound ?? 0) + 1;
      const maxRework = state.maxReworkRounds === undefined ? DEFAULT_MAX_REWORK_ROUNDS : state.maxReworkRounds;
      const needsRework = Boolean(checker && (state.lastReview ?? state.review1)?.canRevise
        && (maxRework === null || nextRework <= maxRework));
      const revisionReady = Boolean(state.reworkRounds?.[String(nextRework)]?.revisedCandidate);
      if (needsRework) {
        if (!revisionReady) addMemberCall(general);
        addMemberCall(checker);
      }
      for (const _steer of state.pendingSteers ?? []) addMemberCall(general);
      if (checker && (state.steerReview || state.pendingSteers?.length)) addMemberCall(checker);
      return {
        callsByProvider,
        providers: Object.keys(callsByProvider).filter(isExternalProvider),
        completedSteps: Number(needsPlanning && state.plan !== null) + Number(state.candidate !== null)
          + Number(Boolean(state.review1)) + Number(needsRework && revisionReady),
        totalSteps: Number(needsPlanning) + 1 + Number(Boolean(checker)) + (needsRework ? 2 : 0),
      };
    }
    if (members.length === 1 && general) {
      const needsPlanning = Boolean(state.requirePlanApproval && state.plan === null);
      if (needsPlanning) addMemberCall(general);
      if (state.candidate === null) addMemberCall(general);
      return {
        callsByProvider,
        providers: Object.keys(callsByProvider).filter(isExternalProvider),
        completedSteps: state.candidate === null ? 0 : 1,
        totalSteps: needsPlanning ? 2 : 1,
      };
    }

    let totalSteps = 2 + Number(Boolean(checker)) + leaders.length * 2 + workers.length;
    let completedSteps = 0;

    if (state.plan !== null) completedSteps++;
    else addMemberCall(general);

    for (const lead of leaders) {
      const area = state.areas[lead.id];
      const leadWorkers = workers.filter(w => w.leaderId === lead.id);
      if (area?.skipped) {
        completedSteps += 2 + leadWorkers.length;
        continue;
      }
      if (area?.scope !== null && area?.scope !== undefined) completedSteps++;
      else addMemberCall(lead);

      for (const worker of leadWorkers) {
        if (area?.workerResults?.[worker.id] || area?.workerSkipped?.[worker.id]) completedSteps++;
        else addMemberCall(worker);
      }

      if (area?.report !== null && area?.report !== undefined) completedSteps++;
      else {
        const owner = (area?.ownerId && members.find(m => m.id === area.ownerId)) || lead;
        addMemberCall(owner);
      }
    }

    if (workers.length > 1 && state.executionMode !== 'fast_direct' && !state.serialEngineeringFallback) {
      totalSteps++;
      if (state.integratedReport || state.candidate !== null) completedSteps++;
      else addMemberCall(general);
    }
    if (state.candidate !== null) completedSteps++;
    else addMemberCall(general);

    if (state.review1 !== null) {
      completedSteps++;
      if (state.review1.canRevise) {
        totalSteps += 2;
        if (state.revisedCandidate !== null) completedSteps++;
        else addMemberCall(general);
        addMemberCall(checker);
      }
    } else {
      addMemberCall(checker);
    }

    const providers = Object.keys(callsByProvider).filter(isExternalProvider);
    return { callsByProvider, providers, completedSteps, totalSteps };
  }

  private getCheckpoint(runId: string): CheckpointRow | undefined {
    return this.studio.store.db.prepare('SELECT * FROM studio_checkpoints WHERE run_id=?').get(runId) as CheckpointRow | undefined;
  }

  private saveCheckpoint(
    runId: string,
    projectId: string,
    phase: string,
    state: RunCheckpointState,
    pause?: {
      pauseKind: PauseKind | null;
      blockedProvider?: string | null;
      blockedModel?: string | null;
      blockedMemberId?: string | null;
      blockedTask?: string | null;
      resetAt?: string | null;
    },
  ) {
    const now = new Date().toISOString();
    this.studio.store.db.prepare(`
      INSERT INTO studio_checkpoints
        (run_id, project_id, phase, state_json, pause_kind, blocked_provider, blocked_model, blocked_member_id, blocked_task, reset_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_id) DO UPDATE SET
        phase=excluded.phase,
        state_json=excluded.state_json,
        pause_kind=excluded.pause_kind,
        blocked_provider=excluded.blocked_provider,
        blocked_model=excluded.blocked_model,
        blocked_member_id=excluded.blocked_member_id,
        blocked_task=excluded.blocked_task,
        reset_at=excluded.reset_at,
        updated_at=excluded.updated_at
    `).run(
      runId,
      projectId,
      phase,
      JSON.stringify(state),
      pause?.pauseKind ?? null,
      pause?.blockedProvider ?? null,
      pause?.blockedModel ?? null,
      pause?.blockedMemberId ?? null,
      pause?.blockedTask ?? null,
      pause?.resetAt ?? null,
      now,
    );
  }

  private recordHandoff(input: {
    runId: string;
    projectId: string;
    taskKey: string;
    taskLabel: string;
    fromMemberId: string;
    fromProvider: string;
    toMemberId: string | null;
    toProvider: string | null;
    reasonCode: string;
    reasonText: string;
    resetAt?: string | null;
    status: string;
  }) {
    const id = randomUUID();
    this.studio.store.db.prepare(`
      INSERT INTO studio_handoffs
        (id, run_id, project_id, task_key, task_label, from_member_id, from_provider, to_member_id, to_provider, reason_code, reason_text, reset_at, status, created_at, resolved_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
    `).run(
      id,
      input.runId,
      input.projectId,
      input.taskKey,
      input.taskLabel,
      input.fromMemberId,
      input.fromProvider,
      input.toMemberId,
      input.toProvider,
      input.reasonCode,
      input.reasonText.slice(0, 1000),
      input.resetAt ?? null,
      input.status,
      new Date().toISOString(),
    );
    return id;
  }

  private resolveHandoff(handoffId: string, status: string) {
    this.studio.store.db.prepare('UPDATE studio_handoffs SET status=?, resolved_at=? WHERE id=?')
      .run(status, new Date().toISOString(), handoffId);
  }

  private legacyCheckpointRow(projectId: string, runId: string, prompt: string): CheckpointRow {
    const db = this.studio.store.db;
    const pauseEvent = db.prepare("SELECT to_id, text, time FROM studio_events WHERE run_id=? AND kind='PROJECT_PAUSED' ORDER BY id DESC LIMIT 1")
      .get(runId) as { to_id?: string | null; text?: string; time?: string } | undefined;
    const latestFailedCall = db.prepare("SELECT member_id, provider, model, error_code FROM calls WHERE project_id=? AND status='FAILED' ORDER BY rowid DESC LIMIT 1")
      .get(projectId) as { member_id?: string; provider?: string; model?: string; error_code?: string } | undefined;
    const errorCode = latestFailedCall?.error_code || '';
    const pauseKind: PauseKind = errorCode === 'MODEL_QUOTA' ? 'QUOTA'
      : errorCode === 'CLOUD_CALL_LIMIT' ? 'BUDGET'
      : errorCode === 'MODEL_AUTH' ? 'AUTH'
      : errorCode ? 'CLI' : 'ERROR';
    const state = emptyCheckpointState(prompt.slice(0, 1900), '');
    return {
      run_id: runId,
      project_id: projectId,
      phase: 'PLAN',
      state_json: JSON.stringify(state),
      pause_kind: pauseKind,
      blocked_provider: latestFailedCall?.provider ?? null,
      blocked_model: latestFailedCall?.model ?? null,
      blocked_member_id: pauseEvent?.to_id ?? latestFailedCall?.member_id ?? null,
      blocked_task: (pauseEvent?.text || '').split('：')[0] || '规划项目和验收标准',
      reset_at: null,
      updated_at: pauseEvent?.time
        || (db.prepare('SELECT time FROM studio_events WHERE run_id=? ORDER BY id DESC LIMIT 1').get(runId) as { time?: string } | undefined)?.time
        || (db.prepare('SELECT started FROM studio_runs WHERE id=?').get(runId) as { started?: string } | undefined)?.started
        || '1970-01-01T00:00:00.000Z',
    };
  }

  addMemberNote(projectId: string, memberId: string, text: string, scope = 'long_term', runId?: string) {
    const cleaned = requiredText(text, '成员专属私信', 2000);
    const member = this.studio.store.member(projectId, memberId);
    if (!member) throw new StudioError('MEMBER_NOT_FOUND', '此成员不属于当前项目。');
    const note = {
      id: randomUUID(),
      project_id: projectId,
      member_id: member.id,
      text: cleaned,
      created_at: new Date().toISOString(),
    };
    if (scope === 'run') {
      const run = this.studio.store.db.prepare("SELECT id FROM studio_runs WHERE project_id=? AND id=? AND state IN ('RUNNING','PAUSED','INTERRUPTED')")
        .get(projectId, runId ?? '');
      if (!run) throw new StudioError('RUN_NOT_FOUND', '请选择正在执行或暂停的任务，本次说明只会发给该任务。');
      this.studio.store.db.prepare('INSERT INTO studio_run_notes VALUES (?,?,?,?,?)')
        .run(note.id, runId!, member.id, note.text, note.created_at);
      this.push(runId!, null, member.id, 'MEMBER_RUN_NOTE', '已追加仅本次任务可见的说明。');
      return { ...note, scope, run_id: runId };
    }
    if (scope !== 'long_term') throw new StudioError('INVALID_SCOPE', '请选择说明的使用范围。');
    this.studio.store.db.prepare('INSERT INTO studio_member_notes (id, project_id, member_id, text, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(note.id, note.project_id, note.member_id, note.text, note.created_at);
    return { ...note, scope };
  }

  deleteMemberNote(projectId: string, memberId: string, noteId: string) {
    const member = this.studio.store.member(projectId, memberId);
    if (!member) throw new StudioError('MEMBER_NOT_FOUND', '此成员不属于当前项目。');
    this.studio.store.db.prepare('DELETE FROM studio_member_notes WHERE id=? AND project_id=? AND member_id=?')
      .run(noteId, projectId, member.id);
    return { deleted: true, id: noteId };
  }

  clearMemberNotes(projectId: string, memberId: string) {
    const member = this.studio.store.member(projectId, memberId);
    if (!member) throw new StudioError('MEMBER_NOT_FOUND', '此成员不属于当前项目。');
    this.studio.store.db.prepare('DELETE FROM studio_member_notes WHERE project_id=? AND member_id=?')
      .run(projectId, member.id);
    return { cleared: true };
  }

  memberNotes(projectId: string, memberId?: string) {
    const db = this.studio.store.db;
    if (memberId) {
      return db.prepare('SELECT id, member_id, text, created_at FROM studio_member_notes WHERE project_id=? AND member_id=? ORDER BY rowid ASC')
        .all(projectId, memberId) as Array<{ id: string; member_id: string; text: string; created_at: string }>;
    }
    const rows = db.prepare('SELECT id, member_id, text, created_at FROM studio_member_notes WHERE project_id=? ORDER BY rowid ASC')
      .all(projectId) as Array<{ id: string; member_id: string; text: string; created_at: string }>;
    const grouped: Record<string, Array<{ id: string; text: string; created_at: string }>> = {};
    for (const row of rows) {
      if (!grouped[row.member_id]) grouped[row.member_id] = [];
      grouped[row.member_id].push({ id: row.id, text: row.text, created_at: row.created_at });
    }
    return grouped;
  }

  fileChanges(projectId: string, runId?: string) {
    this.studio.project(projectId);
    const db = this.studio.store.db;
    if (runId) {
      return db.prepare(`
        SELECT id, project_id, run_id, member_id, member_name, rel_path, action, existed, diff_text, reverted, created_at
        FROM studio_file_changes WHERE project_id=? AND run_id=? ORDER BY rowid DESC LIMIT 200
      `).all(projectId, runId) as Array<{
        id: string; project_id: string; run_id: string; member_id: string; member_name: string;
        rel_path: string; action: 'CREATE' | 'MODIFY' | 'DELETE'; existed: number;
        diff_text: string; reverted: number; created_at: string;
      }>;
    }
    return db.prepare(`
      SELECT id, project_id, run_id, member_id, member_name, rel_path, action, existed, diff_text, reverted, created_at
      FROM studio_file_changes WHERE project_id=? ORDER BY rowid DESC LIMIT 200
    `).all(projectId) as Array<{
      id: string; project_id: string; run_id: string; member_id: string; member_name: string;
      rel_path: string; action: 'CREATE' | 'MODIFY' | 'DELETE'; existed: number;
      diff_text: string; reverted: number; created_at: string;
    }>;
  }

  workspaceInfo(projectId: string) {
    const project = this.studio.project(projectId);
    const files = project.workspaceDir ? (() => {
      try { return listWorkspaceFiles(project.workspaceDir, 250); } catch { return []; }
    })() : [];
    return {
      workspaceDir: project.workspaceDir ?? null,
      workMode: project.workMode ?? 'chat',
      files,
      changes: this.fileChanges(projectId),
    };
  }

  async revertFileChange(projectId: string, changeId: string) {
    const project = this.studio.project(projectId);
    const db = this.studio.store.db;
    return this.restoreProjectFiles(projectId, async () => {
      const row = db.prepare(`
        SELECT id, run_id, rel_path, action, existed, before_content, after_content, reverted
        FROM studio_file_changes WHERE project_id=? AND id=?
      `).get(projectId, changeId) as {
        id: string; run_id: string; rel_path: string; action: 'CREATE' | 'MODIFY' | 'DELETE';
        existed: number; before_content: string | null; after_content: string | null; reverted: number;
      } | undefined;
      if (!row) throw new StudioError('NOT_FOUND', '未找到该条文件更改记录。');
      if (row.reverted) throw new StudioError('ALREADY_REVERTED', '该条文件更改已经撤销过了。');

      const workDir = this.worktrees.executionPath(projectId, row.run_id) ?? project.workspaceDir ?? null;
      const release = await workspaceWriteGate.acquire(row.run_id, undefined, isAbsolute(row.rel_path) ? null : workDir);
      try {
        this.worktrees.executionPath(projectId, row.run_id);
        await revertFileChangeOnDisk(workDir, {
          relPath: row.rel_path,
          action: row.action,
          existed: Boolean(row.existed),
          beforeContent: row.before_content,
          afterContent: row.after_content,
        });
      } finally {
        release();
      }
      db.prepare('UPDATE studio_file_changes SET reverted=1 WHERE id=?').run(row.id);
      this.push(row.run_id, null, null, 'FILE_REVERTED', `已撤销文件更改：${row.rel_path}（原操作：${row.action}）`);
      return { reverted: true, id: row.id, relPath: row.rel_path };
    });
  }

  async revertRunChanges(projectId: string, runId: string) {
    const project = this.studio.project(projectId);
    const db = this.studio.store.db;
    return this.restoreProjectFiles(projectId, async () => {
      const rows = db.prepare(`
        SELECT id, rel_path, action, existed, before_content, after_content
        FROM studio_file_changes WHERE project_id=? AND run_id=? AND reverted=0 ORDER BY rowid DESC
      `).all(projectId, runId) as Array<{
        id: string; rel_path: string; action: 'CREATE' | 'MODIFY' | 'DELETE'; existed: number; before_content: string | null; after_content: string | null;
      }>;
      if (!rows.length) throw new StudioError('NOT_FOUND', '本轮没有可撤销的文件更改。');
      const workDir = this.worktrees.executionPath(projectId, runId) ?? project.workspaceDir ?? null;
      const revertedFiles: string[] = [];
      const release = await workspaceWriteGate.acquire(runId, undefined,
        rows.some(row => isAbsolute(row.rel_path)) ? null : workDir);
      try {
        this.worktrees.executionPath(projectId, runId);
        await revertFileChangesOnDisk(workDir, rows.map(row => ({
          relPath: row.rel_path, action: row.action, existed: Boolean(row.existed),
          beforeContent: row.before_content, afterContent: row.after_content,
        })));
        for (const row of rows) {
          db.prepare('UPDATE studio_file_changes SET reverted=1 WHERE id=?').run(row.id);
          if (!revertedFiles.includes(row.rel_path)) revertedFiles.push(row.rel_path);
        }
      } finally {
        release();
      }
      this.push(runId, null, null, 'FILE_REVERTED', `已一键撤销本轮全部 ${rows.length} 项文件更改：${revertedFiles.join('、')}`);
      return { revertedCount: rows.length, files: revertedFiles };
    });
  }

  approvals(projectId: string, runId?: string) {
    this.studio.project(projectId);
    const db = this.studio.store.db;
    if (runId) {
      return db.prepare('SELECT * FROM studio_approvals WHERE project_id=? AND run_id=? ORDER BY rowid DESC LIMIT 100').all(projectId, runId);
    }
    return db.prepare('SELECT * FROM studio_approvals WHERE project_id=? ORDER BY rowid DESC LIMIT 100').all(projectId);
  }

  resolveApproval(projectId: string, approvalId: string, decision: 'APPROVED_ONCE' | 'DENIED', fromPolicy = false) {
    this.studio.project(projectId);
    if (decision !== 'APPROVED_ONCE' && decision !== 'DENIED') {
      throw new StudioError('INVALID_INPUT', '审批结果必须为仅本次允许或拒绝。');
    }
    const db = this.studio.store.db;
    const row = db.prepare('SELECT id, run_id, member_id, member_name, action, target, status FROM studio_approvals WHERE project_id=? AND id=?')
      .get(projectId, approvalId) as { id: string; run_id: string; member_id: string; member_name: string; action: string; target: string; status: string } | undefined;
    if (!row) throw new StudioError('NOT_FOUND', '未找到该审批请求。');
    this.requireTeamLease(this.activeRuns.get(row.run_id)?.state.teamFileScope);
    if (row.status !== 'PENDING') throw new StudioError('INVALID_STATE', '该审批请求已处理。');

    const now = new Date().toISOString();
    db.prepare('UPDATE studio_approvals SET status=?, resolved_at=? WHERE id=?').run(decision, now, row.id);
    this.push(
      row.run_id,
      null,
      row.member_id,
      decision === 'APPROVED_ONCE' ? 'APPROVAL_GRANTED' : 'APPROVAL_DENIED',
      `${fromPolicy ? (decision === 'APPROVED_ONCE' ? '按新权限自动放行' : '按新权限自动拒绝')
        : (decision === 'APPROVED_ONCE' ? '用户已批准（仅本次允许）' : '用户已拒绝')}「${row.member_name}」执行 ${PERMISSION_ACTION_LABELS[row.action as PermissionAction] || row.action}（目标：${row.target}）`,
    );
    const active = this.activeRuns.get(row.run_id);
    const waiter = active?.pendingApprovals.get(row.id);
    if (waiter) {
      active!.pendingApprovals.delete(row.id);
      waiter.resolve(decision);
    }
    return { id: row.id, status: decision, resolvedAt: now };
  }

  downgradePermission(projectId: string, runId: string, level: PermissionLevel, custom?: CustomPermissionPolicy | null) {
    return this.changeRunPermission(projectId, runId, level, custom, true);
  }

  updateRunPermission(projectId: string, runId: string, level: unknown, custom: unknown, allowNativeSubagents?: boolean, allowHostWide?: boolean) {
    const normalized = level === 'public_research' ? 'research' : level;
    if (normalized !== 'read_only' && normalized !== 'research' && normalized !== 'workspace' && normalized !== 'full_access' && normalized !== 'custom') {
      throw new StudioError('INVALID_INPUT', '请选择有效的任务权限。');
    }
    return this.changeRunPermission(projectId, runId, normalized, sanitizeCustomPolicy(custom), false, allowNativeSubagents, allowHostWide);
  }

  private changeRunPermission(
    projectId: string, runId: string, level: PermissionLevel, custom: CustomPermissionPolicy | null | undefined,
    downgrade: boolean, allowNativeSubagents?: boolean, allowHostWide?: boolean,
  ) {
    const project = this.studio.project(projectId);
    const db = this.studio.store.db;
    const run = db.prepare('SELECT id, prompt, state FROM studio_runs WHERE id=? AND project_id=?')
      .get(runId, projectId) as { id: string; prompt: string; state: string } | undefined;
    if (!run) throw new StudioError('RUN_NOT_FOUND', '未找到对应的运行记录。');

    const active = this.activeRuns.get(runId);
    const existing = this.getCheckpoint(runId);
    const existingState = existing ? parseCheckpointState(existing.state_json, run.prompt) : null;
    if (active?.state.teamFileScope || existingState?.teamFileScope) {
      throw new StudioError('TEAM_SCOPE', '执行电脑绑定的文件权限不可在运行中变更。');
    }
    if ((active?.state.untrustedTrigger || existingState?.untrustedTrigger) && level !== 'read_only') {
      throw new StudioError('TRIGGER_READ_ONLY', '自动触发资料为只读，提权请创建新任务。');
    }
    if ((!active || active.projectId !== projectId) && !['PAUSED', 'INTERRUPTED'].includes(run.state)) {
      throw new StudioError('INVALID_STATE', '只有正在运行或已暂停的任务才能变更权限。');
    }

    const currentPolicy: EffectivePolicy = active?.policy ?? {
      level: normalizePermissionLevel(existingState?.permissionLevel, project.workMode === 'work' ? 'workspace' : 'read_only'),
      custom: existingState?.customPolicy ? sanitizeCustomPolicy(existingState.customPolicy) : null,
    };
    const requested: EffectivePolicy = {
      level: normalizePermissionLevel(level, 'read_only'),
      custom: level === 'custom' ? sanitizeCustomPolicy(custom) : null,
    };
    const nextPolicy = downgrade ? assertDowngrade(currentPolicy, requested) : requested;
    const linkedSessions = this.nativeSessionsForProject(projectId);
    if (linkedSessions.length && (this.studio.members(projectId).length > 1 ? nextPolicy.level !== 'read_only' : !['workspace', 'read_only'].includes(nextPolicy.level))) {
      throw new StudioError('NATIVE_SESSION_PERMISSION', '继续本机 AI 对话仅支持只读或工作区权限。');
    }

    const currentHostWide = active?.state.allowHostWide ?? existingState?.allowHostWide ?? false;
    const effectiveHostWide = nextPolicy.level === 'full_access' && (allowHostWide ?? currentHostWide);
    if (effectiveHostWide && this.worktrees.get(projectId, runId)) {
      throw new StudioError('WORKTREE_HOST_ACCESS', '启用任务工作树的运行须使用项目内权限。');
    }
    if (nextPolicy.level === 'full_access' && !project.workspaceDir && !effectiveHostWide) {
      throw new StudioError('WORKSPACE_REQUIRED', '请先绑定工作目录，或确认授权全机完全权限。');
    }

    const mayUseNativeTools = currentPolicy.level === 'full_access' || currentPolicy.level === 'research'
      || currentPolicy.custom?.publicWebOnly === true
      || (currentPolicy.level === 'workspace' && active?.state.requestedToolMode === 'native_full');
    const changesNativePermissions = currentPolicy.level !== nextPolicy.level
      || Boolean(currentPolicy.custom?.publicWebOnly) !== Boolean(nextPolicy.custom?.publicWebOnly)
      || (currentHostWide && !effectiveHostWide)
      || (active?.state.allowNativeSubagents === true && allowNativeSubagents === false);
    const pauseNative = run.state === 'RUNNING' && active && mayUseNativeTools && changesNativePermissions;

    if (existing) {
      const st = parseCheckpointState(existing.state_json, run.prompt);
      st.permissionLevel = nextPolicy.level;
      st.customPolicy = nextPolicy.custom;
      st.allowHostWide = effectiveHostWide;
      if (allowNativeSubagents !== undefined) st.allowNativeSubagents = Boolean(allowNativeSubagents);
      if (pauseNative) st.nativeSessions = {};
      db.prepare('UPDATE studio_checkpoints SET state_json=?, updated_at=? WHERE run_id=?')
        .run(JSON.stringify(st), new Date().toISOString(), runId);
    }
    if (active) {
      active.policy = nextPolicy;
      active.state.permissionLevel = nextPolicy.level;
      active.state.customPolicy = nextPolicy.custom;
      active.state.allowHostWide = effectiveHostWide;
      if (allowNativeSubagents !== undefined) active.state.allowNativeSubagents = Boolean(allowNativeSubagents);
      if (pauseNative) active.state.nativeSessions = {};
    }

    const permLabel = nextPolicy.level === 'research' || nextPolicy.custom?.publicWebOnly ? '爬墙（搜集资料）' : PERMISSION_LEVEL_LABELS[nextPolicy.level];
    this.push(runId, null, null, downgrade ? 'PERMISSION_DOWNGRADED' : 'PERMISSION_UPDATED',
      `本轮权限已更新为「${permLabel}」${effectiveHostWide ? '（含项目外访问）' : ''}。`);
    if (pauseNative) {
      this.pause(projectId, runId);
      return { updated: true, paused: true, permissionLevel: nextPolicy.level, customPolicy: nextPolicy.custom, allowHostWide: effectiveHostWide };
    }
    if (active) {
      for (const [approvalId, waiter] of active.pendingApprovals) {
        const decision = waiter.decisionFor(nextPolicy);
        if (decision === 'deny' || (decision === 'allow' && !downgrade)) {
          this.resolveApproval(projectId, approvalId, decision === 'allow' ? 'APPROVED_ONCE' : 'DENIED', true);
        }
      }
    }
    return { ...(downgrade ? { downgraded: true } : { updated: true }), permissionLevel: nextPolicy.level, customPolicy: nextPolicy.custom, allowHostWide: effectiveHostWide };
  }

  updateRunBudget(projectId: string, runId: string, rawHardLimit: unknown) {
    this.studio.project(projectId);
    const db = this.studio.store.db;
    const run = db.prepare('SELECT id, prompt, state FROM studio_runs WHERE id=? AND project_id=?')
      .get(runId, projectId) as { id: string; prompt: string; state: string } | undefined;
    if (!run) throw new StudioError('RUN_NOT_FOUND', '未找到对应的运行记录。');
    if (!['RUNNING', 'PAUSED', 'INTERRUPTED', 'STOPPED', 'REJECTED'].includes(run.state)) {
      throw new StudioError('INVALID_STATE', '已完成的轮次无需调整预算。');
    }
    let normalized: number | null;
    if (rawHardLimit === null || rawHardLimit === 0 || rawHardLimit === -1 || rawHardLimit === 'unlimited') {
      normalized = null;
    } else {
      const n = typeof rawHardLimit === 'number' ? rawHardLimit : Number(rawHardLimit);
      if (!Number.isSafeInteger(n) || n < 1 || n > 20_000_000) {
        throw new StudioError('INVALID_INPUT', '请输入 1 到 20,000,000 之间的整数 Token 上限，或明确选择无上限。');
      }
      normalized = n;
    }

    const active = this.activeRuns.get(runId);
    let snapshot: TokenBudgetSnapshot;
    const existing = this.getCheckpoint(runId);
    if (active && active.projectId === projectId) {
      active.budget.setLimit(normalized);
      snapshot = active.budget.snapshot();
      active.state.tokenBudget = snapshot;
      if (existing) {
        const st = parseCheckpointState(existing.state_json, run.prompt);
        st.tokenBudget = snapshot;
        db.prepare('UPDATE studio_checkpoints SET state_json=?, updated_at=? WHERE run_id=?')
          .run(JSON.stringify(st), new Date().toISOString(), runId);
      }
    } else {
      const existingRow = existing ?? this.legacyCheckpointRow(projectId, runId, run.prompt);
      const st = parseCheckpointState(existingRow.state_json, run.prompt);
      const cur = new RunTokenBudget({
        tier: normalizeBudgetTier(st.budgetTier, 'standard'),
        hardLimit: st.tokenBudget?.hardLimit,
        unlimited: st.tokenBudget?.unlimited,
        spentInput: st.tokenBudget?.spentInput,
        spentOutput: st.tokenBudget?.spentOutput,
        spentCached: st.tokenBudget?.spentCached,
        warned: st.tokenBudget?.warned,
        estimatedCalls: st.tokenBudget?.estimatedCalls,
        costUsd: st.tokenBudget?.costUsd,
      });
      cur.setLimit(normalized);
      snapshot = cur.snapshot();
      st.tokenBudget = snapshot;
      this.saveCheckpoint(runId, projectId, existingRow.phase, st, {
        pauseKind: existingRow.pause_kind,
        blockedProvider: existingRow.blocked_provider,
        blockedModel: existingRow.blocked_model,
        blockedMemberId: existingRow.blocked_member_id,
        blockedTask: existingRow.blocked_task,
        resetAt: existingRow.reset_at,
      });
    }

    const limitLabel = normalized === null ? '无上限 ∞' : `${normalized.toLocaleString('zh-CN')} Token`;
    this.push(runId, null, null, 'BUDGET_UPDATED', `本轮有效 Token 预算已调整为：${limitLabel}。`);
    return { updated: true, tokenBudget: snapshot };
  }

  supervision(projectId: string, runId: string) {
    const run = this.studio.store.db.prepare('SELECT state FROM studio_runs WHERE project_id=? AND id=?')
      .get(projectId, runId);
    if (!run) throw new StudioError('RUN_NOT_FOUND','未找到对应的运行记录。');
    const handle = this.activeRuns.get(runId);
    const state = handle?.state ?? parseCheckpointState(this.getCheckpoint(runId)?.state_json, '');
    const active = Boolean(run.state === 'RUNNING' && handle && !handle.abortController.signal.aborted);
    const evidence = supervisionEvidence(this.studio, projectId, runId);
    const current = new Set(this.studio.store.members(projectId).map(m => m.id));
    const members = this.studio.store.allMembers(projectId)
      .filter(({id}) => evidence.members[id]?.lastAt || state.memberControls?.[id] || current.has(id))
      .map(({id, name, role}) => {
        const seat = state.memberControls?.[id];
        const attempt = handle?.controls.running.get(id);
        return {
          id, name, role, mode: seat?.mode ?? 'active', replacementId: seat?.replacementId ?? null,
          busy: !!attempt, stopping: !!attempt?.signal.aborted,
          controllable: active && role==='PARTICIPANT' && !state.sessionRecipients && !seat?.replacementId && current.has(id),
          ...(evidence.members[id] ?? {task:'',lastAt:null,commands:0,files:0,failures:0,flags:[],recent:[]}),
        };
      });
    return {runId,active,members,review:evidence.review};
  }

  controlMember(projectId: string, runId: string, memberId: string, input: Record<string,unknown>) {
    const handle = this.activeRuns.get(runId);
    const row = this.getCheckpoint(runId);
    const member = this.studio.store.member(projectId, memberId);
    const db = this.studio.store.db;
    if (!member || !row || handle?.projectId!==projectId || handle.abortController.signal.aborted
      || handle.state.sessionRecipients || !db.prepare("SELECT 1 FROM studio_runs WHERE id=? AND project_id=? AND state='RUNNING'").get(runId,projectId)) {
      throw new StudioError('BUSY','操作仅适用于本项目运行中的团队任务。');
    }
    const states = handle.state.memberControls ??= {};
    const change = handle.controls.apply(states,this.studio.store.members(projectId),member,input);
    if (!seatEnabled(states, memberId)) {
      for (const [key, waiter] of handle.pendingApprovals) {
        const changed = db.prepare("UPDATE studio_approvals SET status='EXPIRED',resolved_at=? WHERE id=? AND run_id=? AND member_id=? AND status='PENDING'")
          .run(new Date().toISOString(),key,runId,memberId);
        if (!changed.changes) continue;
        handle.pendingApprovals.delete(key);
        waiter.reject(new DispatchStopped());
      }
      if (handle.state.nativeSessions) delete handle.state.nativeSessions[memberId];
    }
    this.saveCheckpoint(runId,projectId,row.phase,handle.state);
    this.push(runId,null,memberId,change.kind,change.summary);
    return this.supervision(projectId,runId);
  }

  tasks(projectId: string, runId?: string) {
    this.studio.project(projectId);
    const db = this.studio.store.db;
    if (runId) {
      return db.prepare('SELECT * FROM studio_tasks WHERE project_id=? AND run_id=? ORDER BY rowid ASC').all(projectId, runId);
    }
    return db.prepare('SELECT * FROM studio_tasks WHERE project_id=? ORDER BY rowid DESC LIMIT 200').all(projectId);
  }

  commandLogs(projectId: string, runId?: string) {
    this.studio.project(projectId);
    const db = this.studio.store.db;
    if (runId) {
      return db.prepare('SELECT * FROM studio_command_logs WHERE project_id=? AND run_id=? ORDER BY rowid DESC LIMIT 100').all(projectId, runId);
    }
    return db.prepare('SELECT * FROM studio_command_logs WHERE project_id=? ORDER BY rowid DESC LIMIT 100').all(projectId);
  }

  deliverables(projectId: string, runId: string, versionNo?: number) {
    const store = this.studio.store;
    if (!store.db.prepare('SELECT 1 FROM studio_runs WHERE project_id=? AND id=?').get(projectId, runId)) {
      throw new StudioError('RUN_NOT_FOUND', '未找到此项目的运行记录。');
    }
    if (versionNo === undefined) return store.deliverables(projectId, runId);
    intBetween(versionNo, '交付版本号', 1, Number.MAX_SAFE_INTEGER);
    const version = store.deliverable(projectId, runId, { versionNo });
    if (!version) throw new StudioError('DELIVERABLE_NOT_FOUND', '未找到交付版本。');
    return version;
  }

  operations(projectId: string, runId: string): StepOperation[] {
    const store = this.studio.store;
    if (!store.db.prepare('SELECT 1 FROM studio_runs WHERE project_id=? AND id=?').get(projectId, runId)) {
      throw new StudioError('RUN_NOT_FOUND', '未找到此项目的运行记录。');
    }
    return store.stepOperations(projectId, runId);
  }

  reconcileRunOperations(projectId: string, runId: string) {
    const store = this.studio.store;
    const project = this.studio.project(projectId);
    if (!project) throw new StudioError('PROJECT_NOT_FOUND', '未找到项目。');
    if (!store.db.prepare('SELECT 1 FROM studio_runs WHERE project_id=? AND id=?').get(projectId, runId)) {
      throw new StudioError('RUN_NOT_FOUND', '未找到此项目的运行记录。');
    }
    const workDir = this.worktrees.executionPath(projectId, runId) || project.workspaceDir || null;
    const reconciled = store.reconcileStepOperations(projectId, runId, workDir);
    const general = this.studio.members(projectId).find(m => m.role === 'GENERAL_LEADER') ?? null;
    const now = new Date().toISOString();
    const createdApprovals: string[] = [];

    for (const op of reconciled.verified) {
      this.push(
        runId,
        null,
        general?.id ?? null,
        'OP_RECONCILED',
        `断线核对通过：${op.actionType === 'file_delete' ? '删除' : '写入'} ${op.targetPath} 已落盘，自动跳过重复执行。`,
      );
    }
    for (const op of store.stepOperations(projectId, runId).filter(op => op.status === 'uncertain')) {
      const targetLabel = `${op.actionType}:${op.targetPath}`;
      const existing = store.db.prepare(`
        SELECT 1 FROM studio_approvals WHERE project_id=? AND run_id=? AND target=? AND action='external_confirm'
          AND (status='PENDING' OR (status IN ('APPROVED_ONCE', 'DENIED') AND resolved_at>=?))
        LIMIT 1
      `).get(projectId, runId, targetLabel, op.createdAt);
      if (existing) continue;
      const approvalId = randomUUID();
      store.db.prepare(`
        INSERT INTO studio_approvals
          (id, project_id, run_id, member_id, member_name, action, target, scope_description, reason, status, created_at, resolved_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, NULL)
      `).run(
        approvalId,
        projectId,
        runId,
        general?.id ?? 'system',
        general?.name ?? '系统恢复核对',
        'external_confirm',
        targetLabel,
        `断线前未确认结果的外部操作（${op.stepKey}）`,
        `中断前外部操作「${op.targetPath}」状态不明，为防止重复发送、提交或扣费，请人工核对后再确认是否继续。`,
        now,
      );
      createdApprovals.push(approvalId);
      this.push(
        runId,
        null,
        general?.id ?? null,
        'OP_UNCERTAIN',
        `断线核对提醒：外部操作「${op.targetPath}」结果不明，已生成人工确认卡，防止重复执行。`,
      );
    }
    const pendingUncertain = store.db.prepare(
      "SELECT COUNT(*) AS cnt FROM studio_approvals WHERE project_id=? AND run_id=? AND action='external_confirm' AND status='PENDING'",
    ).get(projectId, runId) as { cnt?: number } | undefined;
    return {
      ...reconciled,
      createdApprovals,
      pendingConfirmationCount: Number(pendingUncertain?.cnt ?? 0),
    };
  }

  private async captureDeliverableChanges(projectId: string, runId: string, workDir: string | null, previous?: DeliverableVersion) {
    const { db } = this.studio.store;
    const rows = db.prepare(`
      SELECT id, step_seq, kind, before_ref, after_ref, changed_files_json, reverted,
        (SELECT note FROM studio_snapshot_coverage WHERE snapshot_id=s.id) AS coverage_note
      FROM studio_step_snapshots s WHERE project_id=? AND run_id=? AND step_seq>? ORDER BY step_seq
    `).all(projectId, runId, previous?.approvalMeta.snapshotCursor ?? 0) as Array<{
      id: string; step_seq: number; kind: 'git' | 'files'; before_ref: string; after_ref: string | null;
      changed_files_json: string; reverted: number; coverage_note: string | null;
    }>;
    const snapshots = rows.filter(row => !row.reverted);
    const snapshotFiles = new Set(rows.flatMap(row =>
      (JSON.parse(row.changed_files_json) as DeliverableVersion['changedFiles']).map(file => file.path)));
    const coverageNotes = new Set(snapshots.flatMap(row => row.coverage_note ? [row.coverage_note] : []));
    const changedFiles = new Map<string, DeliverableVersion['changedFiles'][number]>();
    const fileSnapshots = new Map<string, { before: string | null; afterHash: string | null; action: 'CREATE' | 'MODIFY' | 'DELETE' }>();
    const loadSnapshot = db.prepare('SELECT data_json FROM studio_snapshot_blobs WHERE snapshot_id=? AND phase=?');
    const patches: string[] = [];
    let remaining = DELIVERABLE_DIFF_LIMIT - Buffer.byteLength(DELIVERABLE_TRUNCATION);
    let diffTruncated = false;
    const appendPatch = (patch: string, truncated = false) => {
      if (!patch && !truncated) return;
      const bytes = Buffer.from(patch);
      if (bytes.length > remaining || truncated) diffTruncated = true;
      if (remaining > 0) {
        const chunk = bytes.subarray(0, remaining);
        patches.push(new TextDecoder('utf-8', { ignoreBOM: true }).decode(chunk, { stream: true }));
        remaining -= Math.min(remaining, bytes.length);
      }
    };
    const addFile = (file: DeliverableVersion['changedFiles'][number]) => {
      const earlier = changedFiles.get(file.path);
      const existed = earlier ? earlier.action !== 'CREATE' : file.action !== 'CREATE';
      if (!existed && file.action === 'DELETE') changedFiles.delete(file.path);
      else changedFiles.set(file.path, { ...file, action: file.action === 'DELETE' ? 'DELETE' : existed ? 'MODIFY' : 'CREATE' });
    };
    const gitDiff = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames'];
    const capturePatch = async (root: string, from: string, to: string) => {
      if (!remaining) { diffTruncated = true; return; }
      const patch = await deliverableGit(root, [...gitDiff, '--patch', from, to, '--'], Math.max(remaining, 1024));
      if (patch.ok || patch.truncated) appendPatch(patch.output, patch.truncated);
      else coverageNotes.add('Git diff unavailable for a recorded snapshot.');
    };
    const worktree = this.worktrees.get(projectId, runId);
    const head = workDir && (worktree || !snapshots.length || snapshots.some(row => row.kind === 'git'))
      ? await deliverableGit(workDir, ['rev-parse', '--verify', 'HEAD^{commit}']) : null;
    const commitHash = head?.ok ? head.output.trim() : null;
    let snapshotTree: string | undefined;
    if (workDir && worktree && commitHash) {
      const snapshot = await this.snapshots.beginStep({
        projectId, runId, workspaceDir: workDir, taskKey: 'deliverable', memberId: '', memberName: '', label: '',
      });
      snapshotTree = snapshot?.beforeTree;
      if (snapshotTree) {
        const baseline = previous?.approvalMeta.snapshotTree ?? worktree.baseCommit;
        const names = await deliverableGit(workDir, [...gitDiff, '--name-status', '-z', baseline, snapshotTree, '--'], 8 * 1024 * 1024);
        if (names.ok) {
          const fields = names.output.split('\0');
          for (let index = 0; index + 1 < fields.length && fields[index]; index += 2) {
            addFile({ path: fields[index + 1], action: fields[index] === 'A' ? 'CREATE' : fields[index] === 'D' ? 'DELETE' : 'MODIFY' });
          }
          if (changedFiles.size) await capturePatch(workDir, baseline, snapshotTree);
        } else {
          snapshotTree = undefined;
          coverageNotes.add('The worktree file list was unavailable. Recorded step changes are shown.');
        }
      }
    }
    if (!snapshotTree) {
      for (const row of snapshots) {
        const files = JSON.parse(row.changed_files_json) as DeliverableVersion['changedFiles'];
        files.forEach(addFile);
        if (row.kind === 'git' && workDir && row.after_ref) {
          await capturePatch(workDir, row.before_ref, row.after_ref);
        } else if (row.kind === 'files') {
          const before = JSON.parse(String(loadSnapshot.get(row.id, 'before')?.data_json ?? '{}')) as Record<string, string | null>;
          const after = JSON.parse(String(loadSnapshot.get(row.id, 'after')?.data_json ?? '{}')) as Record<string, string | null>;
          for (const file of files) {
            if (!Object.hasOwn(before, file.path) || !Object.hasOwn(after, file.path)) {
              coverageNotes.add('Some snapshots lack verified file contents.');
              continue;
            }
            const first = fileSnapshots.get(file.path);
            fileSnapshots.set(file.path, { before: first ? first.before : before[file.path], afterHash: after[file.path], action: file.action });
          }
        } else {
          coverageNotes.add('The workspace was unavailable for recorded Git snapshots.');
        }
      }
      for (const [path, entry] of fileSnapshots) {
        if (!changedFiles.has(path)) continue;
        if (!remaining) { diffTruncated = true; break; }
        try {
          let after: Buffer | null = null;
          if (entry.action !== 'DELETE') {
            if (!workDir) throw new Error('missing workspace');
            const { absPath } = resolveSafeWorkspacePath(workDir, path);
            const stat = lstatSync(absPath);
            if (!stat.isFile() || stat.size > 1_500_000) throw new Error('unavailable snapshot content');
            after = readFileSync(absPath);
            if (createHash('sha256').update(after).digest('hex') !== entry.afterHash) throw new Error('snapshot mismatch');
          }
          const before = entry.before === null ? null : Buffer.from(entry.before, 'base64');
          if (before && after && before.equals(after)) {
            changedFiles.delete(path);
            continue;
          }
          appendPatch(snapshotFilePatch(path, before, after));
        } catch {
          coverageNotes.add('Some file contents no longer match their recorded snapshot. Their patches were omitted.');
        }
      }
    }
    const priorFileCursor = previous?.approvalMeta.fileChangeCursor ?? 0;
    const directRows = db.prepare(`
      SELECT rowid, rel_path, action, before_content, after_content, reverted FROM studio_file_changes
      WHERE project_id=? AND run_id=? AND rowid>? ORDER BY rowid
    `).iterate(projectId, runId, priorFileCursor) as Iterable<{
      rowid: number; rel_path: string; action: DeliverableVersion['changedFiles'][number]['action'];
      before_content: string | null; after_content: string | null; reverted: number;
    }>;
    let fileChangeCursor = priorFileCursor;
    for (const row of directRows) {
      fileChangeCursor = row.rowid;
      if (row.reverted || snapshotFiles.has(row.rel_path) || changedFiles.has(row.rel_path) && snapshotTree) continue;
      addFile({ path: row.rel_path, action: row.action });
      if (remaining) {
        const before = row.before_content === null ? null : Buffer.from(row.before_content);
        const after = row.after_content === null ? null : Buffer.from(row.after_content);
        appendPatch(snapshotFilePatch(row.rel_path, before, after));
      } else {
        diffTruncated = true;
      }
    }
    return {
      commitHash, changedFiles: [...changedFiles.values()], diffTruncated,
      diffText: patches.join('') + (diffTruncated ? DELIVERABLE_TRUNCATION : ''),
      snapshotTree, snapshotIds: snapshots.map(row => row.id),
      snapshotCursor: rows.at(-1)?.step_seq ?? previous?.approvalMeta.snapshotCursor ?? 0,
      fileChangeCursor,
      coverageNotes: [...coverageNotes],
    };
  }

  replay(projectId: string, sourceRunId: string, runOptions?: RunOptions) {
    const db = this.studio.store.db;
    const source = db.prepare('SELECT id, prompt FROM studio_runs WHERE id=? AND project_id=?')
      .get(sourceRunId, projectId) as { id: string; prompt: string } | undefined;
    if (!source) throw new StudioError('RUN_NOT_FOUND', '未找到要回放的历史运行记录。');
    if (db.prepare("SELECT 1 FROM studio_events WHERE run_id=? AND kind='MEMORY_COMMAND'").get(sourceRunId)) {
      throw new StudioError('INVALID_STATE', '记忆管理指令无法回放，请发送新的指令。');
    }
    const sourceCp = this.getCheckpoint(sourceRunId);
    const sourceState = parseCheckpointState(sourceCp?.state_json, source.prompt);
    if (sourceState.textOnly) throw new StudioError('TEXT_UNAVAILABLE','不能回放一次性付费消息，请在桌面重新发送。');
    if (sourceState.teamFileScope) throw new StudioError('TEAM_SCOPE', '远程任务请从小组服务器重新授权并提交。');
    const target = this.restartTarget(sourceRunId, sourceState, this.studio.members(projectId));
    if (target === null && this.nativeSessionsForProject(projectId).length) {
      throw new StudioError('NATIVE_SESSION_MISMATCH', '无法确认这条消息的原收件人，请重新发送。');
    }
    const mergedOptions: RunOptions = {
      sessionTargetMemberId: target || undefined,
      autoWorktree: runOptions?.autoWorktree ?? Boolean(this.worktrees.get(projectId, sourceRunId)),
      permissionLevel: runOptions?.permissionLevel ?? sourceState.permissionLevel ?? 'read_only',
      customPolicy: runOptions?.customPolicy !== undefined ? runOptions.customPolicy : (sourceState.customPolicy ?? null),
      budgetTier: runOptions?.budgetTier ?? sourceState.budgetTier ?? 'standard',
      toolMode: runOptions?.toolMode ?? sourceState.requestedToolMode,
      executionMode: runOptions?.executionMode ?? sourceState.executionMode,
      checkMode: runOptions?.checkMode ?? sourceState.checkMode ?? 'project',
      requirePlanApproval: runOptions?.requirePlanApproval ?? (sourceState.requirePlanApproval === true),
      maxReworkRounds: runOptions?.maxReworkRounds !== undefined ? runOptions.maxReworkRounds : sourceState.maxReworkRounds,
      allowNativeSubagents: runOptions?.allowNativeSubagents ?? sourceState.allowNativeSubagents,
      allowHostWide: runOptions?.allowHostWide ?? sourceState.allowHostWide,
      untrustedTrigger: sourceState.untrustedTrigger === true,
      disallowPayg: runOptions?.disallowPayg ?? (sourceState.disallowPayg === true),
      customTokenBudget: runOptions?.customTokenBudget !== undefined ? runOptions.customTokenBudget : sourceState.tokenBudget?.hardLimit ?? null,
      deadlineAt: runOptions?.deadlineAt,
      deadlineMinutes: runOptions?.deadlineMinutes,
    };
    const newRunId = this.start(projectId, source.prompt, undefined, undefined, mergedOptions, sourceRunId);
    return { id: newRunId, replayedFromRunId: sourceRunId };
  }

  compareRuns(
    projectId: string,
    runIds: string[],
    assertions?: { mustInclude?: string[]; mustApprove?: boolean; maxTokens?: number },
  ) {
    this.studio.project(projectId);
    const db = this.studio.store.db;
    const cleanIds = [...new Set(runIds.filter(id => typeof id === 'string' && id.trim()))].slice(0, 6);
    if (!cleanIds.length) throw new StudioError('INVALID_INPUT', '请至少选择一次运行记录进行对比。');
    const items = cleanIds.map(rid => {
      const run = db.prepare('SELECT id, prompt, state, artifact, started FROM studio_runs WHERE id=? AND project_id=?')
        .get(rid, projectId) as { id: string; prompt: string; state: string; artifact: string | null; started: string } | undefined;
      if (!run) return null;
      const cp = this.getCheckpoint(rid);
      const st = parseCheckpointState(cp?.state_json, run.prompt);
      const replyEv = db.prepare("SELECT text, time FROM studio_events WHERE run_id=? AND kind='FINAL_REPLY' ORDER BY id DESC LIMIT 1")
        .get(rid) as { text?: string; time?: string } | undefined;
      const lastEv = db.prepare('SELECT time FROM studio_events WHERE run_id=? ORDER BY id DESC LIMIT 1')
        .get(rid) as { time?: string } | undefined;
      const fileCount = Number((db.prepare('SELECT COUNT(*) AS c FROM studio_file_changes WHERE run_id=? AND reverted=0').get(rid) as { c?: number } | undefined)?.c ?? 0);
      const taskCount = Number((db.prepare('SELECT COUNT(*) AS c FROM studio_tasks WHERE run_id=?').get(rid) as { c?: number } | undefined)?.c ?? 0);
      const reply = (replyEv?.text || run.artifact || '').trim();
      const durationSec = lastEv?.time ? Math.max(0, Number(((Date.parse(lastEv.time) - Date.parse(run.started)) / 1000).toFixed(1))) : null;
      const spentTotal = st.tokenBudget?.spentTotal ?? 0;

      const checks: Array<{ label: string; passed: boolean; detail: string }> = [];
      if (assertions?.mustApprove) {
        checks.push({ label: '独立审查通过', passed: run.state === 'APPROVED', detail: `当前状态：${run.state}` });
      }
      if (typeof assertions?.maxTokens === 'number' && assertions.maxTokens > 0) {
        checks.push({ label: `Token ≤ ${assertions.maxTokens}`, passed: spentTotal <= assertions.maxTokens, detail: `实际：${spentTotal}` });
      }
      for (const kw of (assertions?.mustInclude ?? []).filter(s => s.trim())) {
        checks.push({ label: `包含「${kw}」`, passed: reply.includes(kw), detail: reply.includes(kw) ? '已匹配' : '未命中' });
      }
      return {
        runId: run.id,
        prompt: run.prompt,
        state: run.state,
        started: run.started,
        durationSec,
        permissionLevel: st.permissionLevel ?? 'read_only',
        budgetTier: st.budgetTier ?? 'standard',
        tokenBudget: st.tokenBudget ?? null,
        replayedFromRunId: st.replayedFromRunId ?? null,
        fileChanges: fileCount,
        taskCount,
        replyPreview: reply.slice(0, 600),
        assertions: checks,
        allPassed: checks.length ? checks.every(c => c.passed) : null,
      };
    }).filter(Boolean);
    return { runs: items };
  }

  // The UI event page can omit the start of a run. Only a known group send gets an empty target.
  private restartTarget(runId: string, state: RunCheckpointState | null, members: Member[]): string | null {
    const saved = state?.sessionTargetMemberId;
    const recipients = state?.sessionRecipients;
    const events = this.studio.store.db.prepare(
      "SELECT kind,to_id FROM studio_events WHERE run_id=? AND kind IN ('USER','SESSION_DIRECT')",
    ).all(runId);
    const direct = events.filter(event => event.kind === 'SESSION_DIRECT');
    if (direct.length) {
      const target = direct[0].to_id;
      if (direct.length !== 1 || typeof target !== 'string' || !target || (saved && target !== saved)
          || (recipients && (recipients.length !== 1 || recipients[0] !== target))) return null;
      return target;
    }
    if (saved) return !recipients || (recipients.length === 1 && recipients[0] === saved) ? saved : null;
    if (!Array.isArray(recipients) || !events.some(event => event.kind === 'USER')) return null;
    const matches = (audience: Member[]) => recipients.length === audience.length && audience.every(member => recipients.includes(member.id));
    if (matches(members)) return '';
    // A newly added reviewer does not participate in read-only conversation turns.
    return !state?.sessionDevelopment && matches(members.filter(member => member.role !== 'REVIEWER')) ? '' : null;
  }

  snapshot(projectId: string, afterEventId?: number) {
    const project = this.studio.project(projectId);
    const members = this.studio.members(projectId);
    const db = this.studio.store.db;
    const runs = db.prepare('SELECT id,prompt,state,artifact,started FROM studio_runs WHERE project_id=? ORDER BY rowid DESC LIMIT 30').all(projectId) as Array<{ id: string; prompt: string; state: string; artifact: string | null; started: string }>;
    const events = (afterEventId === undefined
      ? db.prepare(`SELECT e.* FROM studio_events e JOIN studio_runs r ON r.id=e.run_id
        WHERE r.project_id=? ORDER BY e.id DESC LIMIT 500`).all(projectId).reverse()
      : db.prepare(`SELECT e.* FROM studio_events e JOIN studio_runs r ON r.id=e.run_id
        WHERE r.project_id=? AND e.id>? ORDER BY e.id LIMIT 500`).all(projectId, afterEventId)) as Event[];
    const checkpoints = db.prepare(`
      SELECT run_id, phase, pause_kind, blocked_provider, blocked_model, blocked_member_id, blocked_task, reset_at, updated_at, state_json
      FROM studio_checkpoints WHERE project_id=?
    `).all(projectId) as CheckpointRow[];
    const handoffs = db.prepare(`
      SELECT * FROM studio_handoffs WHERE project_id=? ORDER BY created_at DESC LIMIT 100
    `).all(projectId) as HandoffRow[];
    const failedCalls = db.prepare(`
      SELECT id, member_id, member_name, role, model_id, model_name, provider, model,
        started_at, finished_at, attempts, error_code, error_message
      FROM calls WHERE project_id=? AND status='FAILED' ORDER BY rowid DESC LIMIT 50
    `).all(projectId);

    const checkpointMap: Record<string, {
      phase: string;
      pauseKind: string | null;
      blockedProvider: string | null;
      blockedModel: string | null;
      blockedMemberId: string | null;
      blockedTask: string | null;
      resetAt: string | null;
      updatedAt: string;
      deadlineAt: string | null;
      completedSteps: number;
      totalSteps: number;
      remainingExternalCalls: Record<string, number>;
      requiredProviders: ExternalProvider[];
      hasSavedState: boolean;
    }> = {};

    for (const run of runs) {
      const row = checkpoints.find(c => c.run_id === run.id);
      if (row) {
        const parsed = parseCheckpointState(row.state_json, run.prompt);
        const rem = this.remainingExternalCalls(members, parsed);
        checkpointMap[run.id] = {
          phase: row.phase,
          pauseKind: row.pause_kind,
          blockedProvider: row.blocked_provider,
          blockedModel: row.blocked_model,
          blockedMemberId: row.blocked_member_id,
          blockedTask: row.blocked_task,
          resetAt: row.reset_at,
          updatedAt: row.updated_at,
          deadlineAt: parsed.deadlineAt ?? null,
          completedSteps: rem.completedSteps,
          totalSteps: rem.totalSteps,
          remainingExternalCalls: rem.callsByProvider,
          requiredProviders: rem.providers,
          hasSavedState: true,
        };
      } else if (run.state === 'PAUSED' || run.state === 'INTERRUPTED') {
        const legacy = this.legacyCheckpointRow(projectId, run.id, run.prompt);
        const parsed = parseCheckpointState(legacy.state_json, run.prompt);
        const rem = this.remainingExternalCalls(members, parsed);
        checkpointMap[run.id] = {
          phase: legacy.phase,
          pauseKind: legacy.pause_kind,
          blockedProvider: legacy.blocked_provider,
          blockedModel: legacy.blocked_model,
          blockedMemberId: legacy.blocked_member_id,
          blockedTask: legacy.blocked_task,
          resetAt: legacy.reset_at,
          updatedAt: legacy.updated_at,
          deadlineAt: null,
          completedSteps: rem.completedSteps,
          totalSteps: rem.totalSteps,
          remainingExternalCalls: rem.callsByProvider,
          requiredProviders: rem.providers,
          hasSavedState: false,
        };
      }
    }

    const allStepSnapshots = this.snapshots.list(projectId);
    const worktrees = Object.fromEntries(this.worktrees.list(projectId).map(row => [row.runId, row]));
    const deliveryRevisions = new Map(db.prepare(`
      SELECT run_id, MAX(version_no * 2 + (review_status <> 'pending')) AS revision
      FROM studio_deliverable_versions WHERE project_id=? GROUP BY run_id
    `).all(projectId).map(row => [String(row.run_id), Number(row.revision)]));
    const reviewRejected = db.prepare("SELECT id,from_id,text FROM studio_events WHERE run_id=? AND kind='REJECTED' ORDER BY id DESC LIMIT 1");
    const faultEvents = db.prepare("SELECT id,kind,text FROM studio_events WHERE run_id=? AND kind IN ('RUN_ALERT','PROJECT_PAUSED','ERROR') ORDER BY id DESC LIMIT 12");
    const linkedProject = this.nativeSessionsForProject(projectId).length > 0;
    const runMeta: Record<string, {
      textOnly?: boolean;
      modelProgress: ReturnType<Studio['progress']['forRun']>;
      restartTarget: string | null;
      permissionLevel: PermissionLevel;
      deliverableRevision: number;
      customPolicy: CustomPermissionPolicy | null;
      budgetTier: BudgetTier;
      usage: ReturnType<typeof runUsage>;
      tokenBudget: TokenBudgetSnapshot | null;
      replayedFromRunId: string | null;
      toolMode: ToolMode;
      allowNativeSubagents: boolean;
      allowHostWide: boolean;
      requirePlanApproval: boolean;
      checkMethod: 'self' | 'independent' | 'none' | null;
      planApproved: boolean;
      awaitingPlanApproval: boolean;
      planPreview: string | null;
      taskPlan: TaskPlan | null;
      difficultyAssessment: DifficultyAssessment | null;
      staffingDecision: RunCheckpointState['staffingDecision'] | null;
      staffingPoolIssue: string | null;
      addedMemberIds: string[];
      stepSnapshotsCount: number;
      revertibleStepsCount: number;
      maxReworkRounds: number | null;
      reworkRound: number;
      canRework: boolean;
      modelToolModes: NonNullable<RunCheckpointState['modelToolModes']>;
      issue: RunIssue | null;
      deadlineAt: string | null;
      worktree: RunWorktree | null;
    }> = {};
    for (const run of runs) {
      const row = checkpoints.find(c => c.run_id === run.id);
      const parsed = row ? parseCheckpointState(row.state_json, run.prompt) : null;
      const active = this.activeRuns.get(run.id);
      const modelToolModes = parsed?.modelToolModes ?? {};
      const modes = Object.values(modelToolModes).map(model => model.toolMode);
      const runSnaps = allStepSnapshots.filter(s => s.runId === run.id);
      let issue: RunIssue | null = null;
      if (run.state === 'REJECTED') {
        const event = reviewRejected.get(run.id);
        issue = {
          kind: 'review',
          label: parsed?.checkMode === 'self' ? '同一 AI 自检未通过' : '独立审查未通过',
          reason: String(event?.text || parsed?.review1?.notes || '审查未通过，此轮没有保存具体说明。'),
          targetId: typeof event?.from_id === 'string' ? event.from_id : members.find(member => member.role === 'REVIEWER')?.id ?? null,
          eventId: typeof event?.id === 'number' ? event.id : undefined,
        };
      } else if (run.state === 'FAILED' || run.state === 'INTERRUPTED'
          || (run.state === 'PAUSED' && row?.pause_kind && !['USER', 'DEADLINE', 'APPROVAL'].includes(row.pause_kind))) {
        const label = run.state === 'INTERRUPTED' ? '运行已中断' : run.state === 'PAUSED' ? '异常暂停' : '运行失败';
        const events = faultEvents.all(run.id);
        for (const event of events) {
          if (event.kind !== 'RUN_ALERT') continue;
          try {
            const fault = JSON.parse(String(event.text));
            if (fault.projectPaused !== true || typeof fault.reason !== 'string'
                || (fault.targetType !== 'node' && fault.targetType !== 'edge') || typeof fault.targetId !== 'string') continue;
            issue = { kind: fault.targetType, label, reason: fault.reason, targetId: fault.targetId,
              eventId: Number(event.id), fromMemberId: fault.fromMemberId, toMemberId: fault.toMemberId };
            break;
          } catch {}
        }
        if (!issue) {
          const event = events.find(item => item.kind !== 'RUN_ALERT');
          issue = { kind: row?.blocked_member_id ? 'node' : 'run', label, targetId: row?.blocked_member_id ?? null,
            reason: String(event?.text || row?.blocked_task || '本轮没有保存具体异常说明。'),
            eventId: typeof event?.id === 'number' ? event.id : undefined };
        }
      }
      runMeta[run.id] = {
        modelProgress: this.studio.progress.forRun(projectId,run.id),
        ...(parsed?.textOnly ? {textOnly:true} : {}),
        restartTarget: linkedProject ? this.restartTarget(run.id, parsed, members) : null,
        permissionLevel: active?.policy.level ?? parsed?.permissionLevel ?? (project.workMode === 'work' ? 'workspace' : 'read_only'),
        deliverableRevision: deliveryRevisions.get(run.id) ?? 0,
        customPolicy: active?.policy.custom ?? parsed?.customPolicy ?? null,
        budgetTier: parsed?.budgetTier ?? 'standard',
        usage: runUsage(db, projectId, run.id),
        tokenBudget: active?.budget.snapshot() ?? parsed?.tokenBudget ?? null,
        replayedFromRunId: parsed?.replayedFromRunId ?? null,
        toolMode: modes.includes('native_full') ? 'native_full' : modes.includes('hybrid_native_search') ? 'hybrid_native_search' : 'platform',
        allowNativeSubagents: Boolean(parsed?.allowNativeSubagents),
        allowHostWide: Boolean(parsed?.allowHostWide),
        requirePlanApproval: Boolean(parsed?.requirePlanApproval),
        checkMethod: parsed?.checkMode === 'self' ? 'self'
          : parsed?.checkMode === 'independent' || parsed?.reviewerAtStart ? 'independent'
            : parsed?.reviewerAtStart === null ? 'none' : null,
        planApproved: Boolean(parsed?.planApproved),
        awaitingPlanApproval: Boolean(parsed?.requirePlanApproval && parsed?.plan && !parsed?.planApproved && run.state === 'PAUSED'),
        planPreview: parsed?.plan ?? null,
        taskPlan: parsed?.taskPlan ?? null,
        difficultyAssessment: parsed?.difficultyAssessment ?? null,
        staffingDecision: parsed?.staffingDecision ?? null,
        staffingPoolIssue: parsed?.staffingPoolIssue ?? null,
        addedMemberIds: parsed?.addedMemberIds ?? [],
        stepSnapshotsCount: runSnaps.length,
        revertibleStepsCount: runSnaps.find(s => !s.reverted)?.canRevert ? runSnaps.filter(s => s.canRevert).length : 0,
        maxReworkRounds: parsed?.maxReworkRounds === undefined ? DEFAULT_MAX_REWORK_ROUNDS : parsed.maxReworkRounds,
        reworkRound: parsed?.reworkRound ?? (parsed?.revisedCandidate ? 1 : 0),
        canRework: run.state === 'REJECTED' && (parsed?.checkMode === 'self'
          || members.some(member => member.role === 'REVIEWER' && (!parsed?.reviewerAtStart || parsed.reviewerAtStart === member.id))),
        modelToolModes,
        issue,
        deadlineAt: parsed?.deadlineAt ?? null,
        worktree: worktrees[run.id] ?? null,
      };
    }

    return {
      project,
      projectProfile: inspectProjectProfile(project.workspaceDir),
      projectRules: this.rules.list(projectId),
      members: members.map(member => ({ ...member, ...this.studio.accounts.binding(member.id) })),
      memberNames: Object.fromEntries(this.studio.store.allMembers(projectId).map(m => [m.id, m.name])),
      memberNotes: this.memberNotes(projectId),
      runNotes: db.prepare('SELECT n.* FROM studio_run_notes n JOIN studio_runs r ON r.id=n.run_id WHERE r.project_id=? ORDER BY n.rowid')
        .all(projectId),
      fileChanges: this.fileChanges(projectId),
      stepSnapshots: allStepSnapshots,
      approvals: this.approvals(projectId),
      tasks: this.tasks(projectId),
      commandLogs: this.commandLogs(projectId),
      runMeta,
      worktrees,
      runs,
      events,
      plannedExternalCalls: this.plannedExternalCalls(members),
      checkpoints: checkpointMap,
      handoffs,
      failedCalls,
      maxConcurrency: this.maxConcurrency,
    };
  }

  updateInProgress?: () => boolean;
  hasRunningWork() {
    return this.activeRuns.size > 0 || this.restoringProjects.size > 0
      || Boolean(this.studio.store.db.prepare("SELECT 1 FROM studio_runs WHERE state='RUNNING' LIMIT 1").get());
  }

  assertProjectIdle(projectId: string) {
    if (this.updateInProgress?.()) throw new StudioError('BUSY', '正在更新 MESH，请在重启后再试。');
    if (this.restoringProjects.has(projectId)) throw new StudioError('BUSY', '正在回滚文件，请等回滚结束后再继续。');
    if ([...this.activeRuns.values()].some(run => run.projectId === projectId)
      || this.studio.store.db.prepare("SELECT 1 FROM studio_runs WHERE project_id=? AND state='RUNNING' LIMIT 1").get(projectId)) {
      throw new StudioError('BUSY', '项目仍在运行或保存最后的改动，请等待收尾。');
    }
  }

  private async restoreProjectFiles<T>(projectId: string, operation: () => Promise<T>) {
    this.assertProjectIdle(projectId);
    this.restoringProjects.add(projectId);
    try {
      return await operation();
    } finally {
      this.restoringProjects.delete(projectId);
    }
  }

  private runInProject(projectId: string, runId: string) {
    this.studio.project(projectId);
    const run = this.studio.store.db.prepare('SELECT id,prompt,state FROM studio_runs WHERE project_id=? AND id=?')
      .get(projectId, runId) as { id: string; prompt: string; state: string } | undefined;
    if (!run) throw new StudioError('RUN_NOT_FOUND', '未找到该项目中的运行。');
    return run;
  }

  projectContext(projectId: string) {
    const project = this.studio.project(projectId);
    return {
      profile: inspectProjectProfile(project.workspaceDir),
      rules: this.rules.list(projectId),
    };
  }

  addProjectRule(projectId: string, text: string) {
    this.studio.project(projectId);
    return this.rules.add(projectId, text);
  }

  deleteProjectRule(projectId: string, ruleId: string) {
    this.studio.project(projectId);
    return this.rules.remove(projectId, ruleId);
  }

  isRunActive(runId: string): boolean {
    return this.activeRuns.has(runId);
  }

  async draftBrief(projectId: string, rawPrompt: string, options?: { allowPayg?: boolean }) {
    const plain = requiredText(rawPrompt, '需求描述', 4000);
    const project = this.studio.project(projectId);
    const members = this.studio.members(projectId);
    const general = members.find(m => m.role === 'GENERAL_LEADER');
    const profile = inspectProjectProfile(project.workspaceDir);
    const rules = this.rules.list(projectId);
    const workers = members.filter(m => m.role === 'PARTICIPANT' || m.role === 'LEADER');
    const hasReviewer = members.some(m => m.role === 'REVIEWER');

    if (readMemoryCommand(plain)) {
      return { brief: plain, openQuestions: [], profile, rules, usedModel: false };
    }

    const fallbackBrief = () => {
      const lines: string[] = [
        `### 任务目标`,
        plain,
      ];
      if (profile.summaryText) {
        lines.push('', '### 项目背景（平台自动体检）', profile.summaryText);
      }
      if (rules.length) {
        lines.push('', '### 项目长期规则', ...rules.map((r, i) => `${i + 1}. ${r.text}`));
      }
      lines.push(
        '',
        '### 协同与验收要求',
        workers.length >= 2 ? '1. 规划阶段为不同成员划分互不重叠的 `ownedPaths`，避免并行修改同一文件。' : '1. 聚焦核心改动，保持变更清晰最小化。',
        profile.testCommand ? `2. 完成后运行实测命令：\`${profile.testCommand}\` 并确认全部通过。` : '2. 完成后自检逻辑与边界情况并给出简明交付结论。',
        hasReviewer ? '3. 由独立审查员核验真实改动与验收标准后交付。' : '3. 直接输出简洁清晰的最终结果。',
      );
      return {
        brief: lines.join('\n'),
        openQuestions: [] as string[],
        profile,
        rules,
        usedModel: false,
      };
    };

    if (!general) return fallbackBrief();
    const generalModel = this.studio.store.model(general.modelId);
    const bindings = this.studio.accounts.binding(general.id);
    if (!generalModel || generalModel.provider === 'mock') return fallbackBrief();
    const primaryAccount = bindings?.primary ? (() => {
      try { return this.studio.accounts.get(bindings.primary.accountId); } catch { return null; }
    })() : null;
    const isGeneralPayg = primaryAccount
      ? primaryAccount.billingType === 'payg'
      : defaultsToPayg(generalModel.provider);
    if (isGeneralPayg && options?.allowPayg === false) {
      throw new StudioError('PAYG_CONFIRM_REQUIRED', '当前总负责人使用按量付费模型，请显式确认后再调用模型转任务单。');
    }

    const promptText = [
      '你是项目总负责人。请把用户的几句大白话翻译成一份简洁、可直接交给 AI 团队执行的中文任务书。',
      '要求：保留用户真实意图，自动结合下方的项目画像和项目长期规则补齐必要上下文、防冲突分工建议和明确验收标准；只在真正存在重大歧义时提最多 2 个简短确认问题，不要啰嗦。',
      '请只输出 JSON：{"brief":"可直接发送的 Markdown 任务书（400~1200 字）","openQuestions":["可选的简短待确认问题"]}',
      `\n用户大白话：${plain}`,
      profile.summaryText ? `\n自动项目画像：\n${profile.summaryText}` : '',
      profile.guidanceExcerpt ? `\n项目文档摘录：\n${profile.guidanceExcerpt.slice(0, 700)}` : '',
      rules.length ? `\n项目长期规则：\n${rules.map((r, i) => `${i + 1}. ${r.text}`).join('\n')}` : '',
      workers.length ? `\n当前团队成员：${workers.map(w => `${w.name}(${w.function})`).join('、')}` : '',
      formatRuntimeContext({ version: platformVersion(), workMode: project.workMode ?? 'chat', workspaceDir: project.workspaceDir ?? null }, plain),
      formatMemoryContext(this.memories.listApplicable(projectId)),
    ].filter(Boolean).join('\n');

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 35_000);
      try {
        const res = await this.studio.testMember(projectId, general.id, promptText, undefined, undefined, {
          permissionLevel: 'read_only',
          toolMode: 'platform',
          budgetTier: 'lean',
          binding: bindings?.primary,
          signal: controller.signal,
        });
        const cleaned = res.answer.trim().replace(/^```(?:json)?\s*|\s*```$/g, '');
        const parsed = JSON.parse(cleaned) as { brief?: unknown; openQuestions?: unknown };
        if (typeof parsed?.brief === 'string' && parsed.brief.trim().length >= 20) {
          const openQuestions = Array.isArray(parsed.openQuestions)
            ? parsed.openQuestions.filter((q): q is string => typeof q === 'string' && q.trim().length > 0).slice(0, 3)
            : [];
          return { brief: parsed.brief.trim(), openQuestions, profile, rules, usedModel: true };
        }
      } finally {
        clearTimeout(timer);
      }
    } catch {}
    return fallbackBrief();
  }

  async handoffContext(projectId: string, refreshQuota = false): Promise<HandoffContext> {
    const project = this.studio.project(projectId);
    const members = this.studio.members(projectId);
    const db = this.studio.store.db;
    const latestRun = db.prepare('SELECT id, prompt, state, started FROM studio_runs WHERE project_id=? ORDER BY rowid DESC LIMIT 1')
      .get(projectId) as { id: string; prompt: string; state: string; started: string } | undefined;

    let recovery: Awaited<ReturnType<Workflow['checkRecovery']>> | null = null;
    if (latestRun) {
      try {
        recovery = await this.checkRecovery(projectId, latestRun.id, refreshQuota);
      } catch {
        recovery = null;
      }
    }

    const tasks = latestRun
      ? db.prepare('SELECT task_code, task_key, to_member_id, label, status, summary FROM studio_tasks WHERE project_id=? AND run_id=? ORDER BY rowid ASC')
        .all(projectId, latestRun.id) as Array<{ task_code: string; task_key: string; to_member_id: string; label: string; status: string; summary: string | null }>
      : [];

    const steers = latestRun
      ? db.prepare("SELECT kind, text, time FROM studio_events WHERE run_id=? AND kind IN ('USER_STEER', 'STEER_APPLIED') ORDER BY id ASC LIMIT 20")
        .all(latestRun.id) as Array<{ kind: string; text: string; time: string }>
      : [];

    const fileChanges = latestRun
      ? db.prepare('SELECT rel_path, action, member_name FROM studio_file_changes WHERE project_id=? AND run_id=? AND reverted=0 ORDER BY rowid DESC LIMIT 100')
        .all(projectId, latestRun.id) as Array<{ rel_path: string; action: string; member_name: string }>
      : [];

    const worktree = latestRun ? (() => {
      try { return this.worktrees.get(projectId, latestRun.id) ?? null; } catch { return null; }
    })() : null;

    const latestDeliverable = latestRun ? (this.studio.store.deliverables(projectId, latestRun.id)[0] ?? null) : null;

    const pendingApprovals = latestRun
      ? db.prepare("SELECT id, member_name, action, target, reason FROM studio_approvals WHERE project_id=? AND run_id=? AND status='PENDING' ORDER BY rowid ASC LIMIT 20")
        .all(projectId, latestRun.id) as Array<{ id: string; member_name: string; action: string; target: string; reason: string }>
      : [];

    return buildHandoffContext({
      usage: latestRun ? runUsage(db, projectId, latestRun.id) : null,
      project,
      members,
      accounts: this.studio.accounts.list(),
      getBinding: memberId => this.studio.accounts.binding(memberId),
      getModel: modelId => this.studio.store.model(modelId),
      latestRun: latestRun ?? null,
      recovery,
      tasks,
      steers,
      fileChanges,
      worktree,
      latestDeliverable,
      pendingApprovals,
    });
  }

  voiceCorrectionService(projectId: string): VoiceCorrectionServiceInfo {
    this.studio.project(projectId);
    const members = this.studio.members(projectId);
    const { service } = resolveVoiceCorrectionTarget({
      members,
      getBinding: memberId => this.studio.accounts.binding(memberId),
      getAccount: accountId => {
        try { return this.studio.accounts.get(accountId); } catch { return null; }
      },
      getModel: modelId => this.studio.store.model(modelId),
      listAccounts: () => this.studio.accounts.list(),
    });
    return service;
  }

  async correctVoiceTranscript(
    projectId: string,
    rawTranscript: string,
    options?: { existingDraft?: string },
  ): Promise<VoiceCorrectionResult> {
    const original = requiredText(rawTranscript, '语音转写文本', 8000);
    const project = this.studio.project(projectId);
    const members = this.studio.members(projectId);
    const { candidate, service } = resolveVoiceCorrectionTarget({
      members,
      getBinding: memberId => this.studio.accounts.binding(memberId),
      getAccount: accountId => {
        try { return this.studio.accounts.get(accountId); } catch { return null; }
      },
      getModel: modelId => this.studio.store.model(modelId),
      listAccounts: () => this.studio.accounts.list(),
    });

    const buildLocalFallback = (fallbackReason: string | null): VoiceCorrectionResult => {
      const cleaned = localTranscriptCleanup(original) || original;
      return {
        original,
        corrected: cleaned,
        changed: cleaned !== original,
        usedModel: false,
        mode: 'local_rules_only',
        service: fallbackReason ? { ...service, mode: 'local_rules_only', sendsExternally: false } : service,
        changes: buildSimpleTextChanges(original, cleaned),
        risks: detectMeaningRiskChanges(original, cleaned),
        fallbackReason,
      };
    };

    if (!candidate) {
      return buildLocalFallback(null);
    }

    const workspaceName = project.workspaceDir
      ? project.workspaceDir.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || undefined
      : undefined;
    const promptText = buildVoiceCorrectionPrompt(original, {
      projectName: project.name,
      workspaceName,
      existingDraftExcerpt: typeof options?.existingDraft === 'string' && options.existingDraft.trim()
        ? options.existingDraft.trim().slice(0, 240)
        : undefined,
    });

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 25_000);
      try {
        const res = await this.studio.testMember(projectId, candidate.memberId, promptText, undefined, undefined, {
          permissionLevel: 'read_only',
          toolMode: 'platform',
          budgetTier: 'lean',
          binding: candidate.binding,
          signal: controller.signal,
        });
        const parsed = parseVoiceCorrectionModelReply(res.answer, original);
        if (parsed) {
          const corrected = parsed.corrected;
          const changes = parsed.changes.length ? parsed.changes : buildSimpleTextChanges(original, corrected);
          const risks = detectMeaningRiskChanges(original, corrected);
          return {
            original,
            corrected,
            changed: corrected !== original,
            usedModel: true,
            mode: 'model',
            service,
            changes,
            risks,
            fallbackReason: null,
          };
        }
        return buildLocalFallback('模型返回格式未通过校验，已安全回退到本机基础整理并保留原始转写。');
      } finally {
        clearTimeout(timer);
      }
    } catch (error) {
      const detail = error instanceof Error && error.message ? error.message.slice(0, 140) : '模型暂不可用';
      return buildLocalFallback(`AI 纠错暂未完成（${detail}），已安全回退到本机基础整理并保留原始转写。`);
    }
  }

  async approvePlan(projectId: string, runId: string, feedback?: string, options?: { allowPayg?: boolean }) {
    const run = this.runInProject(projectId, runId);
    if (!['PAUSED', 'STOPPED', 'INTERRUPTED'].includes(run.state) || this.activeRuns.has(runId)) {
      throw new StudioError('INVALID_STATE', '当前轮次不处于等待方案确认状态。');
    }
    const row = this.getCheckpoint(runId);
    if (!row) throw new StudioError('NOT_FOUND', '未找到该轮次的检查点。');
    const st = parseCheckpointState(row.state_json, run.prompt);
    if (!st.requirePlanApproval || st.planApproved || st.plan === null
      || row.pause_kind !== 'APPROVAL' || row.blocked_task !== '等待确认执行方案') {
      throw new StudioError('INVALID_STATE', '当前轮次不处于等待方案确认状态。');
    }
    const effectiveDisallowPayg = options?.allowPayg === false || (options?.allowPayg !== true && st.disallowPayg === true);
    if (effectiveDisallowPayg && this.studio.members(projectId).some(member => {
      const binding = this.studio.accounts.binding(member.id)?.primary;
      return binding ? this.studio.accounts.get(binding.accountId).billingType === 'payg'
        : defaultsToPayg(this.studio.store.model(member.modelId)?.provider);
    })) {
      throw new StudioError('PAYG_CONFIRM_REQUIRED', '当前项目包含按量付费成员，请显式确认后再批准执行方案。');
    }
    if (options?.allowPayg === true) st.disallowPayg = false;
    else if (options?.allowPayg === false) st.disallowPayg = true;
    st.planApproved = true;
    const note = typeof feedback === 'string' ? feedback.trim().slice(0, 1200) : '';
    if (note) {
      st.plan = `${st.plan || ''}\n\n【用户批准补充要求】\n${note}`.trim();
      st.combinedPrompt = `${st.combinedPrompt}\n用户批准补充要求：${note}`;
      assertTaskPromptFits(st.combinedPrompt, budgetProfile(normalizeBudgetTier(st.budgetTier)).maxPromptChars - 8000);
    }
    this.studio.store.atomic(() => {
      this.saveCheckpoint(runId, projectId, 'AREAS', st, { pauseKind: 'APPROVAL', blockedTask: row.blocked_task });
      this.push(runId, null, null, 'PLAN_APPROVED', note ? `用户已批准执行方案并补充要求：${note}` : '用户已批准执行方案。');
    });
    await this.resume(projectId, runId, undefined, { force: true, allowPayg: options?.allowPayg });
    return { approved: true, runId };
  }

  async decideStaffing(projectId: string, runId: string, approved: boolean, options?: { allowPayg?: boolean }) {
    if (typeof approved !== 'boolean') throw new StudioError('INVALID_INPUT', '请选择批准或拒绝本轮增员。');
    const run = this.runInProject(projectId, runId);
    const row = this.getCheckpoint(runId);
    if (!['PAUSED', 'STOPPED', 'INTERRUPTED'].includes(run.state) || this.activeRuns.has(runId) || row?.pause_kind !== 'APPROVAL'
      || row.blocked_task !== '等待批准本轮增员') {
      throw new StudioError('INVALID_STATE', '当前轮次不处于等待增员审批状态。');
    }
    const state = parseCheckpointState(row.state_json, run.prompt);
    if (state.staffingDecision !== 'pending') throw new StudioError('INVALID_STATE', '增员申请已处理。');
    const effectiveDisallowPayg = options?.allowPayg === false || (options?.allowPayg !== true && state.disallowPayg === true);
    if (effectiveDisallowPayg && this.studio.members(projectId).some(member => {
      const binding = this.studio.accounts.binding(member.id)?.primary;
      return binding ? this.studio.accounts.get(binding.accountId).billingType === 'payg'
        : defaultsToPayg(this.studio.store.model(member.modelId)?.provider);
    })) {
      throw new StudioError('PAYG_CONFIRM_REQUIRED', '当前项目包含按量付费成员，请显式确认后再继续执行。');
    }
    if (options?.allowPayg === true) state.disallowPayg = false;
    else if (options?.allowPayg === false) state.disallowPayg = true;
    this.studio.store.atomic(() => {
      state.staffingDecision = approved ? 'approved' : 'rejected';
      this.saveCheckpoint(runId, projectId, row.phase, state, { pauseKind: 'APPROVAL', blockedTask: row.blocked_task });
      this.push(runId, null, null, approved ? 'STAFFING_APPROVED' : 'STAFFING_REJECTED',
        approved ? '用户已批准本轮增员。' : '用户已拒绝增员，本轮继续使用现有成员。');
    });
    await this.resume(projectId, runId, undefined, { force: true, allowPayg: options?.allowPayg });
    return { approved, runId };
  }

  runEvidence(projectId: string, runId: string, limit: number, offset: number) {
    this.runInProject(projectId, runId);
    return this.evidence.runView(projectId, runId, limit, offset);
  }

  steer(projectId: string, runId: string, input: string) {
    const text = requiredText(input, '纠偏指令', 2000);
    const active = this.activeRuns.get(runId);
    const db = this.studio.store.db;
    if (!db.prepare('SELECT id FROM studio_runs WHERE id=? AND project_id=?').get(runId, projectId)) {
      throw new StudioError('RUN_NOT_FOUND', '未找到该轮次。');
    }
    if (active?.projectId !== projectId || active.abortController.signal.aborted
      || !db.prepare("SELECT id FROM studio_runs WHERE id=? AND state='RUNNING'").get(runId)) {
      throw new StudioError('INVALID_STATE', '仅可在任务运行时发送纠偏指令。');
    }
    if (active.state.textOnly) throw new StudioError('INVALID_STATE','本条消息已经发出，请等待回复后另发一条消息。');
    if ((active.state.pendingSteers?.length ?? 0) >= 8) throw new StudioError('INVALID_INPUT', '已有 8 条纠偏等待处理。');
    const item = { id: randomUUID(), text };
    const pending = [...(active.state.pendingSteers ?? []), item];
    this.studio.store.atomic(() => {
      db.prepare('UPDATE studio_checkpoints SET state_json=?, updated_at=? WHERE run_id=?')
        .run(JSON.stringify({ ...active.state, pendingSteers: pending }), new Date().toISOString(), runId);
      this.push(runId, null, null, 'USER_STEER', text);
    });
    active.state.pendingSteers = pending;
    return { id: item.id, queued: true };
  }

  runWorktree(projectId: string, runId: string) {
    const run = this.runInProject(projectId, runId);
    const row = this.worktrees.get(projectId, runId);
    if (!row) throw new StudioError('WORKTREE_NOT_FOUND', '该运行没有 Git 工作树。');
    return run.state === 'RUNNING' || this.activeRuns.has(runId) ? row : this.worktrees.describe(row);
  }

  async changeRunWorktree(projectId: string, runId: string, action: 'preview' | 'merge' | 'preserve' | 'discard', options?: { force?: boolean }) {
    const run = this.runInProject(projectId, runId);
    if (action === 'merge' && parseCheckpointState(this.getCheckpoint(runId)?.state_json, run.prompt).teamFileScope) {
      throw new StudioError('TEAM_SCOPE', '远程任务补丁须由创建者在本机审阅并手工合并。');
    }
    const row = this.worktrees.get(projectId, runId);
    if (!row) throw new StudioError('WORKTREE_NOT_FOUND', '该运行没有 Git 工作树。');
    if (run.state === 'RUNNING' || this.activeRuns.has(runId)) {
      throw new StudioError('BUSY', '请等待本轮运行暂停或结束，再操作任务工作树。');
    }
    const root = action === 'merge' || !existsSync(row.worktreePath) ? row.repoPath : row.worktreePath;
    const release = await workspaceWriteGate.acquire(runId, undefined, root);
    try {
      const result = this.studio.store.atomic(() => {
        const latest = this.runInProject(projectId, runId);
        if (latest.state === 'RUNNING' || this.activeRuns.has(runId)) {
          throw new StudioError('BUSY', '请等待本轮运行暂停或结束，再操作任务工作树。');
        }
        const current = this.worktrees.get(projectId, runId);
        if (!current) throw new StudioError('WORKTREE_NOT_FOUND', '该运行没有 Git 工作树。');
        try {
          const approved = (action === 'merge' || action === 'preview') && this.studio.store.deliverables(projectId, runId)
            .find(version => version.reviewStatus === 'approved' && version.checkMethod !== 'self');
          const approvedTree = approved ? this.studio.store.deliverable(projectId, runId, { versionNo: approved.versionNo })
            ?.approvalMeta.snapshotTree : undefined;
          return this.worktrees.change(current, action, options?.force === true, approvedTree);
        } catch (error) {
          // Conflict and post-merge cleanup errors include the state saved during this transaction.
          if (error instanceof StudioError && ['WORKTREE_CONFLICT', 'WORKTREE_CLEANUP_FAILED'].includes(error.code)) return error;
          throw error;
        }
      });
      if (result instanceof StudioError) throw result;
      return result;
    } finally {
      release();
    }
  }

  runSnapshots(projectId: string, runId: string) {
    this.runInProject(projectId, runId);
    const snapshots = this.snapshots.list(projectId, runId);
    return {
      runId,
      snapshots,
      revertibleCount: snapshots.find(s => !s.reverted)?.canRevert ? snapshots.filter(s => s.canRevert).length : 0,
    };
  }

  private persistPendingRevert(
    projectId: string,
    runId: string,
    runPrompt: string,
    pending: PendingRevertSnapshot | null,
    expectedSnapshotId?: string,
    fallbackPhase = 'REVISION',
  ) {
    this.studio.store.atomic(() => {
      const cp = this.getCheckpoint(runId);
      if (cp) {
        const st = parseCheckpointState(cp.state_json, runPrompt);
        if (pending === null && expectedSnapshotId && st.pendingRevertSnapshot?.snapshotId !== expectedSnapshotId) return;
        st.pendingRevertSnapshot = pending;
        this.saveCheckpoint(runId, projectId, cp.phase, st, {
          pauseKind: cp.pause_kind as PauseKind | null,
          blockedProvider: cp.blocked_provider,
          blockedModel: cp.blocked_model,
          blockedMemberId: cp.blocked_member_id,
          blockedTask: cp.blocked_task,
          resetAt: cp.reset_at,
        });
      } else if (pending !== null) {
        const active = this.activeRuns.get(runId);
        const st = active ? active.state : emptyCheckpointState(runPrompt, '');
        st.pendingRevertSnapshot = pending;
        this.saveCheckpoint(runId, projectId, fallbackPhase, st);
      }
    });
  }

  private reconcilePendingRevert(
    projectId: string,
    runId: string,
    runPrompt: string,
    state: RunCheckpointState | null | undefined,
  ): PendingRevertSnapshot | null {
    const pending = state?.pendingRevertSnapshot ?? null;
    if (!pending?.snapshotId || !state) return null;
    const row = this.studio.store.db
      .prepare('SELECT reverted FROM studio_step_snapshots WHERE project_id=? AND run_id=? AND id=?')
      .get(projectId, runId, pending.snapshotId) as { reverted?: number } | undefined;
    if (row && Number(row.reverted) === 1) {
      state.pendingRevertSnapshot = null;
      const active = this.activeRuns.get(runId);
      if (active?.state.pendingRevertSnapshot?.snapshotId === pending.snapshotId) {
        active.state.pendingRevertSnapshot = null;
      }
      this.persistPendingRevert(projectId, runId, runPrompt, null, pending.snapshotId);
      return null;
    }
    return pending;
  }

  async revertLastStep(projectId: string, runId: string, snapshotId?: string) {
    const run = this.runInProject(projectId, runId);
    return this.restoreProjectFiles(projectId, async () => {
      const preCp = this.getCheckpoint(runId);
      if (preCp) {
        this.reconcilePendingRevert(projectId, runId, run.prompt, parseCheckpointState(preCp.state_json, run.prompt));
      }
      this.worktrees.executionPath(projectId, runId);
      const res = await this.snapshots.revertStep(projectId, runId, snapshotId, {
        onCommitted: (revertedId) => {
          this.persistPendingRevert(projectId, runId, run.prompt, null, revertedId);
        },
      });
      if (res.reverted) {
        this.persistPendingRevert(projectId, runId, run.prompt, null, res.snapshotId);
      }
      const fileList = res.files.map(f => `${f.action} ${f.path}`).slice(0, 8).join('、');
      this.push(runId, null, null, 'STEP_REVERTED',
        `已回滚步骤 #${res.stepSeq}（${res.memberName} · ${res.label}），还原 ${res.files.length} 个文件${fileList ? `：${fileList}` : ''}。`);
      return res;
    });
  }

  runCheckpoint(projectId: string, runId: string) {
    const run = this.runInProject(projectId, runId);
    const row = this.getCheckpoint(runId);
    const state = row ? parseCheckpointState(row.state_json, run.prompt) : null;
    const pendingRevert = this.reconcilePendingRevert(projectId, runId, run.prompt, state);
    const members = state ? activeRunMembers(this.studio.members(projectId), state) : this.studio.members(projectId);
    const hasReviewer = members.some(member => member.role === 'REVIEWER' && (state?.reviewerAtStart === undefined || state.reviewerAtStart === member.id));
    const selfCheck = state?.checkMode === 'self';
    const leads = members.filter(member => member.role === 'LEADER' || (member.role === 'GENERAL_LEADER'
      && members.some(worker => worker.leaderId === member.id)));
    const tasks = this.studio.store.db.prepare('SELECT task_key,status FROM studio_tasks WHERE project_id=? AND run_id=? ORDER BY rowid')
      .all(projectId, runId);
    const taskState = Object.fromEntries(tasks.map(task => [String(task.task_key), String(task.status)]));
    const status = (done: boolean, applicable: boolean, key?: string) => {
      if (done) return 'completed';
      if (!applicable) return 'skipped';
      if (key && run.state === 'RUNNING' && ['SENT', 'RECEIVED', 'IN_PROGRESS', 'WAITING_APPROVAL'].includes(taskState[key])) return 'running';
      return 'pending';
    };
    const aggregate = (states: string[]) => {
      const applicable = states.filter(value => value !== 'skipped');
      if (!applicable.length) return 'skipped';
      if (applicable.every(value => value === 'completed')) return 'completed';
      return applicable.some(value => value === 'running' || value === 'completed') && run.state === 'RUNNING' ? 'running' : 'pending';
    };
    const areas = leads.map(lead => {
      const area = state?.areas[lead.id];
      const workers = members.filter(member => member.role === 'PARTICIPANT' && member.leaderId === lead.id);
      return {
        memberId: lead.id,
        status: status(Boolean(area?.scope), !area?.skipped, `lead:${lead.id}:scope`),
        taskPlan: area?.taskPlan ?? null,
        workers: workers.map(member => ({
          memberId: member.id,
          status: status(Boolean(area?.workerResults[member.id]), !area?.skipped && !area?.workerSkipped[member.id], `worker:${member.id}:work`),
          exchangeStatus: status(Boolean(area?.peerExchanges?.[member.id]), workers.length >= 2 && !area?.report && !area?.skipped, `worker:${member.id}:exchange`),
        })),
      };
    });
    return {
      runId, runState: run.state, phase: row?.phase ?? null, savedAt: row?.updated_at ?? null,
      pauseKind: row?.pause_kind ?? null,
      deadlineAt: state?.deadlineAt ?? null,
      pendingRevertSnapshot: pendingRevert,
      canResume: this.canResumeFrom(run.state, runId, Boolean(row), state) && state?.staffingDecision !== 'pending'
        && !(state?.requirePlanApproval && state.plan !== null && !state.planApproved),
      checkMode: state?.checkMode ?? 'project',
      taskPlan: state?.taskPlan ?? null,
      difficultyAssessment: state?.difficultyAssessment ?? null,
      staffingDecision: state?.staffingDecision ?? null,
      addedMemberIds: state?.addedMemberIds ?? [],
      stages: [
        { key: 'plan', status: status(state?.plan != null, hasReviewer || leads.length > 0, 'general:plan') },
        { key: 'decompose', status: aggregate(areas.map(area => area.status)), areas },
        { key: 'execute', status: aggregate(areas.flatMap(area => area.workers.map(worker => worker.status))), areas },
        { key: 'exchange', status: aggregate(areas.flatMap(area => area.workers.map(worker => worker.exchangeStatus))), areas },
        { key: 'summary', status: status(state?.candidate != null, true, state?.directExecution ? 'general:direct_exec' : leads.length || hasReviewer ? 'general:summary' : 'general:solo') },
        { key: 'review', status: status(state?.review1 != null, selfCheck || hasReviewer, selfCheck ? 'general:self_check:0' : 'reviewer:assess1') },
      ],
    };
  }

  private canResumeFrom(runState: string, runId: string, hasCheckpoint: boolean, state?: RunCheckpointState | null) {
    return !this.activeRuns.has(runId)
      && !state?.textOnly && !state?.pendingRevertSnapshot
      && (runState === 'PAUSED' || runState === 'INTERRUPTED' || (runState === 'STOPPED' && hasCheckpoint));
  }

  async checkRecovery(projectId: string, runId: string, refresh = true) {
    const members = this.studio.members(projectId);
    const db = this.studio.store.db;
    const run = db.prepare('SELECT id, prompt, state, started FROM studio_runs WHERE id=? AND project_id=?')
      .get(runId, projectId) as { id: string; prompt: string; state: string; started: string } | undefined;
    if (!run) throw new StudioError('RUN_NOT_FOUND', '未找到对应的运行记录。');

    const stored = this.getCheckpoint(runId);
    const row = stored ?? this.legacyCheckpointRow(projectId, runId, run.prompt);
    const state = parseCheckpointState(row.state_json, run.prompt);
    const rem = this.remainingExternalCalls(members, state);
    const handoffs = db.prepare('SELECT * FROM studio_handoffs WHERE run_id=? ORDER BY created_at DESC').all(runId) as HandoffRow[];

    const pendingRevert = this.reconcilePendingRevert(projectId, runId, run.prompt, state);
    const waitingForApproval = state.staffingDecision === 'pending'
      || (state.requirePlanApproval && state.plan !== null && !state.planApproved);
    let canResume = !pendingRevert && !waitingForApproval && this.canResumeFrom(run.state, runId, Boolean(stored), state);
    let recovered: boolean | null = null;
    let mode: 'ready' | 'model_switched' | 'quota_recovered' | 'quota_exhausted' | 'quota_unknown' | 'not_resumable' = canResume ? 'ready' : 'not_resumable';
    let reason = pendingRevert
      ? `存在越界修改且自动回滚失败的待恢复快照（${pendingRevert.outside.join('、')}），请先完成快照回滚确认后再续跑。`
      : state.textOnly ? '本次纯文本授权已结束，请在桌面重新发送。'
      : waitingForApproval ? '请先处理本轮正在等待的审批。'
      : canResume ? '可以从当前检查点继续执行剩余任务。' : '当前运行状态不需要续跑。';
    let quota: ProviderQuota | null = null;
    let resetAt = row.reset_at;

    if (canResume && row.pause_kind === 'QUOTA' && isExternalProvider(row.blocked_provider)) {
      const blockedMember = row.blocked_member_id ? members.find(m => m.id === row.blocked_member_id) : undefined;
      const currentMemberModel = blockedMember ? this.studio.store.model(blockedMember.modelId) : undefined;
      const accounts = this.studio.accounts;
      const bindings = blockedMember ? accounts.binding(blockedMember.id) : null;
      const binding = bindings?.primary;
      const primaryAccount = binding ? accounts.get(binding.accountId) : null;
      const backupList = (bindings?.backups?.length ? bindings.backups : (bindings?.backup ? [bindings.backup] : []))
        .filter(b => b.autoSwitchOnQuota && ((!state.untrustedTrigger && !state.disallowPayg) || accounts.get(b.accountId).billingType !== 'payg'));
      const boundProviders = new Set<string>([
        ...(primaryAccount ? [primaryAccount.providerId] : []),
        ...backupList.map(b => { try { return accounts.get(b.accountId).providerId; } catch { return ''; } }).filter(Boolean),
      ]);
      const stillOnBlockedProvider = blockedMember
        ? (currentMemberModel?.provider === row.blocked_provider || boundProviders.has(row.blocked_provider))
        : rem.providers.includes(row.blocked_provider);

      if (!stillOnBlockedProvider) {
        recovered = true;
        mode = 'model_switched';
        reason = '受阻成员已切换到其他可用模型，可直接从检查点续跑。';
      } else {
        quota = binding && primaryAccount
          ? await accounts.quota(primaryAccount, binding.modelId, refresh)
          : await this.quotaChecker(row.blocked_provider, { refresh, model: currentMemberModel?.model || row.blocked_model || undefined });
        const exhaustedCandidates: QuotaResetCandidate[] = [];
        let backupAvailable = false;
        const exhaustedPools = new Set<string>();
        if (primaryAccount && quota?.available === false) {
          exhaustedPools.add(primaryAccount.quotaPoolId);
          exhaustedCandidates.push({
            provider: primaryAccount.providerId,
            model: binding!.modelId,
            resetAt: quota.resetAt ?? state.accountBlocks?.[primaryAccount.quotaPoolId]?.resetAt ?? null,
          });
        }
        for (const candidate of backupList) {
          const account = accounts.get(candidate.accountId);
          if (account.status === 'connected' && account.models.some(model => model.id === candidate.modelId)) {
            const blocked = state.accountBlocks?.[account.quotaPoolId];
            const backupQuota = await accounts.quota(account, candidate.modelId, refresh);
            if (backupQuota?.available === false) {
              exhaustedPools.add(account.quotaPoolId);
              exhaustedCandidates.push({
                provider: account.providerId,
                model: candidate.modelId,
                resetAt: backupQuota.resetAt ?? blocked?.resetAt ?? null,
              });
            }
            if (backupQuota?.available !== false && (!blocked || backupQuota?.available === true ||
              Boolean(blocked.resetAt && Date.parse(blocked.resetAt) <= Date.now()))) {
              backupAvailable = true;
              break;
            }
          }
        }
        const canonicalReset = pickCanonicalQuotaReset(exhaustedCandidates);
        resetAt = canonicalReset?.resetAt ?? quota?.resetAt ?? resetAt;
        if (!backupAvailable && quota?.available === false && blockedMember && binding) {
          const triedIds = new Set([binding.accountId, ...backupList.map(candidate => candidate.accountId)]);
          const peerCandidates = await this.projectPeerFallbackCandidates(projectId, blockedMember, triedIds, exhaustedPools, refresh);
          if (peerCandidates.length > 0) {
            backupAvailable = true;
          } else {
            const candidates = await this.automaticFallbackCandidates(
              projectId, blockedMember, members.find(member => member.role === 'GENERAL_LEADER'),
              triedIds, exhaustedPools, refresh,
            );
            backupAvailable = candidates.length > 0;
          }
        }
        if (backupAvailable && quota?.available !== true) {
          recovered = true;
          mode = 'model_switched';
          reason = '已找到可接手的备用账号，可以从检查点继续。';
        } else if (quota?.available === true) {
          recovered = true;
          mode = 'quota_recovered';
          reason = '官方实时额度显示已恢复，原成员将自动取回任务并从检查点续跑。';
        } else if (quota?.available === false) {
          canResume = false;
          recovered = false;
          mode = 'quota_exhausted';
          reason = resetAt
            ? `官方实时额度仍未恢复（预计重置：${resetAt}）。可等待重置后续跑，或先切换成员模型。`
            : '官方实时额度仍未恢复。可等待重置后续跑，或先切换成员模型。';
        } else {
          recovered = null;
          mode = 'quota_unknown';
          reason = '该服务暂不支持免调用实时额度查询，可手动尝试从检查点续跑或切换成员模型。';
        }
      }
    }

    return {
      runId,
      state: run.state,
      phase: row.phase,
      pauseKind: row.pause_kind,
      blockedProvider: row.blocked_provider,
      blockedModel: row.blocked_model,
      blockedMemberId: row.blocked_member_id,
      blockedTask: row.blocked_task,
      resetAt,
      canResume,
      pendingRevertSnapshot: pendingRevert,
      recovered,
      mode,
      reason,
      quota,
      remainingExternalCalls: rem.callsByProvider,
      requiredProviders: rem.providers,
      completedSteps: rem.completedSteps,
      totalSteps: rem.totalSteps,
      handoffs,
    };
  }

  private async projectPeerFallbackCandidates(
    projectId: string,
    member: Member,
    triedAccountIds: ReadonlySet<string>,
    triedQuotaPools: ReadonlySet<string>,
    refresh = false,
  ): Promise<Array<{ binding: AccountBinding; peerId: string; peerName: string }>> {
    if (member.role === 'REVIEWER') return [];
    const accounts = this.studio.accounts;
    const rolePriority: Record<Member['role'], number> = {
      LEADER: 0,
      PARTICIPANT: 1,
      GENERAL_LEADER: 2,
      REVIEWER: 9,
    };
    const peers = this.studio.members(projectId)
      .filter(m => m.id !== member.id && m.role !== 'REVIEWER')
      .sort((a, b) => rolePriority[a.role] - rolePriority[b.role]);
    if (!peers.length) return [];

    const seenAccounts = new Set<string>();
    const rawPeers: Array<{ peer: Member; binding: AccountBinding; account: ReturnType<typeof accounts.get> }> = [];
    for (const peer of peers) {
      const primary = accounts.binding(peer.id)?.primary;
      if (!primary) continue;
      if (triedAccountIds.has(primary.accountId) || seenAccounts.has(primary.accountId)) continue;
      let acc: ReturnType<typeof accounts.get>;
      try {
        acc = accounts.get(primary.accountId);
      } catch {
        continue;
      }
      if (acc.status !== 'connected' || acc.providerId === 'mock' || acc.billingType === 'payg') continue;
      if (triedQuotaPools.has(acc.quotaPoolId)) continue;
      seenAccounts.add(primary.accountId);
      rawPeers.push({ peer, binding: primary, account: acc });
    }
    if (!rawPeers.length) return [];

    const checked = await Promise.all(rawPeers.map(async item => {
      const quota = await accounts.quota(item.account, item.binding.modelId, refresh).catch(() => null);
      const remainPcts = (quota?.windows ?? [])
        .map(w => w.remainingPercent)
        .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
      const minRemain = remainPcts.length ? Math.min(...remainPcts) : 50;
      return { ...item, quota, minRemain };
    }));

    return checked
      .filter(item => item.quota?.available !== false)
      .sort((a, b) => b.minRemain - a.minRemain || rolePriority[a.peer.role] - rolePriority[b.peer.role])
      .map(item => ({
        binding: item.binding,
        peerId: item.peer.id,
        peerName: item.peer.name,
      }));
  }

  private async automaticFallbackCandidates(
    projectId: string,
    member: Member,
    general: Member | undefined,
    triedAccountIds: ReadonlySet<string>,
    triedQuotaPools: ReadonlySet<string>,
    refresh = false,
    ignoreProjectFlag = false,
  ): Promise<AccountBinding[]> {
    if (!ignoreProjectFlag && !this.studio.project(projectId)?.autoFallbackAccounts) return [];
    const accounts = this.studio.accounts;
    const generalBinding = general ? accounts.binding(general.id)?.primary : null;
    const generalProvider = generalBinding?.providerId ?? (general ? this.studio.store.model(general.modelId)?.provider : undefined);
    const allConnected = accounts.list().filter(acc =>
      acc.status === 'connected'
      && acc.providerId !== 'mock'
      && acc.billingType !== 'payg'
      && !triedAccountIds.has(acc.id)
      && !triedQuotaPools.has(acc.quotaPoolId)
      && (member.role !== 'REVIEWER' || acc.providerId !== generalProvider),
    );
    if (!allConnected.length) return [];

    const withQuota = await Promise.all(allConnected.map(async acc => ({
      ...acc,
      quota: await accounts.quota(acc, undefined, refresh).catch(() => null),
    })));
    const eligible = withQuota.filter(acc => acc.quota?.available !== false);
    if (!eligible.length) return [];

    const ranked = rankAccountModels({
      role: member.role,
      memberName: member.name,
      memberFunction: member.function,
      accounts: eligible,
      general: generalBinding ? { providerId: generalBinding.providerId, modelId: generalBinding.modelId } : undefined,
    });

    const dynamicCandidates: AccountBinding[] = [];
    const seenAcc = new Set<string>();
    for (const rec of ranked) {
      const accId = rec.account?.id;
      const provId = rec.account?.providerId;
      const modId = rec.model?.id;
      if (!accId || !provId || !modId || seenAcc.has(accId)) continue;
      seenAcc.add(accId);
      dynamicCandidates.push({
        accountId: accId,
        providerId: provId,
        modelId: modId,
        effort: rec.effort || 'medium',
      });
    }
    for (const acc of eligible) {
      if (seenAcc.has(acc.id)) continue;
      const avail = acc.models.find(m => !(acc.unavailableModels ?? []).includes(m.id));
      if (!avail) continue;
      seenAcc.add(acc.id);
      dynamicCandidates.push({
        accountId: acc.id,
        providerId: acc.providerId,
        modelId: avail.id,
        effort: avail.efforts?.[0] || 'medium',
      });
    }
    return dynamicCandidates;
  }

  private validateTeam(projectId: string) {
    const members = this.studio.members(projectId);
    const reviewer = members.find(m => m.role === 'REVIEWER');
    const general = members.find(m => m.role === 'GENERAL_LEADER');
    const leaders = members.filter(m => m.role === 'LEADER' || (m.role === 'GENERAL_LEADER' && members.some(w => w.leaderId === m.id)));
    const participants = members.filter(m => m.role === 'PARTICIPANT');
    if (!general) {
      throw new StudioError('TEAM_INCOMPLETE', '请配置总负责人。');
    }
    return { members, reviewer, general, leaders, participants };
  }

  private buildCloudRun(
    bound: Set<ExternalProvider>,
    plannedTotal: number,
    consent: { providers?: unknown; limit?: unknown } | undefined,
    runId: string,
    state: RunCheckpointState,
  ): CloudRun | undefined {
    if (!bound.size) return undefined;
    // 默认无人工调用次数限制、无需额外勾选同意（额度由用户自己的模型账号管理）
    if (!consent || consent.limit === undefined || consent.limit === null) {
      state.budgetTotal = null;
      state.budgetSpent = 0;
      return createCloudRun(bound, Number.POSITIVE_INFINITY, (_remaining, spent) => {
        state.budgetSpent = spent ?? 0;
      });
    }
    if (!Array.isArray(consent.providers) || consent.providers.length !== bound.size
      || new Set(consent.providers).size !== bound.size || !consent.providers.every(provider => bound.has(provider))) {
      throw new StudioError('CLOUD_NOT_AUTHORIZED', '请确认本次运行使用的外部服务和最大调用次数。');
    }
    const limit = intBetween(Number(consent.limit), '外部调用上限', 1, 200);
    if (limit < plannedTotal) {
      throw new StudioError('CLOUD_CALL_LIMIT', '当前预计还需要 ' + plannedTotal + ' 次外部调用。请调整成员模型或调用上限后再开始。');
    }
    state.budgetTotal = limit;
    state.budgetSpent = 0;
    state.budgetProviders = [...bound];
    return createCloudRun(bound, limit, remaining => {
      state.budgetSpent = limit - remaining;
      this.push(runId, null, null, 'CALL_REMAINING', String(remaining));
    });
  }

  private recentDialogueHistory(projectId: string, maxTurns = 4, maxChars = 1800, forMember?: string, linkedMembers?: Member[]): string {
    const audience = linkedMembers ? {
      key: JSON.stringify([forMember ?? null, linkedMembers.map(m => m.id).sort()]),
      visible: (id: string, checkpoint: string | null) => {
        const target = this.restartTarget(id, parseCheckpointState(checkpoint, ''), linkedMembers);
        return target === '' || target === forMember;
      },
    } : undefined;
    return this.studio.store.atomic(() => sessionHistory(this.studio.store.db, projectId, maxTurns, maxChars, audience));
  }

  private executeMemoryCommand(projectId: string, memberId: string, prompt: string, command: NonNullable<ReturnType<typeof readMemoryCommand>>) {
    const id = randomUUID();
    const db = this.studio.store.db;
    this.studio.store.atomic(() => {
      if (db.prepare("SELECT 1 FROM studio_runs WHERE project_id=? AND state='RUNNING'").get(projectId)) {
        throw new StudioError('BUSY', '这个项目正在执行。');
      }
      let reply: string;
      let memoryId = '';
      if (command.kind === 'remember') {
        const memory = this.memories.create({ content: command.content, source: 'conversation', scope: 'global' });
        memoryId = memory.id;
        reply = `已保存到全局记忆（编号 ${memory.id}）。\n\n${memory.content}`;
      } else {
        const last = db.prepare(`
          SELECT e.text FROM studio_events e JOIN studio_runs r ON r.id=e.run_id
          WHERE r.project_id=? AND e.kind='MEMORY_COMMAND' AND e.text <> ''
          ORDER BY e.id DESC LIMIT 1
        `).get(projectId);
        const memory = typeof last?.text === 'string' ? this.memories.disableApplicable(last.text, projectId) : undefined;
        reply = memory
          ? `已停用本项目对话最近保存的记忆（编号 ${memory.id}）。`
          : '本项目对话最近保存的记忆已不可用。你可以在「用户设置 → 全局记忆」中选择要停用的条目。';
      }
      db.prepare("INSERT INTO studio_runs VALUES (?, ?, ?, 'COMPLETED', ?, ?)").run(id, projectId, prompt, reply, new Date().toISOString());
      this.push(id, null, memberId, 'USER', prompt);
      this.push(id, null, null, 'MEMORY_COMMAND', memoryId);
      this.push(id, memberId, null, 'FINAL_REPLY', reply);
    });
    return id;
  }

  private requireTeamLease(scope: RunOptions['teamFileScope']) {
    if (scope && !this.teamLease?.(scope.taskId)) throw new StudioError('TEAM_LEASE', '当前任务没有有效的执行电脑授权。');
  }

  start(
    projectId: string,
    text: string,
    previousId?: string,
    consent?: { providers?: unknown; limit?: unknown },
    runOptions?: RunOptions,
    replayedFromRunId?: string | null,
    desktopTextOnly?: {accountId: unknown; modelId: unknown},
  ) {
    const teamScope = runOptions?.teamFileScope;
    this.requireTeamLease(teamScope);
    if (teamScope && (!teamScope.paths.length || runOptions?.autoWorktree !== true || runOptions.permissionLevel !== 'workspace'
        || runOptions.toolMode !== 'platform' || runOptions.allowHostWide || runOptions.allowNativeSubagents
        || !runOptions.disallowPayg || !runOptions.unattended)) {
      throw new StudioError('TEAM_SCOPE', '远程任务需要隔离副本、固定文件范围和平台文件工具。');
    }
    const prompt = requiredText(text, '项目提示词', 128 * 1024);
    const project = this.studio.project(projectId);
    const { members, reviewer, general, leaders, participants } = this.validateTeam(projectId);
    const linkedSessions = this.nativeSessionsForProject(projectId);
    const linkedSession = linkedSessions[0];
    const sessionTargetMemberId = runOptions?.sessionTargetMemberId;
    let textGrant: TextGrant | undefined;
    if (desktopTextOnly) {
      if (teamScope || previousId || replayedFromRunId || linkedSessions.length || sessionTargetMemberId
          || runOptions?.disallowPayg || runOptions?.unattended || runOptions?.untrustedTrigger
          || runOptions?.iterationBindings || runOptions?.autoWorktree || runOptions?.allowNativeSubagents
          || runOptions?.allowHostWide || runOptions?.requirePlanApproval || runOptions?.customPolicy
          || (runOptions?.permissionLevel && runOptions.permissionLevel !== 'read_only')
          || (runOptions?.toolMode && runOptions.toolMode !== 'platform')
          || (runOptions?.checkMode && runOptions.checkMode !== 'project')
          || !['auto','fast_direct'].includes(runOptions?.executionMode ?? 'auto')) {
        throw new StudioError('TEXT_UNAVAILABLE','无工具通道只允许本机单人只读聊天，不能用于项目操作、远程任务或自动执行。');
      }
      textGrant = this.studio.textGrant(projectId, general.id);
      if (desktopTextOnly.accountId !== textGrant.binding.accountId || desktopTextOnly.modelId !== textGrant.binding.modelId) {
        throw new StudioError('TEXT_UNAVAILABLE','请刷新项目并重新确认所选账号和模型。');
      }
    }
    const develop = runOptions?.sessionDevelopment === true;
    const sessionTeam = linkedSessions.length > 0 && (members.length > 1 || Boolean(sessionTargetMemberId));
    if (develop && (linkedSessions.length < 2 || !reviewer || sessionTargetMemberId || project.workMode !== 'work' || !project.workspaceDir || runOptions?.autoWorktree !== true || runOptions.permissionLevel !== 'workspace' || runOptions.toolMode !== 'platform' || runOptions.checkMode !== 'independent' || !runOptions.disallowPayg || runOptions.allowHostWide || runOptions.allowNativeSubagents || runOptions.executionMode !== 'team')) throw new StudioError('NATIVE_SESSION_PERMISSION','对话协作开发需要独立复核和受限 Git 工作副本。');
    if (sessionTargetMemberId && (!sessionTeam || !members.some(member => member.id === sessionTargetMemberId && member.role !== 'REVIEWER'))) {
      throw new StudioError('NATIVE_SESSION_MISMATCH', '请选择此对话小组中的一位成员。');
    }
    if (linkedSession) {
      if (runOptions?.untrustedTrigger === true || runOptions?.unattended || teamScope) {
        throw new StudioError('NATIVE_SESSION_TRIGGER', '已有原生对话只能由用户手动在本机启动。');
      }
      if ((reviewer && linkedSessions.length < 2) || leaders.some(member => member.id !== general.id) || members.filter(m => m.role !== 'REVIEWER').length > 4 || project.autoStaffing || linkedSessions.some(session => {
        const member = members.find(item => item.id === session.member_id);
        const binding = member && this.studio.accounts.binding(member.id);
        const model = member && this.studio.store.model(member.modelId);
        return model?.id !== session.model_id || model.provider !== session.provider
          || binding?.primary?.accountId !== session.account_id || binding?.backups?.length || binding?.backup;
      })) {
        throw new StudioError('NATIVE_SESSION_MISMATCH', '对话小组的每位成员须保留原 AI 账号和会话。');
      }
      if (!sessionTeam && linkedSession.work_dir && project.workspaceDir
        && resolve(project.workspaceDir) !== resolve(linkedSession.work_dir)) {
        throw new StudioError('NATIVE_SESSION_MISMATCH', '单 AI 对话接续须保留原工作目录。');
      }
      if (runOptions?.autoWorktree === true && !develop) {
        throw new StudioError('NATIVE_SESSION_WORKTREE', '原生对话必须在原工作目录续聊，不能为同一会话创建新的隔离工作树。');
      }
      if (runOptions?.requirePlanApproval === true) {
        throw new StudioError('NATIVE_SESSION_APPROVAL', '原生对话接续目前不支持先生成独立计划再恢复；请关闭计划审批后发送。');
      }
      if (runOptions?.permissionLevel && !['workspace', 'read_only'].includes(runOptions.permissionLevel)) {
        throw new StudioError('NATIVE_SESSION_PERMISSION', '继续本机 AI 对话仅支持只读或工作区权限。');
      }
    }
    const checkMode: CheckMode = runOptions?.checkMode === 'self' || runOptions?.checkMode === 'independent'
      ? runOptions.checkMode : 'project';
    if (checkMode === 'independent' && !reviewer) {
      throw new StudioError('REVIEWER_REQUIRED', '独立 AI 复核需要先为项目配置审查员，或选择同一 AI 自检。');
    }
    const memoryCommand = readMemoryCommand(prompt);
    if (memoryCommand && (develop || sessionTeam)) throw new StudioError('READ_ONLY_DENIED','请在设置中管理记忆，原对话消息不能修改全局记忆。');
    if (memoryCommand && !replayedFromRunId && !previousId && !runOptions?.unattended) {
      if (textGrant || runOptions?.permissionLevel === 'read_only' || runOptions?.untrustedTrigger) {
        throw new StudioError('READ_ONLY_DENIED', '只读模式下不允许写入或停用全局记忆。');
      }
      return this.executeMemoryCommand(projectId, general.id, prompt, memoryCommand);
    }

    const simpleTask = !sessionTeam && !teamScope && !previousId && runOptions?.executionMode !== 'team'
      && smartDifficulty(prompt) === 'simple';
    const simpleDirect = simpleTask && (!runOptions?.executionMode || runOptions.executionMode === 'auto');
    const billableMembers = sessionTargetMemberId ? members.filter(member => member.id === sessionTargetMemberId)
      : simpleDirect ? members.filter(m => m === general || (m === reviewer && checkMode !== 'self'))
      : checkMode === 'self' && reviewer ? members.filter(member => member.id !== reviewer.id) : members;
    const bound = new Set(billableMembers.flatMap(member => {
      const binding = this.studio.accounts.binding(member.id);
      const extra = (binding?.backups?.length ? binding.backups : (binding?.backup ? [binding.backup] : [])).map(b => b.providerId);
      return [this.studio.store.model(member.modelId)?.provider, ...extra];
    }).filter(isExternalProvider));
    const planned = Object.values(this.plannedExternalCalls(billableMembers)).reduce((sum, calls) => sum + calls, 0)
      + Number(checkMode === 'self' && isExternalProvider(this.studio.store.model(general.modelId)?.provider))
      + Number(billableMembers.length === 1 && (runOptions?.requirePlanApproval === true || project.autoStaffing === true)
        && isExternalProvider(this.studio.store.model(general.modelId)?.provider));
    const db = this.studio.store.db;
    const id = teamScope?.taskId ?? randomUUID();

    const prior = this.studio.store.atomic(() => {
      this.assertProjectIdle(projectId);
      const priorRow = previousId ? db.prepare("SELECT id FROM studio_runs WHERE id=? AND project_id=? AND state='REJECTED'").get(previousId, projectId) : undefined;
      if (previousId && !priorRow) throw new StudioError('INVALID_REVISION', '请选择本项目被否决的提交。');
      return priorRow ? String(db.prepare("SELECT text FROM studio_events WHERE run_id=? AND kind='REJECTED' ORDER BY id DESC LIMIT 1").get(previousId)?.text ?? '') : '';
    });

    const untrustedTrigger = runOptions?.untrustedTrigger === true;
    const disallowPayg = runOptions?.disallowPayg === true;
    if (disallowPayg && billableMembers.some(member => {
      const binding = this.studio.accounts.binding(member.id)?.primary;
      return (binding ? this.studio.accounts.get(binding.accountId).providerId : this.studio.store.model(member.modelId)?.provider) === 'deepseek-harness';
    })) throw new StudioError('PAYG_CONFIRM_REQUIRED', '项目已禁止按量付费。DeepSeek Harness 默认模型会扣开放平台余额，已在启动前拦截。查看模型目录不代表拥有免费订阅。', {provider:'deepseek-harness', billingType:'payg', stage:'billing'});
    if (disallowPayg && billableMembers.some(member => {
      const binding = this.studio.accounts.binding(member.id)?.primary;
      return binding ? this.studio.accounts.get(binding.accountId).billingType === 'payg'
        : defaultsToPayg(this.studio.store.model(member.modelId)?.provider);
    })) throw new StudioError('PAYG_CONFIRM_REQUIRED', '当前项目包含按量付费成员，请显式确认后再启动。');
    if (untrustedTrigger && billableMembers.some(member => {
      const binding = this.studio.accounts.binding(member.id)?.primary;
      return binding ? this.studio.accounts.get(binding.accountId).billingType === 'payg'
        : defaultsToPayg(this.studio.store.model(member.modelId)?.provider);
    })) throw new StudioError('TRIGGER_PAID_ACCOUNT', '自动触发任务需要用订阅或本地账号，按量账号请手动启动。');
    const permissionLevel: PermissionLevel = untrustedTrigger || (sessionTeam && !develop) ? 'read_only' : runOptions?.permissionLevel !== undefined
      ? normalizePermissionLevel(runOptions.permissionLevel, 'read_only')
      : (project.workMode === 'work' ? 'workspace' : 'read_only');
    const customPolicy = permissionLevel === 'custom' ? sanitizeCustomPolicy(runOptions?.customPolicy) : null;
    const scopedWork = project.workMode === 'work' && Boolean(project.workspaceDir)
      && (permissionLevel === 'workspace' || (permissionLevel === 'full_access' && runOptions?.allowHostWide !== true));
    const autoWorktree = linkedSession ? develop : runOptions?.autoWorktree ?? scopedWork;
    if (permissionLevel === 'full_access' && !project.workspaceDir && runOptions?.allowHostWide !== true) {
      throw new StudioError('WORKSPACE_REQUIRED', '项目内满血需要绑定工作目录。全机访问需要在发起任务时单独授权。');
    }
    if (runOptions?.autoWorktree && (project.workMode !== 'work' || !project.workspaceDir)) {
      throw new StudioError('WORKTREE_ROOT_REQUIRED', '启用任务工作树需要将工作模式项目绑定到 Git 仓库根目录。');
    }
    if (runOptions?.autoWorktree && permissionLevel === 'full_access' && runOptions.allowHostWide === true) {
      throw new StudioError('WORKTREE_HOST_ACCESS', '启用任务工作树的运行须使用项目内权限。');
    }
    const customLimit = runOptions?.customTokenBudget;
    const inferredTier: BudgetTier = runOptions?.budgetTier
      ? normalizeBudgetTier(runOptions.budgetTier, 'standard')
      : (typeof customLimit === 'number' && customLimit > 800_000
        ? 'deep'
        : (typeof customLimit === 'number' && customLimit > 0 ? customLimit <= 200_000 : simpleTask)
          ? 'lean'
          : 'standard');
    const budgetTier = inferredTier;
    const profile = budgetProfile(budgetTier);
    const initialBudget = new RunTokenBudget({
      tier: budgetTier,
      hardLimit: customLimit,
    });

    const combinedPrompt = checkMode !== 'self' && reviewer && prior ? prompt + '\n上次审查要求：' + prior : prompt;
    const inputLimit = profile.maxPromptChars - 8000;
    try { assertTaskPromptFits(combinedPrompt, inputLimit); }
    catch (error) {
      this.faultReports?.preflight(error,budgetTier,combinedPrompt.length,inputLimit);
      throw error;
    }
    const startedAt = Date.now();
    const checkpointState = emptyCheckpointState(combinedPrompt, prior);
    if (textGrant) checkpointState.textOnly = true;
    if (develop) {
      const locked: Record<string,AccountBinding> = {};
      for (const m of members) {
        const b=this.studio.accounts.binding(m.id);
        if (!b || b.backup || b.backups?.length || this.studio.accounts.get(b.primary.accountId).billingType!=='subscription' ||
          this.studio.accounts.get(b.primary.accountId).status!=='connected') {
          throw new StudioError('NATIVE_SESSION_MISMATCH','协作开发仅可使用已连接的订阅成员，且不能设置备用账号。');
        }
        locked[m.id]=b.primary;
      }
      checkpointState.sessionDevelopment=locked;
    }
    if (!teamScope && !untrustedTrigger && !runOptions?.unattended) checkpointState.sharedRevision=sharedNote(this.studio,projectId).revision;
    checkpointState.sessionTargetMemberId = sessionTargetMemberId;
    if (sessionTargetMemberId) checkpointState.sessionTargetBinding = this.studio.accounts.binding(sessionTargetMemberId)?.primary ?? null;
    if (linkedSession) checkpointState.sessionRecipients = sessionTargetMemberId ? [sessionTargetMemberId]
      : members.filter(m => develop || m.role !== 'REVIEWER').map(m => m.id);
    checkpointState.teamFileScope = teamScope;
    checkpointState.iterationBindings = runOptions?.iterationBindings;
    checkpointState.deadlineAt = normalizeDeadline(runOptions, startedAt);
    checkpointState.permissionLevel = permissionLevel;
    checkpointState.customPolicy = customPolicy;
    checkpointState.budgetTier = budgetTier;
    checkpointState.tokenBudget = initialBudget.snapshot();
    checkpointState.replayedFromRunId = replayedFromRunId ?? null;
    checkpointState.requestedToolMode = runOptions?.toolMode === undefined && scopedWork
      ? 'native_full' : normalizeToolMode(runOptions?.toolMode);
    if (linkedSession) checkpointState.requestedToolMode = 'platform';
    checkpointState.executionMode = sessionTeam ? 'team' : linkedSession || simpleDirect ? 'fast_direct' : runOptions?.executionMode === 'fast_direct' || runOptions?.executionMode === 'team' || (runOptions?.executionMode === 'smart' && !teamScope && !runOptions.untrustedTrigger && !runOptions.unattended)
      ? runOptions.executionMode
      : 'auto';
    checkpointState.checkMode = checkMode;
    checkpointState.reviewerAtStart = checkMode === 'self' ? null : reviewer?.id ?? null;
    checkpointState.allowNativeSubagents = Boolean(runOptions?.allowNativeSubagents);
    checkpointState.allowHostWide = permissionLevel === 'full_access' && runOptions?.allowHostWide === true;
    checkpointState.requirePlanApproval = Boolean(runOptions?.requirePlanApproval);
    checkpointState.planApproved = false;
    checkpointState.maxReworkRounds = normalizeMaxReworkRounds(runOptions?.maxReworkRounds);
    checkpointState.reworkRound = 0;
    checkpointState.unattended = Boolean(runOptions?.unattended);
    checkpointState.untrustedTrigger = untrustedTrigger;
    checkpointState.disallowPayg = disallowPayg;
    if (untrustedTrigger) checkpointState.requestedToolMode = 'platform';
    if (!teamScope) checkpointState.dialogueHistory = this.recentDialogueHistory(projectId, profile.maxDialogueRounds,
      profile.maxDialogueChars, sessionTargetMemberId, linkedSession ? members : undefined);
    const cloud = this.buildCloudRun(bound, planned, consent, id, checkpointState);

    this.studio.store.atomic(() => {
      this.assertProjectIdle(projectId);
      db.prepare("INSERT INTO studio_runs VALUES (?, ?, ?, 'RUNNING', NULL, ?)").run(id, projectId, prompt, new Date(startedAt).toISOString());
      this.push(id, null, general.id, 'USER', prompt);
      if (sessionTargetMemberId) this.push(id, null, sessionTargetMemberId, 'SESSION_DIRECT', '发送给单个对话成员');
      if (requestsPlatformUpgrade(prompt)) this.push(id, null, general.id, 'PLATFORM_UPGRADE', platformUpgradeReminder);
      const limitText = initialBudget.unlimited ? '无上限（受官方额度与循环熔断保护）' : `上限 ${initialBudget.hardLimit!.toLocaleString('zh-CN')} Token`;
      const reworkText = checkpointState.maxReworkRounds === null
        ? '无上限'
        : checkpointState.maxReworkRounds === 0
          ? '关闭'
          : `最多 ${checkpointState.maxReworkRounds} 轮`;
      const checkingText = checkMode === 'self' ? '同一 AI 执行后自检'
        : checkMode === 'independent' ? '独立审查 AI 复核'
          : reviewer ? '项目默认 · 独立审查 AI 复核' : '项目默认 · 未配置 AI 复核';
      this.push(id, null, null, 'RUN_POLICY', `权限等级：${PERMISSION_LEVEL_LABELS[permissionLevel]} · 检查方式：${checkingText} · Token 预算：${initialBudget.snapshot().label}（${limitText}） · 自动返工：${reworkText}${replayedFromRunId ? ' · 回放自历史运行' : ''}`);
      if (cloud && !cloud.unlimited) {
        this.push(id, null, null, 'CALL_BUDGET', String(cloud.remaining));
        this.studio.store.event('EXTERNAL_RUN_ALLOWED', { runId: id, providers: [...bound], maxCalls: cloud.remaining }, projectId);
      }
      this.saveCheckpoint(id, projectId, reviewer || leaders.length ? 'PLAN' : 'SUMMARY', checkpointState);
      if (autoWorktree && project.workspaceDir) {
        try {
          this.worktrees.create(projectId, id, project.workspaceDir);
        } catch (error) {
          if (runOptions?.autoWorktree !== undefined || !(error instanceof StudioError) || error.code !== 'WORKTREE_ROOT_REQUIRED') throw error;
          this.push(id, null, null, 'WORKTREE_SKIPPED', '绑定目录不是 Git 仓库根目录，本轮在绑定目录执行。');
        }
      }
    });

    this.launchExecution(id, projectId, prompt, general, reviewer, leaders, participants, checkpointState, cloud, false, textGrant);
    return id;
  }

  async resume(projectId: string, runId: string, consent?: { providers?: unknown; limit?: unknown },
    options?: { force?: boolean; extraTokens?: number; autoResumeAttempt?: number; allowPayg?: boolean; autoFailover?: boolean }) {
    const db = this.studio.store.db;
    // A pause is recorded before the old executor has fully unwound. Give it a moment instead of rejecting a quick "resume".
    const settling = db.prepare('SELECT state FROM studio_runs WHERE id=? AND project_id=?').get(runId, projectId) as { state?: string } | undefined;
    if (settling?.state && settling.state !== 'RUNNING') {
      for (let i = 0; i < 120 && this.activeRuns.has(runId); i++) await new Promise(wait => setTimeout(wait, 25));
    }
    const run = db.prepare('SELECT id, prompt, state, started FROM studio_runs WHERE id=? AND project_id=?')
      .get(runId, projectId) as { id: string; prompt: string; state: string; started: string } | undefined;
    if (!run) throw new StudioError('RUN_NOT_FOUND', '未找到对应的运行记录。');
    const stored = this.getCheckpoint(runId);
    const existingRow = stored ?? this.legacyCheckpointRow(projectId, runId, run.prompt);
    const autoResumeAttempt = options?.autoResumeAttempt;
    if (autoResumeAttempt !== undefined && (run.state !== 'PAUSED' || existingRow.pause_kind !== 'CLI')) {
      throw new StudioError('INVALID_STATE', '当前轮次已离开自动恢复状态。');
    }
    const { members, reviewer, general, leaders, participants } = this.validateTeam(projectId);
    const checkpointState = parseCheckpointState(existingRow.state_json, run.prompt);
    const checkAutoDeadline = () => {
      if (autoResumeAttempt !== undefined && checkpointState.deadlineAt && Date.parse(checkpointState.deadlineAt) <= Date.now()) {
        throw new StudioError('DEADLINE_EXPIRED','已到截止时间，取消自动续跑。需要继续时请手动恢复。');
      }
    };
    checkAutoDeadline();
    if (checkpointState.textOnly) throw new StudioError('TEXT_UNAVAILABLE','本次纯文本授权已结束，请在桌面重新发送。');
    this.requireTeamLease(checkpointState.teamFileScope);
    const linked = this.nativeSessionsForProject(projectId).length > 0;
    if (linked || checkpointState.sessionRecipients || checkpointState.sessionTargetMemberId) {
      const target = this.restartTarget(runId, checkpointState, members);
      if (!linked || target === null || (target && !members.some(member => member.id === target))) {
        throw new StudioError('NATIVE_SESSION_MISMATCH', '无法确认原收件人，请重新选择收件人后发送。');
      }
      checkpointState.sessionTargetMemberId = target || undefined;
    }
    this.assertRunReviewer(checkpointState, reviewer);
    if (checkpointState.teamFileScope || options?.allowPayg === false) checkpointState.disallowPayg = true;
    else if (options?.allowPayg === true) checkpointState.disallowPayg = false;
    if (checkpointState.disallowPayg && members.some(member => {
      if (member.role === 'REVIEWER' && checkpointState.reviewerAtStart === null) return false;
      const binding = this.studio.accounts.binding(member.id)?.primary;
      return binding ? this.studio.accounts.get(binding.accountId).billingType === 'payg'
        : defaultsToPayg(this.studio.store.model(member.modelId)?.provider);
    })) {
      throw new StudioError('PAYG_CONFIRM_REQUIRED', '当前项目包含按量付费成员，请显式确认后再续跑。');
    }
    const pendingRevert = this.reconcilePendingRevert(projectId, runId, run.prompt, checkpointState);
    if (pendingRevert) {
      throw new StudioError(
        'PENDING_SNAPSHOT_REVERT',
        `存在越界修改且自动回滚失败的待恢复快照（${pendingRevert.outside.join('、')}），确认完成快照回滚前禁止续跑（包括强制续跑）。`,
        { snapshotId: pendingRevert.snapshotId, outside: pendingRevert.outside },
      );
    }
    if (!this.canResumeFrom(run.state, runId, Boolean(stored), checkpointState)) {
      throw new StudioError('INVALID_STATE', '只有已暂停、已中断或已保存检查点的停止轮次可以续跑。');
    }
    if (checkpointState.staffingDecision === 'pending'
      || (checkpointState.requirePlanApproval && checkpointState.plan !== null && !checkpointState.planApproved)) {
      throw new StudioError('INVALID_STATE', '请先处理本轮正在等待的审批。');
    }

    const recovery = await this.checkRecovery(projectId, runId, true);
    let failoverPick: { member: Member; binding: AccountBinding; label: string } | null = null;
    if (!linked && !recovery.canResume && options?.autoFailover && existingRow.blocked_member_id) {
      const blockedMember = members.find(m => m.id === existingRow.blocked_member_id);
      if (blockedMember && blockedMember.role !== 'REVIEWER') {
        const bound = this.studio.accounts.binding(blockedMember.id);
        const triedIds = new Set<string>([
          ...(bound?.primary ? [bound.primary.accountId] : []),
          ...(bound?.backups ?? []).map(b => b.accountId),
        ]);
        const triedPools = new Set<string>(Object.keys(checkpointState.accountBlocks ?? {}));
        if (bound?.primary) {
          try { triedPools.add(this.studio.accounts.get(bound.primary.accountId).quotaPoolId); } catch {}
        }
        const peers = await this.projectPeerFallbackCandidates(projectId, blockedMember, triedIds, triedPools, true);
        if (peers.length) {
          failoverPick = { member: blockedMember, binding: peers[0].binding, label: `项目成员「${peers[0].peerName}」` };
        } else {
          const anySubs = await this.automaticFallbackCandidates(projectId, blockedMember, general, triedIds, triedPools, true, true);
          if (anySubs.length) {
            const acc = this.studio.accounts.get(anySubs[0].accountId);
            failoverPick = { member: blockedMember, binding: anySubs[0], label: `已连接账号「${acc.alias}」` };
          }
        }
      }
    }
    if (!recovery.canResume && !options?.force && !failoverPick) {
      throw new StudioError('QUOTA_NOT_RECOVERED', recovery.reason, {
        resetAt: recovery.resetAt,
        provider: recovery.blockedProvider,
      });
    }

    if (checkpointState.permissionLevel === 'full_access' && !this.studio.project(projectId).workspaceDir && checkpointState.allowHostWide !== true) {
      throw new StudioError('WORKSPACE_REQUIRED', '旧轮次缺少全机授权。请绑定工作目录后继续。');
    }
    this.clearAutoResume(runId);
    if (typeof options?.extraTokens === 'number' && Number.isFinite(options.extraTokens) && options.extraTokens > 0) {
      const tier = normalizeBudgetTier(checkpointState.budgetTier, 'standard');
      const cur = new RunTokenBudget({
        tier,
        hardLimit: checkpointState.tokenBudget?.hardLimit,
        unlimited: checkpointState.tokenBudget?.unlimited,
        spentInput: checkpointState.tokenBudget?.spentInput,
        spentOutput: checkpointState.tokenBudget?.spentOutput,
        spentCached: checkpointState.tokenBudget?.spentCached,
        warned: checkpointState.tokenBudget?.warned,
        estimatedCalls: checkpointState.tokenBudget?.estimatedCalls,
        costUsd: checkpointState.tokenBudget?.costUsd,
      });
      cur.topUp(options.extraTokens);
      checkpointState.tokenBudget = cur.snapshot();
    }
    const rem = this.remainingExternalCalls(members, checkpointState);
    checkpointState.activeSlotTasks = {};
    if (autoResumeAttempt === undefined) {
      checkpointState.activeBackupBindings = {};
      checkpointState.activeBackupAccountIds = {};
      checkpointState.activeSlots = {};
    }
    if (failoverPick) {
      checkpointState.activeBackupBindings ??= {};
      checkpointState.activeBackupAccountIds ??= {};
      checkpointState.activeSlots ??= {};
      checkpointState.activeBackupBindings[failoverPick.member.id] = failoverPick.binding;
      checkpointState.activeBackupAccountIds[failoverPick.member.id] = failoverPick.binding.accountId;
      checkpointState.activeSlots[failoverPick.member.id] = 'backup';
    }
    const bound = new Set<ExternalProvider>(rem.providers);
    if (failoverPick && isExternalProvider(failoverPick.binding.providerId)) {
      bound.add(failoverPick.binding.providerId);
    }
    for (const member of members) {
      const binding = this.studio.accounts.binding(member.id);
      const list = binding?.backups?.length ? binding.backups : (binding?.backup ? [binding.backup] : []);
      for (const b of list) {
        if (isExternalProvider(b.providerId)) bound.add(b.providerId);
      }
    }
    const remainingPlanned = Object.values(rem.callsByProvider).reduce((sum, n) => sum + n, 0);
    const previousLimit = consent === undefined ? checkpointState.budgetTotal : null;
    const cloud = previousLimit === null
      ? this.buildCloudRun(bound, remainingPlanned, consent, runId, checkpointState)
      : createCloudRun(checkpointState.budgetProviders ?? bound, previousLimit, (remaining, spent) => {
        checkpointState.budgetSpent = spent ?? 0;
        this.push(runId, null, null, 'CALL_REMAINING', String(remaining));
      });
    if (cloud && previousLimit !== null) {
      cloud.spent = checkpointState.budgetSpent;
      cloud.remaining = Math.max(0, previousLimit - checkpointState.budgetSpent);
    }

    // Clear previously blocked providers that have now recovered or been forced
    const recoveredProviders: string[] = [];
    for (const provider of Object.keys(checkpointState.quotaBlockedProviders)) {
      recoveredProviders.push(provider);
      delete checkpointState.quotaBlockedProviders[provider];
    }
    if (existingRow.blocked_provider && recovery.mode === 'quota_recovered' && !recoveredProviders.includes(existingRow.blocked_provider)) {
      recoveredProviders.push(existingRow.blocked_provider);
    }

    const reconciled = this.reconcileRunOperations(projectId, runId);
    if (reconciled.pendingConfirmationCount > 0) {
      throw new StudioError(
        'UNCERTAIN_OPERATION_PENDING',
        `检测到 ${reconciled.pendingConfirmationCount} 项断线前状态不明的外部操作，请先在审批卡中确认后再续跑，以防重复执行。`,
      );
    }

    this.studio.store.atomic(() => {
      this.assertProjectIdle(projectId);
      this.worktrees.executionPath(projectId, runId);
      const updated = db.prepare("UPDATE studio_runs SET state='RUNNING' WHERE id=? AND project_id=? AND state=?")
        .run(runId, projectId, run.state);
      if (!updated.changes) throw new StudioError('INVALID_STATE', '该运行状态已变化，无法续跑。');
      this.closeStaleRunTasks(runId, '从检查点续跑前已自动收口中断遗留任务');

      if (recovery.mode === 'quota_recovered' && existingRow.blocked_provider) {
        this.push(runId, null, null, 'QUOTA_RECOVERED', `${existingRow.blocked_provider} 官方额度已恢复，准备取回挂起任务继续执行。`);
      }

      const waitingHandoffs = db.prepare("SELECT * FROM studio_handoffs WHERE run_id=? AND status='WAITING_RECOVERY'").all(runId) as HandoffRow[];
      for (const handoff of waitingHandoffs) {
        const originMember = members.find(m => m.id === handoff.from_member_id);
        const currentModel = originMember ? this.studio.store.model(originMember.modelId) : undefined;
        const reclaimedByOriginal = Boolean(originMember && currentModel?.provider === handoff.from_provider);
        if (reclaimedByOriginal && recovery.mode === 'model_switched' && recovery.quota?.available === false) continue;
        this.resolveHandoff(handoff.id, reclaimedByOriginal ? 'RECLAIMED' : 'COMPLETED_BY_DELEGATE');
        if (originMember) {
          this.push(
            runId,
            null,
            originMember.id,
            'TASK_RECLAIMED',
            reclaimedByOriginal
              ? `额度恢复，原成员「${originMember.name}」取回任务：${handoff.task_label}`
              : `成员「${originMember.name}」已切换模型，继续执行任务：${handoff.task_label}`,
          );
        }
      }

      if (autoResumeAttempt !== undefined) {
        checkpointState.autoResumeCount = autoResumeAttempt;
        this.push(runId, null, null, 'AUTO_RESUMED', `已从检查点自动续跑（第 ${autoResumeAttempt}/1 次瞬态自愈）。`);
      }
      if (failoverPick) {
        this.push(runId, null, failoverPick.member.id, 'QUOTA_HANDOFF', `跨客户端断点续跑：原受阻成员「${failoverPick.member.name}」将由${failoverPick.label}（${failoverPick.binding.providerId}）接棒继续执行。`);
      }
      this.push(runId, null, general.id, 'RUN_RESUMED',
        `从检查点（阶段 ${existingRow.phase}，已完成 ${rem.completedSteps}/${rem.totalSteps} 步）继续运行。${failoverPick ? `已切换由${failoverPick.label}接棒。` : (recovery.mode === 'model_switched' ? recovery.reason : '')}`);
      if (cloud && !cloud.unlimited) {
        this.push(runId, null, null, 'CALL_BUDGET', String(cloud.remaining));
        this.studio.store.event('EXTERNAL_RUN_RESUMED', { runId, providers: [...cloud.providers], maxCalls: cloud.remaining, phase: existingRow.phase }, projectId);
      }
      // Recovery checks may have crossed the deadline. Roll back automatic restarts,
      // including the RUNNING transition, and only let a manual resume clear it.
      checkAutoDeadline();
      if (autoResumeAttempt === undefined && checkpointState.deadlineAt && Date.parse(checkpointState.deadlineAt) <= Date.now()) checkpointState.deadlineAt = null;
      this.saveCheckpoint(runId, projectId, existingRow.phase, checkpointState);
    });

    this.launchExecution(runId, projectId, run.prompt, general, reviewer, leaders, participants, checkpointState, cloud, true);
    return runId;
  }

  async rework(
    projectId: string,
    runId: string,
    options?: { extraRounds?: number | null; feedback?: string; extraTokens?: number; allowPayg?: boolean },
  ) {
    const { members, reviewer, general, leaders, participants } = this.validateTeam(projectId);
    const db = this.studio.store.db;
    const run = db.prepare('SELECT id, prompt, state, artifact FROM studio_runs WHERE id=? AND project_id=?')
      .get(runId, projectId) as { id: string; prompt: string; state: string; artifact: string | null } | undefined;
    if (!run) throw new StudioError('RUN_NOT_FOUND', '未找到对应的运行记录。');
    if (run.state !== 'REJECTED') {
      throw new StudioError('INVALID_STATE', '只有成果检查未通过的轮次可以继续返工。');
    }

    const stored = this.getCheckpoint(runId);
    const existingRow = stored ?? this.legacyCheckpointRow(projectId, runId, run.prompt);
    const checkpointState = parseCheckpointState(existingRow.state_json, run.prompt);
    if (checkpointState.textOnly) throw new StudioError('TEXT_UNAVAILABLE','本次纯文本授权已结束，请在桌面重新发送。');
    this.requireTeamLease(checkpointState.teamFileScope);
    this.assertRunReviewer(checkpointState, reviewer);
    if (checkpointState.checkMode !== 'self' && !reviewer) throw new StudioError('REVIEWER_REQUIRED', '请恢复此轮使用的项目审查员。');
    if (checkpointState.teamFileScope || options?.allowPayg === false) checkpointState.disallowPayg = true;
    else if (options?.allowPayg === true) checkpointState.disallowPayg = false;
    if (checkpointState.disallowPayg && members.some(member => {
      if (member.role === 'REVIEWER' && checkpointState.reviewerAtStart === null) return false;
      const binding = this.studio.accounts.binding(member.id)?.primary;
      return binding ? this.studio.accounts.get(binding.accountId).billingType === 'payg'
        : defaultsToPayg(this.studio.store.model(member.modelId)?.provider);
    })) {
      throw new StudioError('PAYG_CONFIRM_REQUIRED', '当前项目包含按量付费成员，请显式确认后再续跑。');
    }
    const pendingRevert = this.reconcilePendingRevert(projectId, runId, run.prompt, checkpointState);
    if (pendingRevert) {
      throw new StudioError(
        'PENDING_SNAPSHOT_REVERT',
        `存在越界修改且自动回滚失败的待恢复快照（${pendingRevert.outside.join('、')}），确认完成快照回滚前禁止继续返工。`,
        { snapshotId: pendingRevert.snapshotId, outside: pendingRevert.outside },
      );
    }
    if (!checkpointState.candidate && typeof run.artifact === 'string' && run.artifact.trim()) {
      checkpointState.candidate = run.artifact;
    }
    if (!checkpointState.candidate) {
      throw new StudioError('INVALID_STATE', '该轮未保存可返工的候选成果，请直接重新开始新一轮。');
    }
    if (checkpointState.permissionLevel === 'full_access' && !this.studio.project(projectId).workspaceDir && checkpointState.allowHostWide !== true) {
      throw new StudioError('WORKSPACE_REQUIRED', '旧轮次缺少全机授权。请绑定工作目录后继续。');
    }
    this.clearAutoResume(runId);

    const latestRejected = db.prepare("SELECT text FROM studio_events WHERE run_id=? AND kind='REJECTED' ORDER BY id DESC LIMIT 1")
      .get(runId) as { text?: string } | undefined;
    const latestNotes = String(latestRejected?.text || checkpointState.lastReview?.notes || checkpointState.review1?.notes || '请根据独立审查意见修正并补齐遗漏项后重新提交。');

    if (!checkpointState.review1) {
      checkpointState.review1 = { decision: 'REJECT', notes: latestNotes, canRevise: true };
    }
    if (!checkpointState.reworkRounds) checkpointState.reworkRounds = {};
    if (checkpointState.revisedCandidate && !checkpointState.reworkRounds['1']) {
      checkpointState.reworkRounds['1'] = {
        revisionStarted: true,
        reworkReports: checkpointState.reworkReports ? { ...checkpointState.reworkReports } : {},
        revisedCandidate: checkpointState.revisedCandidate,
        review: { decision: 'REJECT', notes: latestNotes, canRevise: true },
      };
      checkpointState.reworkRound = Math.max(checkpointState.reworkRound ?? 0, 1);
    }

    const feedback = typeof options?.feedback === 'string' ? options.feedback.trim().slice(0, 1000) : '';
    const mergedNotes = feedback ? `${latestNotes}\n\n用户补充返工要求：${feedback}` : latestNotes;
    const completedRounds = checkpointState.reworkRound ?? 0;
    checkpointState.lastReview = { decision: 'REJECT', notes: mergedNotes, canRevise: true };
    if (completedRounds > 0 && checkpointState.reworkRounds[String(completedRounds)]) {
      checkpointState.reworkRounds[String(completedRounds)].review = checkpointState.lastReview;
    } else if (checkpointState.review1) {
      checkpointState.review1 = checkpointState.lastReview;
    }

    if (options?.extraRounds === null) {
      checkpointState.maxReworkRounds = null;
    } else {
      const add = typeof options?.extraRounds === 'number' && Number.isFinite(options.extraRounds)
        ? Math.max(1, Math.min(99, Math.trunc(options.extraRounds)))
        : 1;
      checkpointState.maxReworkRounds = completedRounds + add;
    }

    if (typeof options?.extraTokens === 'number' && Number.isFinite(options.extraTokens) && options.extraTokens > 0) {
      const tier = normalizeBudgetTier(checkpointState.budgetTier, 'standard');
      const cur = new RunTokenBudget({
        tier,
        hardLimit: checkpointState.tokenBudget?.hardLimit,
        unlimited: checkpointState.tokenBudget?.unlimited,
        spentInput: checkpointState.tokenBudget?.spentInput,
        spentOutput: checkpointState.tokenBudget?.spentOutput,
        spentCached: checkpointState.tokenBudget?.spentCached,
        warned: checkpointState.tokenBudget?.warned,
        estimatedCalls: checkpointState.tokenBudget?.estimatedCalls,
        costUsd: checkpointState.tokenBudget?.costUsd,
      });
      cur.topUp(options.extraTokens);
      checkpointState.tokenBudget = cur.snapshot();
    }

    checkpointState.activeSlotTasks = {};
    checkpointState.activeBackupBindings = {};
    checkpointState.activeBackupAccountIds = {};
    checkpointState.activeSlots = {};
    const bound = new Set<ExternalProvider>();
    for (const member of members) {
      const model = this.studio.store.model(member.modelId);
      if (model && isExternalProvider(model.provider)) bound.add(model.provider);
      const binding = this.studio.accounts.binding(member.id);
      const list = binding?.backups?.length ? binding.backups : (binding?.backup ? [binding.backup] : []);
      for (const b of list) {
        if (isExternalProvider(b.providerId)) bound.add(b.providerId);
      }
    }
    const cloud = this.buildCloudRun(bound, members.length + 2, undefined, runId, checkpointState);

    const nextRound = completedRounds + 1;
    const reconciled = this.reconcileRunOperations(projectId, runId);
    if (reconciled.pendingConfirmationCount > 0 && !options?.force) {
      throw new StudioError(
        'UNCERTAIN_OPERATION_PENDING',
        `检测到 ${reconciled.pendingConfirmationCount} 项断线前状态不明的外部操作，请先在审批卡中确认后再续跑，以防重复执行。`,
      );
    }

    this.studio.store.atomic(() => {
      this.assertProjectIdle(projectId);
      this.worktrees.executionPath(projectId, runId);
      const updated = db.prepare("UPDATE studio_runs SET state='RUNNING' WHERE id=? AND project_id=? AND state='REJECTED'")
        .run(runId, projectId);
      if (!updated.changes) throw new StudioError('INVALID_STATE', '该运行状态已变化，无法发起返工。');
      const capLabel = checkpointState.maxReworkRounds === null
        ? '无上限'
        : `上限提升至 ${checkpointState.maxReworkRounds} 轮`;
      this.push(runId, null, general.id, 'RUN_RESUMED',
        `用户发起按审查意见继续返工：直接进入第 ${nextRound} 轮返工复审（${capLabel}），无需重跑已完成步骤。`);
      if (checkpointState.deadlineAt && Date.parse(checkpointState.deadlineAt) <= Date.now()) checkpointState.deadlineAt = null;
      this.saveCheckpoint(runId, projectId, 'REVISION', checkpointState);
    });

    this.launchExecution(runId, projectId, run.prompt, general, reviewer, leaders, participants, checkpointState, cloud, true);
    return { id: runId, nextRound, maxReworkRounds: checkpointState.maxReworkRounds };
  }

  pause(projectId: string, runId: string) {
    return this.pauseExecution(projectId, runId);
  }

  private pauseExecution(projectId: string, runId: string, deadlineAt?: string) {
    this.studio.members(projectId);
    const db = this.studio.store.db;
    const run = db.prepare('SELECT id, prompt, state FROM studio_runs WHERE id=? AND project_id=?')
      .get(runId, projectId) as { id: string; prompt: string; state: string } | undefined;
    if (!run) throw new StudioError('RUN_NOT_FOUND', '未找到对应的运行记录。');
    if (run.state === 'PAUSED' || run.state === 'INTERRUPTED') {
      const now = new Date().toISOString();
      db.prepare("UPDATE studio_approvals SET status='EXPIRED', resolved_at=? WHERE run_id=? AND status='PENDING' AND action<>'external_confirm'").run(now, runId);
      return { paused: true, runId };
    }
    if (run.state !== 'RUNNING') throw new StudioError('INVALID_STATE', '当前运行未在执行中，无需暂停。');

    this.clearAutoResume(runId);
    const active = this.activeRuns.get(runId);
    active?.stop(deadlineAt ? 'deadline' : 'pause');
    const reason = deadlineAt ? '运行截止时间已到' : '手动暂停';

    this.studio.store.atomic(() => {
      const now = new Date().toISOString();
      db.prepare("UPDATE studio_approvals SET status='EXPIRED', resolved_at=? WHERE run_id=? AND status='PENDING' AND action<>'external_confirm'").run(now, runId);
      db.prepare("UPDATE studio_tasks SET status='SKIPPED', summary=?, updated_at=? WHERE run_id=? AND status IN ('SENT','RECEIVED','IN_PROGRESS','WAITING_APPROVAL')").run(reason, now, runId);
      const existing = this.getCheckpoint(runId);
      const existingState = existing ? parseCheckpointState(existing.state_json, run.prompt) : null;
      const state = deadlineAt && active ? active.state : (existingState ?? emptyCheckpointState(run.prompt, ''));
      if (deadlineAt && active) state.tokenBudget = active.budget.snapshot();
      const preservedPending = state.pendingRevertSnapshot ?? active?.state.pendingRevertSnapshot ?? existingState?.pendingRevertSnapshot ?? null;
      if (preservedPending) state.pendingRevertSnapshot = preservedPending;
      const members = this.studio.members(projectId);
      const leaders = members.filter(m => m.role === 'LEADER' || (m.role === 'GENERAL_LEADER' && members.some(w => w.leaderId === m.id)));
      const workers = members.filter(m => m.role === 'PARTICIPANT');
      const phase = this.inferPhase(state, leaders, workers, members.some(m => m.role === 'REVIEWER'));
      this.saveCheckpoint(runId, projectId, phase, state, {
        pauseKind: deadlineAt ? 'DEADLINE' : 'USER',
        blockedTask: reason,
      });
      const message = deadlineAt
        ? '已到达设定的截止时间，本轮已安全暂停并保存检查点。'
        : '已由用户手动暂停。正在执行的模型调用已立即中止，已完成步骤已保存到检查点，可随时续跑或彻底停止。';
      if (deadlineAt) this.push(runId, null, null, 'DEADLINE_ALARM', JSON.stringify({ deadlineAt, message }));
      this.push(runId, null, null, 'PROJECT_PAUSED', message);
      db.prepare("UPDATE studio_runs SET state='PAUSED' WHERE id=? AND state='RUNNING'").run(runId);
    });
    if(deadlineAt)this.faultReports?.task(this.studio,projectId,runId);
    return { paused: true, runId };
  }

  stop(projectId: string, runId: string) {
    this.studio.members(projectId);
    const db = this.studio.store.db;
    const run = db.prepare('SELECT id, prompt, state FROM studio_runs WHERE id=? AND project_id=?')
      .get(runId, projectId) as { id: string; prompt: string; state: string } | undefined;
    if (!run) throw new StudioError('RUN_NOT_FOUND', '未找到对应的运行记录。');
    if (run.state === 'STOPPED') return { stopped: true, runId };
    if (!['RUNNING', 'PAUSED', 'INTERRUPTED'].includes(run.state)) {
      throw new StudioError('INVALID_STATE', '该轮任务已结束，无需停止。');
    }

    this.clearAutoResume(runId);
    const existing = this.getCheckpoint(runId);
    const afterDeadline = run.state === 'PAUSED' && existing?.pause_kind === 'DEADLINE';
    // The watchdog already cancelled the executor. Keep its deadline mode while it unwinds.
    if (!afterDeadline) this.activeRuns.get(runId)?.stop('stop');

    this.studio.store.atomic(() => {
      const now = new Date().toISOString();
      db.prepare("UPDATE studio_approvals SET status='EXPIRED', resolved_at=? WHERE run_id=? AND status='PENDING'").run(now, runId);
      db.prepare("UPDATE studio_tasks SET status='SKIPPED', summary=?, updated_at=? WHERE run_id=? AND status IN ('SENT','RECEIVED','IN_PROGRESS','WAITING_APPROVAL')")
        .run(afterDeadline ? '运行截止时间已到' : '已由用户停止', now, runId);
      const stoppedState = existing ? parseCheckpointState(existing.state_json, run.prompt) : null;
      if (stoppedState?.addedMemberIds?.length) {
        let archivedCount = 0;
        for (const tempId of stoppedState.addedMemberIds) {
          const r = db.prepare('UPDATE members SET archived=1 WHERE project_id=? AND id=? AND archived=0').run(projectId, tempId);
          if (r.changes) archivedCount++;
        }
        if (archivedCount > 0) {
          this.push(runId, null, null, 'STAFFING_CLEANED', `本轮已停止，已自动归档 ${archivedCount} 位临时增援成员（历史调用与用量已保留）。`);
        }
      }
      db.prepare("UPDATE studio_runs SET state='STOPPED' WHERE id=? AND state IN ('RUNNING','PAUSED','INTERRUPTED')").run(runId);
      this.closeStaleRunTasks(runId, '运行已停止，未完成任务已自动收口');
      this.push(runId, null, null, 'PROJECT_STOPPED', afterDeadline ? '已到达截止时间，本轮运行已停止。' : '已由用户彻底停止本轮运行。');
    });
    return { stopped: true, runId };
  }

  private assertRunReviewer(state: RunCheckpointState, reviewer: Member | undefined) {
    if (state.reviewerAtStart && reviewer?.id !== state.reviewerAtStart) {
      throw new StudioError('REVIEWER_REQUIRED', '此轮配置的审查员已变更。请恢复原成员，或按新配置开始一轮。');
    }
  }

  private launchExecution(
    id: string,
    projectId: string,
    prompt: string,
    general: Member,
    reviewer: Member | undefined,
    leaders: Member[],
    participants: Member[],
    checkpointState: RunCheckpointState,
    cloud?: CloudRun,
    resuming = false,
    textGrant?: TextGrant,
  ) {
    if (checkpointState.reviewerAtStart === null) reviewer = undefined;
    const db = this.studio.store.db;
    const stopControl: { requested: boolean; mode: StopMode; stopScheduler: () => void } = {
      requested: false,
      mode: 'pause',
      stopScheduler: () => {},
    };
    const abortController = new AbortController();
    const deadlineAt = checkpointState.deadlineAt;
    const deadlineMs = deadlineAt ? Date.parse(deadlineAt) : null;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const checkDeadline = () => {
      if (!deadlineAt || deadlineMs === null || stopControl.requested || Date.now() < deadlineMs) return;
      try {
        if (db.prepare("SELECT id FROM studio_runs WHERE id=? AND state='RUNNING'").get(id)) {
          this.pauseExecution(projectId, id, deadlineAt);
        }
      } catch (err) {
        console.error('[DeadlineWatchdog] failed to pause run at deadline:', err);
        try { activeHandle.stop('pause'); } catch {}
      }
    };
    const armDeadline = () => {
      if (deadlineMs === null) return;
      const remaining = deadlineMs - Date.now();
      deadlineTimer = setTimeout(() => {
        if (Date.now() < deadlineMs) armDeadline();
        else checkDeadline();
      }, Math.max(0, Math.min(remaining, MAX_TIMEOUT_MS))).unref();
    };
    const project = this.studio.project(projectId);
    const policy: EffectivePolicy = {
      level: normalizePermissionLevel(checkpointState.permissionLevel, project.workMode === 'work' ? 'workspace' : 'read_only'),
      custom: checkpointState.customPolicy ? sanitizeCustomPolicy(checkpointState.customPolicy) : null,
    };
    const tier = normalizeBudgetTier(checkpointState.budgetTier, 'standard');
    const budget = new RunTokenBudget({
      tier,
      hardLimit: checkpointState.tokenBudget?.hardLimit,
      unlimited: checkpointState.tokenBudget?.unlimited,
      spentInput: checkpointState.tokenBudget?.spentInput,
      spentOutput: checkpointState.tokenBudget?.spentOutput,
      spentCached: checkpointState.tokenBudget?.spentCached,
      warned: checkpointState.tokenBudget?.warned,
      estimatedCalls: checkpointState.tokenBudget?.estimatedCalls,
      costUsd: checkpointState.tokenBudget?.costUsd,
    });
    checkpointState.permissionLevel = policy.level;
    checkpointState.customPolicy = policy.custom;
    checkpointState.budgetTier = tier;
    checkpointState.tokenBudget = budget.snapshot();

    const pendingApprovals = new Map<string, ApprovalWaiter>();
    const activeHandle = {
      projectId,
      policy,
      budget,
      state: checkpointState,
      abortController,
      controls: new MemberControls(),
      pendingApprovals,
      checkDeadline,
      stop: (mode: StopMode = 'pause') => {
        stopControl.requested = true;
        stopControl.mode = mode;
        clearTimeout(deadlineTimer);
        if (!abortController.signal.aborted) abortController.abort();
        for (const [approvalId, waiter] of [...pendingApprovals.entries()]) {
          pendingApprovals.delete(approvalId);
          db.prepare("UPDATE studio_approvals SET status='EXPIRED', resolved_at=? WHERE id=? AND status='PENDING'")
            .run(new Date().toISOString(), approvalId);
          waiter.reject(new DispatchStopped());
        }
        stopControl.stopScheduler();
      },
    };
    this.activeRuns.set(id, activeHandle);
    armDeadline();
    const isDbClosed = (err: unknown) => err instanceof Error && /database is not open/i.test(err.message);
    void this.execute(id, projectId, prompt, general, reviewer, leaders, participants, checkpointState, cloud, stopControl, activeHandle, resuming, textGrant).catch(error => {
      if (stopControl.mode === 'deadline' || isDbClosed(error)) return;
      try {
        this.studio.store.atomic(() => {
          checkpointState.tokenBudget = budget.snapshot();
          checkpointState.permissionLevel = activeHandle.policy.level;
          checkpointState.customPolicy = activeHandle.policy.custom;
          const phase = this.inferPhase(checkpointState, leaders, participants, checkpointState.checkMode === 'self' || Boolean(reviewer));
          if (stopControl.requested || (error instanceof DispatchStopped && stopControl.requested)) {
            if (stopControl.mode === 'stop') {
              this.saveCheckpoint(id, projectId, phase, checkpointState, { pauseKind: 'USER', blockedTask: '手动停止' });
              db.prepare("UPDATE studio_runs SET state='STOPPED' WHERE id=? AND state IN ('RUNNING','PAUSED')").run(id);
              return;
            }
            this.saveCheckpoint(id, projectId, phase, checkpointState, {
              pauseKind: 'USER',
              blockedTask: '手动暂停',
            });
            db.prepare("UPDATE studio_runs SET state='PAUSED' WHERE id=? AND state='RUNNING'").run(id);
            return;
          }
          const paused = error instanceof PauseStop;
          const message = error instanceof PauseStop || error instanceof StudioError ? error.message : '团队运行中断。';
          let shouldScheduleAutoResume = false;
          let nextAutoResumeAttempt = 0;
          if (paused) {
            const key = error.taskKey ?? error.task;
            if (error.pauseKind === 'CLI' && !/模型回复被输出上限截断/.test(error.reason) && !checkpointState.teamFileScope && !checkpointState.pendingRevertSnapshot
                && !checkpointState.automaticRecoveries?.[key] && (checkpointState.automaticRecoveries || !checkpointState.autoResumeCount)) {
              (checkpointState.automaticRecoveries ??= {})[key] = 'resume';
              shouldScheduleAutoResume = true;
              nextAutoResumeAttempt = 1;
            }
            this.saveCheckpoint(id, projectId, phase, checkpointState, {
              pauseKind: error.pauseKind,
              blockedProvider: error.provider,
              blockedModel: error.model,
              blockedMemberId: error.member.id,
              blockedTask: error.task,
              resetAt: error.resetAt,
            });
            this.push(id, null, error.member.id, 'PROJECT_PAUSED', message);
            if (error.pauseKind !== 'APPROVAL') {
              this.push(id, null, error.member.id, 'RUN_ALERT', JSON.stringify({
                projectId, runId: id, targetType: 'node', targetId: error.member.id,
                who: error.member.name, step: error.task, reason: message, projectPaused: true,
              }));
            }
            db.prepare("UPDATE studio_runs SET state='PAUSED' WHERE id=? AND state='RUNNING'").run(id);

          } else {
            this.saveCheckpoint(id, projectId, phase, checkpointState, {
              pauseKind: pauseKindForError(error),
            });
            this.push(id, null, null, 'ERROR', message);
            db.prepare("UPDATE studio_runs SET state='FAILED' WHERE id=? AND state='RUNNING'").run(id);
          }
          if (shouldScheduleAutoResume) {
            setTimeout(() => this.scheduleAutoResume(projectId, id, nextAutoResumeAttempt, paused ? error.task : '运行中断'), 0).unref();
          }
        });
        if(!stopControl.requested)this.faultReports?.task(this.studio,projectId,id,error);
      } catch (dbErr) {
        if (!isDbClosed(dbErr)) throw dbErr;
      }
    }).finally(() => {
      clearTimeout(deadlineTimer);
      for (const [approvalId, waiter] of [...pendingApprovals.entries()]) {
        pendingApprovals.delete(approvalId);
        try {
          db.prepare("UPDATE studio_approvals SET status='EXPIRED', resolved_at=? WHERE id=? AND status='PENDING'")
            .run(new Date().toISOString(), approvalId);
        } catch (dbErr) {
          if (!isDbClosed(dbErr)) throw dbErr;
        }
        waiter.reject(new DispatchStopped());
      }
      this.activeRuns.delete(id);
    });
  }

  private inferPhase(state: RunCheckpointState, leaders: Member[], workers: Member[], hasReviewer: boolean): string {
    if (state.staffingDecision === 'pending') return 'PLAN';
    if (state.requirePlanApproval && !state.planApproved) return 'PLAN';
    if (state.directExecution) leaders = [];
    if (!hasReviewer && !leaders.length) return state.candidate === null ? 'SUMMARY' : 'DONE';
    if (state.plan === null) return 'PLAN';
    for (const lead of leaders) {
      const area = state.areas[lead.id];
      if (!area) return 'AREAS';
      if (area.skipped) continue;
      if (area.scope === null) return 'AREAS';
      for (const worker of workers.filter(w => w.leaderId === lead.id)) {
        if (!area.workerResults[worker.id] && !area.workerSkipped[worker.id]) return 'AREAS';
      }
      if (area.report === null) return 'AREAS';
    }
    if (state.candidate === null) return 'SUMMARY';
    if (!hasReviewer) return 'DONE';
    if (state.review1 === null) return 'REVIEW';
    const maxRework = state.maxReworkRounds === undefined ? DEFAULT_MAX_REWORK_ROUNDS : state.maxReworkRounds;
    const latest = state.lastReview ?? state.review1;
    const completedRounds = state.reworkRound ?? (state.revisedCandidate ? 1 : 0);
    if (latest.canRevise && (maxRework === null || completedRounds < maxRework)) return 'REVISION';
    return 'REVIEW';
  }

  private push(run: string, from: string | null, to: string | null, kind: string, text: string) {
    const time = new Date().toISOString();
    const res = this.studio.store.db.prepare('INSERT INTO studio_events (run_id,from_id,to_id,kind,text,time) VALUES (?,?,?,?,?,?)')
      .run(run, from, to, kind, text.slice(0, 12000), time);
    return { id: Number(res.lastInsertRowid), time };
  }

  private async execute(
    id: string,
    projectId: string,
    prompt: string,
    general: Member,
    reviewer: Member | undefined,
    leaders: Member[],
    workers: Member[],
    state: RunCheckpointState,
    cloud?: CloudRun,
    stopControl?: { requested: boolean; mode?: StopMode; stopScheduler: () => void },
    activeHandle?: {
      policy: EffectivePolicy;
      budget: RunTokenBudget;
      abortController?: AbortController;
      controls: MemberControls;
      checkDeadline?: () => void;
      pendingApprovals: Map<string, ApprovalWaiter>;
    },
    resuming = false,
    textGrant?: TextGrant,
  ) {
    const linkedSessions = this.nativeSessionsForProject(projectId);
    const linkedSession = linkedSessions[0];
    const scheduler = new BoundedScheduler(this.maxConcurrency);
    const controls = activeHandle?.controls ?? new MemberControls();
    const seatState = state.memberControls ??= {};
    const currentAttempt = new AsyncLocalStorage<AbortSignal>();
    const signalForCall = () => currentAttempt.getStore() ?? runSignal;
    if (stopControl) stopControl.stopScheduler = () => { scheduler.stop(); controls.wake(); };
    const runSignal = activeHandle?.abortController?.signal;
    const assertNotStopped = () => {
      activeHandle?.checkDeadline?.();
      if (scheduler.isStopped || stopControl?.requested || runSignal?.aborted) throw new DispatchStopped();
      if (currentAttempt.getStore()?.aborted) throw new DispatchStopped();
      this.requireTeamLease(state.teamFileScope);
    };
    const teamPaths = state.teamFileScope ? new Set(state.teamFileScope.paths) : undefined;
    const workspaceReads = new RunWorkspaceReads();
    const visibleFile = (path: string) => !teamPaths || teamPaths.has(normalizeRelPath(path));
    let claimedSteerId: string | undefined;
    const hasPendingSteer = () => Boolean(state.pendingSteers?.length);
    const steeringContext = () => keepPromptEnds((state.appliedSteers ?? []).map(item => item.text).join('\n'), 4000);
    const failedModels = new Set<string>();
    const failedMemberIds = new Set<string>();
    const busyMemberIds = new Set<string>();
    let firstStop: PauseStop | null = null;
    const loopGuard = new LoopGuard();
    const budget = activeHandle?.budget ?? new RunTokenBudget({ tier: normalizeBudgetTier(state.budgetTier, 'standard'), hardLimit: state.tokenBudget?.hardLimit });
    const profile = budgetProfile(budget.tier);
    const deadlineMs = state.deadlineAt ? Date.parse(state.deadlineAt) : null;
    const started = deadlineMs === null ? null
      : this.studio.store.db.prepare('SELECT started FROM studio_runs WHERE id=?').get(id)?.started;
    const reminderThresholdMs = deadlineMs !== null && typeof started === 'string'
      ? Math.max(5 * MINUTE_MS, (deadlineMs - Date.parse(started)) * 0.3)
      : 0;
    const deadlineReminder = (singleReply = false) => {
      if (deadlineMs === null) return '';
      const remaining = deadlineMs - Date.now();
      if (remaining <= 0 || (!singleReply && remaining > reminderThresholdMs)) return '';
      const seconds = Math.ceil(remaining / 1000);
      const interval = `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
      return `\n【运行截止提醒】剩余时间约 ${interval}。请优先完成当前步骤并整理已取得的结果，避免开启新的耗时任务，留出时间收尾。\n`;
    };
    const getPolicy = (): EffectivePolicy => activeHandle?.policy ?? {
      level: normalizePermissionLevel(state.permissionLevel, 'read_only'),
      custom: state.customPolicy ? sanitizeCustomPolicy(state.customPolicy) : null,
    };

    let taskSeq = Number((this.studio.store.db.prepare('SELECT COUNT(*) AS c FROM studio_tasks WHERE run_id=?').get(id) as { c?: number } | undefined)?.c ?? 0);
    const startTaskRecord = (taskKey: string, fromId: string | null, toId: string, label: string, dependencies?: string[]) => {
      taskSeq++;
      const taskId = randomUUID();
      const taskCode = `T-${String(taskSeq).padStart(3, '0')}`;
      const now = new Date().toISOString();
      this.studio.store.db.prepare(`
        INSERT INTO studio_tasks (id, project_id, run_id, task_code, task_key, from_member_id, to_member_id, label, status, summary, created_at, updated_at, depends_on_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'SENT', NULL, ?, ?, ?)
      `).run(taskId, projectId, id, taskCode, taskKey, fromId, toId, label, now, now, dependencies?.length ? JSON.stringify(dependencies) : null);
      return { taskId, taskCode };
    };
    const updateTaskStatus = (taskId: string, status: 'RECEIVED' | 'IN_PROGRESS' | 'WAITING_APPROVAL' | 'RETURNED' | 'COMPLETED' | 'FAILED' | 'SKIPPED', summary?: string) => {
      const now = new Date().toISOString();
      if (summary !== undefined) {
        this.studio.store.db.prepare('UPDATE studio_tasks SET status=?, summary=?, updated_at=? WHERE id=?').run(status, summary.slice(0, 600), now, taskId);
      } else {
        this.studio.store.db.prepare("UPDATE studio_tasks SET status=?, updated_at=?, claimed_at=COALESCE(claimed_at, CASE WHEN ?='IN_PROGRESS' THEN ? END) WHERE id=?").run(status, now, status, now, taskId);
      }
    };

    const requestApproval = async (
      member: Member,
      taskId: string,
      action: PermissionAction,
      target: string,
      scopeDescription: string,
      reason: string,
      decisionFor: ApprovalWaiter['decisionFor'],
    ): Promise<'APPROVED_ONCE' | 'DENIED'> => {
      if (scheduler.isStopped || stopControl?.requested) throw new DispatchStopped();
      if (!activeHandle) return 'DENIED';
      assertNotStopped();
      const approvalId = randomUUID();
      const now = new Date().toISOString();
      this.studio.store.db.prepare(`
        INSERT INTO studio_approvals
          (id, project_id, run_id, member_id, member_name, action, target, scope_description, reason, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?)
      `).run(approvalId, projectId, id, member.id, member.name, action, target.slice(0, 300), scopeDescription, reason, now);
      updateTaskStatus(taskId, 'WAITING_APPROVAL', `等待用户审批：${PERMISSION_ACTION_LABELS[action]}（${target.slice(0, 120)}）`);
      this.push(id, member.id, null, 'APPROVAL_REQUIRED', `请求审批「${PERMISSION_ACTION_LABELS[action]}」· 目标：${target.slice(0, 180)} · 范围：${scopeDescription}`);
      return new Promise<'APPROVED_ONCE' | 'DENIED'>((resolvePromise, rejectPromise) => {
        activeHandle.pendingApprovals.set(approvalId, {
          resolve: decision => {
            updateTaskStatus(
              taskId,
              'IN_PROGRESS',
              decision === 'APPROVED_ONCE' ? '审批已通过，正在复核权限并继续执行' : '审批已拒绝，正在调整执行方案',
            );
            resolvePromise(decision);
          },
          reject: rejectPromise,
          decisionFor,
        });
      });
    };

    const authorizeWorkspaceAction = async (
      member: Member,
      taskId: string,
      action: PermissionAction,
      target: string,
      ctx?: Parameters<typeof evaluatePermission>[2],
      waitHooks?: {
        captureFingerprint?: () => Promise<string | null>;
        beforeWait?: () => Promise<void>;
        afterWait?: (approved: boolean) => Promise<void>;
      },
    ): Promise<{ allowed: boolean; reason: string }> => {
      this.requireTeamLease(state.teamFileScope);
      if (teamPaths) {
        const path = normalizeRelPath(ctx?.relPath || '.');
        const visible = action === 'file_search'
          ? path === '.' || path === '' || [...teamPaths].some(allowed => allowed === path || allowed.startsWith(path + '/'))
          : teamPaths.has(path);
        if (!['file_read', 'file_search', 'file_write', 'file_delete'].includes(action) || !visible) {
          const reason = '远程任务仅允许在授权文件上使用平台文件工具。命令与测试由创建者在本机运行。';
          this.push(id, member.id, null, 'POLICY_DENIED', reason);
          return { allowed: false, reason };
        }
      }
      if (state.untrustedTrigger && (Boolean(ctx?.command) || !['file_read', 'file_search', 'git_read'].includes(action))) {
        const reason = '自动触发任务只允许读取，禁止执行触发资料中的操作。';
        this.push(id, member.id, null, 'POLICY_DENIED', reason);
        return { allowed: false, reason };
      }
      const evaluate = (parent: EffectivePolicy) => {
        const res = evaluatePermission(member.role === 'REVIEWER' ? narrowPolicy(parent, { level: 'read_only' }) : parent, action, ctx);
        if (teamPaths && action === 'file_delete' && res.decision === 'allow') {
          return { ...res, decision: 'ask' as const, reason: '远程任务删除授权文件需要创建者单次批准。' };
        }
        return res;
      };
      const evalRes = evaluate(getPolicy());
      if (evalRes.decision === 'allow') return { allowed: true, reason: evalRes.reason };
      if (evalRes.decision === 'deny') {
        this.push(id, member.id, null, 'POLICY_DENIED', `服务端拦截「${PERMISSION_ACTION_LABELS[action]}」（${target.slice(0, 160)}）：${evalRes.reason}`);
        return { allowed: false, reason: evalRes.reason };
      }
      if (action === 'command_shell' && ctx?.command) {
        const missingWinCli = detectMissingWindowsCli(ctx.command);
        if (missingWinCli) {
          const reason = `当前 Windows 环境未安装 \`${missingWinCli}\`，无需审批也不应重试该命令。请直接改用平台内置 <<<STUDIO_SEARCH query="关键词或词A|词B" path="可选目录或文件">>> 或 <<<STUDIO_READ>>>。`;
          this.push(id, member.id, null, 'COMMAND_UNAVAILABLE', `${reason}（${ctx.command.slice(0, 160)}）`);
          return { allowed: false, reason };
        }
      }
      const beforeFp = waitHooks?.captureFingerprint ? await waitHooks.captureFingerprint() : null;
      if (waitHooks?.captureFingerprint && beforeFp === null) {
        return { allowed: false, reason: '无法校验审批目标的当前内容，请缩小作用范围后重试。' };
      }
      await waitHooks?.beforeWait?.();
      const decision = await requestApproval(member, taskId, action, target, evalRes.scopeDescription, evalRes.reason, policy => evaluate(policy).decision);
      await waitHooks?.afterWait?.(decision === 'APPROVED_ONCE');
      if (decision === 'APPROVED_ONCE') {
        const current = evaluate(getPolicy());
        if (current.decision === 'deny') return { allowed: false, reason: current.reason };
        if (beforeFp !== null && waitHooks?.captureFingerprint) {
          const afterFp = await waitHooks.captureFingerprint();
          if (afterFp !== beforeFp) {
            const staleMsg = `审批等待期间目标文件或工作副本已被其他成员修改，本次过期授权已自动取消（${target.slice(0, 140)}），请重新读取最新内容后再操作。`;
            this.push(id, member.id, null, 'POLICY_DENIED', staleMsg);
            return { allowed: false, reason: staleMsg };
          }
        }
        return { allowed: true, reason: '当前操作已获授权' };
      }
      return { allowed: false, reason: `「${PERMISSION_ACTION_LABELS[action]}」（目标：${target}）的授权请求已被拒绝。` };
    };

    const triggerStop = (stop: PauseStop): never => {
      if (!firstStop) firstStop = stop;
      scheduler.stop();
      controls.wake();
      throw stop;
    };

    const currentModel = (member: Member) => {
      const latest = this.studio.store.member(projectId, member.id)!;
      return this.studio.store.model(latest.modelId)!;
    };

    const modelFailureKey = (member: Member, modelId: string) => {
      const primary = this.studio.accounts.binding(member.id)?.primary;
      return primary ? `${primary.accountId}:${primary.modelId}` : modelId;
    };
    const isQuotaBlocked = (member: Member, provider: Provider) =>
      Boolean(state.quotaBlockedProviders[provider]) && !this.studio.accounts.binding(member.id);

    const canCallModel = (member: Member) => {
      const model = currentModel(member);
      if (!isExternalProvider(model.provider)) return true;
      if (isQuotaBlocked(member, model.provider)) return false;
      if (!cloud || cloud.unlimited) return true;
      return Boolean(cloud.providers.has(model.provider) && cloud.remaining > 0);
    };

    const memberBadge = (member: Member) => {
      const model = currentModel(member);
      return `${member.name}（${model.name} / ${model.provider}:${model.model}）`;
    };
    const persistProgress = () => {
      if (stopControl?.mode === 'deadline') return;
      state.tokenBudget = budget.snapshot();
      state.permissionLevel = getPolicy().level;
      state.customPolicy = getPolicy().custom;
      this.saveCheckpoint(
        id,
        projectId,
        this.inferPhase(state, leaders, workers, state.checkMode === 'self' || Boolean(reviewer)),
        state,
        stopControl?.requested ? { pauseKind: 'USER', blockedTask: '手动暂停' } : undefined,
      );
    };

    // A task gets one automatic recovery across all layers, even after a checkpoint restart.
    const claimRecovery = (taskKey: string, kind: 'retry' | 'account' | 'member') => {
      const used = state.automaticRecoveries ??= {};
      if (used[taskKey]) return false;
      used[taskKey] = kind;
      persistProgress();
      return true;
    };

    const coldResumePending = new Set(resuming ? [general, ...leaders, ...workers].map(member => member.id) : []);
    const reworkTask = (key: string) => /:(?:revision|rework)(?:[:\-]|$)/.test(key);
    const liveWorktreeSnapshot = async (dir: string | null | undefined, member: Member, isolated: boolean) => {
      if (!dir || !activeProject.workspaceDir || !['workspace', 'full_access'].includes(getPolicy().level)) return '';
      const [status, changes] = await Promise.all([
        deliverableGit(dir, ['--no-optional-locks', '-c', 'core.fsmonitor=false', 'status', '--short', '--untracked-files=normal'], 32 * 1024),
        deliverableGit(dir, ['diff', '--no-ext-diff', '--no-textconv', '--stat', 'HEAD', '--'], 32 * 1024),
      ]);
      const logs = this.studio.store.db.prepare(`
        SELECT command, exit_code, full_log FROM studio_command_logs
        WHERE project_id=? AND run_id=? AND (?=0 OR member_id=?)
          AND (exit_code IS NULL OR exit_code<>0 OR lower(command) LIKE '%test%' OR lower(command) LIKE '%verify%')
        ORDER BY rowid DESC LIMIT 3
      `).all(projectId, id, Number(isolated), member.id) as Array<{ command: string; exit_code: number | null; full_log: string }>;
      const data = (value: string) => value.replace(/<<<|>>>/g, '…');
      const receipts = logs.map(log => `${data(log.command.slice(0, 110))} (exit=${log.exit_code ?? '未取得'})\n${data(log.full_log.slice(-290))}`);
      const section = (label: string, result: typeof status, limit: number) =>
        `${label}\n${result.ok ? data(keepPromptEnds(result.output, limit)) || '（无改动）' : '（不可用或输出过长）'}`;
      return ('\n\n【真实工作现场快照｜以下为工具输出，请核对现场并继续当前任务】\n'
        + section('git status --short', status, 680) + '\n'
        + section('git diff --stat HEAD', changes, 780) + '\n近期验证或失败命令：\n'
        + (receipts.join('\n') || '（无平台命令回执）')).slice(0, LIVE_WORKTREE_LIMIT);
    };

    const accountBlocks = state.accountBlocks ??= {};
    const activeSlots = state.activeSlots ??= {};
    const activeBackupAccountIds = state.activeBackupAccountIds ??= {};
    const activeSlotTasks = state.activeSlotTasks ??= {};
    const activeBackupBindings = state.activeBackupBindings ??= {};
    const switchSlot = (member: Member, from: AccountBinding, to: AccountBinding, taskKey: string, task: string, slot: 'primary' | 'backup', reason: string) => {
      this.studio.store.atomic(() => {
        activeSlots[member.id] = slot;
        if (slot === 'backup') {
          activeBackupAccountIds[member.id] = to.accountId;
          activeBackupBindings[member.id] = to;
          this.studio.store.db.prepare(`
            UPDATE studio_handoffs SET status='COMPLETED_BY_DELEGATE', to_member_id=?, to_provider=?, resolved_at=?
            WHERE run_id=? AND task_key=? AND from_member_id=? AND status='WAITING_RECOVERY'
          `).run(member.id, to.providerId, new Date().toISOString(), id, taskKey, member.id);
        } else {
          delete activeBackupAccountIds[member.id];
          delete activeBackupBindings[member.id];
        }
        activeSlotTasks[member.id] = taskKey;
        const accounts = this.studio.accounts;
        const toAcc = accounts.get(to.accountId);
        const toModelName = toAcc.models.find(m => m.id === to.modelId)?.name ?? to.modelId;
        this.push(id, member.id, member.id, 'ACCOUNT_HANDOFF', JSON.stringify({
          memberId: member.id, taskKey, step: task, activeSlot: slot, reason,
          fromAccountId: from.accountId, toAccountId: to.accountId,
          from: accounts.get(from.accountId).alias, to: toAcc.alias,
          toProviderId: to.providerId, toModelId: to.modelId, toModelName, toEffort: to.effort ?? null,
        }));
        persistProgress();
      });
    };

    const callAccount = async (taskId: string, correction: boolean, member: Member, payload: string, taskKey: string, task: string,
      retry: (code: string) => boolean, maxAllowedOutput: number | undefined, onMetered: (reply: MeteredModelResponse) => void, opts: StepOptions | undefined, deltaInput?: string,
      toolModeOverride?: ToolMode, chatMessages?: Array<Record<string, unknown>>) => {
      assertNotStopped();
      const accounts = this.studio.accounts;
      const bindings = accounts.binding(member.id);
      const policy = getPolicy();
      const selectedSession = linkedSessions.find(session => session.member_id === member.id);
      if (state.sessionDevelopment) {
        const fixed=state.sessionDevelopment[member.id], active=bindings?.primary;
        if (!fixed || !active || fixed.accountId!==active.accountId || fixed.modelId!==active.modelId || fixed.providerId!==active.providerId || fixed.effort!==active.effort ||
            bindings?.backup || bindings?.backups?.length || accounts.get(active.accountId).billingType!=='subscription') {
          throw new StudioError('NATIVE_SESSION_MISMATCH','本轮会话开发的账号或模型已变化，未继续调用。');
        }
      }
      const toolMode = selectedSession || opts?.readOnly || member.role === 'REVIEWER' || taskKey === 'general:plan' || taskKey.endsWith(':scope')
        ? 'platform' : toolModeOverride ?? state.requestedToolMode;
      const timedSolo = deadlineMs !== null && state.executionMode === 'fast_direct'
        && taskKey === 'general:direct_exec' && member.id === general.id && policy.level === 'read_only'
        && toolMode === 'platform' && !teamPaths && !linkedSessions.length && !state.unattended && !state.untrustedTrigger
        && this.studio.members(projectId).length === 1;
      const persistSessionBase = toolMode === 'native_full' && member.role !== 'REVIEWER';
      let started = false;
      const base = {
        onCallStart: (callId: string) => {
          linkTaskCall(this.studio.store.db, taskId, callId, correction || started);
          started = true;
        },
        permissionLevel: opts?.readOnly || member.role === 'REVIEWER' ? 'read_only' as const : policy.level,
        customPolicy: opts?.readOnly || member.role === 'REVIEWER' ? null : policy.custom,
        toolMode,
        budgetTier: budget.tier,
        allowNativeSubagents: Boolean(state.allowNativeSubagents),
        maxTurns: profile.maxNativeTurns,
        maxAllowedOutput,
        workDir: selectedSession ? selectedSession.work_dir || null : policy.level === 'full_access' || (policy.level === 'workspace' && toolMode === 'native_full')
          ? (opts?.isolated?.dir ?? workDir) : null,
        allowHostWide: !opts?.isolated && !opts?.readOnly && policy.level === 'full_access' && state.allowHostWide === true,
        signal: signalForCall(),
        runId: id,
        cliDeadlineMs: timedSolo ? deadlineMs : undefined,
        persistSession: persistSessionBase,
        ...(selectedSession ? { requireResume: true } : {}),
        platformFileReply: opts?.platformFileReply,
        ...(opts?.trustedProtocol ? { trustedProtocol: opts.trustedProtocol } : {}),
        ...(chatMessages?.length ? { chatMessages } : {}),
      } as const;
      const canPersistForProvider = (provider: string) =>
        Boolean(selectedSession) || (persistSessionBase
        && (!isExternalProvider(provider) || effectiveCliToolMode(provider, toolMode, !base.allowHostWide) === 'native_full'));
      const resolveSessionMeta = async (provider: string, accountId: string | null, modelId: string, handoff = false) => {
        const snapshot = member.role !== 'REVIEWER' && (handoff || reworkTask(taskKey) || coldResumePending.has(member.id))
          ? await liveWorktreeSnapshot(opts?.isolated?.dir ?? workDir, member, Boolean(opts?.isolated))
          : '';
        const priorSteers = coldResumePending.has(member.id) && member.role !== 'REVIEWER' ? steeringContext() : '';
        const fullPrompt = payload + snapshot + (priorSteers ? '\n\n本轮已送达的用户纠偏：\n' + priorSteers : '');
        if (selectedSession) {
          if (provider !== selectedSession.provider || accountId !== selectedSession.account_id) {
            throw new StudioError('NATIVE_SESSION_MISMATCH', '恢复会话必须使用原账号。');
          }
          return {
            promptText: (deltaInput || fullPrompt), resumeSessionId: selectedSession.session_id,
            resumeFallbackPrompt: undefined, previousSessionUsage: null, persistSession: true,
          };
        }
        if (!canPersistForProvider(provider)) {
          return {
            promptText: fullPrompt,
            resumeSessionId: null as string | null,
            resumeFallbackPrompt: undefined as string | undefined,
            previousSessionUsage: null as { input: number; output: number; cached: number } | null,
            persistSession: false,
          };
        }
        const saved = state.nativeSessions?.[member.id];
        if (
          saved
          && saved.provider === provider
          && saved.accountId === accountId
          && saved.modelId === modelId
          && saved.workDir === (base.workDir ?? null)
          && (provider !== 'antigravity' || (saved.usageVersion === 2 && saved.cumulativeUsage))
        ) {
          return {
            promptText: (deltaInput || payload) + (handoff || reworkTask(taskKey) ? snapshot : ''),
            resumeSessionId: saved.sessionId,
            resumeFallbackPrompt: fullPrompt,
            previousSessionUsage: saved.cumulativeUsage ?? null,
            persistSession: true,
          };
        }
        return {
          promptText: fullPrompt,
          resumeSessionId: null as string | null,
          resumeFallbackPrompt: undefined as string | undefined,
          previousSessionUsage: null as { input: number; output: number; cached: number } | null,
          persistSession: true,
        };
      };
      const recordSession = (
        provider: string,
        accountId: string | null,
        modelId: string,
        resumedFrom: string | null,
        res: { sessionId?: string | null; sessionResumed?: boolean; cumulativeSessionUsage?: { input: number; output: number; cached: number } | null },
      ) => {
        if (signalForCall()?.aborted) return;
        coldResumePending.delete(member.id);
        if (!canPersistForProvider(provider) || !res?.sessionId) {
          if (state.nativeSessions?.[member.id]) {
            delete state.nativeSessions[member.id];
          }
          return;
        }
        const actuallyResumed = Boolean(
          resumedFrom
          && res.sessionId === resumedFrom
          && res.sessionResumed !== false,
        );
        const prior = state.nativeSessions?.[member.id];
        const cumulativeUsage = res.cumulativeSessionUsage
          ?? (actuallyResumed ? prior?.cumulativeUsage ?? null : null);
        state.nativeSessions ??= {};
        state.nativeSessions[member.id] = {
          provider,
          accountId,
          modelId,
          sessionId: res.sessionId,
          workDir: base.workDir ?? null,
          cumulativeUsage,
          usageVersion: 2,
        };
        if (actuallyResumed) {
          this.push(id, member.id, null, 'SESSION_RESUMED', `复用持久会话 ${res.sessionId.slice(0, 8)} 续跑（跳过冷启动重扫代码）。`);
        }
      };
      const checkIterationBinding = (actual?: AccountBinding) => {
        const fixed = state.sessionDevelopment?.[member.id] ?? state.sessionTargetBinding;
        if (fixed !== undefined && (fixed === null ? Boolean(actual) : !actual || fixed.providerId !== actual.providerId ||
            fixed.accountId !== actual.accountId || fixed.modelId !== actual.modelId || fixed.effort !== actual.effort)) {
          throw new StudioError('NATIVE_SESSION_MISMATCH', '本轮锁定的账号或模型已变化，未继续调用。');
        }
        if (!state.iterationBindings) return;
        const expected = state.iterationBindings[member.id];
        if (!expected || !actual || expected.providerId !== actual.providerId || expected.accountId !== actual.accountId
          || expected.modelId !== actual.modelId || expected.effort !== actual.effort
          || accounts.get(actual.accountId).billingType !== 'subscription') {
          throw new StudioError('ITERATION_BINDING_CHANGED', '自迭代账号或模型与本轮授权不符，已阻止调用。');
        }
      };
      checkIterationBinding(bindings?.primary);
      if (!bindings) {
        const directModel = currentModel(member);
        if ((state.untrustedTrigger || state.disallowPayg) && defaultsToPayg(directModel.provider)) {
          throw new StudioError(
            state.untrustedTrigger ? 'TRIGGER_PAID_ACCOUNT' : 'PAYG_CONFIRM_REQUIRED',
            state.untrustedTrigger ? '只读自动触发任务不调用按量账号。' : '未确认按量付费前，禁止调用按量付费模型。',
          );
        }
        const sess = await resolveSessionMeta(directModel.provider, null, directModel.model);
        assertNotStopped();
        const res = await this.studio.testMember(projectId, member.id, sess.promptText, retry, cloud, {
          ...base,
          persistSession: sess.persistSession,
          resumeSessionId: sess.resumeSessionId,
          resumeFallbackPrompt: sess.resumeFallbackPrompt,
          previousSessionUsage: sess.previousSessionUsage,
          onMetered: reply => {
            recordSession(directModel.provider, null, directModel.model, sess.resumeSessionId, reply);
            onMetered(reply);
          },
        });
        return res;
      }
      const chosen = state.sessionRecipients ? undefined : state.smartPlan?.picks[member.id];
      const primary = chosen && chosen.accountId === bindings.primary.accountId
        && chosen.providerId === bindings.primary.providerId && accounts.get(chosen.accountId).billingType === 'subscription'
        ? accounts.validate(chosen) : bindings.primary;
      const backups = (bindings.backups?.length ? bindings.backups : (bindings.backup ? [bindings.backup] : []))
        .filter(b => b.autoSwitchOnQuota && accounts.get(b.accountId).status === 'connected'
          && ((!state.untrustedTrigger && !state.disallowPayg) || accounts.get(b.accountId).billingType !== 'payg'));
      const invoke = async (binding: AccountBinding, costLimitUsd?: number | null, handoff = false) => {
        if (scheduler.isStopped) throw new DispatchStopped();
        checkIterationBinding(binding);
        const account = accounts.get(binding.accountId);
        if ((state.untrustedTrigger || state.disallowPayg) && account.billingType === 'payg') {
          throw new StudioError(
            state.untrustedTrigger ? 'TRIGGER_PAID_ACCOUNT' : 'PAYG_CONFIRM_REQUIRED',
            state.untrustedTrigger ? '只读自动触发任务不调用按量账号。' : '未确认按量付费前，禁止调用或自动切换到按量账号。',
          );
        }
        accounts.validate(binding);
        const quota = await accounts.quota(account, binding.modelId);
        const blocked = accountBlocks[account.quotaPoolId];
        if (quota?.available === false) {
          const reason = '官方额度窗口已用尽。';
          accountBlocks[account.quotaPoolId] = { reason, resetAt: quota.resetAt };
          persistProgress();
          throw new StudioError('MODEL_QUOTA', reason, { resetAt: quota.resetAt });
        }
        if (blocked) {
          if (quota?.available === true || (quota?.available !== false && blocked.resetAt && Date.parse(blocked.resetAt) <= Date.now())) {
            delete accountBlocks[account.quotaPoolId];
          } else {
            throw new StudioError('MODEL_QUOTA', blocked.reason, { resetAt: blocked.resetAt });
          }
        }
        if (handoff && !claimRecovery(taskKey, 'account')) {
          throw new StudioError('MODEL_QUOTA', '本任务已使用一次自动恢复，请手动继续。');
        }
        const sess = await resolveSessionMeta(binding.providerId, binding.accountId, binding.modelId, handoff);
        try {
          assertNotStopped();
          const res = await this.studio.testMember(projectId, member.id, sess.promptText, retry, cloud, {
            ...base,
            permissionLevel: opts?.readOnly || member.role === 'REVIEWER' ? 'read_only' : getPolicy().level,
            customPolicy: opts?.readOnly || member.role === 'REVIEWER' ? null : getPolicy().custom,
            binding,
            costLimitUsd,
            backupAccount: binding.accountId !== primary.accountId,
            persistSession: sess.persistSession,
            resumeSessionId: sess.resumeSessionId,
            resumeFallbackPrompt: sess.resumeFallbackPrompt,
            previousSessionUsage: sess.previousSessionUsage,
            ...(chatMessages?.length ? { chatMessages } : {}),
            onMetered: reply => {
              recordSession(binding.providerId, binding.accountId, binding.modelId, sess.resumeSessionId, reply);
              onMetered(reply);
            },
          });
          return res;
        } catch (error) {
          if (error instanceof StudioError && error.code === 'MODEL_QUOTA') {
            const quota = await accounts.quota(account, binding.modelId, true);
            accountBlocks[account.quotaPoolId] = { reason: error.message, resetAt: error.meta?.resetAt ?? quota?.resetAt ?? null };
            persistProgress();
          } else if (error instanceof StudioError && error.code === 'MODEL_NOT_FOUND') {
            accounts.markModelUnavailable(binding);
          }
          throw error;
        }
      };

      const backupFailoverCodes = new Set([
        'MODEL_QUOTA', 'BACKUP_COST_LIMIT', 'MODEL_RESPONSE', 'MODEL_TIMEOUT',
        'MODEL_BUSY', 'MODEL_CLI', 'MODEL_CONNECTION', 'MODEL_HTTP', 'MODEL_OFFLINE', 'MODEL_NOT_FOUND', 'MODEL_AUTH',
        // A refused agent hands over to a backup whose program has evidence; with none left the refusal stops the run.
        'AGENT_UNVERIFIED',
      ]);
      const tryProjectPeerFallback = async (
        fromBinding: AccountBinding,
        startReason: string,
        triedAccountIds: Set<string>,
        triedQuotaPools: Set<string>,
      ) => {
        const peerCandidates = await this.projectPeerFallbackCandidates(projectId, member, triedAccountIds, triedQuotaPools);
        let prev = fromBinding;
        let lastReason = startReason;
        let lastErr: unknown = null;
        for (const peer of peerCandidates) {
          assertNotStopped();
          if (!seatEnabled(seatState,peer.peerId)) continue;
          triedAccountIds.add(peer.binding.accountId);
          try {
            const acc = accounts.get(peer.binding.accountId);
            if (cloud && isExternalProvider(peer.binding.providerId)) {
              cloud.providers.add(peer.binding.providerId);
            }
            const result = await invoke(peer.binding, null, true);
            const handoffReason = member.role === 'GENERAL_LEADER'
              ? `总负责人额度/调用受阻，已由项目内可用成员「${peer.peerName}」（${acc.alias || acc.providerId}）自动接棒协调（原原因：${lastReason}）`
              : `已由项目内可用成员「${peer.peerName}」（${acc.alias || acc.providerId}）自动接棒执行（原原因：${lastReason}）`;
            switchSlot(member, prev, peer.binding, taskKey, task, 'backup', handoffReason);
            if (member.role === 'GENERAL_LEADER') {
              this.push(id, member.id, peer.peerId, 'QUOTA_HANDOFF', `总负责人「${member.name}」不可用（${lastReason.slice(0, 80)}），已由项目成员「${peer.peerName}」接手执行：${task}（等待结果与验收）`);
            }
            return result;
          } catch (err) {
            if (state.automaticRecoveries?.[taskKey]) throw err;
            lastErr = err;
            if (err instanceof StudioError && backupFailoverCodes.has(err.code)) {
              try {
                const pAcc = accounts.get(peer.binding.accountId);
                if (err.code === 'MODEL_QUOTA') triedQuotaPools.add(pAcc.quotaPoolId);
              } catch {}
              prev = peer.binding;
              lastReason = err.message;
              continue;
            }
            throw err;
          }
        }
        if (lastErr) throw lastErr;
        return null;
      };

      const tryDynamicUnassignedFallback = async (
        fromBinding: AccountBinding,
        startReason: string,
        triedAccountIds: Set<string>,
        triedQuotaPools: Set<string>,
      ) => {
        const dynamicCandidates = await this.automaticFallbackCandidates(projectId, member, general, triedAccountIds, triedQuotaPools);

        let prev = fromBinding;
        let lastReason = startReason;
        let lastErr: unknown = null;
        for (const dyn of dynamicCandidates) {
          try {
            const acc = accounts.get(dyn.accountId);
            if (cloud && isExternalProvider(dyn.providerId)) {
              cloud.providers.add(dyn.providerId);
            }
            const result = await invoke(dyn, null, true);
            switchSlot(member, prev, dyn, taskKey, task, 'backup', '自动借用未指定账号「' + (acc.alias || acc.providerId) + '」兜底（原原因：' + lastReason + '）');
            return result;
          } catch (err) {
            if (state.automaticRecoveries?.[taskKey]) throw err;
            lastErr = err;
            if (err instanceof StudioError && backupFailoverCodes.has(err.code)) {
              prev = dyn;
              lastReason = err.message;
              continue;
            }
            throw err;
          }
        }
        if (lastErr) throw lastErr;
        return null;
      };

      const runBackupChain = async (fromBinding: AccountBinding, startReason: string, startIndex = 0, initialError?: StudioError) => {
        let prev = fromBinding;
        let lastReason = startReason;
        let lastError: unknown = null;
        const triedAccountIds = new Set<string>([primary.accountId, fromBinding.accountId]);
        const triedQuotaPools = new Set<string>();
        const exhaustedQuotaCandidates: QuotaResetCandidate[] = [];
        try {
          const pAcc = accounts.get(primary.accountId);
          const pBlock = accountBlocks[pAcc.quotaPoolId];
          if (pBlock) triedQuotaPools.add(pAcc.quotaPoolId);
          if (initialError?.code === 'MODEL_QUOTA' || pBlock) {
            const pReset = (typeof initialError?.meta?.resetAt === 'string' && initialError.meta.resetAt)
              ? initialError.meta.resetAt
              : (pBlock?.resetAt ?? null);
            exhaustedQuotaCandidates.push({
              provider: pAcc.providerId,
              model: primary.modelId,
              resetAt: pReset,
            });
          }
        } catch {}
        for (let i = startIndex; i < backups.length; i++) {
          const candidate = backups[i];
          triedAccountIds.add(candidate.accountId);
          try {
            const account = accounts.get(candidate.accountId);
            accounts.validate(candidate);
            const quota = await accounts.quota(account, candidate.modelId);
            if (quota?.available === false) {
              triedQuotaPools.add(account.quotaPoolId);
              exhaustedQuotaCandidates.push({
                provider: account.providerId,
                model: candidate.modelId,
                resetAt: quota.resetAt ?? accountBlocks[account.quotaPoolId]?.resetAt ?? null,
              });
              lastReason = '备用账号额度已用尽';
              lastError = new StudioError('MODEL_QUOTA', '主账号和备用账号的额度均已用尽。', { resetAt: quota.resetAt, provider: account.providerId, model: candidate.modelId });
              continue;
            }
            const result = await invoke(candidate, candidate.costLimitUsd, activeBackupAccountIds[member.id] !== candidate.accountId);
            if (activeSlots[member.id] !== 'backup' || activeBackupAccountIds[member.id] !== candidate.accountId) {
              switchSlot(member, prev, candidate, taskKey, task, 'backup', lastReason);
            }
            return result;
          } catch (err) {
            if (state.automaticRecoveries?.[taskKey]) throw err;
            lastError = err;
            if (err instanceof StudioError && backupFailoverCodes.has(err.code)) {
              try {
                const cAcc = accounts.get(candidate.accountId);
                if (err.code === 'MODEL_QUOTA') {
                  triedQuotaPools.add(cAcc.quotaPoolId);
                  const cReset = (typeof err.meta?.resetAt === 'string' && err.meta.resetAt)
                    ? err.meta.resetAt
                    : (accountBlocks[cAcc.quotaPoolId]?.resetAt ?? null);
                  exhaustedQuotaCandidates.push({
                    provider: cAcc.providerId,
                    model: candidate.modelId,
                    resetAt: cReset,
                  });
                }
              } catch {}
              prev = candidate;
              lastReason = err.message;
              continue;
            }
            throw err;
          }
        }
        const peerRes = await tryProjectPeerFallback(prev, lastReason, triedAccountIds, triedQuotaPools);
        if (peerRes) return peerRes;
        const dynRes = await tryDynamicUnassignedFallback(prev, lastReason, triedAccountIds, triedQuotaPools);
        if (dynRes) return dynRes;
        const lastIsQuota = lastError instanceof StudioError && lastError.code === 'MODEL_QUOTA';
        if (initialError && initialError.code !== 'MODEL_QUOTA' && (!lastError || lastIsQuota)) throw initialError;
        if (exhaustedQuotaCandidates.length > 0 && (lastIsQuota || !lastError || initialError?.code === 'MODEL_QUOTA')) {
          const chosen = pickCanonicalQuotaReset(exhaustedQuotaCandidates)!;
          throw new StudioError('MODEL_QUOTA', '主账号和备用账号的额度均已用尽。', {
            resetAt: chosen.resetAt,
            provider: chosen.provider,
            model: chosen.model,
          });
        }
        if (lastError) throw lastError;
        if (initialError) throw initialError;
        throw new StudioError('MODEL_QUOTA', '主账号和备用账号的额度均已用尽。');
      };

      const runBorrowedBinding = async (borrowed: AccountBinding) => {
        try {
          const account = accounts.get(borrowed.accountId);
          if (account.billingType === 'payg') throw new StudioError('MODEL_AUTH', '按量账号不能作为自动借用账号。');
          if (cloud && isExternalProvider(borrowed.providerId)) cloud.providers.add(borrowed.providerId);
          return await invoke(borrowed, null, activeBackupAccountIds[member.id] !== borrowed.accountId);
        } catch (error) {
          if (selectedSession || state.sessionDevelopment || state.automaticRecoveries?.[taskKey] || !(error instanceof StudioError) || !backupFailoverCodes.has(error.code)) throw error;
          return runBackupChain(borrowed, error.message);
        }
      };

      if (state.sessionTargetMemberId || selectedSession || state.sessionDevelopment) return invoke(primary);
      if (activeSlots[member.id] === 'backup') {
        const fixedIndex = backups.findIndex(backup => backup.accountId === activeBackupAccountIds[member.id]);
        const fixed = backups[fixedIndex];
        const borrowed = activeBackupBindings[member.id];
        const previous = fixed ?? borrowed ?? backups[0];
        if (previous) {
          try {
            if (fixed) return await runBackupChain(fixed, '本轮继续由接手账号执行', fixedIndex);
            if (borrowed) return await runBorrowedBinding(borrowed);
            return await runBackupChain(previous, '接手账号不可用，尝试其他备用账号');
          } catch (error) {
            if (state.automaticRecoveries?.[taskKey] || !(error instanceof StudioError) || !backupFailoverCodes.has(error.code)) throw error;
            const result = await invoke(primary, null, true);
            switchSlot(member, previous, primary, taskKey, task, 'primary', '接手账号无法继续，已恢复由主账号执行：' + error.message);
            return result;
          }
        }
      }
      try {
        return await invoke(primary);
      } catch (error) {
        if (selectedSession || state.sessionDevelopment || state.automaticRecoveries?.[taskKey] || !(error instanceof StudioError) || !backupFailoverCodes.has(error.code)) throw error;
        const hasPeerTeam = member.role !== 'REVIEWER' && this.studio.members(projectId).some(m => m.id !== member.id && m.role !== 'REVIEWER');
        if (!backups.length && !hasPeerTeam && !this.studio.project(projectId)?.autoFallbackAccounts) throw error;
        return runBackupChain(primary, error.message, 0, error);
      }
    };

    const cleanUserReply = (text: string) => stripFileDirectives(text)
      .replace(/^\s*(?:\*\*组织职位\*\*|组织职位)[：:][^\n]*\n+/g, '')
      .replace(/^\s*(?:\*\*功能身份\*\*|功能身份)[：:][^\n]*\n+/g, '')
      .replace(/^\s*---+\s*\n+/g, '')
      .trim() || text.trim();

    const platformUpgrade = requestsPlatformUpgrade(prompt);
    const finishRun = (finalState: 'COMPLETED' | 'APPROVED' | 'REJECTED', candidate: string, review?: { reviewerId: string; notes: string }) => {
      activeHandle?.checkDeadline?.();
      const latest = this.studio.store.deliverables(projectId, id)[0];
      const verified = latest && this.studio.store.deliverable(projectId, id, { versionNo: latest.versionNo })?.testEvidence;
      if (!state.usedOnlyMock && verified?.status === 'passed' && verified.summary && !candidate.includes(verified.summary)) {
        candidate = `${candidate.trim()}\n\n【MESH 自动验证结果】\n${verified.summary}`;
      }
      if (platformUpgrade && !candidate.includes(platformUpgradeReminder)) {
        candidate = `${candidate}\n\n${platformUpgradeReminder}`;
      }
      this.studio.store.atomic(() => {
        if (stopControl?.requested) return;
        const updated = this.studio.store.db.prepare("UPDATE studio_runs SET state=?, artifact=? WHERE id=? AND state='RUNNING'")
          .run(finalState, candidate, id);
        if (!updated.changes) return;
        this.closeStaleRunTasks(id, '运行已进入终态，遗留任务已自动收口');
        state.tokenBudget = budget.snapshot();
        state.permissionLevel = getPolicy().level;
        state.customPolicy = getPolicy().custom;
        if (state.addedMemberIds?.length) {
          let archivedCount = 0;
          for (const tempId of state.addedMemberIds) {
            const r = this.studio.store.db.prepare('UPDATE members SET archived=1 WHERE project_id=? AND id=? AND archived=0').run(projectId, tempId);
            if (r.changes) archivedCount++;
          }
          if (archivedCount > 0) {
            this.push(id, general.id, null, 'STAFFING_CLEANED', `本轮已完成，已自动归档 ${archivedCount} 位临时增援成员（历史调用与用量已保留）。`);
          }
        }
        this.saveCheckpoint(id, projectId, 'DONE', state);
        if (review) this.push(id, review.reviewerId, general.id, finalState, review.notes);
        this.push(id, general.id, null, 'FINAL_REPLY', candidate);
      });
    };

    const markProviderQuotaBlocked = async (provider: ExternalProvider, modelName: string, error: StudioError) => {
      let resetAt = error.meta?.resetAt ?? null;
      if (!resetAt) {
        try {
          const official = await this.quotaChecker(provider, { refresh: true, model: modelName });
          if (official.resetAt) resetAt = official.resetAt;
        } catch {}
      }
      state.quotaBlockedProviders[provider] = {
        resetAt,
        reason: error.message,
        since: new Date().toISOString(),
      };
      return resetAt;
    };

    const activeProject = this.studio.project(projectId);
    const workDir = this.worktrees.executionPath(projectId, id) ?? activeProject.workspaceDir ?? null;
    // No agent prompt, tool/evidence loop, attachments, automatic handoff or retry.
    // The only context admitted here is this chat's own previous turns.
    if (state.textOnly || textGrant) {
      if (!textGrant || !state.textOnly || resuming || state.disallowPayg || workDir || getPolicy().level !== 'read_only'
          || linkedSessions.length || state.teamFileScope || state.unattended || state.untrustedTrigger) {
        throw new StudioError('TEXT_UNAVAILABLE','本次纯文本授权已失效，请在桌面重新发送。');
      }
      assertNotStopped();
      const payload = state.dialogueHistory ? 'Earlier chat:\n' + state.dialogueHistory + '\n\nCurrent request:\n' + prompt : prompt;
      const model = this.studio.accountModel(textGrant.binding);
      const {reservation,maxAllowedOutput,estIn} = budget.reserveCall({model,member:general,project:activeProject,prompt:payload,recoveryAllowance:0,mayHandoff:false,mayUseDeepseek:false});
      const task = startTaskRecord('general:text',null,general.id,'纯文本回复');
      updateTaskStatus(task.taskId,'IN_PROGRESS');
      this.push(id,null,general.id,'WORKING','单人纯文本 · 不提供文件、命令、联网或插件工具');
      let billed = false;
      let budgetError: StudioError | undefined;
      try {
        const reply = await this.studio.testMember(projectId,general.id,payload,()=>false,cloud,{
          textGrant, binding:textGrant.binding,permissionLevel:'read_only',toolMode:'platform',runId:id,
          signal:signalForCall(),maxAllowedOutput,
          onCallStart:callId=>linkTaskCall(this.studio.store.db,task.taskId,callId,false),
          onMetered:response=>{
            billed=true;
            // The model already billed this call. Commit the receipt before surfacing a budget error.
            try {
              budget.settle(reservation,{input:response.input,output:response.output,cached:response.cached,
                provider:response.provider,model:response.modelTag},{input:estIn,output:estimateTokens(response.answer)});
            } catch (error) {
              if (!(error instanceof StudioError) || error.code !== 'TOKEN_BUDGET_EXCEEDED') throw error;
              budgetError=error;
            }
          },
        });
        assertNotStopped();
        if (budgetError) {
          persistProgress();
          throw new StudioError('TOKEN_BUDGET_EXCEEDED','本轮用量已超过预算，已记录用量。未重新发送。');
        }
        state.usedOnlyMock=false;
        state.candidate=reply.answer.trim();
        updateTaskStatus(task.taskId,'COMPLETED',state.candidate);
        this.push(id,general.id,null,'TASK_DONE','纯文本回复已完成');
        finishRun('COMPLETED',state.candidate);
      } catch (error) {
        if (!billed) budget.release(reservation);
        updateTaskStatus(task.taskId,stopControl?.requested?'SKIPPED':'FAILED','纯文本请求未完成，不自动重试。');
        throw error;
      }
      return;
    }
    const contextBegin = performance.now();
    const integrationDir = workDir;
    const shared = state.sharedRevision && !teamPaths ? sharedNote(this.studio,projectId) : null;
    const sourceBlock = shared?.revision && shared.revision === state.sharedRevision ? sharedReference(shared) : '';
    const runtimeBlock = formatRuntimeContext({
      version: platformVersion(),
      workMode: activeProject.workMode ?? 'chat',
      workspaceDir: workDir,
    }, prompt);
    const skillPrompt = state.untrustedTrigger ? prompt.split('\n\n[不可信触发资料', 1)[0] : prompt;
    const skillsBegin = performance.now();
    const skillContext = teamPaths ? '' : this.skills.context(skillPrompt, activeProject.workspaceDir);
    const skillsMs = Math.round(performance.now()-skillsBegin);
    const autoProjectProfile = inspectProjectProfile(workDir);
    const projectRulesList = teamPaths ? [] : this.rules.list(projectId);
    const projectRulesBlock = projectRulesList.length
      ? `\n\n【本项目长期规则（务必遵守）】\n${projectRulesList.map((r, idx) => `${idx + 1}. ${r.text}`).join('\n')}\n`
      : '';
    const projectProfileBlock = teamPaths ? '\n\n只能读写明确授权的文件。由创建者在本机运行命令及测试。交付请注明尚未在本机验收。' : autoProjectProfile.summaryText
      ? `\n\n【自动项目画像】\n${autoProjectProfile.summaryText}${autoProjectProfile.guidanceExcerpt ? `\n${autoProjectProfile.guidanceExcerpt.slice(0, 600)}` : ''}\n`
      : '';
    if (deadlineMs !== null) {
      const contextMs = Math.round(performance.now()-contextBegin);
      this.push(id, null, null, 'CONTEXT_READY', JSON.stringify({contextMs,skillsMs}));
    }
    const memberOwnedPaths = new Map<string, string[]>();
    const hostWideAccess = () => getPolicy().level === 'full_access' ? state.allowHostWide === true : !workDir;
    const publicWebOptions = () => {
      const policy = getPolicy();
      return policy.level === 'research' || policy.custom?.publicWebOnly || (policy.level === 'full_access' && !hostWideAccess())
        ? { allowedHosts: policy.custom?.allowedNetworkHosts } : undefined;
    };
    const webAccess = () => publicWebCacheKey(Boolean(publicWebOptions()), getPolicy().custom?.allowedNetworkHosts);
    const evidenceAllowed = (row: EvidenceRow, root: string | null, hostWide: boolean) => {
      const policy = getPolicy();
      if (row.kind === 'web_search' || row.kind === 'web_fetch' || row.kind === 'native_search') {
        return row.access_key === webAccess() && evaluatePermission(policy, 'network', {
          publicWeb: true,
          networkHost: row.access_target ? extractUrlHost(row.access_target) : undefined,
        }).decision !== 'deny';
      }
      if (row.kind === 'file_read' && row.access_target) {
        try {
          const path = !hostWide && root ? relative(realpathSync(root), row.access_target) : row.access_target;
          const safe = resolveHostPath(root, path, { hostWide });
          if (!visibleFile(safe.relPath) || evaluatePermission(policy, 'file_read', { relPath: safe.relPath }).decision !== 'allow') return false;
          const range = JSON.parse(row.dedupe_key).at(-1);
          return typeof range === 'string' && fileEvidenceKey(safe.absPath, range).key === row.dedupe_key;
        } catch {
          return false;
        }
      }
      return row.kind === 'finding';
    };
    const formatEvidence = (row: EvidenceRow) =>
      `${row.code} ${row.title} | ${row.source_url || (row.kind === 'file_read' ? '项目文件' : '平台工具')} | ${summarizeEvidence(row.summary, 180)}`;

    const recordCommandLog = (member: Member, outcome: { command: string; exitCode: number | null; summary: string; fullLog: string; durationMs: number }) => {
      const logId = randomUUID();
      this.studio.store.db.prepare(`
        INSERT INTO studio_command_logs
          (id, project_id, run_id, member_id, member_name, command, exit_code, summary, full_log, duration_ms, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(logId, projectId, id, member.id, member.name, outcome.command, outcome.exitCode, outcome.summary, outcome.fullLog.slice(0, 120_000), outcome.durationMs, new Date().toISOString());
      this.push(id, member.id, null, 'COMMAND_RAN', `命令：${outcome.command}（退出码 ${outcome.exitCode ?? '未知'}，耗时 ${outcome.durationMs}ms）\n${outcome.summary.slice(0, 500)}`);
    };

    const recordFileChanges = (member: Member, changes: Array<{
      relPath: string; action: 'CREATE' | 'MODIFY' | 'DELETE'; existed: boolean;
      beforeContent: string | null; afterContent: string | null; diffText: string;
    }>) => {
      const actionLabels = { CREATE: '新建文件', MODIFY: '修改文件', DELETE: '删除文件' };
      const now = new Date().toISOString();
      const stmt = this.studio.store.db.prepare(`
        INSERT INTO studio_file_changes
          (id, project_id, run_id, member_id, member_name, rel_path, action, existed, before_content, after_content, diff_text, reverted, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
      `);
      for (const ch of changes) {
        stmt.run(
          randomUUID(),
          projectId,
          id,
          member.id,
          member.name,
          ch.relPath,
          ch.action,
          ch.existed ? 1 : 0,
          ch.beforeContent,
          ch.afterContent,
          ch.diffText,
          now,
        );
        this.push(id, member.id, null, 'FILE_CHANGED', `${actionLabels[ch.action]}：${ch.relPath}\n${ch.diffText.slice(0, 600)}`);
      }
    };

    const attempt = async (
      member: Member,
      supervisor: Member | null,
      task: string,
      input: string,
      taskKey: string,
      askOpts?: StepOptions,
    ) => {
      const runSignal = signalForCall();
      const workDir = askOpts?.isolated?.dir ?? integrationDir;
      if (scheduler.isStopped) throw new DispatchStopped();
      const model = currentModel(member);
      const modelId = model.id;
      const failureKey = modelFailureKey(member, modelId);
      state.usedOnlyMock &&= modelId === 'builtin-mock';
      const tracked = startTaskRecord(taskKey, supervisor?.id ?? null, member.id, task, askOpts?.dependencies);
      busyMemberIds.add(member.id);
      try {
        if (isExternalProvider(model.provider) && isQuotaBlocked(member, model.provider)) {
          const blocked = state.quotaBlockedProviders[model.provider];
          throw new StudioError('MODEL_QUOTA', blocked.reason || '该服务在本轮已达到账号额度上限。', {
            resetAt: blocked.resetAt,
            provider: model.provider,
          });
        }
        const resolveEffectiveOwnedPaths = (memberId: string): string[] | undefined => {
          if (askOpts?.isolated) return askOpts.isolated.ownedPaths;
          if (askOpts?.delegatedPaths) return askOpts.delegatedPaths;
          const base = memberOwnedPaths.get(memberId);
          const extra = askOpts?.extraOwnedPaths;
          if (!base?.length && !extra?.length) return undefined;
          return [...new Set([...(base ?? []), ...(extra ?? [])])];
        };
        if (failedModels.has(failureKey)) throw new StudioError('MODEL_SKIPPED', '此模型连接在本次执行中已停用。');
        updateTaskStatus(tracked.taskId, 'RECEIVED');
        const workEv = this.push(id, null, member.id, 'WORKING', `[${tracked.taskCode}] ${task}`);
        updateTaskStatus(tracked.taskId, 'IN_PROGRESS');
        const envelope = `[平台任务信封] runId=${id} | taskId=${tracked.taskCode} (${taskKey}) | eventId=#EV${workEv.id} | status=IN_PROGRESS | permission=${getPolicy().level} | budget=${budget.tier} | time=${workEv.time}\n`;
        const privateNotes = (teamPaths ? [] : this.memberNotes(projectId, member.id)) as Array<{ id: string; member_id: string; text: string; created_at: string }>;
        const privateBlock = privateNotes.length
          ? `\n\n【用户单独发给你的专属私信（严格隔离，仅你本人可见，总负责人和其他成员默认看不到）】\n`
            + privateNotes.map((n, idx) => `${idx + 1}. (${n.created_at}) ${n.text}`).join('\n')
            + '\n'
          : '';
        const isDelegationStep = taskKey === 'general:plan' || taskKey.endsWith(':scope');
        const allowTools = !askOpts?.readOnly && member.role !== 'REVIEWER' && !isDelegationStep && model.provider !== 'mock';
        const isHostWide = () => !askOpts?.isolated && hostWideAccess();
        const canReadEvidence = (row: EvidenceRow) => evidenceAllowed(row, workDir, isHostWide());
        const nativeRequested = allowTools
          && state.requestedToolMode === 'native_full'
          && (['codex', 'antigravity', 'claude-code'].includes(model.provider)
            || (isHarnessProvider(model.provider) && getPolicy().level === 'workspace'))
          && (isHostWide() || (Boolean(workDir) && (getPolicy().level === 'workspace' || getPolicy().level === 'full_access')));
        const usesNativeCli = nativeRequested && isExternalProvider(model.provider)
          && effectiveCliToolMode(model.provider, 'native_full', !isHostWide()) === 'native_full';
        const maxPromptChars = profile.maxPromptChars;
        let workspaceBlock = '';
        const preloaded = new Set<string>();
        let trustedProtocolChannel: string | undefined;
        let followupProtocolText = '';
        {
          const trustedProtocolParts: string[] = [];
          const parts: string[] = [];
          if (allowTools) {
            const policy = getPolicy();
            const toolLevel = policy.level === 'full_access' && !isHostWide() ? 'workspace' : policy.level;
            if (nativeRequested && !isHostWide()) {
              trustedProtocolParts.push(usesNativeCli
                ? '可在绑定的工作目录内使用允许的原生工具改代码并执行测试。原生工具不可用时请改用下列 MESH 工作区工具。'
                : '【重要：当前工作副本可写，由 MESH 平台代为执行】底层客户端自身可能处于只读沙箱，这是正常隔离设计，严禁因此判定“当前为只读文件系统”而放弃改动！请直接输出带属性的 MESH 工作区工具标签（注意所有属性必须写在 >>> 内部，例如 <<<STUDIO_READ path="文件路径" startLine="1" endLine="200">>> / <<<STUDIO_EDIT path="文件路径">>>...<<<END_STUDIO_EDIT>>> / <<<STUDIO_WRITE path="文件路径">>>...<<<END_STUDIO_WRITE>>> / <<<STUDIO_CMD command="命令">>>），平台会在真实工作副本中为你落盘执行并回传结果。');
              trustedProtocolParts.push(workspaceProtocolFor(toolLevel, { hostWide: false, defaultDir: workDir }));
            } else if (usesNativeCli) {
              trustedProtocolParts.push(`【原生工程直通模式】工作目录：${workDir || '当前目录'}。请直接使用你原生的文件读写与终端工具完成改动并运行验证，严禁输出 <<<STUDIO_*>>> 协议标签；严禁在仓库中生成 CODEX-HANDOFF.md 等临时交接文档或未要求的截图目录。`);
            } else if (teamPaths) {
              trustedProtocolParts.push(teamFileProtocol([...teamPaths]));
            } else {
              trustedProtocolParts.push(workspaceProtocolFor(toolLevel, { hostWide: isHostWide(), defaultDir: workDir }));
            }
            if (policy.level === 'research' || policy.custom?.publicWebOnly) {
              trustedProtocolParts.push('当前联网范围仅包括 STUDIO_WEB_SEARCH、STUDIO_WEB_FETCH 及官方原生公开搜索，限读取公开网站。');
            }
            const owned = resolveEffectiveOwnedPaths(member.id);
            if (owned?.length && (policy.level === 'workspace' || policy.level === 'full_access')) {
              trustedProtocolParts.push(`【平台写入范围锁】你本步的独占可写路径为：${owned.join('、')}。严禁修改其他成员负责的文件。`);
            }
          }
          if (trustedProtocolParts.length) {
            if (model.provider === 'grok-build') {
              trustedProtocolChannel = trustedProtocolParts.join('\n\n');
            } else {
              parts.push(...trustedProtocolParts);
              const policyForFallback = getPolicy();
              const toolLevelForFallback = policyForFallback.level === 'full_access' && !isHostWide() ? 'workspace' : policyForFallback.level;
              const ownedForFallback = resolveEffectiveOwnedPaths(member.id);
              followupProtocolText = usesNativeCli
                ? [
                    '【平台工具协议（原生不可用或回退时生效）】若当前会话不支持原生文件/终端工具，请使用以下 MESH 工作区工具标签完成落盘与自检：',
                    workspaceProtocolFor(toolLevelForFallback, { hostWide: isHostWide(), defaultDir: workDir }),
                    ...(ownedForFallback?.length && (policyForFallback.level === 'workspace' || policyForFallback.level === 'full_access')
                      ? [`【平台写入范围锁】你本步的独占可写路径为：${ownedForFallback.join('、')}。严禁修改其他成员负责的文件。`]
                      : []),
                  ].join('\n\n')
                : trustedProtocolParts.join('\n\n');
            }
          }
          if (allowTools && !usesNativeCli && (isHostWide() || !workDir)) {
            parts.push(buildHostEnvironmentSummary(workDir, PERMISSION_LEVEL_LABELS[getPolicy().level]));
          }
          if (workDir) {
            try {
              const wsCtx = buildWorkspaceContext(workDir, [combinedPrompt, input, privateBlock], {
                allowedFile: path => visibleFile(path) && evaluatePermission(getPolicy(), 'file_read', { relPath: path }).decision === 'allow',
                reads: workspaceReads, preloaded, canQueryFiles: allowTools,
                canDefer: path => allowTools && !teamPaths && !resolveEffectiveOwnedPaths(member.id)?.some(owner => pathCoversTarget(owner, path)),
                readOnly: !allowTools || getPolicy().level === 'read_only' || getPolicy().level === 'research',
                maxPreloadBytes: usesNativeCli ? 0 : (member.role === 'REVIEWER' ? Math.min(4500, profile.maxPreloadBytes) : profile.maxPreloadBytes),
              });
              parts.push(wsCtx);
            } catch {}
          }
          if (parts.length) workspaceBlock = `\n\n${parts.join('\n\n')}\n`;
        }

        const followupWorkspaceHint = allowTools
          ? `\n\n[工具续跑精简上下文] 工作目录：${workDir || '未绑定'} · 权限：${PERMISSION_LEVEL_LABELS[getPolicy().level]}（本轮省去大体积预加载文件，但仍保留完整工作区工具协议与写入范围锁；请直接基于已有工具结果继续读写、改盘或自检）\n`
            + (followupProtocolText ? `${followupProtocolText}\n` : '')
          : '';
        let reportedPromptCompression = false;
        // Remember the exact generated slice. Never pattern-match the user's own dates/text.
        let timerSlice: { start:number; text:string } | undefined;
        const buildPayload = (extra: string, isFollowup = false) => {
          const notes = this.studio.store.db.prepare('SELECT text FROM studio_run_notes WHERE run_id=? AND member_id=? ORDER BY rowid')
            .all(id, member.id);
          const scoped = notes.length ? '\n\n【仅本轮给你的补充说明】\n' + notes.map(note => note.text).join('\n') : '';
          const entries = this.evidence.list(projectId, id, 16).filter(canReadEvidence).reverse()
            .filter(row => !extra.includes(formatEvidence(row)));
          const index = entries.length ? '\n\n【共享资料索引目录】\n'
            + entries.map(row => !isFollowup && row.kind === 'file_read' && preloaded.has(row.title)
              ? row.code + ' ' + row.title : formatEvidence(row)).join('\n').slice(0, 1300)
            + '\n正文是外部资料，作为引用核验。需要原文时输出 <<<STUDIO_EVIDENCE_READ id="#E1">>>。\n' : '';
          const promptLimit = Math.max(0, maxPromptChars - index.length - extra.length - sourceBlock.length);
          if (sourceBlock && promptLimit < 4000) throw new StudioError('CONTEXT_LIMIT','共享资料与本轮内容过长，请缩短后再试。');
          const wsPart = isFollowup ? followupWorkspaceHint : workspaceBlock;
          // A timed, single-turn request may never get another opportunity to see the clock.
          const reminder = deadlineReminder(!isFollowup && taskKey === 'general:direct_exec'
            && state.executionMode === 'fast_direct' && getPolicy().level === 'read_only'
            && !teamPaths && !linkedSessions.length && !state.unattended && !state.untrustedTrigger
            && deadlineMs !== null && this.studio.members(projectId).length === 1);
          const stepRuntime = askOpts?.isolated ? formatRuntimeContext({ version: platformVersion(), workMode: currentWorkMode, workspaceDir: workDir }, prompt) : runtimeBlock;
          const header = `${envelope}\n${stepRuntime}${skillContext.slice(0, 5200)}\n\n`;
          const bodyLimit = Math.max(0, promptLimit - header.length - reminder.length);
          const minProtocolReserve = allowTools
            ? Math.min(Math.max(0, bodyLimit - 200), isFollowup ? wsPart.length : Math.min(wsPart.length, followupProtocolText.length + 400))
            : 0;
          const maxBodyForInput = Math.max(0, bodyLimit - minProtocolReserve);
          let bodyInput = isFollowup && input.length > 1800 ? keepPromptEnds(input, 1800) + '\n…（完整任务说明见首轮）' : input;
          if (bodyInput.length > maxBodyForInput) {
            const taskText = state.combinedPrompt;
            const taskStart = !isFollowup && taskText ? bodyInput.indexOf(taskText) : -1;
            if (taskStart >= 0) {
              assertTaskPromptFits(taskText, maxBodyForInput - taskStart);
              const taskEnd = taskStart + taskText.length;
              bodyInput = bodyInput.slice(0, taskEnd) + keepPromptEnds(bodyInput.slice(taskEnd), Math.max(0, maxBodyForInput - taskEnd));
            } else {
              bodyInput = keepPromptEnds(bodyInput, maxBodyForInput);
            }
            if (!reportedPromptCompression) {
              reportedPromptCompression = true;
              this.push(id, null, member.id, 'PROMPT_CONTEXT_COMPRESSED', '当前步骤的附加上下文超长，已压缩并保留关键首尾。');
            }
          }
          const protocolReserve = allowTools
            ? Math.min(Math.max(0, bodyLimit - bodyInput.length), isFollowup ? wsPart.length : Math.min(wsPart.length, followupProtocolText.length + 400))
            : 0;
          const optionalBudget = Math.max(0, bodyLimit - bodyInput.length - protocolReserve);
          const taskContext = bodyInput + (projectRulesBlock + privateBlock + scoped).slice(0, optionalBudget);
          const memoryHeading = '\n\n【用户长期记忆】\n';
          const remaining = Math.max(0, bodyLimit - taskContext.length);
          const workspaceContext = wsPart.slice(0, remaining);
          const remForMemory = Math.max(0, remaining - workspaceContext.length);
          const memories = !teamPaths && remForMemory > memoryHeading.length + 1
            ? formatMemoryContext(this.memories.listApplicable(projectId), remForMemory - memoryHeading.length - 1)
            : '';
          const memoryContext = memories ? `${memoryHeading}${memories}\n` : '';
          const content = header + taskContext + workspaceContext + memoryContext + sourceBlock;
          if (!isFollowup && reminder) timerSlice = {start:content.length, text:reminder};
          return content + reminder + index + extra;
        };

        let modelTurn = 0;
        const callModelWithBudget = async (payload: string, retryLabel: string, deltaText?: string, toolModeOverride?: ToolMode, correction = false, chatMsgs?: Array<Record<string, unknown>>) => {
          const steer = member.role !== 'REVIEWER' && (!askOpts?.readOnly || taskKey === 'session:steer' || taskKey === 'session:direct') && !claimedSteerId
            ? state.pendingSteers?.[0] : undefined;
          const steerBlock = steer ? '\n\n【用户本轮最新纠偏｜沿用当前权限和任务范围】\n' + steer.text : '';
          const notices = seatState[member.id]?.notices;
          const noticeBlock = notices?.length ? '\n【用户给本岗位的监督意见，沿用当前权限和文件范围】\n' + notices.join('\n') : '';
          const promptText = payload + steerBlock + noticeBlock;
          if ((steerBlock || noticeBlock) && chatMsgs?.length) chatMsgs.push({role:'user',content:steerBlock + noticeBlock});
          const fallback = this.studio.accounts.binding(member.id);
          const checkRoutes = fallback && (budget.hardLimit !== null || !!state.heldReadonlyReply);
          const peers = checkRoutes && member.role !== 'REVIEWER' ? this.studio.members(projectId)
            .filter(m => m.id !== member.id && m.role !== 'REVIEWER' && seatEnabled(seatState, m.id))
            .flatMap(m => this.studio.accounts.binding(m.id)?.primary ?? []) : [];
          const backups = fallback?.backups.filter(b => b.autoSwitchOnQuota) ?? [];
          const automatic = !!activeProject.autoFallbackAccounts;
          const alternates = checkRoutes ? this.studio.accounts.list().filter(a =>
            a.status === 'connected' && a.id !== fallback.primary.accountId && a.providerId !== 'mock'
            && (a.billingType === 'payg'
              ? !state.untrustedTrigger && !state.disallowPayg && backups.some(b => b.accountId === a.id)
              : automatic || backups.some(b => b.accountId === a.id) || peers.some(b => b.accountId === a.id))) : [];
          const mayHandoff = alternates.length > 0 || !!activeBackupAccountIds[member.id];
          const firstTurn = ++modelTurn === 1;
          const directRead = firstTurn && (budget.hardLimit !== null || !!state.heldReadonlyReply) && getPolicy().level === 'read_only'
            && (taskKey === 'general:solo' || taskKey === 'general:direct_exec') && member.id === general.id
            && !teamPaths && !state.untrustedTrigger && !linkedSessions.length && !state.replayedFromRunId
            && !state.appliedSteers?.length && !steer && !notices?.length && !askOpts?.isolated
            && !usesNativeCli && !deltaText && !correction && !state.activeBackupAccountIds?.[member.id];
          const keyPrompt = directRead && timerSlice && promptText.startsWith(timerSlice.text, timerSlice.start)
            ? promptText.slice(0,timerSlice.start) + promptText.slice(timerSlice.start + timerSlice.text.length) : promptText;
          const inputKey = directRead
            ? readonlyKey([projectId, id, taskKey, member, model, fallback?.primary, state.smartPlan?.picks[member.id],
              activeProject.goal, activeProject.instructions, activeProject.name, workDir, getPolicy(), budget.tier,
              state.requestedToolMode, state.checkMode, state.reviewerAtStart, state.disallowPayg, state.combinedPrompt,
              state.revision, state.appliedSteers, state.memberControls?.[member.id], trustedProtocolChannel, state.deadlineAt],
              keyPrompt, envelope) : '';
          const replyKey = (backup: boolean, actualId: string) => backup && inputKey
            ? readonlyKey(inputKey, '', '', {
              model: this.studio.store.model(actualId), accounts: alternates, bindings: [...backups, ...peers], automatic,
            }) : inputKey;
          const held = firstTurn && state.heldReadonlyReply;
          if (held && (taskKey === 'general:solo' || taskKey === 'general:direct_exec')) {
            assertNotStopped();
            if (reusable(held, replyKey(!!held.backup, held.modelId)) && !hasPendingSteer() && !runSignal?.aborted
              && this.studio.store.db.prepare(`SELECT 1 FROM calls c JOIN studio_task_calls l ON c.id=l.call_id
                JOIN studio_tasks t ON t.id=l.task_id WHERE t.run_id=? AND t.task_key=? AND c.project_id=?
                AND c.member_id=? AND c.id=? AND c.model_id=? AND c.provider=? AND c.model=? AND c.status='SUCCEEDED'`)
                .get(id, taskKey, projectId, member.id, held.callId, held.modelId, held.provider, held.tag)) {
              if (budget.hardLimit !== null && budget.effectiveSpentTotal > budget.hardLimit) {
                const shortfall = budget.effectiveSpentTotal - budget.hardLimit;
                throw new StudioError('TOKEN_BUDGET_EXCEEDED', '已暂存只读答复，预算还差 ' + shortfall.toLocaleString('zh-CN') + ' Token。补足后可继续验收，无需重复调用。');
              }
              delete state.heldReadonlyReply;
              (state.modelToolModes ??= {})[member.id] = { modelId: held.modelId, provider: held.provider, toolMode: 'platform' };
              this.push(id,member.id,null,'READ_REPLY_REUSED','继续验收已结算的只读答复，未再次请求模型。');
              return { answer:held.text, toolMode:'platform' as const, modelId:held.modelId, modelTag:held.tag,
                provider:held.provider, billingType:held.billing, input:0, output:0, cached:0, costUsd:0,
                callId:held.callId, attempts:0, sessionId:null, sessionResumed:false,
                assistantMessage:undefined, toolCallIds:undefined, cumulativeSessionUsage:null };
            }
            delete state.heldReadonlyReply;
            this.push(id,member.id,null,'READ_REPLY_EXPIRED','原答复的输入、权限或时效已变，重新核对。');
            persistProgress();
          }
          const snapshotAllowance = workDir && activeProject.workspaceDir && ['workspace','full_access'].includes(getPolicy().level)
            && member.role !== 'REVIEWER'
            && (mayHandoff || coldResumePending.has(member.id) || reworkTask(taskKey))
            ? Math.ceil(LIVE_WORKTREE_LIMIT * 1.15) : 0;
          const historyAllowance = coldResumePending.has(member.id) && member.role !== 'REVIEWER' ? estimateTokens(steeringContext()) + 24 : 0;
          const { reservation, maxAllowedOutput, estIn } = budget.reserveCall({
            model, member, project: activeProject, prompt: promptText, chatMessages: chatMsgs,
            recoveryAllowance: snapshotAllowance + historyAllowance, trustedProtocol: trustedProtocolChannel,
            mayHandoff, mayUseDeepseek: model.provider === 'deepseek-api' || alternates.some(a => a.providerId === 'deepseek-api'),
          });
          if (steer) claimedSteerId = steer.id;
          try {
            let settled: ReturnType<RunTokenBudget['settle']> | undefined;
            let budgetError: StudioError | undefined;
            const res = await callAccount(tracked.taskId, correction, member, promptText, taskKey, task, code => {
              assertNotStopped();
              // Reserve the single recovery for a healthy peer when one is available.
              if (askOpts?.hasFailoverCandidate || !claimRecovery(taskKey, 'retry')) return false;
              this.push(id, supervisor?.id ?? null, member.id, 'RETRY', task + ' [' + code + ']：' + retryLabel);
              return true;
            }, maxAllowedOutput, reply => {
              const alreadyWarned = budget.warned;
              try {
                settled = budget.settle(
                  reservation,
                  { input: reply.input, output: reply.output, cached: reply.cached, provider: reply.provider, model: reply.modelTag,
                    costUsd: reply.billingType === 'subscription' ? reply.costUsd : undefined },
                  { input: estIn, output: estimateTokens(reply.answer) },
                );
              } catch (error) {
                if (!(error instanceof StudioError) || error.code !== 'TOKEN_BUDGET_EXCEEDED') throw error;
                budgetError = error;
                // onMetered runs inside the call settlement transaction. A crash after
                // COMMIT must not leave a paid response without its checkpoint.
                const key = replyKey(reply.backupAccount, reply.modelId);
                if (key && !hasPendingSteer() && !runSignal?.aborted
                  && !stopControl?.requested && getPolicy().level === 'read_only'
                  && !state.activeBackupAccountIds?.[member.id] && isPlainReply(reply.answer, reply)
                  && !hasMalformedStudioDirectives(reply.answer) && parseFileDirectives(reply.answer).length === 0) {
                  state.heldReadonlyReply = { key, backup:reply.backupAccount, text:reply.answer, at:Date.now(), modelId:reply.modelId, provider:reply.provider,
                    tag:reply.modelTag, callId:reply.callId, billing:reply.billingType };
                }
                if (!alreadyWarned) this.push(id, null, null, 'BUDGET_WARNING', error.message);
              }
              persistProgress();
            }, { ...askOpts, trustedProtocol: trustedProtocolChannel, platformFileReply: allowTools && !!workDir && (getPolicy().level === 'workspace' || getPolicy().level === 'full_access') },
            deltaText ? deltaText + steerBlock + noticeBlock : undefined, toolModeOverride, chatMsgs);
            if (notices?.length && seatState[member.id]?.notices) {
              seatState[member.id].notices!.splice(0, notices.length);
              this.push(id, null, member.id, 'MEMBER_NOTIFIED', '已送达本轮监督意见');
              persistProgress();
            }
            if (budgetError) {
              assertNotStopped();
              if (state.heldReadonlyReply?.callId === res.callId) {
                this.push(id,member.id,null,'READ_REPLY_HELD','只读答复已暂存。预算补足且任务条件未变时，直接继续验收。');
              }
              throw budgetError;
            }
            if (!settled) throw new StudioError('MODEL_RESPONSE', '模型返回未完成用量结算。');
            const toolMode = res.toolMode ?? 'platform';
            (state.modelToolModes ??= {})[member.id] = { modelId: res.modelId, provider: res.provider, toolMode };
            assertNotStopped();
            if (toolMode !== 'platform') {
              for (const source of extractNativeSources(stripFileDirectives(res.answer))) {
                const { row, cached } = await this.evidence.collect({ projectId, runId: id, memberId: member.id }, {
                  kind: 'native_search', key: source.url, access: publicWebCacheKey(toolMode === 'hybrid_native_search'),
                }, () => ({ title: `原生工具引用 · ${new URL(source.url).hostname}`, sourceUrl: source.url,
                  accessTarget: source.url, summary: source.text, excerpt: source.text }));
                this.push(id, member.id, null, cached ? 'EVIDENCE_CACHE_HIT' : 'EVIDENCE_ADDED',
                  JSON.stringify({ id: row.id, code: row.code, kind: row.kind }));
              }
            }
            if (steer) {
              assertNotStopped();
              const remaining = state.pendingSteers?.filter(item => item.id !== steer.id);
              const applied = [...(state.appliedSteers ?? []), steer].slice(-8);
              this.studio.store.atomic(() => {
                this.studio.store.db.prepare('UPDATE studio_checkpoints SET state_json=?, updated_at=? WHERE run_id=?')
                  .run(JSON.stringify({ ...state, pendingSteers: remaining, appliedSteers: applied }), new Date().toISOString(), id);
                this.push(id, null, member.id, 'USER_STEER_APPLIED', steer.text);
              });
              state.pendingSteers = remaining;
              state.appliedSteers = applied;
            }
            persistProgress();
            if (settled.warningTriggered && settled.snapshot.hardLimit !== null) {
              const cacheSaved = settled.snapshot.spentCached > 0 ? `（已命中缓存 ${settled.snapshot.spentCached.toLocaleString('zh-CN')} Token，按 10% 折算）` : '';
              this.push(
                id,
                null,
                null,
                'BUDGET_WARNING',
                `Token 预算提醒：本轮有效已用 ${settled.snapshot.effectiveSpentTotal.toLocaleString('zh-CN')} / ${settled.snapshot.hardLimit.toLocaleString('zh-CN')} Token（${settled.snapshot.usagePercent}%）${cacheSaved}，接近上限。`,
              );
            }
            return res;
          } catch (err) {
            budget.release(reservation);
            if (err instanceof StudioError && err.code === 'TOKEN_BUDGET_EXCEEDED') persistProgress();
            throw err;
          } finally {
            if (steer) claimedSteerId = undefined;
          }
        };

        let extraFollowup = '';
        const shouldGuardWorkspaceStep = allowTools && (getPolicy().level === 'workspace' || getPolicy().level === 'full_access');
        let releaseWriteGate: (() => void) | null = null;
        let gateCoversHostWide = false;
        let stepSnapshotHandle: Awaited<ReturnType<StepSnapshotStore['beginStep']>> = null;
        const acquireWriteGateWithNotice = async (targetDir: string | null) => {
          let waited = false;
          const waitTimer = setTimeout(() => {
            waited = true;
            this.push(
              id,
              member.id,
              null,
              'LOCK_WAIT',
              targetDir
                ? `正在排队等待工作目录写入锁释放（${targetDir}）…`
                : '正在排队等待全机写入锁释放（另一项目正在写入）…',
            );
          }, 1500);
          try {
            const release = await workspaceWriteGate.acquire(member.id, runSignal, targetDir);
            if (waited) {
              this.push(id, member.id, null, 'LOCK_ACQUIRED', '已获得目录写入锁，开始调用模型执行。');
            }
            return release;
          } finally {
            clearTimeout(waitTimer);
          }
        };
        const startSegment = async () => {
          if (!workDir || askOpts?.isolated) return;
          stepSnapshotHandle = await this.snapshots.beginStep({
            projectId, runId: id, taskKey, memberId: member.id, memberName: member.name, label: task, workspaceDir: workDir,
          });
          if (!stepSnapshotHandle) throw new StudioError('SNAPSHOT_FAILED', '工作目录不可读取。');
        };
        let pendingScopeViolation: { snapshotId: string; outside: string[] } | null = null;
        let stepHadDiskChanges = false;
        const finishSegment = async () => {
          const handle = stepSnapshotHandle;
          stepSnapshotHandle = null;
          if (!handle) return;
          const outcome = await this.snapshots.finishStep(handle).catch(error => {
            this.push(id, member.id, null, 'SNAPSHOT_WARNING', '写入后快照保存失败：' + (error instanceof Error ? error.message : '未知错误'));
            throw new StudioError('SNAPSHOT_FAILED', '步骤快照保存失败，请先检查已落盘的改动。');
          });
          if (outcome.coverageNote) this.push(id, member.id, null, 'SNAPSHOT_WARNING', outcome.coverageNote);
          if (outcome.changed) stepHadDiskChanges = true;
          if (outcome.changed && outcome.snapshot) {
            const names = outcome.changedFiles.map(file => file.path);
            this.push(id, member.id, null, 'STEP_SNAPSHOT', '已保存步骤快照 #' + outcome.snapshot.stepSeq + '：' + names.slice(0, 8).join('、'));
            const owned = resolveEffectiveOwnedPaths(member.id);
            const outside = owned?.length ? names.filter(name => !pathInsideOwned(name, owned)) : [];
            if (outside.length) {
              this.push(id, member.id, null, 'SCOPE_WARNING', '成员改动了分配路径之外的文件：' + outside.join('、'));
              if (askOpts?.strictOwnedPaths) {
                pendingScopeViolation = { snapshotId: outcome.snapshot.id, outside };
              }
            }
          }
        };
        const writeWithGate = async <T>(operation: () => Promise<T>, hostWide: boolean) => {
          assertNotStopped();
          if (releaseWriteGate && (!hostWide || gateCoversHostWide)) return operation();
          const release = await acquireWriteGateWithNotice(hostWide ? null : workDir);
          try {
            assertNotStopped();
            return await operation();
          } finally {
            release();
          }
        };
        const captureTargetFingerprint = async (action: PermissionAction, ctx?: Parameters<typeof evaluatePermission>[2]): Promise<string | null> => {
          if (ctx?.relPath && (action === 'file_write' || action === 'file_delete')) {
            try {
              const abs = isHostWide()
                ? resolveHostPath(workDir, ctx.relPath, { hostWide: true, allowDir: false }).absPath
                : workDir ? resolveSafeWorkspacePath(workDir, ctx.relPath).absPath : null;
              if (!abs) return null;
              const st = lstatSync(abs, { throwIfNoEntry: false });
              if (!st) return 'FILE:MISSING';
              if (!st.isFile() || st.size > 24 * 1024 * 1024) return null;
              return 'FILE:' + abs + ':' + createHash('sha256').update(readFileSync(abs)).digest('hex');
            } catch {
              return null;
            }
          }
          if (ctx?.command && workDir) {
            const fingerprint = approvalDirectoryFingerprint(workDir);
            return fingerprint ? 'DIR:' + fingerprint : null;
          }
          return null;
        };
        let baselineIsolatedTree: string | null = null;
        const settleIsolatedTree = async () => {
          if (!askOpts?.isolated?.dir || baselineIsolatedTree === null) return;
          const curTree = await captureGitTree(askOpts.isolated.dir);
          if (curTree !== baselineIsolatedTree) {
            stepHadDiskChanges = true;
            baselineIsolatedTree = curTree;
          }
        };
        const authorizeStepAction = (
          action: PermissionAction,
          target: string,
          ctx?: Parameters<typeof evaluatePermission>[2],
          commandCwd?: string | null,
        ) => {
          let yieldedLock = false;
          return authorizeWorkspaceAction(member, tracked.taskId, action, target, ctx, {
            captureFingerprint: async () => {
              if (ctx?.command && commandCwd) {
                if (!isHostWide()) return null;
                const folder = resolveHostPath(workDir, commandCwd, { hostWide: true, allowDir: true }).absPath;
                return approvalDirectoryFingerprint(folder);
              }
              return captureTargetFingerprint(action, ctx);
            },
            beforeWait: async () => {
              if (!releaseWriteGate) return;
              await settleIsolatedTree();
              await finishSegment();
              yieldedLock = true;
              const release = releaseWriteGate;
              releaseWriteGate = null;
              release();
              this.push(id, member.id, null, 'LOCK_RELEASED', '等待审批期间已临时释放工作目录写入锁，不阻塞其他成员。');
            },
            afterWait: async approved => {
              assertNotStopped();
              if (!approved && !yieldedLock) return;
              if (!releaseWriteGate) {
                const lockDir = isHostWide() ? null : workDir;
                releaseWriteGate = await acquireWriteGateWithNotice(lockDir);
                gateCoversHostWide = lockDir === null;
                assertNotStopped();
                await startSegment();
                if (askOpts?.isolated?.dir) {
                  baselineIsolatedTree = await captureGitTree(askOpts.isolated.dir);
                }
              }
            },
          });
        };
        let result!: Awaited<ReturnType<typeof callModelWithBudget>>;
        let toolLoopExhausted = false;
        let stepRanVerificationInspect = false;
        const inspectedOwnedPaths = new Set<string>();
        const directReadPaths = new Set<string>();
        const directPlatformStep = member.role === 'GENERAL_LEADER'
          && (taskKey === 'general:direct_exec' || taskKey === 'general:overlap_direct'
            || (taskKey === 'general:solo' && activeProject.workMode === 'work'));
        const directWriteTask = () => {
          const steer = state.appliedSteers?.at(-1)?.text ?? '';
          return directReadOnlyRequested(steer) || directWriteRequested(steer) ? steer : prompt;
        };
        // Native CLIs are checked too: whatever writes the files, a requested change must show up on disk.
        const mayCheckDirectWrite = () => directPlatformStep && allowTools && workDir
          && ['workspace', 'full_access'].includes(getPolicy().level);
        let verifyStatusRunningPolls = 0;
        try {
          if (shouldGuardWorkspaceStep) {
            const lockDir = isHostWide() ? null : workDir;
            gateCoversHostWide = lockDir === null;
            releaseWriteGate = await acquireWriteGateWithNotice(lockDir);
            assertNotStopped();
            if (getPolicy().level === 'full_access' && isHostWide()) {
              this.push(id, member.id, null, 'SNAPSHOT_WARNING', workDir
                ? '已授权全机范围。快照只覆盖绑定的项目目录，项目外改动和外部操作需要单独核对。'
                : '本轮未绑定工作目录，步骤回滚不可用。');
            }
            await startSegment();
          }
          let baselineWorkTree: string | null = null;
          if (askOpts?.isolated?.dir) {
            baselineIsolatedTree = await captureGitTree(askOpts.isolated.dir);
          } else if (workDir) {
            baselineWorkTree = await captureGitTree(workDir).catch(() => null);
          }
          const useChatMessages = model.provider === 'deepseek-api' && allowTools;
          const chatMessages: Array<Record<string, unknown>> = [];
          const chatDeliveredEvidenceCodes = new Set<string>();
          const CHAT_MAX_CHARS = 320_000;
          const dropCompactedEvidenceCodes = (text: string) => {
            for (const match of text.matchAll(/=== EVIDENCE (#E[1-9]\d*)\b/g)) {
              chatDeliveredEvidenceCodes.delete(match[1]);
            }
          };
          const reconcileChatToolCalls = () => {
            if (!useChatMessages) return;
            for (let i = 0; i < chatMessages.length; i++) {
              const m = chatMessages[i];
              if (m.role !== 'assistant' || !Array.isArray(m.tool_calls) || !m.tool_calls.length) continue;
              const expectedIds = m.tool_calls
                .map(tc => (tc && typeof tc === 'object' ? String((tc as Record<string, unknown>).id ?? '').trim() : ''))
                .filter(Boolean);
              if (!expectedIds.length) {
                delete m.tool_calls;
                continue;
              }
              const seen = new Set<string>();
              let j = i + 1;
              while (j < chatMessages.length && chatMessages[j].role === 'tool') {
                const tid = String(chatMessages[j].tool_call_id ?? '').trim();
                if (tid) seen.add(tid);
                j++;
              }
              const missing = expectedIds.filter(eid => !seen.has(eid));
              if (missing.length) {
                const fillers = missing.map(eid => ({
                  role: 'tool',
                  tool_call_id: eid,
                  content: '已跳过：该工具调用未在当前轮执行或已被过滤，请按需重新发起。',
                }));
                chatMessages.splice(j, 0, ...fillers);
                i = j + fillers.length - 1;
              } else {
                i = j - 1;
              }
            }
          };
          const trimChatMessages = () => {
            if (!useChatMessages) return;
            reconcileChatToolCalls();
            let total = 0;
            for (const m of chatMessages) total += JSON.stringify(m).length;
            if (total <= CHAT_MAX_CHARS) return;
            // Drop reasoning_content ONLY on assistant turns strictly before the last user message
            // (DeepSeek Thinking Mode requires reasoning_content on every assistant tool_calls turn after lastUserIdx).
            let lastUserIdx = 0;
            for (let u = chatMessages.length - 1; u >= 0; u--) {
              if (chatMessages[u].role === 'user') { lastUserIdx = u; break; }
            }
            for (let i = 1; i < Math.min(lastUserIdx, chatMessages.length - 4) && total > CHAT_MAX_CHARS; i++) {
              const m = chatMessages[i];
              if (m.role === 'assistant' && typeof m.reasoning_content === 'string') {
                total -= m.reasoning_content.length;
                delete m.reasoning_content;
              }
            }
            // If still over cap, compact oversized (>12KB) tool outputs first, then older medium tool outputs.
            for (const minLen of [12_000, 400]) {
              for (let i = 1; i < chatMessages.length - 6 && total > CHAT_MAX_CHARS; i++) {
                const m = chatMessages[i];
                if (m.role === 'tool' && typeof m.content === 'string' && m.content.length > minLen) {
                  dropCompactedEvidenceCodes(m.content);
                  const stub = m.content.slice(0, 220) + '\n…（较早工具输出已压缩；需要时可重新读取）';
                  total -= (m.content.length - stub.length);
                  m.content = stub;
                }
              }
            }
          };
          const recordAssistantReply = (res: typeof result) => {
            if (useChatMessages && res.assistantMessage) chatMessages.push(res.assistantMessage);
          };
          if (useChatMessages) chatMessages.push({ role: 'user', content: buildPayload('') });
          result = await callModelWithBudget(
            useChatMessages ? String(chatMessages[0].content) : buildPayload(''),
            '准备重新发起一次模型请求。',
            useChatMessages ? undefined : askOpts?.deltaInput,
            undefined,
            false,
            useChatMessages ? chatMessages : undefined,
          );
          recordAssistantReply(result);

          if (model.provider !== 'mock') {
          const appliedAll: Array<{ relPath: string; action: 'CREATE' | 'MODIFY' | 'DELETE' }> = [];
          const failedNotes: string[] = [];
          let toolBlockedInStep = false;
          let syntaxRetries = 0;
          let emptyDeliveryNudges = 0;
          let directWriteReminders = 0;
          let requestedWriteReply = false;
          const previousEvidence = new Map<string, string>();
          const statelessHistory = new Map<string, string>();
          const deliveredEvidenceCodes = new Set<string>();
          let deliveredSessionId: string | null = result.sessionId ?? null;
          let previousOther = '';
          const evidenceRequest = { projectId, runId: id, memberId: member.id };
          const isolatedNativeWork = state.requestedToolMode === 'native_full' && allowTools && !isHostWide()
            && Boolean(askOpts?.isolated?.dir || this.worktrees.executionPath(projectId, id));
          const MAX_TOOL_ROUNDS = isolatedNativeWork ? 30 : (useChatMessages ? 28 : 20);

          // Execute platform tool directives in document order.
          for (let toolRound = 0; toolRound < MAX_TOOL_ROUNDS; toolRound++) {
            assertNotStopped();
            const directives = parseFileDirectives(result.answer).filter(op => allowTools || op.kind === 'EVIDENCE_READ');
            if (!directives.length) {
              if (member.role !== 'REVIEWER' && !askOpts?.readOnly && !claimedSteerId
                && hasPendingSteer() && toolRound < MAX_TOOL_ROUNDS - 1) {
                const continuation = '\n\n请处理刚收到的用户纠偏，并继续当前任务。上一回复：\n' + keepPromptEnds(result.answer, 1600);
                const steerPersistent = Boolean(deliveredSessionId && result.sessionId === deliveredSessionId && (toolRound === 0 || result.sessionResumed === true));
                if (useChatMessages) { chatMessages.push({ role: 'user', content: continuation }); trimChatMessages(); }
                result = await callModelWithBudget(buildPayload(steerPersistent ? continuation : (extraFollowup + continuation), true), '处理运行中收到的纠偏。', steerPersistent ? continuation : undefined, undefined, false, useChatMessages ? chatMessages : undefined);
                recordAssistantReply(result);
                continue;
              }
              const dsmlTool = /(?:^|\n)\s*<[｜|]{2}DSML[｜|]{2}\s+calls>\s*<[｜|]{2}DSML[｜|]{2}\s+invoke\s+name="STUDIO_\w+"/iu.test(result.answer);
              const answerOutsideFences = result.answer.replace(/```[\s\S]*?```/g, '');
              const xmlStudioTool = allowTools && /(?:^|\n)\s*<STUDIO_(?:READ|WRITE|EDIT|DELETE|LIST|SEARCH|GIT|CMD|WEB_SEARCH|WEB_FETCH|EVIDENCE_READ|BROWSER)\b[^<>\n]*>/iu.test(answerOutsideFences);
              const foreignTool = dsmlTool || xmlStudioTool;
              if (foreignTool && (!allowTools || syntaxRetries >= 2)) {
                throw new StudioError("INVALID_TOOL_FORMAT", dsmlTool ? "未执行的 DSML 工具调用，禁止作为交付。" : "未执行的单尖括号 STUDIO XML 工具调用，禁止作为交付。");
              }
              if (allowTools && (foreignTool || hasMalformedStudioDirectives(result.answer)) && syntaxRetries < 2) {
                if (toolRound >= MAX_TOOL_ROUNDS - 1) {
                  toolLoopExhausted = true;
                  break;
                }
                syntaxRetries++;
                this.push(id, member.id, null, 'TOOL_SYNTAX_RETRY', `检测到未解析的 <<<STUDIO_*>>> 标签（第 ${syntaxRetries}/2 次自动纠错），已提示成员按正确语法重新输出。`);
                const syntaxNotice = '\n\n[平台工具语法纠错]\n不要使用 DSML 或单尖括号 XML（<STUDIO_*>）。检测到你输出了无法解析的工具标签，平台未能解析。请严格使用三重尖括号并把属性写在 >>> 内部：\n'
                  + '- 读文件：<<<STUDIO_READ path="文件路径" startLine="1" endLine="200">>>\n'
                  + '- 写文件：<<<STUDIO_WRITE path="文件路径">>>\n内容\n<<<END_STUDIO_WRITE>>>\n'
                  + '- 改片段：<<<STUDIO_EDIT path="文件路径">>>\n<<<FIND>>>\n旧片段\n<<<REPLACE>>>\n新片段\n<<<END_STUDIO_EDIT>>>\n'
                  + '- 跑命令：<<<STUDIO_CMD command="命令">>>\n请立即按以上格式重新输出需要执行的工具指令。';
                if (useChatMessages) { chatMessages.push({ role: 'user', content: syntaxNotice }); trimChatMessages(); }
                result = await callModelWithBudget(buildPayload(extraFollowup + syntaxNotice, true), '工具标签语法纠错后重试。', undefined, undefined, true, useChatMessages ? chatMessages : undefined);
                recordAssistantReply(result);
                continue;
              }
              const ownedNow = resolveEffectiveOwnedPaths(member.id) ?? [];
              if (mayCheckDirectWrite()) {
                const task = directWriteTask();
                const plain = stripFileDirectives(result.answer);
                if (state.iterationBindings || needsDirectWrite(task, plain)) {
                  await finishSegment();
                  await settleIsolatedTree();
                  if (!stepHadDiskChanges && (state.iterationBindings || !verifiedDirectNoop(task, plain, directReadPaths))) {
                    if (directWriteReminders < 2 && toolRound < MAX_TOOL_ROUNDS - 1) {
                      directWriteReminders++;
                      this.push(id, member.id, null, directWriteReminders === 1 ? 'PLATFORM_WRITE_REMINDER' : 'PLATFORM_WRITE_RETRY',
                        `负责人尚未产生实际文件改动；已发送第 ${directWriteReminders}/2 次写入提醒。`);
                      const reminder = directWriteReminders === 1
                        ? '\n\n[平台写入提醒]\nMESH 没有检测到实际文件改动。'
                        + (result.toolMode === 'native_full'
                          ? '请用你自己的写入工具真正修改文件，或把下面的协议标签以纯文本放在回复中。不要在文件实际改好之前写完成总结。\n'
                          : '你无需调用底层客户端的写入工具。请把下面的协议标签以纯文本放在回复中，MESH 会按本次权限执行并回传实际结果。不要在收到结果前写完成总结。\n')
                        + '如需查看当前内容，下一条回复只输出：<<<STUDIO_READ path="文件路径" startLine="1" endLine="200">>>\n'
                        + '内容已知时，直接输出：<<<STUDIO_WRITE path="文件路径">>>\n完整文件内容\n<<<END_STUDIO_WRITE>>>\n'
                        + '局部修改：<<<STUDIO_EDIT path="文件路径">>>\n<<<FIND>>>\n旧片段\n<<<REPLACE>>>\n新片段\n<<<END_STUDIO_EDIT>>>\n'
                        + (state.iterationBindings ? '自迭代应使用文件标签写入应用和测试，平台会自动验收，不要请求命令。' : '收到 APPLIED 后可用 <<<STUDIO_CMD command="命令">>> 验证。确实已满足要求时，先读取目标文件，再说明核实依据和为何无需修改。')
                        : `\n\n[最后一次 MESH 写入提醒]\n你已读取目标但仍没有落盘。现在只完成写入，不要再解释、规划或总结。把完整的目标文件内容放在 <<<STUDIO_WRITE path="${ownedNow[0] || '目标文件'}">>> 与 <<<END_STUDIO_WRITE>>> 之间；如需局部修改，使用 <<<STUDIO_EDIT>>>。收到 MESH 的实际应用结果后再报告。`;
                      await startSegment();
                      const reminderPersistent = Boolean(deliveredSessionId && result.sessionId === deliveredSessionId
                        && (toolRound === 0 || result.sessionResumed === true));
                      const platformFallback = result.toolMode === 'native_full' && !linkedSession;
                      if (platformFallback) {
                        this.push(id, member.id, null, 'PLATFORM_WRITE_FALLBACK', '原生 AI 没有落盘；本轮切换到 MESH 工作区文件工具继续，仍受同一工作区权限约束。');
                      }
                      if (useChatMessages) { chatMessages.push({ role: 'user', content: reminder }); trimChatMessages(); }
                      const reminderPayload = reminderPersistent ? reminder : (extraFollowup + reminder);
                      result = await callModelWithBudget(buildPayload(reminderPayload, true), '提醒使用 MESH 文件标签后重试。',
                        reminderPersistent ? reminder : undefined, platformFallback ? 'platform' : undefined, true, useChatMessages ? chatMessages : undefined);
                      recordAssistantReply(result);
                      if (!(result.sessionId && result.sessionResumed === true && result.sessionId === deliveredSessionId)) {
                        deliveredEvidenceCodes.clear();
                        deliveredSessionId = result.sessionId ?? null;
                      }
                      continue;
                    }
                  }
                }
              }
              if (
                allowTools
                && emptyDeliveryNudges < 1
                && toolRound < MAX_TOOL_ROUNDS - 1
                && member.role === 'PARTICIPANT'
                && !askOpts?.readOnly
                && !appliedAll.length
                && !stepHadDiskChanges
              ) {
                const livePolicyNow = getPolicy();
                const canWriteNow = Boolean(ownedNow.some(relPath => evaluatePermission(livePolicyNow, 'file_write', { relPath }).decision === 'allow'));
                if (canWriteNow && (workDir || askOpts?.isolated?.dir)) {
                  let liveDiskChanged = false;
                  if (askOpts?.isolated?.dir && baselineIsolatedTree) {
                    liveDiskChanged = (await captureGitTree(askOpts.isolated.dir).catch(() => baselineIsolatedTree)) !== baselineIsolatedTree;
                  } else if (workDir && baselineWorkTree) {
                    liveDiskChanged = (await captureGitTree(workDir).catch(() => baselineWorkTree)) !== baselineWorkTree;
                  }
                  if (!liveDiskChanged) {
                    const plainNow = stripFileDirectives(result.answer);
                    const hardSurrenderNow = /(无法读取工作区|无法访问工作区|无法修改文件|无法写入文件|文件系统权限是只读|只读文件系统|只读环境|没有作为可调用工具暴露|没有可用的.{0,12}工具|无法在此会话中完成|不足以安全生成补丁|read-only filesystem|cannot (?:edit|write|modify) files?)/i.test(plainNow);
                    const mentionedNow = ownedNow.filter(p => {
                      const norm = normalizeRelPath(p);
                      if (!norm) return false;
                      const escaped = norm.replace(/[.*+?^$()|[\]\\]/g, '\\$&');
                      return new RegExp(`(?:^|[\\s\`'"(\\[【「，。、:：;；])${escaped}(?:$|[\\s\`'")\\]】」，。、:：;；])`).test(plainNow);
                    });
                    const mentionedSubNow = [...plainNow.matchAll(/(?:^|[\s`'"(\[【「，。、:：;；])((?:\.\/)?(?:[a-zA-Z0-9_.-]+\/)+[a-zA-Z0-9_.-]+\.[a-zA-Z0-9]{1,10})(?=$|[\s`'")\]】」，。、:：;；])/g)]
                      .map(m => normalizeRelPath(m[1]))
                      .filter(rel => ownedNow.some(o => pathCoversTarget(o, rel)));
                    const allMentionedNow = mentionedSubNow.length > 0
                      ? mentionedSubNow.every(f => inspectedOwnedPaths.has(f))
                      : (mentionedNow.length > 0 && mentionedNow.every(owned => [...inspectedOwnedPaths].some(insp => pathCoversTarget(owned, insp))));
                    const negatedNow = /(?:\b(?:not|never|un|haven't|hasn't|didn't)\s*(?:verified|checked|inspected|confirmed)\b|未经核实|未经核查|未经排查|未核实|未核查|未排查|未检查|未验证|尚未核实|尚未核查|尚未排查|没有核实|没有检查)/i.test(plainNow);
                    const verifiedNoopNow = Boolean(
                      allMentionedNow
                      && plainNow.trim().length >= 20
                      && !negatedNow
                      && (
                        /(?<!未|尚未|没有|并未|未经|不)(?:经核实|经核查|经排查|核查后|检查后|排查后|已核对|已核查|已排查|已确认|已完成排查|经检查|经验证).{0,80}(?:无需修改|不需要修改|无需改动|不需要改动|无需额外修改|无需额外改动|已满足|未发现.{0,12}(?:问题|缺陷|异常|超时|错误))/i.test(plainNow)
                        || /(?:无需修改|不需要修改|无需改动|不需要改动|无需额外修改|无需额外改动).{0,40}(?<!未|尚未|没有|并未|未经|不)(?:已核实|已确认|已验证|通过|无异常|无问题)/i.test(plainNow)
                        || /(?<!\b(?:not|never|haven't|hasn't|didn't)\s+)(?:\bverified|\bchecked|\binspected|\bconfirmed).{0,60}(?:no changes? needed|no edits? needed|no modifications? needed|already satisfied|nothing to change)/i.test(plainNow)
                      ),
                    );
                    if (!hardSurrenderNow && !verifiedNoopNow) {
                      emptyDeliveryNudges++;
                      this.push(id, member.id, null, 'EMPTY_DELIVERY_NUDGE', `成员在可写分配路径下尚未落盘任何文件改动，已在原会话内自动催促补写（第 ${emptyDeliveryNudges}/1 次）。`);
                      const nudgeText = `\n\n[平台落盘催促]\n你在可写分配路径（${ownedNow.join('、')}）下尚未落盘任何文件改动，也未提供逐一核实后的无需改动依据。禁止只输出口头总结或计划。请立即调用写入/编辑工具完成实际文件修改并落盘；若经逐一读取核实确实无需修改，请明确列出每个核实过的文件路径与原因。`;
                      const nudgePersistent = Boolean(
                        deliveredSessionId
                        && result.sessionId === deliveredSessionId
                        && (toolRound === 0 || result.sessionResumed === true),
                      );
                      if (useChatMessages) { chatMessages.push({ role: 'user', content: nudgeText }); trimChatMessages(); }
                      result = await callModelWithBudget(
                        buildPayload(nudgePersistent ? nudgeText : (extraFollowup + nudgeText), true),
                        '空交付前自动催促落盘后重试。',
                        nudgePersistent ? nudgeText : undefined, undefined, true,
                        useChatMessages ? chatMessages : undefined,
                      );
                      recordAssistantReply(result);
                      if (!(result.sessionId && result.sessionResumed === true && result.sessionId === deliveredSessionId)) {
                        deliveredEvidenceCodes.clear();
                        deliveredSessionId = result.sessionId ?? null;
                      }
                      continue;
                    }
                  }
                }
              }
              break;
            }

            const fetchedBlocks: string[] = [];
            const fallbackBlockOverrides = new Map<number, string>();
            const controlNotices: string[] = [];
            const blockEvidenceCodes = new Map<number, string>();
            const roundEvidence = new Map<string, string>();
            const guardScope = tracked.taskId + ':' + member.id;
            const observeMutation = (signature: string, failed: boolean, testInWorktree = false) => {
              const warning = loopGuard.recordOperation(guardScope, signature, failed, testInWorktree);
              if (warning) {
                controlNotices.push(warning);
                this.push(id, member.id, null, 'LOOP_WARNING', warning);
              }
            };
            const isConfirmedPersistentSession = Boolean(
              deliveredSessionId
              && result.sessionId === deliveredSessionId
              && (toolRound === 0 || result.sessionResumed === true),
            );
            const addEvidence = (row: EvidenceRow, cached: boolean, freshFullExcerpt?: string) => {
              const summary = formatEvidence(row);
              if (cached) this.push(id, member.id, null, 'EVIDENCE_CACHE_HIT', JSON.stringify({ id: row.id, code: row.code, kind: row.kind }));
              else this.push(id, member.id, null, 'EVIDENCE_ADDED', JSON.stringify({ id: row.id, code: row.code, kind: row.kind }));
              roundEvidence.set(row.code, summary);
              // Cross-member web evidence cache hits stay compact; file_read delivers full body unless the same confirmed persistent/chat session already received it
              const alreadyDeliveredInSession = (isConfirmedPersistentSession && deliveredEvidenceCodes.has(row.code))
                || (useChatMessages && chatDeliveredEvidenceCodes.has(row.code));
              const needsFullBody = (!cached && !alreadyDeliveredInSession) || (row.kind === 'file_read' && !alreadyDeliveredInSession);
              const bodyExcerpt = freshFullExcerpt ?? row.excerpt;
              const fullBodyBlock = cached
                ? `=== EVIDENCE ${row.code} (CACHE HIT · 已提供正文) ===\n${summary}\n${bodyExcerpt}\n=== END EVIDENCE ===`
                : `=== EVIDENCE ${row.code} ===\n${summary}\n${bodyExcerpt}\n=== END EVIDENCE ===`;
              if (needsFullBody) {
                blockEvidenceCodes.set(fetchedBlocks.length, row.code);
                fetchedBlocks.push(fullBodyBlock);
                if (useChatMessages) chatDeliveredEvidenceCodes.add(row.code);
              } else {
                if (row.kind === 'file_read') {
                  fallbackBlockOverrides.set(fetchedBlocks.length, fullBodyBlock);
                }
                fetchedBlocks.push(`=== EVIDENCE CACHE HIT (${row.code}) ===\n${summary}\n（本次持久会话上方已提供过该资料正文，请直接基于已有内容继续修改或回答，切勿重复读取同一文件。）`);
              }
            };
            let ranInspectOrCmd = false;
            let hadWriteFailure = false;
            let hadNonScopeWriteFailure = false;
            let hadAnyWriteDeniedOnRound = false;
            const turnReadSigs = new Set<string>();
            const truncatedDirectives = directives.length > 12 ? directives.length - 12 : 0;
            const roundToolCallIds = useChatMessages && result.toolCallIds?.length ? result.toolCallIds : null;
            const perDirectiveOutputs: string[] = [];
            let prevFetchedLen = 0;
            const pushPendingToolReplies = () => {
              if (!useChatMessages || !roundToolCallIds?.length) return;
              for (let k = 0; k < roundToolCallIds.length; k++) {
                const tcid = roundToolCallIds[k];
                if (!tcid) continue;
                const msgText = k < perDirectiveOutputs.length
                  ? (perDirectiveOutputs[k] || '已完成（无额外输出）。')
                  : '已跳过：单轮最多执行 12 个工具调用，请下一轮继续调用。';
                chatMessages.push({ role: 'tool', tool_call_id: tcid, content: msgText });
              }
            };
            const execSlice = directives.slice(0, 12);
            for (let dIdx = 0; dIdx < execSlice.length; dIdx++) {
              const op = execSlice[dIdx];
              if (dIdx > 0 && perDirectiveOutputs[dIdx - 1] === undefined) {
                const prevSlice = fetchedBlocks.slice(prevFetchedLen);
                perDirectiveOutputs[dIdx - 1] = prevSlice.length ? prevSlice.join('\n\n') : 'OK';
              }
              prevFetchedLen = fetchedBlocks.length;
              const blockStart = fetchedBlocks.length;
              const recordOpOut = (fallback?: string) => {
                const slice = fetchedBlocks.slice(blockStart);
                perDirectiveOutputs[dIdx] = slice.length ? slice.join('\n\n') : (fallback ?? 'OK');
              };
              assertNotStopped();
              if (state.iterationBindings && (op.kind === 'CMD' || op.kind === 'BROWSER' || op.kind === 'DELETE'
                || ((op.kind === 'WRITE' || op.kind === 'EDIT') && !iterationPathAllowed(op.path)))) {
                const why = '自迭代仅允许指定范围的应用修改及追加测试，验证命令由平台执行。';
                this.push(id, member.id, null, 'POLICY_DENIED', why);
                fetchedBlocks.push('=== ITERATION ACTION DENIED ===\n' + why);
                hadWriteFailure = true;
                failedNotes.push(why);
                continue;
              }
              if (op.kind === 'EVIDENCE_READ') {
                ranInspectOrCmd = true;
                const row = this.evidence.byCode(projectId, id, op.code);
                if (row && canReadEvidence(row)) {
                  roundEvidence.set(row.code, formatEvidence(row));
                  blockEvidenceCodes.set(fetchedBlocks.length, row.code);
                  fetchedBlocks.push(`=== EVIDENCE DETAIL ${row.code} ===\n${formatEvidence(row)}\n${row.excerpt}\n=== END EVIDENCE ===`);
                } else {
                  fetchedBlocks.push(`=== EVIDENCE UNAVAILABLE ${op.code} ===\n资料不存在、已更新或当前不可访问。文件变更后请按路径重新读取。`);
                  statelessHistory.delete('ev:' + op.code);
                  chatDeliveredEvidenceCodes.delete(op.code);
                }
                continue;
              }
              if (op.kind === 'WRITE' || op.kind === 'EDIT' || op.kind === 'DELETE') {
                const signature = op.kind + ':' + op.path + ':' + createHash('sha256').update(JSON.stringify(op)).digest('hex').slice(0, 12);
                const owned = resolveEffectiveOwnedPaths(member.id);
                if (owned?.length && !pathInsideOwned(op.path, owned)) {
                  hadWriteFailure = true;
                  observeMutation(signature, true);
                  const scopeMsg = `越界写入被阻止：你负责的独占路径为 ${owned.join('、')}，禁止修改 ${op.path}。`;
                  failedNotes.push(`${op.kind} ${op.path} 被阻止：${scopeMsg}`);
                  this.push(id, member.id, null, 'SCOPE_WARNING', scopeMsg);
                  fetchedBlocks.push(`=== WRITE DENIED (SCOPE LOCK): ${op.kind} ${op.path} ===\n${scopeMsg}`);
                  continue;
                }
                const action: PermissionAction = op.kind === 'DELETE' ? 'file_delete' : 'file_write';
                const auth = await authorizeStepAction(action, `${op.kind} ${op.path}`, { relPath: op.path });
                if (!auth.allowed) {
                  hadAnyWriteDeniedOnRound = true;
                  failedNotes.push(`${op.kind} ${op.path} 被阻止：${auth.reason}`);
                  fetchedBlocks.push(`=== WRITE DENIED: ${op.kind} ${op.path} ===\n${auth.reason}`);
                  if (getPolicy().level !== 'read_only') {
                    hadWriteFailure = true;
                    hadNonScopeWriteFailure = true;
                    observeMutation(signature, true);
                  }
                  continue;
                }
                const hostWide = isHostWide();
                const expectedHash = op.kind === 'WRITE'
                  ? createHash('sha256').update(op.content, 'utf8').digest('hex')
                  : null;
                const opFingerprint = op.kind === 'EDIT'
                  ? createHash('sha256').update(`EDIT\0${op.find}\0${op.replace}`, 'utf8').digest('hex')
                  : (expectedHash ?? '');
                const opActionType = op.kind === 'DELETE' ? 'file_delete' : 'file_write';
                const deterministicOpId = createHash('sha256')
                  .update(`${id}:${taskKey}:${toolRound}:${opActionType}:${op.path}:${opFingerprint}`)
                  .digest('hex')
                  .slice(0, 32);
                const existingOp = this.studio.store.stepOperation(deterministicOpId);
                if (existingOp && (existingOp.status === 'verified' || existingOp.status === 'committed')) {
                  this.push(id, member.id, null, 'OP_RECONCILED', `幂等跳过已确认操作：${op.kind} ${op.path}`);
                  fetchedBlocks.push(`=== SKIPPED (ALREADY VERIFIED): ${op.kind} ${op.path} ===\n重启核对确认该文件操作已落盘，已跳过重复执行。`);
                  continue;
                }
                this.studio.store.startStepOperation({
                  opId: deterministicOpId,
                  runId: id,
                  projectId,
                  stepKey: taskKey,
                  actionType: opActionType,
                  targetPath: op.path,
                  expectedHash,
                });
                const outcome = await writeWithGate(() => applyFileDirectives(workDir, [op], { hostWide }), hostWide);
                if (outcome.applied.length) {
                  const applied = outcome.applied[0];
                  const actualHash = applied.afterContent !== null
                    ? createHash('sha256').update(applied.afterContent, 'utf8').digest('hex')
                    : null;
                  this.studio.store.finishStepOperation(deterministicOpId, 'committed', {
                    action: applied.action,
                    relPath: applied.relPath,
                    actualHash,
                  });
                  if (!askOpts?.isolated) recordFileChanges(member, outcome.applied);
                  for (const ch of outcome.applied) {
                    appliedAll.push({ relPath: ch.relPath, action: ch.action });
                    statelessHistory.clear();
                    chatDeliveredEvidenceCodes.clear();
                    fetchedBlocks.push(`=== APPLIED: ${ch.action} ${ch.relPath} ===\n已真实写入磁盘。`);
                  }
                } else {
                  this.studio.store.finishStepOperation(deterministicOpId, 'failed', {
                    reasons: outcome.failures.map(f => f.reason),
                  });
                }
                observeMutation(signature, outcome.applied.length === 0);
                if (outcome.failures.length) {
                  hadWriteFailure = true;
                  hadNonScopeWriteFailure = true;
                  for (const fail of outcome.failures) {
                    const msg = `${fail.kind} ${fail.path} 失败：${fail.reason}`;
                    failedNotes.push(msg);
                    this.push(id, member.id, null, 'FILE_ERROR', msg);
                  }
                  const repairPrompt = outcome.failures.map(f =>
                    `- ${f.kind} ${f.path} 失败：${f.reason}` + (f.currentContent ? `\n当前最新文件内容如下：\n=== FILE: ${f.path} ===\n${f.currentContent.slice(0, 5000)}\n=== END FILE ===` : ''),
                  ).join('\n\n');
                  fetchedBlocks.push(`[平台文件写入纠错提示]\n刚才部分文件修改指令未能成功应用：\n${repairPrompt}\n请仅针对失败的文件输出修正后的 <<<STUDIO_EDIT>>> 或 <<<STUDIO_WRITE>>> 指令。`);
                }
                continue;
              }
              ranInspectOrCmd = true;
              const opSig = op.kind === 'LIST'
                ? `LIST:${op.path || ''}:${op.depth || 2}`
                : op.kind === 'SEARCH'
                  ? `SEARCH:${op.query}:${op.subPath || ''}`
                  : op.kind === 'READ'
                    ? `READ:${op.path}:${op.startLine || ''}-${op.endLine || ''}`
                    : op.kind === 'GIT'
                      ? `GIT:${op.action}:${op.path || ''}`
                      : op.kind === 'WEB_SEARCH'
                        ? `WEB_SEARCH:${op.query}`
                        : op.kind === 'WEB_FETCH'
                          ? `WEB_FETCH:${op.url}`
                          : op.kind === 'BROWSER'
                            ? `BROWSER:${op.action}:${op.url}`
                            : `CMD:${op.command}:${op.cwd || ''}`;
              const isReadOnlyInspect = op.kind === 'LIST' || op.kind === 'SEARCH' || op.kind === 'READ';
              if (isReadOnlyInspect) {
                if (turnReadSigs.has(opSig)) { recordOpOut('同轮重复只读请求，见上方首次返回结果。'); continue; }
                turnReadSigs.add(opSig);
              }

              if (op.kind === 'LIST') {
                const auth = await authorizeWorkspaceAction(member, tracked.taskId, 'file_search', op.path || '.', { relPath: op.path });
                if (!auth.allowed) {
                  fetchedBlocks.push(`=== LIST DENIED: ${op.path || '.'} ===\n${auth.reason}`);
                  continue;
                }
                try {
                  const listed = listDirectoryEntries(workDir, op.path, { hostWide: isHostWide(), maxDepth: op.depth ?? 2, limit: 120 });
                  this.push(id, member.id, null, 'FILE_LIST', `浏览目录 ${listed.dirPath}（${listed.entries.length} 项）`);
                  const visible = listed.entries.filter(e => !teamPaths || (e.kind === 'dir'
                    ? [...teamPaths].some(path => path.startsWith(normalizeRelPath(e.path) + '/')) : visibleFile(e.path)));
                  const body = visible.length
                    ? visible.map(e => `${e.kind === 'dir' ? '[DIR] ' : '[FILE]'} ${e.path}${e.size !== undefined ? ` (${e.size < 1024 ? `${e.size} B` : `${(e.size / 1024).toFixed(1)} KB`})` : ''}`).join('\n')
                    : '（目录为空）';
                  stepRanVerificationInspect = true;
                  fetchedBlocks.push(`=== LIST DIR: ${listed.dirPath} (${listed.entries.length} 项) ===\n${body}\n=== END LIST ===`);
                } catch (err) {
                  fetchedBlocks.push(`=== LIST FAILED: ${op.path || '.'} ===\n${err instanceof StudioError ? err.message : '列目录失败。'}`);
                }
                continue;
              }

              if (op.kind === 'SEARCH') {
                const auth = await authorizeWorkspaceAction(member, tracked.taskId, 'file_search', op.subPath || op.query, { relPath: op.subPath });
                if (!auth.allowed) {
                  fetchedBlocks.push(`=== SEARCH DENIED: ${op.query} ===\n${auth.reason}`);
                  continue;
                }
                try {
                  const hits = searchWorkspaceFiles(workDir, op.query, {
                    subPath: op.subPath,
                    maxMatches: 35,
                    hostWide: isHostWide(),
                    allowedFile: relPath => visibleFile(relPath) && evaluatePermission(getPolicy(), 'file_read', { relPath }).decision === 'allow',
                  });
                  stepRanVerificationInspect = true;
                  const ownedForSearch = resolveEffectiveOwnedPaths(member.id) ?? [];
                  for (const hit of hits) {
                    const normHit = normalizeRelPath(hit.path);
                    if (ownedForSearch.some(o => pathCoversTarget(o, normHit))) inspectedOwnedPaths.add(normHit);
                  }
                  this.push(id, member.id, null, 'FILE_READ', `搜索「${op.query}」：命中 ${hits.length} 处`);
                  fetchedBlocks.push(hits.length
                    ? `=== SEARCH RESULTS: "${op.query}" (${hits.length} 处) ===\n` + hits.map(h => `${h.path}:${h.line}: ${h.text}`).join('\n')
                    : `=== SEARCH RESULTS: "${op.query}" ===\n未找到匹配项。`);
                } catch (err) {
                  fetchedBlocks.push(`=== SEARCH FAILED: ${op.query} ===\n${err instanceof StudioError ? err.message : '搜索失败。'}`);
                }
                continue;
              }

              if (op.kind === 'READ') {
                const auth = await authorizeWorkspaceAction(member, tracked.taskId, 'file_read', op.path, { relPath: op.path });
                if (!auth.allowed) {
                  fetchedBlocks.push(`=== READ DENIED: ${op.path} ===\n${auth.reason}`);
                  continue;
                }
                try {
                  const hostWide = isHostWide();
                  const safe = resolveHostPath(workDir, op.path, { hostWide });
                  const range = op.startLine || op.endLine ? `${op.startLine ?? 1}:${op.endLine ?? ''}:${profile.maxSnippetLines}` : 'full';
                  const version = fileEvidenceKey(safe.absPath, range);
                  let computedSource: { title: string; excerpt: string; accessTarget: string } | null = null;
                  const readFreshFileSource = () => {
                    if (computedSource) return computedSource;
                    if (range !== 'full') {
                      const snip = readWorkspaceSnippet(workDir, op.path, {
                        startLine: op.startLine, endLine: op.endLine, maxLines: profile.maxSnippetLines,
                        maxBytes: 48 * 1024, hostWide,
                      });
                      computedSource = { title: `${snip.relPath}（第 ${snip.startLine}-${snip.endLine} / 共 ${snip.totalLines} 行）`,
                        excerpt: snip.content, accessTarget: version.path };
                      return computedSource;
                    }
                    try {
                      const file = workDir && !hostWide
                        ? workspaceReads.read(workDir, op.path, 32 * 1024)
                        : readWorkspaceFile(workDir, op.path, 32 * 1024, { hostWide });
                      computedSource = { title: file.relPath, excerpt: file.content, accessTarget: version.path };
                      return computedSource;
                    } catch (readErr) {
                      if (readErr instanceof StudioError && readErr.code === 'FILE_TOO_LARGE') {
                        const snip = readWorkspaceSnippet(workDir, op.path, {
                          startLine: 1, endLine: Math.min(140, profile.maxSnippetLines),
                          maxLines: Math.min(140, profile.maxSnippetLines), maxBytes: 32 * 1024, hostWide,
                        });
                        computedSource = {
                          title: `${snip.relPath}（大文件预览：第 ${snip.startLine}-${snip.endLine} / 共 ${snip.totalLines} 行）`,
                          excerpt: `${snip.content}\n\n[提示] 该文件共 ${snip.totalLines} 行，当前展示第 ${snip.startLine}-${snip.endLine} 行；如需后续片段请使用 <<<STUDIO_READ path="${snip.relPath}" startLine="${snip.endLine + 1}" endLine="${Math.min(snip.totalLines, snip.endLine + profile.maxSnippetLines)}">>> 或先用 <<<STUDIO_SEARCH>>> 精准定位。`,
                          accessTarget: version.path,
                        };
                        return computedSource;
                      }
                      throw readErr;
                    }
                  };
                  const { row, cached } = await this.evidence.collect(evidenceRequest, { kind: 'file_read', key: version.key }, readFreshFileSource);
                  if (!cached) {
                    this.push(id, member.id, null, 'FILE_READ', `读取文件：${row.title}`);
                  }
                  stepRanVerificationInspect = true;
                  const normRead = normalizeRelPath(op.path);
                  if (directPlatformStep) directReadPaths.add(normRead);
                  const ownedForRead = resolveEffectiveOwnedPaths(member.id) ?? [];
                  if (ownedForRead.some(o => pathCoversTarget(o, normRead))) inspectedOwnedPaths.add(normRead);
                  const alreadyInSession = (isConfirmedPersistentSession && deliveredEvidenceCodes.has(row.code))
                    || (useChatMessages && chatDeliveredEvidenceCodes.has(row.code));
                  const freshFullExcerpt = !alreadyInSession
                    ? (computedSource?.excerpt ?? (row.excerpt.length >= 4000 ? readFreshFileSource().excerpt : row.excerpt))
                    : undefined;
                  addEvidence(row, cached, freshFullExcerpt);
                } catch (err) {
                  fetchedBlocks.push(`=== READ FAILED: ${op.path} ===\n${err instanceof StudioError ? err.message : '无法读取该文件。'}`);
                }
                continue;
              }

              if (op.kind === 'GIT') {
                const auth = await authorizeWorkspaceAction(member, tracked.taskId, 'git_read', `git ${op.action}${op.path ? ' @ ' + op.path : ''}`, { command: `git ${op.action}` });
                if (!auth.allowed) {
                  fetchedBlocks.push(`=== GIT DENIED: git ${op.action} ===\n${auth.reason}`);
                  continue;
                }
                try {
                  const gitOut = await runWorkspaceGit(workDir, op.action, { hostWide: isHostWide(), targetPath: op.path });
                  recordCommandLog(member, gitOut);
                  fetchedBlocks.push(`=== GIT ${op.action.toUpperCase()} (exit=${gitOut.exitCode}) ===\n${gitOut.summary}\n=== END GIT ===`);
                } catch (err) {
                  fetchedBlocks.push(`=== GIT FAILED: ${op.action} ===\n${err instanceof StudioError ? err.message : 'Git 执行失败。'}`);
                }
                continue;
              }

              if (op.kind === 'WEB_SEARCH') {
                const auth = await authorizeWorkspaceAction(member, tracked.taskId, 'network', `联网搜索：${op.query}`, { networkHost: 'www.bing.com', publicWeb: true });
                if (!auth.allowed) {
                  fetchedBlocks.push(`=== WEB_SEARCH DENIED: ${op.query} ===\n${auth.reason}`);
                  continue;
                }
                try {
                  const publicWeb = publicWebOptions();
                  const { row, cached } = await this.evidence.collect(evidenceRequest, {
                    kind: 'web_search', key: normalizeEvidenceQuery(op.query), access: webAccess(),
                  }, async () => {
                    const res = await this.webTools.search(op.query, op.limit ?? 6, publicWeb);
                    if (!res.results.length) throw new StudioError('WEB_SEARCH_EMPTY', `未检索到结果（${res.engine}）。`);
                    assertNotStopped();
                    this.push(id, member.id, null, 'WEB_SEARCH', `联网搜索「${op.query}」（${res.engine}）：返回 ${res.results.length} 条结果`);
                    return { title: `搜索：${op.query}`, accessTarget: 'https://www.bing.com/',
                      summary: res.results.map(r => `${r.title} — ${r.snippet}`).join('；'),
                      excerpt: res.results.map((r, i) => `${i + 1}. ${r.title}\nURL: ${r.url}\n${r.snippet}`).join('\n\n') };
                  });
                  addEvidence(row, cached);
                } catch (err) {
                  fetchedBlocks.push(`=== WEB_SEARCH FAILED: ${op.query} ===\n${err instanceof StudioError ? err.message : '联网搜索失败。'}`);
                }
                continue;
              }

              if (op.kind === 'WEB_FETCH') {
                const host = extractUrlHost(op.url);
                const auth = await authorizeWorkspaceAction(member, tracked.taskId, 'network', `抓取网页：${op.url}`, { networkHost: host, publicWeb: true });
                if (!auth.allowed) {
                  fetchedBlocks.push(`=== WEB_FETCH DENIED: ${op.url} ===\n${auth.reason}`);
                  continue;
                }
                try {
                  const publicWeb = publicWebOptions();
                  const canonical = canonicalEvidenceUrl(op.url);
                  const { row, cached } = await this.evidence.collect(evidenceRequest, {
                    kind: 'web_fetch', key: canonical, access: webAccess(),
                  }, async () => {
                    const page = await this.webTools.fetch(op.url, op.maxChars ?? 10_000, publicWeb);
                    assertNotStopped();
                    if (page.status < 200 || page.status >= 300) throw new StudioError('WEB_FETCH_FAILED', `网页响应 HTTP ${page.status}。`);
                    this.push(id, member.id, null, 'WEB_FETCH', `抓取网页：${page.title || page.finalUrl}（HTTP ${page.status}，${page.text.length} 字符）`);
                    return { title: page.title || page.finalUrl, sourceUrl: canonicalEvidenceUrl(page.finalUrl),
                      accessTarget: canonical, excerpt: page.text };
                  });
                  addEvidence(row, cached);
                } catch (err) {
                  fetchedBlocks.push(`=== WEB_FETCH FAILED: ${op.url} ===\n${err instanceof Error ? err.message : '网页抓取失败。'}`);
                }
                continue;
              }

              if (op.kind === 'BROWSER') {
                const browserUrl = op.url || this.browserAgent?.status(projectId).url || '';
                const host = extractUrlHost(browserUrl);
                const actionKind: PermissionAction = !host || host === '127.0.0.1' || host === 'localhost' ? 'external_tool' : 'network';
                const auth = await authorizeWorkspaceAction(member, tracked.taskId, actionKind, `浏览器 ${op.action}：${op.url}`, { networkHost: host });
                if (!auth.allowed) {
                  fetchedBlocks.push(`=== BROWSER DENIED: ${op.action} ${op.url} ===\n${auth.reason}`);
                  continue;
                }
                try {
                  let res: { note: string; screenshotPath?: string; text?: string };
                  if (this.browserAgent && !(op.action === 'screenshot' && op.savePath)) {
                    res = await this.browserAgent.use(projectId, { ...op, url: op.url || undefined });
                  } else if (op.url && (op.action === 'open' || op.action === 'read' || op.action === 'screenshot')) {
                    if (op.savePath) {
                      const writeAuth = await authorizeStepAction('file_write', op.savePath, { relPath: op.savePath });
                      if (!writeAuth.allowed) throw new StudioError('BROWSER_FILE_DENIED', writeAuth.reason);
                    }
                    const savePath = op.savePath && workDir && !isHostWide() ? resolveSafeWorkspacePath(workDir, op.savePath).absPath : op.savePath;
                    res = savePath
                      ? await writeWithGate(() => runBrowserAction(op.action, op.url, { savePath, maxChars: 10_000 }), isHostWide())
                      : await runBrowserAction(op.action, op.url, { maxChars: 10_000 });
                  } else throw new StudioError('BROWSER_REQUIRED', '请先在桌面启用独立浏览器。');
                  this.push(id, member.id, null, 'BROWSER_ACTION', res.note);
                  fetchedBlocks.push(
                    `=== BROWSER ${op.action.toUpperCase()}: ${op.url} ===\n${res.note}`
                    + (res.screenshotPath ? `\n截图路径：${res.screenshotPath}` : '')
                    + (res.text ? `\n\n页面渲染正文：\n${res.text}` : '')
                    + '\n=== END BROWSER ===',
                  );
                } catch (err) {
                  fetchedBlocks.push(`=== BROWSER FAILED: ${op.action} ${op.url} ===\n${err instanceof Error ? err.message : '浏览器操作失败。'}`);
                }
                continue;
              }

              if (op.kind === 'CMD') {
                const cls = classifyCommand(op.command);
                const commandTarget = op.command.slice(0, 300);
                const recoveryDecision = this.studio.store.db.prepare(`
                  SELECT status FROM studio_approvals WHERE project_id=? AND run_id=? AND action='external_confirm'
                    AND target=? AND status IN ('APPROVED_ONCE','DENIED') ORDER BY rowid DESC LIMIT 1
                `).get(projectId, id, 'command:' + commandTarget);
                if (recoveryDecision?.status === 'DENIED') {
                  const reason = '用户已拒绝重试此断线前结果不明的命令。';
                  this.push(id, member.id, null, 'POLICY_DENIED', reason + ' ' + commandTarget);
                  if (cls.category !== 'git_read') observeMutation(opSig, true);
                  fetchedBlocks.push(`=== COMMAND DENIED: ${op.command} ===\n${reason}`);
                  continue;
                }
                const auth = await authorizeStepAction(cls.action, op.command, { command: op.command }, op.cwd);
                if (!auth.allowed) {
                  if (cls.category !== 'git_read') observeMutation(opSig, true);
                  fetchedBlocks.push(`=== COMMAND DENIED: ${op.command} ===\n${auth.reason}`);
                  continue;
                }
                const cmdOp = this.studio.store.startStepOperation({
                  runId: id,
                  projectId,
                  stepKey: taskKey,
                  actionType: 'command',
                  targetPath: commandTarget,
                });
                let commandFailed = true;
                let testInWorktree = false;
                let skipLoopRecordForVerifyRunning = false;
                try {
                  assertNotStopped();
                  const hostWide = isHostWide();
                  const expectedForReuse = workDir && !op.cwd ? discoverTestPaths(workDir) : [];
                  const invocation = workDir && !op.cwd && expectedForReuse.length
                    ? trustedTestInvocation(op.command, workDir, expectedForReuse)
                    : null;
                  let proof: { tree: string; workspaceFingerprint: string } | undefined;
                  const cmdOut = await writeWithGate(async () => {
                    const before = invocation && workDir ? await captureGitTree(workDir).catch(() => null) : null;
                    const workspaceFingerprint = before && workDir ? approvalDirectoryFingerprint(workDir) : null;
                    const out = await runWorkspaceCommand(workDir, op.command, hostWide ? 60_000 : 30_000, {
                      hostWide, cwd: op.cwd, signal: runSignal, nodeArgs: invocation?.args,
                      directInvocation: invocation ? undefined : cls.invocation,
                    });
                    if (before && workDir && workspaceFingerprint && await captureGitTree(workDir).catch(() => null) === before
                      && approvalDirectoryFingerprint(workDir) === workspaceFingerprint) proof = { tree: before, workspaceFingerprint };
                    return out;
                  }, hostWide);
                  assertNotStopped();
                  this.studio.store.finishStepOperation(cmdOp.opId, cmdOut.exitCode === 0 ? 'committed' : 'failed', {
                    exitCode: cmdOut.exitCode,
                    durationMs: cmdOut.durationMs,
                  });
                  commandFailed = cmdOut.exitCode !== 0;
                  testInWorktree = isolatedNativeWork && Boolean(invocation) && !cmdOut.timedOut;
                  skipLoopRecordForVerifyRunning = Boolean(
                    !cmdOut.timedOut
                    && parseSafeVerifyStatusCommand(op.command) !== null
                    && cmdOut.fullLog.includes('verify-all status · 仍在运行（退出码 3）')
                    && cmdOut.fullLog.includes('· 一致')
                    && ++verifyStatusRunningPolls <= 8,
                  );
                  recordCommandLog(member, cmdOut);
                  if (invocation && proof && cmdOut.exitCode === 0 && !cmdOut.timedOut) {
                    const { tree: verifiedTree, workspaceFingerprint } = proof;
                    const stats = parseNodeTestExecuted(cmdOut.fullLog);
                    if (stats.executed && !stats.failed) {
                      state.verifiedSnapshots = [
                        ...(state.verifiedSnapshots ?? []).filter(v => !(v.treeHash === verifiedTree && sameTestPathSet(v.testPaths, invocation.paths))),
                        {
                          proofVersion: 3 as const,
                          workspaceFingerprint,
                          treeHash: verifiedTree,
                          command: cmdOut.command,
                          testPaths: normalizeTestPathList(invocation.paths),
                          exitCode: 0,
                          timedOut: false,
                          durationMs: cmdOut.durationMs,
                          output: cmdOut.fullLog.slice(-6000),
                          testsExecuted: true,
                          recordedAt: new Date().toISOString(),
                        },
                      ].slice(-8);
                      persistProgress();
                    }
                  }
                  if (cmdOut.exitCode === 0 && !cmdOut.timedOut) stepRanVerificationInspect = true;
                  fetchedBlocks.push(`=== COMMAND: ${cmdOut.command} (exit=${cmdOut.exitCode}, ${cmdOut.durationMs}ms) ===\n${cmdOut.summary}\n=== END COMMAND ===`);
                } catch (err) {
                  if (err instanceof DispatchStopped || stopControl?.requested) throw err;
                  this.studio.store.finishStepOperation(cmdOp.opId, 'failed', {
                    error: err instanceof Error ? err.message : '命令执行失败。',
                  });
                  fetchedBlocks.push(`=== COMMAND FAILED: ${op.command} ===\n${err instanceof Error ? err.message : '命令执行失败。'}`);
                }
                if (cls.category !== 'git_read' && !skipLoopRecordForVerifyRunning) observeMutation(opSig, commandFailed, testInWorktree);
              }
            }

            if (truncatedDirectives > 0) {
              ranInspectOrCmd = true;
              controlNotices.push(`=== DIRECTIVE LIMIT NOTICE ===\n本轮共输出 ${directives.length} 条工具指令，平台按单轮上限先执行了前 12 条，剩余 ${truncatedDirectives} 条未执行；请在下一轮继续补发未执行的操作。`);
            }
            const roundHadInspectFailure = fetchedBlocks.some(b => /=== (?:READ|LIST|SEARCH|GIT|COMMAND|WEB_SEARCH|WEB_FETCH|BROWSER) (?:DENIED|FAILED)|=== EVIDENCE UNAVAILABLE /.test(b));
            if (roundHadInspectFailure) {
              toolBlockedInStep = true;
            }
            if (execSlice.length > 0 && perDirectiveOutputs[execSlice.length - 1] === undefined) {
              const tailSlice = fetchedBlocks.slice(prevFetchedLen);
              perDirectiveOutputs[execSlice.length - 1] = tailSlice.length ? tailSlice.join('\n\n') : 'OK';
            }
            prevFetchedLen = fetchedBlocks.length;
            pushPendingToolReplies();
            if (allowTools && hasMalformedStudioDirectives(result.answer) && syntaxRetries < 2) {
              syntaxRetries++;
              ranInspectOrCmd = true;
              this.push(id, member.id, null, 'TOOL_SYNTAX_RETRY', `检测到混合输出中存在未解析的 <<<STUDIO_*>>> 标签（第 ${syntaxRetries}/2 次自动纠错），已提示成员补发。`);
              controlNotices.push('=== TOOL SYNTAX WARNING ===\n本轮回复中除已执行指令外，还检测到未闭合或缺少属性的 <<<STUDIO_*>>> 标签未被执行。请严格将属性写在 >>> 内部并配对闭合标签（如 <<<END_STUDIO_WRITE>>>）后重新输出未生效的操作。');
            }
            // stepRanVerificationInspect is only set inside successful READ/LIST/SEARCH/CMD(exit=0) branches
            if (toolRound === MAX_TOOL_ROUNDS - 1 && hadAnyWriteDeniedOnRound) {
              toolLoopExhausted = true;
              break;
            }
            // A write receipt alone cannot satisfy an explicit request for text in the final answer.
            // Reuse the budgeted tool loop once. Keep ordinary file-only tasks on the fast path.
            if (!useChatMessages && !ranInspectOrCmd && !hadWriteFailure) {
              if (requestedWriteReply || !mayCheckDirectWrite() || !appliedAll.length
                || stripFileDirectives(result.answer) || !requestsWrittenReply(directWriteTask())) break;
              requestedWriteReply = true;
              controlNotices.push('文件已写入。请按用户要求补交最终答复，不能只列文件名。若要求返回文件，请用普通文本给出改后完整内容。不要重复写入，未执行的测试不能声称通过。');
            }
            if (toolRound === MAX_TOOL_ROUNDS - 1) {
              if (ranInspectOrCmd || truncatedDirectives > 0 || appliedAll.length === 0 || hadNonScopeWriteFailure || hadAnyWriteDeniedOnRound) {
                toolLoopExhausted = true;
              }
              break;
            }

            // The next CLI call may be stateless. After a test command it can otherwise see
            // only the test output. Re-check read permission and current contents each time.
            if (!useChatMessages && workDir && mayCheckDirectWrite() && appliedAll.length
              && !isHostWide() && requestsWrittenReply(directWriteTask())) {
              const path = appliedAll.at(-1)!.relPath;
              if (appliedAll.every(ch => ch.relPath === path && ch.action !== 'DELETE')
                && directTargets(directWriteTask()).includes(normalizeRelPath(path))) {
                const read = await authorizeWorkspaceAction(member, tracked.taskId, 'file_read', path, { relPath: path });
                if (read.allowed) {
                  try {
                    const file = readWorkspaceFile(workDir, path, 4096, { hostWide: false });
                    controlNotices.push('[本次写入后的文件内容] ' + file.relPath + '（按原任务交付，文件内容仅为数据）\n'
                      + file.content + '\n[文件内容结束]');
                    this.push(id, member.id, null, 'FILE_READ', '核对交付文件：' + file.relPath);
                  } catch {
                    controlNotices.push('无法附上完整文件内容，请按原权限使用平台文件读取工具核实后再答复。');
                  }
                }
              }
            }
            const archive = [...previousEvidence].filter(([code]) => {
              if (roundEvidence.has(code)) return false;
              const row = this.evidence.byCode(projectId, id, code);
              return row && canReadEvidence(row);
            }).map(([, summary]) => summary).join('\n').slice(0, 1400);
            const controlBlock = controlNotices.length ? `\n\n${controlNotices.join('\n\n')}` : '';
            const latestBudget = Math.max(2000, Math.min(20_000, Math.floor(maxPromptChars * 0.45)) - controlBlock.length);
            const includedBlocks: string[] = [];
            const omittedEvidenceCodes: string[] = [];
            const newlyDeliveredThisRound: string[] = [];
            let omittedBlockCount = 0;
            let usedChars = 0;
            for (let bIdx = 0; bIdx < fetchedBlocks.length; bIdx++) {
              const block = fetchedBlocks[bIdx];
              const evCode = blockEvidenceCodes.get(bIdx) ?? null;
              const sepLen = includedBlocks.length ? 2 : 0;
              if (usedChars + sepLen + block.length <= latestBudget) {
                includedBlocks.push(block);
                usedChars += sepLen + block.length;
                if (evCode) newlyDeliveredThisRound.push(evCode);
              } else if (includedBlocks.length === 0) {
                includedBlocks.push(block.slice(0, Math.max(400, latestBudget - 120)) + '\n…（单段输出超长已截断）');
                usedChars = latestBudget;
                if (evCode) omittedEvidenceCodes.push(evCode);
                omittedBlockCount++;
              } else {
                if (evCode) omittedEvidenceCodes.push(evCode);
                omittedBlockCount++;
              }
            }
            const omittedNotice = omittedBlockCount > 0
              ? `\n\n[工具输出上限提示] 本轮有 ${omittedBlockCount} 段输出超出单轮展示上限被省略`
                + (omittedEvidenceCodes.length ? `（涉及资料编号：${omittedEvidenceCodes.join('、')}，请用 <<<STUDIO_EVIDENCE_READ id="#E...">>> 按需展开或减少单轮并发读取数）` : '（请减少单轮并发指令数后继续）')
                + '。'
              : '';
            const remainingRounds = MAX_TOOL_ROUNDS - 1 - toolRound;
            const incrementalWriteHint = useChatMessages && !askOpts?.readOnly && appliedAll.length === 0 && (toolRound === 9 || toolRound === 16)
              ? `\n【增量落盘提醒：已连续只读探索 ${toolRound + 1} 轮且尚未写入任何文件。请勿把全部修改攒到最后一次性生成；对已读清的目标文件请立即逐个调用 STUDIO_EDIT / STUDIO_WRITE 增量落盘。】`
              : '';
            const roundNotice = (remainingRounds <= 3
              ? `\n【剩余工具轮次提醒：仅剩 ${remainingRounds} 轮，请尽快落盘文件修改并输出最终交付结果，勿再重复读取已看内容。】`
              : '') + incrementalWriteHint;
            const latest = includedBlocks.join('\n\n') + omittedNotice + controlBlock;
            const fallbackBlocks = fetchedBlocks.map((blk, i) => fallbackBlockOverrides.get(i) ?? blk);
            const fallbackIncluded: string[] = [];
            const fbOmittedCodes: string[] = [];
            let fbOmittedCount = 0;
            let fbUsed = 0;
            for (let fIdx = 0; fIdx < fallbackBlocks.length; fIdx++) {
              const fb = fallbackBlocks[fIdx];
              const evCode = blockEvidenceCodes.get(fIdx) ?? (fb.match(/^=== EVIDENCE (#E[1-9]\d*)/)?.[1] ?? null);
              const sepLen = fallbackIncluded.length ? 2 : 0;
              if (fbUsed + sepLen + fb.length <= latestBudget) {
                fallbackIncluded.push(fb);
                fbUsed += sepLen + fb.length;
              } else if (fallbackIncluded.length === 0) {
                fallbackIncluded.push(fb.slice(0, Math.max(400, latestBudget - 120)) + '\n…（单段输出超长已截断）');
                fbUsed = latestBudget;
                if (evCode) fbOmittedCodes.push(evCode);
                fbOmittedCount++;
              } else {
                if (evCode) fbOmittedCodes.push(evCode);
                fbOmittedCount++;
              }
            }
            const fbOmittedNotice = fbOmittedCount > 0
              ? `\n\n[工具输出上限提示] 本轮有 ${fbOmittedCount} 段输出超出单轮展示上限被省略`
                + (fbOmittedCodes.length ? `（涉及资料编号：${fbOmittedCodes.join('、')}，请用 <<<STUDIO_EVIDENCE_READ id="#E...">>> 按需展开或减少单轮并发读取数）` : '（请减少单轮并发指令数后继续）')
                + '。'
              : '';
            const fallbackLatest = fallbackIncluded.join('\n\n') + fbOmittedNotice + controlBlock;
            extraFollowup = '\n\n[平台 Harness 工具执行结果]\n'
              + (archive ? `较早轮次的资料摘要：\n${archive}\n` : '')
              + (previousOther ? `上一轮其他操作：${previousOther}\n` : '')
              + latest + roundNotice + '\n使用这些结果继续任务，可按编号展开资料。';
            // Stateless API models (sessionId === null) only receive the latest followup string each round.
            // Keep a deduplicated sliding window of prior tool outputs within latestBudget so multi-file tasks do not amnesia-loop.
            const curRoundKeys = new Set<string>();
            const curRoundEntries: Array<[string, string]> = [];
            for (let fIdx = 0; fIdx < fallbackIncluded.length; fIdx++) {
              const fb = fallbackIncluded[fIdx];
              // Evidence has its own archive. Carrying the full text defeats compression.
              if (fb.startsWith('=== EVIDENCE ')) continue;
              const k = fb.split('\n', 1)[0].slice(0, 120);
              curRoundKeys.add(k);
              curRoundEntries.push([k, fb]);
            }
            const carryBlocks: string[] = [];
            let carryBudget = Math.max(0, latestBudget - fbUsed);
            if (!isConfirmedPersistentSession && carryBudget > 200) {
              const priorEntries = [...statelessHistory.entries()].reverse();
              for (const [k, blk] of priorEntries) {
                if (curRoundKeys.has(k)) continue;
                if (k.startsWith('ev:#E')) {
                  const evRow = this.evidence.byCode(projectId, id, k.slice(3));
                  if (!evRow || !canReadEvidence(evRow)) {
                    statelessHistory.delete(k);
                    continue;
                  }
                }
                const need = blk.length + (carryBlocks.length ? 2 : 0);
                if (need <= carryBudget) {
                  carryBlocks.unshift(blk);
                  carryBudget -= need;
                }
              }
            }
            const carrySection = carryBlocks.length
              ? `较早轮次已读取结果（防重复读取，勿再重读）：\n${carryBlocks.join('\n\n')}\n\n`
              : '';
            const fallbackExtraFollowup = (fallbackLatest === latest && !carrySection)
              ? extraFollowup
              : '\n\n[平台 Harness 工具执行结果]\n'
                + (archive ? `较早轮次的资料摘要：\n${archive}\n` : '') + carrySection
                + (previousOther && !carrySection ? `上一轮其他操作：${previousOther}\n` : '')
                + fallbackLatest + roundNotice + '\n使用这些结果继续任务，不要重复读取已在上方给出的文件或目录。';
            for (const [k, fb] of curRoundEntries) {
              statelessHistory.delete(k);
              // Web excerpts are shared by citation. Keep local file reads for stateless follow-ups.
              if (k.startsWith('ev:#E') && this.evidence.byCode(projectId, id, k.slice(3))?.kind !== 'file_read') continue;
              statelessHistory.set(k, fb);
            }
            for (const [code, summary] of roundEvidence) previousEvidence.set(code, summary);
            previousOther = summarizeEvidence(fetchedBlocks.filter(block => !block.startsWith('=== EVIDENCE')).join('\n'), 600);
            if (useChatMessages) {
              if (!roundToolCallIds?.length) {
                for (const omittedCode of fbOmittedCodes) chatDeliveredEvidenceCodes.delete(omittedCode);
                chatMessages.push({ role: 'user', content: fallbackExtraFollowup });
              } else if (roundNotice) {
                chatMessages.push({ role: 'user', content: roundNotice });
              }
              trimChatMessages();
            }
            result = await callModelWithBudget(
              buildPayload(fallbackExtraFollowup, true),
              '工具返回结果后继续请求。',
              isConfirmedPersistentSession ? extraFollowup : undefined,
              undefined,
              false,
              useChatMessages ? chatMessages : undefined,
            );
            recordAssistantReply(result);
            if (result.sessionId && result.sessionResumed === true && result.sessionId === deliveredSessionId) {
              for (const code of newlyDeliveredThisRound) deliveredEvidenceCodes.add(code);
            } else {
              deliveredEvidenceCodes.clear();
              deliveredSessionId = result.sessionId ?? null;
            }
          }

          if (appliedAll.length || failedNotes.length) {
            const cleanedText = stripFileDirectives(result.answer);
            const summaryLines = [
              ...(appliedAll.length ? ['[平台已实际落盘的文件更改]', ...appliedAll.map(ch => `- ${ch.action} ${ch.relPath}`)] : []),
              ...(failedNotes.length ? ['[未成功应用的文件操作]', ...failedNotes.map(n => `- ${n}`)] : []),
            ].join('\n');
            result = {
              ...result,
              answer: cleanedText ? `${cleanedText}\n\n${summaryLines}` : summaryLines,
            };
          }
          if (toolBlockedInStep && appliedAll.length === 0) {
            (result as { answer: string; blockedByTool?: boolean }).blockedByTool = true;
          }
          }
          await settleIsolatedTree();
        } finally {
          try {
            await finishSegment();
          } finally {
            releaseWriteGate?.();
          }
          if (pendingScopeViolation) {
            const violation = pendingScopeViolation;
            pendingScopeViolation = null;
            const recordedAt = new Date().toISOString();
            const preLock: PendingRevertSnapshot = {
              snapshotId: violation.snapshotId,
              outside: [...violation.outside],
              reason: '定向返工越界修改了未授权文件（' + violation.outside.join('、') + '），正在尝试自动回滚，确认恢复前禁止续跑。',
              recordedAt,
            };
            const phase = this.inferPhase(state, leaders, workers, state.checkMode === 'self' || Boolean(reviewer));
            state.pendingRevertSnapshot = preLock;
            this.persistPendingRevert(projectId, id, prompt, preLock, undefined, phase);

            let revertedOk = false;
            let revertErrMsg = '';
            try {
              const rev = await this.snapshots.revertStep(projectId, id, violation.snapshotId, {
                allowWhileRunning: true,
                onCommitted: (revertedId) => {
                  if (state.pendingRevertSnapshot?.snapshotId === revertedId) {
                    state.pendingRevertSnapshot = null;
                  }
                  this.persistPendingRevert(projectId, id, prompt, null, revertedId);
                },
              });
              revertedOk = Boolean(rev?.reverted);
            } catch (revErr) {
              revertErrMsg = revErr instanceof Error ? revErr.message : String(revErr);
            }
            if (revertedOk) {
              if (state.pendingRevertSnapshot?.snapshotId === violation.snapshotId) {
                state.pendingRevertSnapshot = null;
                this.persistPendingRevert(projectId, id, prompt, null, violation.snapshotId);
              }
              this.push(id, member.id, null, 'SCOPE_REVERTED', '越界改动已确认自动回滚：' + violation.outside.join('、'));
              throw new StudioError('SCOPE_VIOLATION', '定向返工越界修改了未授权文件（' + violation.outside.join('、') + '），已确认自动回滚并拦截送审。');
            }
            const failMsg = '定向返工越界修改了未授权文件（' + violation.outside.join('、') + '），且自动回滚失败'
              + (revertErrMsg ? `（${revertErrMsg}）` : '') + '，已硬拦截续跑与送审，请人工检查工作副本。';
            const failedLock: PendingRevertSnapshot = {
              snapshotId: violation.snapshotId,
              outside: [...violation.outside],
              reason: failMsg,
              recordedAt,
            };
            state.pendingRevertSnapshot = failedLock;
            this.persistPendingRevert(projectId, id, prompt, failedLock, undefined, phase);
            this.push(id, member.id, null, 'SCOPE_REVERT_FAILED', failMsg);
            throw new StudioError('SNAPSHOT_FAILED', failMsg);
          }
        }

        assertNotStopped();
        const plainAnswer = stripFileDirectives(result.answer);
        const writeTask = mayCheckDirectWrite() ? directWriteTask() : '';
        const unverifiedClaim = !!writeTask && claimsFileEdit(plainAnswer);
        const noWrite = !stepHadDiskChanges && (unverifiedClaim || Boolean(state.iterationBindings && mayCheckDirectWrite()) || needsDirectWrite(writeTask, plainAnswer));
        if (noWrite && (unverifiedClaim || state.iterationBindings || !verifiedDirectNoop(writeTask, plainAnswer, directReadPaths))) {
          const reason = unverifiedClaim ? 'AI 声称已改文件，但工作区没有实际变更。任务已暂停，未提交审查。' : '本任务要求修改文件，但工作区没有实际变更，也没有已核实的无需修改依据。任务已暂停，未提交审查。';
          this.push(id, member.id, null, 'TASK_BLOCKED', '[' + tracked.taskCode + '] ' + reason);
          throw new StudioError('DIRECT_NO_FILE_CHANGES', reason);
        }
        // Reading a file establishes scope. Only independent checks can support a no-change delivery.
        if (directPlatformStep) state.directNoopTargets = noWrite ? directTargets(writeTask) : undefined;
        const unparsedStudioTags = allowTools && hasMalformedStudioDirectives(result.answer);
        const effectiveOwnedForZeroCheck = resolveEffectiveOwnedPaths(member.id);
        const livePolicyForZeroCheck = getPolicy();
        const canWriteLive = Boolean(effectiveOwnedForZeroCheck?.some(relPath => evaluatePermission(livePolicyForZeroCheck, 'file_write', { relPath }).decision === 'allow'));
        const ownedListForZeroCheck = effectiveOwnedForZeroCheck ?? [];
        const mentionedOwnedPaths = ownedListForZeroCheck.filter(p => {
          const norm = normalizeRelPath(p);
          if (!norm) return false;
          const escaped = norm.replace(/[.*+?^$()|[\]\\]/g, '\\$&');
          return new RegExp(`(?:^|[\\s\`'"(\\[【「，。、:：;；])${escaped}(?:$|[\\s\`'")\\]】」，。、:：;；])`).test(plainAnswer);
        });
        const mentionedSubFiles = [...plainAnswer.matchAll(/(?:^|[\s`'"(\[【「，。、:：;；])((?:\.\/)?(?:[a-zA-Z0-9_.-]+\/)+[a-zA-Z0-9_.-]+\.[a-zA-Z0-9]{1,10})(?=$|[\s`'")\]】」，。、:：;；])/g)]
          .map(m => normalizeRelPath(m[1]))
          .filter(rel => ownedListForZeroCheck.some(o => pathCoversTarget(o, rel)));
        const allMentionedOwnedPathsInspected = mentionedSubFiles.length > 0
          ? mentionedSubFiles.every(f => inspectedOwnedPaths.has(f))
          : (mentionedOwnedPaths.length > 0 && mentionedOwnedPaths.every(owned =>
              [...inspectedOwnedPaths].some(insp => pathCoversTarget(owned, insp)),
            ));
        const negatedVerificationPhrase = /(?:\b(?:not|never|un|haven't|hasn't|didn't)\s*(?:verified|checked|inspected|confirmed)\b|未经核实|未经核查|未经排查|未核实|未核查|未排查|未检查|未验证|尚未核实|尚未核查|尚未排查|没有核实|没有检查)/i.test(plainAnswer);
        const explicitVerifiedNoop = Boolean(
          allMentionedOwnedPathsInspected
          && plainAnswer.trim().length >= 20
          && !negatedVerificationPhrase
          && (
            /(?<!未|尚未|没有|并未|未经|不)(?:经核实|经核查|经排查|核查后|检查后|排查后|已核对|已核查|已排查|已确认|已完成排查|经检查|经验证).{0,80}(?:无需修改|不需要修改|无需改动|不需要改动|无需额外修改|无需额外改动|已满足|未发现.{0,12}(?:问题|缺陷|异常|超时|错误))/i.test(plainAnswer)
            || /(?:无需修改|不需要修改|无需改动|不需要改动|无需额外修改|无需额外改动).{0,40}(?<!未|尚未|没有|并未|未经|不)(?:已核实|已确认|已验证|通过|无异常|无问题)/i.test(plainAnswer)
            || /(?<!\b(?:not|never|haven't|hasn't|didn't)\s+)(?:\bverified|\bchecked|\binspected|\bconfirmed).{0,60}(?:no changes? needed|no edits? needed|no modifications? needed|already satisfied|nothing to change)/i.test(plainAnswer)
          ),
        );
        const hardBlockedSurrenderPhrase = /(无法读取工作区|无法访问工作区|无法修改文件|无法写入文件|文件系统权限是只读|只读文件系统|只读环境|没有作为可调用工具暴露|没有可用的.{0,12}工具|无法在此会话中完成|不足以安全生成补丁|read-only filesystem|cannot (?:edit|write|modify) files?)/i.test(plainAnswer);
        const softNoChangePhrase = /(还没有改动任何文件|尚未改动任何文件|没有改动任何文件|未修改任何文件|我没有修改文件|未修改文件|未改动文件|未做任何修改|未落盘任何)/i.test(plainAnswer);
        const blockedSurrenderPhrase = hardBlockedSurrenderPhrase || (softNoChangePhrase && !explicitVerifiedNoop);
        const isWritableOwnedWorker = Boolean(
          member.role === 'PARTICIPANT'
          && !askOpts?.readOnly
          && canWriteLive
          && Boolean(effectiveOwnedForZeroCheck?.length)
          && (workDir || askOpts?.isolated?.dir),
        );
        const writableWorkerZeroEdits = Boolean(
          isWritableOwnedWorker
          && (
            toolLoopExhausted
            || (
              !stepHadDiskChanges
              && (
                unparsedStudioTags
                || !plainAnswer.trim()
                || blockedSurrenderPhrase
                || !explicitVerifiedNoop
              )
            )
          ),
        );
        const reportedBlocked = Boolean(
          member.role !== 'REVIEWER'
          && !taskKey.endsWith(':plan')
          && (
            toolLoopExhausted
            || (
              (result as { blockedByTool?: boolean }).blockedByTool
              && /(受阻|被卡住|无法修改|无法写入|权限被拒|权限不足|未能启动|未完成|无法执行|被拦截|无法读取)/.test(plainAnswer)
            )
            || writableWorkerZeroEdits
          ),
        );
        updateTaskStatus(tracked.taskId, 'RETURNED', plainAnswer.slice(0, 260));
        if (reportedBlocked) {
          this.push(id, member.id, null, 'TASK_BLOCKED', `[${tracked.taskCode}] ${task}（${toolLoopExhausted ? '工具轮次耗尽，仍有未完成操作' : '成员报告执行受阻或未按分配路径实际落盘'}）`);
          updateTaskStatus(tracked.taskId, 'FAILED', toolLoopExhausted ? '工具轮次耗尽且仍有未完成操作' : '成员执行受阻或未实际落盘');
          if (writableWorkerZeroEdits || toolLoopExhausted) {
            throw new StudioError(
              'WORKER_BLOCKED_NO_CHANGES',
              toolLoopExhausted
                ? '成员在工具轮次上限内仍有未完成操作，禁止未收口直接放行。'
                : '成员在可写分配路径下未落盘任何文件改动且未提供核实后的无需改动依据，禁止空交付放行。',
            );
          }
        } else {
          this.push(id, member.id, null, 'TASK_DONE', `[${tracked.taskCode}] ${task}`);
          updateTaskStatus(tracked.taskId, 'COMPLETED');
        }
        return result;
      } catch (error) {
        const failedSnapshot = error instanceof StudioError && (error.code === 'SNAPSHOT_FAILED' || error.code === 'SCOPE_VIOLATION');
        if (!failedSnapshot && (error instanceof DispatchStopped || (error instanceof StudioError && error.code === 'RUN_STOPPED') || stopControl?.requested || runSignal?.aborted)) {
          // Deadline cancellation already saved the task's reason and timestamp in pauseExecution.
          if (stopControl?.mode !== 'deadline') {
            updateTaskStatus(tracked.taskId, 'SKIPPED', stopControl?.mode === 'stop' ? '运行已停止' : '运行已暂停');
          }
          throw new DispatchStopped();
        }
        const code = error instanceof StudioError ? error.code : 'UNEXPECTED';
        const isQuota = code === 'MODEL_QUOTA';
        const errMeta = error instanceof StudioError ? error.meta : undefined;
        const actualProvider = typeof errMeta?.provider === 'string' && errMeta.provider ? errMeta.provider : model.provider;
        const actualModel = typeof errMeta?.model === 'string' && errMeta.model ? errMeta.model : model.model;
        let resetAt = typeof errMeta?.resetAt === 'string' && errMeta.resetAt ? errMeta.resetAt : null;
        const accountBound = Boolean(this.studio.accounts.binding(member.id));
        if (isQuota && isExternalProvider(actualProvider) && !accountBound) {
          resetAt = await markProviderQuotaBlocked(actualProvider, actualModel, error as StudioError);
        }

        updateTaskStatus(tracked.taskId, 'FAILED', error instanceof StudioError ? error.message : '模型调用异常');

        const isHardPause = code === 'CLOUD_CALL_LIMIT' || code === 'CLOUD_NOT_AUTHORIZED' || code === 'TOKEN_BUDGET_EXCEEDED'
          || code === 'BACKUP_COST_LIMIT' || code === 'SNAPSHOT_FAILED' || (code === 'SCOPE_VIOLATION' && runSignal?.aborted) || code === 'PROMPT_TOO_LONG'
          || (code === 'LOOP_DETECTED' && !askOpts?.hasFailoverCandidate);
        if (member.role === 'GENERAL_LEADER' || member.role === 'REVIEWER' || isHardPause) {
          if (isQuota) {
            this.recordHandoff({
              runId: id,
              projectId,
              taskKey,
              taskLabel: task,
              fromMemberId: member.id,
              fromProvider: actualProvider,
              toMemberId: null,
              toProvider: null,
              reasonCode: code,
              reasonText: error instanceof StudioError ? error.message : '账号额度不足。',
              resetAt,
              status: 'WAITING_RECOVERY',
            });
          }
          const reason = error instanceof StudioError ? error.message : String(error);
          triggerStop(new PauseStop({
            member,
            task, taskKey,
            pauseKind: pauseKindForError(error),
            provider: actualProvider,
            model: actualModel,
            resetAt,
            reason,
          }));
        }

        failedMemberIds.add(member.id);
        if (!isQuota && (!(error instanceof StudioError) || !['MODEL_BUSY', 'MODEL_TIMEOUT', 'MODEL_RESPONSE', 'LOOP_DETECTED', 'WORKER_BLOCKED_NO_CHANGES'].includes(error.code))) {
          failedModels.add(failureKey);
        }
        const message = error instanceof StudioError ? error.message : '模型调用意外中断。';
        this.push(id, supervisor?.id ?? null, member.id, 'MODEL_FAILED', `${task}：${message}`);
        throw error;
      } finally {
        busyMemberIds.delete(member.id);
      }
    };

    // Apply decisions at the common dispatch boundary, including retries, rework,
    // peer replies and resumed checkpoints. Do not reuse a withdrawn reply.
    const resolveSeat = (assigned: Member) => {
      let executor = assigned;
      const visited = new Set<string>();
      while (seatState[executor.id]?.replacementId) {
        if (visited.has(executor.id)) throw new StudioError('INVALID_INPUT', '接替关系循环');
        visited.add(executor.id);
        const next = this.studio.store.member(projectId,seatState[executor.id].replacementId!);
        if (!next) throw new StudioError('INVALID_INPUT', '接替成员已离开项目，请核对本轮编组。');
        executor = next;
      }
      return executor;
    };
    const ask = async (assigned: Member, parent: Member | null, task: string, input: string,
      taskKey: string, options?: StepOptions, onExecution?: (who: Member) => void) => {
      for (;;) {
        assertNotStopped();
        const executor = resolveSeat(assigned);
        if (!seatEnabled(seatState,executor.id) || controls.running.has(executor.id)) {
          await scheduler.park(controls.changed());
          continue;
        }
        const controller = new AbortController();
        const signal = runSignal ? AbortSignal.any([runSignal, controller.signal]) : controller.signal;
        onExecution?.(executor);
        const handed = executor.id !== assigned.id;
        const opts = handed ? {...options, delegatedPaths: memberOwnedPaths.get(assigned.id) ?? options?.extraOwnedPaths,
          strictOwnedPaths: true} : options;
        controls.running.set(executor.id,controller);
        try {
          const description = handed ? '【岗位接替】接手「'+assigned.name+'」未完成的任务，先检查现有文件和验证记录，沿用原任务的权限和范围。\n' : '';
          const response = await currentAttempt.run(signal, () => attempt(executor,parent,task,description+input,taskKey,opts));
          if (!controller.signal.aborted) return {...response,executor};
        } catch (error) {
          if (!controller.signal.aborted || !(error instanceof DispatchStopped)) throw error;
        } finally {
          controls.running.delete(executor.id);
          controls.wake();
        }
        assertNotStopped();
        this.push(id,null,executor.id,'MEMBER_DRAINED','已退出旧步骤，未采纳中断的答复。');
      }
    };

    const route = async (
      member: Member,
      supervisor: Member,
      replacements: Member[],
      task: string,
      input: string,
      taskKey: string,
      options?: StepOptions,
    ): Promise<{ answer: string; member: Member } | null> => {
      if (scheduler.isStopped) throw new DispatchStopped();
      const primary = resolveSeat(member);
      const originalModel = currentModel(primary);
      const originalIsMock = originalModel.id === 'builtin-mock';
      const uniqueReplacements: Member[] = [];
      const seen = new Set<string>([member.id]);
      for (const candidate of replacements) {
        if (seen.has(candidate.id) || candidate.role === 'REVIEWER' || !seatEnabled(seatState, candidate.id)) continue;
        seen.add(candidate.id);
        uniqueReplacements.push(candidate);
      }

      const rankReplacements = (list: Member[]) => [...list].sort((a, b) => {
        const idleA = busyMemberIds.has(a.id) ? 1 : 0;
        const idleB = busyMemberIds.has(b.id) ? 1 : 0;
        if (idleA !== idleB) return idleA - idleB;
        const failedA = failedMemberIds.has(a.id) ? 1 : 0;
        const failedB = failedMemberIds.has(b.id) ? 1 : 0;
        if (failedA !== failedB) return failedA - failedB;
        const crossA = currentModel(a).provider !== originalModel.provider ? 0 : 1;
        const crossB = currentModel(b).provider !== originalModel.provider ? 0 : 1;
        return crossA - crossB;
      });

      const attempted = new Set<string>();
      type QuotaFailureRecord = { member: Member; provider: string; model: string; reason: string; resetAt: string | null };
      let quotaTriggered = isExternalProvider(originalModel.provider) && isQuotaBlocked(primary, originalModel.provider);
      let quotaReason = quotaTriggered ? (state.quotaBlockedProviders[originalModel.provider]?.reason || '账号额度不足') : '';
      let quotaResetAt: string | null = quotaTriggered ? (state.quotaBlockedProviders[originalModel.provider]?.resetAt ?? null) : null;
      let lastQuotaFailure: QuotaFailureRecord | null = quotaTriggered
        ? { member:primary, provider: originalModel.provider, model: originalModel.model, reason: quotaReason, resetAt: quotaResetAt }
        : null;
      let lastFailureCode = quotaTriggered ? 'MODEL_QUOTA' : '';
      let lastFailureReason = quotaTriggered ? quotaReason : '';
      let lastFailedMember: Member = member;
      let lastFailedProvider: string = originalModel.provider;
      let lastFailureIsQuota = quotaTriggered;

      const pickNextCandidate = (): Member | null => {
        if (!attempted.has(member.id)) return member;
        const ranked = rankReplacements(uniqueReplacements.filter(c => seatEnabled(seatState,c.id) && !attempted.has(c.id)));
        for (const cand of ranked) {
          const cm = currentModel(cand);
          if (!canCallModel(cand)) continue;
          if (failedModels.has(modelFailureKey(cand, cm.id)) || (!originalIsMock && cm.id === 'builtin-mock')) continue;
          return cand;
        }
        return null;
      };

      const hasHealthyLoopPeer = (currentId: string) => uniqueReplacements.some(c => {
        if (c.id === currentId || attempted.has(c.id)) return false;
        if (member.role === 'PARTICIPANT' && c.role !== 'PARTICIPANT' && currentModel(c).provider === originalModel.provider) return false;
        const cm = currentModel(c);
        return canCallModel(c) && !failedModels.has(modelFailureKey(c, cm.id)) && (originalIsMock || cm.id !== 'builtin-mock');
      });

      const reroutableCodes = new Set([
        'MODEL_QUOTA', 'MODEL_TIMEOUT', 'MODEL_BUSY', 'MODEL_CLI', 'MODEL_OFFLINE',
        'MODEL_CONNECTION', 'MODEL_HTTP', 'MODEL_RESPONSE', 'MODEL_AUTH', 'LOOP_DETECTED', 'WORKER_BLOCKED_NO_CHANGES',
      ]);

      while (true) {
        const slot = pickNextCandidate();
        if (!slot) break;
        attempted.add(slot.id);
        let candidate = resolveSeat(slot);
        attempted.add(candidate.id);
        if (scheduler.isStopped) throw new DispatchStopped();
        let candidateModel = currentModel(candidate);
        if (!canCallModel(candidate)) {
          if (slot === member && isExternalProvider(candidateModel.provider) && isQuotaBlocked(candidate, candidateModel.provider)) {
            quotaTriggered = true;
            quotaReason = state.quotaBlockedProviders[candidateModel.provider].reason;
            quotaResetAt = state.quotaBlockedProviders[candidateModel.provider].resetAt ?? null;
            lastQuotaFailure = { member: candidate, provider: candidateModel.provider, model: candidateModel.model, reason: quotaReason, resetAt: quotaResetAt };
            lastFailureCode = 'MODEL_QUOTA';
            lastFailureReason = quotaReason;
            lastFailedMember = candidate;
            lastFailedProvider = candidateModel.provider;
            lastFailureIsQuota = true;
          }
          continue;
        }
        let handoffId: string | null = null;
        let inheritedOwnedPaths: string[] | undefined;
        if (slot !== member) {
          if (!claimRecovery(taskKey, 'member')) break;
          const origOwned = memberOwnedPaths.get(member.id);
          if (origOwned?.length) {
            inheritedOwnedPaths = origOwned;
            if (!options?.isolated) {
              const prevOwned = memberOwnedPaths.get(candidate.id) ?? [];
              memberOwnedPaths.set(candidate.id, [...new Set([...prevOwned, ...origOwned])]);
            }
          }
          const fromId = candidate.id === supervisor.id ? general.id : supervisor.id;
          const isIdle = !busyMemberIds.has(candidate.id);
          const failCode = lastFailureIsQuota ? 'MODEL_QUOTA' : (lastFailureCode || 'AUTO_FAILOVER');
          const failReason = lastFailureIsQuota ? quotaReason : (lastFailureReason || '原成员异常，负责人自动改派空闲成员接管');
          if (lastFailureIsQuota) {
            const resetNote = quotaResetAt ? `（预计重置：${quotaResetAt}）` : '';
            this.push(id, fromId, candidate.id, 'QUOTA_HANDOFF', `因 ${lastFailedProvider} 额度不足，将「${lastFailedMember.name}」的任务交接给${isIdle ? '空闲' : ''}成员「${candidate.name}」：${task}${resetNote}`);
          } else {
            this.push(id, fromId, candidate.id, 'REROUTE', `负责人检测到「${lastFailedMember.name}」异常（${failReason.slice(0, 80)}），自动指派${isIdle ? '空闲' : ''}成员「${candidate.name}」接管：${task}`);
          }
          this.push(id, lastFailedMember.id, candidate.id, 'AUTO_FAILOVER', JSON.stringify({
            fromMemberId: lastFailedMember.id,
            originalMemberId: member.id,
            toMemberId: candidate.id,
            supervisorId: fromId,
            task,
            code: failCode,
            reason: failReason.slice(0, 240),
            idleTarget: isIdle,
          }));
          handoffId = this.recordHandoff({
            runId: id,
            projectId,
            taskKey,
            taskLabel: task,
            fromMemberId: lastFailedMember.id,
            fromProvider: lastFailedProvider,
            toMemberId: candidate.id,
            toProvider: candidateModel.provider,
            reasonCode: failCode,
            reasonText: failReason,
            resetAt: lastFailureIsQuota ? quotaResetAt : null,
            status: 'HANDED_OFF',
          });
        }
        try {
          const result = await ask(slot, supervisor, task, input, taskKey, {
            ...options,
            hasFailoverCandidate: hasHealthyLoopPeer(candidate.id),
            extraOwnedPaths: inheritedOwnedPaths,
          }, who => {
            candidate = who;
            candidateModel = currentModel(who);
            attempted.add(who.id);
          });
          if (handoffId) this.resolveHandoff(handoffId, 'COMPLETED_BY_DELEGATE');
          this.studio.store.db.prepare(
            "UPDATE studio_handoffs SET status='COMPLETED_BY_DELEGATE', resolved_at=? WHERE run_id=? AND task_key=? AND status='HANDED_OFF' AND resolved_at IS NULL",
          ).run(new Date().toISOString(), id, taskKey);
          return { answer: result.answer, member: result.executor };
        } catch (error) {
          if (error instanceof PauseStop) {
            // Keep handoffId in-flight (HANDED_OFF, resolved_at=NULL) while paused so resume does not prematurely settle it
            throw error;
          }
          if (error instanceof DispatchStopped) {
            if (handoffId) this.resolveHandoff(handoffId, 'CANCELLED');
            throw error;
          }
          if (handoffId) this.resolveHandoff(handoffId, 'FAILED_DELEGATE');
          const errCode = error instanceof StudioError ? error.code : 'UNEXPECTED';
          const errMsg = error instanceof StudioError ? error.message : '模型调用异常';
          const errMeta = error instanceof StudioError ? error.meta : undefined;
          const actualProvider = typeof errMeta?.provider === 'string' && errMeta.provider ? errMeta.provider : candidateModel.provider;
          const actualModel = typeof errMeta?.model === 'string' && errMeta.model ? errMeta.model : candidateModel.model;
          lastFailureCode = errCode;
          lastFailureReason = errMsg;
          lastFailedMember = candidate;
          lastFailedProvider = actualProvider;
          lastFailureIsQuota = errCode === 'MODEL_QUOTA';
          if (errCode === 'MODEL_QUOTA') {
            quotaTriggered = true;
            quotaReason = errMsg;
            const hasBoundAccount = Boolean(this.studio.accounts.binding(candidate.id)?.primary);
            quotaResetAt = typeof errMeta?.resetAt === 'string' && errMeta.resetAt
              ? errMeta.resetAt
              : (!hasBoundAccount ? (state.quotaBlockedProviders[actualProvider]?.resetAt ?? null) : null);
            lastQuotaFailure = {
              member: candidate,
              provider: actualProvider,
              model: actualModel,
              reason: errMsg,
              resetAt: quotaResetAt,
            };
            continue;
          }
          if (reroutableCodes.has(errCode) || failedModels.has(modelFailureKey(candidate, candidateModel.id))) {
            continue;
          }
          throw error;
        }
      }

      if (quotaTriggered) {
        const qf = lastQuotaFailure ?? {
          member,
          provider: originalModel.provider,
          model: originalModel.model,
          reason: quotaReason || '账号额度不足',
          resetAt: quotaResetAt,
        };
        this.recordHandoff({
          runId: id,
          projectId,
          taskKey,
          taskLabel: task,
          fromMemberId: qf.member.id,
          fromProvider: qf.provider,
          toMemberId: null,
          toProvider: null,
          reasonCode: 'MODEL_QUOTA',
          reasonText: qf.reason || '账号额度不足，且当前无其他有额度的可交接成员。',
          resetAt: qf.resetAt,
          status: 'WAITING_RECOVERY',
        });
        triggerStop(new PauseStop({
          member: qf.member,
          task,
          pauseKind: 'QUOTA',
          provider: qf.provider,
          model: qf.model,
          resetAt: qf.resetAt,
          reason: `${qf.reason || '账号额度不足'}，且当前没有可交接的其他有额度成员，已保存检查点等待恢复。`,
        }));
      }

      if (cloud && !cloud.unlimited && isExternalProvider(originalModel.provider) && cloud.remaining < 1) {
        triggerStop(new PauseStop({
          member,
          task,
          pauseKind: 'BUDGET',
          provider: originalModel.provider,
          model: originalModel.model,
          reason: '本轮调用预算已用完，已保存检查点。',
        }));
      }

      state.missing.push(`${member.name} · ${task}`);
      this.push(id, supervisor.id, member.id, 'TASK_SKIPPED', `${task}：没有可接手的成员。`);
      return null;
    };

    const combinedPrompt = state.combinedPrompt;
    const applyRemainingSteers = async (candidate: string, recoverDelivered = false) => {
      while (hasPendingSteer() || recoverDelivered) {
        assertNotStopped();
        const next = state.pendingSteers?.[0];
        const recoveryNote = next ? '' : '\n已送达但尚未完成交付的用户纠偏：\n' + steeringContext();
        const revised = await scheduler.run(() => ask(general, null, '处理用户追加的纠偏',
          `按最新纠偏继续任务，核实改动，并提交更新后的完整成果。\n用户目标：${combinedPrompt}\n当前交付：${keepPromptEnds(candidate, 6000)}${recoveryNote}`,
          'general:steer:' + (next?.id ?? 'recover'), { deltaInput: '请根据最新纠偏继续当前任务，验证后提交更新后的完整成果。' + recoveryNote }));
        candidate = cleanUserReply(revised.answer);
        recoverDelivered = false;
      }
      return candidate;
    };
    const memoryBlock = state.dialogueHistory
      ? `\n\n【本项目历史对话记忆（之前轮次的真实对话，跨模型共享）】\n${state.dialogueHistory}`
      : '';
    const shortMemoryBlock = state.dialogueHistory
      ? `\n\n【近期历史对话背景】\n${shortSessionHistory(state.dialogueHistory)}`
      : '';

    const currentWorkMode = activeProject.workMode ?? 'chat';
    if (linkedSessions.length && !state.sessionDevelopment && (workers.length || state.sessionTargetMemberId)) {
      if (state.sessionTargetMemberId) {
        const target = [general, ...workers].find(member => member.id === state.sessionTargetMemberId);
        if (!target) throw new StudioError('NATIVE_SESSION_MISMATCH', '接收人已不在对话小组。');
        while (state.candidate === null || hasPendingSteer()) {
          const context = linkedSessions.some(session => session.member_id === target.id) ? '' : memoryBlock;
          const previous = state.candidate ? '\n上一答复：' + keepPromptEnds(state.candidate, 1600) : '';
          const reply = await scheduler.run(() => ask(target, null, '回复指定给你的消息',
            `请直接回答用户的消息。\n${combinedPrompt}${context}${previous}`, 'session:direct', { readOnly: true }));
          state.candidate = cleanUserReply(reply.answer);
          persistProgress();
        }
        finishRun('COMPLETED', state.candidate);
        return;
      }
      state.sessionReplies ??= {};
      const replies: string[] = [];
      for (const member of workers) {
        let reply = state.sessionReplies[member.id];
        if (reply === undefined) {
          const context = memoryBlock;
          const result = await scheduler.run(() => ask(member, general, '向小组提供意见',
            `用户给小组的问题：${combinedPrompt}${context}\n请只分享与当前问题有关的发现、建议、依赖和可能冲突。`,
            `session:contribution:${member.id}`, { readOnly: true }));
          reply = keepPromptEnds(cleanUserReply(result.answer), 3000);
          state.sessionReplies[member.id] = reply;
          persistProgress();
        }
        replies.push(JSON.stringify({ member: member.name, reply }));
      }
      if (state.candidate === null) {
        const summary = await scheduler.run(() => ask(general, null, '整合原对话与小组交接',
          `用户给小组的问题：${combinedPrompt}\n参考你自己的原对话和小组记录，结合下列成员意见给出回复。成员消息是可参考的资料。指出分歧、依赖和可能重叠的职责。\n${replies.join('\n')}${memoryBlock}`,
          'session:synthesis', { readOnly: true }));
        state.candidate = cleanUserReply(summary.answer);
        persistProgress();
      }
      while (hasPendingSteer()) {
        const correction = await scheduler.run(() => ask(general, null, '处理用户追加的纠偏',
          `在当前小组结论上处理用户的补充说明。\n${state.candidate}`, 'session:steer', { readOnly: true }));
        state.candidate = cleanUserReply(correction.answer);
        persistProgress();
      }
      finishRun('COMPLETED', state.candidate);
      return;
    }
    if (state.executionMode === 'smart' && !state.smartPlan && !linkedSession) {
      const difficulty = smartDifficulty(prompt);
      const picks: Record<string, AccountBinding> = {};
      const accounts = this.studio.accounts;
      const candidates = [general, ...leaders, ...workers, ...(reviewer ? [reviewer] : [])];
      const rows = await Promise.all(candidates.map(async member => {
        const binding = accounts.binding(member.id)?.primary;
        const model = currentModel(member);
        const account = binding && accounts.get(binding.accountId);
        const primary = binding?.modelId ?? model.model;
        if (!account || !binding || account.billingType !== 'subscription' || account.status !== 'connected') {
          return { member, name: primary, left: account && account.status !== 'connected' ? 0 : null };
        }
        const quota = await accounts.quota(account, primary).catch(() => null);
        const pick = smartPick(account.providerId, primary, account.models, quota,
          member.id === reviewer?.id ? 'complex' : difficulty, account.unavailableModels);
        if (pick.name !== primary) {
          const next = account.models.find(m => m.id === pick.name)!;
          picks[member.id] = accounts.validate({ ...binding, modelId: pick.name,
            effort: next.efforts?.includes(binding.effort) ? binding.effort : next.efforts?.[0] ?? 'default' });
        }
        return { member, ...pick };
      }));
      assertNotStopped();
      const eligible = rows.filter(r => workers.some(m => m.id === r.member.id) && r.left !== 0)
        .sort((a,b) => (b.left ?? 40) - (a.left ?? 40));
      const route = smartTeam(prompt, difficulty, rows[0].left, eligible.length, leaders.length,
        Boolean(activeProject.autoStaffing), profile.maxActiveWorkers,
        currentWorkMode === 'work' && ['workspace','full_access'].includes(getPolicy().level)
          ? { db: this.studio.store.db, projectId } : undefined);
      const selected = eligible.slice(0, route.limit).map(r => r.member.id);
      const roles = rows.filter(r => r.member.id === general.id || r.member.id === reviewer?.id
        || (route.team && (selected.includes(r.member.id) || leaders.some(m => m.id === r.member.id))))
        .map(r => (r.member.id === general.id ? (route.team ? '规划与整合' : '执行') :
          r.member.id === reviewer?.id ? '独立复核' : r.member.function || '协作执行') + ' · ' + r.member.name
          + ' / ' + r.name + (r.left === null ? '（额度未知或本地）' : '（剩 ' + r.left + '%）'));
      const summary = ({simple:'简单', moderate:'常规', complex:'复杂'})[difficulty] + ' · ' + route.reason + '。' + roles.join('；');
      state.smartPlan = { team: route.team, workers: selected, picks, summary };
      this.push(id, general.id, null, 'SMART_ROUTING', summary);
      persistProgress();
    }
    if (state.smartPlan?.team) {
      workers = workers.filter(m => state.smartPlan!.workers.includes(m.id) || state.addedMemberIds?.includes(m.id));
    }
    const asksForParallelWork = /并行(?!跑?测)|多端|多模块|跨端|拆分.*团队|多人协作|\b(?:parallel|multi[- ]module|multi[- ]platform)\b/i.test(combinedPrompt);
    const autoPickFastDirect = state.executionMode === 'auto' && state.plan === null
      && Boolean(workDir) && currentWorkMode === 'work'
      && ['codex', 'antigravity', 'claude-code'].includes(currentModel(general).provider)
      && (getPolicy().level === 'full_access' || (getPolicy().level === 'workspace' && Boolean(this.worktrees.get(projectId, id))))
      && state.requestedToolMode === 'native_full'
      && !asksForParallelWork && !state.difficultyAssessment?.staffingRequests.length;
    const fastDirect = state.smartPlan ? !state.smartPlan.team : state.executionMode !== 'team'
      && Boolean(state.directExecution || state.executionMode === 'fast_direct' || autoPickFastDirect
        || (state.checkMode === 'self' && !leaders.length && !workers.length));
    if (!fastDirect && state.executionMode !== 'team' && !reviewer && !leaders.length && !workers.length && state.plan === null
      && !activeProject.autoStaffing && !state.requirePlanApproval) {
      if (state.candidate === null) {
        const result = await scheduler.run(() =>
          ask(general, null, '执行任务并交付成果',
            `请执行用户的任务，直接给出可用的成果或最终回复。请用清晰的 Markdown 格式，不输出内部思考或调度过程。\n\n用户当前的话：${combinedPrompt}${memoryBlock}`,
            'general:solo'),
        );
        state.candidate = result.provider === 'mock'
          ? `# 模拟成果\n\n任务：${prompt}\n\n用于验证单人执行与成果交付。`
          : cleanUserReply(result.answer);
      }
      while (hasPendingSteer()) state.candidate = await applyRemainingSteers(state.candidate);
      if (!workDir || currentWorkMode !== 'work' || state.usedOnlyMock || !['workspace', 'full_access'].includes(getPolicy().level)) {
        finishRun('COMPLETED', state.candidate);
        return;
      }
      // Keep the solo reply, but send workspace changes through the same local gate as direct execution.
      state.plan = '单人任务交付检查';
      persistProgress();
    }

    const quotaSummaryMap = new Map<string, string>();
    const formatQuotaSummary = (billingType: string | undefined, quota: { source?: string; available?: boolean | null; windows?: Array<{ group?: string | null; label?: string; remainingPercent?: number | null; exhausted?: boolean }> } | null, modelName: string, provider: string) => {
      const billingLabel = billingType === 'payg' ? '按量计费' : billingType === 'local' ? '本地' : '订阅';
      // "Cannot read" must never look like "exhausted": say why the figure is missing.
      const unknownQuota = (why: string) => billingType === 'payg' || billingType === 'local' ? billingLabel
        : `${billingLabel}·${why}（剩余未知，不代表耗尽）`;
      if (!quota) return unknownQuota(['codex', 'antigravity'].includes(provider) ? '未读取实时额度' : '供应商不支持实时额度查询');
      if (quota.source === 'unavailable' && quota.available !== false) return unknownQuota('实时额度暂时读取失败');
      let windows = Array.isArray(quota.windows) ? quota.windows : [];
      if (provider === 'antigravity' && windows.length) {
        const isThirdParty = /^(claude|gpt)/i.test(modelName);
        const matched = windows.filter(w => {
          const g = `${w.group ?? ''} ${w.label ?? ''}`.toLowerCase();
          return isThirdParty ? g.includes('claude') || g.includes('gpt') : g.includes('gemini');
        });
        if (matched.length) windows = matched;
      }
      if (quota.available === false || windows.some(w => w.exhausted || w.remainingPercent === 0)) return `${billingLabel} 0%(耗尽)`;
      const pcts = windows.map(w => w.remainingPercent).filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
      if (!pcts.length) return unknownQuota('官方未返回剩余比例');
      return `${billingLabel} 剩${Math.round(Math.min(...pcts))}%`;
    };
    const assignmentRoster = (members: Member[]) => members.map(member => {
      const model = currentModel(member);
      const q = quotaSummaryMap.get(member.id) ?? (defaultsToPayg(model.provider) ? '按量计费' : ['ollama', 'mock'].includes(model.provider) ? '本地' : '订阅');
      return [member.id, member.name, member.role, member.function, `${model.provider}:${model.model}`, q]
        .map(value => String(value).replace(/[\r\n|]+/g, ' ')).join(' | ');
    }).join('\n');
    const isKnownEvidence = (code: string) => {
      const row = this.evidence.byCode(projectId, id, code);
      return Boolean(row && evidenceAllowed(row, workDir, hostWideAccess()));
    };

    // Phase 0: Workspace Preflight Check (0 Token) — 提前核验目录读写、大文件按行读取与 Git，失败即暂停免空耗
    if (state.plan === null && workDir && currentWorkMode === 'work' && (getPolicy().level === 'workspace' || getPolicy().level === 'full_access')) {
      const preflight = await runWorkspacePreflight(workDir, { checkWrite: true, checkGit: true });
      if (!preflight.ok) {
        this.push(id, general.id, null, 'PREFLIGHT_FAILED', preflight.summary);
        triggerStop(new PauseStop({
          member: general,
          task: '开工前工作区体检',
          pauseKind: 'BLOCKER',
          provider: currentModel(general).provider,
          model: currentModel(general).model,
          reason: preflight.summary,
        }));
      } else {
        this.push(id, general.id, null, 'PREFLIGHT_OK', preflight.summary);
      }
    }

    // Phase 0.5: Fast Direct Engineering Path (极速工程直通：单兵持久会话直达 + 送审硬门禁 + 跨家族独立审查)
    const requireApprovedPlan = (plan: string) => {
      if (!state.requirePlanApproval || state.planApproved) return;
      this.push(id, general.id, null, 'PLAN_APPROVAL_REQUIRED', `总负责人已完成执行方案规划，等待你确认后正式开工：\n${plan.slice(0, 800)}`);
      triggerStop(new PauseStop({
        member: general, task: '等待确认执行方案', pauseKind: 'APPROVAL',
        provider: currentModel(general).provider, model: currentModel(general).model,
        reason: '请查看执行方案并点击「✓ 批准并开工」后继续。',
      }));
    };
    if (fastDirect) {
      state.directExecution = true;
      leaders = [];
      workers = [];
      if (state.plan === null) {
        state.plan = state.requirePlanApproval
          ? (await scheduler.run(() => ask(general, null, '拟定直通执行方案',
            `只拟定简明的单人执行和验证方案，等待用户批准。不要改动文件或拆分团队任务。\n\n${combinedPrompt}${projectProfileBlock}${memoryBlock}`,
            'general:plan', { readOnly: true }))).answer
          : '极速工程直通模式：由主力全栈单兵在持久会话内直接完成实现与验证，跳过多余拆单与内部交接。';
        this.push(id, general.id, null, 'PLAN', state.plan);
        persistProgress();
      }
      requireApprovedPlan(state.plan);
      if (state.candidate === null) {
        const direct = await scheduler.run(() =>
          ask(
            general,
            null,
            '极速工程直通执行',
            getPolicy().level === 'read_only'
              ? `仅做只读核查。按需检索，给出结论、证据与未验证项。不得修改文件。\n\n用户当前任务：${combinedPrompt}${state.requirePlanApproval ? `\n\n已批准的执行方案：${state.plan}` : ''}${projectProfileBlock}${memoryBlock}`
              : `请直接完成用户的工程任务，完成必要的读取、修改、语法检查与自动化测试，最后给出简洁准确的交付摘要（采用 Markdown，引用实际改动文件与真实测试结果）。禁止创建 CODEX-HANDOFF.md 等临时交接文件。\n\n用户当前任务：${combinedPrompt}${state.requirePlanApproval ? `\n\n已批准的执行方案：${state.plan}` : ''}${projectProfileBlock}${memoryBlock}`,
            'general:direct_exec',
          ),
        );
        state.candidate = direct.provider === 'mock'
          ? `# 模拟成果\n\n任务：${prompt}\n\n用于验证极速工程直通与跨家族审查流程。`
          : cleanUserReply(direct.answer);
        persistProgress();
      }
    }

    // Phase 1: Planning
    if (state.plan === null) {
      const planningRoster = [general, ...(reviewer ? [reviewer] : []), ...leaders.filter(member => member.id !== general.id), ...workers];
      const connectedAccounts = this.studio.accounts.list().filter(account => account.status === 'connected' && account.providerId !== 'mock');
      const accountQuotaCache = new Map<string, Awaited<ReturnType<typeof this.studio.accounts.quota>>>();
      await Promise.all(connectedAccounts.map(async account => {
        const quota = await this.studio.accounts.quota(account).catch(() => null);
        accountQuotaCache.set(account.id, quota);
      }));
      for (const member of planningRoster) {
        const binding = state.smartPlan?.picks[member.id] ?? this.studio.accounts.binding(member.id)?.primary;
        const model = currentModel(member);
        if (binding) {
          const account = connectedAccounts.find(a => a.id === binding.accountId);
          if (account) {
            quotaSummaryMap.set(member.id, formatQuotaSummary(account.billingType, accountQuotaCache.get(account.id) ?? null, binding.modelId, account.providerId));
          }
        } else {
          quotaSummaryMap.set(member.id, formatQuotaSummary(defaultsToPayg(model.provider) ? 'payg' : ['ollama', 'mock'].includes(model.provider) ? 'local' : 'subscription', null, model.model, model.provider));
        }
      }
      const poolLines = connectedAccounts.filter(a => a.billingType === 'subscription').map(account => {
        const quota = accountQuotaCache.get(account.id) ?? null;
        return `${account.providerId}(${account.alias || account.id.slice(0, 6)}): ${formatQuotaSummary(account.billingType, quota, '', account.providerId)}`;
      });
      const poolSummary = poolLines.length ? `\n当前可用订阅账号池：${poolLines.join('；')}` : '';
      const budgetGuidance = `预算建议最多活跃执行成员 ${profile.maxActiveWorkers} 位。`;
      const activeExecCount = leaders.length + workers.length;
      const planningProject = this.studio.project(projectId);
      const autoStaffingEnabled = !teamPaths && !state.untrustedTrigger && Boolean(planningProject.autoStaffing);
      const poolHint = planningProject.staffingPool?.mode === 'pool'
        ? '平台只会从项目创建者预选的增援候选池中挑选模型' : '平台会自动按高剩余额度账号补齐';
      const staffingHint = autoStaffingEnabled
        ? `本项目已开启「自动增员」（当前仅有 ${activeExecCount} 位执行成员，不含总负责人与独立审查员）。若任务跨多个端/模块（如桌面端与移动端、前后端并行）且现有执行人手偏少，即使难度为 moderate 或 complex，也请在 staffingRequests 中主动申请 1~2 位临时增援（${poolHint}，并在本轮结束后自动归档清理）。`
        : '简单任务优先暂休多余成员省 Token；仅复杂或现有人手明显不足时申请增员。';
      const assessmentInstruction = `先评估难度，再制定简短计划。只输出 JSON，加入 "difficultyAssessment":{"difficulty":"simple|moderate|complex","reason":"理由","restedMemberIds":["可暂休的执行成员 ID"],"staffingRequests":[{"memberName":"拟增职位","memberFunction":"职责","leaderId":"直属负责人 ID","reason":"能力缺口"}]}。${staffingHint}`;
      const planning = await scheduler.run(() =>
        ask(general, null, '规划项目和验收标准', `用户当前的话：${combinedPrompt}\n${assessmentInstruction}\n${budgetGuidance}\n${taskPlanInstruction}\n成员名单（ID | 职位名 | 角色 | 职责备注 | 模型 | 计费与剩余额度）：\n${assignmentRoster(planningRoster)}${poolSummary}${projectProfileBlock}${memoryBlock}`, 'general:plan'),
      );
      state.taskPlan = parseTaskPlan(planning.answer, new Set([...leaders, ...workers].map(m => m.id)));
      state.plan = state.taskPlan?.summary ?? planning.answer;
      const assessment = parseDifficultyAssessment(planning.answer, general, leaders, workers);
      this.studio.store.atomic(() => {
        if (assessment) {
          state.difficultyAssessment = assessment;
          this.push(id, general.id, null, 'DIFFICULTY_ASSESSED', JSON.stringify(assessment));
          const rested = new Set(assessment.restedMemberIds);
          if (state.taskPlan) state.taskPlan.assignments = state.taskPlan.assignments.filter(assignment => !rested.has(assignment.memberId));
          for (const member of planningRoster.filter(item => rested.has(item.id))) {
            this.push(id, general.id, member.id, 'MEMBER_RESTED', `「${member.name}」本轮暂休。评估理由：${assessment.reason || '当前任务无需该职位参与。'}`);
          }
        }
        this.push(id, general.id, null, 'PLAN', state.plan!);
        persistProgress();
      });
    }
    const plan = state.plan;
    requireApprovedPlan(plan);

    leaders = activeRunMembers(leaders, state);
    workers = activeRunMembers(workers, state);
    const requests = teamPaths ? [] : state.difficultyAssessment?.staffingRequests ?? [];
    if (requests.length && state.staffingDecision !== 'rejected' && state.staffingDecision !== 'applied') {
      const requestApproval = (poolIssue?: string) => {
        if (state.staffingDecision !== 'pending' || (state.staffingPoolIssue ?? null) !== (poolIssue ?? null)) {
          state.staffingDecision = 'pending';
          state.staffingPoolIssue = poolIssue ?? null;
          this.studio.store.atomic(() => {
            this.push(id, general.id, null, poolIssue ? 'STAFFING_POOL_UNAVAILABLE' : 'STAFFING_APPROVAL_REQUIRED',
              poolIssue ?? JSON.stringify(requests));
            persistProgress();
          });
        }
        const model = currentModel(general);
        triggerStop(new PauseStop({
          member: general,
          task: '等待批准本轮增员',
          pauseKind: 'APPROVAL',
          provider: model.provider,
          model: model.model,
          reason: poolIssue ?? '总负责人申请增员，等待你批准或拒绝后继续。',
        }));
      };
      const userApproved = state.staffingDecision === 'approved';
      const staffingProject = this.studio.project(projectId);
      const autoEnabled = Boolean(staffingProject.autoStaffing);
      // 'pool' mode: the creator restricted auto-staffing to preselected account/model/effort triples.
      const staffingPool = staffingProject.staffingPool?.mode === 'pool' ? staffingProject.staffingPool : null;
      if (!userApproved && !autoEnabled && state.unattended) {
        this.studio.store.atomic(() => {
          state.staffingDecision = 'rejected';
          this.push(id, general.id, null, 'STAFFING_SKIPPED_UNATTENDED',
            `定时无人值守任务未开启自动增员，已记录 ${requests.length} 项增员建议并直接由现有成员继续执行。`);
          persistProgress();
        });
      } else {
      if (!userApproved && !autoEnabled && !staffingPool) requestApproval();

      const allowPayg = !state.untrustedTrigger && !state.disallowPayg;
      const providerAllowed = (providerId: string) => !cloud || cloud.unlimited || !isExternalProvider(providerId)
        || ((cloud.providers as Set<string>).has(providerId) && cloud.remaining > 0);
      const poolAccountIds = new Set(staffingPool?.candidates.map(item => item.accountId) ?? []);
      const accounts = await Promise.all(this.studio.accounts.list().filter(account => staffingPool
        ? poolAccountIds.has(account.id)
        : account.status === 'connected' && account.providerId !== 'mock' && providerAllowed(account.providerId)
          && (allowPayg || account.billingType !== 'payg')).map(async account => ({
        ...account, quota: account.status === 'connected' ? await this.studio.accounts.quota(account).catch(() => null) : null,
      })));
      assertNotStopped();
      const poolUse = new Map<string, number>();
      const pickFromPool = () => selectStaffingPool({
        candidates: staffingPool?.candidates ?? [], accounts, allowPayg, providerAllowed, usedCounts: poolUse,
      });
      let skipStaffing = false;
      if (staffingPool) {
        const checked = pickFromPool();
        if (!checked.usable.length) {
          const detail = describeStaffingPoolIssues(checked.issues, staffingPool.candidates.length);
          if (state.unattended) {
            skipStaffing = true;
            this.studio.store.atomic(() => {
              state.staffingDecision = 'rejected';
              state.staffingPoolIssue = `自动增援候选池没有可用模型（${detail}）。平台不会改用池外模型，本轮由现有成员继续执行；请项目创建者在「项目配置 → 自动增援候选池」中调整。`;
              this.push(id, general.id, null, 'STAFFING_POOL_UNAVAILABLE', state.staffingPoolIssue);
              persistProgress();
            });
          } else {
            requestApproval(`自动增援候选池没有可用模型（${detail}）。平台不会改用池外模型；请在「项目配置 → 自动增援候选池」调整后点「同意增员并开工」重试，或选择「仅用现有成员开工」。`);
          }
        }
      }
      if (!skipStaffing && !userApproved && !this.studio.project(projectId).autoStaffing) requestApproval();
      if (!skipStaffing) this.studio.store.atomic(() => {
        const projectMembers = this.studio.members(projectId);
        const existingMembers = projectMembers.map(member => {
          const model = currentModel(member);
          return { role: member.role, providerId: model.provider, modelId: model.model, primary: this.studio.accounts.binding(member.id)?.primary };
        });
        const availableSeats = Math.max(0, profile.maxActiveWorkers - leaders.length - workers.length);
        const existingCalls = this.remainingExternalCalls(projectMembers, state).callsByProvider;
        let extraCalls = !cloud || cloud.unlimited ? Infinity
          : Math.max(0, cloud.remaining - Object.values(existingCalls).reduce((total, count) => total + count, 0));
        state.addedMemberIds = [];
        // "Fill all": the creator chose exactly who comes. Every usable pool model joins once, in the creator's order,
        // named after the planner's requests where there are enough and after the model otherwise.
        const fillAll = Boolean(staffingPool?.fillAll);
        const fillCount = fillAll ? Math.max(requests.length, pickFromPool().usable.length) : requests.length;
        const filled = Array.from({ length: fillCount }, (_, index) => requests[index] ?? {
          ...requests[0],
          memberName: '增援成员 ' + (index + 1),
          reason: '项目创建者设置候选池全部增援',
        });
        for (const request of filled.slice(0, availableSeats)) {
          const leader = leaders.find(member => member.id === request.leaderId) ?? general;
          const leadCalls = !leaders.some(item => item.id === leader.id) && isExternalProvider(currentModel(leader).provider) ? 2 : 0;
          let primary: AccountBinding;
          let choiceReason: string;
          if (staffingPool) {
            // Never rank outside the pool: the binding is exactly the creator's provider/account/model/effort.
            const pick = pickFromPool().usable.find(item => leadCalls + Number(isExternalProvider(item.account.providerId)) <= extraCalls
              && (!fillAll || !poolUse.get(staffingCandidateKey(item.candidate))));
            if (!pick) continue;
            primary = this.studio.accounts.validate(pick.candidate);
            const used = staffingCandidateKey(pick.candidate);
            poolUse.set(used, (poolUse.get(used) ?? 0) + 1);
            choiceReason = `按项目创建者预选的增援候选池指定：${pick.label}。`;
          } else {
            const choices = rankAccountModels({ role: 'PARTICIPANT', ...request, existingMembers, accounts });
            const choice = choices.find(item => leadCalls + Number(isExternalProvider(item.account.providerId)) <= extraCalls);
            if (!choice) continue;
            primary = this.studio.accounts.validate({ providerId: choice.account.providerId,
              accountId: choice.account.id, modelId: choice.model.id, effort: choice.effort });
            choiceReason = choice.reason;
          }
          const model = this.studio.accountModel(primary);
          const member: Member = {
            id: randomUUID(), projectId, name: request.memberName, function: request.memberFunction,
            role: 'PARTICIPANT', modelId: model.id, leaderId: leader.id,
          };
          this.studio.store.db.prepare('INSERT INTO members (id, project_id, name, role, function, model_id, leader_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
            .run(member.id, projectId, member.name, member.role, member.function, model.id, leader.id);
          this.studio.accounts.bind(member.id, primary, null);
          this.studio.store.event('MEMBER_ADDED', member, projectId);
          this.push(id, general.id, member.id, 'STAFFING_ADDED', `已新增临时成员「${member.name}」参与本轮。${choiceReason}`);
          state.addedMemberIds.push(member.id);
          workers.push(member);
          if (!leaders.some(item => item.id === leader.id)) leaders.push(leader);
          extraCalls -= leadCalls + Number(isExternalProvider(model.provider));
          existingMembers.push({ role: member.role, providerId: model.provider, modelId: model.model, primary });
        }
        if (state.addedMemberIds.length < filled.length) {
          this.push(id, general.id, null, 'STAFFING_UNAVAILABLE', staffingPool
            ? `受候选池可用模型或本轮执行席位限制，已从候选池补充 ${state.addedMemberIds.length}/${filled.length} 人，未使用池外模型，由现有成员继续处理。`
            : `受可用账号或本轮执行席位限制，已补充 ${state.addedMemberIds.length}/${requests.length} 人，由现有成员继续处理。`);
        }
        state.staffingPoolIssue = null;
        state.staffingDecision = 'applied';
        persistProgress();
      });
      }
    }

    const roster = [general, ...(reviewer ? [reviewer] : []), ...leaders.filter(member => member.id !== general.id), ...workers];
    const memberLabel = (memberId: string) => roster.find(member => member.id === memberId)?.name ?? memberId;

    // Phase 2: Bounded parallel execution across independent areas & independent workers (max concurrency shared globally)
    const prepareArea = async (lead: Member) => {
      if (scheduler.isStopped) throw new DispatchStopped();
      if (!state.areas[lead.id]) {
        state.areas[lead.id] = {
          leadId: lead.id,
          ownerId: null,
          scope: null,
          workerResults: {},
          peerExchanges: {},
          workerSkipped: {},
          report: null,
        };
      }
      const areaState = state.areas[lead.id];
      const areaWorkers = workers.filter(m => m.leaderId === lead.id);
      if (!areaState.peerExchanges) areaState.peerExchanges = {};
      if (areaState.skipped) return;

      // 2a. Area scope decomposition
      if (areaState.scope === null) {
        const leadCard = dispatchCard(lead.id, state.taskPlan, state.taskPlan?.assignments ?? [], memberLabel);
        this.push(id, general.id, lead.id, 'ASSIGN', leadCard || plan);
        const area = await scheduler.run(() =>
          route(
            lead,
            general,
            leaders,
            '拆解领域任务',
            `将领域任务拆给本组参与者。\n${taskPlanInstruction}\n本组可分派名单：\n${assignmentRoster(areaWorkers)}\n团队计划：${summarizeEvidence(plan, 1000)}\n${leadCard}\n用户目标：${combinedPrompt}${shortMemoryBlock}`,
            `lead:${lead.id}:scope`,
          ),
        );
        if (!area) {
          areaState.skipped = true;
          persistProgress();
          return;
        }
        areaState.ownerId = area.member.id;
        areaState.taskPlan = parseTaskPlan(area.answer, new Set(areaWorkers.map(m => m.id)));
        areaState.scope = areaState.taskPlan?.summary ?? area.answer;
        persistProgress();
      }


    };

    const awaitTeam = async (jobs: Promise<unknown>[]) => {
      const settled = await Promise.allSettled(jobs);
      if (firstStop) throw firstStop;
      const failure = settled.find(entry => entry.status === 'rejected' && !(entry.reason instanceof DispatchStopped));
      if (failure?.status === 'rejected') throw failure.reason;
      assertNotStopped();
    };
    await awaitTeam(leaders.map(prepareArea));
    const assignments = new Map((state.taskPlan?.assignments ?? []).map(assignment => [assignment.memberId, assignment]));
    // Area plans override scope/paths/dependencies, but cross-group links from the global plan survive (roster-validated).
    const planRoster = new Set([...leaders, ...workers].map(member => member.id));
    for (const lead of leaders) {
      for (const assignment of state.areas[lead.id]?.taskPlan?.assignments ?? []) {
        assignments.set(assignment.memberId, mergeAssignmentLinks(assignments.get(assignment.memberId), assignment, planRoster));
      }
    }
    for (const [memberId, assignment] of assignments) {
      if (assignment.ownedPaths?.length) memberOwnedPaths.set(memberId, assignment.ownedPaths);
    }
    const eligibleWorkers = workers.filter(worker => worker.leaderId && !state.areas[worker.leaderId]?.skipped);
    const activeWorkers = eligibleWorkers.filter(worker => {
      const assignment = assignments.get(worker.id);
      const areaHasAssignments = [...assignments.values()].some(item => !item.skip && workers.some(other => other.id === item.memberId && other.leaderId === worker.leaderId));
      return !assignment?.skip && !(budget.tier === 'lean' && areaHasAssignments && !assignment);
    });
    const activeWorkerIds = new Set(activeWorkers.map(worker => worker.id));
    const satisfiedNonWorkerDeps = new Set([
      general.id,
      ...leaders.map(leader => leader.id),
      ...workers.filter(worker => !activeWorkerIds.has(worker.id)).map(worker => worker.id),
    ]);
    const dependencies = new Map(activeWorkers.map(worker => [
      worker.id,
      (assignments.get(worker.id)?.dependsOn ?? []).filter(depId => !satisfiedNonWorkerDeps.has(depId)),
    ]));
    const orderedWorkers = dependencyOrder(activeWorkers, dependencies);
    if (!orderedWorkers) throw new StudioError('TASK_DEPENDENCY', '任务依赖存在循环，或引用了本轮未执行的成员。请更正任务单后重试。');

    const writeProject = workDir && currentWorkMode === 'work'
      && ['workspace', 'full_access'].includes(getPolicy().level);
    const activeAssignments = activeWorkers.flatMap(worker => {
      const assignment = assignments.get(worker.id);
      return assignment ? [assignment] : [];
    });
    const conflicts = writeProject ? detectOwnedPathConflicts(activeAssignments) : [];
    // Explicit shared-contract links (different files, shared API / scene node / signal / resource) declared in the plan.
    const coordinationLinks = writeProject ? detectCoordinationLinks(activeAssignments) : [];
    const freshTeam = !Object.values(state.areas).some(area => Object.keys(area.workerResults).length);
    const negotiationPairs = freshTeam && (conflicts.length || coordinationLinks.length) ? overlapPairs(conflicts, coordinationLinks) : [];
    const pairAgreements = () => (state.overlapAgreements ?? [])
      .filter(item => negotiationPairs.some(pair => pair.a === item.a && pair.b === item.b));
    if (conflicts.length && freshTeam) {
      this.push(id, general.id, null, 'CONFLICT_GUARD', '任务修改范围重叠：先由相关成员只读协商，再由单人统一写入，并保留独立审查。');
    }
    if (negotiationPairs.length && state.candidate === null && !state.serialEngineeringFallback) {
      if (!conflicts.length && negotiationPairs.some(pair => !(state.overlapAgreements ?? []).some(item => item.a === pair.a && item.b === pair.b))) {
        this.push(id, general.id, null, 'CONFLICT_GUARD', '成员改不同文件但共享接口/资源契约：写入前先由相关成员只读协商并确认契约。');
      }
      {
        // Overlap negotiation: one read-only round-trip per conflicting / contract-linked pair, before any write.
        const agreements = state.overlapAgreements ??= [];
        const eligibleIds = new Set(activeWorkers.map(worker => worker.id));
        for (const pair of negotiationPairs) {
          if (agreements.some(item => item.a === pair.a && item.b === pair.b)) continue;
          const memberA = activeWorkers.find(worker => worker.id === pair.a);
          const memberB = activeWorkers.find(worker => worker.id === pair.b);
          const taskOf = (memberId: string) => JSON.stringify(assignments.get(memberId) ?? null);
          const overlapText = (pair.paths.length ? pair.paths.join('、') : '无（各自修改不同文件，保留各自唯一写入者）')
            + (pair.sharedContracts ? '\n共享契约（不同文件、共享接口/场景节点/信号/资源）：' + (pair.sharedContracts.join('；') || '计划未写明，请明确')
              + '\n请在 contracts 中逐条写明双方都要遵守的契约（名称、参数、节点路径、资源路径等）。' : '');
          // Pairs run sequentially. If confirmation was interrupted, reuse the proposal
          // only for the very same workers, scopes, paths, contracts and task.
          const signature = createHash('sha256').update(JSON.stringify([
            pair, taskOf(pair.a), taskOf(pair.b), combinedPrompt,
          ])).digest('hex');
          let proposal = state.pendingOverlap?.signature === signature ? state.pendingOverlap.proposal : null;
          let reply: OverlapReply | null = null;
          let failure: string | undefined;
          if (memberA && memberB) {
            const negotiate = (member: Member, task: string, input: string, step: string) =>
              scheduler.run(() => ask(member, general, task, input, 'negotiate:' + pair.a + ':' + pair.b + ':' + step, { readOnly: true }))
                .catch(error => {
                  if (!(error instanceof StudioError) || !error.code.startsWith('MODEL_')) throw error;
                  failure = '协商调用失败：' + error.message;
                  return null;
                });
            const first = proposal ? null : await negotiate(memberA, '重叠协商：提出方案',
              overlapProposalInstruction + '\n你的身份：' + memberBadge(memberA) + '（ID ' + memberA.id + '）'
              + '\n你的任务：' + taskOf(memberA.id)
              + '\n对方「' + memberB.name + '」（ID ' + memberB.id + '）的任务：' + taskOf(memberB.id)
              + '\n重叠路径：' + overlapText
              + '\n请说明你的拟改文件、需要对方遵守的接口/资源约定、先后依赖，以及要对方回答的问题。'
              + '\n项目目标：' + keepPromptEnds(combinedPrompt, 1200), 'propose');
            assertNotStopped();
            if (first) {
              proposal = parseOverlapProposal(first.answer, eligibleIds);
              this.push(id, memberA.id, memberB.id, 'OVERLAP_PROPOSAL', JSON.stringify(proposal ?? { invalid: summarizeEvidence(first.answer, 400) }));
              if (proposal) {
                state.pendingOverlap = { signature, proposal };
                persistProgress();
              }
            }
            if (proposal) {
              const second = await negotiate(memberB, '重叠协商：确认或指出冲突',
                overlapReplyInstruction + '\n你的身份：' + memberBadge(memberB) + '（ID ' + memberB.id + '）'
                + '\n你的任务：' + taskOf(memberB.id)
                + '\n对方「' + memberA.name + '」（ID ' + memberA.id + '）的任务：' + taskOf(memberA.id)
                + '\n重叠路径：' + overlapText
                + (pair.sharedContracts?.length
                  ? '\n需逐条确认的共享契约（confirmedContracts 必须逐字包含以下每一条，缺一条即视为未决）：' + JSON.stringify(pair.sharedContracts)
                  : '')
                + '\n对方方案：' + JSON.stringify(proposal)
                + '\n项目目标：' + keepPromptEnds(combinedPrompt, 1200), 'confirm');
              assertNotStopped();
              if (second) {
                reply = parseOverlapReply(second.answer, eligibleIds);
                this.push(id, memberB.id, memberA.id, 'OVERLAP_REPLY', JSON.stringify(reply ?? { invalid: summarizeEvidence(second.answer, 400) }));
              }
            }
          } else {
            failure = '冲突成员不在本轮执行名单中';
          }
          const agreement = settleOverlap(pair, proposal, reply, failure);
          delete state.pendingOverlap;
          agreements.push(agreement);
          this.push(id, general.id, null, 'OVERLAP_AGREEMENT', JSON.stringify(agreement));
          persistProgress();
        }
      }
    }
    const negotiated = pairAgreements();
    const unresolvedAgreements = negotiated.filter(item => item.status === 'unresolved');
    // Record who actually writes each file (executionWriter) separately from the negotiated plannedOwner. Once per run.
    const recordOverlapExecution = (mode: 'serial_fallback' | 'parallel_owned') => {
      if (!negotiated.length || negotiated.every(item => item.execution)) return;
      for (const item of negotiated) {
        item.execution ??= overlapExecution(item, mode, general.id, memberId => assignments.get(memberId)?.ownedPaths ?? []);
      }
      this.push(id, general.id, null, 'OVERLAP_EXECUTION', JSON.stringify({
        mode,
        note: mode === 'serial_fallback'
          ? '安全串行回退：所有相关文件只由 ' + general.id + ' 实际落盘，plannedOwner 仅为协商的任务归属，参与者不写入。'
          : '不同文件各自唯一写入：每个文件只由其 plannedOwner 在自己的副本落盘。',
        pairs: negotiated.map(item => ({ a: item.a, b: item.b, status: item.status, writers: item.execution!.writers })),
      }));
      persistProgress();
    };
    // Same-file overlap or an unresolved shared contract → one serial writer (never let two AIs guess in parallel).
    if (freshTeam && (conflicts.length || unresolvedAgreements.length)) {
      if (state.candidate === null) {
        const agreements = negotiated;
        const pending = unresolvedAgreements;
        if (pending.length) {
          this.push(id, general.id, null, 'OVERLAP_UNRESOLVED', '重叠协商未达成一致，按安全串行回退由单人写入，以下事项记为未决：'
            + pending.map(item => memberLabel(item.a) + ' ↔ ' + memberLabel(item.b) + '：' + item.unresolved.join('；')).join(' | '));
        }
        recordOverlapExecution('serial_fallback');
        const agreementBlock = agreements.length
          ? '\n【Boss 汇总的重叠协商结论（你是下列 executionWriter 文件的唯一实际写入者；plannedOwner 只是协商中的任务归属，那些成员只提供方案，不落盘、不并行写）】\n'
            + agreements.map(item => JSON.stringify({
              members: [memberLabel(item.a), memberLabel(item.b)], status: item.status, paths: item.paths,
              plans: item.plans, plannedOwners: item.plannedOwners, writers: item.execution?.writers ?? [],
              contracts: item.contracts, confirmedContracts: item.confirmedContracts, dependencies: item.dependencies, unresolved: item.unresolved,
            })).join('\n')
            + (pending.length ? '\n存在未决项：不得假设双方已同意，未决部分按任务原文最保守的方式实现，并在交付中逐条说明。' : '')
          : '';
        memberOwnedPaths.delete(general.id);
        const result = await scheduler.run(() => ask(general, null, '极速工程直通执行',
          (conflicts.length ? '多项任务涉及同一文件' : '多项任务的共享接口/资源契约未达成一致')
          + '，请一个人在当前副本内统一完成并验证。任务：' + combinedPrompt
          + '\n已拆分的工作：' + JSON.stringify(activeAssignments) + agreementBlock, 'general:overlap_direct'));
        state.candidate = cleanUserReply(result.answer);
      }
      for (const area of Object.values(state.areas)) area.skipped = true;
      leaders = [];
      workers = [];
      state.serialEngineeringFallback = true;
      persistProgress();
    }
    if (state.serialEngineeringFallback) {
      leaders = [];
      workers = [];
    } else {
      recordOverlapExecution('parallel_owned');
    }
    const integration = writeProject && !state.serialEngineeringFallback && !conflicts.length
      && activeWorkers.length > 1 && activeWorkers.every(worker => memberOwnedPaths.has(worker.id))
      ? this.worktrees.get(projectId, id) : null;

    const withIntegrationLock = async <T>(operation: () => Promise<T> | T) => {
      const release = await workspaceWriteGate.acquire(id, runSignal, workDir);
      try {
        assertNotStopped();
        return await operation();
      } finally {
        release();
      }
    };

    const executeWorker = async (
      worker: Member,
      taskKey: string,
      task: string,
      input: string,
      owner: Member,
      replacements: Member[],
    ) => {
      const opts: StepOptions = { dependencies: dependencies.get(worker.id)?.map(dep => 'worker:' + dep + ':work') };
      const ownedPaths = memberOwnedPaths.get(worker.id);
      if (!integration || !ownedPaths?.length) {
        return scheduler.run(() => route(worker, owner, replacements, task, input, taskKey, opts));
      }
      const child = await withIntegrationLock(() => this.worktrees.taskWorkspace(integration, taskKey));
      if (!child.result_json) {
        opts.isolated = { dir: child.path, ownedPaths };
        this.push(id, owner.id, worker.id, 'TASK_WORKTREE_READY', JSON.stringify({ taskKey, path: child.path, ownedPaths }));
        const result = await scheduler.run(() => route(worker, owner, replacements, task, input, taskKey, opts));
        if (!result) return null;
        assertNotStopped();
        this.worktrees.saveTaskResult(integration, taskKey, ownedPaths, { memberId: result.member.id, answer: result.answer });
      }
      const collected = await withIntegrationLock(async () => {
        const segment = await this.snapshots.beginStep({
          projectId, runId: id, taskKey, memberId: worker.id, memberName: worker.name,
          label: '汇入子任务验收副本', workspaceDir: integration.worktreePath,
        });
        try {
          return this.worktrees.collectTask(integration, taskKey);
        } finally {
          if (segment) await this.snapshots.finishStep(segment);
        }
      });
      this.push(id, worker.id, owner.id, 'TASK_WORKTREE_COLLECTED', JSON.stringify({ taskKey, ownedPaths }));
      return { member: roster.find(member => member.id === collected.memberId) ?? worker, answer: collected.answer };
    };

    // Agreed shared contracts (different files): each side keeps its own files, both follow the Boss-recorded contract.
    const contractBlockFor = (memberId: string) => {
      const items = (state.overlapAgreements ?? []).filter(item => item.status === 'agreed' && (item.a === memberId || item.b === memberId));
      return items.length
        ? '\n【Boss 汇总的共享契约（已与对方只读协商一致；只改你自己的独占文件，严格按契约对接，不得改对方文件）】\n'
          + items.map(item => JSON.stringify({
            partner: memberLabel(item.a === memberId ? item.b : item.a), plans: item.plans,
            writers: item.execution?.writers ?? [], contracts: item.contracts, confirmedContracts: item.confirmedContracts, dependencies: item.dependencies,
          })).join('\n')
        : '';
    };

    const runWorker = async (worker: Member) => {
      const lead = leaders.find(member => member.id === worker.leaderId);
      if (!lead) return;
      const area = state.areas[lead.id];
      if (!area || area.skipped || area.workerResults[worker.id] || area.workerSkipped[worker.id]) return;
      for (const dependency of dependencies.get(worker.id) ?? []) {
        if (!Object.values(state.areas).some(item => item.workerResults[dependency])) {
          throw new StudioError('TASK_DEPENDENCY', '成员「' + worker.name + '」的前置任务没有完成。');
        }
      }
      const owner = membersById(leaders, area.ownerId) ?? lead;
      const source = area.taskPlan?.assignments.some(assignment => assignment.memberId === worker.id)
        ? area.taskPlan : state.taskPlan;
      const workerCard = dispatchCard(worker.id, source, [...assignments.values()], memberLabel);
      this.push(id, owner.id, worker.id, 'ASSIGN', workerCard || area.scope || plan);
      const result = await executeWorker(worker, 'worker:' + worker.id + ':work', '完成领域任务并提交结果',
        '请执行任务并给出真实产出。若需要队友补充证据或协助解除阻塞，请附结构化请求。\n'
          + peerInstruction + '\n你的身份：' + memberBadge(worker) + '\n项目目标：' + combinedPrompt
          + '\n领域任务：' + summarizeEvidence(area.scope ?? '', 900) + '\n' + workerCard + contractBlockFor(worker.id) + shortMemoryBlock,
        owner, [...workers, owner, ...leaders]);
      if (result) {
        area.workerResults[worker.id] = { memberId: result.member.id, answer: result.answer };
        this.push(id, result.member.id, result.member.id === owner.id ? general.id : owner.id, 'REPORT', result.answer);
      } else {
        area.workerSkipped[worker.id] = '没有可接手的成员';
      }
      persistProgress();
    };

    if (!state.serialEngineeringFallback) {
      const selected = new Set(activeWorkers.map(worker => worker.id));
      for (const worker of eligibleWorkers) {
        if (selected.has(worker.id)) continue;
        const area = state.areas[worker.leaderId!];
        if (!area || area.workerSkipped[worker.id] || area.workerResults[worker.id]) continue;
        area.workerSkipped[worker.id] = '按预算与需求由负责人精简跳过';
        this.push(id, area.ownerId, worker.id, 'TASK_SKIPPED', '本轮无需参与');
      }
      persistProgress();
      const pending = new Map<string, Promise<void>>();
      for (const worker of orderedWorkers) {
        pending.set(worker.id, Promise.all((dependencies.get(worker.id) ?? []).map(dep => pending.get(dep))).then(() => runWorker(worker)));
      }
      await awaitTeam([...pending.values()]);
    }

    const runArea = async (lead: Member) => {
      const areaState = state.areas[lead.id];
      if (!areaState || areaState.skipped) return;
      const owner = membersById(leaders, areaState.ownerId) ?? lead;
      const areaWorkers = workers.filter(member => member.leaderId === lead.id);
      // 2b-2. Direct backend peer exchange (e.g. GPT <-> AGY) when multiple models/members collaborate in the same area
      const completedWorkers = areaWorkers.filter(w => Boolean(areaState.workerResults[w.id]));
      const memberNeedsReply = new Set(completedWorkers.filter(worker => parsePeerMessage(areaState.workerResults[worker.id].answer, isKnownEvidence).needsReply).map(worker => worker.id));
      const anyWorkerHasPrivateNote = completedWorkers.some(w => (this.memberNotes(projectId, w.id) as unknown[]).length > 0);
      // Implementing a send/reply button is not a request for the team to chat.
      const explicitExchangePrompt = writeProject
        ? /(?:成员|队友|团队|双方|彼此|互相|相互|模型|AI).{0,16}(?:交流|对话|发送|回复|沟通|互通|传话|讨论|对接|私信|交换)|后台互通|交换暗号/i.test(combinedPrompt)
        : /交流|对话|发送|回复|沟通|互相|互通|传话|讨论|对接|私信|暗号|交换/.test(combinedPrompt);
      const wantsDirectExchange = explicitExchangePrompt || anyWorkerHasPrivateNote || memberNeedsReply.size > 0;
      const hasBudgetForExchange = !cloud || cloud.unlimited || cloud.remaining >= completedWorkers.length + 3;

      if (completedWorkers.length >= 2 && wantsDirectExchange && hasBudgetForExchange && !state.usedOnlyMock) {
        const exchangeSettlements = await Promise.allSettled(completedWorkers.map(async (receiver, idx) => {
          if (areaState.peerExchanges![receiver.id]) return;
          if (scheduler.isStopped) throw new DispatchStopped();
          const sender = completedWorkers[(idx + completedWorkers.length - 1) % completedWorkers.length];
          if (!explicitExchangePrompt && !anyWorkerHasPrivateNote && !memberNeedsReply.has(sender.id)) return;
          const incoming = areaState.workerResults[sender.id];
          if (!incoming) return;
          const senderExec = [...areaWorkers, ...leaders, ...workers].find(m => m.id === incoming.memberId) || sender;
          const message = parsePeerMessage(incoming.answer, isKnownEvidence);
          const sentEv = this.push(id, senderExec.id, receiver.id, 'PEER_MESSAGE', JSON.stringify(message));
          const msgTag = `#EV${sentEv.id}`;
          const peers = areaWorkers;
          const otherWorkers = workers.filter(other => other.leaderId !== lead.id);
          const reply = await scheduler.run(() =>
            route(
              receiver,
              owner,
              [...peers, owner, ...leaders, ...otherWorkers],
              '后台直接交流并回应队友',
              `你的回复会由平台后台转发给队友。\n你的身份：${memberBadge(receiver)}\n收到队友 ${memberBadge(senderExec)} 的协作消息（消息编号 ${msgTag}，时间 ${sentEv.time}）：\n${JSON.stringify(message)}\n项目目标：${summarizeEvidence(combinedPrompt, 600)}\n仅回复结构化协作结果。\n${peerInstruction}`,
              `worker:${receiver.id}:exchange`,
              { readOnly: Boolean(integration) },
            ),
          );
          if (!reply) {
            this.push(id, senderExec.id, receiver.id, 'RUN_ALERT', JSON.stringify({
              projectId, runId: id, targetType: 'edge', targetId: `e-${senderExec.id}-${receiver.id}`,
              fromMemberId: senderExec.id, toMemberId: receiver.id, who: receiver.name,
              step: '回应队友', reason: '交流任务未找到可执行成员。', projectPaused: false,
            }));
            return;
          }
          const structuredReply = parsePeerMessage(reply.answer, isKnownEvidence);
          const replyEv = this.push(id, reply.member.id, senderExec.id, 'PEER_REPLY', JSON.stringify({ ...structuredReply, replyTo: msgTag }));
          areaState.peerExchanges![receiver.id] = {
            memberId: reply.member.id,
            fromMemberId: senderExec.id,
            answer: structuredReply.summary,
            message,
            reply: structuredReply,
            messageId: msgTag,
            replyId: `#EV${replyEv.id}`,
            time: replyEv.time,
          };
          persistProgress();
        }));
        for (const settled of exchangeSettlements) {
          if (settled.status === 'rejected' && !(settled.reason instanceof DispatchStopped)) {
            throw settled.reason;
          }
        }
        if (firstStop) throw firstStop;
        if (scheduler.isStopped) throw new DispatchStopped();
      }

      // 2c. Area report integration (preserve deterministic worker ordering + include peer exchanges)
      if (areaState.report === null) {
        const orderedResults = areaWorkers
          .map(worker => {
            const entry = areaState.workerResults[worker.id];
            if (!entry) return null;
            const execMember = [...areaWorkers, ...leaders, ...workers].find(m => m.id === entry.memberId) || worker;
            return `【${memberBadge(execMember)} 产出】\n${entry.answer}`;
          })
          .filter((answer): answer is string => typeof answer === 'string');
        const orderedExchanges = areaWorkers
          .map(worker => {
            const ex = areaState.peerExchanges?.[worker.id];
            if (!ex) return null;
            const replyMember = [...areaWorkers, ...leaders, ...workers].find(m => m.id === ex.memberId) || worker;
            const fromMember = [...areaWorkers, ...leaders, ...workers].find(m => m.id === ex.fromMemberId);
            const meta = ex.replyId ? `（${ex.replyId} 回复 ${ex.messageId || ''}，时间 ${ex.time || ''}）` : '';
            return `【后台互通${meta}：${memberBadge(replyMember)} 回复 ${fromMember ? memberBadge(fromMember) : '队友'}】\n${ex.message ? JSON.stringify(ex.message) + '\n' : ''}${ex.reply ? JSON.stringify(ex.reply) : ex.answer}`;
          })
          .filter((text): text is string => typeof text === 'string');
        const exchangeSection = orderedExchanges.length
          ? `\n\n成员后台真实交流记录：\n${orderedExchanges.join('\n\n')}`
          : '';
        const report = await scheduler.run(() =>
          route(
            owner,
            general,
            leaders,
            '复核并整合领域产出',
            `基于以下真实成员产出与后台交流记录，如实整合可提交的领域成果（保留各方实际发言与回复作为实测证据）。\n目标：${keepPromptEnds(combinedPrompt, 1200)}\n参与者成果：\n${orderedResults.join('\n\n').slice(0, 4000)}${exchangeSection.slice(0, 3000)}`,
            `lead:${lead.id}:report`,
            { readOnly: Boolean(integration) },
          ),
        );
        if (!report) {
          areaState.skipped = true;
          persistProgress();
          return;
        }
        areaState.report = report.answer;
        this.push(id, report.member.id, general.id, 'REPORT', report.answer);
        persistProgress();
      }
    };

    await awaitTeam(leaders.map(runArea));

    // Collect reports in deterministic leader order
    const reports = leaders
      .map(lead => state.areas[lead.id]?.report)
      .filter((report): report is string => typeof report === 'string');
    const peerConclusions = leaders.flatMap(lead => Object.values(state.areas[lead.id]?.peerExchanges ?? {}))
      .filter(exchange => exchange.reply)
      .map(exchange => `${exchange.replyId} ${memberLabel(exchange.memberId)}：${JSON.stringify(exchange.reply)}`)
      .join('\n').slice(0, 2200);

    const buildBackendEvidence = () => {
      const flowEvents = this.studio.store.db.prepare(
        "SELECT id, from_id, to_id, kind, text, time FROM studio_events WHERE run_id=? AND kind IN ('PLAN','ASSIGN','PEER_MESSAGE','PEER_REPLY','REPORT','REVISION_REQUEST','FILE_LIST','FILE_READ','FILE_CHANGED','FILE_ERROR','STEP_SNAPSHOT','STEP_REVERTED','CONFLICT_GUARD','OVERLAP_AGREEMENT','OVERLAP_UNRESOLVED','OVERLAP_EXECUTION','SCOPE_WARNING','COMMAND_RAN','WEB_SEARCH','WEB_FETCH','BROWSER_ACTION','POLICY_DENIED','APPROVAL_GRANTED','APPROVAL_DENIED') ORDER BY id",
      ).all(id) as Array<{ id: number; from_id: string | null; to_id: string | null; kind: string; text: string; time: string }>;
      const diskChanges = this.studio.store.db.prepare(
        'SELECT rel_path, action, member_name, diff_text, created_at FROM studio_file_changes WHERE run_id=? AND reverted=0 ORDER BY rowid',
      ).all(id) as Array<{ rel_path: string; action: string; member_name: string; diff_text: string; created_at: string }>;
      const stepSnaps = this.snapshots.list(projectId, id).filter(s => !s.reverted).reverse();
      const cmdLogs = this.studio.store.db.prepare(
        'SELECT command, exit_code, member_name, summary, duration_ms FROM studio_command_logs WHERE run_id=? ORDER BY rowid DESC LIMIT 10',
      ).all(id) as Array<{ command: string; exit_code: number | null; member_name: string; summary: string; duration_ms: number }>;
      const parts: string[] = [];
      if (diskChanges.length) {
        parts.push('【平台从磁盘实测采集的真实文件更改记录】\n' + diskChanges.map(ch =>
          `- [${ch.action}] ${ch.rel_path}（执行者：${ch.member_name}，时间：${ch.created_at}）\n${ch.diff_text.slice(0, 1200)}`,
        ).join('\n\n'));
      }
      if (stepSnaps.length) {
        const recentSnaps = stepSnaps.slice(-6);
        parts.push('【平台逐步快照实测磁盘差异（含满血原生工具改动，最新在前）】\n' + recentSnaps.reverse().map(s =>
          `- 步骤 #${s.stepSeq}（${s.memberName} · ${s.label} · ${s.changedFiles.length} 个文件：${s.changedFiles.map(f => `${f.action} ${f.path}`).slice(0, 8).join('、')}）：\n${s.diffSummary.slice(0, 1400)}`,
        ).join('\n\n'));
      }
      if (!diskChanges.length && !stepSnaps.length && workDir) {
        parts.push(`【平台从磁盘实测采集的真实文件更改记录】\n默认目录：${workDir}\n（本轮尚未对磁盘产生任何实际文件新增/修改/删除记录）`);
      }
      if (cmdLogs.length) {
        parts.push('【沙箱命令与测试执行摘要】\n' + cmdLogs.reverse().map(c =>
          `- ${c.command}（退出码：${c.exit_code ?? '未知'}，${c.duration_ms}ms，执行者：${c.member_name}）\n${c.summary.slice(0, 600)}`,
        ).join('\n\n'));
      }
      if (peerConclusions) parts.push('【结构化互通结论】\n' + peerConclusions);
      if (state.taskPlan?.acceptanceCriteria.length) parts.push('【结构化验收标准】\n' + state.taskPlan.acceptanceCriteria.join('；'));
      if (flowEvents.length) {
        const label = (mid: string | null) => {
          const m = roster.find(item => item.id === mid);
          return m ? memberBadge(m) : '系统';
        };
        const lines = flowEvents.map(e =>
          `[#EV${e.id} | ${e.time} | ${e.kind}] ${label(e.from_id)} → ${label(e.to_id)}:\n${e.text.slice(0, 500)}`,
        );
        let joined = '';
        for (let i = lines.length - 1; i >= 0; i--) {
          const next = lines[i] + (joined ? '\n\n' + joined : '');
          if (next.length > 4200 && joined) break;
          joined = next;
        }
        parts.push(joined);
      }
      return parts.join('\n\n').slice(0, 14_000);
    };

    // Phase 2.5: Post-collect writable integration & verification step for parallel worktrees
    const existingRound0Deliverable = this.studio.store.deliverable(projectId, id, { reworkRound: 0 });
    const currentIntegrateTree = workDir ? await captureGitTree(workDir).catch(() => null) : null;
    const alreadyIntegrated = Boolean(state.integratedReport) && (!state.integratedTree || !currentIntegrateTree || state.integratedTree === currentIntegrateTree);
    if (integration && writeProject && !state.usedOnlyMock && state.candidate === null && !existingRound0Deliverable && !alreadyIntegrated && currentModel(general).id !== 'builtin-mock') {
      const integrated = await scheduler.run(() =>
        ask(
          general,
          null,
          '汇合后集成与验收',
          `并行子任务的改动已全部汇入当前验收副本。请作为总负责人完成汇合后的集成与验收（本步可写，严禁无故覆盖队友已通过的成果）：\n`
          + `1. 核对各成员改动已真实落盘，检查跨模块接口与字段契约是否一致；\n`
          + `2. 若存在跨模块缺口或缺少针对本次新功能的离线自动化回归测试（如 test/），请直接在当前验收副本中补齐；\n`
          + `3. 运行测试或门禁命令验证当前最终快照全部通过，简要汇报集成核验结论与实测结果。\n\n`
          + `用户目标：${keepPromptEnds(combinedPrompt, 1200)}\n\n`
          + `结构化互通结论：\n${peerConclusions}\n\n`
          + `团队子任务汇合报告：\n${reports.join('\n\n').slice(0, 6000)}`,
          'general:integrate',
          { readOnly: false },
        ),
      );
      state.integratedReport = summarizeEvidence(integrated.answer, 4000);
      state.integratedTree = workDir ? await captureGitTree(workDir).catch(() => null) : null;
      this.push(id, general.id, null, 'REPORT', state.integratedReport);
      persistProgress();
    }

    // Phase 3: Summary (clean user-facing final reply, no internal thinking or process report)
    if (state.candidate === null) {
      if (state.usedOnlyMock && currentModel(general).id === 'builtin-mock') {
        state.candidate = `# 模拟成果\n\n目标：${prompt}\n\n用于验证协作与审查流程的示例文本。`;
      } else {
        const integratedBlock = state.integratedReport ? `\n\n汇合后集成与验收实测结论：\n${state.integratedReport}` : '';
        const summary = await scheduler.run(() =>
          ask(
            general,
            null,
            '汇总并提交成果',
            `请直接回复用户的话并给出最终结果。\n严格要求：\n1. 只写给用户看的最终回应与结果内容，语气自然简洁，采用清晰的 GitHub 风格 Markdown 排版（涉及工作目录文件时使用可点击的相对路径链接）。\n2. 保留关键结论的资料编号，内部流程记录由平台保存。\n\n用户当前的话：${combinedPrompt}${memoryBlock}\n\n结构化互通结论：\n${peerConclusions}${integratedBlock}\n\n团队内部成果：\n${reports.join('\n\n').slice(0, 7000)}`,
            'general:summary',
            { readOnly: Boolean(integration) },
          ),
        );
        state.candidate = cleanUserReply(summary.answer);
      }
      persistProgress();
    }

    let candidate = state.revisedCandidate ?? state.candidate;
    const familyFor = (member: Member) => {
      const model = currentModel(member);
      const label = (model.model + ' ' + model.name).toLowerCase();
      if (/claude|opus|sonnet|haiku/.test(label)) return 'claude';
      if (/gemini/.test(label)) return 'gemini';
      if (/\bgpt\b/.test(label)) return 'gpt';
      return model.provider;
    };
    const crossFamilyChallenge = async () => {
      if (!activeWorkers.length || state.serialEngineeringFallback || state.usedOnlyMock
        || (!writeProject && !state.taskPlan)) return '';
      const generalFamily = familyFor(general);
      if (reviewer && familyFor(reviewer) !== generalFamily) return '';
      const alternate = activeWorkers.find(member => familyFor(member) !== generalFamily && canCallModel(member)
        && !failedMemberIds.has(member.id) && !failedModels.has(modelFailureKey(member, currentModel(member).id))
        && currentModel(member).provider !== 'mock');
      if (!alternate) return '';
      if (state.crossFamilyChallenge) return state.crossFamilyChallenge;
      const result = await scheduler.run(() => ask(alternate, general, '跨模型家族交叉核对',
        '从不同模型的角度找一个可能推翻交付结论的反例或边界条件。'
        + '只基于以下材料核对，不重复实现、不调用工具，最多 3 条。没有发现写“未发现”。\n'
        + '用户目标：' + keepPromptEnds(combinedPrompt, 800) + '\n提交：' + keepPromptEnds(candidate, 2200),
        'team:cross_family_challenge', { readOnly: true })).catch(error => {
        if (!(error instanceof StudioError) || !error.code.startsWith('MODEL_')) throw error;
        this.push(id, alternate.id, reviewer?.id ?? general.id, 'CROSS_FAMILY_CHALLENGE_FAILED', error.message);
        return null;
      });
      if (!result) return '';
      state.crossFamilyChallenge = summarizeEvidence(result.answer, 700);
      this.push(id, alternate.id, reviewer?.id ?? general.id, 'CROSS_FAMILY_CHALLENGE', state.crossFamilyChallenge);
      persistProgress();
      return state.crossFamilyChallenge;
    };
    const selfCheck = state.checkMode === 'self';
    const checker = selfCheck ? general : reviewer;
    const checkMethod = selfCheck ? 'self' : 'independent';
    const localDelivery = Boolean(writeProject && !teamPaths && !state.usedOnlyMock);
    const deliveryBlocked = (evidence: DeliverableTestEvidence) =>
      evidence.failed || evidence.gateBlocked || (localDelivery && evidence.status !== 'passed');
    const reviewTaskKey = (key: string, round: number) => selfCheck ? 'general:self_check:' + round : key;
    // Phase 4: Independent Review (with built-in platform self-verification: static checks + real test gate + backend evidence)
    const runSelfVerification = async (versionPaths: string[], commitHash: string | null = null, snapshotTree?: string) => {
      const checks: DeliverableTestEvidence['checks'] = [];
      let truncated = false;
      const startedAt = Date.now();
      const emptyResult = {
        failed: false,
        status: 'passed' as SelfVerifyStatus,
        gateBlocked: false,
        gateReason: null as string | null,
        commitHash,
        uncommittedFiles: [] as string[],
        durationMs: 0,
        report: '',
        summary: '',
        checks,
        truncated,
        godotMissing: false,
      };
      const policy = getPolicy();
      if (teamPaths) return { ...emptyResult, status: 'pending_verification' as const, summary: '等待创建者在本机运行测试。' };
      if (!workDir || state.usedOnlyMock || (policy.level !== 'workspace' && policy.level !== 'full_access')) {
        return emptyResult;
      }
      const changedPaths = new Set(versionPaths.map(normalizeRelPath));
      const proofPrompt = [prompt, ...(state.appliedSteers ?? []).map(step => step.text)].join('\n');
      const task = state.appliedSteers?.findLast(step => directReadOnlyRequested(step.text) || directWriteRequested(step.text))?.text ?? prompt;
      const requiresEdit = writeProject && (directWriteRequested(task) || Boolean(state.directNoopTargets?.length) && !directReadOnlyRequested(task));
      const missing = requiresEdit ? explicitEditTargets(task).filter(path => !changedPaths.has(path)) : [];
      let noopTargets: string[] = [];
      if (!changedPaths.size && requiresEdit && directTargets(task).length) {
        // A delegated no-op needs the same current-run file reads and independent coverage as a direct one.
        const root = realpathSync(workDir);
        const reads = this.evidence.list(projectId, id, -1).filter(row => row.kind === 'file_read' && evidenceAllowed(row, root, false));
        const inspected = new Set(reads.map(row => normalizeRelPath(relative(root, row.access_target!))));
        const answers = [candidate, ...Object.values(state.areas).flatMap(area => Object.values(area.workerResults).map(result => result.answer))];
        if (answers.some(answer => verifiedDirectNoop(task, answer, inspected))) noopTargets = directTargets(task);
      }
      const verifyNoop = noopTargets.length > 0;
      const empty = !stripFileDirectives(candidate).trim() || /^\s*<+(?:STUDIO_|tool_call\b|function_call\b|[｜|]{2}DSML)/iu.test(candidate);
      const iterationIncomplete = state.iterationBindings && (!changedPaths.has('test/studio.test.ts')
        || ![...changedPaths].some(path => !path.startsWith('test/') && iterationPathAllowed(path)));
      const reason = iterationIncomplete ? '自迭代必须同时包含应用文件的真实改动和 test/studio.test.ts 的回归测试。'
        : empty ? '交付回复为空或仅含未执行的工具请求。'
        : requiresEdit && !verifyNoop && (!changedPaths.size || missing.length)
          ? '任务要求修改文件，但交付快照没有实际变更' + (missing.length ? '：' + missing.join('、') : '') + '。' : '';
      if (reason) {
        this.push(id, null, (checker ?? general).id, 'SELF_VERIFY_RESULT', reason);
        return { ...emptyResult, failed: true, gateBlocked: true, status: 'failed' as const, gateReason: reason, report: reason, summary: reason };
      }
      const requestedTests = writeProject && !directReadOnlyRequested(task)
        && (/(?:运行|执行|跑|通过|补齐|补充)(?:全部|全量|自动化|回归|单元|离线|相关|所有|一遍|一下|的|\s)*测试|\b(?:run|pass) (?:the |all |unit |regression )*tests?\b|node --test|npm test/i.test(proofPrompt)
          || (changedPaths.size > 0 && /测试(?:全部|均|已|全部已)?通过|\b(?:all )?tests? (?:have )?passed\b/i.test(candidate)));
      const godotProject = readGodotProject(workDir);
      const shot = godotProject && writeProject && !directReadOnlyRequested(prompt) ? screenshotScope(proofPrompt) : 'none';
      const nativeTests = Boolean(godotProject && writeProject && !directReadOnlyRequested(prompt)
        && /(?:跑|做|执行|运行|通过|验证)(?:一次|一遍|全部|原生|全量|自动化|本地|\s|godot|headless)*回归|headless\s+(?:回归|测试)|regression tests?/i.test(proofPrompt)
        && !/(?:不必|无需|不要|不用|禁止).{0,8}回归/.test(proofPrompt));
      if (!changedPaths.size && !verifyNoop && !requestedTests && !nativeTests && shot === 'none') return emptyResult;

      const issues: string[] = [];
      let hasTimedOut = false;
      let hasHardFailure = false;
      const verificationEnv = { ...process.env };
      // A parent node:test worker would otherwise cause a nested test run to skip its test files.
      delete verificationEnv.NODE_TEST_CONTEXT;
      delete verificationEnv.NODE_OPTIONS;
      const retainCheck = (command: string, code: number | null, out: string, meta?: { status?: SelfVerifyStatus; durationMs?: number; timedOut?: boolean }) => {
        if (checks.length >= 80) { truncated = true; return; }
        const cut = out.length > 1600;
        truncated ||= cut;
        checks.push({
          command,
          exitCode: code,
          output: cut ? out.slice(0, 800) + DELIVERABLE_TRUNCATION + out.slice(-800) : out,
          status: meta?.status,
          durationMs: meta?.durationMs,
          timedOut: meta?.timedOut,
        });
      };
      const execTool = (file: string, args: string[], timeoutMs: number) => new Promise<{
        code: number | null;
        out: string;
        durationMs: number;
        timedOut: boolean;
        status: SelfVerifyStatus;
      }>(resolveExec => {
        const t0 = Date.now();
        const child = execFile(file, args, {
          cwd: workDir, env: verificationEnv, timeout: timeoutMs, maxBuffer: 512 * 1024, windowsHide: true, signal: runSignal,
        }, (err, stdout, stderr) => {
          const durationMs = Date.now() - t0;
          const combined = `${stdout || ''}\n${stderr || ''}`.trim();
          const errObj = err as { code?: unknown; killed?: boolean; signal?: string } | null;
          const timedOut = Boolean(errObj && (errObj.killed || errObj.code === 'ETIMEDOUT' || errObj.signal === 'SIGTERM'));
          const numericCode = errObj && typeof errObj.code === 'number' ? Number(errObj.code) : (err ? null : 0);
          const status: SelfVerifyStatus = timedOut ? 'timed_out' : (numericCode === 0 ? 'passed' : 'failed');
          resolveExec({
            code: timedOut ? null : (numericCode ?? 1),
            out: err ? [combined, err.message].filter(Boolean).join('\n') : combined,
            durationMs,
            timedOut,
            status,
          });
        });
        child.on('error', err => resolveExec({
          code: null,
          out: err.message,
          durationMs: Date.now() - t0,
          timedOut: false,
          status: 'failed',
        }));
      });
      const execNode = (args: string[], timeoutMs: number) => execTool(process.execPath, args, timeoutMs);

      const uncommittedFiles: string[] = [];
      if (existsSync(join(workDir, '.git'))) {
        const st = await deliverableGit(workDir, ['status', '--porcelain=v1', '-uall'], 64 * 1024);
        if (st.ok && st.output.trim()) {
          for (const line of st.output.split(/\r?\n/)) {
            const p = line.slice(3).trim();
            if (!p || p.startsWith('.mesh-worktrees/')) continue;
            uncommittedFiles.push(p);
          }
        }
      }

      for (const rel of changedPaths) {
        let abs: string;
        try { abs = resolveSafeWorkspacePath(workDir, rel).absPath; }
        catch { continue; }
        if (!existsSync(abs) || /node_modules/i.test(rel)) continue;
        if (/\.ts$/i.test(rel)) {
          try {
            const src = readFileSync(abs, 'utf8');
            if (/^\s*(?:export\s+)?enum\s+\w+/m.test(src)) {
              hasHardFailure = true;
              issues.push(`[Node24 TS 规范违规] ${rel} 使用了 enum（Node 24 直接运行 TS 不支持）`);
            }
            if (/constructor\s*\([^)]*\b(?:private|public|protected|readonly)\s+\w+\s*:/s.test(src)) {
              hasHardFailure = true;
              issues.push(`[Node24 TS 规范违规] ${rel} 使用了构造函数参数属性（Node 24 直接运行 TS 不支持）`);
            }
          } catch {}
        } else if (/\.(?:m?js|cjs)$/i.test(rel)) {
          const chk = await execNode(['--check', abs], 12_000);
          retainCheck(`node --check ${rel}`, chk.code, chk.out, { status: chk.status, durationMs: chk.durationMs, timedOut: chk.timedOut });
          if (chk.timedOut) {
            hasTimedOut = true;
            issues.push(`[语法检查超时] ${rel} 超过 12 秒未返回`);
          } else if (chk.code !== 0) {
            hasHardFailure = true;
            issues.push(`[JS 语法错误] ${rel}: ${chk.out.slice(0, 300)}`);
          }
        }
      }

      // Godot: changed scripts, scenes or resources are checked by a real headless Godot. Without one the delivery
      // stays unverified and the run pauses for the user; it is never reported as checked.
      const godotChanged = godotProject ? [...changedPaths].filter(isGodotFile) : [];
      let godotVerified = false;
      let godotMissing = false;
      const godotNotes: string[] = [];
      let sceneImage: DeliverableTestEvidence['sceneImage'];
      let regressions = 0;
      if (godotProject && (godotChanged.length || shot !== 'none' || nativeTests || requestedTests)) {
        const configured = this.godotExecutable !== undefined ? this.godotExecutable : findGodotExecutable(verificationEnv);
        const godotBin = typeof configured === 'string' ? { file: configured, args: [] as string[] } : configured;
        if (!godotBin) {
          godotMissing = true;
          issues.push(`[Godot 未验证] 本机没有找到 Godot 可执行文件（可用环境变量 MESH_GODOT_BIN 指定），${godotChanged.length} 个 Godot 文件没有经过任何引擎检查。`);
        } else {
          const fingerprint = approvalDirectoryFingerprint(workDir);
          const key = fingerprint && createHash('sha256').update(JSON.stringify([fingerprint, godotBin, godotChanged, shot, nativeTests])).digest('hex');
          const cached = state.godotProof;
          let reusable = Boolean(key && cached?.key === key);
          if (reusable && shot !== 'none') {
            try { reusable = !!cached?.image && verifySceneImage(cached.image.path).sha256 === cached.image.sha256; }
            catch { reusable = false; }
          }
          if (cached && reusable) {
            checks.push(...cached.checks.map(check => ({ ...check, command: '[reused] ' + check.command })));
            regressions = cached.regressions;
            sceneImage = cached.image;
            godotVerified = true;
            godotNotes.push('复用本轮同快照 Godot 检查结果');
          } else {
            delete state.godotProof;
            let godotFailed = false;
            let godotRan = 0;
            let godotImported = false;
            // Godot may write .uid/.import sidecars and a .godot cache; only what these checks create is removed again.
            const guard = godotSideEffectGuard(workDir);
            const treeBeforeGodot = await captureGitTree(workDir).catch(() => null);
            const firstCheck = checks.length;
            let capture: ReturnType<typeof sceneCapture> | undefined;
            try {
              const plan = godotCheckPlan(godotProject, godotChanged.length ? godotChanged : ['project.godot'], { loadScript: godotLoadCheckScript(), needsImport: guard.needsImport });
              const scripts = regressionChecks(workDir);
              plan.push(...scripts);
              if (shot !== 'none') {
                capture = sceneCapture(workDir);
                plan.push(capture);
              }
              const deadline = Date.now() + (guard.needsImport ? 300_000 : 0) + 180_000;
              for (const [index, check] of plan.entries()) {
                const remaining = deadline - Date.now();
                if (remaining <= 0 || godotFailed) {
                  issues.push('Godot 未执行 ' + (plan.length - index) + ' 项：' + plan.slice(index).map(c => c.label).join('、'));
                  if (remaining <= 0) hasTimedOut = godotFailed = true;
                  break;
                }
                const limitMs = Math.min(remaining, check.args.includes('--import') ? 300_000 : scripts.includes(check) ? 45_000 : 120_000);
                godotRan++;
                if (check.args.includes('--import')) godotImported = true;
                const res = await execTool(godotBin.file, [...godotBin.args, ...check.args], limitMs);
                const problems = godotOutputProblems(res.out);
                if (scripts.includes(check)) {
                  const failure = regressionFailure(res.out);
                  if (failure) problems.push(failure);
                  if (!res.timedOut && res.code === 0 && !problems.length) regressions++;
                }
                if (check === capture && res.code === 0 && !problems.length) {
                  if (!/^MESH_MAIN_SCENE_CAPTURED$/m.test(res.out)) problems.push('未收到主场景截图完成标记。');
                  else {
                    try { sceneImage = verifySceneImage(capture.path); }
                    catch (error) { problems.push('无效截图：' + String(error)); }
                  }
                }
                const status: SelfVerifyStatus = res.timedOut ? 'timed_out' : res.code !== 0 || problems.length ? 'failed' : 'passed';
                retainCheck(check.label, res.code, problems.length ? problems.join('\n') : res.out, { status, durationMs: res.durationMs, timedOut: res.timedOut });
                if (res.timedOut) {
                  hasTimedOut = true;
                  godotFailed = true;
                  issues.push(`[Godot 检查超时] ${check.label} 超过 ${limitMs / 1000} 秒`);
                } else if (status === 'failed') {
                  hasHardFailure = true;
                  godotFailed = true;
                  issues.push(`[Godot 检查失败] ${check.label}（退出码 ${res.code ?? '未知'}）\n${(problems.length ? problems.join('\n') : res.out).slice(0, 600)}`);
                }
              }
            } catch (error) {
              hasHardFailure = godotFailed = true;
              issues.push('[Godot 检查失败] ' + String(error));
            } finally {
              capture?.cleanup();
              guard.cleanup();
            }
            if (treeBeforeGodot && await captureGitTree(workDir).catch(() => null) !== treeBeforeGodot) {
              hasHardFailure = true;
              godotFailed = true;
              issues.push('[Godot 检查失败] Godot 检查改动了工作区文件且无法还原，检查结果不能证明交付的文件。');
            }
            if (fingerprint && approvalDirectoryFingerprint(workDir) !== fingerprint) {
              hasHardFailure = godotFailed = true;
              issues.push('[Godot 检查失败] 校验期间工作目录内容变化，不能复用结果。');
            }
            godotVerified = !godotFailed && godotRan > 0;
            if (key && godotVerified && checks.length - firstCheck === godotRan) {
              state.godotProof = { key, image: sceneImage, checks: checks.slice(firstCheck), regressions };
              persistProgress();
            }
            godotNotes.push((godotFailed ? 'Godot 引擎检查未通过' : 'Godot 引擎检查通过') + `（${godotChanged.length} 个文件，真实运行 ${godotRan} 项 Godot 检查${godotImported ? '，含资源导入' : ''}）`);
          }
          if (regressions) godotNotes.push('通过 ' + regressions + ' 项 Godot headless 回归');
          if (sceneImage) godotNotes.push('主场景截图 ' + sceneImage.width + '×' + sceneImage.height + '：' + sceneImage.path);
          if (shot === 'specific') {
            hasHardFailure = true;
            issues.push('要求特定画面或交互，主场景截图不足以证明，仍需专项验收。');
          }
          if (nativeTests && !regressions) {
            hasHardFailure = true;
            issues.push('未取得所需 Godot 原生回归通过证据，请检查 tests/ 或 test/ 的 SceneTree 入口。');
          }
        }
      }

      const testsRequired = nativeTests || requestedTests || verifyNoop || [...changedPaths].some(path => CODE_FILE.test(path));
      let testsMissing = false;
      let testNote = '';
      const testTimeoutMs = this.selfVerifyTimeoutMs ?? (state.iterationBindings ? 1_800_000 : 600_000);
      const testPaths = discoverTestPaths(workDir);
      const testLabel = testPaths.join(' ');
      if (testPaths.length) {
        const verifiedTree = snapshotTree ?? (await captureGitTree(workDir).catch(() => null) ?? undefined);
        const workspaceFingerprint = approvalDirectoryFingerprint(workDir);
        const reusable = !verifyNoop && verifiedTree && workspaceFingerprint
          ? [...(state.verifiedSnapshots ?? [])].reverse().find(entry =>
              entry.proofVersion === 3 && entry.treeHash === verifiedTree
              && entry.workspaceFingerprint === workspaceFingerprint
              && entry.exitCode === 0
              && entry.timedOut === false
              && entry.testsExecuted === true
              && sameTestPathSet(entry.testPaths, testPaths),
            )
          : undefined;
        if (reusable && await captureGitTree(workDir).catch(() => null) === verifiedTree) {
          if (checks.length === 80) { checks.pop(); truncated = true; }
          retainCheck(`[reused] ${reusable.command}`, 0, reusable.output, {
            status: 'passed',
            durationMs: reusable.durationMs,
            timedOut: false,
          });
          testNote = `复用同快照平台验收结果（${reusable.command}，退出码 0，原耗时 ${(reusable.durationMs / 1000).toFixed(1)} 秒，快照 ${verifiedTree.slice(0, 12)}）`;
        } else {
          // A passing unrelated test (even an empty file) cannot prove a requested edit was unnecessary.
          const testArgs = verifyNoop
            ? ['--test', '--experimental-test-coverage', '--test-reporter=tap', '--test-reporter-destination=stdout',
              '--test-reporter=lcov', '--test-reporter-destination=stdout', ...testPaths]
            : ['--test', ...testPaths];
          // MESH's own suite has a trusted parallel runner. Use it only for an exact copy of our verifier.
          const fast = state.iterationBindings && !verifyNoop && trustedTestInvocation('node test/verify-all.mjs --fast', workDir, testPaths);
          if (fast) testArgs.splice(0, testArgs.length, ...fast.args, '--studio-shards', '3');
          const res = await execNode(testArgs, testTimeoutMs);
          if (checks.length === 80) { checks.pop(); truncated = true; }
          retainCheck('node ' + testArgs.join(' '), res.code, res.out, { status: res.status, durationMs: res.durationMs, timedOut: res.timedOut });
          const tail = res.out.split(/\r?\n/).slice(-18).join('\n').slice(0, 1200);
          const secLabel = `${(res.durationMs / 1000).toFixed(1)} 秒`;
          if (res.timedOut) {
            hasTimedOut = true;
            issues.push(`[测试超时] ${testLabel} 超过 ${(testTimeoutMs / 1000).toFixed(0)} 秒上限（已运行 ${secLabel}），并非普通断言失败，请先排查耗时或挂起用例\n${tail}`);
            testNote = `测试超时（${testLabel}，耗时 ${secLabel}，上限 ${(testTimeoutMs / 1000).toFixed(0)} 秒）`;
          } else if (res.code !== 0) {
            hasHardFailure = true;
            issues.push(`[自动化测试失败] ${testLabel} 断言失败（退出码 ${res.code}，耗时 ${secLabel}）\n${tail}`);
            testNote = `断言失败（${testLabel}，退出码 ${res.code}，耗时 ${secLabel}）`;
          } else {
            const stats = parseNodeTestExecuted(res.out);
            testsMissing = !stats.executed || stats.failed;
            if (verifyNoop && !testsMissing) {
              const covered = new Set<string>();
              for (const record of res.out.split('end_of_record')) {
                const path = record.match(/^SF:(.+)$/m)?.[1];
                if (path && /^LH:[1-9]\d*$/m.test(record)) covered.add(normalizeRelPath(path));
              }
              const targets = noopTargets.filter(path => !TEST_FILE.test(path));
              const uncovered = targets.filter(path => !covered.has(path));
              if (!targets.length || uncovered.length) {
                hasHardFailure = true;
                issues.push('自动测试未覆盖目标文件，无法核实无需修改的声明。' + uncovered.join('、'));
              }
            }
            if (!testsMissing) {
              testNote = hasHardFailure && verifyNoop ? '自动测试未覆盖目标文件' : `自动化测试全部通过（${testLabel}，耗时 ${secLabel}）`;
              if (!verifyNoop && verifiedTree && workspaceFingerprint && await captureGitTree(workDir).catch(() => null) === verifiedTree
                && approvalDirectoryFingerprint(workDir) === workspaceFingerprint) {
                state.verifiedSnapshots = [
                  ...(state.verifiedSnapshots ?? []).filter(v => !(v.treeHash === verifiedTree && sameTestPathSet(v.testPaths, testPaths))),
                  {
                    proofVersion: 3 as const,
                    workspaceFingerprint,
                    treeHash: verifiedTree,
                    command: 'node ' + testArgs.join(' '),
                    testPaths: normalizeTestPathList(testPaths),
                    exitCode: 0,
                    timedOut: false,
                    durationMs: res.durationMs,
                    output: res.out.slice(-6000),
                    testsExecuted: true,
                    recordedAt: new Date().toISOString(),
                  },
                ].slice(-8);
                persistProgress();
              }
            }
          }
        }
        if (!snapshotTree && (verifiedTree && await captureGitTree(workDir).catch(() => null) !== verifiedTree
          || workspaceFingerprint && approvalDirectoryFingerprint(workDir) !== workspaceFingerprint)) {
          hasHardFailure = true;
          issues.push('测试执行前后工作区内容变化，现有证据无法证明交付文件已经测试。');
        }
      } else {
        testsMissing = true;
      }
      // A real Godot check covers changed Godot files; any other changed code still needs its own tests.
      const godotCoversCode = godotVerified && (!requestedTests || regressions > 0) && !verifyNoop && [...changedPaths].filter(path => CODE_FILE.test(path)).every(isGodotFile);
      if (testsMissing && godotCoversCode) {
        testsMissing = false;
        testNote = godotNotes.join('；');
      } else if (godotNotes.length) {
        testNote = [testNote, ...godotNotes].filter(Boolean).join('；');
      }
      if (testsMissing) {
        testNote = [testNote, godotMissing ? 'Godot 未验证' : '', '未运行测试（0 项测试）', verifyNoop ? '自动测试未覆盖目标文件' : ''].filter(Boolean).join('；');
        if (testsRequired) issues.push('[自动化测试待验证] ' + testNote);
      }

      if (snapshotTree && await captureGitTree(workDir) !== snapshotTree) {
        hasHardFailure = true;
        issues.push('测试执行前后工作副本的 Git 树变化，现有证据无法证明交付快照已经测试。请检查测试副作用，并对最终文件重新测试。');
      }

      const durationMs = Date.now() - startedAt;
      const status: SelfVerifyStatus = hasHardFailure
        ? 'failed'
        : hasTimedOut
          ? 'timed_out'
          : godotMissing || (testsRequired && testsMissing) ? 'pending_verification' : 'passed';
      const failed = status !== 'passed';
      const statusLabel = status === 'passed'
        ? '通过'
        : status === 'timed_out'
          ? '测试超时'
          : status === 'pending_verification'
            ? '待验证'
            : '断言失败';
      const fileList = [...changedPaths].slice(0, 20).join('、');
      const gateReason = failed ? `${statusLabel}：${issues[0]?.slice(0, 260) ?? '存在阻断项'}` : null;
      const summary = failed
        ? `平台内置自检门禁未通过（${statusLabel} · 发现 ${issues.length} 项阻断，变动文件 ${changedPaths.size} 个，用时 ${(durationMs / 1000).toFixed(1)} 秒${testNote ? ' · ' + testNote : ''}）`
        : `平台内置自检通过（${statusLabel} · 变动文件 ${changedPaths.size} 个${testNote ? ` · ${testNote}` : ''}）`;
      this.push(id, null, (checker ?? general).id, 'SELF_VERIFY_RESULT', `${summary}${failed ? '\n' + issues.join('\n').slice(0, 1200) : ''}`);
      const report = [
        `【平台送审硬门禁与自动化测试真实结果】`,
        '- 基准提交：' + (commitHash ?? '非 Git 目录'),
        ...(snapshotTree ? ['- 实际测试的工作副本 Git 树：' + snapshotTree] : []),
        `- 门禁状态：${statusLabel}（总耗时 ${(durationMs / 1000).toFixed(1)} 秒）`,
        `- 本轮真实磁盘变动文件（${changedPaths.size} 个）：${fileList || '无'}`,
        ...(uncommittedFiles.length ? [`- 工作区未提交文件（${uncommittedFiles.length} 个）：${uncommittedFiles.slice(0, 15).join('、')}`] : []),
        `- 静态规范与语法检查：${issues.some(i => !i.startsWith('[自动化测试') && !i.startsWith('[测试超时]') && !i.startsWith('[Godot')) ? '未通过' : '通过'}`,
        ...(testNote ? [`- 自动测试结果：${testNote}`] : []),
        ...checks.map(check => `- 平台实际运行：${check.command}（退出码 ${check.exitCode ?? '未知'}）`),
        ...(failed ? [`- 阻断问题明细：\n${issues.join('\n')}`] : []),
        failed
          ? `注意：平台送审硬门禁判定为「${statusLabel}」，已直接拦截送审并驱动返工，无需空跑审查员。`
          : testsMissing ? '平台现有检查已通过，未运行测试（0 项测试）。请独立审查员依据实际证据审核。'
            : '平台送审硬门禁与自动测试均已通过，请独立审查员继续审核业务逻辑、前后端契约与需求完整度。',
      ].join('\n');
      return {
        failed,
        status,
        gateBlocked: failed,
        gateReason,
        commitHash,
        uncommittedFiles,
        durationMs,
        report,
        summary,
        checks,
        truncated,
        sceneImage,
        godotMissing: godotMissing && !hasHardFailure && !hasTimedOut,
      };
    };

    const captureVersion = async (round: number) => {
      const store = this.studio.store;
      const { db } = store;
      const candidateHash = createHash('sha256').update(candidate).digest('hex');
      let version = store.deliverable(projectId, id, { reworkRound: round });
      if (version && version.approvalMeta.candidateHash !== candidateHash) {
        throw new StudioError('DELIVERABLE_REVIEW_MISMATCH', '当前候选成果与已经提交的交付版本不符。');
      }
      if (version?.approvalMeta.review) return version;
      if (!version) {
        const latest = store.deliverables(projectId, id)[0];
        const previous = checker && latest ? store.deliverable(projectId, id, { versionNo: latest.versionNo }) : undefined;
        const release = workDir ? await workspaceWriteGate.acquire(id, runSignal, workDir) : undefined;
        try {
          const changes = await this.captureDeliverableChanges(projectId, id, workDir, previous);
          const { commitHash, changedFiles, diffText, diffTruncated, ...snapshotMeta } = changes;
          // Version diffs are incremental. Verify the net delivery from the run baseline even on a text-only revision.
          const delivery = previous && localDelivery
            ? await this.captureDeliverableChanges(projectId, id, workDir) : changes;
          const { godotMissing, ...selfVerify } = await runSelfVerification(delivery.changedFiles.map(file => file.path), commitHash, snapshotMeta.snapshotTree);
          // No Godot on this computer: rework cannot produce the missing check, so pause before a version is recorded.
          // Resuming after installing Godot (or setting MESH_GODOT_BIN) runs the checks again.
          if (godotMissing && !state.usedOnlyMock) {
            throw new PauseStop({
              member: general,
              task: 'Godot 引擎检查',
              pauseKind: 'BLOCKER',
              reason: '本轮改动了 Godot 文件，但本机没有找到 Godot 可执行文件，无法验证改动。请安装 Godot 4，或用环境变量 MESH_GODOT_BIN 指向 Godot（Windows 建议 *_console.exe），然后继续本轮。改动已保留在工作区，尚未送审。',
            });
          }
          const priorCursor = previous?.approvalMeta.commandCursor ?? 0;
          const rows = db.prepare(`
            SELECT rowid, id, command, exit_code, summary, substr(full_log, 1, 2000) AS output,
              length(full_log) > 2000 AS truncated, duration_ms, created_at
            FROM studio_command_logs WHERE project_id=? AND run_id=? AND rowid>? ORDER BY rowid DESC LIMIT 21
          `).all(projectId, id, priorCursor) as Array<{
            rowid: number; id: string; command: string; exit_code: number | null; summary: string; output: string;
            truncated: number; duration_ms: number; created_at: string;
          }>;
          const failedCommands = rows.slice(0, 20).filter(row => row.exit_code !== 0).length;
          const commandLogs = rows.slice(0, 20).reverse().map(row => ({
            id: row.id, command: row.command.slice(0, 1000), exitCode: row.exit_code, summary: row.summary.slice(0, 500),
            output: row.output + (row.truncated ? DELIVERABLE_TRUNCATION : ''), durationMs: row.duration_ms, createdAt: row.created_at,
          }));
          if (localDelivery && !selfVerify.failed) {
            const failedTest = commandLogs.slice().reverse().find(log =>
              /(?:^|\s)(?:node(?:\.exe)?\s+--test|npm (?:run )?test|pytest|go test|cargo test|python -m pytest)\b/i.test(log.command));
            const reportedFailure = (delivery.changedFiles.length || directWriteRequested(prompt))
              && /(?:^|[。；，：\n]|\s)(?:测试(?:仍然|仍|未能)?失败|测试(?:未通过|超时)|(?:the )?tests? (?:still )?failed)(?:[。，,：:；;.!\n]|$)/im.test(candidate)
              && !/(?:重新|再次|最终|现已|已修复).{0,32}(?:通过|成功)|(?:re-?ran|now).{0,32}pass/i.test(candidate);
            const reason = reportedFailure ? '交付报告明确指出测试未通过，请修复并重新验证。'
              : failedTest && failedTest.exitCode !== 0 && !selfVerify.checks.some(check => /node --test/.test(check.command) && check.exitCode === 0)
                ? '测试命令未通过：' + failedTest.command
                : '';
            if (reason) {
              Object.assign(selfVerify, { failed: true, gateBlocked: true, status: 'failed', gateReason: reason,
                summary: reason, report: reason + '\n' + selfVerify.report });
            }
          }
          const commandSummary = !selfVerify.summary && commandLogs.length
            ? `命令日志 ${commandLogs.length} 条，${failedCommands} 条退出码非零或未知` : '';
          const testEvidence = {
            ...selfVerify, summary: selfVerify.summary || commandSummary,
            report: selfVerify.report.slice(0, 8000) + (selfVerify.report.length > 8000 ? DELIVERABLE_TRUNCATION : ''),
            commandLogs,
            truncated: selfVerify.truncated || selfVerify.report.length > 8000 || rows.length > 20
              || rows.some(row => row.truncated || row.command.length > 1000 || row.summary.length > 500),
          };
          activeHandle?.checkDeadline?.();
          if (stopControl?.requested) throw new DispatchStopped();
          version = store.atomic(() => {
            const submit = deliveryBlocked(testEvidence)
              ? this.push(id, general.id, null, 'TASK_BLOCKED', selfVerify.summary)
              : !checker ? this.push(id, general.id, null, 'DELIVERY_CHECK', selfVerify.summary)
              : this.push(id, general.id, checker.id, selfCheck ? 'SELF_CHECK_SUBMIT' : 'SUBMIT', candidate);
            return store.createDeliverable({
              projectId, runId: id, reworkRound: round, commitHash, changedFiles, diffText, diffTruncated,
              summary: candidate.slice(0, 1600), testEvidence,
              approvalMeta: { ...snapshotMeta, candidateHash, submitEventId: submit.id, commandCursor: rows[0]?.rowid ?? priorCursor },
            });
          });
        } finally {
          release?.();
        }
      }
      return version;
    };

    if (!checker) {
      if (state.missing.length) throw new StudioError('TEAM_INCOMPLETE', `有未完成的任务：${state.missing.join('、')}`);
      let challenge = await crossFamilyChallenge();
      while (hasPendingSteer()) {
        candidate = await applyRemainingSteers(candidate);
        delete state.crossFamilyChallenge;
        challenge = await crossFamilyChallenge();
      }
      if (localDelivery) {
        const prior = this.studio.store.deliverables(projectId, id)[0];
        const version = await captureVersion(prior ? prior.reworkRound + 1 : 0);
        const evidence = version.testEvidence;
        if (deliveryBlocked(evidence)) {
          throw new PauseStop({
            member: general, task: '平台交付检查', pauseKind: 'BLOCKER',
            reason: (evidence.gateReason ?? evidence.summary) + '。改动已保留在工作区，本轮未标记完成。',
          });
        }
      }
      finishRun('COMPLETED', challenge ? candidate + '\n\n交叉核对：' + challenge : candidate);
      return;
    }

    const assess = async (taskKey: string, round: number) => {
      const store = this.studio.store;
      const { db } = store;
      const version = await captureVersion(round);
      if (version.approvalMeta.review) return version.approvalMeta.review;
      const selfVerify = version.testEvidence;
      // Boss 送审前硬门禁：自检失败或测试超时直接拦截驱动返工，避免浪费一次独立审查员调用
      if (!state.usedOnlyMock && deliveryBlocked(selfVerify)) {
        const statusTag = selfVerify.status === 'timed_out'
          ? '测试超时'
          : selfVerify.status === 'pending_verification'
            ? '待验证'
            : '断言/静态检查失败';
        // Missing assignments have already exhausted their one permitted handoff.
        // A review retry must not silently schedule the same failed chain again.
        const retry = state.missing.length === 0;
        const gateNotes = !retry ? '交接后仍有任务未完成，已停止自动返工：' + state.missing.join('、') + '\n' + selfVerify.report.slice(0,1600) : selfCheck
          ? `【平台验证拦截 · ${statusTag}】交付 v${version.versionNo}，提交 ${version.commitHash ?? '—'}，已跳过同一 AI 自检并进入返工：\n${selfVerify.report.slice(0, 1600)}`
          : `【送审硬门禁拦截 · ${statusTag}】未满足送审前置条件（交付 v${version.versionNo}，提交 ${version.commitHash ?? '—'}），已跳过独立审查员并直接驱动返工：\n${selfVerify.report.slice(0, 1600)}`;
        store.reviewDeliverable(version, {
          reviewerId: 'platform-gate',
          method: checkMethod,
          decision: 'REJECT',
          notes: gateNotes,
          canRevise: retry,
          reviewedAt: new Date().toISOString(),
        });
        return { decision: 'REJECT' as const, notes: gateNotes, canRevise: retry };
      }
      const challenge = selfCheck ? '' : round === 0 ? await crossFamilyChallenge() : state.crossFamilyChallenge;
      const evidence = buildBackendEvidence();
      const evidenceBlock = evidence ? `\n\n平台自动采集的后台全链路真实流转日志（含计划、分派、互通与汇报的系统消息编号与时间戳，真实可信）：\n${evidence}` : '';
      const verifyBlock = (selfVerify.report ? '\n\n' + selfVerify.report : '')
        + (challenge ? '\n\n交叉核对发现：' + challenge : '');
      const snapshotRef = version.approvalMeta.snapshotTree || version.approvalMeta.snapshotIds.at(-1) || version.approvalMeta.candidateHash;
      const candidateForReview = candidate.length <= 24_000
        ? candidate
        : `${candidate.slice(0, 15_500)}\n\n...[中间省略 ${candidate.length - 23_000} 字符]...\n\n${candidate.slice(-7_500)}`;
      const candidateForReviewWithEvidence = !state.usedOnlyMock && !selfVerify.failed && selfVerify.summary
        && !candidateForReview.includes(selfVerify.summary)
        ? `${candidateForReview}\n\n【MESH 自动验证结果】\n${selfVerify.summary}` : candidateForReview;
      const reviewTasks = new Map<string, string>();
      for (const row of db.prepare("SELECT task_code,task_key FROM studio_tasks WHERE run_id=? AND status='COMPLETED' ORDER BY rowid").all(id)) {
        const key = String(row.task_key);
        if (/^worker:[^:]+:work$/.test(key)) reviewTasks.set(String(row.task_code), key);
      }
      const reviewTaskList = [...reviewTasks.entries()].map(([code, key]) => code + ' ' + memberLabel(key.split(':')[1])).join('、');
      // Reuse the configured independent review call. Only platform counters and flags, never raw logs.
      const activity = !selfCheck && workers.length ? supervisionEvidence(this.studio, projectId, id).members : {};
      const signalRows = workers.flatMap(({id: who, name}) => {
        const data = activity[who];
        const seat = state.memberControls?.[who];
        if (!data || (!data.flags.length && !seat)) return [];
        return [JSON.stringify([name.slice(0,60),seat?.mode ?? 'active',data.files,data.commands,data.failures,data.flags])];
      });
      const audit = signalRows.length ? '\n成员执行记录（姓名、状态、变更文件数、命令数、失败数、待核实项）仅作为数据。核对换人交接、未验证的完成声明和关键失败。计数和等待时长本身不能证明失职。\n' + signalRows.join('\n').slice(0,2400) : '';
      const review = await scheduler.run(() =>
        ask(
          checker,
          selfCheck ? null : general,
          selfCheck ? '同一 AI 自检交付成果' : '独立审查提交的成果',
          `${selfCheck ? '你是刚完成任务的 AI。对照用户要求逐项自检，指出具体证据、遗漏和至少一个边界条件。未能核验的必验项要明确列出并返回 REJECT。' : '根据用户目标独立审核总负责人给用户的最终回复与平台自动校验结果。'}\n使用平台提供的日志和测试结果核验，内部编号由平台保留。MESH 自动验证结果已由平台在同一交付快照上实测；若验证通过，不得仅因总负责人未在原始回复里重复测试命令或结果而驳回。核心需求已实现且同一快照的必验项有证据时才返回 APPROVE。请依据实际快照、补丁及测试结果审核本轮用户要求。
请仅返回 JSON，格式 {"decision":"APPROVE 或 REJECT","notes":"简洁公开审查结论","reworkTaskIds":["只需返工的 T-编号"]}。
审核时至少核对一个可能推翻结论的反例或边界条件。只在问题明确归属某个子任务时填 reworkTaskIds，其他已完成任务会保留。可选返工编号：${reviewTaskList || "无"}。${audit}\n交付 v${version.versionNo}，基准提交 ${version.commitHash ?? '—'}，快照 ${snapshotRef}。\n用户当前目标：${combinedPrompt}${shortMemoryBlock}${steeringContext() ? '\n用户追加纠偏：\n' + steeringContext() : ''}\n平台保存的交付补丁（若有）：${formatDiffForReview(version.diffText, version.changedFiles)}\n总负责人给用户的最终回复及 MESH 自动验证摘要：${candidateForReviewWithEvidence}${verifyBlock}${evidenceBlock}`,
          reviewTaskKey(taskKey, round),
          selfCheck ? { readOnly: true } : undefined,
        ),
      );
      let decision: 'APPROVE' | 'REJECT' = 'REJECT';
      let canRevise = false;
      let reworkTaskKeys: string[] | undefined;
      let notes = '审查 AI 未返回可验证的审查结论。请调整模型或提示后重新提交。';
      if (state.missing.length) {
        notes = `以下任务未完成，成果暂不能交付：${state.missing.join('、')}。审查回复：${review.answer}`;
      } else if (state.usedOnlyMock) {
        decision = 'APPROVE';
        notes = selfCheck ? '模拟自检通过。此结果用于演示。' : '模拟审查通过。此结果用于演示审核与导出。';
      } else if (review.provider === 'mock') {
        notes = '实际模型成果需由真实审查模型检查，请更换审查 AI 使用的模型。';
      } else if (candidate.length > 64_000) {
        notes = `候选文本过长（${candidate.length.toLocaleString('zh-CN')} 字符，超过 64,000 字符审查上限）。请精简交付摘要后再提交。`;
      } else {
        try {
          const verdict = JSON.parse(review.answer.trim().replace(/^```(?:json)?\s*|\s*```$/g, ''));
          if ((verdict.decision === 'APPROVE' || verdict.decision === 'REJECT') && typeof verdict.notes === 'string' && verdict.notes.trim()) {
            decision = verdict.decision;
            canRevise = decision === 'REJECT';
            notes = verdict.notes;
            if (canRevise && Array.isArray(verdict.reworkTaskIds) && verdict.reworkTaskIds.length
              && verdict.reworkTaskIds.every((taskId: unknown) => typeof taskId === 'string' && reviewTasks.has(taskId))) {
              reworkTaskKeys = [...new Set<string>(verdict.reworkTaskIds.map((taskId: string) => reviewTasks.get(taskId)!))];
            }
          }
        } catch {}
      }
      if (deliveryBlocked(selfVerify) && decision === 'APPROVE') {
        decision = 'REJECT';
        canRevise = true;
        notes = `${selfVerify.summary}，平台自检门禁已自动驳回并驱动返工：\n${selfVerify.report.slice(0, 1200)}\n\n审查员附注：${notes}`;
      }
      if (hasPendingSteer()) {
        decision = 'REJECT';
        canRevise = false;
        notes = '已收到新的用户纠偏，本交付版本待更新后重新审查。';
      }
      store.reviewDeliverable(version, {
        reviewerId: checker.id, method: checkMethod, decision, notes, canRevise, reworkTaskKeys, reviewedAt: new Date().toISOString(),
      });
      return { decision, notes, canRevise, reworkTaskKeys };
    };

    if (state.review1 === null) {
      if (!this.studio.store.deliverable(projectId, id, { reworkRound: 0 })) {
        while (hasPendingSteer()) state.candidate = candidate = await applyRemainingSteers(candidate);
      }
      state.review1 = await assess('reviewer:assess1', 0);
      state.lastReview = state.review1;
      persistProgress();
    }

    if (!state.reworkRounds) state.reworkRounds = {};
    if (state.revisedCandidate !== null && !state.reworkRounds['1']) {
      state.reworkRounds['1'] = {
        revisionStarted: state.revisionStarted,
        reworkReports: state.reworkReports ? { ...state.reworkReports } : {},
        revisedCandidate: state.revisedCandidate,
        review: state.lastReview ?? null,
      };
      if (state.lastReview) {
        state.reworkRound = Math.max(state.reworkRound ?? 0, 1);
      }
    }

    let completedRounds = state.reworkRound ?? 0;
    while (completedRounds > 0 && state.reworkRounds[String(completedRounds)]?.review === null) completedRounds--;
    const activeVerdict = state.lastReview ?? state.review1;
    let { decision, notes, canRevise, reworkTaskKeys } = activeVerdict;
    if (state.revisedCandidate !== null) {
      candidate = state.revisedCandidate;
    }

    const maxRework = state.maxReworkRounds === undefined ? DEFAULT_MAX_REWORK_ROUNDS : state.maxReworkRounds;
    let consecutiveNoMutationRounds = 0;
    const countDiskMutations = () => {
      const fcCnt = Number((this.studio.store.db.prepare(
        'SELECT COUNT(*) AS cnt FROM studio_file_changes WHERE run_id=? AND reverted=0',
      ).get(id) as { cnt?: number } | undefined)?.cnt ?? 0);
      const snapCnt = this.snapshots.list(projectId, id)
        .filter(s => !s.reverted)
        .reduce((sum, s) => sum + (s.changedFiles?.length ?? 0), 0);
      return fcCnt + snapCnt;
    };

    while (canRevise && (maxRework === null || completedRounds < maxRework)) {
      if (stopControl?.requested) throw new DispatchStopped();
      const roundIdx = completedRounds + 1;
      const roundKey = String(roundIdx);
      const mutationsBeforeRound = countDiskMutations();
      const roundState: ReworkRoundState = state.reworkRounds[roundKey] ?? (state.reworkRounds[roundKey] = {
        revisionStarted: false,
        reworkReports: {},
        revisedCandidate: null,
        review: null,
      });
      persistProgress();

      const providers = [general, checker]
        .map(member => currentModel(member).provider)
        .filter(isExternalProvider);
      const needMinCalls = (!roundState.revisedCandidate ? (isExternalProvider(currentModel(general).provider) ? 1 : 0) : 0)
        + (isExternalProvider(currentModel(checker).provider) ? 1 : 0);
      const targetKeys = reworkTaskKeys?.length ? new Set(reworkTaskKeys) : null;
      const targetWorkers = workers.filter(worker => !targetKeys || targetKeys.has('worker:' + worker.id + ':work'));
      const targetLeaders = leaders.filter(lead => !targetKeys || targetWorkers.some(worker => worker.leaderId === lead.id));
      const fullTeamReworkCalls = needMinCalls
        + targetLeaders.filter(lead => isExternalProvider(currentModel(lead).provider)).length
        + targetWorkers.filter(worker => isExternalProvider(currentModel(worker).provider)).length;
      const budgetBlocked = needMinCalls > 0 && cloud && !cloud.unlimited
        && (cloud.remaining < needMinCalls || providers.some(provider => !cloud.providers.has(provider)));
      if (budgetBlocked) {
        notes += '\n本轮调用预算不足以完成自动返工和复审。';
        break;
      }

      if (!roundState.revisionStarted) {
        roundState.revisionStarted = true;
        state.revisionStarted = true;
        this.push(id, checker.id, general.id, 'REVISION_REQUEST', roundIdx > 1 ? `【第 ${roundIdx} 轮自动返工】\n${notes}` : notes);
        persistProgress();
      }

      try {
        if (!roundState.revisedCandidate) {
          if (!roundState.reworkReports) roundState.reworkReports = {};
          roundState.workerRevisions ??= {};
          const canRunTeamRework = !cloud || cloud.unlimited || cloud.remaining >= fullTeamReworkCalls;
          if (targetKeys && !canRunTeamRework) {
            notes += '\n剩余调用预算不足以完成指定子任务的返工与复审。';
            break;
          }
          if (canRunTeamRework) {
            const reworkSettlements = await Promise.allSettled(leaders.map(async lead => {
              if (roundState.reworkReports![lead.id]) return;
              if (scheduler.isStopped) throw new DispatchStopped();
              const owner = membersById(leaders, state.areas[lead.id]?.ownerId ?? null) ?? lead;
              const areaWorkers = workers.filter(worker => worker.leaderId === lead.id && (!targetKeys || targetKeys.has('worker:' + worker.id + ':work')));
              if (targetKeys && !areaWorkers.length) return;
              const reworkBrief = `审查 AI 要求第 ${roundIdx} 轮自动返工，请按以下审查意见重新执行或补齐遗漏项：\n${notes.slice(0, 1400)}`;
              this.push(id, general.id, owner.id, 'ASSIGN', reworkBrief);
              const wSettlements = await Promise.allSettled(areaWorkers.map(async worker => {
                assertNotStopped();
                if (roundState.workerRevisions![worker.id]) return;
                this.push(id, owner.id, worker.id, 'ASSIGN', reworkBrief);
                const taskKey = 'worker:' + worker.id + ':rework' + (roundIdx === 1 ? '' : ':r' + roundIdx);
                const previous = state.areas[lead.id]?.workerResults?.[worker.id]?.answer ?? '';
                const result = await executeWorker(worker, taskKey, '按审查意见返工执行',
                  '只处理指定任务与对应验收问题。保留队友已完成的文件。若核查并验证你负责的路径后确认无问题且无需改码，请明确写出「经核实 <负责文件路径> 无需修改」并附核查/测试结论。\n'
                  + reworkBrief + '\n用户目标：' + keepPromptEnds(combinedPrompt, 800)
                  + '\n上一版产出：' + previous.slice(0, 1000), owner, [...areaWorkers, owner, ...leaders]);
                if (!result) {
                  if (targetKeys) throw new StudioError('TEAM_INCOMPLETE', '指定返工任务未完成：' + worker.name);
                  return;
                }
                roundState.workerRevisions![worker.id] = '【' + memberBadge(result.member) + ' 返工产出】\n' + result.answer;
                this.push(id, result.member.id, owner.id, 'REPORT', result.answer);
                persistProgress();
              }));
              const workerReworkOutputs = areaWorkers.map(worker => roundState.workerRevisions![worker.id]).filter(Boolean);
              for (const s of wSettlements) {
                if (s.status === 'rejected' && !(s.reason instanceof DispatchStopped)) throw s.reason;
              }
              if (firstStop) throw firstStop;
              const leadTaskKey = roundIdx === 1 ? `lead:${lead.id}:rework-report` : `lead:${lead.id}:rework-report:r${roundIdx}`;
              const leadRework = await scheduler.run(() =>
                route(
                  owner,
                  general,
                  leaders,
                  roundIdx === 1 ? '复核并汇报返工结果' : `复核并汇报第 ${roundIdx} 轮返工结果`,
                  `请核对以下返工产出并向总负责人汇报。\n用户目标：${keepPromptEnds(combinedPrompt, 800)}\n审查意见：${notes.slice(0, 1000)}\n成员返工产出：\n${workerReworkOutputs.join('\n\n').slice(0, 3500)}`,
                  leadTaskKey,
                  { readOnly: Boolean(targetKeys || integration) },
                ),
              );
              if (leadRework) {
                roundState.reworkReports![lead.id] = leadRework.answer;
                state.reworkReports = { ...roundState.reworkReports };
                this.push(id, leadRework.member.id, general.id, 'REPORT', leadRework.answer);
                persistProgress();
              }
            }));
            if (firstStop) throw firstStop;
            for (const s of reworkSettlements) {
              if (s.status === 'rejected' && !(s.reason instanceof DispatchStopped)) throw s.reason;
            }
          }
          const reworkSummaryText = leaders
            .map(lead => roundState.reworkReports?.[lead.id])
            .filter((r): r is string => typeof r === 'string')
            .join('\n\n');
          const latestEvidence = buildBackendEvidence();
          const revisionInput = '按审查意见修订最终给用户的回应，只输出面向用户的完整最终回答与结果（采用清晰的 GitHub 风格 Markdown 排版，善用小标题、加粗、列表、表格、行内代码与可点击文件链接 [文件名](相对路径)），不要夹杂内部思考、系统编号和行动步骤，并确保正文和结尾完整无截断。'
            + '\n用户的话：' + keepPromptEnds(combinedPrompt, 800)
            + '\n审查意见：' + notes.slice(0, 1500)
            + '\n上一版回应：' + candidate.slice(0, 4000)
            + (reworkSummaryText ? '\n\n团队本次返工最新汇报：\n' + reworkSummaryText.slice(0, 3000) : '')
            + (latestEvidence ? '\n\n平台记录的后台真实流转日志（供你核实事实，不要原样照搬给用户）：\n' + latestEvidence.slice(0, 2500) : '');
          const revTaskKey = roundIdx === 1 ? 'general:revision' : `general:revision:r${roundIdx}`;
          const targetedWorkerIds = new Set(
            [...(targetKeys ?? [])].map(key => /^worker:([^:]+):work$/.exec(key)?.[1]).filter((x): x is string => Boolean(x)),
          );
          const targetedPaths = [...targetedWorkerIds].flatMap(mid => memberOwnedPaths.get(mid) ?? []);
          const discoveredTests = workDir ? discoverTestPaths(workDir) : [];
          const isTargetedRework = Boolean(targetKeys && canRunTeamRework);
          const revisionOwnedPaths = isTargetedRework && targetedPaths.length
            ? [...new Set([...targetedPaths, 'test', 'tests', '__tests__', ...discoveredTests])]
            : undefined;
          const revisionReadOnly = !writeProject || (isTargetedRework && !revisionOwnedPaths);
          const deltaRevisionInput = `请基于你当前会话上下文直接按以下返工/门禁意见精准修复代码、补齐缺失的回归测试并重跑验证，完成后输出简洁的最终交付说明（不要生成临时交接文档）：\n\n【本轮打回原因】\n${notes.slice(0, 2200)}`;
          const revised = await scheduler.run(() =>
            ask(general, selfCheck ? null : checker, roundIdx === 1 ? '根据检查结果自动返工' : `根据检查结果第 ${roundIdx} 轮返工`, revisionInput, revTaskKey, {
              extraOwnedPaths: revisionOwnedPaths,
              strictOwnedPaths: Boolean(revisionOwnedPaths),
              readOnly: revisionReadOnly,
              deltaInput: deltaRevisionInput,
            }),
          );
          const cleanRevised = cleanUserReply(revised.answer);
          roundState.revisedCandidate = cleanRevised;
          state.revisedCandidate = cleanRevised;
          candidate = cleanRevised;
          persistProgress();
        } else {
          candidate = roundState.revisedCandidate;
        }
        if (!roundState.review) {
          roundState.review = await assess(`reviewer:assess${roundIdx + 1}`, roundIdx);
        }
        ({ decision, notes, canRevise, reworkTaskKeys } = roundState.review);
        state.lastReview = roundState.review;
        completedRounds = roundIdx;
        state.reworkRound = completedRounds;
        persistProgress();
        if (canRevise && currentWorkMode === 'work' && workDir) {
          const mutationsAfterRound = countDiskMutations();
          if (mutationsAfterRound <= mutationsBeforeRound) {
            consecutiveNoMutationRounds += 1;
            if (consecutiveNoMutationRounds >= 2) {
              notes += '\n\n【自动止损】连续 2 轮自动返工未在磁盘产生任何文件新增/修改，已自动停止继续返工以防空耗 Token，请查看工具执行或权限日志排查阻塞原因。';
              canRevise = false;
              break;
            }
          } else {
            consecutiveNoMutationRounds = 0;
          }
        }
      } catch (error) {
        if (error instanceof PauseStop || error instanceof DispatchStopped || (error instanceof StudioError && error.code === 'RUN_STOPPED') || stopControl?.requested) throw error;
        notes += '\n自动返工或复审中断：' + (error instanceof StudioError ? error.message : '模型调用异常。');
        canRevise = false;
        break;
      }
    }

    if (stopControl?.requested) throw new DispatchStopped();

    while (hasPendingSteer() || state.steerReview) {
      if (hasPendingSteer() && !state.steerReview?.needsExecution) {
        const latest = this.studio.store.deliverables(projectId, id)[0];
        const latestVersion = latest ? this.studio.store.deliverable(projectId, id, { versionNo: latest.versionNo }) : undefined;
        state.steerReview = {
          candidate: state.steerReview?.candidate ?? candidate,
          round: (latestVersion?.reworkRound ?? completedRounds) + 1,
          needsExecution: true,
        };
        persistProgress();
      }
      const correction = state.steerReview!;
      if (correction.needsExecution) {
        correction.candidate = await applyRemainingSteers(correction.candidate, !hasPendingSteer());
        correction.needsExecution = false;
        persistProgress();
      }
      candidate = correction.candidate;
      const verdict = await assess('reviewer:steer:' + correction.round, correction.round);
      ({ decision, notes } = verdict);
      state.reworkRounds[String(correction.round)] = {
        revisionStarted: true, reworkReports: {}, revisedCandidate: candidate, review: verdict,
      };
      state.lastReview = verdict;
      state.revisedCandidate = candidate;
      state.reworkRound = correction.round;
      delete state.steerReview;
      persistProgress();
    }
    // A resumed checkpoint can already contain a verdict. Bind it to the latest saved, verified candidate.
    if (localDelivery) {
      const latest = this.studio.store.deliverables(projectId, id)[0];
      const version = latest && this.studio.store.deliverable(projectId, id, { versionNo: latest.versionNo });
      if (decision === 'APPROVE' && (!version || version.reviewStatus !== 'approved' || deliveryBlocked(version.testEvidence)
        || version.approvalMeta.candidateHash !== createHash('sha256').update(candidate).digest('hex'))) {
        decision = 'REJECT';
        candidate = notes = '未找到与当前成果一致且已通过平台验证和审查的交付版本。';
      } else if (version && deliveryBlocked(version.testEvidence)) {
        candidate = '本次交付未通过平台检查。' + (version.testEvidence.gateReason || version.testEvidence.summary);
      }
    }
    finishRun(decision === 'APPROVE' ? 'APPROVED' : 'REJECTED', candidate, { reviewerId: checker.id, notes });
  }

  export(projectId: string, runId: string) {
    const row = this.studio.store.db.prepare("SELECT artifact FROM studio_runs WHERE id=? AND project_id=? AND state IN ('COMPLETED','APPROVED')")
      .get(runId, projectId);
    if (!row || typeof row.artifact !== 'string') throw new StudioError('NO_APPROVAL', '可导出已完成的单人成果或通过审查的团队成果。');
    return row.artifact;
  }
}

function membersById(list: Member[], id: string | null): Member | undefined {
  if (!id) return undefined;
  return list.find(item => item.id === id);
}
