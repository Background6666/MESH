import type { runUsage } from './run-usage.ts';
import { resolve } from 'node:path';
import type { Account } from './accounts.ts';
import type { AccountBinding, DeliverableVersionSummary, Member, Project, RunWorktree } from './types.ts';

export type HandoffTaskSummary = {
  code: string;
  key: string;
  label: string;
  status: string;
  memberName: string;
  summary: string;
};

export type HandoffNextAction =
  | 'resume_from_checkpoint'
  | 'resolve_approval'
  | 'wait_running'
  | 'review_and_merge'
  | 'dispatch_new';

export type HandoffContext = {
  generatedAt: string;
  usage: (NonNullable<ReturnType<typeof runUsage>> & { omittedTasks: number }) | null;
  project: {
    id: string;
    name: string;
    goal: string;
    workMode: string;
    workspaceDir: string | null;
    autoFallbackAccounts: boolean;
  };
  team: Array<{
    id: string;
    name: string;
    role: Member['role'];
    function: string;
    providerId: string | null;
    accountId: string | null;
    accountAlias: string | null;
    billingType: string | null;
    status: string;
  }>;
  availableAccounts: Array<{
    id: string;
    providerId: string;
    alias: string;
    billingType: string;
    status: string;
  }>;
  latestRun: {
    id: string;
    state: string;
    prompt: string;
    started: string;
    phase: string | null;
    pauseKind: string | null;
    blockedProvider: string | null;
    blockedModel: string | null;
    blockedMemberId: string | null;
    blockedMemberName: string | null;
    blockedTask: string | null;
    resetAt: string | null;
    canResume: boolean;
    recoveryMode: string | null;
    recoveryReason: string | null;
  } | null;
  progress: {
    completedSteps: number;
    totalSteps: number;
    percent: number;
    completedTasks: HandoffTaskSummary[];
    inProgressTasks: HandoffTaskSummary[];
    pendingTasks: HandoffTaskSummary[];
    failedTasks: HandoffTaskSummary[];
  };
  steers: Array<{ kind: string; text: string; time: string }>;
  fileChanges: Array<{ path: string; action: string; memberName: string }>;
  worktree: {
    status: string;
    branchName: string;
    worktreePath: string;
    changedFiles: string[];
  } | null;
  latestDeliverable: {
    versionNo: number;
    summary: string;
    testSummary: string;
    reviewStatus: string;
    changedFileCount: number;
  } | null;
  pendingApprovals: Array<{
    id: string;
    memberName: string;
    action: string;
    target: string;
    reason: string;
  }>;
  nextAction: HandoffNextAction;
  nextActionHint: string;
  summaryMarkdown: string;
};

/** A transport projection only. Keep the desktop/HTTP handoff and every task and steer intact. */
export function compactHandoffContext(ctx: HandoffContext): HandoffContext {
  // Older servers may provide only a Markdown briefing. Never discard its sole copy.
  if (!ctx?.project || !ctx.progress || !ctx.nextAction) return ctx;
  const brief = { ...ctx };
  if (typeof ctx.summaryMarkdown === 'string') {
    brief.summaryMarkdown = '## MESH 跨工具接力现场包（如需原文及更多用量明细，请传 full: true）';
  }
  const usage = ctx.usage;
  if (Array.isArray(usage?.tasks) && usage.tasks.length > 3) {
    brief.usage = {
      ...usage,
      tasks: usage.tasks.slice(-3),
      omittedTasks: (usage.omittedTasks ?? 0) + usage.tasks.length - 3,
    };
  }
  return brief;
}

