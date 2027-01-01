import { defaultsToPayg } from './types.ts';
import { inspectSessions, saveSharedNote, startLinkedDevelopment } from './session-board.ts';
import { accountReadiness } from './account-readiness.ts';
import { checkClaudeProjectRuntime, checkCodexProjectRuntime, codexProjectGate, requireConnectedCodex, localProjectGate, withProjectStatus } from './project-native.ts';
import { diagnoseClaudeRuntime } from './agent-diagnostics.ts';
import { buildDiagnosticExport } from './diagnostic-export.ts';
import { FaultReports } from './fault-reports.ts';
import { createServer, request } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { Studio } from './studio.ts';
import { Workflow } from './workflow.ts';
import { ProjectUi } from './project-ui.ts';
import { ScheduleManager } from './schedules.ts';
import { Triggers } from './triggers.ts';
import { Notifications } from './notifications.ts';
import { GmailInbox } from './gmail-inbox.ts';
import { BrowserAgent } from './browser-agent.ts';
import { MeshCore } from './mesh-core.ts';
import { exportDelivery } from './delivery-export.ts';
import type { ScheduleRunOptions } from './schedules.ts';
import { startGoogleAvatar, finishGoogleAvatar, googleAvatarCallbackPath, googleAvatarStatus } from './google-avatar.ts';
import { allProviderQuotas, configuredExternalModel, connectDetectedClients, connectExternal, desktopInstallations, externalClients, externalStatus, grokBuildAvailability, harnessAvailability, openOfficialAuthUrlWithInfo, probeAntigravityAcp } from './external.ts';
import { harnessProviders, intBetween, isExternalProvider, isHarnessProvider, roles, StudioError } from './types.ts';
import type { AccountBinding, BackupBinding, BudgetTier, CustomPermissionPolicy, MemberSettings, Model, PermissionLevel, RunOptions, WorkMode } from './types.ts';
import type { ModelAdapter } from './models.ts';
import type { Provider } from './types.ts';
import { browseLocalDirectories, createLocalDirectory, openWorkspaceTarget, pickFolderDialog, readWorkspaceFile } from './workspace.ts';
import { harnessMatrix } from './harness.ts';
import { normalizePermissionLevel, normalizeToolMode } from './policy.ts';
import { normalizeBudgetTier } from './budget.ts';
import {
  BlockerHub,
  extractProjectBlockers,
  isLoopback,
  MobileBridge,
  mobileCookie,
  validateRequestSecurity,
  validateSessionCsrf,
} from './mobile-bridge.ts';
import type { BlockerAction, BlockerEvent, SnapshotLike } from './mobile-bridge.ts';
import { rankAccountModels } from './model-recommendations.ts';
import { accountQuotaState, quotaReasons, shortWindowPattern } from './accounts.ts';
import { MemoryValidationError, parseMemoryScope, readMemoryCommand } from './memory.ts';
import { MobileLink } from './mobile-link.ts';
import type { MobileSession } from './mobile-bridge.ts';
import { platformVersion } from './runtime-context.ts';
import { compatiblePresets } from './api-presets.ts';
import { AgentChecks, agentAdapters, agentProbeNotice, loadAgentAdapterConfig, localAgentGate, probeSpendsQuota, unregisterConfigAdapters } from './agent-check.ts';
import type { AgentCheck, AgentCheckDeps } from './agent-check.ts';
import { agentSandboxDistro } from './agent-sandbox-config.ts';
import { SelfUpdate, findInstall } from './self-update.ts';
import { localDirectorChat, directorCatalog } from './local-director.ts';
import { SelfIteration } from './self-iteration.ts';
import { Reminders } from './reminders.ts';
import { HARNESS_SPECS, HarnessRuntime } from './agent-harness.ts';
import { setAcpHarnessRoute, setNativeHarnessRoute } from './harness-route.ts';
import type { AcpHarnessRoute } from './harness-route.ts';
import { combineAcpRoutes, describeAcp, guardAcp } from './harness-readiness.ts';
import { createDshHostAcpRoute, dshHostAvailable } from './dsh-host-harness.ts';
import { dshText } from './text-channel.ts';
import { listNativeSessions, locateNativeSession } from './native-sessions.ts';
import type { NativeSessionCandidate } from './native-sessions.ts';
import { matchProjectByQuery } from './handoff-context.ts';

// MESH-Probe native route for project-scoped Codex / Claude Code runs (src/agent-harness.ts). Only on a Windows host
// with MESH_AGENT_SANDBOX=wsl:<distro>; otherwise nothing is registered and those runs keep MESH platform tools.
// The same runtime also serves the ACP harness providers (DeepSeek Harness, MiniMax Code): model catalog, status and
// task calls. Without it they show "未配置 MESH-Probe" and nothing is started.
let harnessRuntime: HarnessRuntime | null = null;
async function enableHarnessRoute() {
  setNativeHarnessRoute(null);
  setAcpHarnessRoute(null);
  harnessRuntime = null;
  const distro = agentSandboxDistro();
  // Windows ACP is catalog-only. Model-only chat has a separate driver with no agent runtime.
  const hostDsh = dshHostAvailable() ? createDshHostAcpRoute() : null;
  let sandboxAcp: AcpHarnessRoute | null = null;
  if (distro) {
    const { wslHarnessTransport } = await import('./agent-sandbox-wsl.ts');
    const lookup = studio.accounts.get.bind(studio.accounts);
    const runtime = new HarnessRuntime({
      transport: wslHarnessTransport(distro),
      verifyCodex: async (binding, signal) => {
        requireConnectedCodex(binding, lookup);
        await checkCodexProjectRuntime(distro, binding, signal);
        requireConnectedCodex(binding, lookup);
      },
      verifyClaude: signal => checkClaudeProjectRuntime(distro, signal),
      evidence: provider => agentChecks.probeEvidence(provider),
      audit: receipt => { try { studio.store.event('HARNESS_RECEIPT', receipt); } catch {} },
    });
    harnessRuntime = runtime;
    studio.codexProjectGate = codexProjectGate(agentChecks, runtime, runtime.verifyCodexBinding.bind(runtime));
    studio.claudeProjectGate = localProjectGate(agentChecks, runtime);
    studio.prepareAcpProject = async (provider, signal) => { await runtime.grant(provider, 'execute', signal); };
    setNativeHarnessRoute(runtime.route());
    sandboxAcp = runtime.acpRoute();
  }
  setAcpHarnessRoute(hostDsh ? combineAcpRoutes(sandboxAcp, hostDsh, provider => Boolean(agentChecks.probeEvidence(provider))) : sandboxAcp);
  harnessStates.clear();
  harnessStatesAt = 0;
  if (harnessRuntime) await harnessRuntime.warm(['codex', 'claude-code', ...configuredAgentProviders().filter(isHarnessProvider)]);
}

// Detection only ever runs for an execution tool the user has added as an account or a model, or for an agent the
// operator registered through MESH_AGENT_ADAPTERS (capped at read_only by agent-check, whatever it reports).
function configuredAgentProviders() {
  return [...new Set([...studio.accounts.list().map(account => String(account.providerId)), ...studio.models().map(model => String(model.provider)),
    ...agentAdapters().filter(adapter => adapter.source === 'config').map(adapter => adapter.id)])];
}
let agentAdapterErrors: string[] = [];
// Re-reads MESH_AGENT_ADAPTERS on every start. A malformed value registers nothing and is reported, never guessed at.
function loadConfiguredAdapters() {
  unregisterConfigAdapters();
  agentAdapterErrors = [];
  const raw = process.env.MESH_AGENT_ADAPTERS;
  if (!raw) return;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { agentAdapterErrors = ['MESH_AGENT_ADAPTERS 不是有效的 JSON，未登记任何外部 Agent。']; return; }
  agentAdapterErrors = loadAgentAdapterConfig(parsed).errors;
}
// The adapter contract shown in the account panel. It states how each agent is launched and the most it can reach;
// the level actually granted is still the one in /api/agent-checks.
function agentAdapterView() {
  return { adapters: agentAdapters().map(adapter => ({ id: adapter.id, name: adapter.name, kind: adapter.kind, launch: adapter.launch,
    cost: adapter.cost, ceiling: adapter.ceiling, ceilingReason: adapter.ceilingReason, refusal: adapter.refusal, source: adapter.source,
    authorized: Boolean(adapter.authorization), invocable: adapter.invocable, invocation: adapter.invocation,
    // ACP harnesses: what MESH would launch and whether a task can reach it. integrated=false is an adapter prototype.
    ...(adapter.kind === 'harness' && Object.hasOwn(HARNESS_SPECS, adapter.id) ? (() => {
      const spec = HARNESS_SPECS[adapter.id as keyof typeof HARNESS_SPECS];
      // runtime: what the live MESH-Probe preflight and evidence say right now. Only 'ready' means a task can run it.
      const runtime = harnessStates.get(adapter.id) ?? { state: 'unavailable', reason: '', level: 'refused' } as const;
      return { harness: { officialSource: spec.officialSource, acpArgs: spec.acpArgs ?? [], integrated: spec.integrated && adapter.invocable,
        ...describeAcp(adapter.id, runtime, dshHostAvailable()), ...textSummary(adapter.id) } };
    })() : {}) })), errors: agentAdapterErrors };
}

// Live MESH-Probe status of each ACP harness, refreshed before the adapter view is served. Without a registered route
// (no MESH-Probe configured) every harness is 'unavailable'; nothing is started on the host to find out.
const harnessStates = new Map<string, Awaited<ReturnType<typeof harnessAvailability>>>();
function harnessSummary(check: AgentCheck) {
  const id = check.provider;
  const state = harnessStates.get(id);
  if (!state) return {};
  const harness = {...describeAcp(id, state, dshHostAvailable()), ...textSummary(id)};
  // Keep the inventory and its historical evidence, but never report a stale grant as usable.
  return { harness, probeNotice: agentProbeNotice(id), uses: {
    chat: check.uses.chat && harness.canReadOnly,
    boss: check.uses.boss && harness.canReadOnly,
    execute: check.uses.execute && harness.canWriteBack,
  }};
}
let harnessStatesAt = 0;
let textModels:string[] = [];
function textSummary(id:string) {
  return id === 'deepseek-harness' ? {textOnly:{models:textModels, available:textModels.length>0,
    requiresPayg:true, localOnly:true, tools:false, workspace:false}} : {};
}
async function refreshHarnessStates(force = false) {
  // A preflight is a WSL round trip; the panel re-reads at most every 30 s unless a check was just run.
  if (!force && Date.now() - harnessStatesAt < 30_000 && harnessStates.size) return;
  const driver = studio.textDrivers.get('deepseek-harness');
  textModels = driver && studio.accounts.list().some(a=>a.providerId==='deepseek-harness' && a.status==='connected')
    ? await driver.catalog().catch(()=>[]) : [];
  for (const id of harnessProviders) {
    try {
      const found = await harnessAvailability(id);
      harnessStates.set(id, found);
    } catch { harnessStates.set(id, { state: 'sandbox', reason: '', level: 'refused' }); }
  }
  harnessStatesAt = Date.now();
}

const publicDir = fileURLToPath(new URL('../web/', import.meta.url));
// Uninstalled development trees must never default to the live database or listeners.
const installedLayout = findInstall(fileURLToPath(new URL('.', import.meta.url)));
const installed = typeof installedLayout !== 'string';
const stateDir = process.env.AI_STUDIO_HOME || (installed ? installedLayout.dataDir : join(homedir(), '.mesh-dev', 'data'));
const port = Number(process.env.AI_STUDIO_PORT || (installed ? 41842 : 42842));
const mobilePort = Number(process.env.AI_STUDIO_MOBILE_PORT || (installed ? 41843 : 42843));
const origin = `http://127.0.0.1:${port}`;
const ollamaPort = 11434;
const catalog = [
  { tag: 'qwen3:4b', name: 'Qwen3 4B', size: '约 2.5 GB', license: 'Apache 2.0', summary: '中文、规划和日常协作' },
  { tag: 'qwen3:1.7b', name: 'Qwen3 1.7B', size: '约 1.4 GB', license: 'Apache 2.0', summary: '轻量模型，适合先试用' },
];
const downloads = new Map<string, { state: string; message: string; percent: number }>();
let studio: Studio;
let mobileLink: MobileLink;
let projectUi: ProjectUi;
const faultReports = new FaultReports(stateDir);
let workflow: Workflow;
let schedules: ScheduleManager;
let triggers: Triggers;
let notifications: Notifications;
let gmailInbox: GmailInbox;
let oauthBrowser = openOfficialAuthUrlWithInfo;
let googleAvatarRequest = fetch;
let browserAgent: BrowserAgent;
let meshCore: MeshCore;
let agentChecks: AgentChecks;
let selfUpdate: SelfUpdate;
let iteration: SelfIteration;
let reminders: Reminders;
let mobile: MobileBridge;
let blockerHub: BlockerHub;

const validPermissionLevels = new Set<PermissionLevel>(['read_only', 'research', 'workspace', 'full_access', 'custom']);
const validBlockerActions = new Set<BlockerAction>(['approve', 'reject', 'add_budget', 'switch_resume', 'stop']);

function collectProjectBlockers(projectId: string): BlockerEvent[] {
  const snap = workflow.snapshot(projectId);
  return extractProjectBlockers(snap as SnapshotLike, { dismissedIds: blockerHub?.getDismissedSet() });
}

function collectAllBlockers(): BlockerEvent[] {
  const all: BlockerEvent[] = [];
  for (const project of studio.projects()) {
    try {
      all.push(...collectProjectBlockers(project.id));
    } catch {}
  }
  return all;
}

function parseDispatchOptions(input: Record<string, unknown>, context: { local: boolean }): ScheduleRunOptions {
  let permissionLevel: PermissionLevel | undefined;
  if (input.readOnly === true) {
    permissionLevel = 'read_only';
  } else if (typeof input.permissionLevel === 'string') {
    const rawPerm = input.permissionLevel === 'public_research' ? 'research' : input.permissionLevel;
    if (!validPermissionLevels.has(rawPerm as PermissionLevel)) {
      throw new StudioError('INVALID_INPUT', '无效的权限档位。');
    }
    permissionLevel = rawPerm as PermissionLevel;
  }

  let budgetTier: BudgetTier | undefined = typeof input.budgetTier === 'string'
    ? normalizeBudgetTier(input.budgetTier, 'standard')
    : undefined;
  let customTokenBudget: number | undefined = typeof input.customTokenBudget === 'number'
    ? input.customTokenBudget
    : undefined;

  if (input.budget !== undefined && input.budget !== null) {
    if (typeof input.budget === 'string') {
      if (input.budget === 'unlimited') {
        customTokenBudget = 0;
      } else {
        budgetTier = normalizeBudgetTier(input.budget, 'standard');
      }
    } else if (typeof input.budget === 'number' && Number.isFinite(input.budget)) {
      customTokenBudget = input.budget;
    } else if (typeof input.budget === 'object' && !Array.isArray(input.budget)) {
      const b = input.budget as Record<string, unknown>;
      const rawTier = b.tier ?? b.budgetTier;
      if (typeof rawTier === 'string') budgetTier = normalizeBudgetTier(rawTier, 'standard');
      const rawLimit = b.customTokenBudget ?? b.hardLimit;
      if (rawLimit === null || rawLimit === 'unlimited') customTokenBudget = 0;
      else if (typeof rawLimit === 'number' && Number.isFinite(rawLimit)) customTokenBudget = rawLimit;
    }
  }

  const allowHostWide = input.allowHostWide === true;
  if (allowHostWide && !context.local) {
    throw new StudioError('MOBILE_HOST_ACCESS_DENIED', '手机端不支持开启全机权限，请在桌面端操作。');
  }
  const effectiveAllowHostWide = permissionLevel === 'read_only' ? false : allowHostWide;

  return {
    ...(typeof input.autoWorktree === 'boolean' ? { autoWorktree: input.autoWorktree } : {}),
    ...(permissionLevel !== undefined ? { permissionLevel } : {}),
    ...(input.customPolicy !== undefined ? { customPolicy: input.customPolicy as CustomPermissionPolicy | null } : {}),
    ...(budgetTier !== undefined ? { budgetTier } : {}),
    ...(customTokenBudget !== undefined ? { customTokenBudget } : {}),
    // Preserve explicit cost restrictions on loopback too, including contradictory requests.
    ...(input.disallowPayg === true || input.allowPayg === false ? {disallowPayg:true} : {}),
    ...(input.toolMode === undefined ? {} : { toolMode: normalizeToolMode(input.toolMode) }),
    ...(input.executionMode === 'fast_direct' || input.executionMode === 'team' || input.executionMode === 'auto' || input.executionMode === 'smart'
      ? { executionMode: input.executionMode as 'auto' | 'fast_direct' | 'team' | 'smart' } : {}),
    ...(input.checkMode === 'project' || input.checkMode === 'self' || input.checkMode === 'independent'
      ? { checkMode: input.checkMode as 'project' | 'self' | 'independent' } : {}),
    ...(input.allowNativeSubagents !== undefined ? { allowNativeSubagents: Boolean(input.allowNativeSubagents) } : {}),
    ...(effectiveAllowHostWide ? { allowHostWide: true } : {}),
    ...(input.requirePlanApproval === true ? { requirePlanApproval: true } : {}),
    ...(input.maxReworkRounds !== undefined ? {
      maxReworkRounds: input.maxReworkRounds === null || input.maxReworkRounds === 'unlimited'
        ? null
        : Number(input.maxReworkRounds),
    } : {}),
    ...(input.deadlineMinutes !== undefined && input.deadlineMinutes !== null && input.deadlineMinutes !== ''
      ? { deadlineMinutes: Number(input.deadlineMinutes) } : {}),
    ...(typeof input.deadlineAt === 'string' && input.deadlineAt.trim()
      ? { deadlineAt: input.deadlineAt.trim() } : {}),
  };
}

