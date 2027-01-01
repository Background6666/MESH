import { createHash, randomBytes, randomUUID, scrypt as derive, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { TeamTasks } from './team-tasks.ts';
import { TeamAi } from './team-ai.ts';

const scrypt = promisify(derive);
const digest = (token: string) => createHash('sha256').update(token).digest('hex');
const randomToken = () => randomBytes(32).toString('base64url');
const tokenPattern = /^[a-z0-9_-]{43}$/i;
const roles = ['viewer', 'contributor', 'reviewer'] as const;
type Role = (typeof roles)[number] | 'owner';
type Account = { id: string; username: string };
type Invite = { projectId: string; username: string; role: Role };
type Auth = Account & { csrf: string };
type Project = { id: string; title: string; ownerId: string; role: Role };
type DiscussionConnector = { id: string; ownerId: string };
const day = 24 * 3600 * 1000;

export class TeamError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const deny = () => new TeamError(404, '找不到此项目或你没有访问权限。');
const ownerOnly = () => new TeamError(403, '只有项目创建者可以执行此操作。');
function text(value: unknown, max: number) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) {
    throw new TeamError(400, '请填写有效内容，最多 ' + max + ' 字。');
  }
  return value.trim();
}

function usernameOf(value: unknown) {
  const name = text(value, 40).toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{2,39}$/.test(name)) {
    throw new TeamError(400, '账号名须为 3 至 40 个英文字母、数字、点、下划线或横线。');
  }
  return name;
}

function inviteRole(value: unknown): Exclude<Role, 'owner'> {
  if (value !== 'viewer' && value !== 'contributor' && value !== 'reviewer') {
    throw new TeamError(400, '请选择查看者、协作者或审阅者。');
  }
  return value;
}

async function passwordKey(password: unknown, salt: string) {
  if (typeof password !== 'string' || password.length < 12 || password.length > 256) {
    throw new TeamError(400, '密码长度须为 12 至 256 字符。');
  }
  return await scrypt(password, salt, 64) as Buffer;
}

export class TeamStore {
  readonly tasks: TeamTasks;
  readonly ai: TeamAi;
  private readonly db: DatabaseSync;
  private readonly now: () => number;

