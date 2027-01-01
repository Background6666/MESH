export const roles = ['GENERAL_LEADER', 'REVIEWER', 'LEADER', 'PARTICIPANT'] as const;
export type Role = typeof roles[number];
export const roleNames: Record<Role, string> = {
  GENERAL_LEADER: '总负责人',
  REVIEWER: '审查人',
  LEADER: '普通负责人',
  PARTICIPANT: '参与者',
};

export const externalProviders = ['codex', 'claude-code', 'antigravity', 'openai-api', 'anthropic-api', 'gemini-api', 'deepseek-api', 'grok-build', 'compatible-api', 'deepseek-harness', 'minimax-code'] as const;
export type ExternalProvider = typeof externalProviders[number];
// ACP agent harnesses. Not model APIs: no API key, no MESH-side pay-per-use billing (usage is the vendor account's own
// plan inside MESH-Probe). They run only through the verified MESH-Probe route; there is no host execution path.
// Billing is independent of the transport. The default DeepSeek account model spends platform credit over ACP.
export function defaultsToPayg(provider?: string): boolean {
  return provider === 'deepseek-harness' || Boolean(provider?.endsWith('-api'));
}

export const harnessProviders = ['deepseek-harness', 'minimax-code'] as const;
export type HarnessProvider = typeof harnessProviders[number];
export function isHarnessProvider(value: unknown): value is HarnessProvider {
  return harnessProviders.some(provider => provider === value);
}
export type Provider = 'mock' | 'ollama' | ExternalProvider;
export function isExternalProvider(value: unknown): value is ExternalProvider {
  return externalProviders.some(provider => provider === value);
}
export type ModelSettings = {
  name: string;
  provider: Provider;
  model: string;
  port: number;
  temperature: number;
  maxOutput: number;
  timeoutMs: number;
};
export type WorkMode = 'chat' | 'work';
export type PermissionLevel = 'read_only' | 'research' | 'workspace' | 'full_access' | 'custom';
export type PolicyDecision = 'allow' | 'ask' | 'deny';
export type PermissionAction =
  | 'file_read'
  | 'file_search'
  | 'file_write'
  | 'file_delete'
  | 'git_read'
  | 'git_write'
  | 'git_push'
  | 'command_build_test'
  | 'command_shell'
  | 'network'
  | 'external_tool';

export type CustomPermissionPolicy = {
  rules?: Partial<Record<PermissionAction, PolicyDecision>>;
  publicWebOnly?: boolean;
  allowedDirs?: string[];
  allowedCommandCategories?: Array<'build' | 'test' | 'lint' | 'git_read' | 'git_write' | 'general'>;
  allowedNetworkHosts?: string[];
};

export type BudgetTier = 'lean' | 'standard' | 'deep';
export type ToolMode = 'platform' | 'hybrid_native_search' | 'native_full';
export type ExecutionMode = 'auto' | 'fast_direct' | 'team' | 'smart';
export type CheckMode = 'project' | 'self' | 'independent';

export type RunOptions = {
  enableReview?: boolean;
  enableSummary?: boolean;
  /** Only the desktop iteration coordinator sets this. Never taken from a dispatch request. */
  iterationBindings?: Record<string, AccountBinding>;
  /** Internal runner entry only. The public desktop API does not deserialize this. */
  teamFileScope?: { taskId: string; paths: string[] };
  sessionTargetMemberId?: string;
  /** Only set by the explicit desktop session-development action. */
  sessionDevelopment?: boolean;
  untrustedTrigger?: boolean;
  autoWorktree?: boolean;
  executionMode?: ExecutionMode;
  checkMode?: CheckMode;
  permissionLevel?: PermissionLevel;
  customPolicy?: CustomPermissionPolicy | null;
  budgetTier?: BudgetTier;
  customTokenBudget?: number | null;
  toolMode?: ToolMode;
  allowNativeSubagents?: boolean;
  allowHostWide?: boolean;
  requirePlanApproval?: boolean;
  deadlineMinutes?: number | null;
  deadlineAt?: string | null;
  /** 独立审查未通过后的最大自动返工轮次：0=不自动返工，正整数=最多N轮，null=无上限（默认2） */
  maxReworkRounds?: number | null;
  /** 无人值守自动触发（例如定时任务）：未开启自动增员时不阻塞在人工审批 */
  unattended?: boolean;
  /** 未经显式确认时禁止调用按量付费账号或自动切到按量备用账号 */
  disallowPayg?: boolean;
};

export type RunWorktreeStatus = 'active' | 'merged' | 'conflict' | 'discarded' | 'preserved';