function isMemberPayg(projectId: string, memberId: string): boolean {
  const member = studio.store.member(projectId, memberId);
  if (!member) return false;
  const binding = studio.accounts.binding(member.id)?.primary;
  if (binding) {
    try {
      return studio.accounts.get(binding.accountId).billingType === 'payg';
    } catch {
      return false;
    }
  }
  return defaultsToPayg(studio.store.model(member.modelId)?.provider);
}

// Older desktop clients believed DSH was flat-rate. Absence of consent must not spend their balance.
function hasDshMember(projectId: string): boolean {
  return studio.members(projectId).some(member => {
    const binding = studio.accounts.binding(member.id)?.primary;
    return (binding?.providerId ?? studio.store.model(member.modelId)?.provider) === 'deepseek-harness';
  });
}

function billingConsent(projectId: string, input: Record<string, unknown>, local: boolean): boolean | undefined {
  if (input.disallowPayg === true || input.allowPayg === false) return false;
  if (input.allowPayg === true) return true;
  return local && !hasDshMember(projectId) ? undefined : false;
}

// A local resume may tighten but never silently relax the saved checkpoint policy.
function resumeConsent(projectId: string, input: Record<string, unknown>, local: boolean) {
  const allowed = billingConsent(projectId, input, local);
  return local && allowed === true ? undefined : allowed;
}

function projectHasPaygMember(projectId: string): boolean {
  return studio.members(projectId).some(member => isMemberPayg(projectId, member.id));
}

function assertPaygAllowed(projectId: string, allowPayg: boolean, actionLabel: string) {
  if (!allowPayg && projectHasPaygMember(projectId)) {
    throw new StudioError('PAYG_CONFIRM_REQUIRED', `当前项目包含按量付费成员，${actionLabel}前需要显式确认。`);
  }
}

type FallbackTarget =
  | { kind: 'account'; binding: AccountBinding; backups: BackupBinding[]; modelId: string }
  | { kind: 'model'; modelId: string };

function pickSafeFallbackTarget(projectId: string, memberId: string, blockedProvider?: string | null, allowPayg = false): FallbackTarget | null {
  const member = studio.store.member(projectId, memberId);
  if (!member) return null;
  const binding = studio.accounts.binding(member.id);
  const currentPrimaryId = binding?.primary?.accountId ?? null;
  const backups = binding?.backups?.length ? binding.backups : (binding?.backup ? [binding.backup] : []);
  for (const backup of backups) {
    if (blockedProvider && backup.providerId === blockedProvider) continue;
    try {
      const account = studio.accounts.get(backup.accountId);
      if (account.status === 'disconnected' || account.status === 'quota_exhausted') continue;
      if (account.billingType === 'payg' && !allowPayg) continue;
      const modelId = studio.accountModel(backup).id;
      const nextPrimary: AccountBinding = {
        providerId: backup.providerId,
        accountId: backup.accountId,
        modelId: backup.modelId,
        effort: backup.effort,
      };
      const remaining = backups.filter(b => b.accountId !== backup.accountId);
      return { kind: 'account', binding: nextPrimary, backups: remaining, modelId };
    } catch {}
  }
  for (const account of studio.accounts.list()) {
    if (account.id === currentPrimaryId) continue;
    if (account.providerId === 'mock') continue;
    if (blockedProvider && account.providerId === blockedProvider) continue;
    if (account.status !== 'connected') continue;
    if (account.billingType === 'payg' && !allowPayg) continue;
    const choice = account.models[0];
    if (!choice) continue;
    try {
      const nextPrimary: AccountBinding = {
        providerId: account.providerId,
        accountId: account.id,
        modelId: choice.id,
        effort: choice.efforts?.[0] ?? 'default',
      };
      const modelId = studio.accountModel(nextPrimary).id;
      return { kind: 'account', binding: nextPrimary, backups, modelId };
    } catch {}
  }
  const models = studio.models();
  for (const model of models) {
    if (model.id === member.modelId) continue;
    if (blockedProvider && model.provider === blockedProvider) continue;
    if (defaultsToPayg(model.provider) && !allowPayg) continue;
    return { kind: 'model', modelId: model.id };
  }
  return null;
}

async function resolveBlockerAction(
  blockerId: string,
  input: Record<string, unknown>,
  options: { projectId?: string; local: boolean },
) {
  const action = input.action;
  if (typeof action !== 'string' || !validBlockerActions.has(action as BlockerAction)) {
    throw new StudioError('INVALID_INPUT', '请指定有效的处置动作（approve/reject/add_budget/switch_resume/stop）。');
  }
  const typedAction = action as BlockerAction;
  const active = blockerHub.findActive(blockerId);
  if (!active) {
    const prev = blockerHub.recentResolved(options.projectId).find(b => b.id === blockerId);
    if (prev) {
      return { ok: true, alreadyResolved: true, action: typedAction, blocker: prev, result: null, blockers: collectAllBlockers() };
    }
    throw new StudioError('BLOCKER_NOT_FOUND', '未找到对应的卡点提醒或已被处理。');
  }
  if (options.projectId && active.projectId !== options.projectId) {
    throw new StudioError('BLOCKER_NOT_FOUND', '该卡点提醒不属于当前项目。');
  }

  const { projectId, runId } = active;
  if (typedAction !== 'stop' && !options.local && workflow.nativeSessionsForProject(projectId).length) {
    throw new StudioError('MOBILE_HOST_ACCESS_DENIED', '已有 AI 对话须从本机桌面端接续。');
  }
  if (typedAction === 'switch_resume' && workflow.nativeSessionsForProject(projectId).length) {
    throw new StudioError('NATIVE_SESSION_MISMATCH', '已关联原对话，不能换号续跑。');
  }
  const externalConsent = input.externalConsent as { providers?: unknown; limit?: unknown } | undefined;
  const allowPayg = input.disallowPayg !== true && input.allowPayg === true;
  let result: unknown = null;

  if (typedAction === 'approve') {
    if (active.kind !== 'approval') {
      throw new StudioError('INVALID_ACTION', '只有审批类卡点支持批准操作。');
    }
    if (active.meta?.approvalType === 'operation' && active.meta.approvalId) {
      result = workflow.resolveApproval(projectId, active.meta.approvalId, 'APPROVED_ONCE');
    } else if (active.meta?.approvalType === 'plan') {
      if (!options.local) assertPaygAllowed(projectId, allowPayg, '批准执行方案');
      result = await workflow.approvePlan(projectId, runId, typeof input.feedback === 'string' ? input.feedback : undefined, {
        allowPayg: billingConsent(projectId, input, options.local),
      });
    } else if (active.meta?.approvalType === 'staffing') {
      if (!options.local) assertPaygAllowed(projectId, allowPayg, '批准增员继续执行');
      result = await workflow.decideStaffing(projectId, runId, true, {
        allowPayg: billingConsent(projectId, input, options.local),
      });
    } else {
      throw new StudioError('INVALID_ACTION', '无法识别该审批卡点类型。');
    }
  } else if (typedAction === 'reject') {
    if (active.kind !== 'approval') {
      throw new StudioError('INVALID_ACTION', '只有审批类卡点支持拒绝操作。');
    }
    if (active.meta?.approvalType === 'operation' && active.meta.approvalId) {
      result = workflow.resolveApproval(projectId, active.meta.approvalId, 'DENIED');
    } else if (active.meta?.approvalType === 'staffing') {
      if (!options.local) assertPaygAllowed(projectId, allowPayg, '拒绝增员并继续执行');
      result = await workflow.decideStaffing(projectId, runId, false, {
        allowPayg: billingConsent(projectId, input, options.local),
      });
    } else if (active.meta?.approvalType === 'plan') {
      result = workflow.stop(projectId, runId);
    } else {
      throw new StudioError('INVALID_ACTION', '无法识别该审批卡点类型。');
    }
  } else if (typedAction === 'add_budget') {
    if (!options.local) assertPaygAllowed(projectId, allowPayg, '追加预算并续跑');
    let budgetResult: unknown;
    if (input.hardLimit !== undefined) {
      budgetResult = workflow.updateRunBudget(
        projectId,
        runId,
        input.hardLimit === null || input.hardLimit === 'unlimited' ? null : input.hardLimit,
      );
    } else {
      const extra = typeof input.extraTokens === 'number' && Number.isFinite(input.extraTokens) && input.extraTokens > 0
        ? Math.round(input.extraTokens)
        : (active.meta?.suggestedExtraTokens ?? 500_000);
      const baseLimit = active.meta?.hardLimit ?? 0;
      const spent = active.meta?.spentTokens ?? 0;
      const nextLimit = baseLimit + extra > spent ? baseLimit + extra : spent + extra;
      budgetResult = workflow.updateRunBudget(projectId, runId, nextLimit);
    }
    const row = studio.store.db.prepare('SELECT state FROM studio_runs WHERE id=? AND project_id=?')
      .get(runId, projectId) as { state?: string } | undefined;
    let resumedId: string | null = null;
    if (row?.state && ['PAUSED', 'INTERRUPTED', 'STOPPED'].includes(row.state)) {
      resumedId = await workflow.resume(projectId, runId, externalConsent, {
        force: true,
        allowPayg: resumeConsent(projectId, input, options.local),
      });
    }
    result = { budget: budgetResult, resumedId };
  } else if (typedAction === 'switch_resume') {
    const targetMemberId = typeof input.memberId === 'string' && input.memberId.trim()
      ? input.memberId.trim()
      : (active.meta?.memberId ?? null);
    let switchedModelId: string | null = null;
    let switchedAccountId: string | null = null;

    // Validate requested model/account PAYG before pausing or mutating state
    const requestedModelId = typeof input.modelId === 'string' && input.modelId.trim() ? input.modelId.trim() : null;
    const requestedAccountId = typeof input.accountId === 'string' && input.accountId.trim() ? input.accountId.trim() : null;
    if (requestedAccountId) {
      const acc = studio.accounts.get(requestedAccountId);
      if (acc.billingType === 'payg' && !allowPayg) {
        throw new StudioError('PAYG_CONFIRM_REQUIRED', '切换到按量付费账号需要显式确认。');
      }
    }
    if (requestedModelId) {
      const chosen = studio.store.model(requestedModelId);
      if (defaultsToPayg(chosen?.provider) && !allowPayg) {
        throw new StudioError('PAYG_CONFIRM_REQUIRED', '切换到按量付费模型需要显式确认。');
      }
    }
    // Plan the switch and check the project as it will be after it, before pausing or rebinding anything:
    // a refusal must leave the run and its bindings untouched.
    const switchesMember = Boolean(targetMemberId && (requestedAccountId || requestedModelId));
    const fallback = targetMemberId && !switchesMember && active.kind === 'quota_exhausted'
      ? pickSafeFallbackTarget(projectId, targetMemberId, active.meta?.provider, allowPayg)
      : null;
    if (!options.local && !allowPayg && studio.members(projectId).some(member =>
      !((switchesMember || fallback) && member.id === targetMemberId) && isMemberPayg(projectId, member.id))) {
      throw new StudioError('PAYG_CONFIRM_REQUIRED', '当前项目包含按量付费成员，切换并续跑前需要显式确认。');
    }
    // Everything the rebinding below would reject (unknown member or model, an account without models, a bad effort)
    // is rejected here, so a refused switch never leaves the run paused.
    let plannedAccount: { primary: AccountBinding; backups: BackupBinding[]; modelId: string; accountId: string } | null = null;
    const requestedEffort = typeof input.effort === 'string' ? input.effort : undefined;
    if (switchesMember) {
      const member = studio.store.member(projectId, targetMemberId!);
      if (!member) throw new StudioError('MEMBER_NOT_FOUND', '此成员不属于当前项目。');
      if (requestedAccountId) {
        const acc = studio.accounts.get(requestedAccountId);
        const choiceId = requestedModelId && acc.models.some(m => m.id === requestedModelId)
          ? requestedModelId
          : acc.models[0]?.id;
        if (!choiceId) throw new StudioError('INVALID_INPUT', '所选账号没有可用模型。');
        const primary: AccountBinding = {
          providerId: acc.providerId,
          accountId: acc.id,
          modelId: choiceId,
          effort: requestedEffort?.trim() ? requestedEffort.trim() : 'default',
        };
        const existingBinding = studio.accounts.binding(member.id);
        const existingBackups = existingBinding?.backups?.length
          ? existingBinding.backups
          : (existingBinding?.backup ? [existingBinding.backup] : []);
        plannedAccount = { primary, backups: existingBackups.filter(b => b.accountId !== acc.id), modelId: studio.accountModel(primary).id, accountId: acc.id };
      } else {
        const model = studio.store.model(requestedModelId!);
        if (!model) throw new StudioError('MODEL_NOT_FOUND', '此模型配置不存在。');
        const effort = requestedEffort === undefined ? (model.id === member.modelId ? member.effort : null) : requestedEffort;
        if (effort != null && (!['codex', 'claude-code', 'antigravity'].includes(model.provider) || !['low', 'medium', 'high'].includes(String(effort)))) {
          throw new StudioError('INVALID_INPUT', '请选择该模型支持的推理级别。');
        }
      }
    }

    const initialRow = studio.store.db.prepare('SELECT state FROM studio_runs WHERE id=? AND project_id=?')
      .get(runId, projectId) as { state?: string } | undefined;
    let pausedFromRunning = false;
    if (initialRow?.state === 'RUNNING') {
      workflow.pause(projectId, runId);
      pausedFromRunning = true;
      for (let i = 0; i < 120 && workflow.isRunActive(runId); i++) {
        await new Promise(resolveWait => setTimeout(resolveWait, 25));
      }
      if (workflow.isRunActive(runId)) {
        throw new StudioError('BUSY', '当前运行仍在收尾停止，请稍候重试切换续跑。');
      }
    }

    if (targetMemberId && plannedAccount) {
      const planned = plannedAccount;
      studio.store.atomic(() => {
        studio.bindModel(projectId, targetMemberId, planned.modelId);
        studio.accounts.bind(targetMemberId, planned.primary, planned.backups[0] ?? null, planned.backups);
      });
      switchedModelId = planned.modelId;
      switchedAccountId = planned.accountId;
    } else if (targetMemberId && requestedModelId) {
      studio.bindModel(projectId, targetMemberId, requestedModelId, requestedEffort);
      switchedModelId = requestedModelId;
    } else if (targetMemberId && fallback) {
      const target = fallback;
      if (target.kind === 'account') {
        studio.bindModel(projectId, targetMemberId, target.modelId);
        studio.accounts.bind(targetMemberId, target.binding, target.backups[0] ?? null, target.backups);
        switchedModelId = target.modelId;
        switchedAccountId = target.binding.accountId;
      } else {
        studio.bindModel(projectId, targetMemberId, target.modelId);
        switchedModelId = target.modelId;
      }
    }

    const row = studio.store.db.prepare('SELECT state FROM studio_runs WHERE id=? AND project_id=?')
      .get(runId, projectId) as { state?: string } | undefined;
    if (row?.state === 'REJECTED') {
      const reworkRes = await workflow.rework(projectId, runId, {
        extraRounds: 1,
        feedback: typeof input.feedback === 'string' ? input.feedback : undefined,
        allowPayg: resumeConsent(projectId, input, options.local),
      });
      result = { switchedModelId, switchedAccountId, rework: reworkRes };
    } else if (row?.state === 'FAILED') {
      const replayRes = workflow.replay(
        projectId,
        runId,
        billingConsent(projectId, input, options.local) === false ? { disallowPayg: true } : undefined,
      );
      result = { switchedModelId, switchedAccountId, replayedId: replayRes.id, resumedId: replayRes.id };
    } else if (row?.state && ['PAUSED', 'INTERRUPTED', 'STOPPED'].includes(row.state)) {
      const resumedId = await workflow.resume(projectId, runId, externalConsent, {
        force: input.force !== false,
        allowPayg: resumeConsent(projectId, input, options.local),
      });
      result = { switchedModelId, switchedAccountId, ...(pausedFromRunning ? { paused: true } : {}), resumedId };
    } else {
      result = { switchedModelId, switchedAccountId, state: row?.state ?? null };
    }
  } else if (typedAction === 'stop') {
    const row = studio.store.db.prepare('SELECT state FROM studio_runs WHERE id=? AND project_id=?')
      .get(runId, projectId) as { state?: string } | undefined;
    if (row?.state === 'RUNNING' || row?.state === 'PAUSED') {
      result = workflow.stop(projectId, runId);
    } else {
      result = { stopped: true, state: row?.state ?? null };
    }
  }

  const resolved = blockerHub.emitResolved(active, typedAction, result);
  return { ok: true, action: typedAction, blocker: resolved, result, blockers: collectAllBlockers() };
}