  constructor(path: string, now = Date.now) {
    this.now = now;
    this.db = new DatabaseSync(path);
    const otherTables = this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'team_*' AND name NOT GLOB 'sqlite_*' LIMIT 1").get();
    if (otherTables) {
      this.db.close();
      throw new Error('小组服务器需要单独的 SQLite 数据库。');
    }
    this.db.exec([
      'PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;',
      'CREATE TABLE IF NOT EXISTS team_accounts (id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, salt TEXT NOT NULL, password_hash TEXT NOT NULL) STRICT;',
      'CREATE TABLE IF NOT EXISTS team_sessions (token_hash TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES team_accounts(id), expires_at INTEGER NOT NULL) STRICT;',
      'CREATE TABLE IF NOT EXISTS team_projects (id TEXT PRIMARY KEY, title TEXT NOT NULL, owner_id TEXT NOT NULL REFERENCES team_accounts(id)) STRICT;',
      "CREATE TABLE IF NOT EXISTS team_memberships (project_id TEXT REFERENCES team_projects(id), account_id TEXT REFERENCES team_accounts(id), role TEXT NOT NULL CHECK (role IN ('viewer','contributor','reviewer')), PRIMARY KEY(project_id,account_id)) STRICT;",
      "CREATE TABLE IF NOT EXISTS team_invites (token_hash TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES team_projects(id), username TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('viewer','contributor','reviewer')), expires_at INTEGER NOT NULL, consumed_at INTEGER) STRICT;",
      'CREATE TABLE IF NOT EXISTS team_messages (id INTEGER PRIMARY KEY, project_id TEXT NOT NULL REFERENCES team_projects(id), author_id TEXT NOT NULL REFERENCES team_accounts(id), message TEXT NOT NULL, created_at INTEGER NOT NULL) STRICT;',
      'CREATE TABLE IF NOT EXISTS team_discussion_connectors (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES team_projects(id), owner_id TEXT NOT NULL REFERENCES team_accounts(id), label TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, expires_at INTEGER NOT NULL, revoked_at INTEGER) STRICT;',
      'CREATE TABLE IF NOT EXISTS team_discussion_posts (connector_id TEXT NOT NULL REFERENCES team_discussion_connectors(id), request_id TEXT NOT NULL, message_id INTEGER NOT NULL UNIQUE REFERENCES team_messages(id), PRIMARY KEY(connector_id,request_id)) STRICT;',
      "CREATE TABLE IF NOT EXISTS team_proposals (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES team_projects(id), author_id TEXT NOT NULL REFERENCES team_accounts(id), title TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('proposed','accepted','closed')), decision_note TEXT, decided_by TEXT REFERENCES team_accounts(id), created_at INTEGER NOT NULL) STRICT;",
      'CREATE TABLE IF NOT EXISTS team_audit (id INTEGER PRIMARY KEY, project_id TEXT NOT NULL REFERENCES team_projects(id), actor_id TEXT NOT NULL REFERENCES team_accounts(id), action TEXT NOT NULL, target TEXT NOT NULL, occurred_at INTEGER NOT NULL) STRICT;',
    ].join('\n'));
    this.tasks = new TeamTasks(this.db, (actor, project) => this.access(actor, project), now);
    this.ai = new TeamAi(this.db, this.tasks, (actor, project) => this.access(actor, project),
      (project, actor, action, target) => this.audit(project, actor, action, target), now);
    this.tasks.revocations.push((project, match, reason) => this.ai.cancelFor(project, match, reason));
  }

  close() { this.db.close(); }

  private atomic<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private audit(project: string, actor: string, action: string, target: string) {
    this.db.prepare('INSERT INTO team_audit(project_id,actor_id,action,target,occurred_at) VALUES (?,?,?,?,?)')
      .run(project, actor, action, target, this.now());
  }

  hasAccounts() { return Boolean(this.db.prepare('SELECT 1 FROM team_accounts LIMIT 1').get()); }

  private issue(account: Account) {
    const token = randomToken();
    this.db.prepare('DELETE FROM team_sessions WHERE expires_at<=?').run(this.now());
    this.db.prepare('INSERT INTO team_sessions VALUES (?,?,?)').run(digest(token), account.id, this.now() + 7 * day);
    return { account, token, csrf: digest('csrf:' + token) };
  }

  async register(input: Record<string, unknown>, bootstrap = false) {
    const username = usernameOf(input.username);
    const salt = randomToken();
    const password = (await passwordKey(input.password, salt)).toString('hex');
    return this.atomic(() => {
      const account = { id: randomUUID(), username };
      const invitation = bootstrap && !this.hasAccounts() ? undefined : this.invitation(input.invite, username);
      if (this.db.prepare('SELECT 1 FROM team_accounts WHERE username=?').get(username)) {
        throw new TeamError(409, '该账号已存在，请登录后接受邀请。');
      }
      this.db.prepare('INSERT INTO team_accounts VALUES (?,?,?,?)').run(account.id, username, salt, password);
      if (invitation) this.accept(account.id, input.invite as string, invitation);
      return this.issue(account);
    });
  }

  async login(input: Record<string, unknown>) {
    const username = usernameOf(input.username);
    const row = this.db.prepare('SELECT id, salt, password_hash FROM team_accounts WHERE username=?')
      .get(username) as { id: string; salt: string; password_hash: string } | undefined;
    const supplied = await passwordKey(input.password, row?.salt ?? 'mesh-team-login-fake-salt');
    const matches = timingSafeEqual(supplied, row ? Buffer.from(row.password_hash, 'hex') : Buffer.alloc(64));
    if (!row || !matches) throw new TeamError(401, '账号或密码不正确。');
    return this.issue({ id: row.id, username });
  }