function normalizeFsPath(raw: string | null | undefined): string {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  const resolved = resolve(s).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function matchProjectByQuery(
  projects: Project[],
  query: { projectId?: string | null; project?: string | null; workspace?: string | null },
): Project | null {
  const id = String(query.projectId ?? '').trim();
  if (id) {
    return projects.find(p => p.id === id) ?? null;
  }

  const wsNorm = normalizeFsPath(query.workspace);
  if (wsNorm) {
    // 1. Exact workspace match
    const exact = projects.find(p => p.workspaceDir && normalizeFsPath(p.workspaceDir) === wsNorm);
    if (exact) return exact;
    // 2. Query workspace is inside a project's bound workspace (pick deepest match)
    const containing = projects
      .filter(p => p.workspaceDir && wsNorm.startsWith(normalizeFsPath(p.workspaceDir) + '/'))
      .sort((a, b) => normalizeFsPath(b.workspaceDir).length - normalizeFsPath(a.workspaceDir).length);
    if (containing.length) return containing[0];
    // 3. Project's bound workspace is inside the query directory
    const inside = projects.filter(p => p.workspaceDir && normalizeFsPath(p.workspaceDir).startsWith(wsNorm + '/'));
    if (inside.length === 1) return inside[0];
  }

  const name = String(query.project ?? '').trim().toLowerCase();
  if (name) {
    const exactName = projects.find(p => p.name.trim().toLowerCase() === name);
    if (exactName) return exactName;
    const partial = projects.filter(p => p.name.trim().toLowerCase().includes(name));
    if (partial.length === 1) return partial[0];
  }

  return null;
}

export function buildHandoffContext(input: {
  usage?: ReturnType<typeof runUsage>;
  project: Project;
  members: Member[];
  accounts: Account[];
  getBinding: (memberId: string) => { primary?: AccountBinding; backups?: AccountBinding[] } | null | undefined;
  getModel: (modelId: string) => { id: string; provider: string; name: string; model: string } | null;
  latestRun: { id: string; state: string; prompt: string; started: string } | null;
  recovery: {
    phase: string;
    pauseKind: string | null;
    blockedProvider: string | null;
    blockedModel: string | null;
    blockedMemberId: string | null;
    blockedTask: string | null;
    resetAt: string | null;
    canResume: boolean;
    mode: string;
    reason: string;
    completedSteps: number;
    totalSteps: number;
  } | null;
  tasks: Array<{
    task_code: string;
    task_key: string;
    to_member_id: string;
    label: string;
    status: string;
    summary: string | null;
  }>;
  steers: Array<{ kind: string; text: string; time: string }>;
  fileChanges: Array<{ rel_path: string; action: string; member_name: string }>;
  worktree: RunWorktree | null;
  latestDeliverable: DeliverableVersionSummary | null;
  pendingApprovals: Array<{ id: string; member_name: string; action: string; target: string; reason: string }>;
}): HandoffContext {
  const accountById = new Map(input.accounts.map(a => [a.id, a]));
  const memberById = new Map(input.members.map(m => [m.id, m]));

  const team = input.members.map(m => {
    const primary = input.getBinding(m.id)?.primary;
    const acc = primary ? accountById.get(primary.accountId) ?? null : null;
    const model = input.getModel(m.modelId);
    return {
      id: m.id,
      name: m.name,
      role: m.role,
      function: m.function,
      providerId: acc?.providerId ?? model?.provider ?? null,
      accountId: acc?.id ?? null,
      accountAlias: acc?.alias ?? null,
      billingType: acc?.billingType ?? (model?.provider === 'ollama' ? 'local' : null),
      status: acc?.status ?? (model ? 'model_only' : 'unassigned'),
    };
  });

  const availableAccounts = input.accounts
    .filter(a => a.status === 'connected' && a.providerId !== 'mock' && a.billingType !== 'payg')
    .map(a => ({
      id: a.id,
      providerId: a.providerId,
      alias: a.alias,
      billingType: a.billingType,
      status: a.status,
    }));

  const toTaskSummary = (row: (typeof input.tasks)[number]): HandoffTaskSummary => ({
    code: row.task_code,
    key: row.task_key,
    label: row.label,
    status: row.status,
    memberName: memberById.get(row.to_member_id)?.name ?? row.to_member_id,
    summary: String(row.summary ?? '').slice(0, 220),
  });

  const completedTasks = input.tasks.filter(t => t.status === 'COMPLETED').map(toTaskSummary);
  const inProgressTasks = input.tasks.filter(t => ['IN_PROGRESS', 'RECEIVED', 'WAITING_APPROVAL'].includes(t.status)).map(toTaskSummary);
  const pendingTasks = input.tasks.filter(t => ['SENT', 'RETURNED'].includes(t.status)).map(toTaskSummary);
  const failedTasks = input.tasks.filter(t => t.status === 'FAILED').map(toTaskSummary);

  const completedSteps = input.recovery?.completedSteps ?? completedTasks.length;
  const totalSteps = Math.max(input.recovery?.totalSteps ?? 0, completedTasks.length + inProgressTasks.length + pendingTasks.length + failedTasks.length);
  const percent = totalSteps > 0 ? Math.min(100, Math.round((completedSteps / totalSteps) * 100)) : 0;

  // Deduplicate file changes keeping latest action per path
  const fileMap = new Map<string, { path: string; action: string; memberName: string }>();
  for (const ch of input.fileChanges) {
    if (!fileMap.has(ch.rel_path)) {
      fileMap.set(ch.rel_path, { path: ch.rel_path, action: ch.action, memberName: ch.member_name });
    }
  }
  const fileChanges = [...fileMap.values()].slice(0, 40);

  const pendingApprovals = input.pendingApprovals.map(a => ({
    id: a.id,
    memberName: a.member_name,
    action: a.action,
    target: a.target,
    reason: a.reason,
  }));

  const blockedMemberName = input.recovery?.blockedMemberId
    ? (memberById.get(input.recovery.blockedMemberId)?.name ?? input.recovery.blockedMemberId)
    : null;

  const latestRun = input.latestRun ? {
    id: input.latestRun.id,
    state: input.latestRun.state,
    prompt: input.latestRun.prompt.slice(0, 1200),
    started: input.latestRun.started,
    phase: input.recovery?.phase ?? null,
    pauseKind: input.recovery?.pauseKind ?? null,
    blockedProvider: input.recovery?.blockedProvider ?? null,
    blockedModel: input.recovery?.blockedModel ?? null,
    blockedMemberId: input.recovery?.blockedMemberId ?? null,
    blockedMemberName,
    blockedTask: input.recovery?.blockedTask ?? null,
    resetAt: input.recovery?.resetAt ?? null,
    canResume: Boolean(input.recovery?.canResume),
    recoveryMode: input.recovery?.mode ?? null,
    recoveryReason: input.recovery?.reason ?? null,
  } : null;

  const worktree = input.worktree ? {
    status: input.worktree.status,
    branchName: input.worktree.branchName,
    worktreePath: input.worktree.worktreePath,
    changedFiles: input.worktree.changedFiles.slice(0, 40),
  } : null;

  const latestDeliverable = input.latestDeliverable ? {
    versionNo: input.latestDeliverable.versionNo,
    summary: input.latestDeliverable.summary.slice(0, 500),
    testSummary: input.latestDeliverable.testSummary.slice(0, 300),
    reviewStatus: input.latestDeliverable.reviewStatus,
    changedFileCount: input.latestDeliverable.changedFileCount,
  } : null;

  let nextAction: HandoffNextAction = 'dispatch_new';
  let nextActionHint = '当前没有进行中或暂停的任务，可以直接通过 mesh_dispatch 发起新一轮协作任务。';

  if (pendingApprovals.length > 0) {
    nextAction = 'resolve_approval';
    nextActionHint = `当前有 ${pendingApprovals.length} 项待审批操作，请先向用户确认并在 MESH 中批准或拒绝后再继续。`;
  } else if (latestRun && latestRun.state === 'RUNNING') {
    nextAction = 'wait_running';
    nextActionHint = `轮次 ${latestRun.id.slice(0, 8)} 正在运行中（已完成 ${completedSteps}/${totalSteps || '?'} 步），可通过 mesh_status 跟踪或 mesh_steer 补充纠偏。`;
  } else if (latestRun && ['PAUSED', 'INTERRUPTED', 'STOPPED'].includes(latestRun.state)) {
    nextAction = 'resume_from_checkpoint';
    const why = latestRun.pauseKind === 'QUOTA'
      ? `原账号（${latestRun.blockedProvider || '未知'}）额度受限`
      : (latestRun.recoveryReason || `状态为 ${latestRun.state}`);
    nextActionHint = `任务停在检查点（阶段 ${latestRun.phase || '未知'}，已完成 ${completedSteps}/${totalSteps || '?'} 步，原因：${why}）。可调用 mesh_resume（autoFailover=true）用当前可用账号直接从断点续跑，无需重做已完成步骤。`;
  } else if (latestRun && ['COMPLETED', 'APPROVED'].includes(latestRun.state) && worktree && worktree.status === 'READY' && worktree.changedFiles.length > 0) {
    nextAction = 'review_and_merge';
    nextActionHint = `最新轮次已完成，隔离工作树（${worktree.branchName}）中有 ${worktree.changedFiles.length} 个改动文件待确认合并；请先展示改动摘要给用户确认后再调用 mesh_worktree_action(merge)。`;
  } else if (latestRun && latestRun.state === 'REJECTED') {
    nextAction = 'resume_from_checkpoint';
    nextActionHint = '最新轮次独立审查未通过，可按审查意见调用返工或通过 mesh_dispatch 发起修订。';
  }

  const mdLines: string[] = [
    `## MESH 跨工具接力现场包 · ${input.project.name}`,
    `- **项目 ID**：\`${input.project.id}\` | **工作模式**：${input.project.workMode || 'chat'}${input.project.workspaceDir ? ` | **工作目录**：\`${input.project.workspaceDir}\`` : ''}`,
    `- **推荐下一步**：\`${nextAction}\` — ${nextActionHint}`,
  ];

  if (latestRun) {
    mdLines.push(
      '',
      '### 最新轮次状态',
      `- **轮次**：\`${latestRun.id}\` | **状态**：\`${latestRun.state}\`${latestRun.phase ? ` | **检查点阶段**：\`${latestRun.phase}\`` : ''} | **进度**：${completedSteps}/${totalSteps || '?'} 步 (${percent}%)`,
      `- **任务目标**：${latestRun.prompt.replace(/\s+/g, ' ').slice(0, 320)}`,
    );
    if (latestRun.pauseKind || latestRun.blockedTask) {
      mdLines.push(
        `- **中断/受阻位置**：${latestRun.pauseKind || 'PAUSED'}${latestRun.blockedMemberName ? ` · 成员「${latestRun.blockedMemberName}」` : ''}${latestRun.blockedProvider ? `（${latestRun.blockedProvider}）` : ''}${latestRun.blockedTask ? ` · 步骤：${latestRun.blockedTask}` : ''}${latestRun.resetAt ? ` · 预计重置：${latestRun.resetAt}` : ''}`,
      );
    }
  } else {
    mdLines.push('', '### 最新轮次状态', '- 暂无运行记录。');
  }

  if (input.steers.length) {
    mdLines.push('', '### 近期用户纠偏（Steer）');
    for (const s of input.steers.slice(-5)) {
      mdLines.push(`- ${s.text.replace(/\s+/g, ' ').slice(0, 200)}`);
    }
  }

  if (completedTasks.length) {
    mdLines.push('', `### 已完成步骤（勿重复执行，共 ${completedTasks.length} 项）`);
    for (const t of completedTasks.slice(-8)) {
      mdLines.push(`- [✓] ${t.code} ${t.memberName}：${t.label}${t.summary ? ` — ${t.summary.replace(/\s+/g, ' ').slice(0, 100)}` : ''}`);
    }
  }

  const remainingList = [...inProgressTasks, ...failedTasks, ...pendingTasks];
  if (remainingList.length) {
    mdLines.push('', `### 未完成 / 待续跑步骤（共 ${remainingList.length} 项）`);
    for (const t of remainingList.slice(0, 8)) {
      mdLines.push(`- [${t.status}] ${t.code} ${t.memberName}：${t.label}${t.summary ? ` — ${t.summary.replace(/\s+/g, ' ').slice(0, 120)}` : ''}`);
    }
  }

  if (fileChanges.length) {
    mdLines.push('', `### 已落盘改动文件（${fileChanges.length} 个）`);
    mdLines.push(fileChanges.slice(0, 20).map(f => `- \`${f.action}\` \`${f.path}\`（${f.memberName}）`).join('\n'));
  }

  if (worktree) {
    mdLines.push('', `### 隔离工作树`, `- 状态：\`${worktree.status}\` | 分支：\`${worktree.branchName}\` | 改动文件数：${worktree.changedFiles.length}`);
  }

  if (latestDeliverable) {
    mdLines.push('', '### 最新交付摘要', `- v${latestDeliverable.versionNo}（审查：${latestDeliverable.reviewStatus}）：${latestDeliverable.summary.replace(/\s+/g, ' ').slice(0, 260)}`);
    if (latestDeliverable.testSummary) mdLines.push(`- 测试回执：${latestDeliverable.testSummary.replace(/\s+/g, ' ').slice(0, 200)}`);
  }

  if (availableAccounts.length) {
    mdLines.push('', '### 当前可用于接力的非付费订阅/本机账号');
    mdLines.push(availableAccounts.map(a => `- ${a.alias}（\`${a.providerId}\` · ${a.billingType}）`).join('\n'));
  }

  return {
    generatedAt: new Date().toISOString(),
    usage: input.usage ? { ...input.usage, tasks: input.usage.tasks.slice(-12), omittedTasks: Math.max(0, input.usage.tasks.length - 12) } : null,
    project: {
      id: input.project.id,
      name: input.project.name,
      goal: input.project.goal,
      workMode: input.project.workMode ?? 'chat',
      workspaceDir: input.project.workspaceDir ?? null,
      autoFallbackAccounts: Boolean(input.project.autoFallbackAccounts),
    },
    team,
    availableAccounts,
    latestRun,
    progress: {
      completedSteps,
      totalSteps,
      percent,
      completedTasks,
      inProgressTasks,
      pendingTasks,
      failedTasks,
    },
    steers: input.steers.slice(-10),
    fileChanges,
    worktree,
    latestDeliverable,
    pendingApprovals,
    nextAction,
    nextActionHint,
    summaryMarkdown: mdLines.join('\n'),
  };
}