function localOllama(path: string, port: number, data?: object, line?: (value: Record<string, unknown>) => void): Promise<Record<string, unknown>> {
  return new Promise((done, fail) => {
    const body = data && JSON.stringify(data);
    const req = request({
      hostname: '127.0.0.1', port, path, agent: false, method: data ? 'POST' : 'GET',
      signal: AbortSignal.timeout(line ? 4 * 60 * 60 * 1000 : 2500),
      headers: body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {},
    }, async res => {
      try {
        if (res.statusCode !== 200) {
          res.resume();
          throw new StudioError('OLLAMA_HTTP', `Ollama 返回 HTTP ${res.statusCode}。`);
        }
        res.setEncoding('utf8');
        let pending = '';
        for await (const chunk of res) {
          pending += chunk;
          if (pending.length > 2_000_000) throw new StudioError('OLLAMA_RESPONSE', 'Ollama 响应过大。');
          if (!line) continue;
          const lines = pending.split('\n');
          pending = lines.pop() || '';
          for (const raw of lines.filter(Boolean)) line(JSON.parse(raw));
        }
        if (line && pending.trim()) line(JSON.parse(pending));
        done(line ? {} : JSON.parse(pending));
      } catch (error) { fail(error); }
    });
    req.on('error', () => fail(new StudioError('OLLAMA_OFFLINE', '无法连接 Ollama。请确认安装程序已启动本机模型服务。')));
    req.end(body);
  });
}

async function scan(port: number) {
  const result = await localOllama('/api/tags', port);
  if (!Array.isArray(result.models)) throw new StudioError('OLLAMA_RESPONSE', 'Ollama 模型清单格式不正确。');
  return result.models
    .filter(item => typeof item?.name === 'string' && Number(item?.size) > 0 && !item.remote_model && !item.remote_host && !/(^|[:/_-])cloud($|[:/_-])/i.test(item.name))
    .map(item => ({ tag: item.name as string, size: item.size as number }));
}

function pull(tag: string) {
  if (!catalog.some(m => m.tag === tag)) throw new StudioError('UNKNOWN_MODEL', '请从本地模型目录中选择。');
  if (downloads.get(tag)?.state === 'running') return;
  downloads.set(tag, { state: 'running', message: '正在联系 Ollama 下载模型…', percent: 0 });
  let success = false;
  void localOllama('/api/pull', ollamaPort, { model: tag, stream: true }, value => {
    if (typeof value.error === 'string') throw new StudioError('OLLAMA_PULL', value.error);
    if (value.status === 'success') success = true;
    const total = Number(value.total);
    const completed = Number(value.completed);
    downloads.set(tag, {
      state: 'running', message: total > 0 ? '正在下载模型文件…' : '正在准备或核验模型文件…',
      percent: total > 0 ? Math.min(99, Math.floor(100 * completed / total)) : 0,
    });
  }).then(async () => {
    if (!success || !(await scan(ollamaPort)).some(m => m.tag === tag)) throw new StudioError('OLLAMA_PULL', '下载未完成，或模型未出现在本机清单。');
    downloads.set(tag, { state: 'done', message: '下载完成，可以绑定。', percent: 100 });
  }).catch(error => downloads.set(tag, {
    state: 'error', message: error instanceof StudioError ? error.message : '下载中断。请检查 Ollama 与网络后重试。', percent: 0,
  }));
}

async function bindLocal(tag: string, modelPort: number) {
  if (!(await scan(modelPort)).some(m => m.tag === tag)) throw new StudioError('MODEL_NOT_INSTALLED', '请先下载模型，或确认它已出现在本机列表。');
  const existing = studio.models().find(m => m.provider === 'ollama' && m.model === tag && m.port === modelPort);
  if (existing) return existing;
  const provisional: Model = {
    id: 'check', provider: 'ollama', name: tag, model: tag, port: modelPort, temperature: 0.2, maxOutput: 768, timeoutMs: 120000,
  };
  const { adapters } = await import('./models.ts');
  await adapters.ollama.check(provisional);
  return studio.saveOllama({ ...provisional, name: `${tag} · ${modelPort}` });
}

function json(res: ServerResponse, value: unknown, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(value));
}

async function body(req: IncomingMessage) {
  if (!String(req.headers['content-type']).startsWith('application/json')) throw new StudioError('BAD_REQUEST', '需要 JSON 请求。');
  req.setEncoding('utf8');
  let input = '';
  let bytes = 0;
  for await (const part of req) {
    bytes += Buffer.byteLength(part, 'utf8');
    if (bytes > 1024 * 1024) throw new StudioError('TOO_LARGE', '请求内容超过 1 MiB。');
    input += part;
  }
  try {
    const parsed = JSON.parse(input);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw Error();
    return parsed;
  } catch { throw new StudioError('BAD_REQUEST', '请求格式不正确。'); }
}

function seatSettings(seat: Record<string, unknown>) {
  const primary = seat.primary ? studio.accounts.validate(seat.primary) : null;
  const backups = primary ? studio.accounts.validateBackups(primary, seat.backups, seat.backup) : [];
  const backup = backups[0] ?? null;
  const settings = {
    role: (seat.baseRole ?? seat.role),
    name: seat.displayName ?? seat.name,
    function: seat.responsibility ?? seat.function,
    modelId: primary ? studio.accountModel(primary).id : seat.modelId,
    effort: primary ? null : seat.effort,
  } as MemberSettings;
  return { primary, backup, backups, settings };
}

async function createProject(input: Record<string, unknown>) {
  const seats = Array.isArray(input.seats) ? input.seats : [];
  const roleOf = (seat: Record<string, unknown> | undefined) => seat?.baseRole ?? seat?.role;
  if (seats.filter(s => roleOf(s) === 'GENERAL_LEADER').length !== 1 ||
      seats.filter(s => roleOf(s) === 'REVIEWER').length > 1 || seats.some(s => !roles.some(role => role === roleOf(s)))) {
    throw new StudioError('TEAM_INCOMPLETE', '请选择一位总负责人，其余职位按需添加。');
  }
  const generalIndex = seats.findIndex(seat => roleOf(seat) === 'GENERAL_LEADER');
  const nativeSessions = new Map<number, NativeSessionCandidate>();
  for (const [index, seat] of seats.entries()) {
    const nativeSessionInput = seat.nativeSession ?? (index === generalIndex ? input.nativeSession : undefined);
    if (nativeSessionInput == null) continue;
    if (typeof nativeSessionInput !== 'object' || Array.isArray(nativeSessionInput)) throw new StudioError('INVALID_INPUT', '已有对话格式无效。');
    if (nativeSessionInput.takeoverConfirmed !== true) throw new StudioError('INVALID_INPUT', '请先结束原 AI 工具里的会话，并确认后再接入 MESH。');
    const accountId = typeof nativeSessionInput.accountId === 'string' ? nativeSessionInput.accountId : '';
    const account = studio.accounts.get(accountId);
    if (account.providerId !== nativeSessionInput.provider || !['connected', 'quota_exhausted'].includes(account.status)) {
      throw new StudioError('INVALID_INPUT', '已有对话必须使用浏览会话时选择的已连接账号。');
    }
    const roots = account.providerId === 'codex' ? await studio.accounts.codexSessionHomes(account) : [process.env.CLAUDE_CONFIG_DIR];
    const { candidate } = await locateNativeSession(nativeSessionInput.provider, nativeSessionInput.sessionId, accountId, roots);
    nativeSessions.set(index, candidate);
  }
  if (nativeSessions.size && (!nativeSessions.has(generalIndex) || seats.length > 4
    || seats.some(seat => !['GENERAL_LEADER', 'PARTICIPANT'].includes(String(roleOf(seat)))))) {
    throw new StudioError('INVALID_INPUT', '请选择一场原对话作为负责人，小组最多 4 人。');
  }
  const nativeSession = nativeSessions.get(generalIndex);
  if (nativeSession && seats.length === 1 && input.workMode === 'work' && (!nativeSession.cwd
    || typeof input.workspaceDir !== 'string' || resolve(input.workspaceDir) !== resolve(nativeSession.cwd))) {
    throw new StudioError('INVALID_INPUT', '单 AI 对话需要使用原工作目录才能操作文件。');
  }
  return studio.store.atomic(() => {
    const prepared = seats.map(seatSettings);
    const general = prepared.find(seat => seat.settings.role === 'GENERAL_LEADER')!;
    const reviewer = prepared.find(seat => seat.settings.role === 'REVIEWER');
    for (const [index, session] of nativeSessions) {
      const seat = prepared[index];
      if (seat.primary?.providerId !== session.provider || seat.primary.accountId !== session.accountId || seat.backups.length) {
        throw new StudioError('INVALID_INPUT', '每场已有对话都需要使用原 AI 账号，且不能配置备用账号。');
      }
    }
    const project = studio.createProject({
      name: input.name as string,
      goal: typeof input.goal === 'string' && input.goal.trim() ? input.goal : input.name as string,
      workspaceDir: typeof input.workspaceDir === 'string' ? input.workspaceDir : null,
      workMode: input.workMode === 'work' && (!nativeSessions.size || seats.length === 1) ? 'work' : 'chat',
      instructions: typeof input.instructions === 'string' ? input.instructions : null,
      general: general.settings,
      reviewer: reviewer?.settings,
    });
    const initial = studio.members(project.id);
    const generalId = initial.find(m => m.role === 'GENERAL_LEADER')!.id;
    if (general.primary) studio.accounts.bind(generalId, general.primary, general.backup, general.backups);
    if (input.importedNote !== undefined) {
      if (!input.importedNote || typeof input.importedNote!=='object' || Array.isArray(input.importedNote)) throw new StudioError('INVALID_INPUT','请确认导入内容。');
      saveSharedNote(studio,project.id,{...(input.importedNote as Record<string,unknown>),revision:''});
    }
    if (nativeSession) workflow.linkNativeSession(project.id, generalId, nativeSession);
    if (reviewer?.primary) studio.accounts.bind(initial.find(m => m.role === 'REVIEWER')!.id, reviewer.primary, reviewer.backup, reviewer.backups);
    const leaders = new Map<number, string>();
    for (const [index, seat] of prepared.entries()) {
      if (seat.settings.role !== 'LEADER') continue;
      const member = studio.addMember(project.id, { ...seat.settings, role: 'LEADER' });
      leaders.set(index, member.id);
      if (seat.primary) studio.accounts.bind(member.id, seat.primary, seat.backup, seat.backups);
    }
    for (const [index, seat] of prepared.entries()) {
      if (seat.settings.role !== 'PARTICIPANT') continue;
      const leaderIndex = seats[index].leaderIndex;
      const leaderId = leaderIndex == null ? generalId : leaders.get(leaderIndex);
      if (!leaderId) throw new StudioError('INVALID_LEADER', '请选择本项目的一位负责人。');
      const member = studio.addMember(project.id, { ...seat.settings, role: 'PARTICIPANT', leaderId });
      if (seat.primary) studio.accounts.bind(member.id, seat.primary, seat.backup, seat.backups);
      const session = nativeSessions.get(index);
      if (session) workflow.linkNativeSession(project.id, member.id, session);
    }
    return studio.project(project.id);
  });
}

const mobileAssets = new Map([
  ['/mobile', ['mobile.html', 'text/html; charset=utf-8']],
  ['/mobile.css', ['mobile.css', 'text/css; charset=utf-8']],
  ['/mobile.js', ['mobile.js', 'text/javascript; charset=utf-8']],
  ['/mesh-qr.js', ['mesh-qr.js', 'text/javascript; charset=utf-8']],
  ['/manifest.webmanifest', ['manifest.webmanifest', 'application/manifest+json; charset=utf-8']],
  ['/sw.js', ['sw.js', 'text/javascript; charset=utf-8']],
  ['/icons/apple-touch-icon.png', ['icons/apple-touch-icon.png', 'image/png']],
  ['/icons/apple-touch-icon.svg', ['icons/apple-touch-icon.svg', 'image/svg+xml']],
  ['/icons/mesh-icon.png', ['icons/mesh-icon.png', 'image/png']],
  ['/icons/mesh-cover-mark.png', ['icons/mesh-cover-mark.png', 'image/png']],
  ['/icons/favicon.ico', ['icons/favicon.ico', 'image/x-icon']],
]);
const assets = new Map([
  ...mobileAssets,
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/gmail-inbox', ['gmail-inbox.html', 'text/html; charset=utf-8']],
  ['/gmail-inbox.js', ['gmail-inbox.js', 'text/javascript; charset=utf-8']],
  ['/gmail-inbox.css', ['gmail-inbox.css', 'text/css; charset=utf-8']],
  ['/studio.css', ['studio.css', 'text/css; charset=utf-8']],
  ['/studio.js', ['studio.js', 'text/javascript; charset=utf-8']],
  ['/fault-listener.js', ['fault-listener.js', 'text/javascript; charset=utf-8']],
  ['/diagnostic-report.js', ['diagnostic-report.js', 'text/javascript; charset=utf-8']],
  ['/session-hub.js', ['session-hub.js', 'text/javascript; charset=utf-8']],
  ['/conversation-import.js', ['conversation-import.js', 'text/javascript; charset=utf-8']],
  ['/i18n.js', ['i18n.js', 'text/javascript; charset=utf-8']],
  ['/i18n-boot.js', ['i18n-boot.js', 'text/javascript; charset=utf-8']],
  ['/demo-data.js', ['demo-data.js', 'text/javascript; charset=utf-8']],
  ['/ui-adapter.js', ['ui-adapter.js', 'text/javascript; charset=utf-8']],
  ['/voice-input.js', ['voice-input.js', 'text/javascript; charset=utf-8']],
  ['/model-recommendations.js', ['model-recommendations.js', 'text/javascript; charset=utf-8']],
  ['/icons/codex.png', ['icons/codex.png', 'image/png']],
  ['/icons/antigravity.png', ['icons/antigravity.png', 'image/png']],
]);
const mobileAdminPaths = new Set(['/api/mobile/status', '/api/mobile/enable', '/api/mobile/disable', '/api/mobile/code', '/api/mobile/revoke',
  '/api/mobile/remote/status', '/api/mobile/remote/invite', '/api/mobile/remote/approve', '/api/mobile/remote/revoke']);

const mobileAllowedGetExact = new Set([
  '/api/health',
  '/api/mobile/me',
  '/api/mobile/projects',
  '/api/mobile/blockers',
  '/api/blockers',
  '/api/mobile/stream',
  '/api/blockers/stream',
  '/api/events/stream',
  '/api/state',
  '/api/accounts',
  '/api/deployment/quota',
  '/api/reminders',
]);
const mobileAllowedGetPatterns = [
  /^\/api\/projects\/[a-f0-9-]+$/,
  /^\/api\/projects\/[a-f0-9-]+\/(?:blockers|schedules|workspace|context|workspace\/file|usage)$/,
  /^\/api\/projects\/[a-f0-9-]+\/runs\/[a-f0-9-]+\/(?:tasks|logs|evidence|checkpoint|snapshots|worktree|deliverables|operations|recovery|export)$/,
  /^\/api\/projects\/[a-f0-9-]+\/runs\/[a-f0-9-]+\/deliverables\/[1-9]\d*(?:\/export)?$/,
];
const mobileAllowedPostExact = new Set([
  '/api/mobile/pair',
  '/api/mobile/logout',
  '/api/mobile/projects/select',
  '/api/reminders',
]);
const mobileAllowedPostPatterns = [
  /^\/api\/mobile\/projects\/[a-f0-9-]+\/(?:select|draft-brief|dispatch|content)$/,
  /^\/api\/mobile\/projects\/[a-f0-9-]+\/runs\/[a-f0-9-]+\/(?:pause|stop|resume)$/,
  /^\/api\/mobile\/blockers\/[^/]+\/resolve$/,
  /^\/api\/blockers\/[^/]+\/resolve$/,
  /^\/api\/projects\/[a-f0-9-]+\/blockers\/[^/]+\/resolve$/,
  /^\/api\/projects\/[a-f0-9-]+\/(?:draft-brief|runs|schedules)$/,
  /^\/api\/projects\/[a-f0-9-]+\/approvals\/[a-f0-9-]+\/resolve$/,
  /^\/api\/projects\/[a-f0-9-]+\/runs\/[a-f0-9-]+\/(?:pause|stop|resume|approve-plan|staffing-approval|budget|rework|steer)$/,
  /^\/api\/projects\/[a-f0-9-]+\/schedules\/[a-f0-9-]+\/(?:update|delete|trigger)$/,
  /^\/api\/reminders\/[a-f0-9-]+\/(?:dismiss|snooze|delete)$/,
];

function isMobileAllowedApi(method: string | undefined, path: string): boolean {
  const m = (method || 'GET').toUpperCase();
  if (m === 'GET') {
    return mobileAllowedGetExact.has(path) || mobileAllowedGetPatterns.some(rx => rx.test(path));
  }
  if (m === 'POST') {
    return mobileAllowedPostExact.has(path) || mobileAllowedPostPatterns.some(rx => rx.test(path));
  }
  return false;
}

