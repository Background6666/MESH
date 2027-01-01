import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { TeamError } from './team-store.ts';

const secret = () => randomBytes(32).toString('base64url');
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const states = ['queued', 'claimed', 'running', 'approval', 'manual', 'paused', 'stopped', 'succeeded', 'failed'];
const terminal = ['stopped', 'succeeded', 'failed'];
const nextStates: Record<string, string[]> = {
  claimed: ['running', 'approval', 'manual', 'paused', 'failed', 'stopped'],
  running: ['approval', 'manual', 'paused', 'failed', 'stopped'],
  approval: ['running', 'paused', 'failed', 'stopped', 'manual'],
  paused: ['running', 'approval', 'failed', 'stopped', 'manual'],
  manual: ['manual', 'succeeded', 'stopped', 'failed'],
};

type Binding = { id: string; project_id: string; label: string; copy_id: string; active: number; last_seen: number | null };
type Task = {
  id: string; project_id: string; device_id: string; copy_id: string; actor_id: string;
  prompt: string; mode: string; check_mode: string; state: string; version: number; command: string | null;
  detail: string; snapshot: string | null; receipt: string | null; approval: string | null; decision: string | null;
  proposal_id: string | null; created_at: number; updated_at: number;
  scope: string | null; depends_on: string | null; origin: string | null;
};
type Access = (actor: string, project: string) => { role: string; ownerId: string };
export type Revocation = (project: string, match: { account?: string; device?: string }, reason: string) => void;
export type QueuedFields = {
  request: string; proposal: string | null; prompt: string; mode: string; check: string;
  scope?: string[] | null; dependsOn?: string[] | null; origin?: Record<string, unknown> | null;
};

function clean(input: unknown, max: number, label: string) {
  if (typeof input !== 'string' || !input.trim() || input.trim().length > max) throw new TeamError(400, label + '无效。');
  return input.trim();
}
// Which task events are worth a reminder, and for whom. Approval and acceptance wait on the creator alone, so only the
// creator is reminded of them; every project member hears when a task finishes, fails, pauses, resumes or stops.
function reminderOf(action: string, prior: string | null, role: string) {
  const resumed = prior === 'paused' && ['running', 'approval', 'manual'].includes(action);
  if (action === 'approval' || action === 'manual') {
    return role === 'owner' ? (action === 'approval' ? 'approval_required' : 'creator_action') : resumed ? 'resumed' : null;
  }
  if (resumed) return 'resumed';
  if (action === 'succeeded') return 'completed';
  if (action === 'failed') return 'failed';
  if (action === 'paused') return 'paused';
  if (action === 'stopped' || action === 'revoked') return 'stopped';
  return null;
}

function parseId(input: unknown) {
  if (typeof input !== 'string' || !uuid.test(input)) throw new TeamError(400, '操作标识无效。');
  return input;
}

