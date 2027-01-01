import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { externalProviders, StudioError } from './types.ts';
import type {
  AccountBinding,
  DeliverableApprovalMeta,
  DeliverableVersion,
  DeliverableVersionSummary,
  Member,
  Model,
  Project,
  Provider,
  StaffingPool,
  StepOperation,
  StepOperationAction,
  StepOperationStatus,
} from './types.ts';

const memberColumns = 'id, project_id AS projectId, name, role, function, model_id AS modelId, leader_id AS leaderId, effort';
const modelColumns = 'id, name, COALESCE((SELECT provider FROM model_provider_extensions WHERE model_id=models.id), models.provider) AS provider, model, port, temperature, max_output AS maxOutput, timeout_ms AS timeoutMs';
const projectColumns = 'id, name, goal, workspace_dir AS workspaceDir, work_mode AS workMode, instructions, auto_staffing AS autoStaffing, COALESCE(auto_fallback_explicit, CASE WHEN auto_fallback_accounts = 1 OR (work_mode = \'work\' AND workspace_dir IS NOT NULL) THEN 1 ELSE 0 END) AS autoFallbackAccounts, staffing_pool_json AS staffingPoolJson';
type ProjectRow = Omit<Project, 'autoStaffing' | 'autoFallbackAccounts' | 'staffingPool'> & {
  autoStaffing: number; autoFallbackAccounts: number; staffingPoolJson: string | null;
};
const staffingText = (value: unknown, max: number) => typeof value === 'string' && value.trim() && value.length <= max ? value.trim() : null;
// A NULL / unreadable column means the project never chose a pool: keep the backward compatible 'auto' mode.
export function parseStaffingPool(raw: unknown): StaffingPool {
  let data: { mode?: unknown; candidates?: unknown; fillAll?: unknown } = {};
  if (typeof raw === 'string' && raw) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') data = parsed;
    } catch {}
  }
  return normalizeStaffingPool(data);
}
function normalizeStaffingPool(data: { mode?: unknown; candidates?: unknown; fillAll?: unknown }): StaffingPool {
  const candidates: AccountBinding[] = [];
  for (const item of Array.isArray(data.candidates) ? data.candidates : []) {
    const providerId = staffingText(item?.providerId, 64);
    const accountId = staffingText(item?.accountId, 128);
    const modelId = staffingText(item?.modelId, 200);
    const effort = staffingText(item?.effort, 32);
    if (providerId && accountId && modelId && effort) candidates.push({ providerId: providerId as Provider, accountId, modelId, effort });
  }
  const mode = data.mode === 'pool' ? 'pool' : 'auto';
  return { mode, candidates, ...(mode === 'pool' && data.fillAll === true ? { fillAll: true } : {}) };
}
const projectFromRow = ({ staffingPoolJson, ...row }: ProjectRow): Project => ({
  enableReview: false, enableSummary: false, allowedExternalPaths: [], pluginManifests: [],
  ...row,
  autoStaffing: row.autoStaffing === 1,
  autoFallbackAccounts: row.autoFallbackAccounts === 1,
  staffingPool: parseStaffingPool(staffingPoolJson),
});
const registeredProviders = ['mock', 'ollama', ...externalProviders].map(id => `'${id}'`).join(', ');
// v3. Providers added after a database was created (compatible-api, grok-build, ACP harnesses deepseek-harness /
// minimax-code) are NOT added to the models.provider CHECK by rebuilding the table: their rows are stored with the
// 'mock' placeholder and the real provider lives in model_provider_extensions (see Studio.saveModel / modelColumns).
// This keeps existing v3 databases readable by older builds and needs no table rebuild.
export const SCHEMA_VERSION = 3;
const deliverableColumns = `id, project_id AS projectId, run_id AS runId, version_no AS versionNo,
  rework_round AS reworkRound, commit_hash AS commitHash, summary, review_status AS reviewStatus, created_at AS createdAt,
  json_array_length(changed_files_json) AS changedFileCount, json_extract(test_evidence_json, '$.summary') AS testSummary,
  json_extract(approval_meta_json, '$.review.method') AS checkMethod`;
