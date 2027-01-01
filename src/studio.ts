import type { CodexProjectBinding } from './types.ts';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { adapters } from './models.ts';
import type { ModelAdapter } from './models.ts';
import { plainAnswer } from './readonly-reply.ts';
import type { TextDriver, TextGrant } from './text-channel.ts';
import { Store } from './store.ts';
import { ModelProgress } from './model-progress.ts';
import { intBetween, isExternalProvider, isHarnessProvider, requiredText, StudioError } from './types.ts';
import type { BudgetTier, CustomPermissionPolicy, ExternalProvider, Member, MemberSettings, Model, ModelResponse, ModelSettings, PermissionLevel, Provider, SessionCumulativeUsage, ToolMode, WorkMode } from './types.ts';
import { validateWorkspaceDir } from './workspace.ts';
import { resolveToolMode } from './policy.ts';
import { estimateCallCost, reconcileCumulativeSessionUsage } from './budget.ts';
import { Accounts } from './accounts.ts';
import { locateNativeSession } from './native-sessions.ts';
import { staffingCandidateKey } from './model-recommendations.ts';
import type { AccountBinding, BackupBinding } from './types.ts';

export type MeteredModelResponse = ModelResponse & {
  provider: Provider; modelTag: string; costUsd: number; billingType: 'local' | 'subscription' | 'api';
  callId: string; modelId: string; backupAccount: boolean;
};

export type CloudRun = {
  providers: Set<ExternalProvider>;
  remaining: number;
  total?: number;
  spent?: number;
  unlimited?: boolean;
  onSpend?: (remaining: number, spent?: number) => void;
  reserve?: (provider: ExternalProvider, count?: number) => boolean;
};

export function createCloudRun(providers: Iterable<ExternalProvider>, limit: number, onSpend?: (remaining: number, spent?: number) => void): CloudRun {
  const set = new Set(providers);
  const unlimited = !Number.isFinite(limit) || limit <= 0;
  const cloud: CloudRun = {
    providers: set,
    remaining: unlimited ? Number.POSITIVE_INFINITY : limit,
    total: unlimited ? undefined : limit,
    spent: 0,
    unlimited,
    onSpend,
    reserve(provider: ExternalProvider, count = 1) {
      if (!unlimited && !set.has(provider)) throw new StudioError('CLOUD_NOT_AUTHORIZED', '本次运行尚未授权这个外部服务。');
      if (unlimited) {
        cloud.spent = (cloud.spent ?? 0) + count;
        cloud.onSpend?.(cloud.remaining, cloud.spent);
        return true;
      }
      if (cloud.remaining < count) return false;
      cloud.remaining -= count;
      cloud.spent = (cloud.spent ?? 0) + count;
      cloud.onSpend?.(cloud.remaining, cloud.spent);
      return true;
    },
  };
  return cloud;
}

function reserveBudget(cloud: CloudRun | undefined, provider: ExternalProvider): void {
  if (!cloud) return;
  if (cloud.unlimited) {
    cloud.reserve?.(provider, 1);
    return;
  }
  if (!cloud.providers.has(provider)) throw new StudioError('CLOUD_NOT_AUTHORIZED', '本次运行尚未授权这个外部服务。');
  if (cloud.reserve) {
    if (!cloud.reserve(provider, 1)) throw new StudioError('CLOUD_CALL_LIMIT', '本轮调用预算已用完，本次运行已达到外部调用上限。');
    return;
  }
  if (cloud.remaining < 1) throw new StudioError('CLOUD_CALL_LIMIT', '本轮调用预算已用完，本次运行已达到外部调用上限。');
  cloud.remaining -= 1;
  cloud.spent = (cloud.spent ?? 0) + 1;
  cloud.onSpend?.(cloud.remaining, cloud.spent);
}

export class Studio {
  readonly store: Store;
  private readonly modelAdapters: Record<Provider, ModelAdapter>;
  readonly accounts: Accounts;
  readonly progress: ModelProgress;
  // Agent evidence gate (src/agent-check.ts), set by the desktop service: it throws AGENT_UNVERIFIED when the program
  // that would run has no evidence for the level this call needs. Without it nothing is checked (unit tests).
  // Only the desktop installs this gate. It requires both host read access and a live project grant.
  prepareAcpProject: ((provider: string, signal?: AbortSignal) => Promise<void>) | null = null;
  codexProjectGate: ((binding: CodexProjectBinding | null, signal?: AbortSignal) => Promise<boolean>) | null = null;
  claudeProjectGate: ((signal?: AbortSignal) => Promise<void>) | null = null;
  agentGate: ((provider: string, need: 'execute' | 'read_only') => Promise<void>) | null = null;

  constructor(databasePath: string, customAdapters?: Partial<Record<Provider, ModelAdapter>>,
    accountOptions?: { root: string; services?: ConstructorParameters<typeof Accounts>[2] }) {
    this.store = new Store(databasePath);
    this.progress = new ModelProgress(this.store.db);
    this.accounts = new Accounts(
      this.store,
      accountOptions?.root ?? (databasePath && databasePath !== ':memory:' ? dirname(databasePath) : null),
      accountOptions?.services,
    );
    this.store.db.exec(`
      CREATE TABLE IF NOT EXISTS account_payg_calls (
        call_id TEXT PRIMARY KEY REFERENCES calls(id) ON DELETE CASCADE, run_id TEXT NOT NULL,
        account_id TEXT NOT NULL, reserved REAL NOT NULL, settled REAL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS account_payg_run ON account_payg_calls(run_id, account_id);
    `);
    this.modelAdapters = { ...adapters, ...customAdapters };
  }

  private normalizeWorkspaceInput(workspaceDir?: string | null, workMode?: WorkMode | string) {
    const cleaned = typeof workspaceDir === 'string' && workspaceDir.trim() ? validateWorkspaceDir(workspaceDir) : null;
    const requestedMode: WorkMode = workMode === 'work' ? 'work' : 'chat';
    if (requestedMode === 'work' && !cleaned) {
      throw new StudioError('INVALID_WORKSPACE', '开启工作模式前请先绑定一个有效的本机工作目录。');
    }
    return { workspaceDir: cleaned, workMode: requestedMode };
  }