async function handleMemoryRequest(req: IncomingMessage, res: ServerResponse, url: URL) {
  const { memories } = workflow;
  const path = url.pathname;
  if (path === '/api/memories') {
    if (req.method === 'GET') return json(res, memories.list(url.searchParams.get('q') ?? url.searchParams.get('search') ?? ''));
    if (req.method === 'POST') {
      const input = await body(req);
      const scope = parseMemoryScope(input.scope === undefined ? 'global' : input.scope, input.projectId);
      return json(res, memories.create({ ...scope, content: input.content, source: 'settings', enabled: input.enabled }), 201);
    }
  }
  const match = path.match(/^\/api\/memories\/([a-f0-9-]+)(?:\/(update|delete))?$/i);
  if (match) {
    const id = match[1].toLowerCase();
    const action = match[2]?.toLowerCase();
    if ((req.method === 'DELETE' && !action) || (req.method === 'POST' && action === 'delete')) {
      if (memories.delete(id)) return json(res, { deleted: true });
    } else if ((req.method === 'PATCH' && !action) || (req.method === 'POST' && (!action || action === 'update'))) {
      const input = await body(req);
      if (input.scope === undefined && input.projectId !== undefined) {
        throw new MemoryValidationError('更改项目时请同时指定记忆范围。');
      }
      if (input.content === undefined && input.enabled === undefined && input.scope === undefined) {
        throw new MemoryValidationError('请提供要修改的记忆内容、启用状态或范围。');
      }
      const entry = memories.update(id, {
        content: input.content,
        enabled: input.enabled,
        applicability: input.scope === undefined ? undefined : parseMemoryScope(input.scope, input.projectId),
      });
      if (entry) return json(res, entry);
    } else if (req.method === 'GET' && !action) {
      const entry = memories.get(id);
      if (entry) return json(res, entry);
    }
  }
  return json(res, { error: '未找到记忆或对应操作。', code: 'MEMORY_NOT_FOUND' }, 404);
}

