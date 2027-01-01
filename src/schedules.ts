import { randomUUID } from 'node:crypto';
import type { Studio } from './studio.ts';
import { intBetween, requiredText, StudioError } from './types.ts';
import type { BudgetTier, CustomPermissionPolicy, PermissionLevel, RunOptions, ToolMode } from './types.ts';
import { normalizeToolMode } from './policy.ts';

export type ScheduleAction = 'start' | 'stop';
export type ScheduleType = 'once' | 'daily' | 'weekly';

export type ScheduleRunOptions = RunOptions & {
  deadlineMinutes?: number | null;
  deadlineAt?: string | null;
};

export type ScheduleRecord = {
  id: string;
  projectId: string;
  name: string;
  action: ScheduleAction;
  scheduleType: ScheduleType;
  timeHhmm: string;
  weekdays: number[];
  onceAt: string | null;
  timezone: string;
  prompt: string;
  options: ScheduleRunOptions;
  enabled: boolean;
  lastFiredKey: string | null;
  lastFiredAt: string | null;
  nextFireAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type ScheduleInput = {
  name?: unknown;
  action?: unknown;
  scheduleType?: unknown;
  timeHhmm?: unknown;
  weekdays?: unknown;
  onceAt?: unknown;
  timezone?: unknown;
  prompt?: unknown;
  options?: unknown;
  enabled?: unknown;
};

export type ScheduleExecutionResult = {
  triggered: boolean;
  skipped: boolean;
  action: ScheduleAction;
  runId: string | null;
  stoppedRunIds: string[];
  schedule: ScheduleRecord;
  message: string;
};

export type ScheduleTickItem = {
  scheduleId: string;
  projectId: string;
  fireKey: string;
  triggered: boolean;
  skipped: boolean;
  action: ScheduleAction;
  runId: string | null;
  stoppedRunIds: string[];
  message: string;
  error?: string;
};

export type ScheduleRecoverySummary = {
  checkedCount: number;
  recoveredCount: number;
  skippedExpiredCount: number;
  disabledOnceCount: number;
};

export type ScheduleWorkflowLike = {
  start: (
    projectId: string,
    text: string,
    previousId?: string,
    consent?: { providers?: unknown; limit?: unknown },
    runOptions?: ScheduleRunOptions,
  ) => string;
  stop: (projectId: string, runId: string) => unknown;
};

type ScheduleRow = {
  id: string;
  project_id: string;
  name: string;
  action: ScheduleAction;
  schedule_type: ScheduleType;
  time_hhmm: string;
  weekdays_json: string;
  once_at: string | null;
  timezone: string;
  prompt: string;
  options_json: string;
  enabled: number;
  last_fired_key: string | null;
  last_fired_at: string | null;
  next_fire_at: string | null;
  created_at: string;
  updated_at: string;
};

type ZonedParts = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: number;
};

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const TIME_HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function defaultSystemTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

export function validateTimezone(value?: unknown): string {
  const candidate = typeof value === 'string' && value.trim() ? value.trim() : defaultSystemTimezone();
  if (candidate.length > 64) {
    throw new StudioError('INVALID_INPUT', '时区名称长度不能超过 64 个字符。');
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: candidate });
    return candidate;
  } catch {
    throw new StudioError('INVALID_INPUT', `不支持的时区：${candidate}`);
  }
}

export function parseTimeHhmm(value: unknown): { timeHhmm: string; hour: number; minute: number } {
  const cleaned = typeof value === 'string' ? value.trim() : '';
  const match = TIME_HHMM_RE.exec(cleaned);
  if (!match) {
    throw new StudioError('INVALID_INPUT', '触发时间格式需为 HH:MM（例如 09:30）。');
  }
  return {
    timeHhmm: cleaned,
    hour: Number(match[1]),
    minute: Number(match[2]),
  };
}

export function formatFireKey(date: Date): string {
  return `${date.toISOString().slice(0, 16)}Z`;
}