  createProject(input: {
    name: string;
    goal: string;
    workspaceDir?: string | null;
    workMode?: WorkMode;
    instructions?: string | null;
    general: Pick<MemberSettings, 'name' | 'modelId' | 'effort'> & Partial<Pick<MemberSettings, 'function'>>;
    reviewer?: Pick<MemberSettings, 'name' | 'modelId' | 'effort'> & Partial<Pick<MemberSettings, 'function'>>;
  }) {
    const ws = this.normalizeWorkspaceInput(input.workspaceDir, input.workMode ?? (input.workspaceDir ? 'work' : 'chat'));
    const instructions = typeof input.instructions === 'string' && input.instructions.trim() ? input.instructions.trim().slice(0, 4000) : null;
    const project = {
      id: randomUUID(),
      name: requiredText(input.name, '项目名称', 100),
      goal: requiredText(input.goal, '项目目标', 6000),
      workspaceDir: ws.workspaceDir,
      workMode: ws.workMode,
      instructions,
    };
    return this.store.atomic(() => {
      const minRow = this.store.db.prepare('SELECT MIN(sort_order) AS min_order FROM projects').get() as { min_order?: number | null } | undefined;
      const nextOrder = typeof minRow?.min_order === 'number' ? minRow.min_order - 1 : 0;
      this.store.db.prepare('INSERT INTO projects (id, name, goal, sort_order, workspace_dir, work_mode, instructions) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(project.id, project.name, project.goal, nextOrder, project.workspaceDir, project.workMode, project.instructions);
      this.insertMember(project.id, { ...input.general, role: 'GENERAL_LEADER', function: input.general.function ?? '项目统筹' });
      if (input.reviewer) {
        this.insertMember(project.id, { ...input.reviewer, role: 'REVIEWER', function: input.reviewer.function ?? '独立质量审查' });
      }
      this.store.event('PROJECT_CREATED', { name: project.name, workspaceDir: project.workspaceDir, workMode: project.workMode }, project.id);
      return project;
    });
  }

  private hasActiveRun(projectId: string) {
    const db = this.store.db;
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='studio_runs'").get()) return false;
    return Boolean(db.prepare("SELECT 1 FROM studio_runs WHERE project_id=? AND state='RUNNING' LIMIT 1").get(projectId));
  }

  updateProject(projectId: string, input: { name?: string; goal?: string; workspaceDir?: string | null; workMode?: WorkMode; instructions?: string | null }) {
    return this.store.atomic(() => {
      const current = this.project(projectId);
      const name = input.name !== undefined ? requiredText(input.name, '项目名称', 100) : current.name;
      const goal = input.goal !== undefined ? requiredText(input.goal, '项目目标', 6000) : current.goal;
      const nextWsDir = input.workspaceDir !== undefined ? input.workspaceDir : current.workspaceDir;
      const nextMode = input.workMode !== undefined
        ? input.workMode
        : (input.workspaceDir !== undefined && !input.workspaceDir ? 'chat' : (current.workMode ?? 'chat'));
      const ws = input.workspaceDir !== undefined || input.workMode !== undefined
        ? this.normalizeWorkspaceInput(nextWsDir, nextMode)
        : { workspaceDir: current.workspaceDir ?? null, workMode: current.workMode ?? 'chat' };
      const instructions = input.instructions !== undefined
        ? (typeof input.instructions === 'string' && input.instructions.trim() ? input.instructions.trim().slice(0, 4000) : null)
        : (current.instructions ?? null);
      this.store.db.prepare('UPDATE projects SET name=?, goal=?, workspace_dir=?, work_mode=?, instructions=? WHERE id=?')
        .run(name, goal, ws.workspaceDir, ws.workMode, instructions, current.id);
      const updated = { id: current.id, name, goal, workspaceDir: ws.workspaceDir, workMode: ws.workMode, instructions };
      this.store.event('PROJECT_UPDATED', { previous: current, project: updated }, current.id);
      return updated;
    });
  }

  updateMobileProject(projectId: string, input: Record<string, unknown>) {
    if (Object.keys(input).some(key => !['name', 'goal', 'instructions', 'expected'].includes(key))) {
      throw new StudioError('INVALID_INPUT', '手机端只能修改项目名称、目标和项目说明。');
    }
    const name = requiredText(input.name as string, '项目名称', 100);
    const goal = requiredText(input.goal as string, '项目目标', 6000);
    const instructions = input.instructions === null || (typeof input.instructions === 'string' && input.instructions.length <= 4000)
      ? input.instructions : undefined;
    const expected = input.expected as { name?: unknown; goal?: unknown; instructions?: unknown } | undefined;
    if (instructions === undefined || typeof expected?.name !== 'string' || typeof expected.goal !== 'string'
      || (expected.instructions !== null && typeof expected.instructions !== 'string')) {
      throw new StudioError('INVALID_INPUT', '项目资料或编辑版本无效，请重新打开后编辑。');
    }
    const current = this.project(projectId);
    const normalized = instructions?.trim() || null;
    if (name === current.name && goal === current.goal && normalized === (current.instructions ?? null)) return current;
    if (expected.name !== current.name || expected.goal !== current.goal || expected.instructions !== (current.instructions ?? null)) {
      throw new StudioError('PROJECT_EDIT_CONFLICT', '项目资料已有更新，请查看最新版后再保存。');
    }
    return this.updateProject(projectId, { name, goal, instructions: normalized });
  }

  reorderProjects(ids: unknown) {
    if (!Array.isArray(ids) || !ids.length || !ids.every(id => typeof id === 'string')) {
      throw new StudioError('INVALID_INPUT', '项目排序列表格式不正确。');
    }
    return this.store.atomic(() => {
      const existing = this.store.projects().map(p => p.id);
      const existingSet = new Set(existing);
      const unique = [...new Set(ids)].filter(id => existingSet.has(id));
      for (const id of existing) {
        if (!unique.includes(id)) unique.push(id);
      }
      const stmt = this.store.db.prepare('UPDATE projects SET sort_order=? WHERE id=?');
      unique.forEach((id, index) => stmt.run(index, id));
      this.store.event('PROJECTS_REORDERED', { ids: unique }, null);
      return this.store.projects();
    });
  }

  deleteProject(projectId: string) {
    return this.store.atomic(() => {
      const project = this.project(projectId);
      if (this.hasActiveRun(project.id)) {
        throw new StudioError('BUSY', '项目正在执行中，请先暂停或等待结束后再删除。');
      }
      const db = this.store.db;
      const hasTable = (table: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table));
      if (hasTable('studio_approvals')) db.prepare('DELETE FROM studio_approvals WHERE project_id=?').run(project.id);
      if (hasTable('studio_tasks')) db.prepare('DELETE FROM studio_tasks WHERE project_id=?').run(project.id);
      if (hasTable('studio_command_logs')) db.prepare('DELETE FROM studio_command_logs WHERE project_id=?').run(project.id);
      if (hasTable('studio_file_changes')) db.prepare('DELETE FROM studio_file_changes WHERE project_id=?').run(project.id);
      if (hasTable('studio_snapshot_blobs')) db.prepare('DELETE FROM studio_snapshot_blobs WHERE snapshot_id IN (SELECT id FROM studio_step_snapshots WHERE project_id=?)').run(project.id);
      if (hasTable('studio_step_snapshots')) db.prepare('DELETE FROM studio_step_snapshots WHERE project_id=?').run(project.id);
      if (hasTable('studio_evidence')) db.prepare('DELETE FROM studio_evidence WHERE project_id=?').run(project.id);
      if (hasTable('studio_project_rules')) db.prepare('DELETE FROM studio_project_rules WHERE project_id=?').run(project.id);
      if (hasTable('studio_member_notes')) db.prepare('DELETE FROM studio_member_notes WHERE project_id=?').run(project.id);
      if (hasTable('studio_handoffs')) db.prepare('DELETE FROM studio_handoffs WHERE project_id=?').run(project.id);
      if (hasTable('studio_checkpoints')) db.prepare('DELETE FROM studio_checkpoints WHERE project_id=?').run(project.id);
      if (hasTable('studio_events')) db.prepare('DELETE FROM studio_events WHERE run_id IN (SELECT id FROM studio_runs WHERE project_id=?)').run(project.id);
      if (hasTable('studio_runs')) db.prepare('DELETE FROM studio_runs WHERE project_id=?').run(project.id);
      db.prepare('DELETE FROM calls WHERE project_id=?').run(project.id);
      db.prepare('DELETE FROM events WHERE project_id=?').run(project.id);
      db.prepare('UPDATE members SET leader_id=NULL WHERE project_id=? AND role=\'PARTICIPANT\' AND 0').run(project.id);
      // Clear participant rows first to satisfy self-referencing FK (project_id, leader_id)
      db.prepare("DELETE FROM members WHERE project_id=? AND role='PARTICIPANT'").run(project.id);
      db.prepare('DELETE FROM members WHERE project_id=?').run(project.id);
      db.prepare('DELETE FROM projects WHERE id=?').run(project.id);
      this.store.event('PROJECT_DELETED', { id: project.id, name: project.name }, null);
      return { deleted: true, id: project.id };
    });
  }