export class TeamTasks {
  private readonly db: DatabaseSync;
  private readonly access: Access;
  private readonly now: () => number;
  constructor(db: DatabaseSync, access: Access, now: () => number) {
    this.db = db;
    this.access = access;
    this.now = now;
    db.exec(`
      CREATE TABLE IF NOT EXISTS team_devices(
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES team_projects(id), label TEXT NOT NULL,
        copy_id TEXT NOT NULL, setup_hash TEXT NOT NULL, setup_until INTEGER NOT NULL,
        token_hash TEXT UNIQUE, active INTEGER NOT NULL, last_seen INTEGER
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS team_one_device ON team_devices(project_id) WHERE active=1;
      CREATE TABLE IF NOT EXISTS team_run_grants(
        device_id TEXT NOT NULL REFERENCES team_devices(id), actor_id TEXT NOT NULL REFERENCES team_accounts(id),
        PRIMARY KEY(device_id,actor_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS team_run_queue(
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES team_projects(id),
        device_id TEXT NOT NULL REFERENCES team_devices(id), copy_id TEXT NOT NULL,
        actor_id TEXT NOT NULL REFERENCES team_accounts(id), request_id TEXT NOT NULL, proposal_id TEXT,
        prompt TEXT NOT NULL, mode TEXT NOT NULL, check_mode TEXT NOT NULL, state TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1, command TEXT, detail TEXT NOT NULL, snapshot TEXT, receipt TEXT,
        approval TEXT, decision TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        UNIQUE(project_id,actor_id,request_id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS team_queue_device ON team_run_queue(device_id,state,created_at);
      CREATE TABLE IF NOT EXISTS team_run_events(
        id INTEGER PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL REFERENCES team_run_queue(id),
        actor_id TEXT, device_id TEXT, action TEXT NOT NULL, detail TEXT NOT NULL, created_at INTEGER NOT NULL
      ) STRICT;
    `);
    // The task state before each event, so a resumption can be told apart from an ordinary progress report.
    if (!db.prepare('PRAGMA table_info(team_run_events)').all().some(column => column.name === 'prior_state')) {
      db.exec('ALTER TABLE team_run_events ADD COLUMN prior_state TEXT');
    }
    // Tasks queued from a confirmed AI Boss plan: the authorized files they may touch, the tasks that must pass the
    // creator's acceptance first, and where the request came from. All nullable, so earlier tasks keep their meaning.
    const queueColumns = new Set(db.prepare('PRAGMA table_info(team_run_queue)').all().map(column => String(column.name)));
    for (const column of ['scope', 'depends_on', 'origin']) {
      if (!queueColumns.has(column)) db.exec('ALTER TABLE team_run_queue ADD COLUMN ' + column + ' TEXT');
    }
  }
  // Called inside the revoking transaction, so pending private-AI work for the same member or computer is cancelled
  // atomically with the grant.
  readonly revocations: Revocation[] = [];

