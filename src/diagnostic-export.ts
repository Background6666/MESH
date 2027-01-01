import type { Studio } from './studio.ts';
import { externalProviders, StudioError } from './types.ts';
import manifest from '../package.json' with { type: 'json' };

// Only closed vocabularies, ordinals and measurements cross this boundary.
// In particular even error codes and event kinds can contain arbitrary strings.
const limits = { runs: 5, events: 96, calls: 40, tasks: 24, approvals: 12 } as const;
function vocabulary(values: string) {
  const allowed = new Set(values.trim().split(/\s+/));
  return (value: unknown) => typeof value === 'string' && allowed.has(value) ? value : 'OTHER';
}

const provider = vocabulary([...externalProviders, 'mock', 'ollama'].join(' '));
const state = vocabulary('RUNNING PAUSED INTERRUPTED STOPPED COMPLETED FAILED REJECTED CANCELLED');
const callState = vocabulary('RUNNING FAILED SUCCEEDED');
const taskState = vocabulary('SENT RECEIVED IN_PROGRESS WAITING_APPROVAL RETURNED COMPLETED FAILED SKIPPED');
const approvalState = vocabulary('PENDING APPROVED_ONCE DENIED EXPIRED');
const phase = vocabulary('PLAN AREAS SUMMARY REVIEW REVISION DONE');
const pause = vocabulary('QUOTA BUDGET AUTH CLI USER LOOP APPROVAL ERROR DEADLINE BLOCKER');
const code = vocabulary(`
  MODEL_CREDITS_REQUIRED MODEL_OUTPUT_LIMIT TEXT_RESPONSE TEXT_TIMEOUT TEXT_MODEL_UNAVAILABLE TEXT_UNAVAILABLE
  MODEL_AUTH MODEL_BUSY MODEL_CLI MODEL_CONNECTION MODEL_HTTP MODEL_NOT_FOUND MODEL_OFFLINE MODEL_QUOTA
  MODEL_RESPONSE MODEL_SESSION_RESUME MODEL_TIMEOUT MODEL_FAILED MODEL_REFUSAL MODEL_REFUSED CLAUDE_REFUSAL
  CLAUDE_REFUSED MODEL_PERMISSION_DENIED MODEL_TRUNCATED MODEL_EMPTY_RESPONSE AGENT_UNVERIFIED HARNESS_DENIED
  POLICY_DENIED APPROVAL_DENIED READ_ONLY_DENIED PAYG_CONFIRM_REQUIRED BACKUP_COST_LIMIT CLOUD_CALL_LIMIT
  CLOUD_NOT_AUTHORIZED CONTEXT_LIMIT PROMPT_TOO_LONG TOKEN_BUDGET_EXCEEDED LOOP_DETECTED RUN_STOPPED
  NATIVE_SESSION_MISMATCH NATIVE_SESSION_PERMISSION WORKTREE_CONFLICT SCOPE_VIOLATION UNEXPECTED
`);
// Keep the TXT writer under the same closed error-code vocabulary as JSON.
export const safeDiagnosticCode = code;
const kind = vocabulary(`
  WORKING CONTEXT_READY USER USER_STEER USER_STEER_APPLIED STEER_APPLIED SESSION_DIRECT SESSION_RESUMED MEMORY_COMMAND
  RUN_POLICY PLAN PLAN_APPROVAL_REQUIRED PLAN_APPROVED ASSIGN REPORT SUBMIT SELF_CHECK_SUBMIT REVIEW
  REJECTED APPROVED FINAL_REPLY REVISION_REQUEST SELF_VERIFY_RESULT DELIVERY_CHECK PEER_MESSAGE PEER_REPLY
  TASK_DEPENDENCY TASK_BLOCKED TASK_DONE TASK_SKIPPED TASK_RECLAIMED MODEL_CALL MODEL_FAILED MODEL_SKIPPED
  MODEL_REFUSAL MODEL_REFUSED CLAUDE_REFUSAL CLAUDE_REFUSED RETRY REROUTE ACCOUNT_HANDOFF QUOTA_HANDOFF
  AUTO_FAILOVER AUTO_RESUMED AUTO_RESUME_SKIPPED AUTO_RESUME_SCHEDULED QUOTA_RECOVERED QUOTA_NOT_RECOVERED
  BUDGET_UPDATED BUDGET_WARNING DEADLINE_ALARM LOOP_WARNING LOOP_DETECTED PREFLIGHT_OK PREFLIGHT_FAILED
  PROJECT_PAUSED RUN_ALERT RUN_RESUMED PROJECT_STOPPED ERROR APPROVAL_REQUIRED APPROVAL_GRANTED APPROVAL_DENIED
  POLICY_DENIED PERMISSION_UPDATED PERMISSION_DOWNGRADED LOCK_WAIT LOCK_ACQUIRED LOCK_RELEASED
  FILE_LIST FILE_READ FILE_CHANGED FILE_ERROR FILE_REVERTED COMMAND_RAN WEB_SEARCH WEB_FETCH BROWSER_ACTION
  CONFLICT_GUARD SCOPE_WARNING SCOPE_VIOLATION SCOPE_REVERTED SCOPE_REVERT_FAILED TOOL_SYNTAX_RETRY
  STEP_SNAPSHOT STEP_REVERTED SNAPSHOT_FAILED SNAPSHOT_WARNING OP_UNCERTAIN OP_RECONCILED
  WORKER_BLOCKED_NO_CHANGES DIRECT_NO_FILE_CHANGES EMPTY_DELIVERY_NUDGE PLATFORM_WRITE_RETRY
  PLATFORM_WRITE_REMINDER PLATFORM_WRITE_FALLBACK PROMPT_CONTEXT_COMPRESSED READ_REPLY_REUSED
  MEMBER_ADDED MEMBER_DRAINED MEMBER_RESTED MEMBER_QUERY MEMBER_RESUME MEMBER_WARN
  STAFFING_APPROVAL_REQUIRED STAFFING_APPROVED STAFFING_REJECTED SMART_ROUTING DIFFICULTY_ASSESSED
`);