  addMember(projectId: string, input: MemberSettings & { role: 'LEADER' | 'PARTICIPANT' | 'REVIEWER' }) {
    this.project(projectId);
    if (!['LEADER', 'PARTICIPANT', 'REVIEWER'].includes(input.role)) {
      throw new StudioError('IMMUTABLE_OFFICE', '此职位不可重复添加。');
    }
    return this.store.atomic(() => {
      if (this.hasActiveRun(projectId)) throw new StudioError('BUSY', '请先暂停项目，再添加成员。');
      if (input.role === 'REVIEWER' && this.store.members(projectId).some(member => member.role === 'REVIEWER')) {
        throw new StudioError('IMMUTABLE_OFFICE', '此项目已有独立审查员。');
      }
      return this.insertMember(projectId, input);
    });
  }

  updateMember(projectId: string, memberId: string, input: { name?: string; function?: string; leaderId?: string | null }) {
    return this.store.atomic(() => {
      const current = this.member(projectId, memberId);
      const name = input.name !== undefined ? requiredText(input.name, '成员名称', 80) : current.name;
      const fn = input.function !== undefined ? requiredText(input.function, '功能身份', 120) : current.function;
      let leaderId = current.leaderId ?? null;
      if (current.role === 'PARTICIPANT' && input.leaderId !== undefined) {
        const leader = this.store.member(projectId, input.leaderId ?? '');
        if (!leader || !['LEADER', 'GENERAL_LEADER'].includes(leader.role)) {
          throw new StudioError('INVALID_LEADER', '请选择本项目的一位负责人。');
        }
        leaderId = leader.id;
      }
      this.store.db.prepare('UPDATE members SET name=?, function=?, leader_id=? WHERE project_id=? AND id=?')
        .run(name, fn, leaderId, projectId, current.id);
      const updated = this.member(projectId, current.id);
      this.store.event('MEMBER_UPDATED', { previous: current, member: updated }, projectId);
      return updated;
    });
  }

  removeMember(projectId: string, memberId: string) {
    return this.store.atomic(() => {
      const target = this.member(projectId, memberId);
      if (this.hasActiveRun(projectId)) {
        throw new StudioError('BUSY', '项目正在执行中，请先暂停或等待结束后再调整成员。');
      }
      if (target.role === 'GENERAL_LEADER') {
        throw new StudioError('IMMUTABLE_OFFICE', '项目需要保留总负责人。');
      }
      const activeMembers = this.store.members(projectId);
      const general = activeMembers.find(member => member.role === 'GENERAL_LEADER')!;
      const flexible = Boolean(this.accounts.binding(general.id));
      if (target.role === 'LEADER') {
        const otherLeaders = activeMembers.filter(m => m.role === 'LEADER' && m.id !== target.id);
        if (!otherLeaders.length && !flexible) {
          throw new StudioError('TEAM_INCOMPLETE', '项目至少需要保留一位普通负责人。');
        }
        // Reassign participants under this leader to the first remaining active leader
        this.store.db.prepare("UPDATE members SET leader_id=? WHERE project_id=? AND leader_id=? AND archived=0")
          .run(otherLeaders[0]?.id ?? general.id, projectId, target.id);
      } else if (target.role === 'PARTICIPANT' && !flexible) {
        const otherWorkers = activeMembers.filter(m => m.role === 'PARTICIPANT' && m.id !== target.id);
        if (!otherWorkers.length) {
          throw new StudioError('TEAM_INCOMPLETE', '项目至少需要保留一位参与者。');
        }
      }
      const hasCalls = Boolean(this.store.db.prepare('SELECT 1 FROM calls WHERE project_id=? AND member_id=? LIMIT 1').get(projectId, target.id));
      const hasArchivedChildren = Boolean(this.store.db.prepare('SELECT 1 FROM members WHERE project_id=? AND leader_id=? LIMIT 1').get(projectId, target.id));
      if (hasCalls || hasArchivedChildren) {
        this.store.db.prepare('UPDATE members SET archived=1 WHERE project_id=? AND id=?').run(projectId, target.id);
      } else {
        this.store.db.prepare('DELETE FROM members WHERE project_id=? AND id=?').run(projectId, target.id);
      }
      this.store.event('MEMBER_REMOVED', { member: target, archived: hasCalls || hasArchivedChildren }, projectId);
      return { removed: true, id: target.id };
    });
  }