function getZonedParts(date: Date, timeZone: string): ZonedParts {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    weekday: 'short',
    hourCycle: 'h23',
  });
  const parts = formatter.formatToParts(date);
  let year = 0;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let second = 0;
  let weekday = 0;
  for (const part of parts) {
    if (part.type === 'year') year = Number(part.value);
    else if (part.type === 'month') month = Number(part.value);
    else if (part.type === 'day') day = Number(part.value);
    else if (part.type === 'hour') hour = Number(part.value) % 24;
    else if (part.type === 'minute') minute = Number(part.value);
    else if (part.type === 'second') second = Number(part.value);
    else if (part.type === 'weekday') weekday = WEEKDAY_MAP[part.value] ?? 0;
  }
  return { year, month, day, hour, minute, second, weekday };
}

function zonedWallTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): Date {
  let utcMs = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  for (let i = 0; i < 3; i++) {
    const actual = getZonedParts(new Date(utcMs), timeZone);
    const actualAsUtc = Date.UTC(
      actual.year,
      actual.month - 1,
      actual.day,
      actual.hour,
      actual.minute,
      actual.second,
      0,
    );
    const diff = targetAsUtc - actualAsUtc;
    if (diff === 0) break;
    utcMs += diff;
  }
  return new Date(utcMs);
}

function addCalendarDays(year: number, month: number, day: number, delta: number): { year: number; month: number; day: number } {
  const normalized = new Date(Date.UTC(year, month - 1, day + delta));
  return {
    year: normalized.getUTCFullYear(),
    month: normalized.getUTCMonth() + 1,
    day: normalized.getUTCDate(),
  };
}

export function computeNextFireAt(
  spec: {
    scheduleType: ScheduleType;
    timeHhmm: string;
    weekdays: number[];
    onceAt: string | null;
    timezone: string;
  },
  fromDate: Date = new Date(),
): string | null {
  const fromMs = fromDate.getTime();
  const tz = validateTimezone(spec.timezone);
  const { hour, minute } = parseTimeHhmm(spec.timeHhmm);

  if (spec.scheduleType === 'once') {
    if (spec.onceAt) {
      const target = new Date(spec.onceAt);
      if (Number.isNaN(target.getTime())) return null;
      return target.getTime() > fromMs ? target.toISOString() : null;
    }
    const nowParts = getZonedParts(fromDate, tz);
    const todayTarget = zonedWallTimeToUtc(nowParts.year, nowParts.month, nowParts.day, hour, minute, tz);
    return todayTarget.getTime() > fromMs ? todayTarget.toISOString() : null;
  }

  const nowParts = getZonedParts(fromDate, tz);

  if (spec.scheduleType === 'daily') {
    for (let offset = 0; offset <= 2; offset++) {
      const date = addCalendarDays(nowParts.year, nowParts.month, nowParts.day, offset);
      const candidate = zonedWallTimeToUtc(date.year, date.month, date.day, hour, minute, tz);
      if (candidate.getTime() > fromMs) {
        return candidate.toISOString();
      }
    }
    return null;
  }

  const allowed = new Set(spec.weekdays.filter(d => Number.isInteger(d) && d >= 0 && d <= 6));
  if (!allowed.size) return null;

  for (let offset = 0; offset <= 8; offset++) {
    const date = addCalendarDays(nowParts.year, nowParts.month, nowParts.day, offset);
    const candidate = zonedWallTimeToUtc(date.year, date.month, date.day, hour, minute, tz);
    if (candidate.getTime() <= fromMs) continue;
    const candidateParts = getZonedParts(candidate, tz);
    if (allowed.has(candidateParts.weekday)) {
      return candidate.toISOString();
    }
  }
  return null;
}

