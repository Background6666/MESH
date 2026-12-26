import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { dependencyOrder, pathsOverlap, scopedPath } from './coordination.ts';
import { TeamError } from './team-store.ts';
import type { TeamTasks } from './team-tasks.ts';

// Private member AI sessions and the optional AI Boss. The team server holds no model credentials: every model call
// is a "turn" that the creator's paired execution computer claims, answers with its template's lead AI and reports
// back. A turn is either one chat message, or one Boss planning or summary round.
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const day = 24 * 3600 * 1000;
export const chatDailyLimit = 60;
const pendingTurn = "state IN ('queued','claimed')";
type Access = (actor: string, project: string) => { role: string; ownerId: string; title: string };
type Audit = (project: string, actor: string, action: string, target: string) => void;
type Turn = {
  id: string; project_id: string; kind: 'chat' | 'boss_plan' | 'boss_summary'; session_id: string | null; round_id: string | null;
  actor_id: string; device_id: string; copy_id: string; prompt: string; state: string; reply: string | null;
  ai_identity: string | null; agent_id: string | null; detail: string | null; created_at: number;
};
type Round = {
  id: string; project_id: string; kind: 'plan' | 'summary'; requested_by: string; state: string; input: string;
  result: string | null; plan_of: string | null; task_ids: string | null;
};
export type BossItemInput = { id: string; author: string; body: string; clarification: string | null };
export type BossInput = { items: BossItemInput[]; members: Array<{ username: string; role: string }> };
export type BossTask = {
  key: string; title: string; goal: string; deliverable: string; sources: string[]; assignee: string; paths: string[];
  dependsOn: string[]; mode: 'fast_direct' | 'team'; checkMode: 'project' | 'self' | 'independent';
  // Files this task may read but another task owns under a coordination agreement.
  readPaths?: string[];
};
// An agreement the Boss made for two tasks that would otherwise touch the same files: who owns which file and what
// they share. The server only accepts owners among the two tasks and paths in their scope; what stays shared after
// the split keeps the two tasks one after the other.
export type BossCoordination = { tasks: [string, string]; owners: Record<string, string>; contract: string; parallel: boolean };
export type BossPlan = {
  summary: string; recommendation: 'single' | 'single_check' | 'team'; reason: string;
  duplicates: Array<{ items: string[]; note: string }>; conflicts: Array<{ items: string[]; tasks: string[]; note: string }>;
  questions: Array<{ item: string; to: string; question: string }>; tasks: BossTask[]; warnings: string[];
  coordinations?: BossCoordination[];
};

function clean(input: unknown, max: number, label: string) {
  if (typeof input !== 'string' || !input.trim() || input.trim().length > max) throw new TeamError(400, label + '无效，最多 ' + max + ' 字。');
  return input.trim();
}
function requestOf(input: unknown) {
  if (typeof input !== 'string' || !uuid.test(input)) throw new TeamError(400, '请求标识无效。');
  return input;
}
function idOf(input: unknown, label: string) {
  if (typeof input !== 'string' || !uuid.test(input)) throw new TeamError(400, label + '无效。');
  return input;
}
function text(value: unknown, max: number) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}
function records(value: unknown, max: number): Record<string, unknown>[] {
  return Array.isArray(value) ? value.slice(0, max).filter(item => item && typeof item === 'object' && !Array.isArray(item)) as Record<string, unknown>[] : [];
}
function strings(value: unknown, max: number, length: number) {
  return Array.isArray(value) ? value.slice(0, max).map(item => text(item, length)).filter(Boolean) : [];
}
// Accepts a bare JSON object or the last fenced ```json block, as model answers often wrap their JSON.
export function parseJsonObject(answer: string): Record<string, unknown> | null {
  const blocks = [...answer.matchAll(/```(?:json)?[ \t]*\r?\n([\s\S]*?)```/gi)].map(block => block[1]).reverse();
  const braces = answer.indexOf('{') >= 0 ? [answer.slice(answer.indexOf('{'), answer.lastIndexOf('}') + 1)] : [];
  for (const candidate of [answer, ...blocks, ...braces]) {
    try {
      const value = JSON.parse(candidate);
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    } catch {}
  }
  return null;
}