async function handleRequest(req: IncomingMessage, res: ServerResponse, onMobileListener = false, remoteSession?: MobileSession) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://*.googleusercontent.com; frame-ancestors 'none'; object-src 'none'; base-uri 'none'");
  res.setHeader('Referrer-Policy', 'no-referrer');
  const local = !onMobileListener && isLoopback(req.socket.remoteAddress);
  const mobileAddress = req.socket.localAddress;
  const listenerPort = remoteSession ? req.socket.localPort! : mobilePort;
  const host = onMobileListener
    ? (listenerPort === 80 ? mobileAddress : `${mobileAddress}:${listenerPort}`)
    : `127.0.0.1:${port}`;
  const requestOrigin = `http://${host}`;
  // The Google top-level redirect is cross-site. Only this exact loopback callback
  // is exempted from the origin guard; GmailInbox validates and consumes OAuth state.
  if (local && req.headers.host === host && req.method === 'GET'
    && (req.url === '/gmail/callback' || req.url?.startsWith('/gmail/callback?'))) {
    try {
      await gmailInbox.finish(new URL(req.url, requestOrigin).searchParams);
      return res.writeHead(303, { Location: '/gmail-inbox?oauth=connected' }).end();
    } catch (error) {
      const reason = error instanceof StudioError && error.code === 'GMAIL_AUTH_STATE' ? 'state' : 'failed';
      return res.writeHead(303, { Location: '/gmail-inbox?oauth=' + reason }).end();
    }
  }
  if (local && req.headers.host === host && req.method === 'GET'
    && (req.url === googleAvatarCallbackPath || req.url?.startsWith(googleAvatarCallbackPath + '?'))) {
    const params = new URL(req.url, requestOrigin).searchParams;
    try {
      await finishGoogleAvatar(params, origin, profile => studio.accounts.setGoogleIdentity(profile.accountId, profile), googleAvatarRequest);
      return res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }).end('已更新 Google 头像。请返回 MESH。');
    } catch {
      return res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }).end('未完成 Google 头像授权。请返回 MESH 查看原因。');
    }
  }
  const security = validateRequestSecurity(req, { host, requestOrigin, onMobileListener, mobilePort: listenerPort });
  if (!security.ok) return json(res, { error: security.error }, security.status);

  try {
    const url = new URL(req.url || '/', requestOrigin);
    if (!req.url?.startsWith('/') || url.origin !== requestOrigin) {
      return json(res, { error: '请求地址无效。' }, 400);
    }
    const path = url.pathname;
    const isApi = path.startsWith('/api/');
    const publicApi = req.method === 'POST' && path === '/api/mobile/pair';
    const needsSession = !local && isApi && !publicApi;
    const session = needsSession ? (remoteSession ?? mobile.authenticate(req, req.method !== 'POST')) : undefined;
    if (needsSession && !session) return json(res, { error: '请先配对手机端。' }, 401);
    if (!local && req.method !== 'GET') {
      const task = iteration.status();
      if (task?.active && task.projectId && (path.startsWith('/api/projects/' + task.projectId + '/') || path === '/api/projects/' + task.projectId)) {
        return json(res, {error:'请在桌面端管理本轮自迭代。', code:'DESKTOP_ONLY'}, 403);
      }
    }
    if (!local && mobileAdminPaths.has(path)) return json(res, { error: '请在桌面端管理手机共享。' }, 403);
    if (path === '/api/fault-reports' || path.startsWith('/api/fault-reports/')) {
      res.setHeader('Cache-Control','no-store');
      if (!local || remoteSession) return json(res,{error:'仅本机桌面可查看故障报告。',code:'DESKTOP_ONLY'},403);
      if (req.method === 'GET' && path === '/api/fault-reports') return json(res,faultReports.list());
      if (req.method === 'POST') {
        const input=await body(req);
        if (path === '/api/fault-reports/read') return json(res,faultReports.read(input.id));
        if (path === '/api/fault-reports/ack') return json(res,faultReports.ack(input.id));
        if (path === '/api/fault-reports/open') return json(res,await faultReports.open());
        if (path === '/api/fault-reports/browser') { faultReports.browser(input); return json(res,{ok:true}); }
      }
      return json(res,{error:'请求方法无效。',code:'BAD_REQUEST'},405);
    }
    if (path === '/api/local-director/models' || path === '/api/local-director/chat') {
      if (!local) return json(res, { error: '请在电脑上的 MESH 中使用本地总监。', code: 'DESKTOP_ONLY' }, 403);
      const controller = new AbortController();
      const cancel = () => controller.abort();
      res.once('close', cancel);
      try {
        if (req.method === 'GET' && path === '/api/local-director/models') {
          return json(res, await directorCatalog(installed ? installedLayout.root : undefined, Number(url.searchParams.get('port') ?? ollamaPort), controller.signal));
        }
        if (req.method === 'POST' && path === '/api/local-director/chat') {
          return json(res, await localDirectorChat(await body(req), controller.signal));
        }
        return json(res, { error: '请求方法无效。', code: 'BAD_REQUEST' }, 405);
      } finally {
        res.off('close', cancel);
      }
    }
    if (path === '/api/self-update' || path.startsWith('/api/self-update/')) {
      if (!local) return json(res, { error: '请在电脑上的 MESH 中更新。', code: 'DESKTOP_ONLY' }, 403);
      if (req.method === 'GET' && path === '/api/self-update') return json(res, { ...selfUpdate.availability(), status: selfUpdate.status(), iteration: iteration.status(), history: iteration.history() });
      if (req.method === 'POST' && path === '/api/self-update/iterate') return json(res, iteration.start(await body(req)), 202);
      if (req.method === 'POST' && path === '/api/self-update/cancel-iteration') return json(res, iteration.cancel((await body(req)).id));
      if (req.method === 'POST' && path === '/api/self-update/check') return json(res, await selfUpdate.check((await body(req)).source));
      if (req.method === 'POST' && path === '/api/self-update/start') {
        const input = await body(req);
        if (iteration.status()?.active || workflow.hasRunningWork()) throw new StudioError('BUSY', '请等待自迭代或工作任务结束。');
        return json(res, await selfUpdate.start(input.source));
      }
      return json(res, { error: '未知的更新请求。' }, 404);
    }
    // Desktop and a paired phone share one reminder list.
    if (path === '/api/reminders' && req.method === 'GET') return json(res, reminders.list());
    if (path === '/api/reminders' && req.method === 'POST') return json(res, reminders.create(await body(req)));
    const reminderAction = req.method === 'POST' ? path.match(/^\/api\/reminders\/([a-f0-9-]+)\/(dismiss|snooze|delete)$/) : null;
    if (reminderAction) {
      const [, id, action] = reminderAction;
      if (action === 'dismiss') return json(res, reminders.dismiss(id));
      if (action === 'snooze') return json(res, reminders.snooze(id, (await body(req)).minutes));
      return json(res, reminders.remove(id));
    }
    if (path === '/api/gmail-inbox' || path.startsWith('/api/gmail-inbox/')) {
      if (!local) return json(res, { error: '请在桌面端管理 Gmail。', code: 'DESKTOP_ONLY' }, 403);
      if (req.method === 'GET' && path === '/api/gmail-inbox') return json(res, gmailInbox.overview());
      if (req.method === 'GET' && path === '/api/gmail-inbox/unread') return json(res, { unread: gmailInbox.unread() });
      if (req.method === 'POST') {
        const input = await body(req);
        if (path === '/api/gmail-inbox/authorize') {
          const attempt = await gmailInbox.begin(input);
          return json(res, { ...attempt, ...await oauthBrowser(attempt.url) });
        }
        if (path === '/api/gmail-inbox/labels') return json(res, await gmailInbox.labels(input));
        if (path === '/api/gmail-inbox/watch') return json(res, await gmailInbox.watch(input));
        if (path === '/api/gmail-inbox/check') return json(res, await gmailInbox.check(input));
        if (path === '/api/gmail-inbox/disconnect') return json(res, gmailInbox.disconnect(input));
        if (path === '/api/gmail-inbox/read') return json(res, await gmailInbox.read(input));
        if (path === '/api/gmail-inbox/mark') return json(res, gmailInbox.done(input));
      }
      return json(res, { error: '找不到此 Gmail 操作。' }, 404);
    }
    if (path === '/api/mesh-core' || path === '/api/mesh-core/route') {
      if (!local) return json(res, { error: '请在桌面端配置 MESH-Core。' }, 403);
      if (req.method === 'GET' && path === '/api/mesh-core') return json(res, meshCore.settings());
      if (req.method === 'POST') {
        const input = await body(req);
        if (path === '/api/mesh-core') return json(res, meshCore.configure(input));
        const project = studio.project(String(input.projectId ?? ''));
        return json(res, await meshCore.route(input.text, {
          skills: workflow.skills.list(project.workspaceDir),
          canWork: project.workMode === 'work' && Boolean(project.workspaceDir),
          permission: normalizePermissionLevel(input.permission, 'read_only'),
          budget: normalizeBudgetTier(input.budget, 'lean'),
        }));
      }
      return json(res, { error: '找不到此本地路由接口。' }, 404);
    }
    const browserRoute = path.match(/^\/api\/projects\/([a-f0-9-]+)\/browser$/);
    if (browserRoute) {
      if (!local) return json(res, { error: '请在桌面端操控独立浏览器。' }, 403);
      const projectId = browserRoute[1];
      studio.project(projectId);
      if (req.method === 'GET') return json(res, url.searchParams.get('frame') === '1'
        ? await browserAgent.frame(projectId) : browserAgent.status(projectId));
      if (req.method === 'POST') {
        const input = await body(req);
        const action = input.action;
        if (action === 'start') return json(res, await browserAgent.start(projectId));
        if (action === 'close') { await browserAgent.close(projectId); return json(res, browserAgent.status(projectId)); }
        if (action === 'takeover' || action === 'return') return json(res, await browserAgent.control(projectId, action));
        if (action === 'input') return json(res, await browserAgent.humanInput(projectId, input));
        if (action === 'open' || action === 'read' || action === 'screenshot' || action === 'click' || action === 'type' || action === 'scroll') {
          return json(res, await browserAgent.use(projectId, { action, url: typeof input.url === 'string' ? input.url : undefined,
            selector: typeof input.selector === 'string' ? input.selector : undefined, text: typeof input.text === 'string' ? input.text : undefined, delta: Number(input.delta) }));
        }
      }
      return json(res, { error: '找不到此独立浏览器操作。' }, 404);
    }
    const automation = path.match(/^\/api\/projects\/([a-f0-9-]+)\/automations(?:\/(triggers|channels|drafts)(?:\/([a-f0-9-]+))?)?$/);
    if (automation) {
      if (!local) return json(res, { error: '请在桌面端管理项目触发和通知。' }, 403);
      const [, projectId, resource, resourceId] = automation;
      if (req.method === 'GET' && !resource) {
        const deliveries = studio.store.db.prepare(
          "SELECT run_id AS runId,version_no AS version,summary FROM studio_deliverable_versions WHERE project_id=? AND review_status='approved' AND json_extract(approval_meta_json, '$.review.method') IS NOT 'self' ORDER BY rowid DESC LIMIT 20",
        ).all(projectId);
        return json(res, { triggers: triggers.list(projectId), history: triggers.history(projectId),
          channels: notifications.channels(projectId), drafts: notifications.drafts(projectId), deliveries });
      }
      if (req.method === 'POST') {
        const input = await body(req);
        if (resource === 'triggers' && !resourceId) return json(res, triggers.add(projectId, input), 201);
        if (resource === 'triggers' && resourceId) return json(res, input.action === 'delete'
          ? triggers.remove(projectId, resourceId) : triggers.setEnabled(projectId, resourceId, input.enabled));
        if (resource === 'channels' && !resourceId) return json(res, notifications.saveChannel(projectId, input));
        if (resource === 'drafts' && !resourceId) return json(res, notifications.createDraft(projectId, input), 201);
        if (resource === 'drafts' && resourceId) return json(res, notifications.decide(projectId, resourceId, input));
      }
      return json(res, { error: '找不到此触发或通知接口。' }, 404);
    }
    if (path === '/api/skills' || path.startsWith('/api/skills/')) {
      if (!local) return json(res, { error: '请在桌面端管理技能库。' }, 403);
      if (req.method === 'GET') {
        const projectId = url.searchParams.get('projectId');
        const workspace = projectId ? studio.project(projectId).workspaceDir : null;
        if (path === '/api/skills') return json(res, workflow.skills.list(workspace));
        const match = path.match(/^\/api\/skills\/([a-z0-9-]{1,64})$/);
        if (match) return json(res, workflow.skills.get(match[1], workspace));
      }
      if (req.method === 'POST' && path === '/api/skills') {
        const input = await body(req);
        const workspace = input.scope === 'project' && typeof input.projectId === 'string' ? studio.project(input.projectId).workspaceDir : null;
        return json(res, workflow.skills.save(input, workspace), 201);
      }
      return json(res, { error: '找不到技能接口。' }, 404);
    }
    if (path === '/api/memories' || path.startsWith('/api/memories/')) {
      if (!local) return json(res, { error: '请在桌面端管理长期记忆。' }, 403);
      return await handleMemoryRequest(req, res, url);
    }
    if (!local && isApi && !isMobileAllowedApi(req.method, path)) {
      return json(res, { error: '请在桌面端执行此管理操作。', code: 'DESKTOP_ONLY' }, 403);
    }
    if (onMobileListener && !isApi) {
      if (req.method === 'GET' && path === '/') return res.writeHead(302, { Location: '/mobile' }).end();
      if (!mobileAssets.has(path)) return json(res, { error: '没有这个页面。' }, 404);
    }
    if (req.method === 'GET') {
      const asset = assets.get(path);
      if (asset) return res.writeHead(200, { 'Content-Type': asset[1] }).end(readFileSync(join(publicDir, asset[0])));
      if (path === '/favicon.ico') return res.writeHead(200, { 'Content-Type': 'image/x-icon' }).end(readFileSync(join(publicDir, 'icons/favicon.ico')));
      if (path === '/health') return json(res, { service: 'AI-Studio' });
      if (path === '/api/mobile/me') {
        const selectedProjectId = mobile.getSelectedProject(session?.id);
        return json(res, {
          authenticated: true,
          local,
          ...(session ? { session, csrfToken: session.csrfToken, selectedProjectId } : (selectedProjectId ? { selectedProjectId } : {})),
        });
      }
      if (path === '/api/mobile/status') return json(res, mobile.status());
      if (path === '/api/mobile/remote/status') return json(res, mobileLink.status(true));
      if (path === '/api/mobile/projects') {
        const list = studio.projects().map(p => {
          const snap = workflow.snapshot(p.id);
          const latestRun = snap.runs[0] ?? null;
          const blockers = extractProjectBlockers(snap as SnapshotLike, { dismissedIds: blockerHub.getDismissedSet() });
          return {
            ...p,
            memberCount: snap.members.length,
            latestRun: latestRun ? { id: latestRun.id, state: latestRun.state, prompt: latestRun.prompt, started: latestRun.started } : null,
            activeBlockersCount: blockers.length,
            blockers,
          };
        });
        return json(res, { projects: list, selectedProjectId: mobile.getSelectedProject(session?.id) });
      }
      if (path === '/api/blockers' || path === '/api/mobile/blockers') {
        const filterProjectId = url.searchParams.get('projectId') || undefined;
        const includeResolved = url.searchParams.get('includeResolved') === '1';
        const blockers = filterProjectId ? collectProjectBlockers(filterProjectId) : collectAllBlockers();
        return json(res, {
          blockers,
          ...(includeResolved ? { resolved: blockerHub.recentResolved(filterProjectId) } : {}),
          updatedAt: new Date().toISOString(),
        });
      }
      if (path === '/api/events/stream' || path === '/api/blockers/stream' || path === '/api/mobile/stream') {
        req.socket.setTimeout(0);
        res.setTimeout?.(0);
        blockerHub.subscribe(req, res, {
          projectId: url.searchParams.get('projectId'),
          sessionId: session?.id ?? null,
          local,
          selectedProjectId: mobile.getSelectedProject(session?.id),
        });
        return;
      }
      if (path === '/api/accounts/grok-build') return json(res, await grokBuildAvailability());
      if (path === '/api/provider-sessions') {
        if (!local) throw new StudioError('MOBILE_HOST_ACCESS_DENIED', '已有对话列表只在本机桌面端读取。');
        const provider = url.searchParams.get('provider');
        const accountId = url.searchParams.get('accountId') || '';
        const account = studio.accounts.get(accountId);
        if (account.providerId !== provider || !['connected', 'quota_exhausted'].includes(account.status)) throw new StudioError('MODEL_UNAVAILABLE', '请先选择已连接的对应 AI 账号。');
        const roots = account.providerId === 'codex' ? await studio.accounts.codexSessionHomes(account) : [process.env.CLAUDE_CONFIG_DIR];
        const candidates = new Map<string, NativeSessionCandidate>();
        for (const root of roots) {
          for (const item of await listNativeSessions(provider, { root, accountId })) {
            if (!candidates.has(item.sessionId)) candidates.set(item.sessionId, item);
          }
        }
        return json(res, [...candidates.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 100));
      }
      if (path === '/api/agent-checks') {
        if (!local) throw new StudioError('MOBILE_HOST_ACCESS_DENIED', '请在桌面端查看执行工具检测。');
        const checks = await agentChecks.refreshFree(configuredAgentProviders());
        if (checks.some(check => isHarnessProvider(check.provider))) await refreshHarnessStates();
        return json(res, await Promise.all(checks.map(async check => ({
          ...await withProjectStatus(check, harnessRuntime), ...harnessSummary(check),
          ...(['claude-code', 'codex'].includes(check.provider) && harnessRuntime ? {probeNotice: agentProbeNotice(check.provider)} : {}),
        }))));
      }
      if (path === '/api/agent-adapters') {
        if (!local) throw new StudioError('MOBILE_HOST_ACCESS_DENIED', '请在桌面端查看执行工具适配器。');
        await refreshHarnessStates();
        return json(res, agentAdapterView());
      }
      if (path === '/api/state') return json(res, { projects: studio.projects(), models: studio.models(), compatiblePresets, catalog, downloads: Object.fromEntries(downloads), blockers: collectAllBlockers(), selectedProjectId: mobile.getSelectedProject(session?.id) });
      if (path === '/api/ui') return json(res, projectUi.snapshot());
      if (path === '/api/google-avatar/status') return json(res, googleAvatarStatus(url.searchParams.get('attempt') ?? ''));
      if (path === '/api/health') {
        return json(res, { ok: true, version: platformVersion(), port: onMobileListener ? mobilePort : port,
          ...(local && process.env.MESH_UPDATE_ID ? {processId: process.pid, updateId: process.env.MESH_UPDATE_ID} : {}) });
      }
      if (path === '/api/mcp/config') {
        if (!local) return json(res, { error: '请在桌面端查看 MCP 跨工具接入配置。', code: 'DESKTOP_ONLY' }, 403);
        const mcpScript = fileURLToPath(new URL('./mcp-server.ts', import.meta.url));
        const nodeExe = process.execPath;
        const mcpEntry = {
          command: nodeExe,
          args: [mcpScript],
          env: { MESH_URL: origin },
        };
        const codexToml = [
          '[mcp_servers.mesh]',
          `command = ${JSON.stringify(nodeExe)}`,
          `args = [${JSON.stringify(mcpScript)}]`,
          '',
          '[mcp_servers.mesh.env]',
          `MESH_URL = ${JSON.stringify(origin)}`,
        ].join('\n');
        return json(res, {
          serverName: 'mesh',
          meshUrl: origin,
          command: nodeExe,
          args: [mcpScript],
          env: { MESH_URL: origin },
          mcpServersJson: JSON.stringify({ mcpServers: { mesh: mcpEntry } }, null, 2),
          codexToml,
          tools: [
            'mesh_list_projects',
            'mesh_handoff_context',
            'mesh_dispatch',
            'mesh_resume',
            'mesh_status',
            'mesh_deliverable',
            'mesh_steer',
            'mesh_worktree_action',
          ],
        });
      }
      if (path === '/api/handoff') {
        if (!local) return json(res, { error: '请在桌面端读取跨工具接力上下文。', code: 'DESKTOP_ONLY' }, 403);
        const projects = studio.projects();
        const matched = matchProjectByQuery(projects, {
          projectId: url.searchParams.get('projectId'),
          project: url.searchParams.get('project'),
          workspace: url.searchParams.get('workspace'),
        });
        if (!matched) {
          return json(res, {
            matched: false,
            error: '未匹配到对应的 MESH 项目，请从以下列表中选择 projectId 或绑定工作目录。',
            projects: projects.map(p => ({ id: p.id, name: p.name, workMode: p.workMode ?? 'chat', workspaceDir: p.workspaceDir ?? null })),
          }, 404);
        }
        const ctx = await workflow.handoffContext(matched.id, url.searchParams.get('refresh') === '1');
        return json(res, { matched: true, ...ctx });
      }
      const loginSession = path.match(/^\/api\/accounts\/login\/([a-f0-9-]+)$/);
      if (loginSession) return json(res, studio.accounts.getLoginSession(loginSession[1]));
      if (path === '/api/accounts') {
        const accounts = studio.accounts.list();
        if (url.searchParams.get('quota') !== '1') return json(res, accounts);
        return json(res, await Promise.all(accounts.map(async account => {
          let failed = false;
          const result = await studio.accounts.quota(account).catch(() => { failed = true; return null; });
          // quotaState tells "provider has no live query" apart from "query failed this time"; neither is exhaustion.
          const quotaState = accountQuotaState(account, result, failed);
          const { quotaNote, shortNote } = quotaReasons(quotaState, result);
          const short = result?.windows.filter(window => shortWindowPattern.test(window.label)) ?? [];
          const week = result?.windows.filter(window => /周|7\s*天|week/i.test(window.label)) ?? [];
          const min = (windows: typeof short) => {
            const values = windows.flatMap(window => window.remainingPercent ?? []);
            return values.length ? Math.min(...values) : null;
          };
          const quota = result?.windows.length ? { shortLabel: '5 小时', shortRemainPct: min(short), shortNote,
            weeklyRemainPct: min(week), resetHint: result.resetAt, windows: result.windows } : null;
          return { ...account, quota, quotaState, quotaNote, status: quotaState === 'exhausted' ? 'quota_exhausted' : account.status };
        })));
      }
      if (path === '/api/deployment') return json(res, await externalStatus());
      if (path === '/api/harnesses') return json(res, await harnessMatrix());
      if (path === '/api/deployment/quota') return json(res, await allProviderQuotas(url.searchParams.get('refresh') === '1'));
      if (path === '/api/download-status') {
        const [present, models] = await Promise.all([
          desktopInstallations(resolve(stateDir,'..')),scan(ollamaPort).catch(() => null),
        ]);
        const installed = { ...present, ollama:present.ollama || models !== null };
        return json(res,{installed,tags:models?.map(model=>model.tag) ?? []});
      }
      if (path === '/api/scan') return json(res, await scan(intBetween(Number(url.searchParams.get('port') || ollamaPort), '端口', 1, 65535)));
      const project = path.match(/^\/api\/projects\/([a-f0-9-]+)$/);
      if (project) {
        const after = url.searchParams.get('afterEventId');
        const snap = workflow.snapshot(project[1], after == null ? undefined : intBetween(Number(after), '事件编号', 0, Number.MAX_SAFE_INTEGER));
        const blockers = extractProjectBlockers(snap as SnapshotLike, { dismissedIds: blockerHub.getDismissedSet() });
        if (remoteSession) {
          const page = after === null ? snap.events.slice(-60) : snap.events.slice(0, 60);
          const runs = snap.runs.slice(0, 6).map(run => ({
            ...run, prompt: run.prompt.slice(0, 2000),
            artifact: run.artifact && run.artifact.length > 6000 ? run.artifact.slice(0, 6000) + '\n…' : run.artifact,
          }));
          const runIds = new Set(runs.map(run => run.id));
          const latest = (entries: Record<string, unknown>) => Object.fromEntries(Object.entries(entries).filter(([id]) => runIds.has(id)));
          return json(res, { ...snap, runs, checkpoints: latest(snap.checkpoints), runMeta: latest(snap.runMeta),
            events: page.map(event => ({ ...event, text: event.text.slice(0, 500) })),
            hasMoreEvents: after !== null && snap.events.length > page.length, blockers,
          });
        }
        const linked = local && workflow.nativeSessionsForProject(project[1]).length > 0;
        const sessionMembers = linked ? snap.members.filter(member => ['GENERAL_LEADER', 'PARTICIPANT'].includes(member.role)).map(member => member.id) : [];
        return json(res, { ...snap, sessionMembers, schedules: schedules.list(project[1]), blockers });
      }
      const projectBlockers = path.match(/^\/api\/projects\/([a-f0-9-]+)\/blockers$/);
      if (projectBlockers) {
        const includeResolved = url.searchParams.get('includeResolved') === '1';
        return json(res, {
          projectId: projectBlockers[1],
          blockers: collectProjectBlockers(projectBlockers[1]),
          ...(includeResolved ? { resolved: blockerHub.recentResolved(projectBlockers[1]) } : {}),
          updatedAt: new Date().toISOString(),
        });
      }
      const projectSchedules = path.match(/^\/api\/projects\/([a-f0-9-]+)\/schedules$/);
      if (projectSchedules) return json(res, schedules.list(projectSchedules[1]));
      const wsInfo = path.match(/^\/api\/projects\/([a-f0-9-]+)\/workspace$/);
      if (wsInfo) return json(res, workflow.workspaceInfo(wsInfo[1]));
      const projContext = path.match(/^\/api\/projects\/([a-f0-9-]+)\/context$/);
      if (projContext) return json(res, workflow.projectContext(projContext[1]));
      const voiceService = path.match(/^\/api\/projects\/([a-f0-9-]+)\/voice-correct\/service$/);
      if (voiceService) return json(res, workflow.voiceCorrectionService(voiceService[1]));
      const projectHandoff = path.match(/^\/api\/projects\/([a-f0-9-]+)\/handoff$/);
      if (projectHandoff) {
        return json(res, await workflow.handoffContext(projectHandoff[1], url.searchParams.get('refresh') === '1'));
      }
      const wsFile = path.match(/^\/api\/projects\/([a-f0-9-]+)\/workspace\/file$/);
      if (wsFile) {
        const proj = studio.project(wsFile[1]);
        if (!proj.workspaceDir) throw new StudioError('INVALID_WORKSPACE', '该项目尚未绑定工作目录。');
        const rel = url.searchParams.get('path') || '';
        return json(res, readWorkspaceFile(proj.workspaceDir, rel));
      }
      const usage = path.match(/^\/api\/projects\/([a-f0-9-]+)\/usage$/);
      if (usage) return json(res, { usage: studio.usage(usage[1]), calls: studio.calls(usage[1]) });
      const supervision = path.match(/^\/api\/projects\/([a-f0-9-]+)\/runs\/([a-f0-9-]+)\/supervision$/);
      if (supervision) {
        if (!local) throw new StudioError('FORBIDDEN','请在本机使用成员监察。');
        return json(res,workflow.supervision(supervision[1],supervision[2]));
      }
      const runTasks = path.match(/^\/api\/projects\/([a-f0-9-]+)\/runs\/([a-f0-9-]+)\/tasks$/);
      if (runTasks) return json(res, workflow.tasks(runTasks[1], runTasks[2]));
      const runLogs = path.match(/^\/api\/projects\/([a-f0-9-]+)\/runs\/([a-f0-9-]+)\/logs$/);
      if (runLogs) return json(res, workflow.commandLogs(runLogs[1], runLogs[2]));
      const evidence = path.match(/^\/api\/projects\/([a-f0-9-]+)\/runs\/([a-f0-9-]+)\/evidence$/);
      if (evidence) {
        const limit = intBetween(Number(url.searchParams.get('limit') ?? 50), '资料页长度', 1, 100);
        const offset = intBetween(Number(url.searchParams.get('offset') ?? 0), '资料起点', 0, Number.MAX_SAFE_INTEGER);
        return json(res, workflow.runEvidence(evidence[1], evidence[2], limit, offset));
      }
      const checkpoint = path.match(/^\/api\/projects\/([a-f0-9-]+)\/runs\/([a-f0-9-]+)\/checkpoint$/);
      if (checkpoint) return json(res, workflow.runCheckpoint(checkpoint[1], checkpoint[2]));
      const snapshots = path.match(/^\/api\/projects\/([a-f0-9-]+)\/runs\/([a-f0-9-]+)\/snapshots$/);
      if (snapshots) return json(res, workflow.runSnapshots(snapshots[1], snapshots[2]));
      const worktree = path.match(/^\/api\/projects\/([a-f0-9-]+)\/runs\/([a-f0-9-]+)\/worktree$/);
      if (worktree) return json(res, workflow.runWorktree(worktree[1], worktree[2]));
      const deliveryExport = path.match(/^\/api\/projects\/([a-f0-9-]+)\/runs\/([a-f0-9-]+)\/deliverables\/([1-9]\d*)\/export$/);
      if (deliveryExport) {
        const [, projectId, runId, versionNo] = deliveryExport;
        const project = studio.project(projectId);
        const version = studio.store.deliverable(projectId, runId, { versionNo: Number(versionNo) });
        if (!version) return json(res, { error: '找不到对应的交付版本。' }, 404);
        const reviewEvent = studio.store.db.prepare("SELECT text FROM studio_events WHERE run_id=? AND id=? AND kind='SUBMIT'")
          .get(runId, version.approvalMeta.submitEventId);
        const output = exportDelivery(project.name, version, String(reviewEvent?.text ?? version.summary),
          url.searchParams.get('format') || 'markdown', url.searchParams.get('lang') || 'zh');
        return res.writeHead(200, { 'Content-Type': output.mime, 'Cache-Control': 'no-store',
          'Content-Disposition': 'attachment; filename="' + output.filename + '"' }).end(output.content);
      }
      const deliverables = path.match(/^\/api\/projects\/([a-f0-9-]+)\/runs\/([a-f0-9-]+)\/deliverables(?:\/([^/]+))?$/);
      if (deliverables) {
        const [, projectId, runId, version] = deliverables;
        return json(res, workflow.deliverables(projectId, runId, version === undefined ? undefined : (/^[1-9]\d*$/.test(version) ? Number(version) : NaN)));
      }
      const operations = path.match(/^\/api\/projects\/([a-f0-9-]+)\/runs\/([a-f0-9-]+)\/operations$/);
      if (operations) {
        return json(res, workflow.operations(operations[1], operations[2]));
      }
      const recovery = path.match(/^\/api\/projects\/([a-f0-9-]+)\/runs\/([a-f0-9-]+)\/recovery$/);
      if (recovery) return json(res, await workflow.checkRecovery(recovery[1], recovery[2], url.searchParams.get('refresh') === '1'));
      const file = path.match(/^\/api\/projects\/([a-f0-9-]+)\/runs\/([a-f0-9-]+)\/export$/);
      if (file) {
        const artifact = workflow.export(file[1], file[2]);
        return res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Disposition': 'attachment; filename="AI-Studio-result.md"' }).end(artifact);
      }
    } else if (req.method === 'POST') {
      const input = await body(req);
      if (input.textOnly !== undefined && (typeof input.textOnly !== 'boolean' ||
          input.textOnly && (!local || !/^\/api\/projects\/[a-f0-9-]+\/runs$/.test(path)))) {
        throw new StudioError('TEXT_UNAVAILABLE','纯文本请求仅支持本机桌面新消息。');
      }
      // Linked conversations accept remote pause/stop, but continuing work or changing its inputs requires the host.
      if (!local) {
        const write = path.match(/^\/api\/(?:mobile\/)?projects\/([a-f0-9-]+)\/(runs(?:\/.*)?|approvals\/.*|dispatch|rules(?:\/.*)?)$/);
        if (write && !/^runs\/[a-f0-9-]+\/(?:pause|stop)$/.test(write[2]) && workflow.nativeSessionsForProject(write[1]).length) {
          throw new StudioError('MOBILE_HOST_ACCESS_DENIED', '已有 AI 对话须从本机桌面端接续。');
        }
      }
      if (path === '/api/claude-runtime-check') {
        if (!local) throw new StudioError('MOBILE_HOST_ACCESS_DENIED', '请在本机检查 Claude Code 隔离环境。');
        return json(res, await diagnoseClaudeRuntime());
      }
      const diagnosticsRoute = path.match(/^\/api\/projects\/([a-f0-9-]+)\/diagnostics$/);
      if (diagnosticsRoute) {
        if (!local) throw new StudioError('MOBILE_HOST_ACCESS_DENIED', '仅允许在桌面端导出诊断日志。');
        if (input.runId != null && (typeof input.runId !== 'string' || !/^[a-f0-9-]{36}$/.test(input.runId))) {
          throw new StudioError('INVALID_INPUT', '请选择有效轮次。');
        }
        const report = buildDiagnosticExport(studio, diagnosticsRoute[1], input.runId ?? undefined);
        res.setHeader('Cache-Control', 'no-store');
        return json(res, report);
      }
      if (path === '/api/account-readiness') {
        if(!local) throw new StudioError('MOBILE_HOST_ACCESS_DENIED','请在本机检查账号。');
        return json(res,await accountReadiness(studio,String(input.accountId||''),{probe:true}));
      }
      const boardRoute=path.match(/^\/api\/projects\/([a-f0-9-]+)\/session-hub$/);
      if(boardRoute){
        if(!local)throw new StudioError('MOBILE_HOST_ACCESS_DENIED','请在本机管理原会话和共享资料。');
        const projectId=boardRoute[1];
        if(input.action==='inspect')return json(res,await inspectSessions(studio,workflow,projectId));
        workflow.assertProjectIdle(projectId);
        if(input.action==='save')return json(res,saveSharedNote(studio,projectId,input));
        if(input.action==='develop'){
          const info=await inspectSessions(studio,workflow,projectId);
          if(!info.canDevelop)throw new StudioError('NATIVE_SESSION_MISMATCH','请检查两场原对话是否仍能读取、账号是否已登录且没有备用账号。');
          if (input.revision!==info.note.revision) throw new StudioError('STALE_NOTE','共享资料已经变更，请重新打开。');
          return json(res,startLinkedDevelopment(studio,workflow,projectId,input),202);
        }
        throw new StudioError('INVALID_INPUT','请选择有效的对话操作。');
      }
      if (path === '/api/recommendations') {
        if (!roles.some(role => role === input.role)) throw new StudioError('INVALID_INPUT', '请选择需要推荐模型的角色。');
        const accounts = Array.isArray(input.accounts) ? input.accounts : await Promise.all(
          studio.accounts.list().map(async account => ({
            ...account,
            quota: await studio.accounts.quota(account).catch(() => null),
          })),
        );
        return json(res, { recommendations: rankAccountModels({
          role: input.role,
          memberName: input.memberName,
          memberFunction: input.memberFunction,
          existingMembers: input.existingMembers,
          accounts,
          coordinatorMode: input.coordinatorMode,
          general: input.general,
        }) });
      }
      if (onMobileListener && (req.socket.destroyed || (!remoteSession && !mobile.accepts(req)))) return;
      const currentSession = needsSession ? (remoteSession ?? mobile.authenticate(req)) : undefined;
      if (needsSession && !currentSession) return json(res, { error: '请先配对手机端。' }, 401);
      if (needsSession) {
        const csrfCheck = validateSessionCsrf(req, currentSession);
        if (!csrfCheck.ok) return json(res, { error: csrfCheck.error, code: 'CSRF_INVALID' }, 403);
      }
      if (path === '/api/mobile/pair') {
        const result = mobile.pair(input.code, input.deviceName);
        if ('error' in result) return json(res, { error: result.error }, result.status);
        res.setHeader('Set-Cookie', mobileCookie(result.token));
        return json(res, { authenticated: true, token: result.token, csrfToken: result.csrfToken, session: result.session });
      }
      if (path === '/api/mobile/logout') {
        if (currentSession) mobile.revoke(currentSession.id);
        res.setHeader('Set-Cookie', mobileCookie());
        return json(res, { ok: true });
      }
      if (path === '/api/mobile/remote/invite') return json(res, await mobileLink.invite());
      if (path === '/api/mobile/remote/approve') return json(res, mobileLink.approve(input.deviceId));
      if (path === '/api/mobile/remote/revoke') return json(res, mobileLink.revoke());
      if (path === '/api/mobile/enable') return json(res, await mobile.enable());
      if (path === '/api/mobile/disable') {
        mobile.disable();
        return json(res, mobile.status());
      }
      if (path === '/api/mobile/code') {
        mobile.refreshCode();
        return json(res, mobile.status());
      }
      if (path === '/api/mobile/revoke') {
        const all = input.all === true;
        const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
        if (all === Boolean(sessionId)) throw new StudioError('MOBILE_REVOKE', '请选择一个设备或撤销全部设备。');
        return json(res, { revoked: mobile.revoke(all ? undefined : sessionId), ...mobile.status() });
      }
      if (path === '/api/mobile/projects/select') {
        const projectId = typeof input.projectId === 'string' ? input.projectId.trim() : '';
        const project = studio.project(projectId);
        mobile.setSelectedProject(project.id, currentSession?.id);
        const snap = workflow.snapshot(project.id);
        const blockers = extractProjectBlockers(snap as SnapshotLike, { dismissedIds: blockerHub.getDismissedSet() });
        blockerHub.syncAndBroadcast({ reason: 'project_selected', projectId: project.id });
        return json(res, { projectId: project.id, project, snapshot: { ...snap, schedules: schedules.list(project.id), blockers }, blockers });
      }
      const mobileContent = path.match(/^\/api\/mobile\/projects\/([a-f0-9-]+)\/content$/);
      if (mobileContent) {
        const project = studio.updateMobileProject(mobileContent[1], input);
        blockerHub.syncAndBroadcast({ reason: 'project_content_updated', projectId: project.id });
        return json(res, project);
      }
      const mobileSelectProject = path.match(/^\/api\/mobile\/projects\/([a-f0-9-]+)\/select$/);
      if (mobileSelectProject) {
        const project = studio.project(mobileSelectProject[1]);
        mobile.setSelectedProject(project.id, currentSession?.id);
        const snap = workflow.snapshot(project.id);
        const blockers = extractProjectBlockers(snap as SnapshotLike, { dismissedIds: blockerHub.getDismissedSet() });
        blockerHub.syncAndBroadcast({ reason: 'project_selected', projectId: project.id });
        return json(res, { projectId: project.id, project, snapshot: { ...snap, schedules: schedules.list(project.id), blockers }, blockers });
      }
      const mobileDraftBrief = path.match(/^\/api\/mobile\/projects\/([a-f0-9-]+)\/draft-brief$/);
      if (mobileDraftBrief) {
        return json(res, await workflow.draftBrief(mobileDraftBrief[1], (input.prompt ?? input.text) as string, {
          allowPayg: billingConsent(mobileDraftBrief[1], input, local) ?? true,
        }));
      }
      const mobileDispatch = path.match(/^\/api\/mobile\/projects\/([a-f0-9-]+)\/dispatch$/);
      if (mobileDispatch) {
        if (!local && workflow.nativeSessionsForProject(mobileDispatch[1]).length) {
          throw new StudioError('MOBILE_HOST_ACCESS_DENIED', '已有 AI 对话须从本机桌面端接续。');
        }
        const promptText = String(input.prompt ?? input.text ?? '');
        if (!local && readMemoryCommand(promptText)) {
          throw new StudioError('MOBILE_MEMORY_DENIED', '请在桌面端管理长期记忆。');
        }
        const runOptions = parseDispatchOptions(input, { local });
        if (billingConsent(mobileDispatch[1], input, local) === false) runOptions.disallowPayg = true;
        const runId = workflow.start(
          mobileDispatch[1],
          (input.prompt ?? input.text) as string,
          input.previousId as string | undefined,
          input.externalConsent as { providers?: unknown; limit?: unknown } | undefined,
          runOptions,
        );
        blockerHub.syncAndBroadcast({ reason: 'run_started', projectId: mobileDispatch[1], runId });
        return json(res, { id: runId, projectId: mobileDispatch[1], runOptions }, 202);
      }
      const mobileRunControl = path.match(/^\/api\/mobile\/projects\/([a-f0-9-]+)\/runs\/([a-f0-9-]+)\/(pause|stop|resume)$/);
      if (mobileRunControl) {
        const [, projectId, runId, ctrl] = mobileRunControl;
        if (ctrl === 'pause') {
          const result = workflow.pause(projectId, runId);
          blockerHub.syncAndBroadcast({ reason: 'run_paused', projectId, runId });
          return json(res, result);
        }
        if (ctrl === 'stop') {
          const result = workflow.stop(projectId, runId);
          blockerHub.syncAndBroadcast({ reason: 'run_stopped', projectId, runId });
          return json(res, result);
        }
        const resumedId = await workflow.resume(projectId, runId, input.externalConsent as { providers?: unknown; limit?: unknown } | undefined, {
          force: Boolean(input.force),
          extraTokens: typeof input.extraTokens === 'number' ? input.extraTokens : undefined,
          allowPayg: resumeConsent(projectId, input, local),
        });
        blockerHub.syncAndBroadcast({ reason: 'run_resumed', projectId, runId });
        return json(res, { id: resumedId }, 202);
      }
      const resolveProjectBlocker = path.match(/^\/api\/projects\/([a-f0-9-]+)\/blockers\/([^/]+)\/resolve$/);
      if (resolveProjectBlocker) {
        return json(res, await resolveBlockerAction(decodeURIComponent(resolveProjectBlocker[2]), input, { projectId: resolveProjectBlocker[1], local }));
      }
      const resolveGlobalBlocker = path.match(/^\/api\/blockers\/([^/]+)\/resolve$/);
      if (resolveGlobalBlocker) {
        return json(res, await resolveBlockerAction(decodeURIComponent(resolveGlobalBlocker[1]), input, { local }));
      }
      const resolveMobileBlocker = path.match(/^\/api\/mobile\/blockers\/([^/]+)\/resolve$/);
      if (resolveMobileBlocker) {
        return json(res, await resolveBlockerAction(decodeURIComponent(resolveMobileBlocker[1]), input, { local }));
      }
      const photoAccount = path.match(/^\/api\/accounts\/([a-f0-9-]+)\/google-avatar$/);
      if (photoAccount) {
        const account = studio.accounts.get(photoAccount[1]);
        if (account.status === 'disconnected') throw new StudioError('ACCOUNT_NOT_FOUND', '此连接已断开。');
        const attempt = startGoogleAvatar(account.id, origin, await gmailInbox.applicationClient());
        return json(res, { ...attempt, ...await oauthBrowser(attempt.url) });
      }
      const uiAction = path.match(/^\/api\/ui\/(preferences|groups|dismiss|project|message|read|position)$/);
      if (uiAction) return json(res, await projectUi.update(uiAction[1], input));
      if (path === '/api/accounts/auto-detect') return json(res, await studio.accounts.autoDetect({ includeDisconnected: Boolean(input.includeDisconnected) }));
      if (path === '/api/agent-checks/run') {
        if (!local) throw new StudioError('MOBILE_HOST_ACCESS_DENIED', '请在桌面端检测执行工具。');
        if (typeof input.provider !== 'string' || !configuredAgentProviders().includes(input.provider)) {
          throw new StudioError('INVALID_PROVIDER', '只检测已添加的执行工具。请先连接这个 AI。');
        }
        // An ACP harness probe calls the harness's model seven times on the vendor account: it
        // only runs when the user confirmed it in the panel (spendQuota: true). Without that, including the automatic
        // check when the panel opens, the harness is not started and only recorded evidence is shown.
        // CLI agents (Codex, Claude Code, ...) answer probes with their model too, so the same consent applies to them.
        const modelProbe = probeSpendsQuota(input.provider);
        const spendQuota = modelProbe && input.spendQuota === true;
        // Authorize each DSH check separately. A normal re-check, subscription consent or a paid task
        // cannot authorize seven metered probes, and an explicit spending restriction always wins.
        const allowMeteredProbe = input.provider === 'deepseek-harness' && spendQuota
          && input.allowMeteredProbe === true && input.disallowPayg !== true && input.allowPayg !== false;
        if (spendQuota && input.provider === 'deepseek-harness' && !allowMeteredProbe) {
          throw new StudioError('PAYG_CONFIRM_REQUIRED', agentProbeNotice(input.provider), {provider:input.provider, billingType:'payg'});
        }
        const checked = await agentChecks.check(input.provider, { force: input.force === true && (!modelProbe || spendQuota), spendQuota, allowMeteredProbe });
        if (isHarnessProvider(input.provider)) await refreshHarnessStates(true);
        if (modelProbe && !spendQuota) return json(res, { ...await withProjectStatus(checked, harnessRuntime), ...harnessSummary(checked),
          ...(['claude-code', 'codex'].includes(input.provider) && harnessRuntime ? {probeNotice: agentProbeNotice(input.provider)} : {}) });
        // New evidence may grant or withdraw the MESH-Probe native route; re-check it live, never assume.
        if (harnessRuntime && isHarnessProvider(input.provider)) void harnessRuntime.warm([input.provider]);
        return json(res, { ...await withProjectStatus(checked, harnessRuntime), ...harnessSummary(checked) });
      }
      if (path === '/api/accounts/login/start') return json(res, await studio.accounts.startLogin(input), 201);
      const cancelLogin = path.match(/^\/api\/accounts\/login\/([a-f0-9-]+)\/cancel$/);
      if (cancelLogin) return json(res, await studio.accounts.cancelLoginSession(cancelLogin[1]));
      const codeLogin = path.match(/^\/api\/accounts\/login\/([a-f0-9-]+)\/code$/);
      if (codeLogin) return json(res, studio.accounts.submitLoginCode(codeLogin[1], input.code));
      const openLogin = path.match(/^\/api\/accounts\/login\/([a-f0-9-]+)\/open$/);
      if (openLogin) return json(res, await studio.accounts.openLoginUrl(openLogin[1]));
      if (path === '/api/accounts/open-url') {
        if (typeof input.url !== 'string') throw new StudioError('INVALID_INPUT', '缺少要打开的官方地址。');
        const browser = input.browser === 'chrome' || input.browser === 'edge' || input.browser === 'default' ? input.browser : 'auto';
        return json(res, await oauthBrowser(input.url, browser));
      }
      if (path === '/api/accounts/connect') return json(res, await studio.accounts.connect(input), 201);
      const acpProbe = path.match(/^\/api\/accounts\/([a-f0-9-]+)\/probe-acp$/);
      if (acpProbe) {
        const connection = studio.accounts.get(acpProbe[1]);
        if (connection.providerId !== 'antigravity' || connection.status !== 'connected') {
          throw new StudioError('INVALID_PROVIDER', '请先连接 Antigravity 订阅客户端。');
        }
        const controller = new AbortController();
        const cancel = () => controller.abort();
        res.once('close', cancel);
        try {
          return json(res, await probeAntigravityAcp(controller.signal));
        } finally {
          res.off('close', cancel);
        }
      }
      const account = path.match(/^\/api\/accounts\/([a-f0-9-]+)\/(reauth|disconnect|refresh-models|update|delete)$/);
      if (account) {
        if (account[2] === 'reauth') return json(res, await studio.accounts.reauth(account[1], input.key));
        if (account[2] === 'disconnect') return json(res, studio.accounts.disconnect(account[1]));
        if (account[2] === 'delete') return json(res, await studio.accounts.remove(account[1]));
        if (account[2] === 'update') return json(res, studio.accounts.updateProfile(account[1], input));
        return json(res, await studio.accounts.refresh(account[1]));
      }
      if (path === '/api/projects') {
        if (!local && (input.importedNote !== undefined || input.nativeSession || (Array.isArray(input.seats) && input.seats.some(seat => seat?.nativeSession)))) {
          throw new StudioError('MOBILE_HOST_ACCESS_DENIED', '只能在本机桌面端连接已有对话。');
        }
        return json(res, await createProject(input), 201);
      }
      const autoStaffing = path.match(/^\/api\/projects\/([a-f0-9-]+)\/auto-staffing$/);
      if (autoStaffing) return json(res, studio.store.setAutoStaffing(autoStaffing[1], input.enabled));
      const autoFallback = path.match(/^\/api\/projects\/([a-f0-9-]+)\/auto-fallback-accounts$/);
      if (autoFallback) return json(res, studio.store.setAutoFallbackAccounts(autoFallback[1], input.enabled));
      // Desktop-only (not in the mobile allowlist): only the project owner at the desktop edits the staffing pool.
      const staffingPoolRoute = path.match(/^\/api\/projects\/([a-f0-9-]+)\/staffing-pool$/);
      if (staffingPoolRoute) return json(res, studio.setStaffingPool(staffingPoolRoute[1], input));
      if (path === '/api/projects/reorder') return json(res, studio.reorderProjects(input.ids));
      if (path === '/api/workspace/pick') return json(res, await pickFolderDialog(typeof input.initialDir === 'string' ? input.initialDir : undefined));
      if (path === '/api/workspace/browse') return json(res, browseLocalDirectories(typeof input.dir === 'string' ? input.dir : undefined));
      if (path === '/api/workspace/mkdir') {
        if (typeof input.parentDir !== 'string' || typeof input.name !== 'string') {
          throw new StudioError('INVALID_INPUT', '请提供父目录路径和新建文件夹名称。');
        }
        return json(res, createLocalDirectory(input.parentDir, input.name), 201);
      }
      if (path === '/api/download') { pull(input.tag); return json(res, { started: true }, 202); }
      if (path === '/api/models') return json(res, await bindLocal(input.tag, intBetween(Number(input.port), '端口', 1, 65535)), 201);
      if (path === '/api/deployment/connect') return json(res, await connectExternal(input.provider,input.key));
      if (path === '/api/deployment/autoconnect') return json(res, await connectDetectedClients());
      if (path === '/api/deployment/model') {
        if (!isExternalProvider(input.provider) || typeof input.model !== 'string') throw new StudioError('INVALID_INPUT','请选择外部工具和模型。');
        const choice = configuredExternalModel(input.provider,input.model);
        const model = studio.saveExternal(input.provider,choice.id,`${externalClients[input.provider].name} · ${choice.name}`.slice(0,80));
        return json(res,model,201);
      }
      const runs = path.match(/^\/api\/projects\/([a-f0-9-]+)\/runs$/);
      if (runs) {
        if (!local && workflow.nativeSessionsForProject(runs[1]).length) {
          throw new StudioError('MOBILE_HOST_ACCESS_DENIED', '已有 AI 对话须从本机桌面端接续。');
        }
        const promptText = String(input.prompt ?? input.text ?? '');
        if (!local && readMemoryCommand(promptText)) {
          throw new StudioError('MOBILE_MEMORY_DENIED', '请在桌面端管理长期记忆。');
        }
        const dispatchOptions = parseDispatchOptions(input, { local });
        if (local && typeof input.sessionTargetMemberId === 'string' && input.sessionTargetMemberId) {
          Object.assign(dispatchOptions, { sessionTargetMemberId: input.sessionTargetMemberId });
        }
        if (billingConsent(runs[1], input, local) === false || (input.allowPayg !== true && workflow.nativeSessionsForProject(runs[1]).length)) dispatchOptions.disallowPayg = true;
        const textOnly = input.textOnly === true;
        if (textOnly) {
          if (!local) throw new StudioError('MOBILE_HOST_ACCESS_DENIED','此通道仅供本机桌面单人聊天。');
          if (input.allowPayg !== true || dispatchOptions.disallowPayg) {
            throw new StudioError('PAYG_CONFIRM_REQUIRED','请单独确认本次纯文本调用的按量费用。');
          }
          if (input.allowHostWide || input.allowNativeSubagents || input.autoWorktree || input.requirePlanApproval
              || input.customPolicy || input.toolMode && input.toolMode !== 'platform') {
            throw new StudioError('TEXT_UNAVAILABLE','纯文本模式不能携带工具或工作区权限。');
          }
        }
        const runId = workflow.start(runs[1], (input.prompt ?? input.text) as string, input.previousId as string | undefined, input.externalConsent as { providers?: unknown; limit?: unknown } | undefined, dispatchOptions, null, textOnly ? {accountId:input.textAccountId,modelId:input.textModelId} : undefined);
        blockerHub.syncAndBroadcast({ reason: 'run_started', projectId: runs[1], runId });
        return json(res, { id: runId }, 202);
      }
      const worktreeAction = path.match(/^\/api\/projects\/([a-f0-9-]+)\/runs\/([a-f0-9-]+)\/worktree\/(preview|merge|preserve|discard)$/);
      if (worktreeAction) {
        const [, projectId, runId, action] = worktreeAction;
        if (action === 'discard' && input.force !== undefined && typeof input.force !== 'boolean') {
          throw new StudioError('INVALID_INPUT', 'force 必须是布尔值。');
        }
        return json(res, await workflow.changeRunWorktree(projectId, runId, action as 'preview' | 'merge' | 'preserve' | 'discard',
          { force: action === 'discard' && input.force === true }));
      }
      const approvePlan = path.match(/^\/api\/projects\/([a-f0-9-]+)\/runs\/([a-f0-9-]+)\/approve-plan$/);
      if (approvePlan) {
        const allowPayg = billingConsent(approvePlan[1], input, local);
        if (!local) assertPaygAllowed(approvePlan[1], input.allowPayg === true, '批准执行方案');
        const approvedRes = await workflow.approvePlan(approvePlan[1], approvePlan[2], typeof input.feedback === 'string' ? input.feedback : undefined, { allowPayg });
        blockerHub.syncAndBroadcast({ reason: 'plan_approved', projectId: approvePlan[1], runId: approvePlan[2] });
        return json(res, approvedRes, 202);
      }
      const staffingDecision = path.match(/^\/api\/projects\/([a-f0-9-]+)\/runs\/([a-f0-9-]+)\/staffing-approval$/);
      if (staffingDecision) {
        const allowPayg = billingConsent(staffingDecision[1], input, local);
        if (!local) assertPaygAllowed(staffingDecision[1], input.allowPayg === true, '处理增员审批并继续执行');
        const staffRes = await workflow.decideStaffing(staffingDecision[1], staffingDecision[2], input.approved, { allowPayg });
        blockerHub.syncAndBroadcast({ reason: 'staffing_decided', projectId: staffingDecision[1], runId: staffingDecision[2] });
        return json(res, staffRes, 202);
      }
      const seatControl = path.match(/^\/api\/projects\/([a-f0-9-]+)\/runs\/([a-f0-9-]+)\/members\/([a-f0-9-]+)\/control$/);
      if (seatControl) {
        if (!local) throw new StudioError('FORBIDDEN','请在本机管理执行成员。');
        const result = workflow.controlMember(seatControl[1],seatControl[2],seatControl[3],input);
        blockerHub.syncAndBroadcast({reason:'member_control',projectId:seatControl[1],runId:seatControl[2]});
        return json(res,result);
      }
      const steerRun = path.match(/^\/api\/projects\/([a-f0-9-]+)\/runs\/([a-f0-9-]+)\/steer$/);
      if (steerRun) {
        const text = typeof input.text === 'string' ? input.text : '';
        if (!local && (readMemoryCommand(text) || text.split(/\r?\n/).some(line => readMemoryCommand(line)))) {
          throw new StudioError('MOBILE_MEMORY_DENIED', '请在桌面端管理长期记忆。');
        }
        return json(res, workflow.steer(steerRun[1], steerRun[2], text), 202);
      }
      const reworkRun = path.match(/^\/api\/projects\/([a-f0-9-]+)\/runs\/([a-f0-9-]+)\/rework$/);
      if (reworkRun) {
        const reworkRes = await workflow.rework(reworkRun[1], reworkRun[2], {
          extraRounds: input.extraRounds === null || input.extraRounds === 'unlimited'
            ? null
            : typeof input.extraRounds === 'number' ? input.extraRounds : undefined,
          feedback: typeof input.feedback === 'string' ? input.feedback : undefined,
          extraTokens: typeof input.extraTokens === 'number' ? input.extraTokens : undefined,
          allowPayg: resumeConsent(reworkRun[1], input, local),
        });
        blockerHub.syncAndBroadcast({ reason: 'run_reworked', projectId: reworkRun[1], runId: reworkRun[2] });
        return json(res, reworkRes, 202);
      }
      const draftBrief = path.match(/^\/api\/projects\/([a-f0-9-]+)\/draft-brief$/);
      if (draftBrief) {
        return json(res, await workflow.draftBrief(draftBrief[1], (input.prompt ?? input.text) as string, {
          allowPayg: billingConsent(draftBrief[1], input, local) ?? true,
        }));
      }
      const voiceCorrect = path.match(/^\/api\/projects\/([a-f0-9-]+)\/voice-correct$/);
      if (voiceCorrect) {
        return json(res, await workflow.correctVoiceTranscript(
          voiceCorrect[1],
          (input.transcript ?? input.text) as string,
          { existingDraft: typeof input.existingDraft === 'string' ? input.existingDraft : undefined },
        ));
      }
      const addRule = path.match(/^\/api\/projects\/([a-f0-9-]+)\/rules$/);
      if (addRule) {
        return json(res, workflow.addProjectRule(addRule[1], input.text as string), 201);
      }
      const delRule = path.match(/^\/api\/projects\/([a-f0-9-]+)\/rules\/([a-f0-9-]+)\/delete$/);
      if (delRule) {
        return json(res, workflow.deleteProjectRule(delRule[1], delRule[2]));
      }
      const createSchedule = path.match(/^\/api\/projects\/([a-f0-9-]+)\/schedules$/);
      if (createSchedule) {
        if (!local) {
          const schedOpts = (input.options && typeof input.options === 'object' ? input.options : {}) as Record<string, unknown>;
          if (input.allowHostWide === true || schedOpts.allowHostWide === true) {
            throw new StudioError('MOBILE_HOST_ACCESS_DENIED', '手机端不支持开启全机权限，请在桌面端操作。');
          }
          if (typeof input.prompt === 'string' && readMemoryCommand(input.prompt)) {
            throw new StudioError('MOBILE_MEMORY_DENIED', '请在桌面端管理长期记忆。');
          }
          if (input.allowPayg !== true) {
            input.options = { ...schedOpts, disallowPayg: true };
          }
        }
        return json(res, schedules.create(createSchedule[1], input), 201);
      }
      const updateSchedule = path.match(/^\/api\/projects\/([a-f0-9-]+)\/schedules\/([a-f0-9-]+)\/update$/);
      if (updateSchedule) {
        if (!local) {
          const schedOpts = (input.options && typeof input.options === 'object' ? input.options : {}) as Record<string, unknown>;
          if (input.allowHostWide === true || schedOpts.allowHostWide === true) {
            throw new StudioError('MOBILE_HOST_ACCESS_DENIED', '手机端不支持开启全机权限，请在桌面端操作。');
          }
          if (typeof input.prompt === 'string' && readMemoryCommand(input.prompt)) {
            throw new StudioError('MOBILE_MEMORY_DENIED', '请在桌面端管理长期记忆。');
          }
          if (input.allowPayg !== true && input.options && typeof input.options === 'object') {
            input.options = { ...schedOpts, disallowPayg: true };
          }
        }
        return json(res, schedules.update(updateSchedule[1], updateSchedule[2], input));
      }
      const deleteSchedule = path.match(/^\/api\/projects\/([a-f0-9-]+)\/schedules\/([a-f0-9-]+)\/delete$/);
      if (deleteSchedule) {
        return json(res, schedules.delete(deleteSchedule[1], deleteSchedule[2]));
      }
      const triggerSchedule = path.match(/^\/api\/projects\/([a-f0-9-]+)\/schedules\/([a-f0-9-]+)\/trigger$/);
      if (triggerSchedule) {
        if (!local) {
          const rule = schedules.get(triggerSchedule[1], triggerSchedule[2]);
          if (rule.options?.allowHostWide === true) {
            throw new StudioError('MOBILE_HOST_ACCESS_DENIED', '手机端不支持触发包含全机权限的定时任务，请在桌面端操作。');
          }
          if (rule.prompt && readMemoryCommand(rule.prompt)) {
            throw new StudioError('MOBILE_MEMORY_DENIED', '请在桌面端管理长期记忆。');
          }
          assertPaygAllowed(triggerSchedule[1], input.allowPayg === true, '触发定时任务');
        }
        return json(res, schedules.trigger(triggerSchedule[1], triggerSchedule[2], !local && input.allowPayg !== true ? { disallowPayg: true } : undefined));
      }
      const pauseRun = path.match(/^\/api\/projects\/([a-f0-9-]+)\/runs\/([a-f0-9-]+)\/pause$/);
      if (pauseRun) {
        const result = workflow.pause(pauseRun[1], pauseRun[2]);
        blockerHub.syncAndBroadcast({ reason: 'run_paused', projectId: pauseRun[1], runId: pauseRun[2] });
        return json(res, result);
      }
      const stopRun = path.match(/^\/api\/projects\/([a-f0-9-]+)\/runs\/([a-f0-9-]+)\/stop$/);
      if (stopRun) {
        const result = workflow.stop(stopRun[1], stopRun[2]);
        blockerHub.syncAndBroadcast({ reason: 'run_stopped', projectId: stopRun[1], runId: stopRun[2] });
        return json(res, result);
      }
      const handoffResume = path.match(/^\/api\/projects\/([a-f0-9-]+)\/handoff\/resume$/);
      if (handoffResume) {
        if (!local) return json(res, { error: '请在桌面端执行跨工具断点续跑。', code: 'DESKTOP_ONLY' }, 403);
        const projectId = handoffResume[1];
        studio.project(projectId);
        let targetRunId = typeof input.runId === 'string' && input.runId.trim() ? input.runId.trim() : '';
        if (!targetRunId) {
          const row = studio.store.db.prepare(
            "SELECT id FROM studio_runs WHERE project_id=? AND state IN ('PAUSED','INTERRUPTED','STOPPED') ORDER BY rowid DESC LIMIT 1",
          ).get(projectId) as { id?: string } | undefined;
          targetRunId = row?.id ?? '';
        }
        if (!targetRunId) {
          throw new StudioError('INVALID_STATE', '当前项目没有处于暂停/中断状态的可续跑轮次。');
        }
        const autoFailover = input.autoFailover !== false;
        const resumedId = await workflow.resume(projectId, targetRunId, input.externalConsent as { providers?: unknown; limit?: unknown } | undefined, {
          force: Boolean(input.force),
          extraTokens: typeof input.extraTokens === 'number' ? input.extraTokens : undefined,
          allowPayg: input.disallowPayg !== true && input.allowPayg === true,
          autoFailover,
        });
        blockerHub.syncAndBroadcast({ reason: 'run_resumed', projectId, runId: targetRunId });
        return json(res, { id: resumedId, runId: targetRunId, autoFailover }, 202);
      }
      const resumeRun = path.match(/^\/api\/projects\/([a-f0-9-]+)\/runs\/([a-f0-9-]+)\/resume$/);
      if (resumeRun) {
        if (!local && workflow.nativeSessionsForProject(resumeRun[1]).length) {
          throw new StudioError('MOBILE_HOST_ACCESS_DENIED', '已有 AI 对话须从本机桌面端接续。');
        }
        const resumedId = await workflow.resume(resumeRun[1], resumeRun[2], input.externalConsent as { providers?: unknown; limit?: unknown } | undefined, {
          force: Boolean(input.force),
          extraTokens: typeof input.extraTokens === 'number' ? input.extraTokens : undefined,
          allowPayg: resumeConsent(resumeRun[1], input, local),
          autoFailover: input.autoFailover === true,
        });
        blockerHub.syncAndBroadcast({ reason: 'run_resumed', projectId: resumeRun[1], runId: resumeRun[2] });
        return json(res, { id: resumedId }, 202);
      }
      const downgradeRun = path.match(/^\/api\/projects\/([a-f0-9-]+)\/runs\/([a-f0-9-]+)\/downgrade$/);
      if (downgradeRun) {
        return json(res, workflow.downgradePermission(
          downgradeRun[1],
          downgradeRun[2],
          input.permissionLevel as PermissionLevel,
          input.customPolicy as CustomPermissionPolicy | null | undefined,
        ));
      }
      const updateRunPermission = path.match(/^\/api\/projects\/([a-f0-9-]+)\/runs\/([a-f0-9-]+)\/permission$/);
      if (updateRunPermission) {
        if (input.allowHostWide === true && !local) {
          throw new StudioError('MOBILE_HOST_ACCESS_DENIED', '手机端不支持开启全机权限，请在桌面端操作。');
        }
        return json(res, workflow.updateRunPermission(
          updateRunPermission[1],
          updateRunPermission[2],
          input.permissionLevel,
          input.customPolicy,
          input.allowNativeSubagents !== undefined ? Boolean(input.allowNativeSubagents) : undefined,
          typeof input.allowHostWide === 'boolean' ? input.allowHostWide : undefined,
        ));
      }
      const updateRunBudget = path.match(/^\/api\/projects\/([a-f0-9-]+)\/runs\/([a-f0-9-]+)\/budget$/);
      if (updateRunBudget) {
        const budgetRes = workflow.updateRunBudget(
          updateRunBudget[1],
          updateRunBudget[2],
          input.hardLimit === null || input.hardLimit === 'unlimited' ? null : input.hardLimit,
        );
        blockerHub.syncAndBroadcast({ reason: 'budget_updated', projectId: updateRunBudget[1], runId: updateRunBudget[2] });
        return json(res, budgetRes);
      }
      const resolveApproval = path.match(/^\/api\/projects\/([a-f0-9-]+)\/approvals\/([a-f0-9-]+)\/resolve$/);
      if (resolveApproval) {
        const approvalRes = workflow.resolveApproval(resolveApproval[1], resolveApproval[2], input.decision as 'APPROVED_ONCE' | 'DENIED');
        blockerHub.syncAndBroadcast({ reason: 'approval_resolved', projectId: resolveApproval[1] });
        return json(res, approvalRes);
      }
      const replayRun = path.match(/^\/api\/projects\/([a-f0-9-]+)\/runs\/([a-f0-9-]+)\/replay$/);
      if (replayRun) {
        const linked = workflow.nativeSessionsForProject(replayRun[1]).length > 0;
        if (linked && !local) throw new StudioError('MOBILE_HOST_ACCESS_DENIED', '已有 AI 对话须从本机桌面端接续。');
        const runOptions: RunOptions = {
          ...(billingConsent(replayRun[1],input,local) === false ? {disallowPayg:true} : linked ? { disallowPayg: input.allowPayg !== true } : {}),
          ...(typeof input.autoWorktree === 'boolean' ? { autoWorktree: input.autoWorktree } : {}),
          ...(typeof input.permissionLevel === 'string' ? { permissionLevel: input.permissionLevel as PermissionLevel } : {}),
          ...(input.customPolicy !== undefined ? { customPolicy: input.customPolicy as CustomPermissionPolicy | null } : {}),
          ...(typeof input.budgetTier === 'string' ? { budgetTier: input.budgetTier as BudgetTier } : {}),
          ...(typeof input.customTokenBudget === 'number' ? { customTokenBudget: input.customTokenBudget } : {}),
          ...(input.toolMode === undefined ? {} : { toolMode: normalizeToolMode(input.toolMode) }),
          ...(input.executionMode === 'fast_direct' || input.executionMode === 'team' || input.executionMode === 'auto' || input.executionMode === 'smart'
            ? { executionMode: input.executionMode as 'auto' | 'fast_direct' | 'team' | 'smart' } : {}),
          ...(typeof input.enableReview === 'boolean' ? { enableReview: input.enableReview } : {}),
      ...(typeof input.enableSummary === 'boolean' ? { enableSummary: input.enableSummary } : {}),
      ...(input.checkMode === 'project' || input.checkMode === 'self' || input.checkMode === 'independent'
            ? { checkMode: input.checkMode as 'project' | 'self' | 'independent' } : {}),
        };
        return json(res, workflow.replay(replayRun[1], replayRun[2], runOptions), 202);
      }
      const compareRuns = path.match(/^\/api\/projects\/([a-f0-9-]+)\/compare$/);
      if (compareRuns) {
        return json(res, workflow.compareRuns(
          compareRuns[1],
          Array.isArray(input.runIds) ? input.runIds as string[] : [],
          input.assertions && typeof input.assertions === 'object' ? input.assertions as { mustInclude?: string[]; mustApprove?: boolean; maxTokens?: number } : undefined,
        ));
      }
      const updateProject = path.match(/^\/api\/projects\/([a-f0-9-]+)\/update$/);
      if (updateProject) {
        studio.updateProject(updateProject[1], {
          name: typeof input.name === 'string' ? input.name : undefined,
          goal: typeof input.goal === 'string' ? input.goal : undefined,
          workspaceDir: input.workspaceDir === null || typeof input.workspaceDir === 'string' ? input.workspaceDir : undefined,
          workMode: input.workMode === 'work' || input.workMode === 'chat' ? input.workMode as WorkMode : undefined,
          instructions: input.instructions === null || typeof input.instructions === 'string' ? input.instructions : undefined,
        });
        return json(res, studio.project(updateProject[1]));
      }
      const updateWs = path.match(/^\/api\/projects\/([a-f0-9-]+)\/workspace\/update$/);
      if (updateWs) {
        studio.updateProject(updateWs[1], {
          workspaceDir: input.workspaceDir === null || typeof input.workspaceDir === 'string' ? input.workspaceDir : undefined,
          workMode: input.workMode === 'work' || input.workMode === 'chat' ? input.workMode as WorkMode : undefined,
        });
        return json(res, studio.project(updateWs[1]));
      }
      const openWsFile = path.match(/^\/api\/projects\/([a-f0-9-]+)\/workspace\/open$/);
      if (openWsFile) {
        const project = studio.project(openWsFile[1]);
        return json(res, openWorkspaceTarget(project.workspaceDir || null, typeof input.path === 'string' ? input.path : '', {
          hostWide: !project.workspaceDir || Boolean(input.hostWide),
        }));
      }
      const revertRun = path.match(/^\/api\/projects\/([a-f0-9-]+)\/runs\/([a-f0-9-]+)\/revert$/);
      if (revertRun) return json(res, await workflow.revertRunChanges(revertRun[1], revertRun[2]));
      const revertStep = path.match(/^\/api\/projects\/([a-f0-9-]+)\/runs\/([a-f0-9-]+)\/revert-step$/);
      if (revertStep) {
        return json(res, await workflow.revertLastStep(
          revertStep[1],
          revertStep[2],
          typeof input.snapshotId === 'string' ? input.snapshotId : undefined,
        ));
      }
      const revertChange = path.match(/^\/api\/projects\/([a-f0-9-]+)\/changes\/([a-f0-9-]+)\/revert$/);
      if (revertChange) return json(res, await workflow.revertFileChange(revertChange[1], revertChange[2]));
      const deleteProject = path.match(/^\/api\/projects\/([a-f0-9-]+)\/delete$/);
      if (deleteProject) {
        workflow.assertProjectIdle(deleteProject[1]);
        const deleted = studio.deleteProject(deleteProject[1]);
        await browserAgent.close(deleteProject[1]);
        return json(res, deleted);
      }
      const addMember = path.match(/^\/api\/projects\/([a-f0-9-]+)\/members$/);
      if (addMember) return json(res, studio.store.atomic(() => {
        const { primary, backup, backups, settings } = seatSettings(input);
        const role = settings.role as 'LEADER' | 'PARTICIPANT' | 'REVIEWER';
        const leaderId = typeof input.leaderId === 'string' ? input.leaderId
          : studio.members(addMember[1]).find(member => member.role === 'GENERAL_LEADER')?.id;
        const member = studio.addMember(addMember[1], { ...settings, role, leaderId: role === 'PARTICIPANT' ? leaderId : null });
        if (primary) studio.accounts.bind(member.id, primary, backup, backups);
        return member;
      }), 201);
      const updateMember = path.match(/^\/api\/projects\/([a-f0-9-]+)\/members\/([a-f0-9-]+)\/update$/);
      if (updateMember) return json(res, studio.store.atomic(() => {
        const member = studio.updateMember(updateMember[1], updateMember[2], {
          name: (input.displayName ?? input.name) as string | undefined,
          function: (input.responsibility ?? input.function) as string | undefined, leaderId: input.leaderId as string | undefined,
        });
        if (input.primary) {
          const primary = studio.accounts.validate(input.primary);
          const backups = studio.accounts.validateBackups(primary, input.backups, input.backup);
          studio.bindAccounts(updateMember[1], updateMember[2], primary, backups[0] ?? null, backups);
        }
        return member;
      }));
      const deleteMember = path.match(/^\/api\/projects\/([a-f0-9-]+)\/members\/([a-f0-9-]+)\/delete$/);
      if (deleteMember) return json(res, studio.removeMember(deleteMember[1], deleteMember[2]));
      const addNote = path.match(/^\/api\/projects\/([a-f0-9-]+)\/members\/([a-f0-9-]+)\/notes$/);
      if (addNote) return json(res, workflow.addMemberNote(addNote[1], addNote[2], input.text as string,
        typeof input.scope === 'string' ? input.scope : 'long_term', typeof input.runId === 'string' ? input.runId : undefined), 201);
      const clearNotes = path.match(/^\/api\/projects\/([a-f0-9-]+)\/members\/([a-f0-9-]+)\/notes\/clear$/);
      if (clearNotes) return json(res, workflow.clearMemberNotes(clearNotes[1], clearNotes[2]));
      const deleteNote = path.match(/^\/api\/projects\/([a-f0-9-]+)\/members\/([a-f0-9-]+)\/notes\/([a-f0-9-]+)\/delete$/);
      if (deleteNote) return json(res, workflow.deleteMemberNote(deleteNote[1], deleteNote[2], deleteNote[3]));
      const bind = path.match(/^\/api\/projects\/([a-f0-9-]+)\/members\/([a-f0-9-]+)\/model$/);
      if (bind) {
        studio.bindModel(bind[1], bind[2], input.modelId, input.effort);
        return json(res, { saved: true });
      }
    }
    json(res, { error: '没有这个页面。' }, 404);
  } catch (error) {
    if (!(error instanceof StudioError)) {
      faultReports.capture('server',error);
      console.error(error);
      return json(res, { error: '操作失败，请在桌面端查看故障报告。' }, 500);
    }
    if (error.code === 'SKILL_NOT_FOUND' || error.code === 'BLOCKER_NOT_FOUND') return json(res, { error: error.message, code: error.code }, 404);
    if (error.code === 'PROJECT_EDIT_CONFLICT') return json(res, { error: error.message, code: error.code }, 409);
    if (error.code === 'PAYG_CONFIRM_REQUIRED' && error.meta?.provider === 'deepseek-harness') {
      return json(res, { error: error.message, code:error.code, provider:'deepseek-harness', billingType:'payg', stage:'billing' }, 403);
    }
    if (error.code === 'MOBILE_HOST_ACCESS_DENIED' || error.code === 'PAYG_CONFIRM_REQUIRED' || error.code === 'READ_ONLY_DENIED' || error.code === 'MOBILE_MEMORY_DENIED') return json(res, { error: error.message, code: error.code }, 403);
    const runNotFound = ['RUN_NOT_FOUND', 'PROJECT_NOT_FOUND'].includes(error.code);
    const worktreeRequest = /\/runs\/[^/]+\/worktree(?:\/(?:preview|merge|preserve|discard))?(?:\?|$)/.test(req.url || '');
    const missingRunView = req.method === 'GET' && runNotFound
      && /\/runs\/[^/]+\/(evidence|checkpoint|snapshots)(?:\?|$)/.test(req.url || '');
    const missingWorktree = worktreeRequest && (runNotFound || error.code === 'WORKTREE_NOT_FOUND');
    const missingDeliverable = req.method === 'GET' && (runNotFound || error.code === 'DELIVERABLE_NOT_FOUND')
      && /\/runs\/[^/]+\/deliverables(?:\/[^/?]+)?(?:\?|$)/.test(req.url || '');
    const worktreeConflict = worktreeRequest && [
      'BUSY', 'WORKTREE_GIT_BUSY', 'WORKTREE_TARGET_BRANCH', 'WORKTREE_TARGET_DIRTY', 'WORKTREE_TARGET_MOVED',
      'WORKTREE_CONFLICT', 'WORKTREE_DISCARD_PROTECTED', 'WORKTREE_CLOSED', 'WORKTREE_MISSING',
      'WORKTREE_CHANGED', 'WORKTREE_CLEANUP_FAILED',
      'WORKTREE_STAGED_CHANGES',
    ].includes(error.code);
    return json(res, {
      error: error.message, code: error.code, resetAt: error.meta?.resetAt ?? null,
      ...(error.meta?.worktree && { worktree: error.meta.worktree, recoveryHint: error.meta.recoveryHint }),
    }, missingRunView || missingWorktree || missingDeliverable ? 404 : worktreeConflict ? 409 : 400);
  }
}

