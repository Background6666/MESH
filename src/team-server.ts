import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { TeamError, TeamStore } from './team-store.ts';

const sessionCookie = '__Host-mesh-team';
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const noAuth = () => new TeamError(401, '请先登录 MESH 小组服务器。');

function cookieOf(req: IncomingMessage) {
  return req.headers.cookie?.split(';').map(value => value.trim())
    .find(value => value.startsWith(sessionCookie + '='))?.slice(sessionCookie.length + 1);
}

function secureEqual(given: unknown, expected: string | undefined) {
  return typeof given === 'string' && expected !== undefined && Buffer.byteLength(given) === Buffer.byteLength(expected)
    && timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

function json(res: ServerResponse, result: unknown, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(result));
}

async function body(req: IncomingMessage, limit = 16_384): Promise<Record<string, unknown>> {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw new TeamError(415, '请提交 JSON 数据。');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const part of req.iterator({ destroyOnReturn: false })) {
    size += part.length;
    if (size > limit) throw new TeamError(413, '提交内容过长。');
    chunks.push(part);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch {
    throw new TeamError(400, '请求不是有效的 JSON 对象。');
  }
}

const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/team.js', ['team.js', 'application/javascript; charset=utf-8']],
  ['/team.css', ['team.css', 'text/css; charset=utf-8']],
]);