// The server-side check of a Boss plan. Nothing the model says is trusted: sources must be submitted items, owners must
// be members, dependencies must form an order, and tasks that may touch the same files are made to run one after the
// other. The execution computer has already dropped paths outside its authorized files.
export function normalizeBossPlan(input: BossInput, answer: string): BossPlan | null {
  const value = parseJsonObject(answer);
  if (!value) return null;
  const items = new Map(input.items.map(item => [item.id, item]));
  const members = new Set(input.members.map(member => member.username));
  const warnings = strings(value.warnings, 10, 300);
  const itemIds = (raw: unknown) => [...new Set(Array.isArray(raw) ? raw.filter((id): id is string => typeof id === 'string' && items.has(id)) : [])];
  const duplicates = records(value.duplicates, 20).map(group => ({ items: itemIds(group.items), note: text(group.note, 500) }))
    .filter(group => group.items.length >= 2);
  const conflicts = records(value.conflicts, 20).map(group => ({ items: itemIds(group.items), tasks: [] as string[], note: text(group.note, 500) }))
    .filter(group => group.items.length && group.note);
  const questions = records(value.questions, 20).flatMap(entry => {
    const item = typeof entry.item === 'string' ? items.get(entry.item) : undefined;
    const question = text(entry.question, 600);
    return item && question ? [{ item: item.id, to: item.author, question }] : [];
  });
  const tasks: BossTask[] = [];
  const keys = new Set<string>();
  for (const [index, entry] of records(value.tasks, 12).entries()) {
    const title = text(entry.title, 200);
    const sources = itemIds(entry.sources);
    if (!title || !sources.length) {
      warnings.push('已忽略没有标题或没有对应需求来源的任务「' + (title || '未命名') + '」。');
      continue;
    }
    let key = typeof entry.key === 'string' && /^[A-Za-z0-9_-]{1,24}$/.test(entry.key) ? entry.key : 't' + (index + 1);
    while (keys.has(key)) key += 'x';
    keys.add(key);
    const requestedPaths = strings(entry.paths, 50, 200);
    const paths = [...new Set(requestedPaths.map(scopedPath).filter((path): path is string => Boolean(path)))];
    if (requestedPaths.length && !paths.length) {
      warnings.unshift('已忽略任务「' + title + '」：它指定的文件范围无效或不在授权清单中。');
      continue;
    }
    if (requestedPaths.length > paths.length) warnings.push('任务「' + title + '」中的无效文件路径已移除。');
    const assignee = typeof entry.assignee === 'string' && members.has(entry.assignee) ? entry.assignee : '';
    tasks.push({
      key, title, goal: text(entry.goal, 2000), deliverable: text(entry.deliverable, 1000), sources, assignee, paths,
      dependsOn: strings(entry.dependsOn, 12, 24),
      mode: entry.mode === 'team' ? 'team' : 'fast_direct',
      checkMode: entry.checkMode === 'self' || entry.checkMode === 'independent' ? entry.checkMode : 'project',
    });
  }
  for (const task of tasks) task.dependsOn = [...new Set(task.dependsOn.filter(key => key !== task.key && keys.has(key)))];
  let ordered = dependencyOrder(tasks.map(task => ({ id: task.key, task })), new Map(tasks.map(task => [task.key, task.dependsOn])))
    ?.map(entry => entry.task);
  if (!ordered) {
    warnings.push('任务依赖有环，已按列出顺序改为逐个执行。');
    tasks.forEach((task, index) => { task.dependsOn = index ? [tasks[index - 1].key] : []; });
    ordered = tasks;
  }
  const byKey = new Map(ordered.map(task => [task.key, task]));
  const after = (task: BossTask, earlier: string, seen = new Set<string>()): boolean => task.dependsOn.some(key => key === earlier
    || (!seen.has(key) && (seen.add(key), after(byKey.get(key)!, earlier, seen))));
  // Coordination agreements: every contested file gets exactly one owner. The other task keeps it read-only.
  const coordinations: BossCoordination[] = [];
  const agreed = new Set<string>();
  for (const entry of records(value.coordinations, 20)) {
    const pair = strings(entry.tasks, 2, 24);
    const [a, b] = pair.map(key => byKey.get(key));
    const contract = text(entry.contract, 800);
    if (!a || !b || a === b || !contract) {
      warnings.push('已忽略一条协调约定：必须写明两个计划中的任务和双方约定的接口或职责。');
      continue;
    }
    const owners: Record<string, string> = {};
    const rawOwners = entry.owners && typeof entry.owners === 'object' && !Array.isArray(entry.owners) ? entry.owners as Record<string, unknown> : {};
    for (const [rawPath, owner] of Object.entries(rawOwners).slice(0, 50)) {
      const path = scopedPath(rawPath);
      if (!path || (owner !== a.key && owner !== b.key) || ![...a.paths, ...b.paths].some(scope => pathsOverlap(scope, path))) continue;
      owners[path] = owner;
    }
    if (!Object.keys(owners).length) {
      warnings.push('「' + a.title + '」与「' + b.title + '」的协调约定没有有效的文件归属，仍按先后执行。');
      continue;
    }
    // An empty file scope means "unrestricted", so an agreement may never take a task's last file away.
    const remaining = (task: BossTask) => task.paths.filter(scope => !(owners[scope] && owners[scope] !== task.key));
    if (!remaining(a).length || !remaining(b).length) {
      warnings.push('「' + a.title + '」与「' + b.title + '」的协调约定会让一方没有可写文件，已忽略，仍按先后执行。');
      continue;
    }
    for (const task of [a, b]) {
      const lost = task.paths.filter(scope => owners[scope] && owners[scope] !== task.key);
      task.paths = remaining(task);
      if (lost.length) task.readPaths = [...new Set([...(task.readPaths ?? []), ...lost])];
    }
    coordinations.push({ tasks: [a.key, b.key], owners, contract, parallel: entry.parallel === true });
    agreed.add([a.key, b.key].sort().join('|'));
  }
  for (let j = 1; j < ordered.length; j++) {
    for (let i = 0; i < j; i++) {
      const [a, b] = [ordered[i], ordered[j]];
      const overlap = !a.paths.length || !b.paths.length || a.paths.some(p => b.paths.some(q => pathsOverlap(p, q)));
      const coordinated = coordinations.find(entry => entry.tasks.includes(a.key) && entry.tasks.includes(b.key));
      // Owners split the files and the Boss asked for parallel work: the agreement replaces the forced order.
      if (coordinated?.parallel && !overlap) continue;
      if ((overlap || coordinated) && !after(b, a.key)) {
        b.dependsOn.push(a.key);
        conflicts.push({ items: [], tasks: [a.key, b.key], note: coordinated
          ? '「' + a.title + '」与「' + b.title + '」已按协调约定划分文件，' + (overlap ? '仍有共同文件，' : '') + '按约定先后执行。'
          : '「' + a.title + '」与「' + b.title + '」可能修改相同文件或未限定文件范围，已改为先后执行。' });
      }
    }
  }
  for (const task of ordered) {
    const contested = ordered.filter(other => other !== task && other.paths.length && task.paths.some(p => other.paths.some(q => pathsOverlap(p, q))));
    for (const other of contested) {
      if (agreed.has([task.key, other.key].sort().join('|'))) continue;
      if (ordered.indexOf(other) > ordered.indexOf(task)) {
        warnings.push('「' + task.title + '」与「' + other.title + '」没有协调约定就修改相同文件，已强制先后执行；建议 AI Boss 先划清文件归属。');
      }
    }
  }
  const requested = value.recommendation;
  const recommendation = requested === 'single' || requested === 'single_check' || requested === 'team'
    ? requested : ordered.length > 1 ? 'team' : 'single';
  if (recommendation === 'team' && ordered.length > 1 && ordered.slice(1).every(task => task.dependsOn.length)) {
    warnings.push('这些任务需要先后执行，拆给多个 AI 不会更快，可考虑单 AI 或执行后检查模式。');
  }
  return { summary: text(value.summary, 2000), recommendation, reason: text(value.reason, 600), duplicates, conflicts, questions, tasks: ordered, warnings,
    ...(coordinations.length ? { coordinations } : {}) };
}

// What each coordinated task is told when it is queued: the contract, the files it owns and the files it must leave alone.
export function coordinationNotes(plan: BossPlan, key: string) {
  return (plan.coordinations ?? []).filter(entry => entry.tasks.includes(key)).map(entry => {
    const otherKey = entry.tasks[0] === key ? entry.tasks[1] : entry.tasks[0];
    const other = plan.tasks.find(candidate => candidate.key === otherKey);
    const mine = Object.entries(entry.owners).filter(([, owner]) => owner === key).map(([path]) => path);
    const theirs = Object.entries(entry.owners).filter(([, owner]) => owner === otherKey).map(([path]) => path);
    return '与「' + (other?.title ?? otherKey) + '」的协调约定：' + entry.contract
      + (mine.length ? '\n你负责：' + mine.join('、') : '') + (theirs.length ? '\n对方负责（只读，不要修改）：' + theirs.join('、') : '')
      + '\n如果必须改动对方负责的文件，请停止并在结果中说明原因，由 AI Boss 重新协调，不要自行覆盖。';
  });
}

export function normalizeBossSummary(answer: string) {
  const value = parseJsonObject(answer);
  if (!value || !text(value.summary, 4000)) return null;
  return { summary: text(value.summary, 4000), disagreements: strings(value.disagreements, 20, 600), open: strings(value.open, 20, 600) };
}