  private atomic<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const value = fn(); this.db.exec('COMMIT'); return value; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  // `task` is always the row as it was before the change this event records.
  private event(task: Task, action: string, detail: string, actor: string | null, device: string | null) {
    this.db.prepare('INSERT INTO team_run_events(project_id,task_id,actor_id,device_id,action,detail,created_at,prior_state) VALUES (?,?,?,?,?,?,?,?)')
      .run(task.project_id, task.id, actor, device, action, detail, this.now(), task.state);
  }
  private log(project: string, actor: string, action: string, target: string) {
    this.db.prepare('INSERT INTO team_audit(project_id,actor_id,action,target,occurred_at) VALUES (?,?,?,?,?)')
      .run(project, actor, action, target, this.now());
  }
  private owner(actor: string, project: string) {
    if (this.access(actor, project).role !== 'owner') throw new TeamError(403, '只有项目创建者能执行此操作。');
  }
  device(project: string): Binding | undefined {
    return this.db.prepare('SELECT id,project_id,label,copy_id,active,last_seen FROM team_devices WHERE project_id=? AND active=1').get(project) as Binding | undefined;
  }
  private task(project: string, id: string): Task {
    const task = this.db.prepare('SELECT * FROM team_run_queue WHERE project_id=? AND id=?').get(project, id) as Task | undefined;
    if (!task) throw new TeamError(404, '找不到此项目任务。');
    return task;
  }
  // The owner, or a contributor the owner granted on this exact computer binding. Private AI chats and AI Boss rounds use
  // the same check, because they spend the creator's model quota on that computer.
  permitted(actor: string, binding: Binding) {
    const project = this.db.prepare('SELECT owner_id FROM team_projects WHERE id=?').get(binding.project_id);
    if (project?.owner_id === actor) return true;
    return Boolean(this.db.prepare(`SELECT 1 FROM team_run_grants g JOIN team_memberships m ON m.account_id=g.actor_id
      WHERE m.project_id=? AND m.role='contributor' AND g.device_id=? AND g.actor_id=?`).get(binding.project_id, binding.id, actor));
  }
  overview(actor: string, project: string, cursor: number | 'latest') {
    const { role } = this.access(actor, project);
    const binding = this.device(project);
    const grants = role === 'owner' && binding ? this.db.prepare('SELECT actor_id FROM team_run_grants WHERE device_id=?').all(binding.id).map(r => r.actor_id) : [];
    // 'latest' (a first load) starts from the newest events; a numeric cursor pages forward from where the client was,
    // so a client that was offline picks up every event it missed. A cursor past the newest event means the client
    // is out of step with this server: start again from the latest.
    const columns = `SELECT e.id,e.task_id,e.action,e.prior_state,e.detail,e.created_at,a.username,e.device_id
      FROM team_run_events e LEFT JOIN team_accounts a ON a.id=e.actor_id WHERE e.project_id=?`;
    const newest = Number(this.db.prepare('SELECT MAX(id) AS id FROM team_run_events WHERE project_id=?').get(project)?.id ?? 0);
    const reset = cursor !== 'latest' && cursor > newest;
    const rows = cursor === 'latest' || reset
      ? this.db.prepare(columns + ' ORDER BY e.id DESC LIMIT 100').all(project).reverse()
      : this.db.prepare(columns + ' AND e.id>? ORDER BY e.id LIMIT 101').all(project, cursor);
    const more = rows.length > 100;
    if (more) rows.length = 100;
    const events = rows.map(({ prior_state, detail, ...event }) => {
      const reminder = reminderOf(String(event.action), prior_state === null ? null : String(prior_state), role);
      return { ...event, reminder, ...(reminder ? { detail: String(detail).slice(0, 300) } : {}) };
    });
    // What waits on the creator, read from the tasks themselves rather than from reminders a client may have missed.
    const pending = role !== 'owner' ? [] : (this.db.prepare(`SELECT id,state,command,approval,decision,snapshot,updated_at FROM team_run_queue
      WHERE project_id=? AND state NOT IN ('stopped','succeeded','failed') ORDER BY created_at,rowid`).all(project) as Task[]).flatMap(task =>
      task.command ? [{ taskId: task.id, kind: 'awaiting_runner', command: task.command, since: task.updated_at }]
        : task.state === 'approval' && task.approval && !task.decision ? [{ taskId: task.id, kind: 'approval', since: task.updated_at }]
          : task.state === 'manual' && task.snapshot ? [{ taskId: task.id, kind: 'acceptance', since: task.updated_at }]
            : []);
    const tasks = this.db.prepare(`SELECT q.id,q.proposal_id,q.prompt,q.state,q.mode,q.check_mode,q.command,q.version,q.detail,q.snapshot,q.receipt,
      q.device_id,q.copy_id,q.created_at,q.updated_at,a.username,q.actor_id,d.label, q.approval,q.decision,q.scope,q.depends_on,q.origin
      FROM team_run_queue q JOIN team_accounts a ON a.id=q.actor_id JOIN team_devices d ON d.id=q.device_id
      WHERE q.project_id=? ORDER BY q.created_at DESC,q.rowid DESC LIMIT 100`).all(project).map(row => {
      if (role !== 'owner') delete row.approval;
      return row;
    });
    return { binding: binding ? { ...binding, online: binding.last_seen !== null && this.now() - binding.last_seen < 12000 } : null,
      grants, canStart: Boolean(binding && this.permitted(actor, binding)), tasks, events, pending, more, reset,
      cursor: events.at(-1)?.id ?? (cursor === 'latest' || reset ? newest : cursor) };
  }
  bind(actor: string, project: string, input: Record<string, unknown>) {
    this.owner(actor, project);
    const label = clean(input.label, 100, '电脑名称');
    return this.atomic(() => {
      if (this.device(project)) throw new TeamError(409, '请先撤销现有执行电脑。');
      const id = randomUUID(), copy = randomUUID(), code = secret();
      this.db.prepare('INSERT INTO team_devices VALUES (?,?,?,?,?,?,NULL,1,NULL)')
        .run(id, project, label, copy, hash(code), this.now() + 600000);
      this.log(project, actor, 'runner_bind', id);
      return { id, copy, code, project };
    });
  }
  enroll(input: Record<string, unknown>) {
    const id = parseId(input.device);
    const code = clean(input.code, 43, '配对码');
    return this.atomic(() => {
      const token = secret();
      const changed = this.db.prepare(`UPDATE team_devices SET token_hash=?,last_seen=?
        WHERE id=? AND active=1 AND token_hash IS NULL AND setup_hash=? AND setup_until>?`)
        .run(hash(token), this.now(), id, hash(code), this.now());
      if (!changed.changes) throw new TeamError(403, '执行电脑配对已失效。');
      const row = this.db.prepare('SELECT project_id,copy_id FROM team_devices WHERE id=?').get(id)!;
      return { token, project: row.project_id, copy: row.copy_id, device: id };
    });
  }
  private invalidateTasks(where: string, values: string[], reason: string, actor: string) {
    const tasks = this.db.prepare(`SELECT * FROM team_run_queue WHERE ${where} AND state NOT IN ('stopped','succeeded','failed')`).all(...values) as Task[];
    for (const task of tasks) {
      this.db.prepare("UPDATE team_run_queue SET state='stopped',command='stop',version=version+1,approval=NULL,decision=NULL,detail=?,updated_at=? WHERE id=?")
        .run(reason, this.now(), task.id);
      this.event(task, 'revoked', reason, actor, null);
    }
  }
  revoke(actor: string, project: string, deviceId: string) {
    this.owner(actor, project);
    return this.atomic(() => {
      if (this.device(project)?.id !== deviceId) throw new TeamError(404, '找不到执行电脑。');
      this.db.prepare('UPDATE team_devices SET active=0 WHERE id=? AND project_id=?').run(deviceId, project);
      this.invalidateTasks('device_id=?', [deviceId], '创建者已撤销执行电脑授权。', actor);
      for (const revoked of this.revocations) revoked(project, { device: deviceId }, '创建者已撤销执行电脑授权。');
      this.log(project, actor, 'runner_revoke', deviceId);
      return { revoked: true };
    });
  }
  private clearGrant(actor: string, project: string, account: string) {
    this.db.prepare('DELETE FROM team_run_grants WHERE actor_id=? AND device_id IN (SELECT id FROM team_devices WHERE project_id=?)').run(account, project);
    this.invalidateTasks('project_id=? AND actor_id=?', [project, account], '创建者已撤销成员的启动权限。', actor);
    for (const revoked of this.revocations) revoked(project, { account }, '创建者已撤销成员的启动权限。');
  }
  membershipChanged(actor: string, project: string, account: string) {
    this.clearGrant(actor, project, account);
  }
  grant(actor: string, project: string, account: string, enabled: unknown) {
    this.owner(actor, project);
    if (typeof enabled !== 'boolean') throw new TeamError(400, '请明确设置启动权限。');
    return this.atomic(() => {
      const binding = this.device(project);
      if (!binding) throw new TeamError(409, '请先绑定执行电脑。');
      if (enabled) {
        if (this.access(account, project).role !== 'contributor') throw new TeamError(403, '只能为协作者授予启动权限。');
        this.db.prepare('INSERT OR IGNORE INTO team_run_grants VALUES (?,?)').run(binding.id, account);
      } else this.clearGrant(actor, project, account);
      this.log(project, actor, enabled ? 'run_granted' : 'run_revoked', account);
      return { enabled };
    });
  }
  enqueue(actor: string, project: string, input: Record<string, unknown>) {
    this.access(actor, project);
    const request = parseId(input.requestId);
    const mode = input.mode;
    const check = input.checkMode;
    if (mode !== 'fast_direct' && mode !== 'team' && mode !== 'auto') throw new TeamError(400, '工作模式无效。');
    if (check !== 'project' && check !== 'self' && check !== 'independent') throw new TeamError(400, '复核方式无效。');
    const proposal = input.proposalId ? parseId(input.proposalId) : null;
    return this.atomic(() => {
      const binding = this.device(project);
      if (!binding || !this.permitted(actor, binding)) throw new TeamError(403, '需要创建者授予本项目启动权限并绑定执行电脑。');
      const accepted = proposal ? this.db.prepare("SELECT title FROM team_proposals WHERE id=? AND project_id=? AND status='accepted'").get(proposal, project) : undefined;
      if (proposal && !accepted) throw new TeamError(404, '未找到本项目已接受的提案。');
      const prompt = clean(accepted?.title ?? input.prompt, 4000, '任务说明');
      return this.queued(actor, project, binding, { request, proposal, prompt, mode, check });
    });
  }
  // Inserts one queued task inside the caller's transaction; the caller has already checked that `actor` may start
  // tasks on `binding`. A repeated request ID returns the original task instead of queuing a second one.
  queued(actor: string, project: string, binding: Binding, fields: QueuedFields) {
    const scope = fields.scope?.length ? JSON.stringify(fields.scope) : null;
    const dependsOn = fields.dependsOn?.length ? JSON.stringify(fields.dependsOn) : null;
    const previous = this.db.prepare('SELECT * FROM team_run_queue WHERE project_id=? AND actor_id=? AND request_id=?')
      .get(project, actor, fields.request) as Task | undefined;
    if (previous) {
      if (previous.prompt !== fields.prompt || previous.mode !== fields.mode || previous.check_mode !== fields.check
          || previous.device_id !== binding.id || previous.proposal_id !== fields.proposal || previous.scope !== scope
          || previous.depends_on !== dependsOn) {
        throw new TeamError(409, '任务提交标识已用于不同的请求。');
      }
      return { id: previous.id, state: previous.state };
    }
    const id = randomUUID();
    this.db.prepare(`INSERT INTO team_run_queue(id,project_id,device_id,copy_id,actor_id,request_id,proposal_id,prompt,mode,check_mode,state,detail,created_at,updated_at,scope,depends_on,origin)
      VALUES (?,?,?,?,?,?,?,?,?,?,'queued',?,?,?,?,?,?)`)
      .run(id, project, binding.id, binding.copy_id, actor, fields.request, fields.proposal, fields.prompt, fields.mode, fields.check,
        dependsOn ? '等待前置任务通过创建者验收。' : '等待授权电脑领取任务。', this.now(), this.now(), scope, dependsOn,
        fields.origin ? JSON.stringify(fields.origin) : null);
    this.event(this.task(project, id), 'queued', '', actor, null);
    return { id, state: 'queued' };
  }
  control(actor: string, project: string, id: string, input: Record<string, unknown>) {
    this.owner(actor, project);
    return this.atomic(() => {
      const task = this.task(project, id);
      if (input.version !== task.version || terminal.includes(task.state) || task.command) throw new TeamError(409, '任务状态已变化，请刷新后重试。');
      const action = input.action;
      let command: string | null = null, decision: string | null = task.decision, receipt: string | null = task.receipt;
      let approval = task.approval, state = task.state, detail = task.detail;
      if (action === 'stop') {
        if (state === 'queued') { state = 'stopped'; detail = '创建者已取消排队。'; }
        else command = 'stop';
      } else if (action === 'pause' && ['running', 'approval'].includes(state)) command = 'pause';
      else if (action === 'resume' && state === 'paused') command = 'resume';
      else if (action === 'approve' && state === 'approval' && task.approval && !decision &&
          JSON.parse(task.approval).digest === input.digest && ['APPROVED_ONCE', 'DENIED'].includes(String(input.decision))) {
        decision = String(input.decision);
        command = 'approval';
      } else if (action === 'receipt' && state === 'manual' && task.snapshot && task.snapshot === input.snapshot) {
        const outcome = input.outcome === 'passed' ? 'passed' : input.outcome === 'failed' ? 'failed' : null;
        if (!outcome) throw new TeamError(400, '请提交本机测试结果。');
        receipt = JSON.stringify({ snapshot: task.snapshot, outcome, note: clean(input.note, 1600, '验收说明'), actor, at: this.now() });
        command = 'receipt';
      } else throw new TeamError(409, '该操作与当前任务状态或目标不匹配。');
      if (action === 'pause' || action === 'stop') { approval = null; decision = null; }
      this.db.prepare('UPDATE team_run_queue SET state=?,command=?,decision=?,receipt=?,approval=?,detail=?,version=version+1,updated_at=? WHERE id=?')
        .run(state, command, decision, receipt, approval, detail, this.now(), id);
      this.event(task, String(action), decision ?? receipt ?? '', actor, null);
      return { state, command };
    });
  }

