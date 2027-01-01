import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { changeSecret } from './accounts.ts';
import { StudioError } from './types.ts';
import type { Studio } from './studio.ts';

const scope = 'https://www.googleapis.com/auth/gmail.readonly';
const gmail = 'https://gmail.googleapis.com/gmail/v1/users/me/';
const tokenEndpoint = 'https://oauth2.googleapis.com/token';
const emailId = /^[0-9a-f]{8,40}$/i;
const accountId = /^[a-f0-9]{24}$/;
const week = 7 * 24 * 60 * 60 * 1000;

export type GoogleApplicationClient = { id: string; secret: string };
type Client = GoogleApplicationClient;
type Credential = Client & { refreshToken: string };
type Account = {
  id: string; email: string; credential: string; label_id: string | null; label_name: string | null;
  project_id: string | null; make_todo: number; synced_at: number | null; issue: string | null; needs_auth: number;
};
type Transport = typeof fetch;
type Pending = { client: Client; verifier: string; state: string; until: number; expectedEmail?: string; replaceClient: boolean };
type Authorization = { attemptId: string; status: 'waiting' | 'connected' | 'failed'; until: number; error?: string };
type Label = { id: string; name: string; type?: string };
type Mail = { id: string; threadId: string; internalDate: string; labelIds?: string[]; snippet?: string; payload?: Mime };
type Mime = { mimeType?: string; filename?: string; headers?: { name: string; value: string }[];
  body?: { data?: string }; parts?: Mime[] };
type Access = { token: string; until: number; credential: string };

function failure(code: string, message: string): never { throw new StudioError(code, message); }

function oauthClient(value?: unknown): Client {
  const installed = (value as { installed?: { client_id?: unknown; client_secret?: unknown } } | undefined)?.installed;
  const id = value === undefined ? process.env.AI_STUDIO_GOOGLE_CLIENT_ID : installed?.client_id;
  const secret = value === undefined ? process.env.AI_STUDIO_GOOGLE_CLIENT_SECRET : installed?.client_secret;
  if (typeof id !== 'string' || !/^[a-z0-9._-]{5,180}\.apps\.googleusercontent\.com$/i.test(id)
    || typeof secret !== 'string' || !/^[a-z0-9_-]{5,200}$/i.test(secret)) {
    failure('GMAIL_CLIENT_REQUIRED', '需要 Google Cloud 的桌面应用 OAuth 凭据 JSON。');
  }
  return { id, secret };
}

function installedOAuthClient() {
  try { return oauthClient(); } catch {}
  try {
    const config = readFileSync(new URL('../gmail-oauth-client.json', import.meta.url), 'utf8');
    return oauthClient(JSON.parse(config.replace(/^\uFEFF/, '')));
  } catch { return undefined; }
}

function safeState(received: string, expected: string) {
  return received.length === expected.length && Buffer.byteLength(received) === expected.length
    && timingSafeEqual(Buffer.from(received), Buffer.from(expected));
}

function messageHeader(mail: Mail, key: string) {
  return mail.payload?.headers?.find(header => header.name.toLowerCase() === key)?.value?.slice(0, 500) ?? '';
}

function plainText(part: Mime | undefined): string {
  if (!part || part.filename) return '';
  if (part.mimeType === 'text/plain' && typeof part.body?.data === 'string') {
    return Buffer.from(part.body.data.slice(0, 64_000), 'base64url').toString('utf8').slice(0, 12_000);
  }
  if (!part.mimeType?.startsWith('multipart/')) return '';
  for (const item of part.parts ?? []) {
    const result = plainText(item);
    if (result) return result;
  }
  return '';
}

export class GmailInbox {
  private readonly studio: Studio;
  private readonly origin: string;
  private readonly request: Transport;
  private readonly seal: typeof changeSecret;
  private readonly access = new Map<string, Access>();
  private readonly running = new Map<string, Promise<void>>();
  private readonly lifetime = new AbortController();
  private pending?: Pending;
  private authorization?: Authorization;
  private loginRevision = 0;
  private timer?: ReturnType<typeof setInterval>;

