import type { DatabaseSync } from 'node:sqlite';
import type { DeliverableTestEvidence } from './types.ts';

export type RoutingHistory = { db: DatabaseSync; projectId: string };

type Sample = {
  prompt: string; state: string; review: string; evidence: string;
  direct: number; team: number; calls: number;
};

// Bound the lookup by the project's call index. Recover the whole first attempt
// for each run, even if only the last call falls inside that window. A plan,
// a reviewer and a worker assignment alone are not proof of team execution.
const recentRuns = `
  WITH recent AS MATERIALIZED (
    SELECT id FROM calls WHERE project_id=? AND started_at BETWEEN ? AND ?
    ORDER BY started_at DESC LIMIT 512
  ), candidates AS MATERIALIZED (
    SELECT DISTINCT t.project_id, t.run_id FROM recent
    JOIN studio_task_calls l ON l.call_id=recent.id
    JOIN studio_tasks t ON t.id=l.task_id WHERE t.project_id=?
  ), versions AS MATERIALIZED (
    SELECT k.*, v.id AS version_id, v.created_at FROM candidates k
    JOIN studio_runs r ON r.id=k.run_id AND r.project_id=k.project_id
    JOIN studio_deliverable_versions v ON v.project_id=k.project_id AND v.run_id=k.run_id
      AND v.version_no=1 AND v.rework_round=0
    WHERE v.created_at BETWEEN ? AND ? AND r.state IN ('COMPLETED','APPROVED','REJECTED')
    ORDER BY v.created_at DESC, v.rowid DESC LIMIT 48
  ), work AS MATERIALIZED (
    SELECT k.run_id, k.version_id,
      max(t.status='COMPLETED' AND c.status='SUCCEEDED' AND c.role='GENERAL_LEADER'
        AND t.task_key IN ('general:direct_exec','general:solo')) AS direct,
      max(t.status='COMPLETED' AND c.status='SUCCEEDED' AND c.role='PARTICIPANT'
        AND t.task_key GLOB 'worker:*:work') AS team,
      count(*) AS calls
    FROM versions k
    -- Enforce run -> tasks -> links -> call id. Otherwise SQLite may scan all
    -- prior calls for this project once per run before matching task ids.
    CROSS JOIN studio_tasks t ON t.project_id=k.project_id AND t.run_id=k.run_id
    CROSS JOIN studio_task_calls l ON l.task_id=t.id
    CROSS JOIN calls c ON c.id=l.call_id AND c.project_id=t.project_id
    WHERE c.started_at<=k.created_at AND c.role<>'REVIEWER'
    GROUP BY k.run_id HAVING max(c.provider='mock')=0 AND direct<>team
  )
  SELECT r.prompt, r.state, v.review_status AS review, v.test_evidence_json AS evidence,
    w.direct, w.team, w.calls FROM work w
  JOIN studio_runs r ON r.id=w.run_id
  JOIN studio_deliverable_versions v ON v.id=w.version_id
  ORDER BY v.created_at DESC, v.rowid DESC`;

function firstPass(row: Sample): boolean | null {
  let gate: DeliverableTestEvidence;
  try { gate = JSON.parse(row.evidence); } catch { return null; }
  // Empty gates also carry "passed". Require observed platform checks, not a
  // model's report, a command log, or a simple successful API response.
  if (!Array.isArray(gate?.checks) || !gate.checks.length) return null;
  const checks = gate.checks;
  if (gate.status === 'failed' && gate.failed === true
    && checks.some(check => check?.status === 'failed' && Number.isInteger(check.exitCode) && !check.timedOut)) return false;
  if (gate.status !== 'passed' || gate.failed !== false || gate.gateBlocked
    || !checks.every(check => check?.status === 'passed' && check.exitCode === 0 && !check.timedOut)) return null;
  const accepted = (row.state === 'COMPLETED' && row.review === 'pending')
    || (row.state === 'APPROVED' && row.review === 'approved');
  return accepted ? true : null;
}

function median(values: number[]) {
  const sorted = values.slice().sort((a, b) => a - b);
  return (sorted[(sorted.length - 1) >> 1] + sorted[sorted.length >> 1]) / 2;
}

// Evidence can only remove coordination work. It cannot select models, add
// workers, change permissions or disable the separate review stage.
export function directEvidence(history: RoutingHistory, comparable: (prompt: string) => boolean) {
  const now = Date.now();
  const start = new Date(now - 30 * 86400000).toISOString();
  const end = new Date(now).toISOString();
  let rows: Sample[];
  try {
    rows = history.db.prepare(recentRuns).all(history.projectId, start, end, history.projectId, start, end) as Sample[];
  } catch {
    // On an older database without linked calls, preserve the static plan.
    return null;
  }
  const direct = { passes: 0, calls: [] as number[] };
  const team = { passes: 0, calls: [] as number[] };
  for (const row of rows) {
    if (!comparable(row.prompt)) continue;
    const passed = firstPass(row);
    if (passed === null) continue;
    const bucket = row.direct ? direct : team;
    if (bucket.calls.length >= 12) continue;
    bucket.calls.push(row.calls);
    bucket.passes += Number(passed);
  }
  const a = direct.calls.length, b = team.calls.length;
  // Require both quality and efficiency. Add one pass and one failure per
  // route before comparing small samples so a single win cannot decide.
  if (a < 4 || b < 4 || direct.passes / a < 0.8
    || (direct.passes + 1) / (a + 2) - (team.passes + 1) / (b + 2) < 0.2
    || median(direct.calls) >= median(team.calls)) return null;
  return `本项目近30天同难度任务首轮检查通过数为直达 ${direct.passes}/${a}、团队 ${team.passes}/${b}，`
    + `送审前调用中位数 ${median(direct.calls)} 对 ${median(team.calls)}，采用直达`;
}