  authenticated(token: unknown): Binding {
    const binding = typeof token === 'string' && /^[\w-]{43}$/.test(token)
      ? this.db.prepare('SELECT id,project_id,label,copy_id,active,last_seen FROM team_devices WHERE token_hash=? AND active=1').get(hash(token)) as Binding | undefined : undefined;
    if (!binding) throw new TeamError(403, '执行电脑未授权或已撤销。');
    return binding;
  }
  // A task from a confirmed plan waits until every prerequisite passed the creator's local acceptance. A prerequisite
  // that failed or was stopped holds it in the queue for the creator to decide, rather than starting on a bad base.
  private prerequisitesPassed(task: Task) {
    if (!task.depends_on) return true;
    const ids = JSON.parse(task.depends_on) as string[];
    const states = ids.map(id => this.db.prepare('SELECT state FROM team_run_queue WHERE project_id=? AND id=?').get(task.project_id, id)?.state);
    if (states.every(state => state === 'succeeded')) return true;
    const blocked = '前置任务未通过创建者验收，本任务暂不执行。创建者可停止本任务或重新安排。';
    if (states.some(state => state === undefined || state === 'failed' || state === 'stopped') && task.detail !== blocked) {
      this.db.prepare('UPDATE team_run_queue SET detail=?,updated_at=? WHERE id=?').run(blocked, this.now(), task.id);
    }
    return false;
  }
  poll(token: unknown) {
    return this.atomic(() => {
      const d = this.authenticated(token);
      this.db.prepare('UPDATE team_devices SET last_seen=? WHERE id=?').run(this.now(), d.id);
      let task = this.db.prepare(`SELECT * FROM team_run_queue WHERE device_id=? AND state NOT IN ('queued','stopped','succeeded','failed')
        ORDER BY created_at,rowid LIMIT 1`).get(d.id) as Task | undefined;
      if (!task) {
        const waiting = this.db.prepare("SELECT * FROM team_run_queue WHERE device_id=? AND state='queued' ORDER BY created_at,rowid LIMIT 50").all(d.id) as Task[];
        task = waiting.find(candidate => this.prerequisitesPassed(candidate));
        if (task && this.permitted(task.actor_id, d)) {
          this.db.prepare("UPDATE team_run_queue SET state='claimed',version=version+1,detail=?,updated_at=? WHERE id=?").run('授权电脑已领取，正在核对项目副本。', this.now(), task.id);
          this.event(task, 'claimed', '', null, d.id);
          task = this.task(d.project_id, task.id);
        }
      }
      if (task && !this.permitted(task.actor_id, d)) {
        this.invalidateTasks('id=?', [task.id], '成员的启动权限已失效。', task.actor_id);
        task = undefined;
      }
      return { project: d.project_id, copy: d.copy_id, device: d.id, task: task ?? null };
    });
  }
  report(token: unknown, input: Record<string, unknown>) {
    return this.atomic(() => {
      const d = this.authenticated(token);
      const task = this.task(d.project_id, parseId(input.id));
      if (task.device_id !== d.id || task.copy_id !== d.copy_id || !this.permitted(task.actor_id, d)) throw new TeamError(403, '任务与当前执行授权不匹配。');
      if (input.version !== task.version || terminal.includes(task.state)) throw new TeamError(409, '任务版本已变化。');
      const state = String(input.state);
      if (!states.includes(state) || (state !== task.state && !nextStates[task.state]?.includes(state))) throw new TeamError(409, '无效的任务状态流转。');
      if (task.command && input.ack !== task.command) throw new TeamError(409, '请处理创建者的待办操作后再更新状态。');
      const detail = clean(input.detail, 1600, '状态说明');
      const snapshot = typeof input.snapshot === 'string' && /^[a-f0-9]{40,64}$/.test(input.snapshot) ? input.snapshot : null;
      if (state === 'succeeded' && (task.command !== 'receipt' || !task.receipt || JSON.parse(task.receipt).outcome !== 'passed' || task.snapshot !== snapshot)) {
        throw new TeamError(409, '需提交同一副本版本的本机验收结果。');
      }
      let approval: string | null = null;
      if (state === 'approval') {
        const a = input.approval as { id?: unknown; target?: unknown; member?: unknown } | undefined;
        if (!a) throw new TeamError(400, '缺少审批参数。');
        const parameters = { id: parseId(a.id), action: 'file_delete', target: clean(a.target, 600, '审批目标'), member: clean(a.member, 120, '执行 AI') };
        approval = JSON.stringify({ ...parameters, digest: hash(JSON.stringify([task.project_id, task.id, task.actor_id, d.id, parameters])) });
      }
      const receipt = snapshot === task.snapshot ? task.receipt : null;
      if (state === task.state && !task.command && detail === task.detail && snapshot === task.snapshot && approval === task.approval) return { version: task.version };
      this.db.prepare(`UPDATE team_run_queue SET state=?,detail=?,snapshot=?,receipt=?,approval=?,decision=NULL,
        command=NULL,version=version+1,updated_at=? WHERE id=?`).run(state, detail, snapshot, receipt, approval, this.now(), task.id);
      this.event(task, state, detail, null, d.id);
      return { version: task.version + 1 };
    });
  }
}
