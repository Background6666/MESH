// Planned, not wired: draining running work before a switch and resuming it afterwards. The update itself (copy, verify,
// back up, switch, restart, health check, roll back) is implemented in self-update.ts and self-update-helper.ts, which
// refuse to update while a run is running. No running code imports this file. See MESH-PLANNED-INTEGRATIONS.md.
//
// The rules are meant for a small launcher outside the release directory, because a version that fails to start cannot
// roll itself back. Going back is possible because MESH's SQLite changes only add tables or optional columns, so the
// previous version should still be able to open the database.

export const selfUpdate = {
  state: 'planned', enabled: false,
  reason: '规划中的只是：等运行中的任务暂停后再切换版本、更新后自动续跑。复制校验、备份、切换、重启后健康检查与失败回退已在 self-update.ts 实现；有任务在运行时会拒绝更新。',
} as const;

export type UpdatePhase = 'staged' | 'draining' | 'checkpointing' | 'switching' | 'verifying' | 'done'
  | 'cancelled' | 'rolling_back' | 'rolled_back' | 'operator_required';
// Saved before each step is carried out, so after a crash the launcher can tell what was under way.
export type UpdateRecord = {
  phase: UpdatePhase; from: string; to: string;
  // When to stop waiting for running work (draining) or for health checks (verifying, rolling_back).
  deadline: number;
  // Runs this update paused. Only these are resumed afterwards; a run a person paused stays paused.
  paused: string[];
};

// version: the expected version is running. database: it opened the database. entry: its normal entry point answers.
// checkpoints: every run the update paused can still be found.
const healthChecks = ['version', 'database', 'entry', 'checkpoints'] as const;
export type HealthReport = Partial<Record<(typeof healthChecks)[number], boolean>>;

export type UpdateEvent =
  | { type: 'begin'; now: number }
  // What is still going on while MESH takes no new work. unsettled: external operations whose outcome is unknown.
  | { type: 'work'; running: string[]; unsettled: number; now: number }
  // Every run listed in paused has saved its checkpoint.
  | { type: 'saved' }
  | { type: 'switched'; now: number }
  | { type: 'health'; report: HealthReport; now: number }
  | { type: 'cancel' }
  // The launcher itself restarted. active: the version the release pointer names now.
  | { type: 'restarted'; active: string; now: number };

export const drainMs = 10 * 60_000;
export const healthMs = 2 * 60_000;
const steps: UpdatePhase[] = ['staged', 'draining', 'checkpointing', 'switching', 'verifying', 'done'];
const ended: UpdatePhase[] = ['done', 'cancelled', 'rolled_back', 'operator_required'];

// Why a build may not be staged; empty when it may. It needs a passing full gate report for exactly its contents.
export function stageProblems(build: {
  fingerprint: string; gate: { full: boolean; exitCode: number; fingerprint: string } | null;
}): string[] {
  const { fingerprint, gate } = build;
  if (!gate) return ['没有完整门禁报告。'];
  return [
    gate.full ? '' : '报告不是完整门禁（--full）的结果。',
    gate.exitCode === 0 ? '' : '门禁未通过。',
    fingerprint && gate.fingerprint === fingerprint ? '' : '报告的源码指纹与待更新版本不一致。',
  ].filter(Boolean);
}

// A check that has not reported is neither a pass nor a failure until time runs out; then it is a failure.
function judgeHealth(report: HealthReport, expired: boolean): 'healthy' | 'unhealthy' | 'waiting' {
  if (healthChecks.every(check => report[check] === true)) return 'healthy';
  return expired || healthChecks.some(check => report[check] === false) ? 'unhealthy' : 'waiting';
}

// Returns null when the event does not apply in this phase; the saved record then stays as it is.
export function stepUpdate(record: UpdateRecord, event: UpdateEvent): UpdateRecord | null {
  const { phase } = record;
  const move = (next: UpdatePhase, change: Partial<UpdateRecord> = {}): UpdateRecord => ({ ...record, ...change, phase: next });
  switch (event.type) {
    case 'begin':
      return phase === 'staged' ? move('draining', { deadline: event.now + drainMs }) : null;
    case 'work': {
      if (phase !== 'draining') return null;
      const waiting = event.now < record.deadline;
      // Never switch over an operation that may or may not have happened. A person settles it, or the update gives up.
      if (event.unsettled > 0) return waiting ? record : move('cancelled');
      return event.running.length > 0 && waiting ? record : move('checkpointing', { paused: event.running });
    }
    case 'saved':
      return phase === 'checkpointing' ? move('switching') : null;
    case 'switched':
      return phase === 'switching' ? move('verifying', { deadline: event.now + healthMs }) : null;
    case 'health': {
      if (phase !== 'verifying' && phase !== 'rolling_back') return null;
      const health = judgeHealth(event.report, event.now >= record.deadline);
      if (health === 'waiting') return record;
      if (phase === 'verifying') return health === 'healthy' ? move('done') : move('rolling_back', { deadline: event.now + healthMs });
      return move(health === 'healthy' ? 'rolled_back' : 'operator_required');
    }
    case 'cancel':
      return phase === 'staged' || phase === 'draining' || phase === 'checkpointing' ? move('cancelled') : null;
    case 'restarted': {
      if (ended.includes(phase)) return null;
      if (event.active !== record.from && event.active !== record.to) return move('operator_required');
      const watch = { deadline: event.now + healthMs };
      // A reboot looks the same as a crash the new version caused, so a version not yet verified is not kept.
      if (phase === 'verifying' || phase === 'rolling_back') return move('rolling_back', watch);
      const replaced = event.active === record.to;
      if (phase === 'switching' && replaced) return move('verifying', watch);
      return move(replaced ? 'operator_required' : 'cancelled');
    }
  }
}

// Steps rather than a percentage, because nobody can know how long draining will take. null off the normal path.
export function updateProgress(phase: UpdatePhase): { step: number; of: number } | null {
  const index = steps.indexOf(phase);
  return index < 0 ? null : { step: index + 1, of: steps.length };
}

// The runs to resume now. Empty while an update is under way or waiting for an operator.
export function runsToResume(record: UpdateRecord): string[] {
  return record.phase === 'done' || record.phase === 'cancelled' || record.phase === 'rolled_back' ? record.paused : [];
}