export type SelfVerifyStatus = 'passed' | 'failed' | 'timed_out' | 'pending_verification';

export type StepOperationAction = 'file_write' | 'file_delete' | 'command' | 'external_call' | 'step_exec';
export type StepOperationStatus = 'started' | 'committed' | 'verified' | 'uncertain' | 'failed';

export type StepOperation = {
  opId: string;
  runId: string;
  projectId: string;
  stepKey: string;
  actionType: StepOperationAction;
  targetPath: string;
  expectedHash: string | null;
  status: StepOperationStatus;
  result: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
};

export type DeliverableTestEvidence = {
  sceneImage?: import('./local-godot-proof.ts').SceneImage;
  summary: string;
  report: string;
  failed: boolean;
  status?: SelfVerifyStatus;
  gateBlocked?: boolean;
  gateReason?: string | null;
  commitHash?: string | null;
  uncommittedFiles?: string[];
  durationMs?: number;
  checks: Array<{ command: string; exitCode: number | null; output: string; status?: SelfVerifyStatus; durationMs?: number; timedOut?: boolean }>;
  commandLogs: Array<{ id: string; command: string; exitCode: number | null; summary: string; output: string; durationMs: number; createdAt: string }>;
  truncated: boolean;
};

export type DeliverableApprovalMeta = {
  submitEventId: number;
  candidateHash: string;
  snapshotIds: string[];
  snapshotTree?: string;
  snapshotCursor: number;
  fileChangeCursor: number;
  commandCursor: number;
  coverageNotes: string[];
  review?: { reviewerId: string; method?: 'self' | 'independent'; decision: 'APPROVE' | 'REJECT'; notes: string; canRevise: boolean; reviewedAt: string; reworkTaskKeys?: string[] };
};

export type DeliverableVersionSummary = {
  id: string;
  projectId: string;
  runId: string;
  versionNo: number;
  reworkRound: number;
  commitHash: string | null;
  summary: string;
  changedFileCount: number;
  testSummary: string;
  reviewStatus: 'pending' | 'approved' | 'rejected';
  checkMethod?: 'self' | 'independent' | null;
  createdAt: string;
};

export type DeliverableVersion = DeliverableVersionSummary & {
  changedFiles: Array<{ path: string; action: 'CREATE' | 'MODIFY' | 'DELETE' }>;
  diffText: string;
  diffTruncated: boolean;
  testEvidence: DeliverableTestEvidence;
  approvalMeta: DeliverableApprovalMeta;
};

export type WorktreeMergePreview = {
  targetCommit: string;
  taskCommit: string;
  files: string[];
  stat: string;
  mergeable: boolean;
  canMerge: boolean;
  conflictFiles: string[];
  reason: string | null;
};

export type RunWorktree = {
  runId: string;
  projectId: string;
  baseCommit: string;
  baseBranch: string;
  repoPath: string;
  branchName: string;
  worktreePath: string;
  status: RunWorktreeStatus;
  changedFiles: string[];
  conflictFiles: string[];
  mergePreview: WorktreeMergePreview | null;
  createdAt: string;
  updatedAt: string;
};

export type SessionCumulativeUsage = { input: number; output: number; cached: number };
export type Model = ModelSettings & { id: string };
export type CodexProjectBinding = { id: string; pool: string; home: string };
export type ModelProgressEvent =
  | { kind:'client_write' }
  | { kind:'activity' }
  | { kind:'reasoning' }
  | { kind:'answer'; chars:number }
  | { kind:'tokens'; tokens:number };

