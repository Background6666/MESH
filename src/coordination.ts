import { evidenceCodePattern, summarizeEvidence } from './evidence.ts';

export type Assignment = {
  memberId: string;
  scope: string;
  ownedPaths?: string[];
  dependsOn?: string[];
  deliverables: string[];
  avoidOverlapWith: string[];
  /** Member IDs (validated against the roster) that share an API / scene node / signal / resource / schema contract with this task while editing different files. */
  coordinationWith?: string[];
  /** Short descriptions of the shared contracts (e.g. "signal health_changed(int)", "节点路径 Player/HealthBar"). */
  sharedContracts?: string[];
  skip?: boolean;
};

export type TaskPlan = { summary: string; acceptanceCriteria: string[]; assignments: Assignment[] };
export type PeerAction = 'supplement' | 'challenge' | 'confirm';
export type PeerMessage = { summary: string; evidenceRefs: string[]; action: PeerAction; needsReply?: true };

function normalizeOwnedPath(value: string): string {
  return value.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+|\/+$/g, '');
}


export function scopedPath(value: string): string | null {
  const norm = value.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!norm || norm.includes(':') || /[*?"<>|\u0000-\u001f]/.test(norm)) return null;
  const parts = norm.split('/');
  return parts.every(part => part && !/^\.{1,2}$/.test(part) && !/[. ]$/.test(part)
    && !['.git', '.mesh-worktrees'].includes(part.toLowerCase())) ? norm : null;
}

export function dependencyOrder<T extends { id: string }>(
  entries: readonly T[],
  prereqs: ReadonlyMap<string, readonly string[]>,
): T[] | null {
  const available = new Set<string>();
  const pending = [...entries];
  const ordered: T[] = [];
  while (pending.length) {
    const ready = pending.findIndex(entry => (prereqs.get(entry.id) ?? []).every(id => available.has(id)));
    if (ready < 0) return null;
    const [entry] = pending.splice(ready, 1);
    available.add(entry.id);
    ordered.push(entry);
  }
  return ordered;
}

export function pathsOverlap(a: string, b: string): boolean {
  const na = normalizeOwnedPath(a).toLowerCase();
  const nb = normalizeOwnedPath(b).toLowerCase();
  if (!na || !nb) return false;
  if (na === '*' || nb === '*' || na === '.' || nb === '.') return true;
  return na === nb || na.startsWith(nb + '/') || nb.startsWith(na + '/');
}

export function pathInsideOwned(relPath: string, ownedPaths: readonly string[]): boolean {
  if (!ownedPaths.length) return true;
  const norm = normalizeOwnedPath(relPath).toLowerCase();
  return ownedPaths.some(owned => {
    const path = normalizeOwnedPath(owned).toLowerCase();
    return path === '*' || path === '.' || norm === path || norm.startsWith(path + '/');
  });
}

export function detectOwnedPathConflicts(assignments: readonly Assignment[]): Array<{ a: string; b: string; pathA: string; pathB: string }> {
  const active = assignments.filter(a => !a.skip && a.ownedPaths?.length);
  const conflicts: Array<{ a: string; b: string; pathA: string; pathB: string }> = [];
  for (let i = 0; i < active.length; i++) {
    for (let j = i + 1; j < active.length; j++) {
      for (const pathA of active[i].ownedPaths!) {
        for (const pathB of active[j].ownedPaths!) {
          if (pathsOverlap(pathA, pathB)) {
            conflicts.push({ a: active[i].memberId, b: active[j].memberId, pathA, pathB });
          }
        }
      }
    }
  }
  return conflicts;
}

export type CoordinationLink = { a: string; b: string; contracts: string[] };

// A generic project/team relationship is not a shared interface. Keep named
// contracts (including Chinese identifiers), routes, paths and signatures intact.
function concreteContract(value: string): boolean {
  const generic = value.toLowerCase().replace(/[\s，。；：,.!;:、-]+/g, '');
  if (!generic) return false;
  return generic.replace(/(?:同一|同个|同属|同|一个|本|该|属于|在|共同|通用|统一|共享|共用|项目|工程|仓库|代码库|团队|成员|任务|模块|范围|内|的|保持|确保|风格|规范|代码|编码|一致性?|开发|合作|协作|配合|沟通|协调|对接|接口|约定|契约|资源|无|无关|暂无|不需要|无需|待定|重叠|same|shared|common|project|team|repository|repo|workspace|consistency|code|style|api|contract|none|tbd|n\/a)/g, '').length > 0;
}

/** Explicit shared-contract links declared in the plan (different files, shared API / node / signal / resource). One link per unordered active pair. */
export function detectCoordinationLinks(assignments: readonly Assignment[]): CoordinationLink[] {
  const active = new Map(assignments.filter(a => !a.skip).map(a => [a.memberId, a]));
  const links = new Map<string, CoordinationLink>();
  for (const assignment of active.values()) {
    for (const partner of assignment.coordinationWith ?? []) {
      if (partner === assignment.memberId || !active.has(partner)) continue;
      const [a, b] = assignment.memberId < partner ? [assignment.memberId, partner] : [partner, assignment.memberId];
      const key = a + '\u0000' + b;
      const link = links.get(key) ?? { a, b, contracts: [] };
      for (const raw of assignment.sharedContracts ?? []) {
        const contract = contractKey(raw);
        if (concreteContract(contract) && !link.contracts.includes(contract)) link.contracts.push(contract);
      }
      if (link.contracts.length) links.set(key, link);
    }
  }
  return [...links.values()];
}

/**
 * Area (leader) plans may only name their own group, so they drop cross-group links from the global plan.
 * Keep the area's scope/ownedPaths/dependencies, but union coordinationWith/sharedContracts from both plans,
 * re-validated against the run roster (never widened beyond it).
 */
export function mergeAssignmentLinks(global: Assignment | undefined, local: Assignment, roster: ReadonlySet<string>): Assignment {
  const rest: Assignment = { ...local };
  delete rest.coordinationWith;
  delete rest.sharedContracts;
  const coordinationWith = [...new Set([...(global?.memberId === local.memberId ? global.coordinationWith ?? [] : []), ...(local.coordinationWith ?? [])])]
    .filter(id => id !== local.memberId && roster.has(id)).slice(0, 8);
  const sharedContracts = coordinationWith.length
    ? [...new Set([...(global?.memberId === local.memberId ? global.sharedContracts ?? [] : []), ...(local.sharedContracts ?? [])])].slice(0, 12)
    : [];
  return {
    ...rest,
    ...(coordinationWith.length ? { coordinationWith } : {}),
    ...(sharedContracts.length ? { sharedContracts } : {}),
  };
}

export type OverlapPair = { a: string; b: string; paths: string[]; sharedContracts?: string[] };
export type OverlapProposal = { plan: string; files: string[]; fileOwners: Record<string, string>; contracts: string[]; dependencies: string[]; questions: string[] };
export type OverlapReply = { agree: boolean; fileOwners: Record<string, string>; contracts: string[]; confirmedContracts: string[]; dependencies: string[]; unresolved: string[] };
/** plannedOwner = negotiated task ownership; executionWriter = who actually writes the file on disk. */
export type OverlapWriter = { path: string; plannedOwner: string | null; executionWriter: string };
export type OverlapExecution = { mode: 'serial_fallback' | 'parallel_owned'; writers: OverlapWriter[] };
export type OverlapAgreement = {
  a: string;
  b: string;
  paths: string[];
  status: 'agreed' | 'unresolved';
  plans: { a: string; b: string };
  /** Negotiated ownership only (task assignment). Does not mean this member writes to disk — see execution. */
  plannedOwners: Record<string, string>;
  contracts: string[];
  /** Per-item confirmation of the plan's sharedContracts by member B. */
  confirmedContracts: string[];
  dependencies: string[];
  unresolved: string[];
  /** Filled by the Boss once the execution mode is decided (after all pairs settle). */
  execution?: OverlapExecution;
};

/** Collapse raw path conflicts and explicit contract links into one entry per unordered member pair (one negotiation round-trip each). */
export function overlapPairs(
  conflicts: ReadonlyArray<{ a: string; b: string; pathA: string; pathB: string }>,
  links: readonly CoordinationLink[] = [],
): OverlapPair[] {
  const pairs = new Map<string, OverlapPair>();
  const pairFor = (x: string, y: string) => {
    const [a, b] = x < y ? [x, y] : [y, x];
    const key = a + '\u0000' + b;
    const pair = pairs.get(key) ?? { a, b, paths: [] };
    pairs.set(key, pair);
    return pair;
  };
  for (const conflict of conflicts) {
    if (conflict.a === conflict.b) continue;
    const pair = pairFor(conflict.a, conflict.b);
    for (const path of [conflict.pathA, conflict.pathB].map(normalizeOwnedPath)) {
      if (path && !pair.paths.includes(path)) pair.paths.push(path);
    }
  }
  for (const link of links) {
    if (link.a === link.b) continue;
    const pair = pairFor(link.a, link.b);
    const contracts = pair.sharedContracts ?? [];
    for (const contract of link.contracts) if (!contracts.includes(contract)) contracts.push(contract);
    pair.sharedContracts = contracts;
  }
  return [...pairs.values()];
}

export const overlapProposalInstruction = '只读协商，不得输出任何 <<<STUDIO_*>>> 工具标签、不得修改文件。只输出 JSON：{"plan":"你的修改计划","files":["拟改文件"],"fileOwners":{"重叠路径":"唯一写入者成员 ID"},"contracts":["接口/资源约定"],"dependencies":["先后依赖"],"questions":["需要对方回答的问题"]}。每个重叠路径只能指定一个写入者。';
export const overlapReplyInstruction = '只读协商，不得输出任何 <<<STUDIO_*>>> 工具标签、不得修改文件。只输出 JSON：{"agree":true,"fileOwners":{"重叠路径":"唯一写入者成员 ID"},"contracts":["确认或补充的约定"],"confirmedContracts":["逐字复制你确认的每一条共享契约"],"dependencies":["先后依赖"],"unresolved":["仍有分歧的点"]}。若给出了需逐条确认的共享契约，confirmedContracts 必须逐字包含其中每一条，不得改写或添加清单外条目；任何一条不确认就不要列入，并写进 unresolved。不同意或有分歧时 agree 设为 false 并写明 unresolved。';

function owners(value: unknown, eligible: ReadonlySet<string>): Record<string, string> | null {
  const entry = record(value);
  if (!entry) return {};
  const result: Record<string, string> = {};
  for (const [rawPath, owner] of Object.entries(entry).slice(0, 24)) {
    const path = scopedPath(rawPath);
    if (!path || typeof owner !== 'string' || !eligible.has(owner)) return null;
    result[normalizeOwnedPath(path)] = owner;
  }
  return result;
}

export function parseOverlapProposal(answer: string, eligible: ReadonlySet<string>): OverlapProposal | null {
  const value = parseRecord(answer, candidate => typeof candidate.plan === 'string');
  const plan = text(value?.plan, 900);
  if (!value || !plan) return null;
  const fileOwners = owners(value.fileOwners, eligible);
  if (!fileOwners) return null;
  return { plan, files: list(value.files, 12), fileOwners, contracts: list(value.contracts), dependencies: list(value.dependencies), questions: list(value.questions) };
}

export function parseOverlapReply(answer: string, eligible: ReadonlySet<string>): OverlapReply | null {
  const value = parseRecord(answer, candidate => typeof candidate.agree === 'boolean');
  if (!value) return null;
  const fileOwners = owners(value.fileOwners, eligible);
  if (!fileOwners) return null;
  return {
    agree: value.agree === true, fileOwners, contracts: list(value.contracts), confirmedContracts: list(value.confirmedContracts, 24),
    dependencies: list(value.dependencies), unresolved: list(value.unresolved),
  };
}

const contractKey = (item: string) => item.replace(/\s+/g, ' ').trim();

/** Boss-side settlement: agreed only when both sides answered validly, B agreed, and every overlapping path has one consistent owner. */
export function settleOverlap(pair: OverlapPair, proposal: OverlapProposal | null, reply: OverlapReply | null, failure?: string): OverlapAgreement {
  const unresolved: string[] = [];
  if (failure) unresolved.push(failure);
  if (!proposal) unresolved.push('成员 ' + pair.a + ' 未给出有效的结构化方案');
  if (!reply) unresolved.push('成员 ' + pair.b + ' 未给出有效的结构化答复');
  if (reply && !reply.agree) unresolved.push('成员 ' + pair.b + ' 不同意方案');
  unresolved.push(...(reply?.unresolved ?? []));
  const plannedOwners: Record<string, string> = {};
  for (const path of pair.paths) {
    const proposed = proposal?.fileOwners[path];
    const confirmed = reply?.fileOwners[path];
    const owner = proposed ?? confirmed;
    if (!owner || ![pair.a, pair.b].includes(owner)) {
      if (proposal && reply) unresolved.push(path + ' 没有指定唯一写入者');
      continue;
    }
    if (confirmed && confirmed !== owner) {
      unresolved.push(path + ' 的写入者有分歧（' + owner + ' / ' + confirmed + '）');
      continue;
    }
    plannedOwners[path] = owner;
  }
  const unique = (items: string[]) => [...new Set(items)].slice(0, 16);
  const contracts = unique([...(proposal?.contracts ?? []), ...(reply?.contracts ?? [])]);
  // Shared contracts must be confirmed item by item: every listed contract present (whitespace-normalized),
  // nothing outside the list (ambiguous), otherwise unresolved. An empty list falls back to "contracts written down".
  const confirmedContracts: string[] = [];
  if (pair.sharedContracts && proposal && reply) {
    const required = new Map(pair.sharedContracts.map(item => [contractKey(item), item]));
    const confirmed = new Set(reply.confirmedContracts.map(contractKey).filter(Boolean));
    if (!required.size) {
      if (!contracts.length) unresolved.push('共享契约没有写明，双方未确认接口/资源约定');
    } else {
      for (const [key, item] of required) {
        if (confirmed.has(key)) confirmedContracts.push(item);
        else unresolved.push('共享契约未逐条确认：' + item);
      }
      for (const key of confirmed) {
        if (!required.has(key)) unresolved.push('确认项不在共享契约清单中（存在歧义）：' + key);
      }
    }
  }
  return {
    a: pair.a,
    b: pair.b,
    paths: [...pair.paths],
    status: unresolved.length ? 'unresolved' : 'agreed',
    plans: { a: proposal?.plan ?? '', b: reply ? (reply.agree ? '确认' : '不同意') + (reply.contracts.length ? '：' + reply.contracts.join('；') : '') : '' },
    plannedOwners,
    contracts,
    confirmedContracts,
    dependencies: unique([...(proposal?.dependencies ?? []), ...(reply?.dependencies ?? [])]),
    unresolved: unique(unresolved),
  };
}

/**
 * Who actually writes each file once the Boss has picked the execution mode.
 * serial_fallback: the single serial writer (general) writes every overlapping / owned file; participants only planned.
 * parallel_owned: each member writes only its own ownedPaths (different files, agreed contracts).
 */
export function overlapExecution(
  agreement: OverlapAgreement,
  mode: OverlapExecution['mode'],
  serialWriter: string,
  ownedPathsOf: (memberId: string) => readonly string[],
): OverlapExecution {
  const ownedA = ownedPathsOf(agreement.a).map(normalizeOwnedPath).filter(Boolean);
  const ownedB = ownedPathsOf(agreement.b).map(normalizeOwnedPath).filter(Boolean);
  const planned = agreement.plannedOwners ?? {};
  const writers: OverlapWriter[] = [];
  for (const path of [...new Set([...agreement.paths, ...ownedA, ...ownedB])]) {
    const inA = ownedA.includes(path);
    const inB = ownedB.includes(path);
    const plannedOwner = planned[path] ?? (inA !== inB ? (inA ? agreement.a : agreement.b) : null);
    if (mode === 'serial_fallback') writers.push({ path, plannedOwner, executionWriter: serialWriter });
    else if (plannedOwner) writers.push({ path, plannedOwner, executionWriter: plannedOwner });
  }
  return { mode, writers };
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function parseRecord(answer: string, fits: (value: Record<string, unknown>) => boolean) {
  const blocks = [...answer.matchAll(/^ {0,3}\x60{3}([^\r\n\x60]*)\r?\n([\s\S]*?)^ {0,3}\x60{3}[ \t]*(?=\r?$)/gm)]
    .filter(block => /^(?:json)?$/i.test(block[1].trim()));
  for (const candidate of [answer, ...blocks.reverse().map(block => block[2])]) {
    try {
      const value = record(JSON.parse(candidate));
      if (value && fits(value)) return value;
    } catch {}
  }
  return null;
}

function text(value: unknown, limit: number) {
  return typeof value === 'string' ? summarizeEvidence(value, limit) : '';
}

function list(value: unknown, limit = 8) {
  return Array.isArray(value) ? value.slice(0, limit).map(item => text(item, 240)).filter(Boolean) : [];
}

export const taskPlanInstruction = '按名单中的实际 ID 输出 JSON：{"summary":"计划","acceptanceCriteria":["验收标准"],"assignments":[{"memberId":"ID","scope":"负责范围","ownedPaths":["项目内独占路径"],"dependsOn":["前置成员 ID"],"deliverables":["交付项"],"avoidOverlapWith":["避免重复方向"],"coordinationWith":["共享契约的成员 ID"],"sharedContracts":["共享的 API/场景节点/信号/资源或数据结构约定"],"skip":false}]}。同一文件由一人修改，简单任务将多余成员设为 skip。成员改不同文件但共享 API、场景节点路径、信号、资源或数据结构时，必须在双方任务单的 coordinationWith 填对方 ID，并在 sharedContracts 写明契约；只有同属项目、采用统一风格或一般性协作时不算共享契约，省略这两个字段。以真实语法检查和测试验收，勿生成临时交接文件或截图目录。';
export const peerInstruction = '给队友的协作消息用 JSON {"summary":"关键结论或请求","evidenceRefs":["#E1"],"action":"supplement|challenge|confirm","needsReply":true}。只在需要队友回应时填 needsReply，只引用本轮实际存在的资料编号。';

export function parseTaskPlan(answer: string, eligible: ReadonlySet<string>): TaskPlan | null {
  const value = parseRecord(answer, candidate => Array.isArray(candidate.acceptanceCriteria) && Array.isArray(candidate.assignments));
  if (!value || !Array.isArray(value.assignments)) return null;
  const summary = text(value.summary, 600);
  if (!summary) return null;
  const assignments: Assignment[] = [];
  const seen = new Set<string>();
  for (const raw of value.assignments) {
    const entry = record(raw);
    if (!entry || typeof entry.memberId !== 'string' || !eligible.has(entry.memberId) || seen.has(entry.memberId)) continue;
    const scope = text(entry.scope, 600);
    if (!scope && entry.skip !== true) continue;
    seen.add(entry.memberId);
    const rawPaths = list(entry.ownedPaths, 12);
    const ownedPaths = rawPaths.map(scopedPath).filter((path): path is string => path !== null);
    const dependsOn = [...new Set(list(entry.dependsOn, 20))];
    const memberId = entry.memberId;
    const coordinationWith = [...new Set(Array.isArray(entry.coordinationWith) ? entry.coordinationWith.slice(0, 8) : [])]
      .filter((id): id is string => typeof id === 'string' && id !== memberId && eligible.has(id));
    const sharedContracts = coordinationWith.length ? [...new Set(list(entry.sharedContracts, 6))] : [];
    assignments.push({
      memberId,
      scope: scope || '按预算与需求本轮跳过',
      ...(ownedPaths.length && ownedPaths.length === rawPaths.length ? { ownedPaths } : {}),
      ...(dependsOn.length ? { dependsOn } : {}),
      deliverables: list(entry.deliverables),
      avoidOverlapWith: list(entry.avoidOverlapWith),
      ...(coordinationWith.length ? { coordinationWith } : {}),
      ...(sharedContracts.length ? { sharedContracts } : {}),
      ...(entry.skip === true ? { skip: true } : {}),
    });
  }
  if (eligible.size && !assignments.length) return null;
  return { summary, acceptanceCriteria: list(value.acceptanceCriteria), assignments };
}

export function parsePeerMessage(answer: string, isEvidence: (code: string) => boolean): PeerMessage {
  const value = parseRecord(answer, candidate => typeof candidate.summary === 'string' && Array.isArray(candidate.evidenceRefs));
  const structuredSummary = text(value?.summary, 750);
  const refs = structuredSummary && Array.isArray(value?.evidenceRefs)
    ? value.evidenceRefs : answer.match(/#E[1-9]\d*\b/g) ?? [];
  const evidenceRefs = [...new Set(refs.filter((ref): ref is string =>
    typeof ref === 'string' && evidenceCodePattern.test(ref) && isEvidence(ref)))].slice(0, 10);
  const action = structuredSummary && (value?.action === 'challenge' || value?.action === 'confirm') ? value.action : 'supplement';
  return { summary: structuredSummary || summarizeEvidence(answer, 750), evidenceRefs, action, ...(value?.needsReply === true ? { needsReply: true as const } : {}) };
}

export function dispatchCard(
  memberId: string,
  assignmentSource: TaskPlan | null | undefined,
  teamAssignments: readonly Assignment[],
  memberLabel: (id: string) => string,
) {
  const own = assignmentSource?.assignments.find(assignment => assignment.memberId === memberId);
  const peers = teamAssignments.filter(assignment => assignment.memberId !== memberId && !assignment.skip);
  const sections = [];
  if (own) {
    sections.push(`你的任务单：${JSON.stringify(own)}`);
    if (own.ownedPaths?.length) {
      sections.push(`【独占修改范围（防冲突锁）】你仅允许修改以下路径：${own.ownedPaths.join('、')}。严禁改动其他成员负责的文件。`);
    }
  }
  if (assignmentSource?.acceptanceCriteria.length) sections.push(`验收标准：${assignmentSource.acceptanceCriteria.join('；')}`);
  if (peers.length) sections.push('队友分工边界：\n' + peers.slice(0, 20)
    .map(assignment => `- ${memberLabel(assignment.memberId)}：${summarizeEvidence(assignment.scope, 140)}${assignment.ownedPaths?.length ? `（独占路径：${assignment.ownedPaths.join('、')}）` : ''}`).join('\n'));
  return sections.join('\n');
}
