// Reminders the user sets on purpose: several at once, each with its own countdown. They live in the MESH database, so
// the desktop and a paired phone show the same list, and dismissing one anywhere dismisses it everywhere.
// Clients get the server's clock with the list and count down from it, so a phone with a wrong clock still agrees.
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { StudioError } from './types.ts';

export type Reminder = {
  id: string; title: string; dueAt: string; projectId: string | null; createdAt: string;
  // due: the time has come and nobody has dismissed it yet.
  due: boolean;
};

const maxActive = 50;
const maxAheadMs = 30 * 24 * 60 * 60_000;
type Row = { id: string; title: string; due_at: number; project_id: string | null; created_at: number };

export class Reminders {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    db.exec(`CREATE TABLE IF NOT EXISTS studio_reminders (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, due_at INTEGER NOT NULL, project_id TEXT, created_at INTEGER NOT NULL,
      dismissed_at INTEGER)`);
  }

  list(now = Date.now()) {
    const rows = this.db.prepare('SELECT id, title, due_at, project_id, created_at FROM studio_reminders WHERE dismissed_at IS NULL ORDER BY due_at, created_at')
      .all() as Row[];
    return { now: new Date(now).toISOString(), reminders: rows.map(row => this.view(row, now)) };
  }

  create(input: unknown, now = Date.now()) {
    const value = input && typeof input === 'object' ? input as Record<string, unknown> : {};
    const title = typeof value.title === 'string' ? value.title.trim().replace(/\s+/g, ' ') : '';
    if (!title || title.length > 120) throw new StudioError('INVALID_INPUT', '提醒内容请填写 1 到 120 个字。');
    let due = NaN;
    if (value.minutes !== undefined) {
      const minutes = Number(value.minutes);
      if (!Number.isInteger(minutes) || minutes < 1 || minutes > 43_200) throw new StudioError('INVALID_INPUT', '提醒时间请填写 1 到 43200 分钟。');
      due = now + minutes * 60_000;
    } else if (typeof value.dueAt === 'string') {
      due = Date.parse(value.dueAt);
    }
    if (!Number.isFinite(due) || due <= now) throw new StudioError('INVALID_INPUT', '提醒时间必须是将来的时间。');
    if (due - now > maxAheadMs) throw new StudioError('INVALID_INPUT', '提醒最多设在 30 天以内。');
    const projectId = typeof value.projectId === 'string' && /^[a-f0-9-]{1,64}$/.test(value.projectId) ? value.projectId : null;
    const active = (this.db.prepare('SELECT COUNT(*) AS n FROM studio_reminders WHERE dismissed_at IS NULL').get() as { n: number }).n;
    if (active >= maxActive) throw new StudioError('INVALID_INPUT', '最多同时保留 ' + maxActive + ' 个提醒，请先关掉一些。');
    const row: Row = { id: randomUUID(), title, due_at: due, project_id: projectId, created_at: now };
    this.db.prepare('INSERT INTO studio_reminders (id, title, due_at, project_id, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(row.id, row.title, row.due_at, row.project_id, row.created_at);
    return this.view(row, now);
  }

  dismiss(id: string, now = Date.now()) {
    this.require(id);
    this.db.prepare('UPDATE studio_reminders SET dismissed_at = ? WHERE id = ? AND dismissed_at IS NULL').run(now, id);
    return this.list(now);
  }

  snooze(id: string, minutesInput: unknown, now = Date.now()) {
    this.require(id);
    const minutes = Number(minutesInput ?? 10);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) throw new StudioError('INVALID_INPUT', '稍后提醒请填写 1 到 1440 分钟。');
    this.db.prepare('UPDATE studio_reminders SET due_at = ?, dismissed_at = NULL WHERE id = ?').run(now + minutes * 60_000, id);
    return this.list(now);
  }

  remove(id: string, now = Date.now()) {
    this.require(id);
    this.db.prepare('DELETE FROM studio_reminders WHERE id = ?').run(id);
    return this.list(now);
  }

  private require(id: string) {
    if (!this.db.prepare('SELECT 1 FROM studio_reminders WHERE id = ?').get(id)) throw new StudioError('NOT_FOUND', '这个提醒已不存在。');
  }

  private view(row: Row, now: number): Reminder {
    return { id: row.id, title: row.title, dueAt: new Date(row.due_at).toISOString(), projectId: row.project_id,
      createdAt: new Date(row.created_at).toISOString(), due: row.due_at <= now };
  }
}