  authenticate(token: string | undefined): Auth | undefined {
    if (!token || !tokenPattern.test(token)) return;
    const row = this.db.prepare([
      'SELECT a.id,a.username FROM team_accounts a JOIN team_sessions s ON s.account_id=a.id',
      'WHERE s.token_hash=? AND s.expires_at>?',
    ].join(' ')).get(digest(token), this.now()) as Account | undefined;
    return row && { ...row, csrf: digest('csrf:' + token) };
  }

  logout(token: string) {
    this.db.prepare('DELETE FROM team_sessions WHERE token_hash=?').run(digest(token));
  }

  list(account: string) {
    return this.db.prepare([
      "SELECT p.id,p.title, CASE WHEN p.owner_id=? THEN 'owner' ELSE m.role END AS role",
      'FROM team_projects p LEFT JOIN team_memberships m ON m.project_id=p.id AND m.account_id=?',
      'WHERE p.owner_id=? OR m.account_id IS NOT NULL ORDER BY p.title,p.id',
    ].join(' ')).all(account, account, account);
  }

  private access(actor: string, projectId: string): Project {
    const project = this.db.prepare([
      "SELECT p.id,p.title,p.owner_id AS ownerId, CASE WHEN p.owner_id=? THEN 'owner' ELSE m.role END AS role",
      'FROM team_projects p LEFT JOIN team_memberships m ON m.project_id=p.id AND m.account_id=?',
      'WHERE p.id=? AND (p.owner_id=? OR m.account_id IS NOT NULL)',
    ].join(' ')).get(actor, actor, projectId, actor) as Project | undefined;
    if (!project) throw deny();
    return project;
  }

  createProject(actor: string, titleValue: unknown) {
    const title = text(titleValue, 120);
    const id = randomUUID();
    return this.atomic(() => {
      this.db.prepare('INSERT INTO team_projects VALUES (?,?,?)').run(id, title, actor);
      this.audit(id, actor, 'project_created', id);
      return { id, title, role: 'owner' };
    });
  }

  detail(actor: string, projectId: string) {
    const { ownerId, ...project } = this.access(actor, projectId);
    const messages = this.discussionMessages(projectId, 100);
    const proposals = this.db.prepare([
      'SELECT p.id,p.title,a.username,p.status,p.decision_note AS decisionNote,p.created_at AS createdAt, d.username AS decidedBy,',
      "EXISTS(SELECT 1 FROM team_ai_shares s WHERE s.project_id=p.project_id AND s.kind='proposal' AND s.target_id=p.id) AS fromAi",
      'FROM team_proposals p JOIN team_accounts a ON a.id=p.author_id LEFT JOIN team_accounts d ON d.id=p.decided_by',
      'WHERE p.project_id=? ORDER BY p.rowid DESC LIMIT 100',
    ].join(' ')).all(projectId);
    const owner = this.db.prepare('SELECT id,username FROM team_accounts WHERE id=?').get(ownerId);
    const members = this.db.prepare([
      'SELECT a.id,a.username,m.role FROM team_memberships m JOIN team_accounts a ON a.id=m.account_id',
      'WHERE m.project_id=? ORDER BY a.username',
    ].join(' ')).all(projectId);
    const audit = project.role === 'owner' ? this.db.prepare([
      'SELECT a.username,e.action,e.target,e.occurred_at AS occurredAt FROM team_audit e',
      'JOIN team_accounts a ON a.id=e.actor_id WHERE e.project_id=? ORDER BY e.id DESC LIMIT 100',
    ].join(' ')).all(projectId) : [];
    return { project, messages, proposals, owner, members, audit };
  }

