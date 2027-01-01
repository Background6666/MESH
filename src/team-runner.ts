import { defaultsToPayg } from './types.ts';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { captureGitTree } from './snapshots.ts';
import { createCloudRun, Studio } from './studio.ts';
import { Workflow } from './workflow.ts';
import { resolveWorkspaceGitExecutable } from './workspace.ts';
import { parseJsonObject } from './team-ai.ts';
import { isExternalProvider } from './types.ts';
import { AgentChecks } from './agent-check.ts';
import { StudioError, type CheckMode, type ExecutionMode, type Member } from './types.ts';

export type RunnerIdentity = { token: string; device: string; project: string; copy: string };
type Task = {
  id: string; project_id: string; device_id: string; copy_id: string; actor_id: string;
  prompt: string; mode: ExecutionMode; check_mode: CheckMode; state: string; version: number; command: string | null;
  approval: string | null; decision: 'APPROVED_ONCE' | 'DENIED' | null; snapshot: string | null; receipt: string | null;
  scope?: string | null;
};
// One private-chat message or one AI Boss round, answered with a single read-only model call.
export type RunnerTurn = {
  id: string; kind: 'chat' | 'boss_plan' | 'boss_summary'; prompt: string;
  history: Array<{ prompt: string; reply: string; actorName?: string; aiIdentity?: string }>;
  project: string; device: string; copy: string; actorName?: string; agentId?: string | null; agentName?: string | null;
};
type Lease = Omit<RunnerIdentity, 'token'> & { task: Task | null; turn?: RunnerTurn | null };
export type RunnerTransport = (action: 'poll' | 'report' | 'turn', data: Record<string, unknown>) => Promise<unknown>;
type LocalTask = { project_id: string; source_commit: string };
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const sha = /^[a-f0-9]{40,64}$/;
const sharedHistoryLimit = 32_000;
const failMessages: Record<string, string> = {
  REVIEWER_REQUIRED: '本机模板没有配置独立审查员。请配置后重新提交。',
  WORKTREE_ROOT_REQUIRED: '无法建立隔离工作树。请检查授权副本和 Git。',
  PAYG_CONFIRM_REQUIRED: '本机模板配置了按量付费模型，远程任务不能使用。',
  CLOUD_CALL_LIMIT: '任务超过创建者设置的模型调用上限。',
  TEAM_PROVIDER_UNVERIFIED: '本机模板（含备用账号）使用了尚未通过远程隔离实测的客户端，MESH 安全检测没有授予所需权限。',
  TEAM_SCOPE_OUTSIDE: '任务指定的文件超出这台执行电脑的授权范围，未执行。请创建者核对文件范围后重新安排。',
};
// Which clients may run here is decided by AgentChecks (src/agent-check.ts): remote tasks need "execute", private
// chat and AI Boss turns need at least "read_only". Codex, Antigravity, Ollama and the mock keep their code allowlist
// authorization; Claude Code, Grok Build and unknown tools stay refused until probes pass in a verified sandbox.
const agentFailure = (error: unknown) => {
  const detail = (error as { agentDetail?: string }).agentDetail;
  return detail ? failMessages.TEAM_PROVIDER_UNVERIFIED + detail : null;
};

export function scopeBossPlanAnswer(answer: string, allowedPaths: string[]) {
  const plan = parseJsonObject(answer);
  if (!plan || !Array.isArray(plan.tasks)) return answer.trim();
  const allowed = new Set(allowedPaths);
  const dropped = new Set<string>();
  const removedTasks: string[] = [];
  plan.tasks = (plan.tasks as Array<Record<string, unknown>>).filter(task => {
    if (!task || typeof task !== 'object' || Array.isArray(task)) return false;
    const title = typeof task.title === 'string' ? task.title.slice(0, 120) : '未命名任务';
    const requested = Array.isArray(task.paths) ? task.paths : [];
    const scoped = requested.filter(path => {
      const isAllowed = typeof path === 'string' && allowed.has(path);
      if (!isAllowed) dropped.add(String(path).slice(0, 120));
      return isAllowed;
    });
    task.paths = scoped;
    if (requested.length && !scoped.length) {
      removedTasks.push(title);
      return false;
    }
    return true;
  });
  const warnings = Array.isArray(plan.warnings) ? plan.warnings.filter((item): item is string => typeof item === 'string') : [];
  if (dropped.size) warnings.push('执行电脑已剔除授权范围外的路径：' + [...dropped].slice(0, 20).join('、'));
  if (removedTasks.length) warnings.push('执行电脑已忽略没有剩余授权文件范围的任务：' + removedTasks.slice(0, 12).join('、'));
  if (warnings.length) plan.warnings = warnings.slice(-10);
  return JSON.stringify(plan);
}