export type ModelExecution = {
  onProgress?: (event:ModelProgressEvent)=>void;
  // Absolute time owned by the workflow's cancellation timer for a timed, solo read-only reply.
  cliDeadlineMs?: number;
  baseUrl?: string;
  manualModels?: string[];
  codexHome?: string;
  claudeHome?: string;
  apiKey?: string;
  effort?: string;
  signal?: AbortSignal;
  toolMode?: ToolMode;
  workDir?: string | null;
  allowNativeSubagents?: boolean;
  maxTurns?: number;
  maxOutputTokens?: number;
  projectOnly?: boolean;
  isolatedCodexAccount?: CodexProjectBinding;
  requireIsolatedClaude?: boolean;
  persistSession?: boolean;
  resumeSessionId?: string | null;
  requireResume?: boolean;
  resumeFallbackPrompt?: string;
  previousSessionUsage?: SessionCumulativeUsage | null;
  trustedProtocol?: string;
  platformFileReply?: boolean;
  chatMessages?: Array<Record<string, unknown>>;
};
export type AccountBinding = { providerId: Provider; accountId: string; modelId: string; effort: string };
export type BackupBinding = AccountBinding & { autoSwitchOnQuota: boolean; costLimitUsd: number | null };
// 'auto' keeps the historical behaviour (rank every connected account); 'pool' restricts auto-staffing
// to the exact account/model/effort triples the project creator picked in advance.
export type StaffingPoolMode = 'auto' | 'pool';
// fillAll: when reinforcement is triggered, every usable candidate joins once, in the creator's order (bounded by seats).
export type StaffingPool = { mode: StaffingPoolMode; candidates: AccountBinding[]; fillAll?: boolean };
export type Project = {
  enableReview?: boolean;
  enableSummary?: boolean;
  allowedExternalPaths?: string[];
  pluginManifests?: string[];
  id: string;
  name: string;
  goal: string;
  workspaceDir?: string | null;
  workMode?: WorkMode;
  instructions?: string | null;
  autoStaffing?: boolean;
  autoFallbackAccounts?: boolean;
  staffingPool?: StaffingPool;
};
export type MemberSettings = {
  name: string;
  role: Role;
  function: string;
  modelId: string;
  effort?: 'low' | 'medium' | 'high' | null;
  leaderId?: string | null;
};
export type Member = MemberSettings & { id: string; projectId: string };
export type Usage = { input: number | null; output: number | null; cached?: number | null };
export type ModelResponse = Usage & {
  answer: string;
  toolMode?: ToolMode;
  sessionId?: string | null;
  sessionResumed?: boolean;
  cumulativeSessionUsage?: SessionCumulativeUsage | null;
  assistantMessage?: Record<string, unknown>;
  toolCallIds?: string[];
};
export type ModelContext = {
  project: Project;
  member: Member;
  prompt: string;
  permissionLevel?: PermissionLevel;
  budgetTier?: BudgetTier;
  execution?: ModelExecution;
};

export type PauseKind = 'QUOTA' | 'BUDGET' | 'AUTH' | 'CLI' | 'USER' | 'LOOP' | 'APPROVAL' | 'ERROR' | 'DEADLINE';

export type QuotaWindow = {
  id: string;
  label: string;
  remainingPercent: number | null;
  usedPercent: number | null;
  resetAt: string | null;
  exhausted: boolean;
  group?: string | null;
};

export type ProviderQuota = {
  provider: ExternalProvider;
  checkedAt: string;
  source: 'official' | 'unavailable';
  available: boolean | null;
  resetAt: string | null;
  windows: QuotaWindow[];
  note?: string;
};

export type StudioErrorMeta = {
  worktree?: RunWorktree;
  recoveryHint?: string;
  resetAt?: string | null;
  retryAfterMs?: number | null;
  detail?: string | null;
  provider?: string | null;
  // HARNESS_DENIED only: which MESH-Probe check refused (src/agent-harness.ts HarnessStage).
  stage?: string;
};

export class StudioError extends Error {
  readonly code: string;
  readonly meta?: StudioErrorMeta;

  constructor(code: string, message: string, meta?: StudioErrorMeta) {
    super(message);
    this.name = 'StudioError';
    this.code = code;
    this.meta = meta;
  }
}

export function pauseKindForError(error: unknown): PauseKind {
  if (!(error instanceof StudioError)) return 'ERROR';
  if (error.code === 'MODEL_QUOTA') return 'QUOTA';
  if (error.code === 'CLOUD_CALL_LIMIT' || error.code === 'TOKEN_BUDGET_EXCEEDED' || error.code === 'BACKUP_COST_LIMIT') return 'BUDGET';
  if (error.code === 'LOOP_DETECTED') return 'LOOP';
  if (error.code === 'APPROVAL_DENIED') return 'APPROVAL';
  if (error.code === 'MODEL_AUTH' || error.code === 'CLOUD_NOT_AUTHORIZED') return 'AUTH';
  if (['MODEL_CLI', 'MODEL_OFFLINE', 'MODEL_CONNECTION', 'MODEL_TIMEOUT', 'MODEL_HTTP', 'MODEL_RESPONSE', 'MODEL_BUSY'].includes(error.code)) {
    return 'CLI';
  }
  return 'ERROR';
}

export function requiredText(value: string, label: string, max: number): string {
  const cleaned = typeof value === 'string' ? value.trim() : '';
  if (!cleaned || cleaned.length > max) {
    throw new StudioError('INVALID_INPUT', `${label}需要填写，最多 ${max} 个字符。`);
  }
  return cleaned;
}

export function intBetween(value: number, label: string, min: number, max: number): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new StudioError('INVALID_INPUT', `${label}需要是 ${min} 到 ${max} 之间的整数。`);
  }
  return value;
}