  invite(actor: string, projectId: string, input: Record<string, unknown>) {
    const username = usernameOf(input.username);
    const role = inviteRole(input.role);
    return this.atomic(() => {
      if (this.access(actor, projectId).role !== 'owner') throw ownerOnly();
      const token = randomToken();
      const expiresAt = this.now() + day;
      this.db.prepare('UPDATE team_invites SET consumed_at=? WHERE project_id=? AND username=? AND consumed_at IS NULL')
        .run(this.now(), projectId, username);
      this.db.prepare('INSERT INTO team_invites VALUES (?,?,?,?,?,NULL)').run(digest(token), projectId, username, role, expiresAt);
      this.audit(projectId, actor, 'member_invited', username);
      return { token, expiresAt };
    });
  }

  private invitation(token: unknown, username: string): Invite {
    if (typeof token !== 'string' || !tokenPattern.test(token)) throw new TeamError(403, '请提供有效的项目邀请。');
    const row = this.db.prepare([
      'SELECT project_id AS projectId,username,role FROM team_invites WHERE token_hash=?',
      'AND username=? AND expires_at>? AND consumed_at IS NULL',
    ].join(' ')).get(digest(token), username, this.now()) as Invite | undefined;
    if (!row) throw new TeamError(403, '邀请无效、已使用或已过期。');
    return row;
  }

  private accept(actor: string, token: string, invitation: Invite) {
    const { projectId, username, role } = invitation;
    this.db.prepare('UPDATE team_invites SET consumed_at=? WHERE token_hash=?').run(this.now(), digest(token));
    this.db.prepare([
      'INSERT INTO team_memberships SELECT ?,?,? WHERE NOT EXISTS(SELECT 1 FROM team_projects WHERE id=? AND owner_id=?)',
      'ON CONFLICT(project_id,account_id) DO NOTHING',
    ].join(' ')).run(projectId, actor, role, projectId, actor);
    this.audit(projectId, actor, 'invite_accepted', username);
    return { projectId };
  }

  redeem(actor: Account, token: unknown) {
    return this.atomic(() => this.accept(actor.id, token as string, this.invitation(token, actor.username)));
  }

  changeMember(actor: string, projectId: string, accountId: string, next: unknown) {
    return this.atomic(() => {
      if (this.access(actor, projectId).role !== 'owner') throw ownerOnly();
      if (actor === accountId) throw new TeamError(400, '不能改变项目创建者的权限。');
      const member = this.db.prepare([
        'SELECT a.username FROM team_memberships m JOIN team_accounts a ON a.id=m.account_id',
        'WHERE m.project_id=? AND m.account_id=?',
      ].join(' ')).get(projectId, accountId);
      if (!member) throw new TeamError(404, '没有此项目成员。');
      if (next === null) {
        this.ai.removeMemberFromRooms(projectId, accountId);
        this.db.prepare('DELETE FROM team_memberships WHERE project_id=? AND account_id=?').run(projectId, accountId);
        this.db.prepare('UPDATE team_invites SET consumed_at=? WHERE project_id=? AND username=? AND consumed_at IS NULL')
          .run(this.now(), projectId, String(member.username));
        this.audit(projectId, actor, 'member_removed', accountId);
      } else {
        const role = inviteRole(next);
        this.db.prepare('UPDATE team_memberships SET role=? WHERE project_id=? AND account_id=?').run(role, projectId, accountId);
        this.audit(projectId, actor, 'member_role_changed', accountId + ':' + role);
      }
      if (next !== 'contributor') this.tasks.membershipChanged(actor, projectId, accountId);
      return { updated: true };
    });
  }

  private insertMessage(actor: string, projectId: string, role: Role, value: unknown, auditAction = 'message_posted') {
    if (role === 'viewer') throw new TeamError(403, '当前角色只能查看小组讨论。');
    const message = text(value, 4000);
    const result = this.db.prepare('INSERT INTO team_messages(project_id,author_id,message,created_at) VALUES (?,?,?,?)')
      .run(projectId, actor, message, this.now());
    const id = Number(result.lastInsertRowid);
    this.audit(projectId, actor, auditAction, String(id));
    return { id };
  }