  constructor(studio: Studio, origin: string, request: Transport = fetch, seal = changeSecret) {
    this.studio = studio;
    this.origin = origin;
    this.request = request;
    this.seal = seal;
    this.db.exec([
      'CREATE TABLE IF NOT EXISTS studio_gmail_accounts (id TEXT PRIMARY KEY, email TEXT NOT NULL, credential TEXT NOT NULL,',
      'label_id TEXT, label_name TEXT, project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,',
      'make_todo INTEGER NOT NULL DEFAULT 0, synced_at INTEGER, issue TEXT, needs_auth INTEGER NOT NULL DEFAULT 0) STRICT;',
      'CREATE TABLE IF NOT EXISTS studio_gmail_letters (account_id TEXT NOT NULL REFERENCES studio_gmail_accounts(id) ON DELETE CASCADE,',
      'id TEXT NOT NULL, thread_id TEXT NOT NULL, sender TEXT NOT NULL, subject TEXT NOT NULL, received_at INTEGER NOT NULL,',
      'unread INTEGER NOT NULL DEFAULT 1, todo INTEGER NOT NULL, project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,',
      'PRIMARY KEY (account_id, id)) STRICT;',
      'CREATE INDEX IF NOT EXISTS studio_gmail_letters_received ON studio_gmail_letters(received_at DESC);',
      'CREATE TABLE IF NOT EXISTS studio_gmail_app (slot INTEGER PRIMARY KEY CHECK(slot=1), credential TEXT NOT NULL) STRICT;',
    ].join('\n'));
  }

  private get db() { return this.studio.store.db; }
  private savedClient() {
    return this.db.prepare('SELECT credential FROM studio_gmail_app WHERE slot=1').get()?.credential as string | undefined;
  }
  async applicationClient() {
    const installed = installedOAuthClient();
    if (installed) return installed;
    const saved = this.savedClient();
    if (!saved) return oauthClient();
    const cached = JSON.parse(await this.seal(saved, true)) as Client;
    return oauthClient({ installed: { client_id: cached.id, client_secret: cached.secret } });
  }
  private accounts() { return this.db.prepare('SELECT * FROM studio_gmail_accounts').all() as unknown as Account[]; }
  private find(id: string) {
    return this.db.prepare('SELECT * FROM studio_gmail_accounts WHERE id=?').get(id) as Account | undefined;
  }
  private account(value: unknown) {
    const row = typeof value === 'string' && accountId.test(value) ? this.find(value) : undefined;
    if (!row) failure('GMAIL_ACCOUNT_NOT_FOUND', '找不到这个 Gmail 连接。');
    return row;
  }

  start() {
    if (this.timer) return;
    const tick = () => {
      for (const row of this.accounts()) {
        if (row.label_id && !row.needs_auth) void this.sync(row).catch(() => {});
      }
    };
    this.timer = setInterval(tick, 60_000);
    this.timer.unref();
    tick();
  }

  close() {
    this.lifetime.abort();
    clearInterval(this.timer);
    this.pending = undefined;
    this.authorization = undefined;
    this.access.clear();
  }

  overview() {
    const auth = this.authorization;
    const authorization = auth?.status === 'waiting' && auth.until < Date.now()
      ? { ...auth, status: 'failed', error: 'Gmail 授权已过期，请重新发起。' } : auth;
    return {
      configuredClient: Boolean(installedOAuthClient() || this.savedClient()),
      authorization,
      accounts: this.accounts().map(row => ({
        id: row.id, email: row.email, labelId: row.label_id, labelName: row.label_name,
        projectId: row.project_id, makeTodo: Boolean(row.make_todo), lastSyncAt: row.synced_at,
        status: row.needs_auth ? 'reauth' : row.issue ? 'error' : row.label_id ? (row.synced_at ? 'active' : 'waiting') : 'idle',
        issue: row.issue,
      })),
      projects: this.studio.projects().filter(project => !project.archived).map(project => ({ id: project.id, name: project.name })),
      unread: this.unread(),
      letters: this.db.prepare([
        'SELECT account_id AS accountId, id, sender, subject, received_at AS receivedAt, unread, todo, project_id AS projectId',
        'FROM studio_gmail_letters ORDER BY received_at DESC, id DESC LIMIT 100',
      ].join(' ')).all(),
    };
  }

  unread() {
    return Number(this.db.prepare('SELECT count(*) AS total FROM studio_gmail_letters WHERE unread=1').get()?.total ?? 0);
  }

  async begin(input: Record<string, unknown>) {
    const existing = input.accountId === undefined ? undefined : this.account(input.accountId);
    const revision = ++this.loginRevision;
    this.pending = undefined;
    this.authorization = undefined;
    const client = input.client !== undefined ? oauthClient(input.client)
      : existing ? JSON.parse(await this.seal(existing.credential, true)) as Client
        : await this.applicationClient();
    if (revision !== this.loginRevision) failure('GMAIL_AUTH', '已有更新的 Gmail 登录请求。');
    const verifier = randomBytes(32).toString('base64url');
    const state = randomBytes(32).toString('base64url');
    const attemptId = randomBytes(18).toString('base64url');
    const until = Date.now() + 600_000;
    this.pending = {
      client, verifier, state, until,
      expectedEmail: existing?.email, replaceClient: input.client !== undefined,
    };
    this.authorization = { attemptId, status: 'waiting', until };
    const params = new URLSearchParams({
      client_id: client.id, redirect_uri: this.origin + '/gmail/callback', response_type: 'code', scope,
      access_type: 'offline', prompt: 'consent select_account', state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
    });
    if (existing) params.set('login_hint', existing.email);
    return { attemptId, url: 'https://accounts.google.com/o/oauth2/v2/auth?' + params };
  }

