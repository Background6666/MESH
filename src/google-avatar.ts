import { createHash, randomBytes } from 'node:crypto';
import { StudioError } from './types.ts';
import type { GoogleApplicationClient } from './gmail-inbox.ts';

type AvatarStatus = { accountId: string; expires: number; status: 'waiting' | 'connected' | 'failed'; error?: string };
type AvatarFlow = { attemptId: string; verifier: string; client: GoogleApplicationClient };
type AvatarProfile = { accountId: string; name?: string; avatar: string | null; email?: string };
const pending = new Map<string, AvatarFlow>();
const statuses = new Map<string, AvatarStatus>();
const token = () => randomBytes(32).toString('base64url');
export const googleAvatarCallbackPath = '/api/google-avatar/callback';

export function startGoogleAvatar(accountId: string, origin: string, client: GoogleApplicationClient) {
  const now = Date.now();
  for (const [id, status] of statuses) if (status.expires < now || status.accountId === accountId) statuses.delete(id);
  for (const [key, flow] of pending) if (!statuses.has(flow.attemptId)) pending.delete(key);
  if (statuses.size >= 32) throw new StudioError('GOOGLE_AUTH', '当前授权会话过多，请稍后重试。');
  const state = token();
  const verifier = token();
  const attemptId = token();
  statuses.set(attemptId, { accountId, expires: now + 600_000, status: 'waiting' });
  pending.set(state, { attemptId, verifier, client });
  const params = new URLSearchParams({
    client_id: client.id, redirect_uri: origin + googleAvatarCallbackPath, response_type: 'code',
    scope: 'openid email profile', prompt: 'select_account', state,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
  });
  return { attemptId, url: 'https://accounts.google.com/o/oauth2/v2/auth?' + params };
}

export function googleAvatarStatus(id: string) {
  const result = statuses.get(id);
  if (!result || result.expires < Date.now()) return { status: 'failed', error: 'Google 头像授权已过期，请重新发起。' };
  return { status: result.status, error: result.error };
}

export async function finishGoogleAvatar(params: URLSearchParams, origin: string, save: (profile: AvatarProfile) => void, request = fetch) {
  const state = params.get('state') ?? '';
  const flow = pending.get(state);
  const status = flow && statuses.get(flow.attemptId);
  if (!flow || !status || status.expires < Date.now()) {
    throw new StudioError('GOOGLE_AUTH', 'Google 授权已过期，请从账号卡片重试。');
  }
  pending.delete(state);
  try {
    const profile = await fetchGoogleAvatar(params, origin, flow, status.accountId, request);
    if (statuses.get(flow.attemptId) !== status) throw new StudioError('GOOGLE_AUTH', '已有更新的头像授权请求。');
    save(profile);
    status.status = 'connected';
  } catch (error) {
    status.status = 'failed';
    status.error = error instanceof StudioError ? error.message : '无法读取 Google 头像，请重试。';
    throw error;
  }
}

async function fetchGoogleAvatar(params: URLSearchParams, origin: string, flow: AvatarFlow, accountId: string, request: typeof fetch): Promise<AvatarProfile> {
  const code = params.get('code');
  if (!code || params.has('error')) throw new StudioError('GOOGLE_AUTH', 'Google 未完成头像授权，请重试。');
  const tokenResponse = await request('https://oauth2.googleapis.com/token', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
    body: new URLSearchParams({
      grant_type: 'authorization_code', code, code_verifier: flow.verifier,
      redirect_uri: origin + googleAvatarCallbackPath,
      client_id: flow.client.id,
      client_secret: flow.client.secret,
    }),
  });
  if (!tokenResponse.ok) throw new StudioError('GOOGLE_AUTH', 'Google 未完成授权。');
  const { access_token: accessToken } = await tokenResponse.json();
  if (typeof accessToken !== 'string' || !accessToken) throw new StudioError('GOOGLE_AUTH', 'Google 未返回授权结果。');
  const profileResponse = await request('https://openidconnect.googleapis.com/v1/userinfo', {
    headers: { Authorization: 'Bearer ' + accessToken }, redirect: 'error', signal: AbortSignal.timeout(10000),
  });
  if (!profileResponse.ok) throw new StudioError('GOOGLE_AUTH', '暂时无法读取 Google 个人资料。');
  const { sub, name, picture, email, email_verified: verified } = await profileResponse.json();
  if (typeof sub !== 'string' || !sub) throw new StudioError('GOOGLE_AUTH', 'Google 未返回可识别的个人资料。');
  let avatar: string | null = null;
  if (typeof picture === 'string' && picture.length < 2048) {
    try {
      const parsed = new URL(picture);
      if (parsed.protocol === 'https:' && /^[a-z0-9.-]+\.googleusercontent\.com$/i.test(parsed.hostname) &&
          !parsed.username && !parsed.password && !parsed.port) avatar = parsed.href;
    } catch {}
  }
  return { accountId, name, avatar, email: verified ? email : undefined };
}