  message(actor: string, projectId: string, value: unknown) {
    return this.atomic(() => this.insertMessage(actor, projectId, this.access(actor, projectId).role, value));
  }

  private discussionMessages(projectId: string, limit: number, after?: number) {
    const base = [
      "SELECT m.id,COALESCE('AI · ' || c.label,a.username) AS username,m.message,m.created_at AS createdAt,",
      "EXISTS(SELECT 1 FROM team_ai_shares s WHERE s.project_id=m.project_id AND s.kind='message' AND s.target_id=CAST(m.id AS TEXT)) AS fromAi",
      'FROM team_messages m JOIN team_accounts a ON a.id=m.author_id',
      'LEFT JOIN team_discussion_posts p ON p.message_id=m.id',
      'LEFT JOIN team_discussion_connectors c ON c.id=p.connector_id WHERE m.project_id=?',
    ].join(' ');
    return after === undefined
      ? this.db.prepare(base + ' ORDER BY m.id DESC LIMIT ?').all(projectId, limit).reverse()
      : this.db.prepare(base + ' AND m.id>? ORDER BY m.id ASC LIMIT ?').all(projectId, after, limit);
  }

  discussionConnectors(actor: string, projectId: string) {
    if (this.access(actor, projectId).role !== 'owner') throw ownerOnly();
    return this.db.prepare('SELECT id,label,expires_at AS expiresAt,revoked_at AS revokedAt FROM team_discussion_connectors WHERE project_id=? ORDER BY rowid DESC LIMIT 100').all(projectId);
  }

  createDiscussionConnector(actor: string, projectId: string, input: Record<string, unknown>) {
    const label = text(input.label, 48);
    if (!/^[\p{L}\p{N} ._-]+$/u.test(label)) throw new TeamError(400, '连接名称只能包含字母、数字、空格、点、下划线和横线。');
    return this.atomic(() => {
      if (this.access(actor, projectId).role !== 'owner') throw ownerOnly();
      const id = randomUUID();
      const token = randomToken();
      const expiresAt = this.now() + 7 * day;
      this.db.prepare('INSERT INTO team_discussion_connectors VALUES (?,?,?,?,?,?,NULL)')
        .run(id, projectId, actor, label, digest(token), expiresAt);
      this.audit(projectId, actor, 'discussion_connector_created', id);
      return { id, label, token, expiresAt };
    });
  }

  revokeDiscussionConnector(actor: string, projectId: string, id: string) {
    return this.atomic(() => {
      if (this.access(actor, projectId).role !== 'owner') throw ownerOnly();
      const { changes } = this.db.prepare('UPDATE team_discussion_connectors SET revoked_at=? WHERE project_id=? AND id=? AND revoked_at IS NULL')
        .run(this.now(), projectId, id);
      if (!changes) throw new TeamError(404, '找不到有效的讨论连接。');
      this.audit(projectId, actor, 'discussion_connector_revoked', id);
      return { revoked: true };
    });
  }

  private authenticateDiscussion(projectId: string, token: string | undefined) {
    const connector = token && tokenPattern.test(token) ? this.db.prepare([
      'SELECT c.id,c.owner_id AS ownerId FROM team_discussion_connectors c',
      'JOIN team_projects p ON p.id=c.project_id AND p.owner_id=c.owner_id',
      'WHERE c.project_id=? AND c.token_hash=? AND c.revoked_at IS NULL AND c.expires_at>?',
    ].join(' ')).get(projectId, digest(token), this.now()) as DiscussionConnector | undefined : undefined;
    if (!connector) throw new TeamError(403, '讨论连接无效、已撤销或已过期。');
    return connector;
  }