const modelSchema = `(
  id TEXT PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE,
  provider TEXT NOT NULL CHECK (provider IN (${registeredProviders})),
  model TEXT NOT NULL, port INTEGER NOT NULL CHECK (port BETWEEN 1 AND 65535),
  temperature REAL NOT NULL CHECK (temperature BETWEEN 0 AND 2),
  max_output INTEGER NOT NULL CHECK (max_output BETWEEN 1 AND 8192),
  timeout_ms INTEGER NOT NULL CHECK (timeout_ms BETWEEN 100 AND 300000)
) STRICT`;

export class Store {
  readonly db: DatabaseSync;
  private transactionDepth = 0;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL;');
    if ([1, 2].includes(Number(this.db.prepare('PRAGMA user_version').get()?.user_version))) this.migrateModels();
    this.atomic(() => {
      const version = Number(this.db.prepare('PRAGMA user_version').get()?.user_version);
      if (version === SCHEMA_VERSION) {
        if (!this.db.prepare("SELECT 1 FROM pragma_table_info('members') WHERE name='effort'").get()) {
          this.db.exec("ALTER TABLE members ADD COLUMN effort TEXT CHECK (effort IN ('low','medium','high'))");
        }
        if (!this.db.prepare("SELECT 1 FROM pragma_table_info('members') WHERE name='archived'").get()) {
          this.db.exec('ALTER TABLE members ADD COLUMN archived INTEGER NOT NULL DEFAULT 0');
        }
        if (!this.db.prepare("SELECT 1 FROM pragma_table_info('projects') WHERE name='sort_order'").get()) {
          this.db.exec('ALTER TABLE projects ADD COLUMN sort_order INTEGER');
        }
        if (!this.db.prepare("SELECT 1 FROM pragma_table_info('projects') WHERE name='workspace_dir'").get()) {
          this.db.exec('ALTER TABLE projects ADD COLUMN workspace_dir TEXT');
        }
        if (!this.db.prepare("SELECT 1 FROM pragma_table_info('projects') WHERE name='work_mode'").get()) {
          this.db.exec("ALTER TABLE projects ADD COLUMN work_mode TEXT NOT NULL DEFAULT 'chat' CHECK (work_mode IN ('chat','work'))");
        }
        if (!this.db.prepare("SELECT 1 FROM pragma_table_info('projects') WHERE name='instructions'").get()) {
          this.db.exec('ALTER TABLE projects ADD COLUMN instructions TEXT');
        }
        if (!this.db.prepare("SELECT 1 FROM pragma_table_info('projects') WHERE name='auto_staffing'").get()) {
          this.db.exec('ALTER TABLE projects ADD COLUMN auto_staffing INTEGER NOT NULL DEFAULT 0');
        }
        if (!this.db.prepare("SELECT 1 FROM pragma_table_info('projects') WHERE name='auto_fallback_accounts'").get()) {
          this.db.exec('ALTER TABLE projects ADD COLUMN auto_fallback_accounts INTEGER NOT NULL DEFAULT 0');
        }
        if (!this.db.prepare("SELECT 1 FROM pragma_table_info('projects') WHERE name='auto_fallback_explicit'").get()) {
          this.db.exec('ALTER TABLE projects ADD COLUMN auto_fallback_explicit INTEGER');
        }
        if (!this.db.prepare("SELECT 1 FROM pragma_table_info('projects') WHERE name='staffing_pool_json'").get()) {
          this.db.exec('ALTER TABLE projects ADD COLUMN staffing_pool_json TEXT');
        }
        if (!this.db.prepare("SELECT 1 FROM pragma_table_info('calls') WHERE name='cached_tokens'").get()) {
          this.db.exec('ALTER TABLE calls ADD COLUMN cached_tokens INTEGER');
        }
        if (!this.db.prepare("SELECT 1 FROM pragma_table_info('calls') WHERE name='cost_usd'").get()) {
          this.db.exec('ALTER TABLE calls ADD COLUMN cost_usd REAL');
        }
        return;
      }
      if (version !== 0) throw new StudioError('DATABASE_VERSION', '此数据库由更高版本的 AI Studio 创建。');

      this.db.exec(`
        CREATE TABLE projects (
          id TEXT PRIMARY KEY, name TEXT NOT NULL, goal TEXT NOT NULL, sort_order INTEGER,
          workspace_dir TEXT, work_mode TEXT NOT NULL DEFAULT 'chat' CHECK (work_mode IN ('chat','work')),
          instructions TEXT, auto_staffing INTEGER NOT NULL DEFAULT 0, auto_fallback_accounts INTEGER NOT NULL DEFAULT 0,
          auto_fallback_explicit INTEGER, staffing_pool_json TEXT
        ) STRICT;
        CREATE TABLE models ${modelSchema};
        CREATE TABLE members (
          id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
          name TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('GENERAL_LEADER', 'REVIEWER', 'LEADER', 'PARTICIPANT')),
          function TEXT NOT NULL, model_id TEXT NOT NULL REFERENCES models(id),
          leader_id TEXT,
          effort TEXT CHECK (effort IN ('low','medium','high')),
          archived INTEGER NOT NULL DEFAULT 0,
          UNIQUE (project_id, id),
          FOREIGN KEY (project_id, leader_id) REFERENCES members(project_id, id),
          CHECK ((role = 'PARTICIPANT' AND leader_id IS NOT NULL)
            OR (role != 'PARTICIPANT' AND leader_id IS NULL))
        ) STRICT;
        CREATE UNIQUE INDEX project_officer ON members (project_id, role)
          WHERE role IN ('GENERAL_LEADER', 'REVIEWER');
        CREATE TABLE calls (
          id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), member_id TEXT NOT NULL,
          member_name TEXT NOT NULL, role TEXT NOT NULL, model_id TEXT NOT NULL, model_name TEXT NOT NULL,
          provider TEXT NOT NULL, model TEXT NOT NULL, started_at TEXT NOT NULL,
          finished_at TEXT, status TEXT NOT NULL CHECK (status IN ('RUNNING', 'SUCCEEDED', 'FAILED')),
          attempts INTEGER NOT NULL DEFAULT 0, input_tokens INTEGER, output_tokens INTEGER,
          cached_tokens INTEGER, cost_usd REAL, error_code TEXT,
          error_message TEXT, FOREIGN KEY (project_id, member_id) REFERENCES members(project_id, id)
        ) STRICT;
        CREATE INDEX project_calls ON calls (project_id, started_at);
        CREATE TABLE events (
          seq INTEGER PRIMARY KEY, project_id TEXT REFERENCES projects(id),
          kind TEXT NOT NULL, detail TEXT NOT NULL, created_at TEXT NOT NULL
        ) STRICT;
        INSERT INTO models VALUES ('builtin-mock', '内置模拟模型', 'mock', 'mock-v1', 11434, 0, 256, 10000);
        PRAGMA user_version=${SCHEMA_VERSION};
      `);
    });
    this.db.exec(`
      DROP INDEX IF EXISTS project_officer;
      CREATE UNIQUE INDEX project_officer ON members(project_id,role)
        WHERE archived=0 AND role IN ('GENERAL_LEADER','REVIEWER');
    `);
    this.db.exec('CREATE TABLE IF NOT EXISTS model_provider_extensions (model_id TEXT PRIMARY KEY REFERENCES models(id) ON DELETE CASCADE, provider TEXT NOT NULL) STRICT');
  }

  initializeRunWorktrees() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS studio_run_worktrees (
        run_id TEXT PRIMARY KEY REFERENCES studio_runs(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        base_commit TEXT NOT NULL, base_branch TEXT NOT NULL, repo_path TEXT NOT NULL,
        branch_name TEXT NOT NULL, worktree_path TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('active','merged','conflict','discarded','preserved')),
        conflict_files_json TEXT NOT NULL DEFAULT '[]', merge_preview_json TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      ) STRICT;
    `);
  }

  initializeDeliverables() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS studio_deliverable_versions (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        run_id TEXT NOT NULL REFERENCES studio_runs(id) ON DELETE CASCADE,
        version_no INTEGER NOT NULL CHECK (version_no > 0),
        rework_round INTEGER NOT NULL CHECK (rework_round >= 0),
        commit_hash TEXT, summary TEXT NOT NULL, changed_files_json TEXT NOT NULL,
        diff_text TEXT NOT NULL, test_evidence_json TEXT NOT NULL,
        review_status TEXT NOT NULL DEFAULT 'pending' CHECK (review_status IN ('pending','approved','rejected')),
        approval_meta_json TEXT NOT NULL, created_at TEXT NOT NULL,
        diff_truncated INTEGER NOT NULL DEFAULT 0 CHECK (diff_truncated IN (0,1)),
        UNIQUE (project_id, run_id, version_no), UNIQUE (project_id, run_id, rework_round)
      ) STRICT;
    `);
  }

  deliverables(projectId: string, runId: string): DeliverableVersionSummary[] {
    return this.db.prepare(`
      SELECT ${deliverableColumns} FROM studio_deliverable_versions
      WHERE project_id=? AND run_id=? ORDER BY version_no DESC
    `).all(projectId, runId) as DeliverableVersionSummary[];
  }

  deliverable(projectId: string, runId: string, key: { versionNo: number } | { reworkRound: number }): DeliverableVersion | undefined {
    const byVersion = 'versionNo' in key;
    const row = this.db.prepare(`
      SELECT ${deliverableColumns}, changed_files_json, diff_text, diff_truncated, test_evidence_json, approval_meta_json
      FROM studio_deliverable_versions WHERE project_id=? AND run_id=? AND ${byVersion ? 'version_no' : 'rework_round'}=?
    `).get(projectId, runId, byVersion ? key.versionNo : key.reworkRound) as (DeliverableVersionSummary & {
      changed_files_json: string; diff_text: string; diff_truncated: number; test_evidence_json: string; approval_meta_json: string;
    }) | undefined;
    if (!row) return;
    const { changed_files_json, diff_text, diff_truncated, test_evidence_json, approval_meta_json, ...summary } = row;
    return {
      ...summary, changedFiles: JSON.parse(changed_files_json), diffText: diff_text, diffTruncated: Boolean(diff_truncated),
      testEvidence: JSON.parse(test_evidence_json), approvalMeta: JSON.parse(approval_meta_json),
    };
  }

  createDeliverable(input: Omit<DeliverableVersion, keyof DeliverableVersionSummary> &
    Pick<DeliverableVersionSummary, 'projectId' | 'runId' | 'reworkRound' | 'commitHash' | 'summary'>) {
    const { projectId, runId } = input;
    return this.atomic(() => {
      const versionNo = Number(this.db.prepare(`
        SELECT COALESCE(MAX(version_no), 0) + 1 AS next FROM studio_deliverable_versions WHERE project_id=? AND run_id=?
      `).get(projectId, runId)?.next);
      this.db.prepare(`
        INSERT INTO studio_deliverable_versions
          (id, project_id, run_id, version_no, rework_round, commit_hash, summary, changed_files_json, diff_text,
           diff_truncated, test_evidence_json, approval_meta_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(randomUUID(), projectId, runId, versionNo, input.reworkRound, input.commitHash, input.summary,
        JSON.stringify(input.changedFiles), input.diffText, Number(input.diffTruncated), JSON.stringify(input.testEvidence),
        JSON.stringify(input.approvalMeta), new Date().toISOString());
      return this.deliverable(projectId, runId, { versionNo })!;
    });
  }

  reviewDeliverable(version: DeliverableVersion, review: NonNullable<DeliverableApprovalMeta['review']>) {
    const updated = this.db.prepare(`
      UPDATE studio_deliverable_versions SET review_status=?, approval_meta_json=?
      WHERE id=? AND project_id=? AND run_id=? AND version_no=? AND commit_hash IS ?
        AND approval_meta_json=? AND review_status='pending'
    `).run(review.decision === 'APPROVE' ? 'approved' : 'rejected', JSON.stringify({ ...version.approvalMeta, review }),
      version.id, version.projectId, version.runId, version.versionNo, version.commitHash, JSON.stringify(version.approvalMeta));
    if (!updated.changes) throw new StudioError('DELIVERABLE_REVIEW_MISMATCH', '审查对应的交付版本或快照已变化。');
  }

  initializeStepOperations() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS studio_step_operations (
        op_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES studio_runs(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        step_key TEXT NOT NULL,
        action_type TEXT NOT NULL CHECK (action_type IN ('file_write','file_delete','command','external_call','step_exec')),
        target_path TEXT NOT NULL,
        expected_hash TEXT,
        status TEXT NOT NULL CHECK (status IN ('started','committed','verified','uncertain','failed')),
        result_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS project_step_operations ON studio_step_operations (project_id, run_id, created_at);
    `);
  }

  private mapStepOperation(row: Record<string, unknown>): StepOperation {
    let result: Record<string, unknown> | null = null;
    if (typeof row.result_json === 'string' && row.result_json) {
      try { result = JSON.parse(row.result_json) as Record<string, unknown>; } catch {}
    }
    return {
      opId: String(row.op_id),
      runId: String(row.run_id),
      projectId: String(row.project_id),
      stepKey: String(row.step_key),
      actionType: row.action_type as StepOperationAction,
      targetPath: String(row.target_path),
      expectedHash: typeof row.expected_hash === 'string' ? row.expected_hash : null,
      status: row.status as StepOperationStatus,
      result,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  stepOperation(opId: string): StepOperation | undefined {
    const row = this.db.prepare('SELECT * FROM studio_step_operations WHERE op_id=?').get(opId) as Record<string, unknown> | undefined;
    return row ? this.mapStepOperation(row) : undefined;
  }

  stepOperations(projectId: string, runId: string): StepOperation[] {
    const rows = this.db.prepare(
      'SELECT * FROM studio_step_operations WHERE project_id=? AND run_id=? ORDER BY rowid ASC',
    ).all(projectId, runId) as Array<Record<string, unknown>>;
    return rows.map(row => this.mapStepOperation(row));
  }

  startStepOperation(input: {
    opId?: string;
    runId: string;
    projectId: string;
    stepKey: string;
    actionType: StepOperationAction;
    targetPath: string;
    expectedHash?: string | null;
    result?: Record<string, unknown> | null;
  }): StepOperation {
    const opId = input.opId || randomUUID();
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO studio_step_operations
        (op_id, run_id, project_id, step_key, action_type, target_path, expected_hash, status, result_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'started', ?, ?, ?)
      ON CONFLICT(op_id) DO UPDATE SET
        expected_hash = excluded.expected_hash,
        status = 'started',
        result_json = excluded.result_json,
        updated_at = excluded.updated_at
    `).run(
      opId,
      input.runId,
      input.projectId,
      input.stepKey,
      input.actionType,
      input.targetPath,
      input.expectedHash ?? null,
      input.result ? JSON.stringify(input.result) : null,
      now,
      now,
    );
    return this.stepOperation(opId)!;
  }

  finishStepOperation(opId: string, status: Exclude<StepOperationStatus, 'started'>, result?: Record<string, unknown> | null): StepOperation | undefined {
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE studio_step_operations
      SET status=?, result_json=?, updated_at=?
      WHERE op_id=?
    `).run(status, result ? JSON.stringify(result) : null, now, opId);
    return this.stepOperation(opId);
  }

  reconcileStepOperations(projectId: string, runId: string, workDir: string | null): {
    verified: StepOperation[];
    uncertain: StepOperation[];
    failed: StepOperation[];
  } {
    const pending = this.stepOperations(projectId, runId).filter(op => op.status === 'started');
    const verified: StepOperation[] = [];
    const uncertain: StepOperation[] = [];
    const failed: StepOperation[] = [];
    for (const op of pending) {
      if (op.actionType === 'file_write' || op.actionType === 'file_delete') {
        const targetAbs = isAbsolute(op.targetPath)
          ? op.targetPath
          : (workDir ? resolve(workDir, op.targetPath) : null);
        if (!targetAbs) {
          const updated = this.finishStepOperation(op.opId, 'uncertain', {
            ...(op.result || {}),
            reason: '缺少工作目录，无法核对磁盘写入状态',
          })!;
          uncertain.push(updated);
          continue;
        }
        if (op.actionType === 'file_delete') {
          if (!existsSync(targetAbs)) {
            const updated = this.finishStepOperation(op.opId, 'verified', {
              ...(op.result || {}),
              reconciled: true,
              skippedDuplicate: true,
              reason: '目标文件已不存在，确认删除已完成并跳过重复执行',
            })!;
            verified.push(updated);
          } else {
            const updated = this.finishStepOperation(op.opId, 'failed', {
              ...(op.result || {}),
              reconciled: true,
              reason: '目标文件仍在磁盘上，可安全重试删除',
            })!;
            failed.push(updated);
          }
          continue;
        }
        if (existsSync(targetAbs)) {
          try {
            const actualHash = createHash('sha256').update(readFileSync(targetAbs)).digest('hex');
            if (!op.expectedHash || op.expectedHash === actualHash) {
              const updated = this.finishStepOperation(op.opId, 'verified', {
                ...(op.result || {}),
                reconciled: true,
                skippedDuplicate: true,
                actualHash,
                reason: op.expectedHash ? '磁盘文件哈希与预期一致，确认写入已完成并跳过重复执行' : '目标文件已存在，确认写入完成',
              })!;
              verified.push(updated);
              continue;
            }
          } catch {}
        }
        const updated = this.finishStepOperation(op.opId, 'failed', {
          ...(op.result || {}),
          reconciled: true,
          reason: '磁盘未检测到预期写入内容，允许重新执行',
        })!;
        failed.push(updated);
      } else {
        const updated = this.finishStepOperation(op.opId, 'uncertain', {
          ...(op.result || {}),
          reconciled: true,
          requiresHumanConfirmation: true,
          reason: '外部调用或命令在中断前未确认结果，已转人工确认以防重复执行',
        })!;
        uncertain.push(updated);
      }
    }
    return { verified, uncertain, failed };
  }

  private migrateModels() {
    this.db.exec('PRAGMA foreign_keys=OFF');
    try {
      this.atomic(() => {
        if (![1, 2].includes(Number(this.db.prepare('PRAGMA user_version').get()?.user_version))) return;
        if (this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='studio_runs' AND type='table'").get()
          && this.db.prepare("SELECT 1 FROM studio_runs WHERE state='RUNNING' LIMIT 1").get()) {
          throw new StudioError('DATABASE_BUSY','旧版本还有项目正在执行，请等它结束后重新打开 AI Studio。');
        }
        this.db.exec(`
          CREATE TABLE models_next ${modelSchema};
          INSERT INTO models_next SELECT * FROM models;
          DROP TABLE models;
          ALTER TABLE models_next RENAME TO models;
          PRAGMA user_version=3;
        `);
        if (this.db.prepare('PRAGMA foreign_key_check').get()) throw new StudioError('DATABASE_MIGRATION', '模型配置升级未通过完整性检查。');
      });
    } finally {
      this.db.exec('PRAGMA foreign_keys=ON');
    }
  }

  atomic<T>(work: () => T): T {
    const nested = this.transactionDepth > 0;
    const savepoint = `studio_tx_${this.transactionDepth}`;
    this.db.exec(nested ? `SAVEPOINT ${savepoint}` : 'BEGIN IMMEDIATE');
    this.transactionDepth++;
    try {
      const result = work();
      this.db.exec(nested ? `RELEASE ${savepoint}` : 'COMMIT');
      return result;
    } catch (error) {
      this.db.exec(nested ? `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}` : 'ROLLBACK');
      throw error;
    } finally {
      this.transactionDepth--;
    }
  }

  event(kind: string, detail: object, projectId: string | null = null) {
    this.db.prepare('INSERT INTO events (project_id, kind, detail, created_at) VALUES (?, ?, ?, ?)')
      .run(projectId, kind, JSON.stringify(detail), new Date().toISOString());
  }

  projects() {
    const rows = this.db.prepare(`SELECT ${projectColumns} FROM projects ORDER BY COALESCE(sort_order, 2147483647) ASC, rowid DESC`).all() as ProjectRow[];
    return rows.map(projectFromRow);
  }

  project(id: string) {
    const row = this.db.prepare(`SELECT ${projectColumns} FROM projects WHERE id=?`).get(id) as ProjectRow | undefined;
    return row && projectFromRow(row);
  }

  setAutoStaffing(projectId: string, enabled: boolean) {
    if (typeof enabled !== 'boolean') throw new StudioError('INVALID_INPUT', '请选择开启或关闭自动增员。');
    return this.atomic(() => {
      const current = this.project(projectId);
      if (!current) throw new StudioError('PROJECT_NOT_FOUND', '未找到项目。');
      if (current.autoStaffing === enabled) return current;
      this.db.prepare('UPDATE projects SET auto_staffing=? WHERE id=?').run(Number(enabled), projectId);
      this.event('PROJECT_AUTO_STAFFING_UPDATED', { enabled }, projectId);
      return { ...current, autoStaffing: enabled };
    });
  }

  setAutoFallbackAccounts(projectId: string, enabled: boolean) {
    if (typeof enabled !== 'boolean') throw new StudioError('INVALID_INPUT', '请选择开启或关闭自动借用备用账号。');
    return this.atomic(() => {
      const current = this.project(projectId);
      if (!current) throw new StudioError('PROJECT_NOT_FOUND', '未找到项目。');
      this.db.prepare('UPDATE projects SET auto_fallback_accounts=?, auto_fallback_explicit=? WHERE id=?')
        .run(Number(enabled), Number(enabled), projectId);
      if (current.autoFallbackAccounts === enabled) return current;
      this.event('PROJECT_AUTO_FALLBACK_ACCOUNTS_UPDATED', { enabled }, projectId);
      return { ...current, autoFallbackAccounts: enabled };
    });
  }

  // Validation (account exists, model offered, effort supported) lives in Studio.setStaffingPool.
  setStaffingPool(projectId: string, pool: StaffingPool) {
    return this.atomic(() => {
      const current = this.project(projectId);
      if (!current) throw new StudioError('PROJECT_NOT_FOUND', '未找到项目。');
      const normalized = normalizeStaffingPool(pool ?? {});
      this.db.prepare('UPDATE projects SET staffing_pool_json=? WHERE id=?').run(JSON.stringify(normalized), projectId);
      this.event('PROJECT_STAFFING_POOL_UPDATED', normalized, projectId);
      return { ...current, staffingPool: normalized };
    });
  }

  models() {
    return this.db.prepare(`SELECT ${modelColumns} FROM models ORDER BY rowid`).all() as Model[];
  }

  model(id: string) {
    return this.db.prepare(`SELECT ${modelColumns} FROM models WHERE id=?`).get(id) as Model | undefined;
  }

  members(projectId: string) {
    return this.db.prepare(`SELECT ${memberColumns} FROM members WHERE project_id=? AND archived=0 ORDER BY rowid`)
      .all(projectId) as Member[];
  }

  allMembers(projectId: string) {
    return this.db.prepare(`SELECT ${memberColumns} FROM members WHERE project_id=? ORDER BY rowid`)
      .all(projectId) as Member[];
  }

  member(projectId: string, memberId: string) {
    return this.db.prepare(`SELECT ${memberColumns} FROM members WHERE project_id=? AND id=? AND archived=0`)
      .get(projectId, memberId) as Member | undefined;
  }

  startCall(member: Member, model: Model) {
    const id = randomUUID();
    this.db.prepare(`INSERT INTO calls
      (id, project_id, member_id, member_name, role, model_id, model_name, provider, model, started_at, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'RUNNING')`)
      .run(id, member.projectId, member.id, member.name, member.role, model.id, model.name,
        model.provider, model.model, new Date().toISOString());
    return id;
  }

  close() {
    this.db.close();
  }
}