export class TeamAi {
  private readonly db: DatabaseSync;
  private readonly tasks: TeamTasks;
  private readonly access: Access;
  private readonly audit: Audit;
  private readonly now: () => number;
  private readonly agentRosters = new Map<string, Array<{ id: string; name: string; provider: string; model: string }>>();
  constructor(db: DatabaseSync, tasks: TeamTasks, access: Access, audit: Audit, now: () => number) {
    this.db = db;
    this.tasks = tasks;
    this.access = access;
    this.audit = audit;
    this.now = now;
    db.exec(`
      CREATE TABLE IF NOT EXISTS team_ai_sessions(
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES team_projects(id), owner_id TEXT NOT NULL REFERENCES team_accounts(id),
        device_id TEXT NOT NULL REFERENCES team_devices(id), copy_id TEXT NOT NULL, title TEXT NOT NULL, request_id TEXT NOT NULL,
        created_at INTEGER NOT NULL, UNIQUE(project_id,owner_id,request_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS team_ai_turns(
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES team_projects(id),
        kind TEXT NOT NULL CHECK(kind IN ('chat','boss_plan','boss_summary')), session_id TEXT REFERENCES team_ai_sessions(id), round_id TEXT,
        actor_id TEXT NOT NULL REFERENCES team_accounts(id), device_id TEXT NOT NULL REFERENCES team_devices(id), copy_id TEXT NOT NULL,
        request_id TEXT NOT NULL, prompt TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('queued','claimed','answered','failed','cancelled')),
        reply TEXT, ai_identity TEXT, detail TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        UNIQUE(project_id,actor_id,request_id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS team_ai_turn_device ON team_ai_turns(device_id,state,created_at);
      CREATE TABLE IF NOT EXISTS team_ai_room_people(
        session_id TEXT NOT NULL REFERENCES team_ai_sessions(id), account_id TEXT NOT NULL REFERENCES team_accounts(id),
        granted_by TEXT NOT NULL REFERENCES team_accounts(id), created_at INTEGER NOT NULL, PRIMARY KEY(session_id,account_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS team_ai_room_agents(
        session_id TEXT NOT NULL REFERENCES team_ai_sessions(id), agent_id TEXT NOT NULL, name TEXT NOT NULL,
        created_at INTEGER NOT NULL, PRIMARY KEY(session_id,agent_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS team_ai_room_messages(
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES team_projects(id), session_id TEXT NOT NULL REFERENCES team_ai_sessions(id),
        actor_id TEXT NOT NULL REFERENCES team_accounts(id), request_id TEXT NOT NULL, prompt TEXT NOT NULL, created_at INTEGER NOT NULL,
        UNIQUE(session_id,actor_id,request_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS team_ai_shares(
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES team_projects(id), actor_id TEXT NOT NULL REFERENCES team_accounts(id),
        session_id TEXT NOT NULL REFERENCES team_ai_sessions(id), turn_id TEXT NOT NULL REFERENCES team_ai_turns(id),
        kind TEXT NOT NULL CHECK(kind IN ('message','proposal','boss')), target_id TEXT NOT NULL, request_id TEXT NOT NULL,
        created_at INTEGER NOT NULL, UNIQUE(project_id,actor_id,request_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS team_boss_config(
        project_id TEXT PRIMARY KEY REFERENCES team_projects(id), enabled INTEGER NOT NULL, updated_by TEXT NOT NULL, updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS team_boss_items(
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES team_projects(id), author_id TEXT NOT NULL REFERENCES team_accounts(id),
        source TEXT NOT NULL CHECK(source IN ('direct','chat','proposal')), source_id TEXT, body TEXT NOT NULL, clarification TEXT,
        state TEXT NOT NULL CHECK(state IN ('open','planned','withdrawn')), request_id TEXT NOT NULL,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(project_id,author_id,request_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS team_boss_rounds(
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES team_projects(id), kind TEXT NOT NULL CHECK(kind IN ('plan','summary')),
        requested_by TEXT NOT NULL REFERENCES team_accounts(id),
        state TEXT NOT NULL CHECK(state IN ('queued','ready','failed','confirmed','discarded','cancelled')),
        input TEXT NOT NULL, result TEXT, plan_of TEXT, decided_by TEXT, task_ids TEXT, request_id TEXT NOT NULL,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(project_id,requested_by,request_id)
      ) STRICT;
    `);
    const sessionColumns = new Set((db.prepare('PRAGMA table_info(team_ai_sessions)').all() as Array<{ name: string }>).map(row => row.name));
    if (!sessionColumns.has('mode')) db.exec("ALTER TABLE team_ai_sessions ADD COLUMN mode TEXT NOT NULL DEFAULT 'private' CHECK(mode IN ('private','shared'))");
    const turnColumns = new Set((db.prepare('PRAGMA table_info(team_ai_turns)').all() as Array<{ name: string }>).map(row => row.name));
    if (!turnColumns.has('agent_id')) db.exec('ALTER TABLE team_ai_turns ADD COLUMN agent_id TEXT');
  }

  private atomic<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const value = fn(); this.db.exec('COMMIT'); return value; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  private startable(actor: string, project: string) {
    const binding = this.tasks.device(project);
    if (!binding || !this.tasks.permitted(actor, binding)) {
      throw new TeamError(403, '需要创建者授予本项目启动权限并绑定执行电脑。私聊和 AI Boss 使用创建者授权电脑上的模型额度。');
    }
    return binding;
  }
  bossEnabled(project: string) {
    return Boolean(this.db.prepare('SELECT enabled FROM team_boss_config WHERE project_id=?').get(project)?.enabled);
  }
  private requireBoss(project: string) {
    if (!this.bossEnabled(project)) throw new TeamError(409, '本项目未开启 AI Boss。');
  }
  private usedCallsToday(project: string, actor: string) {
    return Number(this.db.prepare(`SELECT COUNT(*) AS n FROM team_ai_turns WHERE project_id=? AND actor_id=? AND created_at>?
      AND kind IN ('chat','boss_plan','boss_summary')`).get(project, actor, this.now() - day)?.n ?? 0);
  }
  updateAgentRoster(token: unknown, input: unknown) {
    const device = this.tasks.authenticated(token);
    const agents = records(input, 40).flatMap(row => {
      const id = typeof row.id === 'string' && uuid.test(row.id) ? row.id : '';
      const name = text(row.name, 120), provider = text(row.provider, 80), model = text(row.model, 120);
      return id && name && provider && model ? [{ id, name, provider, model }] : [];
    });
    const seen = new Set<string>();
    const roster = agents.filter(agent => !seen.has(agent.id) && Boolean(seen.add(agent.id)));
    this.agentRosters.set(device.id, roster);
    return { updated: true, agents: roster.length };
  }