  private insertMember(projectId: string, input: MemberSettings): Member {
    const model = this.model(input.modelId);
    const effort = input.effort || null;
    if (effort && (!['codex', 'claude-code', 'antigravity'].includes(model.provider) || !['low', 'medium', 'high'].includes(effort))) {
      throw new StudioError('INVALID_INPUT', '请选择该模型支持的推理级别。');
    }
    const member = {
      id: randomUUID(),
      projectId,
      name: requiredText(input.name, '成员名称', 80),
      role: input.role,
      function: requiredText(input.function, '功能身份', 120),
      modelId: model.id,
      effort,
      leaderId: input.leaderId ?? null,
    };
    if (member.role === 'PARTICIPANT' && !['LEADER','GENERAL_LEADER'].includes(this.store.member(projectId, member.leaderId ?? '')?.role ?? '')) {
      throw new StudioError('INVALID_LEADER', '请选择本项目的一位负责人。');
    }
    this.store.db.prepare('INSERT INTO members (id, project_id, name, role, function, model_id, leader_id, effort) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(member.id, member.projectId, member.name, member.role, member.function, member.modelId, member.leaderId, member.effort);
    this.store.event('MEMBER_ADDED', member, projectId);
    return member;
  }

  bindModel(projectId: string, memberId: string, modelId: string, requestedEffort?: unknown) {
    this.store.atomic(() => {
      const member = this.member(projectId, memberId);
      const model = this.model(modelId);
      const effort = requestedEffort === undefined ? (model.id === member.modelId ? member.effort : null) : requestedEffort;
      if (effort != null && (!['codex','claude-code','antigravity'].includes(model.provider) || !['low','medium','high'].includes(String(effort)))) {
        throw new StudioError('INVALID_INPUT', '请选择该模型支持的推理级别。');
      }
      this.store.db.prepare('UPDATE members SET model_id=?, effort=? WHERE project_id=? AND id=?')
        .run(model.id, effort == null ? null : String(effort), projectId, member.id);
      if (model.id !== member.modelId) {
        this.accounts.unbind(member.id);
      }
      this.store.event('MODEL_BOUND', { memberId, previousModelId: member.modelId, modelId }, projectId);
    });
  }

  saveOllama(input: Omit<ModelSettings, 'provider'>, id = randomUUID()): Model {
    return this.saveModel({ ...input,provider:'ollama' },id);
  }

  saveExternal(provider: ExternalProvider, model: string, name: string) {
    const existing = this.models().find(item => item.provider === provider && item.model === model);
    return existing || this.saveModel({provider,model,name,port:443,temperature:0.2,maxOutput:4096,timeoutMs:300000}, randomUUID());
  }

  accountModel(binding: AccountBinding) {
    const validated = this.accounts.validate(binding);
    const account = this.accounts.get(validated.accountId);
    const choice = account.models.find(model => model.id === validated.modelId)!;
    const modelTag = choice.variants?.[validated.effort] ?? choice.id;
    const modelName = (label: string) => label.length <= 80 ? label
      : label.slice(0, 69) + ' ' + createHash('sha256').update(label).digest('hex').slice(0, 10);
    if (account.providerId === 'mock') return this.model('builtin-mock');
    if (account.providerId === 'ollama') {
      const port = account.port ?? 11434;
      return this.models().find(model => model.provider === 'ollama' && model.model === modelTag && model.port === port)
        ?? this.saveOllama({ model: modelTag, name: modelName(`Ollama ${port} · ${modelTag}`), port, temperature: 0.2, maxOutput: 4096, timeoutMs: 120000 });
    }
    return this.saveExternal(account.providerId, modelTag, modelName(`${account.providerId} · ${modelTag}`));
  }

  bindAccounts(projectId: string, memberId: string, primary: AccountBinding, backup: BackupBinding | null, backups?: BackupBinding[]) {
    return this.store.atomic(() => {
      if (this.hasActiveRun(projectId)) throw new StudioError('BUSY', '请先暂停项目，再调整账号。');
      const model = this.accountModel(primary);
      this.bindModel(projectId, memberId, model.id, null);
      this.accounts.bind(memberId, primary, backup, backups);
    });
  }

  // Project creator's auto-staffing candidate pool. New entries must be usable right now; entries that were already
  // saved are kept even if they became unavailable so the creator can still remove other entries, and the runtime
  // reports them instead of silently picking a model outside the pool.
  setStaffingPool(projectId: string, input: unknown) {
    const raw = input && typeof input === 'object' ? input as { mode?: unknown; candidates?: unknown; fillAll?: unknown } : null;
    if (!raw || (raw.mode !== 'auto' && raw.mode !== 'pool')) {
      throw new StudioError('INVALID_INPUT', '请选择「自动推荐」或「仅从候选池挑选」。');
    }
    if (!Array.isArray(raw.candidates)) throw new StudioError('INVALID_INPUT', '候选模型列表格式不正确。');
    if (raw.candidates.length > 24) throw new StudioError('INVALID_INPUT', '自动增援候选池最多保留 24 个模型。');
    const mode = raw.mode;
    const items = raw.candidates as unknown[];
    return this.store.atomic(() => {
      const current = this.project(projectId);
      const saved = new Set((current.staffingPool?.candidates ?? []).map(staffingCandidateKey));
      const candidates: AccountBinding[] = [];
      const seen = new Set<string>();
      for (const item of items) {
        const value = item && typeof item === 'object' ? item as Partial<Record<keyof AccountBinding, unknown>> : {};
        const fields = [value.providerId, value.accountId, value.modelId, value.effort];
        if (!fields.every(field => typeof field === 'string' && field.trim())) {
          throw new StudioError('INVALID_INPUT', '每个候选都需要指定供应商、账号、模型和推理强度。');
        }
        const candidate = { providerId: value.providerId, accountId: value.accountId, modelId: value.modelId, effort: value.effort } as AccountBinding;
        const key = staffingCandidateKey(candidate);
        if (seen.has(key)) continue;
        seen.add(key);
        if (saved.has(key)) {
          candidates.push(candidate);
          continue;
        }
        if (candidate.providerId === 'mock' || candidate.accountId === 'builtin-mock') {
          throw new StudioError('INVALID_INPUT', '内置模拟模型不能作为自动增援候选。');
        }
        const account = this.accounts.get(candidate.accountId);
        if (account.providerId !== candidate.providerId) {
          throw new StudioError('PROVIDER_MISMATCH', `所选账号属于 ${account.providerId}（${account.billingType === 'payg' ? '按量付费' : account.billingType === 'local' ? '本地' : '订阅'}），与候选声明的 ${candidate.providerId} 不一致，请重新选择。`);
        }
        candidates.push(this.accounts.validate(candidate));
      }
      if (raw.fillAll !== undefined && typeof raw.fillAll !== 'boolean') throw new StudioError('INVALID_INPUT', '「全部增援」只能是开或关。');
      return this.store.setStaffingPool(projectId, { mode, candidates, ...(mode === 'pool' && raw.fillAll === true ? { fillAll: true } : {}) });
    });
  }

  private saveModel(input: ModelSettings, id: string): Model {
    const name = requiredText(input.name, '配置名称', 80);
    const tag = requiredText(input.model, '模型标签', 160);
    if (!Number.isFinite(input.temperature) || input.temperature < 0 || input.temperature > 2) {
      throw new StudioError('INVALID_INPUT', '温度需要在 0 到 2 之间。');
    }
    const model: Model = {
      id, name, model: tag, provider: input.provider, temperature: input.temperature,
      port: intBetween(input.port, '端口', 1, 65535),
      maxOutput: intBetween(input.maxOutput, '最大输出 Token', 1, 8192),
      timeoutMs: intBetween(input.timeoutMs, '超时毫秒数', 100, 300000),
    };
    return this.store.atomic(() => {
      const previous = this.store.model(id);
      if (previous?.provider === 'mock') throw new StudioError('BUILTIN_MODEL', '内置模拟模型由系统维护。');
      if (this.store.db.prepare('SELECT id FROM models WHERE name=? AND id!=?').get(name, id)) {
        throw new StudioError('DUPLICATE_MODEL', '已有同名模型配置。');
      }
      // Providers newer than some v3 databases' models.provider CHECK (compatible-api, grok-build, ACP harnesses) are
      // stored as the 'mock' placeholder plus their real provider in model_provider_extensions; reads COALESCE it back.
      const extendedProvider = model.provider === 'compatible-api' || model.provider === 'grok-build' || isHarnessProvider(model.provider);
      this.store.db.prepare(`INSERT INTO models VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET name=excluded.name, model=excluded.model,
          port=excluded.port, temperature=excluded.temperature,
          max_output=excluded.max_output, timeout_ms=excluded.timeout_ms`)
        .run(id, name, extendedProvider ? 'mock' : model.provider, tag, model.port, model.temperature, model.maxOutput, model.timeoutMs);
      if (extendedProvider) {
        this.store.db.prepare('INSERT INTO model_provider_extensions VALUES (?,?) ON CONFLICT(model_id) DO UPDATE SET provider=excluded.provider')
          .run(id, model.provider);
      }
      this.store.event(previous ? 'MODEL_UPDATED' : 'MODEL_ADDED', { previous, model });
      return model;
    });
  }

  removeModel(modelId: string) {
    this.store.atomic(() => {
      const model = this.model(modelId);
      if (model.provider === 'mock') throw new StudioError('BUILTIN_MODEL', '内置模拟模型由系统维护。');
      if (this.store.db.prepare('SELECT 1 FROM members WHERE model_id=? LIMIT 1').get(modelId)) {
        throw new StudioError('MODEL_IN_USE', '这个配置仍有成员在使用。请先把相关成员切换到其他模型。');
      }
      this.store.db.prepare('DELETE FROM models WHERE id=?').run(modelId);
      this.store.event('MODEL_REMOVED', model);
    });
  }

  async checkModel(modelId: string) {
    const model = this.model(modelId);
    try {
      await this.modelAdapters[model.provider].check(model);
      this.store.event('MODEL_CHECKED', { modelId, status: 'READY' });
    } catch (error) {
      this.store.event('MODEL_CHECKED', { modelId, status: 'FAILED', code: error instanceof StudioError ? error.code : 'UNEXPECTED' });
      throw error;
    }
  }

  // Only the desktop composition registers model-only drivers. No tool authority is
  // derived from this registry, including for the same provider's native adapter.
  readonly textDrivers = new Map<string, TextDriver>();

  textGrant(projectId: string, memberId: string): TextGrant {
    const project = this.project(projectId);
    const members = this.members(projectId);
    const primary = this.accounts.binding(memberId)?.primary;
    const driver = primary && this.textDrivers.get(primary.providerId);
    if (project.workspaceDir || project.workMode !== 'chat' || members.length !== 1
      || members[0].id !== memberId || members[0].role !== 'GENERAL_LEADER'
      || !primary || !driver || !driver.accepts(primary.modelId)) {
      throw new StudioError('TEXT_UNAVAILABLE','纯文本模式需要未绑定目录的单人聊天项目和受支持的账号模型。');
    }
    const binding = this.accounts.validate(primary);
    return { projectId, memberId, binding, driver };
  }

  async testMember(
    projectId: string,
    memberId: string,
    text: string,
    onRetry?: (code: string) => void | boolean,
    cloud?: CloudRun,
    meta?: {
      permissionLevel?: PermissionLevel;
      customPolicy?: CustomPermissionPolicy | null;
      toolMode?: ToolMode;
      budgetTier?: BudgetTier;
      allowNativeSubagents?: boolean;
      maxTurns?: number;
      maxAllowedOutput?: number;
      workDir?: string | null;
      allowHostWide?: boolean;
      binding?: AccountBinding;
      runId?: string;
      costLimitUsd?: number | null;
      backupAccount?: boolean;
      signal?: AbortSignal;
      persistSession?: boolean;
      resumeSessionId?: string | null;
      requireResume?: boolean;
      resumeFallbackPrompt?: string;
      previousSessionUsage?: SessionCumulativeUsage | null;
      trustedProtocol?: string;
      platformFileReply?: boolean;
      chatMessages?: Array<Record<string, unknown>>;
      onCallStart?: (callId: string) => void;
      onMetered?: (reply: MeteredModelResponse) => void;
      textGrant?: TextGrant;
      cliDeadlineMs?: number;
    },
  ) {
    if (meta?.signal?.aborted) throw new StudioError('RUN_STOPPED', '已停止当前运行。');
    const prompt = requiredText(text, '模型请求', 128 * 1024);
    const binding = meta?.binding;
    const account = binding ? this.accounts.get(binding.accountId) : null;
    const connectedModel = binding ? this.accountModel(binding) : null;
    const execution = account ? await this.accounts.execution(account) : {};
    if (meta?.requireResume) {
      if (!account || meta.toolMode !== 'platform' || !meta.resumeSessionId) {
        throw new StudioError('MODEL_SESSION_RESUME', '缺少接续原对话需要的账号、会话或目录。');
      }
      const roots = account.providerId === 'codex' ? await this.accounts.codexSessionHomes(account) : [process.env.CLAUDE_CONFIG_DIR];
      const { candidate, root } = await locateNativeSession(account.providerId, meta.resumeSessionId, account.id, roots);
      if (account.providerId === 'claude-code') {
        if (!meta.workDir || !candidate.cwd) {
          throw new StudioError('MODEL_SESSION_RESUME', 'Claude Code 需要原对话的工作目录。');
        }
        const expectedDir = resolve(candidate.cwd);
        const actualDir = resolve(meta.workDir);
        const sameDir = process.platform === 'win32'
          ? expectedDir.toLowerCase() === actualDir.toLowerCase()
          : expectedDir === actualDir;
        if (!sameDir) {
          throw new StudioError('MODEL_SESSION_RESUME', '所选对话的工作目录已改变。');
        }
      }
      if (account.providerId === 'codex') execution.codexHome = root;
    }
    if (account && (account.providerId.endsWith('-api') || account.providerId === 'deepseek-harness')) {
      const latest = this.accounts.get(account.id);
      if (latest.status !== 'connected' || latest.quotaPoolId !== account.quotaPoolId || latest.billingType !== account.billingType) {
        throw new StudioError('MODEL_AUTH', '账号授权或计费状态已更新，请重试。');
      }
      if (meta?.backupAccount && latest.billingType === 'payg' && meta.costLimitUsd == null) {
        throw new StudioError('BACKUP_COST_LIMIT', '该备用连接已改为按量账号，请先设置本轮费用上限。');
      }
    }
    let codexPlatform = false;
    const textGrant = meta?.textGrant;
    if (textGrant) {
      const fresh = this.textGrant(projectId,memberId);
      if (textGrant.projectId !== projectId || textGrant.memberId !== memberId || textGrant.driver !== fresh.driver
        || !binding || !account || binding !== textGrant.binding || fresh.binding.accountId !== binding.accountId
        || fresh.binding.modelId !== binding.modelId || fresh.binding.providerId !== binding.providerId
        || meta.permissionLevel !== 'read_only' || meta.toolMode !== 'platform' || meta.workDir
        || meta.allowHostWide || meta.allowNativeSubagents || meta.persistSession || meta.requireResume
        || meta.resumeSessionId || meta.backupAccount || meta.trustedProtocol || meta.chatMessages) {
        throw new StudioError('TEXT_UNAVAILABLE','本次纯文本授权与当前账号、模型或权限不符。');
      }
    } else if (this.agentGate) {
      // A connected account is not evidence. The program that would run must be detected for this version and
      // environment: its own tools with write access need "execute", everything else at least "read_only".
      const provider = (connectedModel ?? this.model(this.member(projectId, memberId).modelId)).provider;
      const level = meta?.permissionLevel ?? 'read_only';
      const mode = resolveToolMode(provider, { level, custom: meta?.customPolicy ?? null }, meta?.toolMode);
      const write = mode === 'native_full' && (level === 'workspace' || level === 'full_access');
      if (write && provider === 'claude-code' && this.claudeProjectGate && meta?.allowHostWide !== true
          && meta?.workDir && !meta.requireResume && !meta.resumeSessionId) {
        await this.claudeProjectGate(meta.signal);
        execution.requireIsolatedClaude = true;
      } else if (write && provider === 'codex' && this.codexProjectGate && meta?.allowHostWide !== true && meta?.workDir) {
        const selected = account?.providerId === 'codex' && account.billingType === 'subscription' && execution.codexHome
          ? {id: account.id, pool: account.quotaPoolId, home: execution.codexHome} : null;
        if (meta.requireResume || meta.resumeSessionId) {
          await this.agentGate(provider, 'read_only');
          codexPlatform = true;
        } else if (await this.codexProjectGate(selected, meta.signal)) {
          if (!selected) throw new StudioError('HARNESS_DENIED', '请选择已授权的 Codex 账号。');
          execution.isolatedCodexAccount = selected;
        } else codexPlatform = true;
      } else {
        await this.agentGate(provider, write ? 'execute' : 'read_only');
        if (write && isHarnessProvider(provider) && meta?.workDir && meta.allowHostWide !== true) {
          await this.prepareAcpProject?.(provider, meta.signal);
        }
      }
    }
    if (execution && meta?.signal) execution.signal = meta.signal;
    if (binding && execution && binding.effort !== 'default' && !account?.models.find(m => m.id === binding.modelId)?.variants?.[binding.effort]) {
      execution.effort = binding.effort;
    }
    const { project, member, model, callId } = this.store.atomic(() => {
      const project = this.project(projectId);
      const member = this.member(projectId, memberId);
      const configured = connectedModel ?? this.model(member.modelId);
      const currentAccount = execution.isolatedCodexAccount && account ? this.accounts.get(account.id) : null;
      if ((execution.requireIsolatedClaude && configured.provider !== 'claude-code')
          || (execution.isolatedCodexAccount && (configured.provider !== 'codex' || currentAccount?.status !== 'connected'
            || currentAccount.billingType !== 'subscription' || currentAccount.quotaPoolId !== execution.isolatedCodexAccount.pool))) {
        throw new StudioError('AGENT_UNVERIFIED', '执行模型在授权期间改变，已停止。');
      }
      const model = meta?.maxAllowedOutput === undefined ? configured
        : { ...configured, maxOutput: Math.min(configured.maxOutput, meta.maxAllowedOutput) };
      const cap = meta?.costLimitUsd;
      let reservation: number | undefined;
      if (cap != null && meta?.runId && account) {
        // Reserve at a conservative ceiling before any paid request, and retain that
        // reservation when the provider cannot confirm usage or the process stops.
        const inputBound = Buffer.byteLength((meta?.chatMessages ? JSON.stringify(meta.chatMessages) : prompt) + project.goal + (project.instructions ?? ''), 'utf8') + 16384;
        const reserveMaxOut = model.provider === 'deepseek-api' && meta?.maxAllowedOutput === undefined
          ? Math.max(model.maxOutput, 16384)
          : model.maxOutput;
        reservation = Math.ceil((inputBound * 50 + reserveMaxOut * 200) / 100) / 10000;
        const row = this.store.db.prepare('SELECT COALESCE(SUM(COALESCE(settled,reserved)),0) AS spent FROM account_payg_calls WHERE run_id=? AND account_id=?')
          .get(meta.runId, account.id);
        if (Number(row?.spent ?? 0) + reservation > cap) throw new StudioError('BACKUP_COST_LIMIT', '备用按量账号的预算不足以覆盖下一次调用。');
      }
      if (isExternalProvider(model.provider)) {
        reserveBudget(cloud, model.provider);
      }
      const callId = this.store.startCall(member, model);
      meta?.onCallStart?.(callId);
      if (reservation !== undefined) this.store.db.prepare('INSERT INTO account_payg_calls VALUES (?,?,?,?,NULL)')
        .run(callId, meta!.runId!, account!.id, reservation);
      return { project, member, model, callId };
    });
    const external = isExternalProvider(model.provider);
    execution.toolMode = resolveToolMode(model.provider, {
      level: meta?.permissionLevel ?? 'read_only', custom: meta?.customPolicy ?? null,
    }, meta?.toolMode);
    if (codexPlatform) execution.toolMode = 'platform';
    if (meta?.cliDeadlineMs && meta.signal && meta.permissionLevel === 'read_only' && execution.toolMode === 'platform'
        && !meta.workDir && !meta.requireResume && !meta.resumeSessionId && !meta.allowHostWide
        && ['antigravity','claude-code','codex'].includes(model.provider)) {
      execution.cliDeadlineMs = meta.cliDeadlineMs;
    }
    if (meta?.allowNativeSubagents !== undefined) execution.allowNativeSubagents = meta.allowNativeSubagents;
    if (meta?.maxTurns !== undefined) execution.maxTurns = meta.maxTurns;
    if (meta?.maxAllowedOutput !== undefined) execution.maxOutputTokens = model.maxOutput;
    if (meta?.workDir !== undefined) execution.workDir = meta.workDir;
    else if (execution.toolMode === 'native_full' && project.workspaceDir) execution.workDir = project.workspaceDir;
    if (meta?.persistSession) execution.persistSession = true;
    if (meta?.resumeSessionId) execution.resumeSessionId = meta.resumeSessionId;
    if (meta?.requireResume) execution.requireResume = true;
    if (meta?.resumeFallbackPrompt) execution.resumeFallbackPrompt = meta.resumeFallbackPrompt;
    if (meta?.previousSessionUsage) execution.previousSessionUsage = meta.previousSessionUsage;
    if (meta?.platformFileReply) execution.platformFileReply = true;
    if (meta?.trustedProtocol) execution.trustedProtocol = meta.trustedProtocol;
    if (meta?.chatMessages) execution.chatMessages = meta.chatMessages;
    if (execution.toolMode === 'native_full' && meta?.allowHostWide !== true) {
      if (execution.workDir) execution.projectOnly = true;
      else execution.toolMode = 'platform';
    }
    for (let attempt = 1; attempt <= 2; attempt++) {
      this.store.db.prepare('UPDATE calls SET attempts=? WHERE id=?').run(attempt, callId);
      const tracking = meta?.runId
        ? this.progress.start(projectId,meta.runId,callId,member.id,model.provider,attempt,meta.signal) : undefined;
      let result;
      try {
        if (meta?.signal?.aborted) throw new StudioError('RUN_STOPPED', '已停止当前运行。');
        result = textGrant
          ? await textGrant.driver.reply(textGrant.binding.modelId, prompt, model.maxOutput, meta?.signal, tracking?.report)
          : await this.modelAdapters[model.provider].complete(model, {
          project: meta?.workDir ? { ...project, workspaceDir: meta.workDir } : project,
          member,
          prompt,
          permissionLevel: meta?.permissionLevel,
          budgetTier: meta?.budgetTier,
          execution: tracking && ['claude-code','antigravity','codex','ollama','mock'].includes(model.provider)
            ? {...execution,onProgress:tracking.report} : execution,
        });
        if (!textGrant && !result.answer.trim()) throw new StudioError('MODEL_RESPONSE', '模型没有返回可用内容。');
        if (execution.requireResume && (result.sessionId !== execution.resumeSessionId || result.sessionResumed !== true)) {
          throw new StudioError('MODEL_SESSION_RESUME', '模型未确认恢复原对话，本次请求已停止。');
        }
      } catch (error) {
        const code = error instanceof StudioError ? error.code : 'UNEXPECTED';
        tracking?.finish(code);
        if (code === 'RUN_STOPPED' || meta?.signal?.aborted) {
          this.store.db.prepare(`UPDATE calls SET finished_at=?, status='FAILED',
            error_code='RUN_STOPPED', error_message='已停止当前运行。' WHERE id=?`).run(new Date().toISOString(), callId);
          throw error instanceof StudioError ? error : new StudioError('RUN_STOPPED', '已停止当前运行。');
        }
        const retryable = code === 'MODEL_OFFLINE' || code === 'MODEL_BUSY'
          || (onRetry && (code === 'MODEL_TIMEOUT' || code === 'MODEL_CONNECTION'));
        const isCli = ['codex', 'claude-code', 'antigravity'].includes(model.provider);
        const cliTransient = isCli && (['MODEL_BUSY', 'MODEL_TIMEOUT', 'MODEL_CONNECTION', 'MODEL_RESPONSE'].includes(code)
          || (code === 'MODEL_CLI' && /temporar|timed? out|interrupted|broken pipe|no output|tool.*failed|工具.*失败/i.test(error instanceof Error ? error.message : '')));
        const canRetryExternal = external && (code === 'MODEL_BUSY' || cliTransient) && (!cloud || cloud.unlimited || cloud.remaining > 0);
        // A resumed session may already have stored the prompt when its receipt was lost.
        if (!textGrant && !execution.requireResume && !execution.requireIsolatedClaude && !execution.isolatedCodexAccount && meta?.costLimitUsd == null && attempt === 1 && (external ? canRetryExternal : retryable) && onRetry?.(code) !== false) {
          let reserved = !external;
          if (external) {
            try {
              reserveBudget(cloud, model.provider as ExternalProvider);
              reserved = true;
            } catch {
              reserved = false;
            }
          }
          if (reserved) {
            const waitMs = error instanceof StudioError && error.meta?.retryAfterMs
              ? Math.max(200, Math.min(2000, error.meta.retryAfterMs))
              : 200;
            await delay(waitMs);
            continue;
          }
        }
        const message = error instanceof StudioError ? error.message : '模型测试发生未知错误。';
        this.store.db.prepare(`UPDATE calls SET finished_at=?, status='FAILED',
          error_code=?, error_message=? WHERE id=?`).run(new Date().toISOString(), code, message, callId);
        throw error;
      }
      const isCumulativeSession = model.provider === 'antigravity' && Boolean(execution.persistSession && result.sessionId);
      const resumedSession = Boolean(
        execution.resumeSessionId
        && result.sessionId === execution.resumeSessionId
        && result.sessionResumed !== false,
      );
      const reconciled = isCumulativeSession
        ? reconcileCumulativeSessionUsage(
            result,
            execution.previousSessionUsage,
            resumedSession,
          )
        : null;
      const turnInput = reconciled ? reconciled.delta.input : result.input;
      const turnOutput = reconciled ? reconciled.delta.output : result.output;
      const cached = reconciled
        ? reconciled.delta.cached
        : (typeof result.cached === 'number' && result.cached >= 0 ? result.cached : null);
      const billing = account?.billingType === 'subscription'
        ? { billingType: 'subscription' as const, costUsd: 0 }
        : estimateCallCost(model.provider, model.model, turnInput ?? 0, turnOutput ?? 0, cached ?? 0);
      const reply = {
        ...result,
        input: turnInput,
        output: turnOutput,
        cumulativeSessionUsage: reconciled?.cumulative ?? result.cumulativeSessionUsage ?? null,
        toolMode: result.toolMode ?? execution.toolMode,
        cached,
        costUsd: billing.costUsd,
        billingType: billing.billingType,
        callId,
        attempts: attempt,
        modelId: model.id,
        provider: model.provider,
        modelTag: model.model,
      };
      const invalidText = textGrant && !plainAnswer(reply.answer,reply,true);
      const invalidReason = '没有收到完整纯文本答复，未执行工具，未自动重试。';
      tracking?.finish(invalidText ? 'TEXT_RESPONSE' : undefined,reply.answer,reply.output);
      this.store.atomic(() => {
        if (meta?.costLimitUsd != null && turnInput != null && turnOutput != null) {
          const upper = (turnInput * 50 + turnOutput * 200) / 1_000_000;
          this.store.db.prepare('UPDATE account_payg_calls SET settled=? WHERE call_id=?').run(upper, callId);
        }
        // Even a provider that ignores cancellation may bill the late response.
        const cancelled = meta?.signal?.aborted;
        this.store.db.prepare("UPDATE calls SET finished_at=?, status=?, error_code=?, error_message=?, input_tokens=?, output_tokens=?, cached_tokens=?, cost_usd=? WHERE id=?")
          .run(new Date().toISOString(), cancelled || invalidText ? 'FAILED' : 'SUCCEEDED',
            cancelled ? 'RUN_STOPPED' : invalidText ? 'TEXT_RESPONSE' : null,
            cancelled ? '调用已取消，迟到结果已丢弃。' : invalidText ? invalidReason : null, turnInput, turnOutput, cached, billing.costUsd, callId);
        meta?.onMetered?.({ ...reply, backupAccount: !!meta.backupAccount });
      });
      if (meta?.signal?.aborted) throw new StudioError('RUN_STOPPED', '调用已取消，迟到结果已丢弃。');
      if (invalidText) throw new StudioError('TEXT_RESPONSE',invalidReason);
      return reply;
    }
    throw new Error('Model call loop exited unexpectedly');
  }

  projects() { return this.store.projects(); }
  models() { return this.store.models(); }
  members(projectId: string) { return this.store.members(this.project(projectId).id); }

  calls(projectId: string) {
    return this.store.db.prepare(`SELECT id, started_at, finished_at, member_id, member_name, role, model_name, provider, model,
      status, attempts, input_tokens, output_tokens, cached_tokens, cost_usd, error_code, error_message
      FROM calls WHERE project_id=? ORDER BY rowid DESC LIMIT 100`).all(this.project(projectId).id);
  }

  usage(projectId: string) {
    return this.store.db.prepare(`SELECT model_id, model_name, provider, model, COUNT(*) AS calls,
      COUNT(*) FILTER (WHERE status='SUCCEEDED') AS succeeded,
      COUNT(*) FILTER (WHERE status='FAILED') AS failed,
      SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens,
      SUM(cached_tokens) AS cached_tokens, SUM(cost_usd) AS cost_usd,
      COUNT(*) FILTER (WHERE status='SUCCEEDED' AND input_tokens IS NULL) AS unknown_input,
      COUNT(*) FILTER (WHERE status='SUCCEEDED' AND output_tokens IS NULL) AS unknown_output
      FROM calls WHERE project_id=? GROUP BY model_id, model_name, provider, model`).all(this.project(projectId).id);
  }

  private model(id: string) {
    const model = this.store.model(id);
    if (!model) throw new StudioError('MODEL_NOT_FOUND', '此模型配置不存在。');
    return model;
  }

  private project(id: string) {
    const project = this.store.project(id);
    if (!project) throw new StudioError('PROJECT_NOT_FOUND', '此项目不存在。');
    return project;
  }

  private member(projectId: string, id: string) {
    const member = this.store.member(projectId, id);
    if (!member) throw new StudioError('MEMBER_NOT_FOUND', '此成员不属于当前项目。');
    return member;
  }

  close() { this.store.close(); }
}