const app = createServer((req, res) => { void handleRequest(req, res); });

function openBrowser() {
  if (!process.argv.includes('--open') || process.platform !== 'win32') return;
  const browser = spawn('explorer.exe', [origin], { detached: true, stdio: 'ignore' });
  browser.on('error', () => {});
  browser.unref();
}

app.on('error', async error => {
  if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') {
    try {
      const health = await fetch(`${origin}/health`, { signal: AbortSignal.timeout(750) });
      if (health.ok && (await health.json()).service === 'AI-Studio') return openBrowser();
    } catch {}
  }
  console.error(error.message);
  process.exitCode = 1;
});
export function startDesktop(options: {
  adapters?: Partial<Record<Provider, ModelAdapter>>;
  accountServices?: NonNullable<ConstructorParameters<typeof Studio>[2]>['services'];
  databaseName?: 'studio.sqlite' | 'acceptance.sqlite';
  autoDetect?: boolean;
  disableAutomations?: boolean;
  browserTestOrigin?: string;
  gmailTransport?: typeof fetch;
  googleAvatarTransport?: typeof fetch;
  oauthBrowser?: typeof openOfficialAuthUrlWithInfo;
  agentCheckDeps?: Partial<AgentCheckDeps>;
} = {}) {
  return new Promise<{ studio: Studio; server: typeof app; schedules: ScheduleManager }>((ready, fail) => {
    const unmonitor=faultReports.monitor();
    app.once('close',unmonitor);
    const failed=(error:Error)=>{
      unmonitor();
      app.off('close',unmonitor);
      if((error as NodeJS.ErrnoException).code!=='EADDRINUSE')faultReports.capture('crash',error,'startup');
      fail(error);
    };
    app.once('error', failed);
    app.listen(port, '127.0.0.1', () => {
      app.off('error', failed);
      try {
        studio = new Studio(resolve(stateDir, options.databaseName ?? 'studio.sqlite'), options.adapters, { root: stateDir, services: options.accountServices });
        textModels = [];
        if (!options.agentCheckDeps && !options.adapters?.['deepseek-harness'] && dshHostAvailable()) {
          studio.textDrivers.set('deepseek-harness',dshText);
        }
        browserAgent = new BrowserAgent({ allowedTestOrigin: options.browserTestOrigin,
          projectExists: id => Boolean(studio.store.project(id)) });
        workflow = new Workflow(studio, { browserAgent, faultReports });
        projectUi = new ProjectUi(studio);
        schedules = new ScheduleManager(studio, workflow);
        triggers = new Triggers(studio, (projectId, task, runOptions) => workflow.start(projectId, task, undefined, undefined, runOptions));
        notifications = new Notifications(studio);
        gmailInbox = new GmailInbox(studio, origin, options.gmailTransport);
        oauthBrowser = options.oauthBrowser ?? openOfficialAuthUrlWithInfo;
        googleAvatarRequest = options.googleAvatarTransport ?? fetch;
        meshCore = new MeshCore(studio.store);
        loadConfiguredAdapters();
        agentChecks = new AgentChecks(studio.store.db, options.agentCheckDeps);
        // The inventory caches by file identity, so re-check on use even immediately after upgrades.
        studio.agentGate = guardAcp(localAgentGate(agentChecks, 0), harnessAvailability, dshHostAvailable);
        reminders = new Reminders(studio.store.db);
        const stopServices = () => {
          iteration?.close();
          setNativeHarnessRoute(null);
          setAcpHarnessRoute(null);
          harnessStates.clear();
          harnessStatesAt = 0;
          harnessRuntime = null;
          studio.codexProjectGate = null;
          studio.claudeProjectGate = null;
          studio.prepareAcpProject = null;
          schedules.stop();
          triggers.stop();
          gmailInbox.close();
          blockerHub.closeAll();
          mobile.disable();
          mobileLink.close();
          void browserAgent.close().catch(() => {});
        };
        selfUpdate = new SelfUpdate({
          port,
          busyRuns: () => (studio.store.db.prepare(`SELECT p.name AS name FROM studio_runs r JOIN projects p ON p.id = r.project_id
            WHERE r.state = 'RUNNING'`).all() as Array<{ name: string }>).map(row => row.name),
          // A consistent copy of the open database, taken by SQLite itself.
          backupDatabase: file => { studio.store.db.exec(`VACUUM INTO '${file.replaceAll("'", "''")}'`); },
          shutdown: () => {
            // SSE can keep the server open. End streams and revoke sessions while SQLite is live.
            app.off('close', stopServices);
            app.close(() => {
              studio.close();
              process.exit(0);
            });
            stopServices();
            setTimeout(() => app.closeAllConnections(), 300).unref();
          },
        });
        iteration = new SelfIteration(studio, workflow, selfUpdate);
        workflow.updateInProgress = () => selfUpdate.switching;
        if (!options.agentCheckDeps) void enableHarnessRoute().catch(() => { setNativeHarnessRoute(null); setAcpHarnessRoute(null); });
        mobile = new MobileBridge(studio.store.db, (req, res) => { void handleRequest(req, res, true); }, mobilePort);
        mobileLink = new MobileLink(studio.store.db, (req, res, session) => { void handleRequest(req, res, true, session); },
          process.env.MESH_REMOTE_RELAY_URL, process.env.MESH_REMOTE_RELAY_TOKEN);
        blockerHub = new BlockerHub(() => collectAllBlockers());
        mobile.setRevokeListener(sessionId => blockerHub.disconnectSession(sessionId));
        if (!options.disableAutomations) schedules.start();
        if (!options.disableAutomations) triggers.start();
        if (!options.disableAutomations) gmailInbox.start();
        app.once('close', stopServices);
        console.log(origin);
        openBrowser();
        if (options.autoDetect !== false && !options.accountServices) {
          void studio.accounts.autoDetect().catch(() => {});
        }
        ready({ studio, server: app, schedules });
      } catch (error) {
        faultReports.capture('crash',error,'startup');
        schedules?.stop();
        triggers?.stop();
        gmailInbox?.close();
        app.close();
        fail(error);
      }
    });
  });
}

// The two switches let an isolated acceptance install (for example the self-update smoke test) start the normal entry
// point without importing this computer's accounts or running schedules; a normal start sets neither.
if (import.meta.main) void startDesktop({
  autoDetect: process.env.MESH_AUTODETECT !== '0',
  disableAutomations: process.env.MESH_DISABLE_AUTOMATIONS === '1',
}).catch(error => {
  if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') return;
  console.error(error);
  process.exitCode = 1;
});