  readDiscussion(projectId: string, token: string | undefined, after?: number) {
    this.authenticateDiscussion(projectId, token);
    const page = this.discussionMessages(projectId, after === undefined ? 25 : 26, after);
    const messages = page.slice(0, 25);
    return { messages, cursor: messages.at(-1)?.id ?? after ?? 0, hasMore: page.length > 25 };
  }

  postDiscussion(projectId: string, token: string | undefined, input: Record<string, unknown>) {
    return this.atomic(() => {
      const connector = this.authenticateDiscussion(projectId, token);
      const requestId = text(input.requestId, 64);
      if (!/^[\w-]{1,64}$/.test(requestId)) throw new TeamError(400, '请求编号无效。');
      const message = text(input.message, 4000);
      const prior = this.db.prepare('SELECT m.id,m.message FROM team_discussion_posts p JOIN team_messages m ON m.id=p.message_id WHERE p.connector_id=? AND p.request_id=?')
        .get(connector.id, requestId);
      if (prior) {
        if (prior.message !== message) throw new TeamError(409, '请求编号已被另一条消息使用。');
        return { id: Number(prior.id) };
      }
      const { id } = this.insertMessage(connector.ownerId, projectId, 'owner', message, 'discussion_connector_message');
      this.db.prepare('INSERT INTO team_discussion_posts VALUES (?,?,?)').run(connector.id, requestId, id);
      return { id };
    });
  }

  private insertProposal(actor: string, projectId: string, role: Role, value: unknown) {
    if (role !== 'owner' && role !== 'contributor') throw new TeamError(403, '当前角色无权提交任务提案。');
    const title = text(value, 4000);
    const id = randomUUID();
    this.db.prepare("INSERT INTO team_proposals VALUES (?,?,?,?,'proposed',NULL,NULL,?)")
      .run(id, projectId, actor, title, this.now());
    this.audit(projectId, actor, 'proposal_created', id);
    return { id, status: 'proposed' };
  }

  propose(actor: string, projectId: string, value: unknown) {
    return this.atomic(() => this.insertProposal(actor, projectId, this.access(actor, projectId).role, value));
  }

  // A member deliberately shares text from one of their own answered private-AI turns, edited as they choose, as a
  // discussion message, a task proposal or an AI Boss request. The private session itself stays private.
  share(actor: string, projectId: string, input: Record<string, unknown>) {
    return this.atomic(() => {
      const { role } = this.access(actor, projectId);
      const { request, kind, turn, existing } = this.ai.shareSource(actor, projectId, input);
      if (existing) return existing;
      const body = text(input.text, 4000);
      const target = kind === 'message' ? String(this.insertMessage(actor, projectId, role, body).id)
        : kind === 'proposal' ? this.insertProposal(actor, projectId, role, body).id
          : this.ai.addItem(actor, projectId, role, body, 'chat', turn!.id, request).id;
      this.ai.recordShare(actor, projectId, request, turn!, kind, target);
      return { kind, id: target };
    });
  }

  decide(actor: string, projectId: string, proposalId: string, input: Record<string, unknown>) {
    return this.atomic(() => {
      const { role } = this.access(actor, projectId);
      if (role !== 'owner' && role !== 'reviewer') throw new TeamError(403, '当前角色无权审阅任务提案。');
      const next = input.status;
      if (next !== 'accepted' && next !== 'closed') throw new TeamError(400, '请选择接受或关闭提案。');
      const note = text(input.note, 2000);
      const row = this.db.prepare('SELECT status FROM team_proposals WHERE project_id=? AND id=?').get(projectId, proposalId);
      if (!row) throw new TeamError(404, '找不到此项目的任务提案。');
      if (row.status !== 'proposed') throw new TeamError(409, '这个提案已处理。');
      this.db.prepare('UPDATE team_proposals SET status=?,decision_note=?,decided_by=? WHERE id=? AND project_id=?')
        .run(next, note, actor, proposalId, projectId);
      this.audit(projectId, actor, 'proposal_' + next, proposalId);
      return { id: proposalId, status: next };
    });
  }
}