  // ----- Private sessions -----
  view(actor: string, project: string) {
    const { role } = this.access(actor, project);
    const binding = this.tasks.device(project);
    const canChat = Boolean(binding && this.tasks.permitted(actor, binding));
    const sessions = this.db.prepare(`SELECT s.id,s.title,s.created_at,s.device_id,s.mode,
        (SELECT COUNT(*) FROM team_ai_turns t WHERE t.session_id=s.id) AS turns,
        (SELECT COUNT(*) FROM team_ai_turns t WHERE t.session_id=s.id AND t.${pendingTurn}) AS pending,
        (SELECT MAX(t.updated_at) FROM team_ai_turns t WHERE t.session_id=s.id) AS last_at
      FROM team_ai_sessions s WHERE s.project_id=? AND (s.owner_id=? OR (s.mode='shared' AND EXISTS
        (SELECT 1 FROM team_ai_room_people p WHERE p.session_id=s.id AND p.account_id=?)))
      ORDER BY s.created_at DESC,s.rowid DESC LIMIT 50`).all(project, actor, actor)
      .map(({ device_id, ...session }) => ({ ...session, writable: Boolean(binding && binding.id === device_id) }));
    // The creator answers for the quota these chats use, so they see who chats and how much, never what was said.
    const others = role !== 'owner' ? [] : this.db.prepare(`SELECT s.id,a.username,s.created_at,
        (SELECT COUNT(*) FROM team_ai_turns t WHERE t.session_id=s.id) AS turns,
        (SELECT COUNT(*) FROM team_ai_turns t WHERE t.session_id=s.id AND t.${pendingTurn}) AS pending,
        (SELECT MAX(t.updated_at) FROM team_ai_turns t WHERE t.session_id=s.id) AS last_at
      FROM team_ai_sessions s JOIN team_accounts a ON a.id=s.owner_id WHERE s.project_id=? AND s.owner_id<>?
      ORDER BY s.created_at DESC,s.rowid DESC LIMIT 100`).all(project, actor);
    return { canChat, dailyLimit: chatDailyLimit, sessions, others,
      agents: binding ? (this.agentRosters.get(binding.id) ?? []).map(({ id, name, provider, model }) => ({ id, name, provider, model })) : [],
      canCreateShared: role === 'owner' && canChat && (this.agentRosters.get(binding?.id ?? '')?.length ?? 0) >= 2,
      boss: this.bossView(actor, project, role) };
  }
  private ownSession(actor: string, project: string, id: string) {
    const session = this.db.prepare('SELECT * FROM team_ai_sessions WHERE id=? AND project_id=?').get(id, project) as
      { id: string; owner_id: string; device_id: string; copy_id: string; title: string; created_at: number; mode: string } | undefined;
    if (!session || (session.mode === 'private' ? session.owner_id !== actor : !this.db.prepare(
      'SELECT 1 FROM team_ai_room_people WHERE session_id=? AND account_id=?').get(id, actor))) throw new TeamError(404, '找不到此 AI 会话或你没有访问权限。');
    return session;
  }
  session(actor: string, project: string, id: string) {
    this.access(actor, project);
    const session = this.ownSession(actor, project, idOf(id, '会话'));
    const binding = this.tasks.device(project);
    const turns = this.db.prepare(`SELECT t.id,t.prompt,t.state,t.reply,t.ai_identity,t.agent_id,t.detail,t.round_id,t.created_at,t.updated_at,a.username AS actor_name
      FROM team_ai_turns t JOIN team_accounts a ON a.id=t.actor_id WHERE t.session_id=? ORDER BY t.created_at,t.rowid`).all(session.id);
    const shares = this.db.prepare('SELECT turn_id,kind,target_id,created_at FROM team_ai_shares WHERE session_id=? ORDER BY created_at').all(session.id);
    const people = session.mode === 'shared' ? this.db.prepare(`SELECT a.id,a.username FROM team_ai_room_people p JOIN team_accounts a ON a.id=p.account_id
      WHERE p.session_id=? ORDER BY a.username`).all(session.id) : [];
    const agents = session.mode === 'shared' ? this.db.prepare('SELECT agent_id AS id,name FROM team_ai_room_agents WHERE session_id=? ORDER BY created_at,rowid').all(session.id) : [];
    return { session: { id: session.id, title: session.title, mode: session.mode, owner: session.owner_id,
      created_at: session.created_at, writable: Boolean(binding && binding.id === session.device_id) }, turns, shares, people, agents };
  }
  createSession(actor: string, project: string, input: Record<string, unknown>) {
    const permission = this.access(actor, project);
    const request = requestOf(input.requestId);
    const title = input.title === undefined || input.title === '' ? '新的私聊' : clean(input.title, 120, '会话名称');
    const mode = input.mode === 'shared' ? 'shared' : 'private';
    return this.atomic(() => {
      const binding = this.startable(actor, project);
      if (mode === 'shared' && permission.role !== 'owner') throw new TeamError(403, '只有项目创建者可以创建共享 AI 会话并授予访问权限。');
      const previous = this.db.prepare('SELECT id FROM team_ai_sessions WHERE project_id=? AND owner_id=? AND request_id=?').get(project, actor, request);
      if (previous) return { id: String(previous.id) };
      const selected = mode === 'shared' ? [...new Set(strings(input.agents, 6, 80))] : [];
      if (mode === 'shared') {
        if (!Array.isArray(input.agents) || input.agents.length > 6 || !Array.isArray(input.people) || input.people.length > 40) {
          throw new TeamError(400, '共享会话最多选择 6 个 AI 和 40 位项目成员。');
        }
        if (selected.length < 2) throw new TeamError(400, '共享 AI 会话至少选择两个执行模板中的 AI。');
        const available = new Map((this.agentRosters.get(binding.id) ?? []).map(agent => [agent.id, agent]));
        if (selected.some(id => !available.has(id))) throw new TeamError(409, '所选 AI 不在当前执行模板中，请刷新列表后重试。');
      }
      const id = randomUUID();
      this.db.prepare('INSERT INTO team_ai_sessions(id,project_id,owner_id,device_id,copy_id,title,request_id,created_at,mode) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(id, project, actor, binding.id, binding.copy_id, title, request, this.now(), mode);
      if (mode === 'shared') {
        const requestedPeople = [...new Set(strings(input.people, 40, 80))];
        const invited = new Set([actor, ...requestedPeople]);
        for (const account of invited) {
          if (account !== actor && !this.db.prepare('SELECT 1 FROM team_memberships WHERE project_id=? AND account_id=?').get(project, account)) {
            throw new TeamError(400, '共享会话只能授予本项目成员。');
          }
          this.db.prepare('INSERT INTO team_ai_room_people VALUES (?,?,?,?)').run(id, account, actor, this.now());
        }
        const roster = new Map((this.agentRosters.get(binding.id) ?? []).map(agent => [agent.id, agent]));
        for (const agentId of selected) this.db.prepare('INSERT INTO team_ai_room_agents VALUES (?,?,?,?)')
          .run(id, agentId, roster.get(agentId)!.name, this.now());
      }
      this.audit(project, actor, 'ai_session_created', id);
      return { id };
    });
  }
  send(actor: string, project: string, sessionId: string, input: Record<string, unknown>) {
    this.access(actor, project);
    const request = requestOf(input.requestId);
    const message = clean(input.message, 4000, '消息');
    return this.atomic(() => {
      const session = this.ownSession(actor, project, idOf(sessionId, '会话'));
      const previous = this.db.prepare('SELECT id,session_id,prompt,state FROM team_ai_turns WHERE project_id=? AND actor_id=? AND request_id=?')
        .get(project, actor, request);
      if (previous) {
        if (previous.session_id !== session.id || previous.prompt !== message) throw new TeamError(409, '消息标识已用于不同的内容。');
        return { id: String(previous.id), state: String(previous.state) };
      }
      const binding = this.tasks.device(project);
      if (!binding || binding.id !== session.device_id || binding.copy_id !== session.copy_id) {
        throw new TeamError(409, '这个会话绑定的执行电脑已撤销或更换，会话只能查看。请新建会话。');
      }
      this.startable(actor, project);
      if (session.mode === 'shared') {
        const existing = this.db.prepare('SELECT id,prompt FROM team_ai_room_messages WHERE session_id=? AND actor_id=? AND request_id=?').get(session.id, actor, request);
        if (existing) {
          if (existing.prompt !== message) throw new TeamError(409, '消息标识已用于不同的内容。');
          return { id: String(existing.id), state: 'queued' };
        }
      }
      if (this.db.prepare(session.mode === 'shared'
        ? `SELECT 1 FROM team_ai_turns WHERE session_id=? AND kind='chat' AND ${pendingTurn}`
        : `SELECT 1 FROM team_ai_turns WHERE project_id=? AND actor_id=? AND kind='chat' AND ${pendingTurn}`)
        .get(...(session.mode === 'shared' ? [session.id] : [project, actor]))) {
        throw new TeamError(409, '上一条消息仍在等待执行电脑回答，请稍后再发。');
      }
      if (session.mode === 'shared') {
        const selected = this.db.prepare('SELECT agent_id FROM team_ai_room_agents WHERE session_id=? ORDER BY created_at,rowid').all(session.id);
        if (this.usedCallsToday(project, actor) + selected.length > chatDailyLimit) {
          throw new TeamError(429, '本次共享消息需要调用 ' + selected.length + ' 个 AI，超过 24 小时内 ' + chatDailyLimit + ' 次调用上限。');
        }
        const id = randomUUID();
        this.db.prepare('INSERT INTO team_ai_room_messages VALUES (?,?,?,?,?,?,?)').run(id, project, session.id, actor, request, message, this.now());
        for (const { agent_id } of selected) this.db.prepare(`INSERT INTO team_ai_turns(id,project_id,kind,session_id,round_id,actor_id,device_id,copy_id,request_id,prompt,state,created_at,updated_at,agent_id)
          VALUES (?,?,'chat',?,?,?,?,?,?,?,'queued',?,?,?)`).run(randomUUID(), project, session.id, id, actor, binding.id, binding.copy_id,
          randomUUID(), message, this.now(), this.now(), agent_id);
        this.audit(project, actor, 'ai_shared_room_message_sent', id);
        return { id, state: 'queued', agents: selected.length };
      }
      if (this.usedCallsToday(project, actor) + 1 > chatDailyLimit) throw new TeamError(429, '24 小时内的 AI 调用已达 ' + chatDailyLimit + ' 次上限。');
      const id = randomUUID();
      this.db.prepare(`INSERT INTO team_ai_turns(id,project_id,kind,session_id,round_id,actor_id,device_id,copy_id,request_id,prompt,state,created_at,updated_at)
        VALUES (?,?,'chat',?,NULL,?,?,?,?,?,'queued',?,?)`).run(id, project, session.id, actor, binding.id, binding.copy_id, request, message, this.now(), this.now());
      this.audit(project, actor, 'ai_message_sent', id);
      return { id, state: 'queued' };
    });
  }
  // Inside the caller's transaction: the answered chat turn being shared must belong to the sharing member. Returns the
  // earlier result when the same request ID was already used.
  shareSource(actor: string, project: string, input: Record<string, unknown>) {
    const request = requestOf(input.requestId);
    const turnId = idOf(input.turnId, '消息');
    const kind = input.kind;
    if (kind !== 'message' && kind !== 'proposal' && kind !== 'boss') throw new TeamError(400, '请选择分享为发言、提案或交给 AI Boss。');
    const previous = this.db.prepare('SELECT turn_id,kind,target_id FROM team_ai_shares WHERE project_id=? AND actor_id=? AND request_id=?').get(project, actor, request);
    if (previous) {
      if (previous.turn_id !== turnId || previous.kind !== kind) throw new TeamError(409, '分享标识已用于不同的内容。');
      return { request, kind, turn: null, existing: { kind, id: String(previous.target_id) } };
    }
    const turn = this.db.prepare(`SELECT t.id,t.session_id FROM team_ai_turns t JOIN team_ai_sessions s ON s.id=t.session_id
      WHERE t.id=? AND t.project_id=? AND t.kind='chat' AND t.state='answered' AND s.owner_id=?`).get(turnId, project, actor);
    if (!turn) throw new TeamError(404, '只能分享自己私聊中已回答的消息。');
    return { request, kind, turn: { id: String(turn.id), session: String(turn.session_id) }, existing: null };
  }
  recordShare(actor: string, project: string, request: string, turn: { id: string; session: string }, kind: string, target: string) {
    this.db.prepare('INSERT INTO team_ai_shares VALUES (?,?,?,?,?,?,?,?,?)')
      .run(randomUUID(), project, actor, turn.session, turn.id, kind, target, request, this.now());
    this.audit(project, actor, 'ai_shared_' + kind, target);
  }

  // ----- Execution computer side -----
  // Hands the paired computer its next model turn. A turn already claimed is handed out again, because the computer
  // keeps its own record of what it started and answers redeliveries from it without a second model call.
  claimTurn(token: unknown) {
    return this.atomic(() => {
      const device = this.tasks.authenticated(token);
      for (let attempt = 0; attempt < 20; attempt++) {
        const turn = (this.db.prepare("SELECT * FROM team_ai_turns WHERE device_id=? AND state='claimed' ORDER BY created_at,rowid LIMIT 1").get(device.id)
          ?? this.db.prepare("SELECT * FROM team_ai_turns WHERE device_id=? AND state='queued' ORDER BY created_at,rowid LIMIT 1").get(device.id)) as Turn | undefined;
        if (!turn) return null;
        const session = turn.session_id ? this.db.prepare('SELECT owner_id,mode FROM team_ai_sessions WHERE id=?').get(turn.session_id) as
          { owner_id: string; mode: string } | undefined : undefined;
        const roomAccess = session?.mode === 'shared' && this.db.prepare('SELECT 1 FROM team_ai_room_people WHERE session_id=? AND account_id=?')
          .get(turn.session_id, turn.actor_id);
        const roomAgent = turn.agent_id && this.db.prepare('SELECT 1 FROM team_ai_room_agents WHERE session_id=? AND agent_id=?')
          .get(turn.session_id, turn.agent_id);
        const reason = turn.copy_id !== device.copy_id ? '执行电脑的授权副本已变化。'
          : !this.tasks.permitted(turn.actor_id, device) ? '成员的启动权限已失效。'
            : session?.mode === 'private' && session.owner_id !== turn.actor_id ? '私聊会话不属于此成员。'
              : session?.mode === 'shared' && !roomAccess ? '成员已失去共享会话权限。'
                : turn.agent_id && !roomAgent ? '共享会话中的 AI 已被移除。'
                  : turn.kind !== 'chat' && !this.bossEnabled(turn.project_id) ? 'AI Boss 已关闭。' : '';
        if (reason) {
          this.cancelTurns('id=?', [turn.id], reason);
          continue;
        }
        if (turn.state === 'queued') {
          this.db.prepare("UPDATE team_ai_turns SET state='claimed',updated_at=? WHERE id=?").run(this.now(), turn.id);
        }
        // Only this session's own earlier exchanges travel with a chat message; nothing from any other session.
        const history: Array<{ prompt: string; reply: string; actorName: string; aiIdentity: string }> = [];
        if (turn.kind === 'chat') {
          const groups = this.db.prepare(`SELECT COALESCE(round_id,id) AS group_id,MAX(rowid) AS last_row FROM team_ai_turns
            WHERE session_id=? AND state='answered' AND id<>? GROUP BY COALESCE(round_id,id) ORDER BY last_row DESC LIMIT 6`).all(turn.session_id, turn.id).reverse();
          for (const group of groups) {
            const rows = this.db.prepare(`SELECT t.prompt,t.reply,t.ai_identity,a.username AS actor_name FROM team_ai_turns t
              JOIN team_accounts a ON a.id=t.actor_id WHERE t.session_id=? AND t.state='answered' AND COALESCE(t.round_id,t.id)=? ORDER BY t.rowid`)
              .all(turn.session_id, group.group_id);
            for (const [index, row] of rows.entries()) history.push({
              prompt: index === 0 ? String(row.prompt).slice(0, 2000) : '',
              reply: String(row.reply).slice(0, 3000),
              actorName: index === 0 ? String(row.actor_name) : '',
              aiIdentity: String(row.ai_identity ?? 'AI'),
            });
          }
        }
        const actorName = this.db.prepare('SELECT username FROM team_accounts WHERE id=?').get(turn.actor_id)?.username;
        const agentName = turn.agent_id ? this.db.prepare('SELECT name FROM team_ai_room_agents WHERE session_id=? AND agent_id=?')
          .get(turn.session_id, turn.agent_id)?.name : null;
        return { id: turn.id, kind: turn.kind, prompt: turn.prompt, history, project: turn.project_id, device: turn.device_id, copy: turn.copy_id,
          actorName: String(actorName ?? '项目成员'), agentId: turn.agent_id, agentName: agentName ? String(agentName) : null };
      }
      return null;
    });
  }
  reportTurn(token: unknown, input: Record<string, unknown>) {
    return this.atomic(() => {
      const device = this.tasks.authenticated(token);
      const turn = this.db.prepare('SELECT * FROM team_ai_turns WHERE id=? AND device_id=?').get(idOf(input.id, '回合'), device.id) as Turn | undefined;
      if (!turn) throw new TeamError(404, '找不到这个回合。');
      if (turn.copy_id !== device.copy_id) throw new TeamError(403, '回合与当前执行授权不匹配。');
      if (['answered', 'failed', 'cancelled'].includes(turn.state)) return { state: turn.state };
      if (turn.state !== 'claimed') throw new TeamError(409, '回合尚未被领取。');
      const session = turn.session_id ? this.db.prepare('SELECT owner_id,mode FROM team_ai_sessions WHERE id=?').get(turn.session_id) as
        { owner_id: string; mode: string } | undefined : undefined;
      const roomAccess = session?.mode === 'shared' && this.db.prepare('SELECT 1 FROM team_ai_room_people WHERE session_id=? AND account_id=?')
        .get(turn.session_id, turn.actor_id);
      if (!this.tasks.permitted(turn.actor_id, device) || (session?.mode === 'private' && session.owner_id !== turn.actor_id)
          || (session?.mode === 'shared' && !roomAccess) || (turn.kind !== 'chat' && !this.bossEnabled(turn.project_id))) {
        this.cancelTurns('id=?', [turn.id], '成员的启动权限或 AI Boss 已在回答前关闭，回答已丢弃。');
        return { state: 'cancelled' };
      }
      const identity = text(input.identity, 200) || null;
      if (input.outcome === 'answered') {
        const reply = typeof input.reply === 'string' ? input.reply.trim() : '';
        if (!reply || reply.length > 16000) {
          const detail = '执行电脑提交的回答为空或超过 16000 字，已标记失败以释放 AI 队列。';
          this.finishTurn(turn.id, 'failed', null, identity, detail);
          if (turn.round_id) this.setRound(turn.round_id, 'failed', null);
          return { state: 'failed' };
        }
        if (turn.kind === 'chat') {
          this.finishTurn(turn.id, 'answered', reply, identity, null);
          return { state: 'answered' };
        }
        const round = this.db.prepare('SELECT * FROM team_boss_rounds WHERE id=?').get(turn.round_id) as Round;
        const parsed = turn.kind === 'boss_plan'
          ? normalizeBossPlan(JSON.parse(round.input) as BossInput, reply) : normalizeBossSummary(reply);
        if (!parsed) {
          this.finishTurn(turn.id, 'failed', reply, identity, 'AI Boss 的输出不是可用的结构化结果。');
          this.setRound(round.id, 'failed', null);
          return { state: 'failed' };
        }
        this.finishTurn(turn.id, 'answered', reply, identity, null);
        this.setRound(round.id, 'ready', JSON.stringify(parsed));
        return { state: 'answered' };
      }
      const detail = clean(input.detail, 600, '失败原因');
      this.finishTurn(turn.id, 'failed', null, identity, detail);
      if (turn.round_id) this.setRound(turn.round_id, 'failed', null);
      return { state: 'failed' };
    });
  }
  private finishTurn(id: string, state: string, reply: string | null, identity: string | null, detail: string | null) {
    this.db.prepare('UPDATE team_ai_turns SET state=?,reply=?,ai_identity=?,detail=?,updated_at=? WHERE id=?')
      .run(state, reply, identity, detail, this.now(), id);
  }
  private setRound(id: string, state: string, result: string | null) {
    this.db.prepare("UPDATE team_boss_rounds SET state=?,result=?,updated_at=? WHERE id=? AND state='queued'").run(state, result, this.now(), id);
  }
  private cancelTurns(where: string, values: string[], reason: string) {
    const rows = this.db.prepare(`SELECT id,round_id FROM team_ai_turns WHERE ${where} AND ${pendingTurn}`).all(...values);
    for (const row of rows) {
      this.db.prepare("UPDATE team_ai_turns SET state='cancelled',detail=?,updated_at=? WHERE id=?").run(reason, this.now(), row.id);
      if (row.round_id) this.db.prepare("UPDATE team_boss_rounds SET state='cancelled',updated_at=? WHERE id=? AND state='queued'").run(this.now(), row.round_id);
    }
  }
  // Revocation hook: runs inside the transaction that removes the grant, member or computer.
  removeMemberFromRooms(project: string, account: string) {
    this.db.prepare(`DELETE FROM team_ai_room_people WHERE account_id=? AND session_id IN
      (SELECT id FROM team_ai_sessions WHERE project_id=? AND mode='shared')`).run(account, project);
  }
  cancelFor(project: string, match: { account?: string; device?: string }, reason: string) {
    if (match.account) this.cancelTurns('project_id=? AND actor_id=?', [project, match.account], reason);
    if (match.device) this.cancelTurns('project_id=? AND device_id=?', [project, match.device], reason);
  }

  // ----- AI Boss -----
  private bossView(actor: string, project: string, role: string) {
    const enabled = this.bossEnabled(project);
    const binding = this.tasks.device(project);
    const items = this.db.prepare(`SELECT i.id,a.username AS author,i.author_id=? AS mine,i.source,i.body,i.clarification,i.state,i.created_at
      FROM team_boss_items i JOIN team_accounts a ON a.id=i.author_id WHERE i.project_id=?
      ORDER BY i.state<>'open',i.created_at DESC,i.rowid DESC LIMIT 60`).all(actor, project);
    const rounds = this.db.prepare(`SELECT r.id,r.kind,r.state,r.input,r.result,r.plan_of,r.task_ids,r.created_at,r.updated_at,
        a.username AS requested_by,d.username AS decided_by,t.ai_identity,t.detail
      FROM team_boss_rounds r JOIN team_accounts a ON a.id=r.requested_by LEFT JOIN team_accounts d ON d.id=r.decided_by
      LEFT JOIN team_ai_turns t ON t.round_id=r.id WHERE r.project_id=? ORDER BY r.created_at DESC,r.rowid DESC LIMIT 6`).all(project)
      .map(({ input, result, task_ids, ...round }) => ({
        ...round,
        result: result ? JSON.parse(String(result)) : null,
        tasks: task_ids ? JSON.parse(String(task_ids)) : null,
        // Summary rounds carry the server's own per-task evidence next to the AI's account of it.
        evidence: round.kind === 'summary' ? JSON.parse(String(input)).tasks : null,
      }));
    return {
      enabled, canConfigure: role === 'owner',
      canSubmit: enabled && (role === 'owner' || role === 'contributor'),
      canRequest: enabled && Boolean(binding && this.tasks.permitted(actor, binding)),
      items, rounds,
    };
  }
  configureBoss(actor: string, project: string, enabled: unknown) {
    if (typeof enabled !== 'boolean') throw new TeamError(400, '请明确开启或关闭 AI Boss。');
    return this.atomic(() => {
      if (this.access(actor, project).role !== 'owner') throw new TeamError(403, '只有项目创建者可以开启或关闭 AI Boss。');
      this.db.prepare(`INSERT INTO team_boss_config VALUES (?,?,?,?) ON CONFLICT(project_id) DO UPDATE SET enabled=excluded.enabled,
        updated_by=excluded.updated_by,updated_at=excluded.updated_at`).run(project, enabled ? 1 : 0, actor, this.now());
      if (!enabled) this.cancelTurns("project_id=? AND kind<>'chat'", [project], 'AI Boss 已关闭。');
      this.audit(project, actor, enabled ? 'boss_enabled' : 'boss_disabled', project);
      return { enabled };
    });
  }
  // Inside the caller's transaction.
  addItem(actor: string, project: string, role: string, body: string, source: 'direct' | 'chat' | 'proposal', sourceId: string | null, request: string) {
    this.requireBoss(project);
    if (role !== 'owner' && role !== 'contributor') throw new TeamError(403, '当前角色不能向 AI Boss 提交需求。');
    const previous = this.db.prepare('SELECT id,body FROM team_boss_items WHERE project_id=? AND author_id=? AND request_id=?').get(project, actor, request);
    if (previous) {
      if (previous.body !== body) throw new TeamError(409, '提交标识已用于不同的需求。');
      return { id: String(previous.id) };
    }
    const id = randomUUID();
    this.db.prepare("INSERT INTO team_boss_items VALUES (?,?,?,?,?,?,NULL,'open',?,?,?)")
      .run(id, project, actor, source, sourceId, body, request, this.now(), this.now());
    this.audit(project, actor, 'boss_item_submitted', id);
    return { id };
  }
  submit(actor: string, project: string, input: Record<string, unknown>) {
    const request = requestOf(input.requestId);
    return this.atomic(() => {
      const { role } = this.access(actor, project);
      if (input.proposalId !== undefined && input.proposalId !== '') {
        const proposal = this.db.prepare("SELECT id,title FROM team_proposals WHERE id=? AND project_id=? AND status<>'closed'")
          .get(idOf(input.proposalId, '提案'), project);
        if (!proposal) throw new TeamError(404, '找不到本项目未关闭的提案。');
        return this.addItem(actor, project, role, String(proposal.title), 'proposal', String(proposal.id), request);
      }
      return this.addItem(actor, project, role, clean(input.text, 4000, '需求'), 'direct', null, request);
    });
  }
  itemAction(actor: string, project: string, itemId: string, input: Record<string, unknown>) {
    return this.atomic(() => {
      const { role } = this.access(actor, project);
      const item = this.db.prepare('SELECT author_id,state FROM team_boss_items WHERE id=? AND project_id=?').get(idOf(itemId, '需求'), project);
      if (!item) throw new TeamError(404, '找不到此需求。');
      if (item.state !== 'open') throw new TeamError(409, '这个需求已进入计划或已撤回。');
      if (input.action === 'clarify') {
        if (item.author_id !== actor) throw new TeamError(403, '只有需求提出者可以补充说明。');
        this.db.prepare('UPDATE team_boss_items SET clarification=?,updated_at=? WHERE id=?').run(clean(input.text, 2000, '补充说明'), this.now(), itemId);
      } else if (input.action === 'withdraw') {
        if (item.author_id !== actor && role !== 'owner') throw new TeamError(403, '只有需求提出者或创建者可以撤回。');
        this.db.prepare("UPDATE team_boss_items SET state='withdrawn',updated_at=? WHERE id=?").run(this.now(), itemId);
      } else throw new TeamError(400, '未知的需求操作。');
      this.audit(project, actor, 'boss_item_' + input.action, itemId);
      return { updated: true };
    });
  }
  requestRound(actor: string, project: string, input: Record<string, unknown>) {
    const request = requestOf(input.requestId);
    const kind = input.kind === 'summary' ? 'summary' : input.kind === 'plan' ? 'plan' : null;
    if (!kind) throw new TeamError(400, '请选择协调或汇总。');
    return this.atomic(() => {
      const { ownerId } = this.access(actor, project);
      this.requireBoss(project);
      const binding = this.startable(actor, project);
      const previous = this.db.prepare('SELECT id,kind FROM team_boss_rounds WHERE project_id=? AND requested_by=? AND request_id=?').get(project, actor, request);
      if (previous) {
        if (previous.kind !== kind) throw new TeamError(409, '请求标识已用于不同的操作。');
        return { id: String(previous.id) };
      }
      if (this.usedCallsToday(project, actor) + 1 > chatDailyLimit) throw new TeamError(429, '24 小时内的 AI 调用已达 ' + chatDailyLimit + ' 次上限。');
      if (this.db.prepare("SELECT 1 FROM team_boss_rounds WHERE project_id=? AND state='queued'").get(project)) {
        throw new TeamError(409, 'AI Boss 正在处理上一次请求。');
      }
      let payload: unknown;
      let planOf: string | null = null;
      if (kind === 'plan') {
        const items = this.db.prepare(`SELECT i.id,a.username AS author,i.body,i.clarification FROM team_boss_items i
          JOIN team_accounts a ON a.id=i.author_id WHERE i.project_id=? AND i.state='open' ORDER BY i.created_at,i.rowid LIMIT 30`).all(project);
        if (!items.length) throw new TeamError(400, '还没有提交给 AI Boss 的需求。');
        const owner = this.db.prepare('SELECT username FROM team_accounts WHERE id=?').get(ownerId);
        const members = [{ username: String(owner?.username), role: 'owner' }, ...this.db.prepare(`SELECT a.username,m.role FROM team_memberships m
          JOIN team_accounts a ON a.id=m.account_id WHERE m.project_id=? AND m.role IN ('contributor','reviewer') ORDER BY a.username`).all(project)
          .map(row => ({ username: String(row.username), role: String(row.role) }))];
        payload = { items, members };
      } else {
        planOf = idOf(input.planRound, '计划');
        const plan = this.db.prepare("SELECT * FROM team_boss_rounds WHERE id=? AND project_id=? AND kind='plan' AND state='confirmed'").get(planOf, project) as Round | undefined;
        if (!plan) throw new TeamError(404, '找不到本项目已确认的 AI Boss 计划。');
        const planned = JSON.parse(String(plan.result)) as BossPlan;
        const ids = JSON.parse(String(plan.task_ids)) as Record<string, string>;
        const tasks = planned.tasks.filter(task => ids[task.key]).map(task => {
          const row = this.db.prepare('SELECT state,detail,receipt FROM team_run_queue WHERE id=? AND project_id=?').get(ids[task.key], project);
          const receipt = row?.receipt ? JSON.parse(String(row.receipt)) : null;
          return { key: task.key, title: task.title, taskId: ids[task.key], sources: task.sources, state: row ? String(row.state) : 'missing',
            detail: row ? String(row.detail).slice(0, 800) : '', receipt: receipt ? { outcome: receipt.outcome, note: String(receipt.note).slice(0, 800) } : null };
        });
        payload = { summary: planned.summary, tasks };
      }
      const id = randomUUID();
      this.db.prepare("INSERT INTO team_boss_rounds VALUES (?,?,?,?,'queued',?,NULL,?,NULL,NULL,?,?,?)")
        .run(id, project, kind, actor, JSON.stringify(payload), planOf, request, this.now(), this.now());
      this.db.prepare(`INSERT INTO team_ai_turns(id,project_id,kind,session_id,round_id,actor_id,device_id,copy_id,request_id,prompt,state,created_at,updated_at)
        VALUES (?,?,?,NULL,?,?,?,?,?,?,'queued',?,?)`).run(randomUUID(), project, 'boss_' + kind, id, actor, binding.id, binding.copy_id,
        randomUUID(), JSON.stringify(payload), this.now(), this.now());
      this.audit(project, actor, 'boss_' + kind + '_requested', id);
      return { id };
    });
  }
  // A plan is a draft until the creator confirms it. Confirming queues the chosen tasks in the creator's name, in
  // dependency order, with their file scope and the requests they came from; confirming again returns the same tasks.
  decide(actor: string, project: string, roundId: string, input: Record<string, unknown>) {
    return this.atomic(() => {
      if (this.access(actor, project).role !== 'owner') throw new TeamError(403, '只有项目创建者可以确认或放弃 AI Boss 计划。');
      const round = this.db.prepare("SELECT * FROM team_boss_rounds WHERE id=? AND project_id=? AND kind='plan'").get(idOf(roundId, '计划'), project) as Round | undefined;
      if (!round) throw new TeamError(404, '找不到此 AI Boss 计划。');
      if (input.action === 'discard') {
        if (round.state !== 'ready' && round.state !== 'failed') throw new TeamError(409, '计划已处理。');
        this.db.prepare("UPDATE team_boss_rounds SET state='discarded',decided_by=?,updated_at=? WHERE id=?").run(actor, this.now(), round.id);
        this.audit(project, actor, 'boss_plan_discarded', round.id);
        return { state: 'discarded' };
      }
      if (input.action !== 'confirm') throw new TeamError(400, '请选择确认或放弃计划。');
      if (round.state === 'confirmed') return { state: 'confirmed', tasks: JSON.parse(String(round.task_ids)) };
      if (round.state !== 'ready') throw new TeamError(409, '计划尚未就绪或已处理。');
      this.requireBoss(project);
      const binding = this.tasks.device(project);
      if (!binding) throw new TeamError(409, '请先绑定执行电脑。');
      const plan = JSON.parse(String(round.result)) as BossPlan;
      const chosen = Array.isArray(input.keys) ? new Set(input.keys.filter((key): key is string => typeof key === 'string')) : new Set(plan.tasks.map(task => task.key));
      const selected = plan.tasks.filter(task => chosen.has(task.key));
      if (!selected.length || selected.length !== chosen.size) throw new TeamError(400, '请选择计划中的任务。');
      for (const task of selected) {
        const missing = task.dependsOn.find(key => !chosen.has(key));
        if (missing) throw new TeamError(400, '任务「' + task.title + '」依赖未选中的任务 ' + missing + '。');
      }
      const items = new Map((JSON.parse(round.input) as BossInput).items.map(item => [item.id, item]));
      const currentStates = new Map<string, string>();
      for (const task of selected) for (const source of task.sources) {
        if (!currentStates.has(source)) {
          const row = this.db.prepare('SELECT state FROM team_boss_items WHERE id=? AND project_id=?').get(source, project);
          currentStates.set(source, row ? String(row.state) : 'missing');
        }
        if (currentStates.get(source) !== 'open') throw new TeamError(409, '计划引用的需求已撤回、已排入其他计划或不再存在，请重新协调。');
      }
      const identity = this.db.prepare('SELECT ai_identity FROM team_ai_turns WHERE round_id=?').get(round.id)?.ai_identity ?? null;
      const ids: Record<string, string> = {};
      for (const task of selected) {
        const sources = task.sources.map(id => items.get(id)!);
        const agreements = coordinationNotes(plan, task.key);
        const prompt = ['【AI Boss 计划任务】' + task.title, task.goal && '目标：' + task.goal, task.deliverable && '交付物：' + task.deliverable,
          task.assignee && '负责人：' + task.assignee, task.paths.length ? '只修改这些授权文件：' + task.paths.join('、') : '',
          task.readPaths?.length ? '可读取但由其他任务负责的文件：' + task.readPaths.join('、') : '',
          ...agreements.map(text => '【协调约定】' + text),
          '需求来源：\n' + sources.map(item => '- ' + item.author + '：' + item.body.slice(0, 400)
            + (item.clarification ? '（补充：' + item.clarification.slice(0, 200) + '）' : '')).join('\n'),
        ].filter(Boolean).join('\n').slice(0, 4000);
        ids[task.key] = this.tasks.queued(actor, project, binding, {
          request: randomUUID(), proposal: null, prompt, mode: task.mode, check: task.checkMode,
          scope: task.paths, dependsOn: task.dependsOn.map(key => ids[key]),
          origin: { round: round.id, key: task.key, coordinator: 'AI Boss', coordinatorIdentity: identity, confirmedBy: actor,
            assignee: task.assignee, sources: sources.map(item => ({ item: item.id, author: item.author })) },
        }).id;
        for (const item of sources) {
          this.db.prepare("UPDATE team_boss_items SET state='planned',updated_at=? WHERE id=? AND state='open'").run(this.now(), item.id);
        }
      }
      this.db.prepare("UPDATE team_boss_rounds SET state='confirmed',decided_by=?,task_ids=?,updated_at=? WHERE id=?")
        .run(actor, JSON.stringify(ids), this.now(), round.id);
      this.audit(project, actor, 'boss_plan_confirmed', round.id);
      return { state: 'confirmed', tasks: ids };
    });
  }
}