export function formatTeamHistory(history: RunnerTurn['history'], maxChars = sharedHistoryLimit) {
  const formatted = history.map(entry => [
    entry.prompt ? '成员「' + (entry.actorName || '成员') + '」：' + entry.prompt : '',
    'AI「' + (entry.aiIdentity || 'AI') + '」：' + entry.reply,
  ].filter(Boolean).join('\n')).join('\n\n');
  const chars = Array.from(formatted);
  if (chars.length <= maxChars) return formatted;
  const marker = '（较早的会话内容已截断）\n';
  const keep = Math.max(0, maxChars - Array.from(marker).length);
  return marker + chars.slice(-keep).join('');
}

export function validateTeamPaths(input: unknown): string[] {
  if (!Array.isArray(input) || !input.length || input.length > 150) throw new Error('请配置 1 至 150 个授权文件。');
  const paths = input.map(path => {
    if (typeof path !== 'string' || path.length > 200 || !/^[\p{L}\p{N} _./-]+$/u.test(path)
        || path.split('/').some(segment => !segment || segment.startsWith('.') || segment.trim() !== segment
          || segment.endsWith('.') || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(segment)
          || /^(credentials?|secrets?)(?:\.|$)|\.(?:pem|pfx|key|p12)$/i.test(segment))) {
      throw new Error('授权范围须为普通相对文件路径，不得包含隐藏目录或凭据文件。');
    }
    return path;
  });
  if (new Set(paths.map(path => path.toLowerCase())).size !== paths.length) throw new Error('授权文件有重复或大小写冲突。');
  paths.sort();
  const names = new Set(paths.map(path => path.toLowerCase()));
  if (paths.some(path => path.split('/').slice(0, -1).some((_, index, parts) => names.has(parts.slice(0, index + 1).join('/').toLowerCase())))) {
    throw new Error('授权文件与目录重叠。');
  }
  return paths;
}

