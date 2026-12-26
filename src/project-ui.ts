import { randomUUID } from 'node:crypto';
import { requiredText, StudioError } from './types.ts';
import type { Studio } from './studio.ts';

export class ProjectUi {
  private readonly studio: Studio;

  constructor(studio: Studio) {
    this.studio = studio;
    studio.store.db.exec(`
      CREATE TABLE IF NOT EXISTS ui_preferences (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS ui_groups (id TEXT PRIMARY KEY, name TEXT NOT NULL, collapsed INTEGER NOT NULL DEFAULT 0) STRICT;
      CREATE TABLE IF NOT EXISTS ui_projects (
        project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        group_id TEXT REFERENCES ui_groups(id), pinned INTEGER NOT NULL DEFAULT 0,
        archived INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE TABLE IF NOT EXISTS ui_messages (
        id TEXT PRIMARY KEY, source_id TEXT NOT NULL, source_name TEXT NOT NULL,
        target_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        content TEXT NOT NULL, time TEXT NOT NULL, unread INTEGER NOT NULL DEFAULT 1
      ) STRICT;
      CREATE TABLE IF NOT EXISTS ui_read_runs (id TEXT PRIMARY KEY REFERENCES studio_runs(id) ON DELETE CASCADE) STRICT;
      CREATE TABLE IF NOT EXISTS ui_dismissed_alerts (id INTEGER PRIMARY KEY) STRICT;
      CREATE TABLE IF NOT EXISTS ui_member_positions (
        member_id TEXT PRIMARY KEY REFERENCES members(id) ON DELETE CASCADE, x REAL NOT NULL, y REAL NOT NULL
      ) STRICT;
    `);
    if (!studio.store.db.prepare("SELECT 1 FROM pragma_table_info('ui_projects') WHERE name='archived'").get()) {
      studio.store.db.exec('ALTER TABLE ui_projects ADD COLUMN archived INTEGER NOT NULL DEFAULT 0');
    }
  }

  snapshot() {
    const db = this.studio.store.db;
    return {
      prefs: Object.fromEntries(db.prepare('SELECT key,value FROM ui_preferences').all().map(row => [row.key, JSON.parse(String(row.value))])),
      groups: db.prepare('SELECT id,name,collapsed FROM ui_groups ORDER BY rowid').all(),
      projects: db.prepare('SELECT project_id AS projectId, group_id AS groupId, pinned, archived FROM ui_projects').all(),
      messages: db.prepare('SELECT id,source_id AS fromProjectId,source_name AS fromProjectName,target_id AS toProjectId,content,time,unread FROM ui_messages ORDER BY rowid DESC').all(),
      readRuns: db.prepare('SELECT id FROM ui_read_runs').all().map(row => row.id),
      dismissed: db.prepare('SELECT id FROM ui_dismissed_alerts').all().map(row => row.id),
      positions: db.prepare('SELECT member_id AS memberId,x,y FROM ui_member_positions').all(),
    };
  }

  async update(action: string, input: Record<string, unknown>) {
    const db = this.studio.store.db;
    if (action === 'preferences') {
      const keys = ['name','roleTitle','showCompletionPopup','showUnreadBadges','rightRailOpenOnHome','onboardingDone'];
      this.studio.store.atomic(() => {
        for (const key of keys) {
          const value = input[key];
          if (key.startsWith('show') || key === 'rightRailOpenOnHome' || key === 'onboardingDone') {
            if (typeof value !== 'boolean') continue;
          } else if (typeof value !== 'string' || value.length > 100) continue;
          db.prepare('INSERT INTO ui_preferences VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, JSON.stringify(value));
        }
      });
    } else if (action === 'groups') {
      if (typeof input.id === 'string') {
        if (!db.prepare('UPDATE ui_groups SET collapsed=? WHERE id=?').run(Number(Boolean(input.collapsed)), input.id).changes) {
          throw new StudioError('NOT_FOUND','未找到分组。');
        }
      } else {
        db.prepare('INSERT INTO ui_groups(id,name) VALUES (?,?)').run(randomUUID(), requiredText(input.name as string, '分组名称', 80));
      }
    } else if (action === 'dismiss') {
      if (!Number.isInteger(input.id) || Number(input.id) < 1) throw new StudioError('INVALID_INPUT','无效的提醒编号。');
      db.prepare('INSERT OR IGNORE INTO ui_dismissed_alerts VALUES (?)').run(Number(input.id));
    } else {
      const project = this.studio.project(String(input.projectId ?? ''));
      if (action === 'project') {
        const current = db.prepare('SELECT group_id,pinned,archived FROM ui_projects WHERE project_id=?').get(project.id);
        const group = input.groupId === undefined ? (current?.group_id ?? null) : input.groupId;
        if (group !== null && (typeof group !== 'string' || !db.prepare('SELECT 1 FROM ui_groups WHERE id=?').get(group))) throw new StudioError('NOT_FOUND','未找到分组。');
        const archived = typeof input.archived === 'boolean' ? Number(input.archived) : Number(current?.archived ?? 0);
        const pinned = archived ? 0 : (typeof input.pinned === 'boolean' ? Number(input.pinned) : Number(current?.pinned ?? 0));
        db.prepare('INSERT INTO ui_projects(project_id,group_id,pinned,archived) VALUES (?,?,?,?) ON CONFLICT(project_id) DO UPDATE SET group_id=excluded.group_id,pinned=excluded.pinned,archived=excluded.archived')
          .run(project.id, group, pinned, archived);
      } else if (action === 'message') {
        const target = this.studio.project(String(input.toProjectId ?? ''));
        if (target.id === project.id) throw new StudioError('INVALID_INPUT','请另选一个接收项目。');
        db.prepare('INSERT INTO ui_messages(id,source_id,source_name,target_id,content,time) VALUES (?,?,?,?,?,?)')
          .run(randomUUID(), project.id, project.name, target.id, requiredText(input.content as string, '项目消息', 6000), new Date().toISOString());
      } else if (action === 'read') {
        if (input.runId != null) {
          if (!db.prepare("SELECT 1 FROM studio_runs WHERE project_id=? AND id=? AND state IN ('COMPLETED','APPROVED','REJECTED')").get(project.id, String(input.runId))) {
            throw new StudioError('NOT_FOUND','找不到该项目中的交付成果。');
          }
          db.prepare('INSERT OR IGNORE INTO ui_read_runs VALUES (?)').run(String(input.runId));
        } else {
          db.prepare('UPDATE ui_messages SET unread=0 WHERE target_id=?').run(project.id);
        }
      } else if (action === 'position') {
        const member = this.studio.store.member(project.id, String(input.memberId ?? ''));
        if (!member || typeof input.x !== 'number' || typeof input.y !== 'number' || !Number.isFinite(input.x) || !Number.isFinite(input.y)) {
          throw new StudioError('INVALID_INPUT','成员位置无效。');
        }
        db.prepare('INSERT INTO ui_member_positions VALUES (?,?,?) ON CONFLICT(member_id) DO UPDATE SET x=excluded.x,y=excluded.y')
          .run(member.id, input.x, input.y);
      } else throw new StudioError('NOT_FOUND', '未找到对应设置。');
    }
    return this.snapshot();
  }
}