function elapsed(start: unknown, end: unknown) {
  if (typeof start !== 'string' || typeof end !== 'string') return null;
  const ms = Date.parse(end) - Date.parse(start);
  return Number.isSafeInteger(ms) && ms >= 0 && ms <= 365 * 86400000 ? ms : null;
}

function aliases(prefix: string) {
  const ids = new Map<string, string>();
  return (raw: unknown) => {
    if (typeof raw !== 'string' || !raw) return null;
    if (!ids.has(raw)) ids.set(raw, prefix + (ids.size + 1));
    return ids.get(raw)!;
  };
}

// A successful CLI exit can still contain a refusal. These hints are not
// authoritative error codes. Never copy a match, snippet or parsed object.
function hint(value: unknown) {
  if (typeof value !== 'string') return null;
  if (/connection refused|econnrefused|连接被拒绝/i.test(value)) return 'CONNECTION_REFUSED';
  if (/permission denied|denied permission|permission_denials|access denied|not authorized|forbidden|权限不足|权限被拒/i.test(value)) return 'ACCESS_DENIED';
  if (/\brefusal\b|(?:claude(?: code)?|I(?:['’]m)?) (?:cannot|can['’]t|won['’]t|refuse to|(?:am |is )?unable to) (?:help|assist|comply|fulfill|perform|execute|respond|proceed|do|continue|complete)|request (?:was |is )?(?:blocked|refused)|拒答|拒绝(?:执行|回答|协助|处理)|(?:我|抱歉)[^。\n]{0,12}(?:不能|无法)(?:帮助|协助|执行|完成|满足|回答|继续|处理)/i.test(value)) return 'POSSIBLE_MODEL_REFUSAL';
  return null;
}

function eventDetails(eventKind: string, sample: unknown): {
  errorCode?: string | null; provider?: string | null; hint?: string | null; need?: string;
  contextMs?:number; skillsMs?:number;
} {
  if (typeof sample !== 'string') return {};
  if (eventKind === 'CONTEXT_READY') {
    try {
      const {contextMs, skillsMs} = JSON.parse(sample);
      if (Number.isSafeInteger(contextMs) && Number.isSafeInteger(skillsMs)
          && contextMs <= 86400000 && contextMs >= skillsMs && skillsMs >= 0) return {contextMs,skillsMs};
    } catch { /* Untrusted event metadata is never exported verbatim. */ }
    return {};
  }
  if (['REPORT', 'SUBMIT', 'SELF_CHECK_SUBMIT', 'FINAL_REPLY'].includes(eventKind)) return { hint: hint(sample) };
  let reason = sample;
  let errorCode = null, source = null;
  if (sample.startsWith('{')) {
    try {
      const alert = JSON.parse(sample);
      if (alert && typeof alert === 'object') {
        if (alert.code || alert.errorCode) errorCode = code(alert.code ?? alert.errorCode);
        if (alert.provider) source = provider(alert.provider);
        if (typeof alert.reason === 'string') reason = alert.reason;
        else if (typeof alert.message === 'string') reason = alert.message;
      }
    } catch { /* An incomplete alert can still contain a known gate signature. */ }
  }
  // localAgentGate rejects before startCall. A gate failure therefore has
  // no call row and must not be attributed to a response from the model.
  const gate = /没有通过(只读|可执行)所需的检测[，,]MESH 拒绝调用/.exec(reason);
  if (gate) {
    return {
      provider: /Claude Code\s*没有通过/i.test(reason) ? 'claude-code' : source,
      errorCode: 'AGENT_UNVERIFIED', need: gate[1] === '只读' ? 'read_only' : 'execute',
      hint: 'AGENT_CHECK_FAILED',
    };
  }
  return { errorCode, provider: source, hint: errorCode === 'AGENT_UNVERIFIED' ? 'AGENT_CHECK_FAILED' : hint(reason) };
}

const callJoin = `
  FROM studio_tasks t JOIN studio_task_calls l ON l.task_id=t.id
  JOIN calls c ON c.id=l.call_id AND c.project_id=t.project_id
  WHERE t.project_id=? AND t.run_id=?`;

export function buildDiagnosticExport(studio: Studio, projectId: string, runId?: string) {
  const db = studio.store.db;
  if (typeof projectId !== 'string' || !projectId.trim() || !db.prepare('SELECT 1 FROM projects WHERE id=?').get(projectId)) {
    throw new StudioError('PROJECT_NOT_FOUND', '项目不存在。');
  }
  const missing = () => new StudioError('RUN_NOT_FOUND', '当前项目中没有此轮运行。');
  if (runId !== undefined && (typeof runId !== 'string' || !runId.trim())) throw missing();
  const selected = runId === undefined
    ? db.prepare('SELECT id,state,started FROM studio_runs WHERE project_id=? ORDER BY rowid DESC LIMIT ?').all(projectId, limits.runs)
    : db.prepare('SELECT id,state,started FROM studio_runs WHERE project_id=? AND id=?').all(projectId, runId);
  if (runId !== undefined && !selected.length) throw missing();
  const omittedRuns = runId !== undefined ? 0 : Number(db.prepare('SELECT count(*) n FROM studio_runs WHERE project_id=?').get(projectId)!.n) - selected.length;
  const member = aliases('m'), task = aliases('t'), call = aliases('c');
  const runs = selected.map((run, i) => {
    const key = String(run.id);
    const offset = (time: unknown) => elapsed(run.started, time);
    const cp = db.prepare('SELECT phase,pause_kind,blocked_member_id,blocked_provider,updated_at FROM studio_checkpoints WHERE project_id=? AND run_id=?').get(projectId, key);
    const checkpoint = cp ? {
      phase: phase(cp.phase), pauseKind: cp.pause_kind == null ? null : pause(cp.pause_kind),
      member: member(cp.blocked_member_id), provider: cp.blocked_provider ? provider(cp.blocked_provider) : null,
      atMs: offset(cp.updated_at),
    } : null;

    const usage = db.prepare(`SELECT count(*) n, count(*) FILTER (WHERE c.status='FAILED') failed,
      total(min(100000,max(0,c.attempts))) attempts,
      total(min(100000,max(0,c.attempts-1)) + (l.is_retry=1)) retries ` + callJoin).get(projectId, key)!;
    const progress = studio.progress?.forRun(projectId, key, limits.calls * 2) ?? [];
    const stamp = (n:number|null) => n != null && Number.isSafeInteger(n) && Math.abs(n) <= 8640000000000000 ? offset(new Date(n).toISOString()) : null;
    const count = (n:number|null) => n != null && Number.isSafeInteger(n) && n >= 0 ? n : null;
    const calls = db.prepare(`SELECT c.id,c.member_id,c.provider,c.status,c.attempts,c.started_at,c.finished_at,c.error_code,
      CASE WHEN c.status='FAILED' THEN substr(c.error_message,1,1024) END sample,t.id task_id,l.is_retry `
      + callJoin + ' ORDER BY c.rowid DESC LIMIT ?').all(projectId, key, limits.calls).reverse().map(c => ({
        id: call(c.id), task: task(c.task_id), member: member(c.member_id), provider: provider(c.provider),
        status: callState(c.status), attempts: Math.min(100000, Math.max(0, Number(c.attempts))), retry: c.is_retry === 1,
        atMs: offset(c.started_at), durationMs: elapsed(c.started_at, c.finished_at),
        progress: progress.filter(s => s.callId === c.id).reverse().map(s => ({
          attempt: count(s.attempt), status: s.status, atMs: stamp(s.startedAt),
          lastActivityMs: stamp(s.lastActivityAt), lastClientWriteMs: stamp(s.lastClientAt), lastOutputMs: stamp(s.lastOutputAt), finishedMs: stamp(s.finishedAt),
          chars: count(s.answerChars), outputTokens: count(s.outputTokens), errorCode: s.errorCode ? code(s.errorCode) : null,
        })),
        errorCode: c.error_code == null ? null : code(c.error_code), hint: hint(c.sample),
      }));

    const eventCount = Number(db.prepare('SELECT count(*) n FROM studio_events WHERE run_id=?').get(key)!.n);
    // Event IDs are global. Reconstruct local sequence numbers before exporting.
    const events = db.prepare(`SELECT kind,from_id,to_id,time,
      CASE WHEN kind IN ('CONTEXT_READY','REPORT','SUBMIT','SELF_CHECK_SUBMIT','FINAL_REPLY','ERROR','MODEL_FAILED','RUN_ALERT','TASK_BLOCKED','PROJECT_PAUSED','ACCOUNT_HANDOFF','QUOTA_HANDOFF')
        THEN substr(text,1,2048) END sample
      FROM studio_events WHERE run_id=? ORDER BY id DESC LIMIT ?`).all(key, limits.events).reverse().map((e, j, rows) => ({
        seq: eventCount - rows.length + j + 1, atMs: offset(e.time), kind: kind(e.kind),
        from: member(e.from_id), to: member(e.to_id), ...eventDetails(String(e.kind), e.sample),
      }));

    const tasks = db.prepare(`SELECT id,to_member_id,status,created_at,updated_at FROM studio_tasks
      WHERE project_id=? AND run_id=? ORDER BY rowid DESC LIMIT ?`).all(projectId, key, limits.tasks).reverse().map(t => ({
        id: task(t.id), member: member(t.to_member_id), status: taskState(t.status),
        atMs: offset(t.created_at), durationMs: elapsed(t.created_at, t.updated_at),
      }));
    const approvals = db.prepare(`SELECT member_id,status,created_at,resolved_at FROM studio_approvals
      WHERE project_id=? AND run_id=? ORDER BY rowid DESC LIMIT ?`).all(projectId, key, limits.approvals).reverse().map(a => ({
        member: member(a.member_id), status: approvalState(a.status), atMs: offset(a.created_at),
        durationMs: elapsed(a.created_at, a.resolved_at),
      }));
    const approvalTotals = db.prepare(`SELECT count(*) n,count(*) FILTER (WHERE status='PENDING') pending,
      count(*) FILTER (WHERE status='DENIED') denied FROM studio_approvals WHERE project_id=? AND run_id=?`).get(projectId, key)!;
    const counts = {
      events: eventCount, calls: Number(usage.n), failedCalls: Number(usage.failed),
      attempts: Number(usage.attempts), retries: Number(usage.retries),
      tasks: Number(db.prepare('SELECT count(*) n FROM studio_tasks WHERE project_id=? AND run_id=?').get(projectId, key)!.n),
      approvals: Number(approvalTotals.n), pending: Number(approvalTotals.pending), denied: Number(approvalTotals.denied),
    };
    const omitted = {
      events: counts.events - events.length, calls: counts.calls - calls.length,
      tasks: counts.tasks - tasks.length, approvals: counts.approvals - approvals.length,
    };
    const activity = [checkpoint?.atMs, ...events.map(e => e.atMs),
      ...progress.map(p => stamp(p.finishedAt ?? p.lastActivityAt ?? p.startedAt)),
      ...[...calls, ...tasks, ...approvals].map(row => row.atMs == null ? null : row.atMs + (row.durationMs ?? 0))]
      .filter((ms): ms is number => ms != null);
    return {
      id: 'r' + (i + 1), status: state(run.state), startOffsetMs: elapsed(selected.at(-1)?.started, run.started),
      lastActivityMs: activity.length ? Math.max(...activity) : null,
      checkpoint, counts, omitted, events, calls, tasks, approvals,
    };
  });
  const release = process.env.AI_STUDIO_RELEASE || '';
  const safeVersion = /^v?\d{1,4}\.\d{1,4}\.\d{1,4}(?:-(?:alpha|beta|rc)(?:\.\d{1,4})?)?$/i;
  const version = safeVersion.test(release) ? release : safeVersion.test(manifest.version) ? 'v' + manifest.version : 'unknown';
  return {
    format: 'mesh-diagnostics-v1', version, scope: runId === undefined ? 'recent' : 'single',
    limits: { ...limits }, omittedRuns, truncated: omittedRuns > 0 || runs.some(run => Object.values(run.omitted).some(n => n > 0)),
    runs,
  };
}
