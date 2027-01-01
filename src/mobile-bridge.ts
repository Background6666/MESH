import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, RequestListener, Server, ServerResponse } from 'node:http';
import { networkInterfaces } from 'node:os';
import type { DatabaseSync } from 'node:sqlite';
import { StudioError } from './types.ts';

const cookieName = 'studio_mobile_session';
const sessionColumns = 'id, device_name AS deviceName, created_at AS createdAt, last_seen_at AS lastSeenAt, selected_project_id AS selectedProjectId';
const codeLifetime = 5 * 60_000;
const sessionIdleLifetime = 7 * 24 * 60 * 60_000;
const maxFailures = 5;
const DEFAULT_STALLED_MS = 180_000;
const MAX_RESOLVED_HISTORY = 100;

export type MobileSession = {
  id: string;
  deviceName: string;
  createdAt: string;
  lastSeenAt: string;
  selectedProjectId?: string | null;
  csrfToken?: string;
};

type MobileSessionRow = MobileSession & { tokenHash?: string };
type PairingCode = { value: string; expiresAt: number; failures: number };

export type BlockerKind = 'approval' | 'error' | 'quota_exhausted' | 'budget_exceeded' | 'stalled';
export type BlockerAction = 'approve' | 'reject' | 'add_budget' | 'switch_resume' | 'stop';

export type BlockerMeta = {
  approvalId?: string;
  approvalType?: 'operation' | 'plan' | 'staffing';
  memberId?: string | null;
  memberName?: string | null;
  provider?: string | null;
  model?: string | null;
  resetAt?: string | null;
  pauseKind?: string | null;
  spentTokens?: number | null;
  hardLimit?: number | null;
  suggestedExtraTokens?: number | null;
  stalledSeconds?: number | null;
};

export type BlockerEvent = {
  id: string;
  kind: BlockerKind;
  projectId: string;
  projectName: string;
  runId: string;
  title: string;
  detail: string;
  actions: BlockerAction[];
  createdAt: string;
  resolvedAt: string | null;
  meta?: BlockerMeta;
};

export type SnapshotLike = {
  project: { id: string; name: string };
  runs: Array<{ id: string; prompt: string; state: string; started: string }>;
  events: Array<{ id: number; run_id: string; kind: string; text: string; time: string }>;
  approvals: Array<{
    id: string;
    run_id?: string | null;
    member_id?: string | null;
    member_name?: string | null;
    action?: string | null;
    target?: string | null;
    scope_description?: string | null;
    reason?: string | null;
    status: string;
    created_at?: string | null;
  }>;
  handoffs?: Array<{
    id: string;
    run_id: string;
    status: string;
    from_member_id?: string | null;
    from_provider?: string | null;
    reason_text?: string | null;
    reset_at?: string | null;
    created_at?: string | null;
  }>;
  checkpoints?: Record<string, {
    phase?: string;
    pauseKind?: string | null;
    blockedProvider?: string | null;
    blockedModel?: string | null;
    blockedMemberId?: string | null;
    blockedTask?: string | null;
    resetAt?: string | null;
    updatedAt?: string;
  }>;
  runMeta?: Record<string, {
    modelProgress?: Array<{ startedAt: number; lastActivityAt: number | null; finishedAt: number | null }>;
    awaitingPlanApproval?: boolean;
    planPreview?: string | null;
    staffingDecision?: string | null;
    difficultyAssessment?: {
      staffingRequests?: Array<{ memberName: string; memberFunction: string; reason: string }>;
    } | null;
    tokenBudget?: {
      spentTotal: number;
      hardLimit: number | null;
      unlimited?: boolean;
    } | null;
    issue?: {
      kind?: string;
      label?: string;
      reason?: string;
      targetId?: string | null;
      eventId?: number;
    } | null;
  }>;
  memberNames?: Record<string, string>;
};