export function createTeamServer(store: TeamStore, config: { origin: string; setupCode?: string; now?: () => number }) {
  const now = config.now ?? Date.now;
  const publicOrigin = new URL(config.origin);
  if (publicOrigin.protocol !== 'https:' || publicOrigin.origin !== config.origin) {
    throw new Error('MESH_TEAM_ORIGIN 必须是无路径的 HTTPS 来源。');
  }
  if (config.setupCode !== undefined && !/^[A-Za-z0-9_-]{32,128}$/.test(config.setupCode)) {
    throw new Error('MESH_TEAM_SETUP_CODE 须为 32 至 128 个随机字母、数字、下划线或横线。');
  }
  // Attempts are counted per username only. A shared counter would let anyone lock every member out by sending
  // junk logins. In-flight attempts count too, so parallel guesses cannot slip past; a successful sign-in clears its name.
  let loginWindow = 0;
  const perUsername = new Map<string, number>();
  function limitAuth(input: Record<string, unknown>) {
    const window = Math.floor(now() / 60_000);
    if (window !== loginWindow) {
      loginWindow = window;
      perUsername.clear();
    }
    const name = typeof input.username === 'string' ? input.username.trim().toLowerCase().slice(0, 40) : '';
    const attempts = (perUsername.get(name) ?? 0) + 1;
    if (attempts > 8) throw new TeamError(429, '尝试次数过多，请稍后再试。');
    perUsername.set(name, attempts);
    return () => { if (loginWindow === window) perUsername.delete(name); };
  }

  const sessionHeaders = (res: ServerResponse, token: string, maxAge: number) => {
    res.setHeader('Set-Cookie', sessionCookie + '=' + token + '; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=' + maxAge);
  };

  return createServer({ requestTimeout: 15000, headersTimeout: 10000 }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'");
    try {
      if (req.headers.host !== publicOrigin.host) throw new TeamError(400, '请求主机无效。');
      const url = new URL(req.url || '/', config.origin);
      if (url.origin !== config.origin || !req.url?.startsWith('/')) throw new TeamError(400, '请求地址无效。');
      const path = url.pathname;
      const isPost = req.method === 'POST';
      if (!isPost && req.method !== 'GET') throw new TeamError(405, '不支持此请求方法。');
      if (isPost && path.startsWith('/team-api/runner/')) {
        if (req.headers.origin || req.headers.cookie) throw new TeamError(403, '执行电脑接口需要独立凭证。');
        // A model answer (up to 16,000 characters of mostly multi-byte text) must fit in one turn report.
        const input = await body(req, 65_536);
        const deviceToken = req.headers.authorization?.match(/^Bearer ([\w-]{43})$/)?.[1];
        if (path === '/team-api/runner/enroll') return json(res, store.tasks.enroll(input));
        if (path === '/team-api/runner/poll') {
          store.ai.updateAgentRoster(deviceToken, input.agents);
          const lease = store.tasks.poll(deviceToken);
          return json(res, { ...lease, turn: store.ai.claimTurn(deviceToken) });
        }
        if (path === '/team-api/runner/report') return json(res, store.tasks.report(deviceToken, input));
        if (path === '/team-api/runner/turn') return json(res, store.ai.reportTurn(deviceToken, input));
        throw new TeamError(404, '未知的执行电脑操作。');
      }
      const discussionProject = /^\/team-api\/discussion\/([^/]+)$/.exec(path)?.[1];
      if (discussionProject && uuid.test(discussionProject)) {
        if (req.headers.origin || req.headers.cookie) throw new TeamError(403, '讨论接口需要独立凭证。');
        const token = req.headers.authorization?.match(/^Bearer ([\w-]{43})$/)?.[1];
        if (isPost) return json(res, store.postDiscussion(discussionProject, token, await body(req, 32_768)), 201);
        const raw = url.searchParams.get('after');
        const after = raw === null ? undefined : Number(raw);
        if (raw !== null && (!/^\d{1,16}$/.test(raw) || !Number.isSafeInteger(after))) throw new TeamError(400, '消息游标无效。');
        return json(res, store.readDiscussion(discussionProject, token, after));
      }
      if (isPost && req.headers.origin !== config.origin) throw new TeamError(403, '请求来源未经授权。');

      if (req.method === 'GET') {
        if (path === '/favicon.ico') return res.writeHead(204).end();
        const asset = assets.get(path);
        if (asset) {
          const [file, mime] = asset;
          const content = await readFile(new URL('../team-web/' + file, import.meta.url));
          res.writeHead(200, { 'Content-Type': mime });
          return res.end(content);
        }
      }
      if (!path.startsWith('/team-api/')) throw new TeamError(404, '找不到此页面。');

      const token = cookieOf(req);
      if (isPost && (path === '/team-api/register' || path === '/team-api/login')) {
        const input = await body(req);
        const succeeded = limitAuth(input);
        const setup = secureEqual(input.setupCode, config.setupCode);
        const result = path.endsWith('/register')
          ? await store.register(input, setup)
          : await store.login(input);
        succeeded();
        if (token && store.authenticate(token)) store.logout(token);
        sessionHeaders(res, result.token, 7 * 86400);
        return json(res, { account: result.account, csrf: result.csrf });
      }
      const input = isPost ? await body(req) : {};
      const actor = store.authenticate(token);
      if (!isPost && path === '/team-api/session') {
        return json(res, { account: actor ? { id: actor.id, username: actor.username } : null,
          csrf: actor?.csrf ?? null, setupRequired: !store.hasAccounts() });
      }
      if (!actor) throw noAuth();
      if (isPost && !secureEqual(req.headers['x-mesh-team-csrf'], actor.csrf)) {
        throw new TeamError(403, '会话校验失败，请刷新页面后重试。');
      }
      if (isPost && path === '/team-api/logout') {
        store.logout(token!);
        sessionHeaders(res, '', 0);
        return json(res, { signedOut: true });
      }
      if (isPost && path === '/team-api/invites/accept') {
        return json(res, store.redeem(actor, input.invite));
      }
      if (path === '/team-api/projects') {
        return isPost ? json(res, store.createProject(actor.id, input.title), 201) : json(res, store.list(actor.id));
      }
      const [prefix, root, projectId, action, target, ...extra] = path.slice(1).split('/');
      if (prefix === 'team-api' && root === 'projects' && uuid.test(projectId) && !extra.length) {
        if (!isPost && action === undefined) return json(res, store.detail(actor.id, projectId));
        if (!isPost && action === 'discussion-connectors' && target === undefined) return json(res, store.discussionConnectors(actor.id, projectId));
        if (!isPost && action === 'tasks' && target === undefined) {
          // Without a cursor the client gets the newest events; with one, everything after it.
          const raw = url.searchParams.get('cursor');
          const cursor = raw === null ? 'latest' : Number(raw);
          if (cursor !== 'latest' && (!/^\d{1,15}$/.test(raw!) || !Number.isSafeInteger(cursor))) throw new TeamError(400, '事件游标无效。');
          return json(res, store.tasks.overview(actor.id, projectId, cursor));
        }
        if (!isPost && action === 'ai' && target === undefined) return json(res, store.ai.view(actor.id, projectId));
        if (!isPost && action === 'ai' && uuid.test(target)) return json(res, store.ai.session(actor.id, projectId, target));
        if (isPost && target === undefined) {
          if (action === 'ai') return json(res, store.ai.createSession(actor.id, projectId, input), 201);
          if (action === 'shares') return json(res, store.share(actor.id, projectId, input), 201);
          if (action === 'boss') return json(res, store.ai.configureBoss(actor.id, projectId, input.enabled));
          if (action === 'boss-items') return json(res, store.ai.submit(actor.id, projectId, input), 201);
          if (action === 'boss-rounds') return json(res, store.ai.requestRound(actor.id, projectId, input), 202);
          if (action === 'devices') return json(res, store.tasks.bind(actor.id, projectId, input), 201);
          if (action === 'tasks') return json(res, store.tasks.enqueue(actor.id, projectId, input), 202);
          if (action === 'invite') return json(res, store.invite(actor.id, projectId, input), 201);
          if (action === 'messages') return json(res, store.message(actor.id, projectId, input.message), 201);
          if (action === 'discussion-connectors') return json(res, store.createDiscussionConnector(actor.id, projectId, input), 201);
          if (action === 'proposals') return json(res, store.propose(actor.id, projectId, input.title), 201);
        }
        if (isPost && uuid.test(target)) {
          if (action === 'ai') return json(res, store.ai.send(actor.id, projectId, target, input), 202);
          if (action === 'boss-items') return json(res, store.ai.itemAction(actor.id, projectId, target, input));
          if (action === 'boss-rounds') return json(res, store.ai.decide(actor.id, projectId, target, input));
          if (action === 'devices') return json(res, store.tasks.revoke(actor.id, projectId, target));
          if (action === 'grants') return json(res, store.tasks.grant(actor.id, projectId, target, input.enabled));
          if (action === 'tasks') return json(res, store.tasks.control(actor.id, projectId, target, input));
          if (action === 'members') return json(res, store.changeMember(actor.id, projectId, target, input.role));
          if (action === 'discussion-connectors') return json(res, store.revokeDiscussionConnector(actor.id, projectId, target));
          if (action === 'proposals') return json(res, store.decide(actor.id, projectId, target, input));
        }
      }
      throw new TeamError(404, '找不到此小组操作。');
    } catch (error) {
      if (error instanceof TeamError) return json(res, { error: error.message }, error.status);
      console.error('MESH team request failed', error instanceof Error ? error.name : 'UnknownError');
      return json(res, { error: '小组服务器暂时无法处理此请求。' }, 500);
    }
  });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const db = process.env.MESH_TEAM_DB;
  const port = Number(process.env.MESH_TEAM_PORT);
  if (!db || !Number.isInteger(port) || port < 1024 || port > 65535 || !process.env.MESH_TEAM_ORIGIN) {
    throw new Error('请先配置独立的 MESH_TEAM_DB、MESH_TEAM_PORT 和 MESH_TEAM_ORIGIN。');
  }
  const store = new TeamStore(db);
  const server = createTeamServer(store, { origin: process.env.MESH_TEAM_ORIGIN, setupCode: process.env.MESH_TEAM_SETUP_CODE });
  server.listen(port, '127.0.0.1', () => console.log('MESH 小组服务已在本机端口 ' + port + ' 启动。'));
}