  async finish(params: URLSearchParams) {
    const flow = this.pending;
    if (!flow || flow.until < Date.now() || !safeState(params.get('state') ?? '', flow.state)) {
      failure('GMAIL_AUTH_STATE', 'Gmail 授权已过期，请重新发起。');
    }
    const revision = this.loginRevision;
    this.pending = undefined;
    try {
      await this.completeAuthorization(params, flow, revision);
      if (this.authorization && revision === this.loginRevision) this.authorization.status = 'connected';
    } catch (error) {
      if (this.authorization && revision === this.loginRevision) {
        this.authorization.status = 'failed';
        this.authorization.error = error instanceof StudioError ? error.message : '无法完成 Gmail 授权，请重试。';
      }
      throw error;
    }
  }

  private async completeAuthorization(params: URLSearchParams, flow: Pending, revision: number) {
    const code = params.get('code');
    if (!code || params.has('error')) failure('GMAIL_AUTH', 'Google 未完成 Gmail 授权。');
    const tokens = await this.exchange(flow.client, {
      grant_type: 'authorization_code', code, code_verifier: flow.verifier, redirect_uri: this.origin + '/gmail/callback',
    });
    const refreshToken = tokens.refresh_token;
    if (typeof refreshToken !== 'string' || !refreshToken) failure('GMAIL_AUTH', 'Google 未返回可后台收信的授权，请重新同意。');
    const profile = await this.get<{ emailAddress?: string }>('profile', tokens.access_token);
    const email = profile.emailAddress?.trim().toLowerCase();
    if (!email || !/^[^\s@]+@[^\s@]+$/.test(email) || email.length > 254) failure('GMAIL_AUTH', 'Google 未返回账号邮箱。');
    if (flow.expectedEmail && email !== flow.expectedEmail) failure('GMAIL_AUTH', '请选择原来的 Gmail 账号。');
    const id = createHash('sha256').update(email).digest('hex').slice(0, 24);
    const credential = await this.seal(JSON.stringify({ id: flow.client.id, secret: flow.client.secret, refreshToken }));
    const appCredential = await this.seal(JSON.stringify({ id: flow.client.id, secret: flow.client.secret }));
    if (revision !== this.loginRevision || this.lifetime.signal.aborted) failure('GMAIL_AUTH', 'Gmail 登录已取消。');
    if (!this.find(id) && this.accounts().length >= 8) failure('GMAIL_AUTH', '最多连接 8 个 Gmail 账号。');
    this.studio.store.atomic(() => {
      this.db.prepare([
        'INSERT INTO studio_gmail_accounts(id,email,credential) VALUES(?,?,?)',
        'ON CONFLICT(id) DO UPDATE SET credential=excluded.credential, issue=NULL, needs_auth=0',
      ].join(' ')).run(id, email, credential);
      this.db.prepare(flow.replaceClient
        ? 'INSERT INTO studio_gmail_app(slot,credential) VALUES(1,?) ON CONFLICT(slot) DO UPDATE SET credential=excluded.credential'
        : 'INSERT OR IGNORE INTO studio_gmail_app(slot,credential) VALUES(1,?)').run(appCredential);
    });
    this.rememberAccess(id, credential, tokens);
  }