function git(cwd: string, args: string[], maxBuffer = 4 * 1024 * 1024): Buffer {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')));
  // Only fixed platform Git operations run here. Project content and model output never become shell commands.
  return execFileSync(resolveWorkspaceGitExecutable(), [
    '--no-replace-objects', '-c', 'core.hooksPath=/dev/null', '-c', 'core.autocrlf=false', ...args,
  ], { cwd, env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' },
    maxBuffer, timeout: 10000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
}

function projectedRepo(source: string, root: string, paths: string[]) {
  const commit = git(source, ['rev-parse', '--verify', 'HEAD^{commit}']).toString().trim();
  if (!sha.test(commit)) throw new Error('找不到授权源项目的提交基点。');
  mkdirSync(root, { recursive: false });
  let remaining = 32 * 1024 * 1024;
  let count = 0;
  for (const file of paths) {
    const row = git(source, ['ls-tree', '-z', '--full-tree', commit, '--', ':(literal)' + file]).toString();
    if (!row) continue; // An explicitly authorized new file may be absent from the source commit.
    const entry = /^(100644|100755) blob ([a-f0-9]{40,64})\t([^\0]+)\0$/.exec(row);
    if (!entry || entry[3] !== file) throw new Error('授权路径须为普通 Git 文件。');
    const data = git(source, ['cat-file', 'blob', entry[2]], 2 * 1024 * 1024);
    remaining -= data.length;
    if (remaining < 0) throw new Error('授权副本超过 32 MiB。');
    const target = join(root, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, data, { flag: 'wx' });
    count++;
  }
  git(root, ['init', '-q', '--template=']);
  git(root, ['config', 'core.hooksPath', '/dev/null']);
  git(root, ['config', 'core.autocrlf', 'false']);
  if (count) git(root, ['add', '-f', '--', '.']);
  git(root, ['-c', 'user.name=MESH Runner', '-c', 'user.email=runner@example.invalid', 'commit', '-qm', 'Authorized snapshot', '--allow-empty', '--no-gpg-sign']);
  return commit;
}

export function runnerTransport(origin: string, token?: string) {
  const url = new URL(origin);
  if (url.origin !== origin || url.protocol !== 'https:') throw new Error('小组来源必须是 HTTPS。');
  return async (action: 'enroll' | 'poll' | 'report' | 'turn', data: Record<string, unknown>) => {
    const res = await fetch(origin + '/team-api/runner/' + action, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(4500), body: JSON.stringify(data),
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    });
    if (!res.ok) throw Object.assign(new Error('小组服务器拒绝执行电脑请求，HTTP ' + res.status), { status: res.status });
    return res.json();
  };
}

export class TeamRunner {
  readonly workflow: Workflow;
  private readonly studio: Studio;
  private readonly identity: RunnerIdentity;
  private readonly transport: RunnerTransport;
  private readonly settings: { source: string; root: string; templateProject: string; files: string[] };
  private readonly paths: string[];
  private lease: { id: string; until: number } | null = null;
  private ticking = false;
  // At most one model turn at a time, run beside the poll loop so a slow answer never lets a task's lease lapse.
  private turnWork: Promise<void> | null = null;
  private turnActive: string | null = null;
  readonly agents: AgentChecks;
  constructor(studio: Studio, identity: RunnerIdentity, settings: { source: string; root: string; templateProject: string; files: string[] },
    transport: RunnerTransport, agents?: AgentChecks) {
    this.studio = studio;
    this.agents = agents ?? new AgentChecks(studio.store.db);
    this.identity = identity;
    this.settings = settings;
    this.paths = validateTeamPaths(settings.files);
    this.transport = transport;
    const db = studio.store.db;
    db.exec(`CREATE TABLE IF NOT EXISTS studio_team_local_runs (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL UNIQUE REFERENCES projects(id), source_commit TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS studio_team_local_turns (
      id TEXT PRIMARY KEY, state TEXT NOT NULL, reply TEXT, identity TEXT, detail TEXT, updated_at INTEGER NOT NULL
    ) STRICT;`);
    this.workflow = new Workflow(studio, { teamLease: id => this.lease?.id === id && this.lease.until > Date.now() });
  }
  private localTask(id: string) {
    return this.studio.store.db.prepare('SELECT project_id,source_commit FROM studio_team_local_runs WHERE id=?')
      .get(id) as LocalTask | undefined;
  }
  private status(id: string, project: string) {
    return this.studio.store.db.prepare('SELECT state,artifact FROM studio_runs WHERE id=? AND project_id=?')
      .get(id, project) as { state: string; artifact: string | null } | undefined;
  }
  private reconcileLocal(activeId: string | undefined, revoke: boolean) {
    const rows = this.studio.store.db.prepare(`SELECT l.id,l.project_id,r.state FROM studio_team_local_runs l
      JOIN studio_runs r ON r.id=l.id AND r.project_id=l.project_id WHERE r.state IN ('RUNNING','PAUSED','INTERRUPTED')`).all();
    for (const row of rows) {
      if (row.id === activeId) continue;
      const project = String(row.project_id), id = String(row.id);
      if (revoke) this.workflow.stop(project, id);
      else if (row.state === 'RUNNING') this.workflow.pause(project, id);
    }
  }
  private template() {
    const members = this.studio.members(this.settings.templateProject);
    const general = members.find(m => m.role === 'GENERAL_LEADER');
    if (!general) throw new Error('本机执行模板缺少负责人。');
    const reviewer = members.find(m => m.role === 'REVIEWER');
    return { members, general, reviewer };
  }
  // Every client the template may use, backups included, must hold the level the work needs. Only stored results
  // and static inventory are used: no probe runs here, so a task's lease never waits on detection.
  private async gate(need: 'execute' | 'read_only', selected = this.template().members) {
    const providers = selected.flatMap(member => {
      const binding = this.studio.accounts.binding(member.id);
      return [this.studio.store.model(member.modelId)?.provider, binding?.primary.providerId, binding?.backup?.providerId,
        ...(binding?.backups ?? []).map(backup => backup.providerId)].filter((provider): provider is string => Boolean(provider));
    });
    await this.agents.require(providers, need);
    // Fail before creating a task copy if any configured primary or fallback account has been removed,
    // disconnected, or had its model revoked. Provider allowlisting alone does not validate account state.
    for (const member of selected) {
      const binding = this.studio.accounts.binding(member.id);
      if (!binding) continue;
      const primary = this.studio.accounts.validate(binding.primary);
      this.studio.accounts.validateBackups(primary, binding.backups, binding.backup);
    }
  }
  // A task from an AI Boss plan names the authorized files it may touch. It can only narrow this computer's
  // authorization, never widen it: any path outside the configured files fails the task before a copy is made.
  private scopeOf(task: Task) {
    if (!task.scope) return this.paths;
    const requested = JSON.parse(task.scope);
    if (!Array.isArray(requested) || !requested.length || requested.some(path => typeof path !== 'string' || !this.paths.includes(path))) {
      throw Object.assign(new Error('任务文件范围超出本机授权。'), { code: 'TEAM_SCOPE_OUTSIDE' });
    }
    return [...new Set(requested as string[])].sort();
  }
  private prepare(task: Task, paths: string[]) {
    const existing = this.localTask(task.id);
    if (existing) return existing;
    const source = realpathSync(this.settings.source);
    const root = realpathSync(this.settings.root);
    if (git(source, ['rev-parse', '--show-toplevel']).toString().trim().replace(/\\/g, '/').toLowerCase() !== source.replace(/\\/g, '/').toLowerCase()) {
      throw new Error('授权源目录不是 Git 项目根目录。');
    }
    const { members, general, reviewer } = this.template();
    const target = join(root, task.id);
    // The local run row is written last, in the same transaction as the project. Without it, anything at target is an
    // unfinished copy from an interrupted prepare that no project points at, so rebuild it rather than fail for good.
    const discard = () => rmSync(target, { recursive: true, force: true, maxRetries: 3 });
    discard();
    try {
      const sourceCommit = projectedRepo(source, target, paths);
      return this.register(task, target, sourceCommit, members, general, reviewer);
    } catch (error) {
      try { discard(); } catch {}
      throw error;
    }
  }
  private register(task: Task, target: string, sourceCommit: string, members: Member[], general: Member, reviewer: Member | undefined) {
    return this.studio.store.atomic(() => {
      const project = this.studio.createProject({
        name: '小组任务 ' + task.id.slice(0, 8), goal: '在明确授权的项目副本完成小组任务',
        workMode: 'work', workspaceDir: target, general, reviewer,
      });
      const newMembers = this.studio.members(project.id);
      const mapped = new Map([[general.id, newMembers.find(m => m.role === 'GENERAL_LEADER')!.id]]);
      if (reviewer) mapped.set(reviewer.id, newMembers.find(m => m.role === 'REVIEWER')!.id);
      for (const role of ['LEADER', 'PARTICIPANT'] as const) {
        for (const member of members.filter(m => m.role === role)) {
          const added = this.studio.addMember(project.id, { ...member, role, leaderId: member.leaderId ? mapped.get(member.leaderId) : null });
          mapped.set(member.id, added.id);
        }
      }
      for (const [original, clone] of mapped) {
        const binding = this.studio.accounts.binding(original);
        if (binding) this.studio.bindAccounts(project.id, clone, binding.primary, binding.backup, binding.backups);
      }
      this.studio.store.db.prepare('INSERT INTO studio_team_local_runs VALUES (?,?,?)').run(task.id, project.id, sourceCommit);
      return { project_id: project.id, source_commit: sourceCommit };
    });
  }
  private report(task: Task, state: string, detail: string, extra: Record<string, unknown> = {}) {
    return this.transport('report', { id: task.id, version: task.version, ack: task.command, state, detail, ...extra });
  }
  async tick() {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const session = await this.transport('poll', { agents: this.chatAgents() }) as Lease;
      const { task } = session;
      if (session.device !== this.identity.device || session.project !== this.identity.project || session.copy !== this.identity.copy ||
          (task && (!uuid.test(task.id) || task.device_id !== session.device || task.project_id !== session.project || task.copy_id !== session.copy))) {
        this.lease = null;
        this.reconcileLocal(undefined, true);
        throw new Error('任务投递与本机配对范围不符。');
      }
      this.lease = task ? { id: task.id, until: Date.now() + 9000 } : null;
      this.reconcileLocal(task?.id, true);
      const turn = session.turn;
      if (turn && uuid.test(turn.id) && turn.device === session.device && turn.project === session.project && turn.copy === session.copy
          && !this.turnWork) {
        this.turnActive = turn.id;
        this.turnWork = this.answerTurn(turn)
          .catch(error => console.error('MESH team turn failed', error instanceof Error ? error.message : 'UnknownError'))
          .finally(() => { this.turnWork = null; this.turnActive = null; });
      }
      if (task) await this.consume(task);
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (status === 403 || !this.lease || this.lease.until <= Date.now()) {
        this.lease = null;
        this.reconcileLocal(undefined, status === 403);
      }
      throw error;
    } finally { this.ticking = false; }
  }
  private chatAgents() {
    return this.template().members.flatMap(member => {
      const binding = this.studio.accounts.binding(member.id)?.primary;
      // The roster is advisory. A deleted or stale account binding must not crash the runner before it can claim and
      // reject a task; never advertise a model whose binding can no longer be validated.
      let model;
      try { model = binding ? this.studio.accountModel(binding) : this.studio.store.model(member.modelId); }
      catch (error) {
        if (error instanceof StudioError) return [];
        throw error;
      }
      return model ? [{ id: member.id, name: member.name, provider: model.provider, model: model.model }] : [];
    }).slice(0, 40);
  }
  // Waits for the model turn in progress, if any. The poll loop does not; tests and shutdown do.
  async drainTurns() { await this.turnWork; }
  private localTurn(id: string) {
    return this.studio.store.db.prepare('SELECT state,reply,identity,detail FROM studio_team_local_turns WHERE id=?').get(id) as
      { state: string; reply: string | null; identity: string | null; detail: string | null } | undefined;
  }
  private markTurn(id: string, state: string, reply: string | null, identity: string | null, detail: string | null) {
    this.studio.store.db.prepare(`INSERT INTO studio_team_local_turns VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
      state=excluded.state,reply=excluded.reply,identity=excluded.identity,detail=excluded.detail,updated_at=excluded.updated_at`)
      .run(id, state, reply, identity, detail, Date.now());
  }
  private async sendTurn(id: string, state: string, reply: string | null, identity: string | null, detail: string | null) {
    await this.transport('turn', state === 'answered' ? { id, outcome: 'answered', reply, identity } : { id, outcome: 'failed', detail, identity });
  }
  // The turn is recorded locally before the model is called. A redelivery after a lost report resends the stored
  // answer; a turn found 'started' after a restart is reported failed instead of calling the model a second time.
  private async answerTurn(turn: RunnerTurn) {
    const local = this.localTurn(turn.id);
    if (local) {
      if (local.state === 'started') this.markTurn(turn.id, 'failed', null, null, '执行电脑在回答过程中中断。为避免重复调用模型，未自动重试，请重新发送。');
      const done = this.localTurn(turn.id)!;
      await this.sendTurn(turn.id, done.state, done.reply, done.identity, done.detail);
      return;
    }
    this.markTurn(turn.id, 'started', null, null, null);
    let identity: string | null = null;
    try {
      const { members, general } = this.template();
      const selected = turn.agentId ? members.find(member => member.id === turn.agentId) : general;
      if (!selected || (turn.agentId && !turn.agentName)) throw Object.assign(new Error('共享会话选择的 AI 已不在执行模板中。'), { code: 'MODEL_UNAVAILABLE' });
      await this.gate('read_only', [selected]);
      const binding = this.studio.accounts.binding(selected.id)?.primary;
      const account = binding ? this.studio.accounts.get(binding.accountId) : null;
      const model = binding ? this.studio.accountModel(binding) : this.studio.store.model(selected.modelId);
      if (!model) throw Object.assign(new Error('执行模板负责人的模型不可用。'), { code: 'MODEL_UNAVAILABLE' });
      identity = selected.name + ' · ' + model.provider + ':' + model.model;
      if (account?.billingType === 'payg' || (!account && defaultsToPayg(model.provider))) {
        throw Object.assign(new Error('按量付费模型不能用于小组私聊或 AI Boss。'), { code: 'PAYG_CONFIRM_REQUIRED' });
      }
      if (account && binding && (await this.studio.accounts.quota(account, binding.modelId))?.available === false) {
        throw Object.assign(new Error('执行电脑的模型额度已用尽，请额度恢复后再发送。'), { code: 'MODEL_QUOTA' });
      }
      const providers = isExternalProvider(model.provider) ? [model.provider] : [];
      const reply = await this.studio.testMember(this.settings.templateProject, selected.id, this.turnPrompt(turn), undefined,
        createCloudRun(providers, 2), {
          permissionLevel: 'read_only', toolMode: 'platform', maxAllowedOutput: turn.kind === 'chat' ? 2000 : 4000,
          ...(binding ? { binding } : {}),
        });
      const answer = turn.kind === 'boss_plan' ? this.scopedPlan(reply.answer) : reply.answer.trim();
      this.markTurn(turn.id, 'answered', answer.slice(0, 16000), identity, null);
    } catch (error) {
      const code = (error as { code?: string }).code ?? '';
      const known = ['TEAM_PROVIDER_UNVERIFIED', 'PAYG_CONFIRM_REQUIRED', 'MODEL_QUOTA', 'MODEL_UNAVAILABLE'];
      const detail = known.includes(code) ? (agentFailure(error) ?? failMessages[code] ?? (error as Error).message)
        : '执行电脑未能完成这次模型调用' + (code ? '（' + code + '）' : '') + '，请稍后重新发送。';
      this.markTurn(turn.id, 'failed', null, identity, detail.slice(0, 600));
    }
    const done = this.localTurn(turn.id)!;
    await this.sendTurn(turn.id, done.state, done.reply, done.identity, done.detail);
  }
  private turnPrompt(turn: RunnerTurn) {
    const files = this.paths.map(path => '- ' + path).join('\n');
    const noTools = '你不能读取文件内容，也不能修改文件、运行命令、联网或调用任何工具，不要输出 <<<STUDIO_...>>> 协议块。';
    if (turn.kind === 'chat') {
      const history = formatTeamHistory(turn.history);
      const shared = Boolean(turn.agentId);
      return [shared
        ? '你是 MESH 共享会话中的 AI 成员「' + String(turn.agentName ?? '') + '」。当前发言者是项目成员「' + String(turn.actorName ?? '成员') + '」。其他已选 AI 的发言会按顺序进入共同记录。请结合前面的讨论回答；如果发现观点冲突、重复工作或需要其他 AI 澄清，请明确指出并向其提出具体问题。' + noTools
        : '你是 MESH 小组项目的 AI 助手，正在与一位项目成员私聊。' + noTools,
      '需要修改项目文件时，请建议成员把需求提交为小组任务、任务提案或交给 AI Boss，由创建者授权的执行流程处理。',
      '本项目授权文件（仅路径）：\n' + files,
      history ? '【本会话此前的对话】\n' + history : '',
      '【成员的新消息】\n' + turn.prompt].filter(Boolean).join('\n\n');
    }
    const input = JSON.parse(turn.prompt);
    if (turn.kind === 'boss_plan') {
      const items = (input.items as Array<{ id: string; author: string; body: string; clarification: string | null }>)
        .map(item => '[' + item.id + '] ' + item.author + '：' + item.body + (item.clarification ? '\n（补充说明：' + item.clarification + '）' : '')).join('\n');
      const members = (input.members as Array<{ username: string; role: string }>).map(m => m.username + '（' + m.role + '）').join('、');
      return ['你是 MESH 小组项目的 AI Boss（协调者）。只根据下面成员明确提交给你的需求工作，不要假设其他信息。' + noTools,
        '请识别重复、冲突和依赖；信息不足时向该需求的提出者提问；给出任务拆分、负责人、交付物和依赖建议。需要修改相同文件的任务必须先后执行。'
        + '如果两个任务可能改到相同文件或共享接口（函数签名、信号、节点、数据格式），请先替双方协商：在 coordinations 中写明每个相关文件归哪个任务负责（owners），'
        + '以及双方都要遵守的接口或职责约定（contract）；文件完全分开时可设 parallel 为 true 并行，否则保持先后执行。每个任务必须保留至少一个自己负责的文件。'
        + '如果任务不适合并行，请建议单 AI（single）或执行后检查（single_check），不要假设多个 AI 一定更快或更省。',
        '只输出一个 JSON 对象：{"summary":"","recommendation":"single|single_check|team","reason":"","duplicates":[{"items":["需求ID"],"note":""}],'
        + '"conflicts":[{"items":["需求ID"],"note":""}],"questions":[{"item":"需求ID","question":""}],"tasks":[{"key":"t1","title":"","goal":"",'
        + '"deliverable":"","sources":["需求ID"],"assignee":"成员账号或空","paths":["授权文件路径"],"dependsOn":["其他任务 key"],'
        + '"mode":"fast_direct|team","checkMode":"project|self|independent"}],'
        + '"coordinations":[{"tasks":["t1","t2"],"owners":{"授权文件路径":"t1"},"contract":"双方约定的接口与职责","parallel":false}]}。'
        + '每个任务至少引用一个需求 ID，paths 和 owners 的路径只能取自授权文件清单。',
        '授权文件：\n' + files, '项目成员：' + members, '需求：\n' + items].join('\n\n');
    }
    const tasks = (input.tasks as Array<{ key: string; title: string; state: string; detail: string; receipt: { outcome: string; note: string } | null }>)
      .map(task => '[' + task.key + '] ' + task.title + ' · 状态 ' + task.state + '\n执行说明：' + task.detail
        + (task.receipt ? '\n创建者本机验收：' + (task.receipt.outcome === 'passed' ? '通过' : '未通过') + ' · ' + task.receipt.note : '\n创建者尚未记录验收。'))
      .join('\n\n');
    return ['你是 MESH 小组项目的 AI Boss，请汇总一个已确认计划中各任务的结果。' + noTools
      + '只依据下列任务状态、执行说明和创建者验收记录，不要编造；保留任务之间的分歧和尚未解决的事项。',
    '只输出一个 JSON 对象：{"summary":"","disagreements":[""],"open":[""]}',
    '计划摘要：' + String(input.summary ?? ''), '任务：\n' + tasks].join('\n\n');
  }
  // Paths the plan names outside this computer's authorized files are removed here, before the server sees the plan.
  private scopedPlan(answer: string) {
    return scopeBossPlanAnswer(answer, this.paths);
  }
  private pending(task: Task, project: string) {
    const row = this.studio.store.db.prepare(`SELECT id,target,member_name AS member FROM studio_approvals
      WHERE project_id=? AND run_id=? AND action='file_delete' AND status='PENDING' ORDER BY rowid LIMIT 1`).get(project, task.id);
    return row as { id: string; target: string; member: string } | undefined;
  }
  private async consume(task: Task) {
    let local = this.localTask(task.id);
    let run = local && this.status(task.id, local.project_id);
    if (task.command === 'stop') {
      if (run && local && ['RUNNING', 'PAUSED', 'INTERRUPTED'].includes(run.state)) this.workflow.stop(local.project_id, task.id);
      await this.report(task, 'stopped', '创建者已停止任务，已有改动保留在本机工作树。');
      return;
    }
    if (!run) {
      if (task.state !== 'claimed') {
        await this.report(task, 'failed', '本机无法找到已启动的运行记录。未重复执行，请联系创建者。');
        return;
      }
      try {
        const paths = this.scopeOf(task);
        await this.gate('execute');
        local ??= this.prepare(task, paths);
        this.workflow.start(local.project_id, task.prompt, undefined, undefined, {
          teamFileScope: { taskId: task.id, paths },
          executionMode: task.mode, checkMode: task.check_mode, permissionLevel: 'workspace', toolMode: 'platform',
          autoWorktree: true, disallowPayg: true, unattended: true, deadlineMinutes: 30,
        });
      } catch (error) {
        const code = (error as { code?: string }).code ?? '';
        await this.report(task, 'failed', agentFailure(error) ?? failMessages[code] ?? '授权副本或执行模板不可用。请创建者在本机检查源项目、文件范围和 Git 后重新提交。');
        return;
      }
      run = this.status(task.id, local.project_id);
    }
    if (!run || !local) return;
    const project = local.project_id;
    if (task.command === 'pause' && run.state === 'RUNNING') this.workflow.pause(project, task.id);
    if (task.command === 'resume' && ['PAUSED', 'INTERRUPTED'].includes(run.state)) {
      try { await this.gate('execute'); await this.workflow.resume(project, task.id); }
      catch { await this.report(task, 'paused', '续跑受阻。请创建者检查本机检查点和执行环境。'); return; }
    }
    // A decision the local run is no longer waiting for (it expired on restart, or the run moved on) is not applied.
    // Say so, instead of letting the creator assume the delete went ahead.
    let decisionNote = '';
    let decisionStale = false;
    if (task.command === 'approval' && task.approval && task.decision) {
      const a = JSON.parse(task.approval);
      const current = this.pending(task, project);
      // A redelivery after a lost report finds the approval already resolved with this same decision: it took effect.
      const applied = this.studio.store.db.prepare('SELECT status FROM studio_approvals WHERE project_id=? AND run_id=? AND id=?')
        .get(project, task.id, String(a.id ?? '')) as { status: string } | undefined;
      if (current && current.id === a.id && current.target === a.target && current.member === a.member) {
        this.workflow.resolveApproval(project, current.id, task.decision);
      } else if (applied?.status === task.decision) {
        decisionNote = '创建者对「' + String(a.target ?? '').slice(0, 200) + '」的审批此前已在本机生效。';
      } else {
        decisionStale = true;
        decisionNote = '创建者对「' + String(a.target ?? '').slice(0, 200) + '」的审批到达时，本机已不再等待该操作（可能因执行电脑重启而失效），本次审批未生效。';
      }
    }
    run = this.status(task.id, project)!;
    if (run.state === 'RUNNING') {
      const approval = this.pending(task, project);
      if (approval) await this.report(task, 'approval', decisionNote + '等待创建者单次审批删除操作。', { approval });
      else {
        const finished = this.studio.store.db.prepare("SELECT COUNT(*) AS n FROM studio_tasks WHERE run_id=? AND status='COMPLETED'").get(task.id)?.n;
        await this.report(task, 'running', decisionNote + '授权电脑执行中 · 已完成 ' + finished + ' 个步骤。');
      }
    } else if (run.state === 'PAUSED' || run.state === 'INTERRUPTED') {
      await this.report(task, 'paused', decisionStale
        ? decisionNote + '续跑后如仍需删除，会重新申请审批。'
        : decisionNote + '本机工作流已暂停。创建者可检查本机状态后续跑。');
    } else if (run.state === 'STOPPED') {
      await this.report(task, 'stopped', decisionNote + '本机工作流已停止。');
    } else if (['COMPLETED', 'APPROVED', 'REJECTED'].includes(run.state)) {
      const tree = this.workflow.worktrees.get(project, task.id);
      if (!tree) { await this.report(task, 'failed', decisionNote + '本机交付副本不可用，请创建者检查。'); return; }
      let snapshot: string;
      try { snapshot = await captureGitTree(tree.worktreePath); }
      catch { await this.report(task, 'failed', decisionNote + '无法核对本机交付副本，未确认验收。'); return; }
      if (task.command === 'receipt' && task.receipt && snapshot === task.snapshot) {
        const receipt = JSON.parse(task.receipt);
        await this.report(task, receipt.outcome === 'passed' ? 'succeeded' : 'failed',
          receipt.outcome === 'passed' ? '创建者已记录当前快照的本机验收通过。' : '创建者报告本机验收未通过。', { snapshot });
      } else {
        const status = run.state === 'REJECTED' ? 'AI 检查未通过。' : run.state === 'APPROVED' ? 'AI 检查通过。' : 'AI 已完成文件工作。';
        await this.report(task, 'manual', decisionNote + status + (task.command === 'receipt' ? '副本已变化，请重新验收。' : '请创建者在本机审阅改动、运行必要命令和测试，再提交结果。'), { snapshot });
      }
    } else await this.report(task, 'failed', decisionNote + '本机工作流未完成。请创建者查看本机运行记录。');
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const configPath = process.env.MESH_TEAM_RUNNER_CONFIG;
  if (!configPath || !isAbsolute(configPath)) throw new Error('请指定本机绝对配置路径 MESH_TEAM_RUNNER_CONFIG。');
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  const root = realpathSync(config.stateDir);
  const source = realpathSync(config.source);
  const sourceRoot = source.replace(/\\/g, '/').toLowerCase() + '/';
  const runnerRoot = root.replace(/\\/g, '/').toLowerCase() + '/';
  if (runnerRoot.startsWith(sourceRoot) || sourceRoot.startsWith(runnerRoot) || !lstatSync(root).isDirectory()) {
    throw new Error('执行状态目录必须独立于授权源仓库。');
  }
  const scope = createHash('sha256').update(JSON.stringify([config.origin, source, validateTeamPaths(config.files), config.templateProject])).digest('hex');
  const identityPath = join(root, 'team-runner.json');
  if (process.argv.includes('--enroll')) {
    if (existsSync(identityPath)) throw new Error('执行目录已配对。请撤销原电脑并使用新的状态目录。');
    const input = createInterface({ input: process.stdin, terminal: false });
    const lines = input[Symbol.asyncIterator]();
    const device = (await lines.next()).value?.trim();
    const code = (await lines.next()).value?.trim();
    input.close();
    const identity = await runnerTransport(config.origin)('enroll', { device, code });
    writeFileSync(identityPath, JSON.stringify({ ...identity, scope }), { mode: 0o600, flag: 'wx' });
    console.log('已配对执行电脑。请单独启动执行进程。');
  } else if (process.argv.includes('--inspect')) {
    const id = process.argv[process.argv.indexOf('--inspect') + 1];
    if (!uuid.test(id)) throw new Error('请输入任务编号。');
    const database = new DatabaseSync(join(root, 'runner.sqlite'), { readOnly: true });
    try {
      const row = database.prepare(`SELECT r.state,r.artifact,w.worktree_path,l.source_commit
        FROM studio_team_local_runs l JOIN studio_runs r ON r.id=l.id AND r.project_id=l.project_id
        LEFT JOIN studio_run_worktrees w ON w.run_id=r.id WHERE l.id=?`).get(id);
      if (!row) throw new Error('未找到本机任务。');
      console.log(JSON.stringify(row, null, 2));
    } finally { database.close(); }
  } else {
    const identity = JSON.parse(readFileSync(identityPath, 'utf8'));
    if (identity.scope !== scope) throw new Error('执行配置已变化，请重新绑定电脑和文件范围。');
    const db = join(root, 'runner.sqlite');
    if (!existsSync(db)) throw new Error('请使用 MESH 命令行在独立 runner.sqlite 中配置执行模板。');
    for (const key of Object.keys(process.env)) if (key.toUpperCase().startsWith('GIT_')) delete process.env[key];
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    process.env.GIT_ATTR_NOSYSTEM = '1';
    process.env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
    const guard = new DatabaseSync(join(root, 'runner-lock.sqlite'));
    try {
      try { guard.exec('BEGIN EXCLUSIVE'); }
      catch { throw new Error('该状态目录已有执行进程，请先停止它。'); }
      const studio = new Studio(db);
      try {
        const runner = new TeamRunner(studio, identity, { ...config, root, source }, runnerTransport(config.origin, identity.token));
        console.log('已启动小组执行电脑。可用 --inspect 任务编号查看本机工作树与交付说明。');
        for (;;) {
          try { await runner.tick(); }
          catch (error) { console.error(error instanceof Error ? error.message : '执行电脑暂时无法连接。'); }
          await delay(2000);
        }
      } finally { studio.close(); }
    } finally { guard.close(); }
  }
}