function normalizeWeekdays(value: unknown, scheduleType: ScheduleType): number[] {
  if (scheduleType !== 'weekly') return [];
  if (!Array.isArray(value)) {
    throw new StudioError('INVALID_INPUT', '每周定时规则需要至少选择一个星期。');
  }
  const unique = [...new Set(value.map(Number))]
    .filter(n => Number.isInteger(n) && n >= 0 && n <= 6)
    .sort((a, b) => a - b);
  if (!unique.length) {
    throw new StudioError('INVALID_INPUT', '每周定时规则需要至少选择一个星期（0-6）。');
  }
  return unique;
}

function normalizeScheduleOptions(raw: unknown, action: ScheduleAction): ScheduleRunOptions {
  if (action !== 'start' || !raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const input = raw as Record<string, unknown>;
  const out: ScheduleRunOptions = {};
  if (typeof input.autoWorktree === 'boolean') {
    out.autoWorktree = input.autoWorktree;
  }
  if (typeof input.permissionLevel === 'string' && input.permissionLevel.trim()) {
    out.permissionLevel = input.permissionLevel.trim() as PermissionLevel;
  }
  if (input.customPolicy !== undefined) {
    out.customPolicy = (input.customPolicy ?? null) as CustomPermissionPolicy | null;
  }
  if (typeof input.budgetTier === 'string' && input.budgetTier.trim()) {
    out.budgetTier = input.budgetTier.trim() as BudgetTier;
  }
  if (typeof input.customTokenBudget === 'number' && Number.isFinite(input.customTokenBudget)) {
    out.customTokenBudget = input.customTokenBudget;
  }
  if (input.toolMode !== undefined) {
    out.toolMode = normalizeToolMode(input.toolMode) as ToolMode;
  }
  if (input.allowNativeSubagents !== undefined) {
    out.allowNativeSubagents = Boolean(input.allowNativeSubagents);
  }
  if (input.allowHostWide === true) {
    out.allowHostWide = true;
  }
  if (input.requirePlanApproval === true) {
    out.requirePlanApproval = true;
  }
  if (input.maxReworkRounds !== undefined) {
    if (input.maxReworkRounds === null || input.maxReworkRounds === 'unlimited') {
      out.maxReworkRounds = null;
    } else {
      out.maxReworkRounds = intBetween(Number(input.maxReworkRounds), '自动返工轮次', 0, 20);
    }
  }
  if (input.deadlineMinutes !== undefined && input.deadlineMinutes !== null && input.deadlineMinutes !== '') {
    out.deadlineMinutes = intBetween(Math.trunc(Number(input.deadlineMinutes)), '截止闹钟时长（分钟）', 1, 1440);
  }
  if (typeof input.deadlineAt === 'string' && input.deadlineAt.trim()) {
    const dt = new Date(input.deadlineAt.trim());
    if (Number.isNaN(dt.getTime())) {
      throw new StudioError('INVALID_INPUT', '截止时间格式无效。');
    }
    out.deadlineAt = dt.toISOString();
  }
  return out;
}

function normalizeOnceAt(
  rawOnceAt: unknown,
  scheduleType: ScheduleType,
  timeHhmm: string,
  timezone: string,
  now: Date,
): string | null {
  if (scheduleType !== 'once') return null;
  if (typeof rawOnceAt === 'string' && rawOnceAt.trim()) {
    const dt = new Date(rawOnceAt.trim());
    if (Number.isNaN(dt.getTime())) {
      throw new StudioError('INVALID_INPUT', '单次触发时间格式无效。');
    }
    return dt.toISOString();
  }
  const { hour, minute } = parseTimeHhmm(timeHhmm);
  const nowParts = getZonedParts(now, timezone);
  const todayTarget = zonedWallTimeToUtc(nowParts.year, nowParts.month, nowParts.day, hour, minute, timezone);
  if (todayTarget.getTime() > now.getTime()) {
    return todayTarget.toISOString();
  }
  const tomorrow = addCalendarDays(nowParts.year, nowParts.month, nowParts.day, 1);
  return zonedWallTimeToUtc(tomorrow.year, tomorrow.month, tomorrow.day, hour, minute, timezone).toISOString();
}

function defaultRuleName(scheduleType: ScheduleType, timeHhmm: string, action: ScheduleAction): string {
  const freq = scheduleType === 'once' ? '单次' : scheduleType === 'weekly' ? '每周' : '每天';
  const act = action === 'stop' ? '停止任务' : '开始任务';
  return `${freq} ${timeHhmm} ${act}`;
}

function rowToRecord(row: ScheduleRow): ScheduleRecord {
  let weekdays: number[] = [];
  try {
    const parsed = JSON.parse(row.weekdays_json);
    if (Array.isArray(parsed)) {
      weekdays = parsed.map(Number).filter(n => Number.isInteger(n) && n >= 0 && n <= 6);
    }
  } catch {
    weekdays = [];
  }
  let options: ScheduleRunOptions = {};
  try {
    const parsed = JSON.parse(row.options_json);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      options = parsed as ScheduleRunOptions;
    }
  } catch {
    options = {};
  }
  return {
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    action: row.action,
    scheduleType: row.schedule_type,
    timeHhmm: row.time_hhmm,
    weekdays,
    onceAt: row.once_at,
    timezone: row.timezone,
    prompt: row.prompt,
    options,
    enabled: Boolean(row.enabled),
    lastFiredKey: row.last_fired_key,
    lastFiredAt: row.last_fired_at,
    nextFireAt: row.next_fire_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class ScheduleManager {
  private readonly studio: Studio;
  private readonly workflow: ScheduleWorkflowLike;
  private readonly nowFn: () => Date;
  private readonly intervalMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    studio: Studio,
    workflow: ScheduleWorkflowLike,
    options?: { now?: () => Date; intervalMs?: number },
  ) {
    this.studio = studio;
    this.workflow = workflow;
    this.nowFn = options?.now ?? (() => new Date());
    this.intervalMs = options?.intervalMs ?? 5000;
    this.ensureSchema();
  }

  private ensureSchema() {
    this.studio.store.db.exec(`
      CREATE TABLE IF NOT EXISTS studio_schedules (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        action TEXT NOT NULL CHECK (action IN ('start', 'stop')),
        schedule_type TEXT NOT NULL CHECK (schedule_type IN ('once', 'daily', 'weekly')),
        time_hhmm TEXT NOT NULL,
        weekdays_json TEXT NOT NULL DEFAULT '[]',
        once_at TEXT,
        timezone TEXT NOT NULL,
        prompt TEXT NOT NULL DEFAULT '',
        options_json TEXT NOT NULL DEFAULT '{}',
        enabled INTEGER NOT NULL DEFAULT 1,
        last_fired_key TEXT,
        last_fired_at TEXT,
        next_fire_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_studio_schedules_project
        ON studio_schedules (project_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_studio_schedules_enabled_next
        ON studio_schedules (enabled, next_fire_at);
    `);
  }

  start(): ScheduleRecoverySummary {
    if (this.timer) {
      return { checkedCount: 0, recoveredCount: 0, skippedExpiredCount: 0, disabledOnceCount: 0 };
    }
    const summary = this.recoverOnStartup(this.nowFn());
    this.timer = setInterval(() => {
      try {
        this.tick(this.nowFn());
      } catch (error) {
        console.error('[ScheduleManager] tick failed:', error);
      }
    }, this.intervalMs);
    this.timer.unref();
    return summary;
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  list(projectId: string): ScheduleRecord[] {
    this.studio.project(projectId);
    const rows = this.studio.store.db.prepare(`
      SELECT * FROM studio_schedules
      WHERE project_id = ?
      ORDER BY created_at DESC, rowid DESC
    `).all(projectId) as ScheduleRow[];
    return rows.map(rowToRecord);
  }

  get(projectId: string, scheduleId: string): ScheduleRecord {
    this.studio.project(projectId);
    const row = this.studio.store.db.prepare(`
      SELECT * FROM studio_schedules
      WHERE id = ? AND project_id = ?
    `).get(scheduleId, projectId) as ScheduleRow | undefined;
    if (!row) {
      throw new StudioError('SCHEDULE_NOT_FOUND', '未找到对应的定时规则。');
    }
    return rowToRecord(row);
  }

  create(projectId: string, input: ScheduleInput): ScheduleRecord {
    this.studio.project(projectId);
    const now = this.nowFn();
    const nowIso = now.toISOString();

    const action: ScheduleAction = input.action === 'stop' ? 'stop' : input.action === 'start' ? 'start' : (() => {
      throw new StudioError('INVALID_INPUT', '定时动作仅支持 start 或 stop。');
    })();
    const scheduleType: ScheduleType = input.scheduleType === 'once' || input.scheduleType === 'daily' || input.scheduleType === 'weekly'
      ? input.scheduleType
      : (() => {
        throw new StudioError('INVALID_INPUT', '定时频率仅支持 once、daily 或 weekly。');
      })();

    const { timeHhmm } = parseTimeHhmm(input.timeHhmm);
    const timezone = validateTimezone(input.timezone);
    const weekdays = normalizeWeekdays(input.weekdays, scheduleType);
    const onceAt = normalizeOnceAt(input.onceAt, scheduleType, timeHhmm, timezone, now);
    const prompt = action === 'start'
      ? requiredText(typeof input.prompt === 'string' ? input.prompt : '', '定时任务内容', 4000)
      : '';
    const options = normalizeScheduleOptions(input.options, action);
    const enabled = input.enabled === undefined ? true : Boolean(input.enabled);
    const rawName = typeof input.name === 'string' ? input.name.trim() : '';
    const name = rawName ? requiredText(rawName, '规则名称', 60) : defaultRuleName(scheduleType, timeHhmm, action);

    const nextFireAt = enabled
      ? computeNextFireAt({ scheduleType, timeHhmm, weekdays, onceAt, timezone }, now)
      : null;

    const id = randomUUID();
    this.studio.store.db.prepare(`
      INSERT INTO studio_schedules (
        id, project_id, name, action, schedule_type, time_hhmm, weekdays_json,
        once_at, timezone, prompt, options_json, enabled,
        last_fired_key, last_fired_at, next_fire_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)
    `).run(
      id,
      projectId,
      name,
      action,
      scheduleType,
      timeHhmm,
      JSON.stringify(weekdays),
      onceAt,
      timezone,
      prompt,
      JSON.stringify(options),
      enabled ? 1 : 0,
      nextFireAt,
      nowIso,
      nowIso,
    );

    return this.get(projectId, id);
  }

  update(projectId: string, scheduleId: string, patch: ScheduleInput): ScheduleRecord {
    const existing = this.get(projectId, scheduleId);
    const now = this.nowFn();
    const nowIso = now.toISOString();

    const action: ScheduleAction = patch.action === undefined
      ? existing.action
      : patch.action === 'stop' || patch.action === 'start'
        ? patch.action
        : (() => {
          throw new StudioError('INVALID_INPUT', '定时动作仅支持 start 或 stop。');
        })();

    const scheduleType: ScheduleType = patch.scheduleType === undefined
      ? existing.scheduleType
      : patch.scheduleType === 'once' || patch.scheduleType === 'daily' || patch.scheduleType === 'weekly'
        ? patch.scheduleType
        : (() => {
          throw new StudioError('INVALID_INPUT', '定时频率仅支持 once、daily 或 weekly。');
        })();

    const { timeHhmm } = patch.timeHhmm === undefined
      ? { timeHhmm: existing.timeHhmm }
      : parseTimeHhmm(patch.timeHhmm);

    const timezone = patch.timezone === undefined ? existing.timezone : validateTimezone(patch.timezone);

    const weekdays = patch.weekdays !== undefined
      ? normalizeWeekdays(patch.weekdays, scheduleType)
      : scheduleType === 'weekly'
        ? normalizeWeekdays(existing.weekdays, 'weekly')
        : [];

    const onceAt = scheduleType !== 'once'
      ? null
      : patch.onceAt !== undefined
        ? normalizeOnceAt(patch.onceAt, 'once', timeHhmm, timezone, now)
        : existing.onceAt ?? normalizeOnceAt(null, 'once', timeHhmm, timezone, now);

    const prompt = action === 'start'
      ? requiredText(
        patch.prompt !== undefined ? (typeof patch.prompt === 'string' ? patch.prompt : '') : existing.prompt,
        '定时任务内容',
        4000,
      )
      : '';

    const options = patch.options !== undefined
      ? normalizeScheduleOptions(patch.options, action)
      : action === 'start'
        ? existing.options
        : {};

    const enabled = patch.enabled === undefined ? existing.enabled : Boolean(patch.enabled);

    const name = patch.name !== undefined
      ? (typeof patch.name === 'string' && patch.name.trim()
        ? requiredText(patch.name, '规则名称', 60)
        : defaultRuleName(scheduleType, timeHhmm, action))
      : existing.name;

    const nextFireAt = enabled
      ? computeNextFireAt({ scheduleType, timeHhmm, weekdays, onceAt, timezone }, now)
      : null;

    this.studio.store.db.prepare(`
      UPDATE studio_schedules
      SET name = ?, action = ?, schedule_type = ?, time_hhmm = ?, weekdays_json = ?,
          once_at = ?, timezone = ?, prompt = ?, options_json = ?, enabled = ?,
          next_fire_at = ?, updated_at = ?
      WHERE id = ? AND project_id = ?
    `).run(
      name,
      action,
      scheduleType,
      timeHhmm,
      JSON.stringify(weekdays),
      onceAt,
      timezone,
      prompt,
      JSON.stringify(options),
      enabled ? 1 : 0,
      nextFireAt,
      nowIso,
      scheduleId,
      projectId,
    );

    return this.get(projectId, scheduleId);
  }

  delete(projectId: string, scheduleId: string): { deleted: true; id: string } {
    this.get(projectId, scheduleId);
    this.studio.store.db.prepare(`
      DELETE FROM studio_schedules
      WHERE id = ? AND project_id = ?
    `).run(scheduleId, projectId);
    return { deleted: true, id: scheduleId };
  }

  trigger(projectId: string, scheduleId: string, extraOptions?: { disallowPayg?: boolean }): ScheduleExecutionResult {
    const rule = this.get(projectId, scheduleId);
    const nowIso = this.nowFn().toISOString();
    const outcome = this.executeRuleAction(rule, 'manual', extraOptions);
    this.studio.store.db.prepare(`
      UPDATE studio_schedules
      SET last_fired_at = ?, updated_at = ?
      WHERE id = ? AND project_id = ?
    `).run(nowIso, nowIso, scheduleId, projectId);
    const updated = this.get(projectId, scheduleId);
    return {
      ...outcome,
      schedule: updated,
    };
  }

  recoverOnStartup(now: Date = this.nowFn()): ScheduleRecoverySummary {
    const nowIso = now.toISOString();
    const rows = this.studio.store.db.prepare(`
      SELECT * FROM studio_schedules
      WHERE enabled = 1
    `).all() as ScheduleRow[];

    let recoveredCount = 0;
    let skippedExpiredCount = 0;
    let disabledOnceCount = 0;

    this.studio.store.atomic(() => {
      for (const row of rows) {
        const record = rowToRecord(row);
        if (record.nextFireAt && record.nextFireAt > nowIso) {
          recoveredCount++;
          continue;
        }
        skippedExpiredCount++;
        const nextFireAt = computeNextFireAt(record, now);
        if (record.scheduleType === 'once' && !nextFireAt) {
          disabledOnceCount++;
          this.studio.store.db.prepare(`
            UPDATE studio_schedules
            SET enabled = 0, next_fire_at = NULL, updated_at = ?
            WHERE id = ?
          `).run(nowIso, record.id);
        } else {
          recoveredCount++;
          this.studio.store.db.prepare(`
            UPDATE studio_schedules
            SET next_fire_at = ?, updated_at = ?
            WHERE id = ?
          `).run(nextFireAt, nowIso, record.id);
        }
      }
    });

    return {
      checkedCount: rows.length,
      recoveredCount,
      skippedExpiredCount,
      disabledOnceCount,
    };
  }

  tick(now: Date = this.nowFn()): ScheduleTickItem[] {
    const nowIso = now.toISOString();
    const dueRows = this.studio.store.db.prepare(`
      SELECT * FROM studio_schedules
      WHERE enabled = 1 AND next_fire_at IS NOT NULL AND next_fire_at <= ?
      ORDER BY next_fire_at ASC, rowid ASC
    `).all(nowIso) as ScheduleRow[];

    const results: ScheduleTickItem[] = [];

    for (const candidateRow of dueRows) {
      const claim = this.studio.store.atomic((): { record: ScheduleRecord; fireKey: string } | null => {
        const freshRow = this.studio.store.db.prepare(`
          SELECT * FROM studio_schedules
          WHERE id = ? AND enabled = 1 AND next_fire_at IS NOT NULL AND next_fire_at <= ?
        `).get(candidateRow.id, nowIso) as ScheduleRow | undefined;
        if (!freshRow) return null;

        const record = rowToRecord(freshRow);
        const fireDate = record.nextFireAt ? new Date(record.nextFireAt) : now;
        const fireKey = formatFireKey(Number.isNaN(fireDate.getTime()) ? now : fireDate);
        const nextEnabled = record.scheduleType === 'once' ? 0 : 1;
        const baseForNext = new Date(Math.max(now.getTime(), Number.isNaN(fireDate.getTime()) ? now.getTime() : fireDate.getTime()));
        const nextFireAt = record.scheduleType === 'once'
          ? null
          : computeNextFireAt(record, baseForNext);

        const info = this.studio.store.db.prepare(`
          UPDATE studio_schedules
          SET last_fired_key = ?,
              last_fired_at = ?,
              next_fire_at = ?,
              enabled = ?,
              updated_at = ?
          WHERE id = ?
            AND enabled = 1
            AND next_fire_at = ?
            AND (last_fired_key IS NULL OR last_fired_key != ?)
        `).run(
          fireKey,
          nowIso,
          nextFireAt,
          nextEnabled,
          nowIso,
          record.id,
          freshRow.next_fire_at,
          fireKey,
        );
        if (Number(info.changes) !== 1) return null;
        return { record, fireKey };
      });

      if (!claim) {
        continue;
      }
      const { record, fireKey } = claim;

      try {
        const outcome = this.executeRuleAction(record, 'schedule');
        results.push({
          scheduleId: record.id,
          projectId: record.projectId,
          fireKey,
          triggered: outcome.triggered,
          skipped: outcome.skipped,
          action: record.action,
          runId: outcome.runId,
          stoppedRunIds: outcome.stoppedRunIds,
          message: outcome.message,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.studio.store.event('SCHEDULE_FAILED', {
          scheduleId: record.id,
          action: record.action,
          fireKey,
          error: message,
        }, record.projectId);
        results.push({
          scheduleId: record.id,
          projectId: record.projectId,
          fireKey,
          triggered: false,
          skipped: false,
          action: record.action,
          runId: null,
          stoppedRunIds: [],
          message,
          error: message,
        });
      }
    }

    return results;
  }

  private runningRunIds(projectId: string): string[] {
    const hasRunsTable = Boolean(
      this.studio.store.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='studio_runs'").get(),
    );
    if (!hasRunsTable) return [];
    const rows = this.studio.store.db.prepare(`
      SELECT id FROM studio_runs
      WHERE project_id = ? AND state = 'RUNNING'
      ORDER BY rowid DESC
    `).all(projectId) as Array<{ id: string }>;
    return rows.map(r => r.id);
  }

  private executeRuleAction(
    rule: ScheduleRecord,
    source: 'schedule' | 'manual',
    extraOptions?: { disallowPayg?: boolean },
  ): Omit<ScheduleExecutionResult, 'schedule'> {
    if (rule.action === 'start') {
      const activeIds = this.runningRunIds(rule.projectId);
      if (activeIds.length > 0) {
        const message = '项目当前已有运行中的任务，已跳过重复启动。';
        this.studio.store.event('SCHEDULE_SKIPPED', {
          scheduleId: rule.id,
          action: 'start',
          source,
          reason: 'ALREADY_RUNNING',
          runId: activeIds[0],
        }, rule.projectId);
        return {
          triggered: false,
          skipped: true,
          action: 'start',
          runId: activeIds[0],
          stoppedRunIds: [],
          message,
        };
      }
      try {
        const runId = this.workflow.start(
          rule.projectId,
          rule.prompt,
          undefined,
          undefined,
          {
            ...(rule.options ?? {}),
            unattended: true,
            ...(extraOptions?.disallowPayg ? { disallowPayg: true } : {}),
          },
        );
        const message = source === 'manual'
          ? '已立即执行定时开始规则并启动新轮次。'
          : '已按定时规则自动启动新轮次。';
        this.studio.store.event('SCHEDULE_FIRED', {
          scheduleId: rule.id,
          action: 'start',
          source,
          runId,
        }, rule.projectId);
        return {
          triggered: true,
          skipped: false,
          action: 'start',
          runId,
          stoppedRunIds: [],
          message,
        };
      } catch (error) {
        if (error instanceof StudioError && error.code === 'BUSY') {
          const current = this.runningRunIds(rule.projectId)[0] ?? null;
          const message = '项目当前已有运行中的任务，已跳过重复启动。';
          this.studio.store.event('SCHEDULE_SKIPPED', {
            scheduleId: rule.id,
            action: 'start',
            source,
            reason: 'BUSY',
            runId: current,
          }, rule.projectId);
          return {
            triggered: false,
            skipped: true,
            action: 'start',
            runId: current,
            stoppedRunIds: [],
            message,
          };
        }
        throw error;
      }
    }

    const activeIds = this.runningRunIds(rule.projectId);
    if (!activeIds.length) {
      const message = '当前没有运行中的任务，无需停止。';
      this.studio.store.event('SCHEDULE_SKIPPED', {
        scheduleId: rule.id,
        action: 'stop',
        source,
        reason: 'NOT_RUNNING',
      }, rule.projectId);
      return {
        triggered: false,
        skipped: true,
        action: 'stop',
        runId: null,
        stoppedRunIds: [],
        message,
      };
    }

    const stoppedRunIds: string[] = [];
    for (const runId of activeIds) {
      try {
        this.workflow.stop(rule.projectId, runId);
        stoppedRunIds.push(runId);
      } catch (error) {
        if (error instanceof StudioError && error.code === 'INVALID_STATE') {
          continue;
        }
        throw error;
      }
    }

    if (!stoppedRunIds.length) {
      const message = '当前没有运行中的任务，无需停止。';
      this.studio.store.event('SCHEDULE_SKIPPED', {
        scheduleId: rule.id,
        action: 'stop',
        source,
        reason: 'ALREADY_STOPPED',
      }, rule.projectId);
      return {
        triggered: false,
        skipped: true,
        action: 'stop',
        runId: null,
        stoppedRunIds: [],
        message,
      };
    }

    const message = source === 'manual'
      ? `已立即执行定时停止规则，停止了 ${stoppedRunIds.length} 个运行中的任务。`
      : `已按定时规则自动停止 ${stoppedRunIds.length} 个运行中的任务。`;
    this.studio.store.event('SCHEDULE_FIRED', {
      scheduleId: rule.id,
      action: 'stop',
      source,
      stoppedRunIds,
    }, rule.projectId);
    return {
      triggered: true,
      skipped: false,
      action: 'stop',
      runId: stoppedRunIds[0] ?? null,
      stoppedRunIds,
      message,
    };
  }
}