  private signal() { return AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(15_000)]); }

  private async exchange(client: Client, params: Record<string, string>) {
    const response = await this.request(tokenEndpoint, {
      method: 'POST', redirect: 'error', signal: this.signal(),
      body: new URLSearchParams({ client_id: client.id, client_secret: client.secret, ...params }),
    });
    if (!response.ok) {
      if (response.status === 400 || response.status === 401) failure('GMAIL_REAUTH', 'Google 授权无效或已过期，请重新授权。');
      failure('GMAIL_NETWORK', 'Google 授权服务暂时不可用。');
    }
    const result = await response.json() as { access_token: string; refresh_token?: string; expires_in?: number; scope?: string };
    if (typeof result.access_token !== 'string' || !result.access_token || (result.scope && !result.scope.split(/\s+/).includes(scope))) {
      failure('GMAIL_REAUTH', 'Google 未授予 Gmail 只读权限，请重新授权。');
    }
    return result;
  }

  private rememberAccess(id: string, credential: string, result: { access_token: string; expires_in?: number }) {
    const until = Date.now() + Math.max(0, Math.min(3600, Number(result.expires_in) || 0) - 90) * 1000;
    this.access.set(id, { token: result.access_token, until, credential });
    return result.access_token;
  }

  private async bearer(row: Account) {
    if (row.needs_auth) failure('GMAIL_REAUTH', '请重新授权 Gmail。');
    const known = this.access.get(row.id);
    if (known?.credential === row.credential && known.until > Date.now()) return known.token;
    const cred = JSON.parse(await this.seal(row.credential, true)) as Credential;
    const tokens = await this.exchange(cred, { grant_type: 'refresh_token', refresh_token: cred.refreshToken });
    if (this.lifetime.signal.aborted || this.find(row.id)?.credential !== row.credential) failure('GMAIL_CHANGED', 'Gmail 连接已变更。');
    return this.rememberAccess(row.id, row.credential, tokens);
  }

  private async get<T>(path: string, bearer: string): Promise<T> {
    const response = await this.request(gmail + path, {
      headers: { Authorization: 'Bearer ' + bearer }, redirect: 'error', signal: this.signal(),
    });
    if (response.status === 401) failure('GMAIL_REAUTH', 'Gmail 授权已过期，请重新授权。');
    if (response.status === 404) failure('GMAIL_NOT_FOUND', 'Gmail 标签或邮件已不存在。');
    if (!response.ok) failure('GMAIL_API', 'Gmail 同步暂时失败（HTTP ' + response.status + '）。');
    return await response.json() as T;
  }

  async labels(input: Record<string, unknown>) {
    const row = this.account(input.accountId);
    try {
      const data = await this.get<{ labels?: Label[] }>('labels', await this.bearer(row));
      return (data.labels ?? []).filter(label => label.type === 'user' && /^Label_[0-9]+$/.test(label.id))
        .map(label => ({ id: label.id, name: label.name }));
    } catch (error) {
      this.recordIssue(row, error);
      throw error;
    }
  }

  async watch(input: Record<string, unknown>) {
    const row = this.account(input.accountId);
    const label = input.labelId === null ? null : (await this.labels(input)).find(item => item.id === input.labelId);
    if (label === undefined) failure('GMAIL_LABEL', '请选择已存在的 Gmail 自定义标签。');
    if (this.find(row.id)?.credential !== row.credential) failure('GMAIL_CHANGED', 'Gmail 连接已变更。');
    const projectId = input.projectId ? this.studio.project(String(input.projectId)).id : null;
    this.studio.store.atomic(() => {
      if (row.label_id !== (label?.id ?? null)) this.db.prepare('DELETE FROM studio_gmail_letters WHERE account_id=?').run(row.id);
      this.db.prepare([
        'UPDATE studio_gmail_accounts SET label_id=?, label_name=?, project_id=?, make_todo=?, issue=NULL,',
        'synced_at=CASE WHEN label_id IS ? THEN synced_at ELSE NULL END WHERE id=?',
      ].join(' ')).run(label?.id ?? null, label?.name ?? null, projectId, input.makeTodo === true ? 1 : 0, label?.id ?? null, row.id);
    });
    if (label) {
      await this.running.get(row.id);
      await this.sync(this.account(row.id));
    }
    return this.overview();
  }

  disconnect(input: Record<string, unknown>) {
    const row = this.account(input.accountId);
    this.loginRevision++;
    this.pending = undefined;
    this.authorization = undefined;
    this.access.delete(row.id);
    this.db.prepare('DELETE FROM studio_gmail_accounts WHERE id=?').run(row.id);
    return this.overview();
  }

  async check(input: Record<string, unknown>) {
    const row = this.account(input.accountId);
    if (row.label_id) await this.sync(row);
    else await this.labels(input);
    return this.overview();
  }

  done(input: Record<string, unknown>) {
    const row = this.account(input.accountId);
    const id = typeof input.id === 'string' && emailId.test(input.id) ? input.id : '';
    this.db.prepare('UPDATE studio_gmail_letters SET unread=0, todo=CASE WHEN ? THEN 0 ELSE todo END WHERE account_id=? AND id=?')
      .run(input.complete === true ? 1 : 0, row.id, id);
    return this.overview();
  }

  async read(input: Record<string, unknown>) {
    const row = this.account(input.accountId);
    const id = typeof input.id === 'string' && emailId.test(input.id) ? input.id : '';
    if (!row.label_id || !this.db.prepare('SELECT id FROM studio_gmail_letters WHERE account_id=? AND id=?').get(row.id, id)) {
      failure('GMAIL_NOT_FOUND', '找不到已同步的邮件。');
    }
    try {
      const mail = await this.get<Mail>('messages/' + id + '?format=full', await this.bearer(row));
      if (!mail.labelIds?.includes(row.label_id) || !this.sameWatch(row)) failure('GMAIL_CHANGED', '该邮件已离开监控范围。');
      this.done(input);
      const link = new URL('https://mail.google.com/mail/');
      link.searchParams.set('authuser', row.email);
      link.hash = '/all/' + (emailId.test(mail.threadId) ? mail.threadId : id);
      return { body: plainText(mail.payload) || String(mail.snippet ?? '').slice(0, 500), url: link.href };
    } catch (error) {
      if (!(error instanceof StudioError) || !['GMAIL_NOT_FOUND', 'GMAIL_CHANGED'].includes(error.code)) this.recordIssue(row, error);
      throw error;
    }
  }

  private sameWatch(row: Account) {
    if (this.lifetime.signal.aborted) return false;
    const fresh = this.find(row.id);
    return !!fresh && fresh.credential === row.credential && fresh.label_id === row.label_id
      && fresh.make_todo === row.make_todo && fresh.project_id === row.project_id;
  }

  private recordIssue(row: Account, error: unknown) {
    if (!this.sameWatch(row)) return;
    const issue = error instanceof StudioError ? error.message : '连接 Gmail 失败，将在下次检查重试。';
    const expired = error instanceof StudioError && error.code === 'GMAIL_REAUTH';
    this.db.prepare('UPDATE studio_gmail_accounts SET issue=?,needs_auth=? WHERE id=?').run(issue, expired ? 1 : 0, row.id);
    if (expired) this.access.delete(row.id);
  }

  private sync(row: Account) {
    const existing = this.running.get(row.id);
    if (existing) return existing;
    const operation = this.scan(row).catch(error => this.recordIssue(row, error)).finally(() => this.running.delete(row.id));
    this.running.set(row.id, operation);
    return operation;
  }

  private async scan(row: Account) {
    if (!row.label_id || !this.sameWatch(row)) return;
    const started = Date.now();
    const since = Math.floor(Math.min(row.synced_at ?? started, started - week) / 1000) - 1;
    const bearer = await this.bearer(row);
    const query = new URLSearchParams({ labelIds: row.label_id, maxResults: '100', q: 'after:' + since + ' -in:sent' });
    const seen = this.db.prepare('SELECT 1 FROM studio_gmail_letters WHERE account_id=? AND id=?');
    const add = this.db.prepare([
      'INSERT OR IGNORE INTO studio_gmail_letters(account_id,id,thread_id,sender,subject,received_at,todo,project_id)',
      'VALUES(?,?,?,?,?,?,?,?)',
    ].join(' '));
    const metadata = '?format=metadata&metadataHeaders=From&metadataHeaders=Subject';
    for (let index = 0; index < 30; index++) {
      const { messages, nextPageToken } = await this.get<{ messages?: { id: string }[]; nextPageToken?: string }>('messages?' + query, bearer);
      for (const item of messages ?? []) {
        if (!this.sameWatch(row)) return;
        if (!emailId.test(item.id) || seen.get(row.id, item.id)) continue;
        const mail = await this.get<Mail>('messages/' + item.id + metadata, bearer)
          .catch(error => { if (!(error instanceof StudioError) || error.code !== 'GMAIL_NOT_FOUND') throw error; });
        if (!this.sameWatch(row)) return;
        if (!mail?.labelIds?.includes(row.label_id) || mail.labelIds.some(id => ['SENT', 'DRAFT', 'TRASH', 'SPAM'].includes(id))) continue;
        add.run(row.id, item.id, emailId.test(mail.threadId) ? mail.threadId : item.id,
          messageHeader(mail, 'from'), messageHeader(mail, 'subject'), Number(mail.internalDate) || started, row.make_todo, row.project_id);
      }
      if (!this.sameWatch(row)) return;
      if (!nextPageToken) {
        this.db.prepare('UPDATE studio_gmail_accounts SET synced_at=?,issue=NULL,needs_auth=0 WHERE id=?').run(started, row.id);
        return;
      }
      query.set('pageToken', nextPageToken);
    }
    failure('GMAIL_SYNC_LIMIT', '待同步邮件过多，请给接单回复单独使用一个 Gmail 标签。');
  }
}
