import type { DatabaseSync } from 'node:sqlite';

// Calls are created before the adapter runs, so failures and live attempts are visible too.
export function initRunUsage(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS studio_task_calls (
    call_id TEXT PRIMARY KEY REFERENCES calls(id) ON DELETE CASCADE,
    task_id TEXT NOT NULL REFERENCES studio_tasks(id) ON DELETE CASCADE,
    is_retry INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE INDEX IF NOT EXISTS task_calls_by_task ON studio_task_calls(task_id);`);
}

export function linkTaskCall(db: DatabaseSync, taskId: string, callId: string, retry: boolean) {
  // A failed step may be reissued as a new task on another member or on resume.
  // Count only its initial replacement call, never ordinary tool follow-ups.
  db.prepare(`INSERT INTO studio_task_calls(call_id,task_id,is_retry)
    SELECT ?, current.id, CASE WHEN ? THEN 1
      WHEN EXISTS (SELECT 1 FROM studio_task_calls WHERE task_id=current.id) THEN 0
      ELSE COALESCE((
        SELECT prior.status='FAILED' FROM studio_tasks prior
        WHERE prior.project_id=current.project_id AND prior.run_id=current.run_id
          AND prior.task_key=current.task_key AND prior.rowid<current.rowid
          AND EXISTS (SELECT 1 FROM studio_task_calls WHERE task_id=prior.id)
        ORDER BY prior.rowid DESC LIMIT 1
      ),0) END
    FROM studio_tasks current WHERE current.id=?`).run(callId, Number(retry), taskId);
}

function counters() {
  return { calls: 0, running: 0, failed: 0, retries: 0, unmeteredAttempts: 0,
    input: null as number | null, output: null as number | null, cached: null as number | null,
    estimatedUsd: null as number | null };
}
type Counts = ReturnType<typeof counters>;
type Call = {
  provider: string; model: string; status: string; attempts: number; is_retry: number;
  task_key: string; task_code: string; label: string; member_name: string;
  input_tokens: number | null; output_tokens: number | null; cached_tokens: number | null; cost_usd: number | null;
};

function add(count: Counts, row: Call, retryOnly = false) {
  count.calls++;
  count.running += Number(row.status === 'RUNNING');
  count.failed += Number(row.status === 'FAILED');
  const extra = Math.max(0, row.attempts - 1);
  count.retries += extra + row.is_retry;
  // One adapter call row retains only the last attempt's measurements.
  count.unmeteredAttempts += extra - Number(retryOnly && !row.is_retry);
  const complete = row.input_tokens != null && row.output_tokens != null;
  if (!complete && row.status !== 'RUNNING') count.unmeteredAttempts++;
  if (row.input_tokens != null) count.input = (count.input ?? 0) + row.input_tokens;
  if (row.output_tokens != null) count.output = (count.output ?? 0) + row.output_tokens;
  if (row.cached_tokens != null) count.cached = (count.cached ?? 0) + row.cached_tokens;
  if (complete && row.cost_usd != null) count.estimatedUsd = Number(((count.estimatedUsd ?? 0) + row.cost_usd).toFixed(6));
}

export function runUsage(db: DatabaseSync, projectId: string, runId: string) {
  const rows = db.prepare(`SELECT c.provider,c.model,c.status,c.attempts,c.input_tokens,c.output_tokens,
    c.cached_tokens,c.cost_usd,c.member_name,t.task_code,t.task_key,t.label,l.is_retry
    FROM studio_tasks t JOIN studio_task_calls l ON l.task_id=t.id JOIN calls c ON c.id=l.call_id
    WHERE t.run_id=? AND t.project_id=? AND c.project_id=t.project_id ORDER BY t.rowid,c.rowid`)
    .all(runId, projectId) as Call[];
  if (!rows.length) return null;
  const total = counters(), negotiation = counters(), retry = counters();
  const models = new Map<string, Counts & { provider: string; model: string }>();
  const tasks = new Map<string, Counts & { code: string; label: string; member: string }>();
  for (const row of rows) {
    const key = JSON.stringify([row.provider, row.model]);
    if (!models.has(key)) models.set(key, { provider: row.provider, model: row.model, ...counters() });
    if (!tasks.has(row.task_code)) tasks.set(row.task_code, {
      code: row.task_code, label: row.label.slice(0, 100), member: row.member_name, ...counters(),
    });
    add(total, row);
    add(models.get(key)!, row);
    add(tasks.get(row.task_code)!, row);
    if (row.task_key.startsWith('negotiate:')) add(negotiation, row);
    if (row.is_retry || row.attempts > 1) add(retry, row, true);
  }
  return { total, negotiation, retry, models: [...models.values()], tasks: [...tasks.values()] };
}