export function isLoopback(address?: string) {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

export function mobileCookie(token = '') {
  return `${cookieName}=${token}; HttpOnly; SameSite=Lax; Path=/${token ? '' : '; Max-Age=0'}`;
}

function tokenHash(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

function csrfTokenForHash(hash: string) {
  return createHash('sha256').update('mesh-mobile-csrf:').update(hash).digest('base64url').slice(0, 32);
}

function safeEqualText(a: string, b: string) {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

export function validateRequestSecurity(
  req: IncomingMessage,
  options: {
    host: string;
    requestOrigin: string;
    onMobileListener: boolean;
    mobilePort: number;
  },
): { ok: true } | { ok: false; status: number; error: string } {
  const { host, requestOrigin, onMobileListener, mobilePort } = options;
  const validHost = req.headers.host === host
    || (onMobileListener && mobilePort === 80 && req.headers.host === `${host}:80`);
  if (!validHost) {
    return { ok: false, status: 403, error: '请使用 AI Studio 提供的同源访问地址。' };
  }
  const reqOrigin = req.headers.origin;
  if (reqOrigin !== undefined && reqOrigin !== requestOrigin) {
    return { ok: false, status: 403, error: '请使用 AI Studio 提供的同源访问地址。' };
  }
  const referer = req.headers.referer;
  if (typeof referer === 'string' && referer.length > 0) {
    if (referer !== requestOrigin && !referer.startsWith(`${requestOrigin}/`)) {
      return { ok: false, status: 403, error: '跨源来源被拒绝，请从 MESH 同源页面操作。' };
    }
  }
  const fetchSite = typeof req.headers['sec-fetch-site'] === 'string'
    ? req.headers['sec-fetch-site'].toLowerCase()
    : '';
  if (fetchSite === 'cross-site') {
    return { ok: false, status: 403, error: '跨站请求已被安全策略拦截。' };
  }
  const method = (req.method || 'GET').toUpperCase();
  if (fetchSite && !['GET', 'HEAD', 'OPTIONS'].includes(method) && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    return { ok: false, status: 403, error: '跨源状态变更请求已被安全策略拦截。' };
  }
  return { ok: true };
}

export function validateSessionCsrf(req: IncomingMessage, session?: MobileSession): { ok: true } | { ok: false; error: string } {
  if (!session?.csrfToken) return { ok: true };
  if (req.headers.authorization !== undefined) return { ok: true };
  const method = (req.method || 'GET').toUpperCase();
  if (['GET', 'HEAD', 'OPTIONS'].includes(method)) return { ok: true };
  const headerToken = req.headers['x-mesh-csrf'] ?? req.headers['x-csrf-token'];
  const raw = Array.isArray(headerToken) ? headerToken[0] : headerToken;
  if (typeof raw !== 'string' || !raw.trim() || !safeEqualText(raw.trim(), session.csrfToken)) {
    return { ok: false, error: 'CSRF 校验失败，请刷新页面后重试。' };
  }
  return { ok: true };
}

function lanAddresses() {
  const rank = (ip: string) => ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ? 2 : 3;
  return [...new Set(Object.values(networkInterfaces()).flatMap(entries =>
    (entries ?? [])
      .filter(entry => entry.family === 'IPv4' && !entry.internal && !entry.address.startsWith('169.254.'))
      .map(entry => entry.address),
  ))].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

export function extractProjectBlockers(
  snapshot: SnapshotLike,
  options: { now?: number; stalledThresholdMs?: number; dismissedIds?: Set<string> } = {},
): BlockerEvent[] {
  const nowMs = options.now ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const envStalled = Number(process.env.MESH_STALLED_MS);
  const stalledThresholdMs = options.stalledThresholdMs
    ?? (Number.isFinite(envStalled) && envStalled >= 1000 ? envStalled : DEFAULT_STALLED_MS);
  const dismissedIds = options.dismissedIds;
  const projectId = snapshot.project.id;
  const projectName = snapshot.project.name;
  const out: BlockerEvent[] = [];
  const latestRun = snapshot.runs?.[0] ?? null;

  // 1. Operation approvals (PENDING)
  const pendingApprovals = (snapshot.approvals ?? []).filter(a => a.status === 'PENDING');
  for (const item of pendingApprovals) {
    const id = `approval:op:${item.id}`;
    if (dismissedIds?.has(id)) continue;
    const runId = item.run_id || latestRun?.id || '';
    const detailParts = [item.reason || item.scope_description || '需要人工确认后继续执行'];
    if (item.target) detailParts.push(`目标：${item.target}`);
    out.push({
      id,
      kind: 'approval',
      projectId,
      projectName,
      runId,
      title: `需要审批：${item.member_name || '成员'} · ${item.action || '敏感操作'}`,
      detail: detailParts.join(' · '),
      actions: ['approve', 'reject', 'stop'],
      createdAt: item.created_at || latestRun?.started || nowIso,
      resolvedAt: null,
      meta: {
        approvalId: item.id,
        approvalType: 'operation',
        memberId: item.member_id ?? null,
        memberName: item.member_name ?? null,
      },
    });
  }

  if (!latestRun) return out;

  const runId = latestRun.id;
  const cp = snapshot.checkpoints?.[runId];
  const meta = snapshot.runMeta?.[runId];
  const runEvents = (snapshot.events ?? []).filter(e => e.run_id === runId);
  const lastEvent = runEvents[runEvents.length - 1];
  const pauseKind = cp?.pauseKind ?? null;
  const blockedMemberName = cp?.blockedMemberId ? (snapshot.memberNames?.[cp.blockedMemberId] ?? null) : null;

  // 1b. Plan approval
  if (meta?.awaitingPlanApproval) {
    const id = `approval:plan:${runId}`;
    if (!dismissedIds?.has(id)) {
      out.push({
        id,
        kind: 'approval',
        projectId,
        projectName,
        runId,
        title: `等待方案审批：${projectName}`,
        detail: (meta.planPreview || '总负责人已提交执行方案，请确认后继续执行。').slice(0, 400),
        actions: ['approve', 'reject', 'stop'],
        createdAt: cp?.updatedAt || latestRun.started || nowIso,
        resolvedAt: null,
        meta: {
          approvalType: 'plan',
          pauseKind: pauseKind ?? 'APPROVAL',
        },
      });
    }
  }

  // 1c. Staffing approval
  if (meta?.staffingDecision === 'pending' && latestRun.state === 'PAUSED') {
    const id = `approval:staffing:${runId}`;
    if (!dismissedIds?.has(id)) {
      const reqs = meta.difficultyAssessment?.staffingRequests ?? [];
      const summary = reqs.length
        ? reqs.map(r => `${r.memberName}（${r.memberFunction}）：${r.reason}`).join('；')
        : '总负责人申请本轮增员，请确认是否批准。';
      out.push({
        id,
        kind: 'approval',
        projectId,
        projectName,
        runId,
        title: `等待增员审批：${projectName}`,
        detail: summary.slice(0, 400),
        actions: ['approve', 'reject', 'stop'],
        createdAt: cp?.updatedAt || latestRun.started || nowIso,
        resolvedAt: null,
        meta: {
          approvalType: 'staffing',
          pauseKind: pauseKind ?? 'APPROVAL',
        },
      });
    }
  }

  // 2. Quota exhausted
  const waitingHandoff = (snapshot.handoffs ?? []).find(h => h.run_id === runId && h.status === 'WAITING_RECOVERY');
  const isQuotaBlocked = (latestRun.state === 'PAUSED' || latestRun.state === 'INTERRUPTED' || latestRun.state === 'FAILED')
    && (pauseKind === 'QUOTA' || Boolean(waitingHandoff));
  if (isQuotaBlocked) {
    const stamp = cp?.updatedAt || waitingHandoff?.created_at || latestRun.started;
    const id = `quota_exhausted:${runId}:${stamp}`;
    if (!dismissedIds?.has(id)) {
      const provider = cp?.blockedProvider || waitingHandoff?.from_provider || '当前模型';
      const resetAt = cp?.resetAt || waitingHandoff?.reset_at || null;
      const reason = meta?.issue?.reason || waitingHandoff?.reason_text
        || (resetAt ? `${provider} 额度已耗尽，预计 ${resetAt} 恢复。可切换备用模型续跑或停止任务。` : `${provider} 额度已耗尽，可切换备用模型续跑或停止任务。`);
      out.push({
        id,
        kind: 'quota_exhausted',
        projectId,
        projectName,
        runId,
        title: `额度不足：${provider} 暂不可用`,
        detail: reason.slice(0, 400),
        actions: ['switch_resume', 'stop'],
        createdAt: stamp || nowIso,
        resolvedAt: null,
        meta: {
          memberId: cp?.blockedMemberId ?? waitingHandoff?.from_member_id ?? null,
          memberName: blockedMemberName,
          provider,
          model: cp?.blockedModel ?? null,
          resetAt,
          pauseKind: pauseKind ?? 'QUOTA',
        },
      });
    }
  }

  // 3. Budget exceeded
  const tb = meta?.tokenBudget ?? null;
  const tokenLimitHit = Boolean(tb && !tb.unlimited && tb.hardLimit != null && tb.spentTotal >= tb.hardLimit);
  const isBudgetExceeded = (['PAUSED', 'INTERRUPTED', 'RUNNING'].includes(latestRun.state))
    && (pauseKind === 'BUDGET' || tokenLimitHit);
  if (isBudgetExceeded) {
    const stamp = cp?.updatedAt || latestRun.started;
    const id = `budget_exceeded:${runId}:${stamp}`;
    if (!dismissedIds?.has(id)) {
      const spent = tb?.spentTotal ?? 0;
      const limit = tb?.hardLimit ?? null;
      const suggestedExtraTokens = Math.max(500_000, limit ?? 500_000);
      const reason = meta?.issue?.reason
        || (limit != null
          ? `本轮已消耗 ${spent.toLocaleString('zh-CN')} / 上限 ${limit.toLocaleString('zh-CN')} Token，可一键加预算继续或停止任务。`
          : '本轮预算已达上限，可一键加预算继续或停止任务。');
      out.push({
        id,
        kind: 'budget_exceeded',
        projectId,
        projectName,
        runId,
        title: `预算超限：${projectName}`,
        detail: reason.slice(0, 400),
        actions: ['add_budget', 'stop'],
        createdAt: stamp || nowIso,
        resolvedAt: null,
        meta: {
          pauseKind: pauseKind ?? 'BUDGET',
          spentTokens: spent,
          hardLimit: limit,
          suggestedExtraTokens,
        },
      });
    }
  }

  // 4. Stalled (LOOP pause or RUNNING with no progress beyond threshold and no pending approval)
  const isLoopPaused = latestRun.state === 'PAUSED' && pauseKind === 'LOOP';
  let isIdleStalled = false;
  let stalledSeconds: number | null = null;
  if (latestRun.state === 'RUNNING' && pendingApprovals.length === 0 && !meta?.awaitingPlanApproval && !isBudgetExceeded) {
    const timestamps = [
      Date.parse(latestRun.started),
      ...(meta?.modelProgress ?? []).map(p => p.finishedAt ?? p.lastActivityAt ?? p.startedAt),
      cp?.updatedAt ? Date.parse(cp.updatedAt) : Number.NaN,
      lastEvent?.time ? Date.parse(lastEvent.time) : Number.NaN,
    ].filter(Number.isFinite);
    const lastActivityMs = timestamps.length ? Math.max(...timestamps) : nowMs;
    const elapsedMs = nowMs - lastActivityMs;
    if (elapsedMs >= stalledThresholdMs) {
      isIdleStalled = true;
      stalledSeconds = Math.floor(elapsedMs / 1000);
    }
  }
  if (isLoopPaused || isIdleStalled) {
    const anchor = isLoopPaused
      ? (cp?.updatedAt || latestRun.started)
      : String(lastEvent?.id ?? latestRun.started);
    const id = `stalled:${runId}:${anchor}`;
    if (!dismissedIds?.has(id)) {
      const detail = isLoopPaused
        ? (meta?.issue?.reason || '检测到循环执行或重复停滞，已暂停等待处理。可切换续跑或停止任务。')
        : `已连续 ${stalledSeconds} 秒未收到可验证的进展。部分客户端只在完成时返回，暂时无法判断是否仍在生成。`;
      out.push({
        id,
        kind: 'stalled',
        projectId,
        projectName,
        runId,
        title: isLoopPaused ? `运行卡住：检测到循环停滞` : `疑似停滞 · ${projectName}`,
        detail: detail.slice(0, 400),
        actions: ['switch_resume', 'stop'],
        createdAt: cp?.updatedAt || lastEvent?.time || latestRun.started || nowIso,
        resolvedAt: null,
        meta: {
          pauseKind,
          memberId: cp?.blockedMemberId ?? null,
          memberName: blockedMemberName,
          stalledSeconds,
        },
      });
    }
  }

  // 5. Error (FAILED, INTERRUPTED, REJECTED, or PAUSED with ERROR/CLI/AUTH)
  const isErrorState = !isQuotaBlocked && !isBudgetExceeded && !isLoopPaused && !meta?.awaitingPlanApproval && meta?.staffingDecision !== 'pending' && (
    latestRun.state === 'FAILED'
    || latestRun.state === 'INTERRUPTED'
    || latestRun.state === 'REJECTED'
    || (latestRun.state === 'PAUSED' && pauseKind !== null && ['ERROR', 'CLI', 'AUTH'].includes(pauseKind))
  );
  if (isErrorState) {
    const anchor = meta?.issue?.eventId ?? cp?.updatedAt ?? latestRun.started;
    const id = `error:${runId}:${anchor}`;
    if (!dismissedIds?.has(id)) {
      const title = meta?.issue?.label
        ? `任务报错：${meta.issue.label}`
        : latestRun.state === 'REJECTED'
          ? `任务报错：独立审查未通过`
          : `任务报错：${projectName} 执行异常`;
      const detail = meta?.issue?.reason || cp?.blockedTask || '任务执行遇到错误，可尝试切换续跑或停止任务。';
      out.push({
        id,
        kind: 'error',
        projectId,
        projectName,
        runId,
        title,
        detail: detail.slice(0, 400),
        actions: ['switch_resume', 'stop'],
        createdAt: cp?.updatedAt || lastEvent?.time || latestRun.started || nowIso,
        resolvedAt: null,
        meta: {
          pauseKind,
          memberId: cp?.blockedMemberId ?? meta?.issue?.targetId ?? null,
          memberName: blockedMemberName,
          provider: cp?.blockedProvider ?? null,
          model: cp?.blockedModel ?? null,
        },
      });
    }
  }

  return out;
}

type SseClient = {
  id: string;
  res: ServerResponse;
  projectId: string | null;
  sessionId: string | null;
  local: boolean;
};

export class BlockerHub {
  private readonly clients = new Map<string, SseClient>();
  private readonly lastActive = new Map<string, BlockerEvent>();
  private readonly resolvedHistory = new Map<string, BlockerEvent>();
  private readonly dismissedIds = new Set<string>();
  private pollTimer?: ReturnType<typeof setInterval>;
  private pingTimer?: ReturnType<typeof setInterval>;
  private collectAll: () => BlockerEvent[];

  constructor(collectAll: () => BlockerEvent[]) {
    this.collectAll = collectAll;
  }

  isDismissed(id: string) {
    return this.dismissedIds.has(id);
  }

  getDismissedSet() {
    return this.dismissedIds;
  }

  dismiss(blocker: BlockerEvent, resolvedAt = new Date().toISOString()) {
    this.dismissedIds.add(blocker.id);
    if (this.dismissedIds.size > 500) {
      const first = this.dismissedIds.values().next().value;
      if (first !== undefined) this.dismissedIds.delete(first);
    }
    const resolved: BlockerEvent = { ...blocker, resolvedAt };
    this.lastActive.delete(blocker.id);
    this.recordResolved(resolved);
    return resolved;
  }

  private recordResolved(blocker: BlockerEvent) {
    this.resolvedHistory.set(blocker.id, blocker);
    if (this.resolvedHistory.size > MAX_RESOLVED_HISTORY) {
      const first = this.resolvedHistory.keys().next().value;
      if (first !== undefined) this.resolvedHistory.delete(first);
    }
  }

  clearResolved(projectId: string): number {
    let count = 0;
    for (const [id, event] of this.resolvedHistory) {
      if (event.projectId === projectId && this.resolvedHistory.delete(id)) count++;
    }
    return count;
  }

  recentResolved(projectId?: string): BlockerEvent[] {
    const all = [...this.resolvedHistory.values()];
    return projectId ? all.filter(b => b.projectId === projectId) : all;
  }

  findActive(id: string): BlockerEvent | undefined {
    const current = this.collectAll();
    return current.find(b => b.id === id) ?? this.lastActive.get(id);
  }

  syncAndBroadcast(meta?: { reason?: string; projectId?: string; runId?: string; action?: string }) {
    const current = this.collectAll();
    const currentMap = new Map(current.map(b => [b.id, b]));
    const nowIso = new Date().toISOString();

    for (const [id, prev] of this.lastActive) {
      if (!currentMap.has(id)) {
        const resolved: BlockerEvent = { ...prev, resolvedAt: nowIso };
        this.recordResolved(resolved);
        this.broadcast('blocker_resolved', { blocker: resolved, reason: meta?.reason ?? 'state_updated' }, prev.projectId);
      }
    }

    for (const [id, next] of currentMap) {
      const prev = this.lastActive.get(id);
      if (!prev || prev.detail !== next.detail || prev.title !== next.title) {
        this.broadcast('blocker', { blocker: next }, next.projectId);
      }
    }

    this.lastActive.clear();
    for (const [id, next] of currentMap) this.lastActive.set(id, next);

    if (meta) {
      this.broadcast('state_changed', { ...meta, blockers: current, timestamp: nowIso }, meta.projectId);
    }
    return current;
  }

  emitResolved(blocker: BlockerEvent, action: string, result?: unknown) {
    const resolved = this.dismiss(blocker);
    this.broadcast('blocker_resolved', { blocker: resolved, action, result }, blocker.projectId);
    this.syncAndBroadcast({ reason: `blocker:${action}`, projectId: blocker.projectId, runId: blocker.runId, action });
    return resolved;
  }

  subscribe(
    req: IncomingMessage,
    res: ServerResponse,
    options: { projectId?: string | null; sessionId?: string | null; local: boolean; selectedProjectId?: string | null },
  ) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const id = randomUUID();
    const client: SseClient = {
      id,
      res,
      projectId: options.projectId || null,
      sessionId: options.sessionId || null,
      local: options.local,
    };
    this.clients.set(id, client);
    this.ensureTimers();

    const current = this.syncAndBroadcast();
    const filtered = client.projectId ? current.filter(b => b.projectId === client.projectId) : current;
    this.writeEvent(res, 'sync', {
      blockers: filtered,
      resolved: this.recentResolved(client.projectId ?? undefined),
      selectedProjectId: options.selectedProjectId ?? null,
      timestamp: new Date().toISOString(),
    });

    const cleanup = () => {
      this.clients.delete(id);
      if (this.clients.size === 0) this.stopTimers();
    };
    req.once('close', cleanup);
    res.once('close', cleanup);
    res.once('error', cleanup);
  }

  disconnectSession(sessionId?: string) {
    for (const [id, client] of this.clients) {
      if (client.local) continue;
      if (sessionId === undefined || client.sessionId === sessionId) {
        try { client.res.end(); } catch {}
        this.clients.delete(id);
      }
    }
    if (this.clients.size === 0) this.stopTimers();
  }

  closeAll() {
    this.stopTimers();
    for (const client of this.clients.values()) {
      try { client.res.end(); } catch {}
    }
    this.clients.clear();
  }

  private ensureTimers() {
    if (!this.pollTimer) {
      this.pollTimer = setInterval(() => {
        try { this.syncAndBroadcast(); } catch {}
      }, 1500);
      this.pollTimer.unref?.();
    }
    if (!this.pingTimer) {
      this.pingTimer = setInterval(() => {
        for (const [id, client] of this.clients) {
          if (client.res.writableEnded || client.res.destroyed) {
            this.clients.delete(id);
            continue;
          }
          try { client.res.write(': ping\n\n'); } catch { this.clients.delete(id); }
        }
        if (this.clients.size === 0) this.stopTimers();
      }, 15_000);
      this.pingTimer.unref?.();
    }
  }

  private stopTimers() {
    if (this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = undefined; }
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = undefined; }
  }

  private writeEvent(res: ServerResponse, event: string, data: unknown) {
    if (res.writableEnded || res.destroyed) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  private broadcast(event: string, data: unknown, projectId?: string) {
    for (const [id, client] of this.clients) {
      if (client.res.writableEnded || client.res.destroyed) {
        this.clients.delete(id);
        continue;
      }
      if (projectId && client.projectId && client.projectId !== projectId) continue;
      try {
        this.writeEvent(client.res, event, data);
      } catch {
        this.clients.delete(id);
      }
    }
  }
}

export class MobileBridge {
  readonly port: number;
  private readonly db: DatabaseSync;
  private readonly handler: RequestListener;
  private readonly now: () => number;
  private listener?: Server;
  private starting?: Promise<void>;
  private code?: PairingCode;
  private localSelectedProjectId: string | null = null;
  private onRevoke?: (sessionId?: string) => void;

  constructor(db: DatabaseSync, handler: RequestListener, port = 41843, now = Date.now) {
    this.db = db;
    this.handler = handler;
    this.port = port;
    this.now = now;
    db.exec(`
      CREATE TABLE IF NOT EXISTS studio_mobile_sessions (
        id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        device_name TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        revoked_at TEXT
      ) STRICT;
    `);
    if (!db.prepare("SELECT 1 FROM pragma_table_info('studio_mobile_sessions') WHERE name='selected_project_id'").get()) {
      db.exec('ALTER TABLE studio_mobile_sessions ADD COLUMN selected_project_id TEXT');
    }
    this.revoke();
  }

  setRevokeListener(listener: (sessionId?: string) => void) {
    this.onRevoke = listener;
  }

  accepts(req: IncomingMessage) {
    return Boolean(this.listener?.listening && req.socket.localPort === this.port);
  }

  status() {
    const enabled = Boolean(this.listener?.listening);
    const code = this.code;
    const locked = Boolean(code && code.failures >= maxFailures);
    const active = enabled && code && !locked && code.expiresAt > this.now();
    const addresses = lanAddresses();
    return {
      enabled, port: this.port, addresses,
      urls: enabled ? addresses.map(address => `http://${address}:${this.port}/mobile`) : [],
      code: active ? code.value : null,
      codeExpiresAt: active ? new Date(code.expiresAt).toISOString() : null,
      codeLocked: enabled && locked,
      sessions: this.db.prepare(`SELECT ${sessionColumns} FROM studio_mobile_sessions
        WHERE revoked_at IS NULL ORDER BY last_seen_at DESC`).all() as MobileSession[],
    };
  }

  async enable() {
    if (this.starting) {
      await this.starting;
      return this.status();
    }
    if (this.listener?.listening) return this.status();
    if (!Number.isInteger(this.port) || this.port < 1 || this.port > 65535) {
      throw new StudioError('MOBILE_PORT', 'AI_STUDIO_MOBILE_PORT 必须是 1 至 65535 的端口号。');
    }
    const listener = createServer({ requestTimeout: 30_000, headersTimeout: 15_000 }, (req, res) => {
      if (this.listener !== listener) return req.socket.destroy();
      this.handler(req, res);
    });
    this.listener = listener;
    this.starting = new Promise<void>((ready, fail) => {
      listener.once('error', fail);
      listener.listen(this.port, '0.0.0.0', () => {
        listener.off('error', fail);
        if (this.listener === listener) this.refreshCode();
        else listener.close();
        ready();
      });
    }).catch(error => {
      if (this.listener === listener) this.listener = undefined;
      const inUse = (error as NodeJS.ErrnoException).code === 'EADDRINUSE';
      throw new StudioError('MOBILE_LISTEN', inUse
        ? `端口 ${this.port} 已占用。请设置 AI_STUDIO_MOBILE_PORT 并重启桌面端。`
        : `无法在端口 ${this.port} 开启手机端共享。`);
    }).finally(() => {
      this.starting = undefined;
    });
    await this.starting;
    return this.status();
  }

  disable() {
    const listener = this.listener;
    this.listener = undefined;
    this.code = undefined;
    if (listener?.listening) {
      listener.close();
      listener.closeAllConnections();
    }
    this.revoke();
  }

  refreshCode() {
    if (!this.listener?.listening) throw new StudioError('MOBILE_DISABLED', '请先开启手机端共享。');
    this.code = { value: String(randomInt(1_000_000)).padStart(6, '0'), expiresAt: this.now() + codeLifetime, failures: 0 };
  }

  pair(value: unknown, name: unknown) {
    if (!this.listener?.listening) return { status: 403, error: '手机端共享已关闭。' } as const;
    const code = this.code;
    const now = this.now();
    if (!code || now >= code.expiresAt) return { status: 410, error: '配对码已失效，请在桌面端生成新码。' } as const;
    if (code.failures >= maxFailures) return { status: 429, error: '配对码已锁定，请在桌面端生成新码。' } as const;
    if (typeof value !== 'string' || !/^\d{6}$/.test(value) ||
        !timingSafeEqual(Buffer.from(value), Buffer.from(code.value))) {
      code.failures++;
      return code.failures >= maxFailures
        ? { status: 429, error: '配对码已锁定，请在桌面端生成新码。' } as const
        : { status: 400, error: `配对码不正确，还可尝试 ${maxFailures - code.failures} 次。` } as const;
    }
    const token = randomBytes(32).toString('base64url');
    const hash = tokenHash(token);
    const timestamp = new Date(now).toISOString();
    const session: MobileSession = {
      id: randomUUID(),
      deviceName: (typeof name === 'string' && name.trim().slice(0, 40)) || 'iPhone',
      createdAt: timestamp,
      lastSeenAt: timestamp,
      selectedProjectId: null,
      csrfToken: csrfTokenForHash(hash),
    };
    this.db.prepare(`INSERT INTO studio_mobile_sessions (id, token_hash, device_name, created_at, last_seen_at)
      VALUES (?, ?, ?, ?, ?)`).run(session.id, hash, session.deviceName, timestamp, timestamp);
    this.code = undefined;
    return { status: 200, token, csrfToken: session.csrfToken, session } as const;
  }

  authenticate(req: IncomingMessage, touch = true): MobileSession | undefined {
    if (!this.accepts(req)) return;
    const authorization = req.headers.authorization;
    const token = authorization === undefined
      ? req.headers.cookie?.match(/(?:^|;\s*)studio_mobile_session=([^;]*)/)?.[1]
      : authorization.match(/^Bearer ([A-Za-z0-9_-]+)$/i)?.[1];
    if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return;
    const hash = tokenHash(token);
    const row = this.db.prepare(`SELECT ${sessionColumns} FROM studio_mobile_sessions
      WHERE token_hash = ? AND revoked_at IS NULL`).get(hash) as MobileSessionRow | undefined;
    if (!row) return;
    const lastSeenMs = Date.parse(row.lastSeenAt);
    if (Number.isFinite(lastSeenMs) && this.now() - lastSeenMs > sessionIdleLifetime) {
      this.revoke(row.id);
      return;
    }
    const session: MobileSession = {
      id: row.id,
      deviceName: row.deviceName,
      createdAt: row.createdAt,
      lastSeenAt: row.lastSeenAt,
      selectedProjectId: row.selectedProjectId ?? null,
      csrfToken: csrfTokenForHash(hash),
    };
    if (touch) {
      session.lastSeenAt = new Date(this.now()).toISOString();
      this.db.prepare('UPDATE studio_mobile_sessions SET last_seen_at = ? WHERE id = ?').run(session.lastSeenAt, session.id);
    }
    return session;
  }

  getSelectedProject(sessionId?: string): string | null {
    if (!sessionId) return this.localSelectedProjectId;
    const row = this.db.prepare('SELECT selected_project_id AS selectedProjectId FROM studio_mobile_sessions WHERE id = ? AND revoked_at IS NULL')
      .get(sessionId) as { selectedProjectId?: string | null } | undefined;
    return row?.selectedProjectId ?? null;
  }

  setSelectedProject(projectId: string | null, sessionId?: string): string | null {
    if (!sessionId) {
      this.localSelectedProjectId = projectId;
      return projectId;
    }
    this.db.prepare('UPDATE studio_mobile_sessions SET selected_project_id = ? WHERE id = ? AND revoked_at IS NULL')
      .run(projectId, sessionId);
    return projectId;
  }

  revoke(sessionId?: string) {
    const revokedAt = new Date(this.now()).toISOString();
    const result = sessionId === undefined
      ? this.db.prepare('UPDATE studio_mobile_sessions SET revoked_at = ? WHERE revoked_at IS NULL').run(revokedAt)
      : this.db.prepare('UPDATE studio_mobile_sessions SET revoked_at = ? WHERE revoked_at IS NULL AND id = ?').run(revokedAt, sessionId);
    this.onRevoke?.(sessionId);
    return Number(result.changes);
  }
}
