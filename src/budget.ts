import { StudioError } from './types.ts';
import type { BudgetTier, Member, Model, Project, Provider, SessionCumulativeUsage } from './types.ts';

export type BudgetProfile = {
  tier: BudgetTier;
  label: string;
  description: string;
  defaultMaxTokens: null;
  maxPromptChars: number;
  maxPreloadBytes: number;
  maxSnippetLines: number;
  maxDialogueRounds: number;
  maxDialogueChars: number;
  warnRatio: number;
  preferLightModel: boolean;
  maxNativeTurns: number;
  maxActiveWorkers: number;
};

export const BUDGET_PROFILES: Record<BudgetTier, BudgetProfile> = {
  lean: {
    tier: 'lean',
    label: '精简',
    description: '适合检索、摘要和小改动，优先轻量上下文与轻量模型',
    defaultMaxTokens: null,
    maxPromptChars: 24_000,
    maxPreloadBytes: 4_500,
    maxSnippetLines: 80,
    maxDialogueRounds: 2,
    maxDialogueChars: 900,
    warnRatio: 0.8,
    preferLightModel: true,
    maxNativeTurns: 5,
    maxActiveWorkers: 1,
  },
  standard: {
    tier: 'standard',
    label: '标准（默认）',
    description: '适合日常多模型开发与测试，覆盖完整团队协作与审查',
    defaultMaxTokens: null,
    maxPromptChars: 56_000,
    maxPreloadBytes: 10_000,
    maxSnippetLines: 140,
    maxDialogueRounds: 4,
    maxDialogueChars: 1_800,
    warnRatio: 0.8,
    preferLightModel: false,
    maxNativeTurns: 10,
    maxActiveWorkers: 3,
  },
  deep: {
    tier: 'deep',
    label: '深度',
    description: '适合复杂排障、全仓自检与跨文件任务，提供更大上下文与预算',
    defaultMaxTokens: null,
    maxPromptChars: 96_000,
    maxPreloadBytes: 16_000,
    maxSnippetLines: 240,
    maxDialogueRounds: 6,
    maxDialogueChars: 3_200,
    warnRatio: 0.8,
    preferLightModel: false,
    maxNativeTurns: 20,
    maxActiveWorkers: 6,
  },
};

export function normalizeBudgetTier(value: unknown, fallback: BudgetTier = 'standard'): BudgetTier {
  if (value === 'lean' || value === 'standard' || value === 'deep') return value;
  return fallback;
}

export function budgetProfile(tier: BudgetTier): BudgetProfile {
  return BUDGET_PROFILES[tier] ?? BUDGET_PROFILES.standard;
}

export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) cjk++;
    else other++;
  }
  return Math.max(1, Math.ceil(cjk * 1.15 + other / 3.6));
}

export type BillingEstimate = {
  billingType: 'local' | 'subscription' | 'api';
  costUsd: number;
};

/**
 * Separates token consumption from monetary cost:
 * - Local / Mock: $0
 * - CLI subscriptions (Codex / Antigravity / Claude Code): counted against user subscription quota ($0 direct API bill)
 * - API providers: estimated USD from per-1M token rates (with cached input discount)
 */
export function estimateCallCost(
  provider: Provider,
  model: string,
  inputTokens: number,
  outputTokens: number,
  cachedTokens = 0,
): BillingEstimate {
  if (provider === 'mock' || provider === 'ollama') {
    return { billingType: 'local', costUsd: 0 };
  }
  if (provider === 'codex' || provider === 'antigravity' || provider === 'claude-code' || provider === 'grok-build') {
    return { billingType: 'subscription', costUsd: 0 };
  }
  // ACP harnesses (DeepSeek Harness, MiniMax Code) are agent programs signed in inside MESH-Probe, not model APIs:
  // MESH sends no metered API request for them and books no per-call cost (the vendor account's own plan applies).
  if (provider === 'deepseek-harness' || provider === 'minimax-code') {
    return { billingType: 'subscription', costUsd: 0 };
  }
  const m = model.toLowerCase();
  // Default per-1M rates (input, output, cachedInput)
  let inRate = 2.0;
  let outRate = 8.0;
  let cacheRate = 0.5;
  if (provider === 'deepseek-api') {
    inRate = 0.27; outRate = 1.1; cacheRate = 0.07;
  } else if (provider === 'gemini-api') {
    if (m.includes('flash') || m.includes('lite')) { inRate = 0.15; outRate = 0.6; cacheRate = 0.04; }
    else { inRate = 1.25; outRate = 5.0; cacheRate = 0.31; }
  } else if (provider === 'anthropic-api') {
    if (m.includes('haiku')) { inRate = 0.8; outRate = 4.0; cacheRate = 0.08; }
    else if (m.includes('opus')) { inRate = 15.0; outRate = 75.0; cacheRate = 1.5; }
    else { inRate = 3.0; outRate = 15.0; cacheRate = 0.3; }
  } else if (provider === 'openai-api') {
    if (m.includes('mini') || m.includes('nano')) { inRate = 0.15; outRate = 0.6; cacheRate = 0.075; }
    else { inRate = 2.5; outRate = 10.0; cacheRate = 1.25; }
  }
  const uncachedIn = Math.max(0, inputTokens - Math.max(0, cachedTokens));
  const cachedIn = Math.max(0, Math.min(inputTokens, cachedTokens));
  const usd = (uncachedIn * inRate + cachedIn * cacheRate + Math.max(0, outputTokens) * outRate) / 1_000_000;
  return { billingType: 'api', costUsd: Number(usd.toFixed(6)) };
}

export type TokenBudgetSnapshot = {
  limitSource?: 'explicit' | 'unlimited';
  tier: BudgetTier;
  label: string;
  hardLimit: number | null;
  unlimited: boolean;
  spentInput: number;
  spentOutput: number;
  spentCached: number;
  spentTotal: number;
  effectiveSpentTotal: number;
  reservedTokens: number;
  remainingTokens: number | null;
  usagePercent: number | null;
  warned: boolean;
  estimatedCalls: number;
  costUsd: number;
};

export type BudgetReservation = {
  amount: number;
  settled: boolean;
};

// Older checkpoints carried a tier cap even when no limit was requested.
// Only migrate known preset labels and values. A custom or newly tagged limit survives resume.
export function restoreTokenBudget(snapshot: TokenBudgetSnapshot): TokenBudgetSnapshot {
  if (snapshot.limitSource) return snapshot;
  const priorDefaults = { lean: 150_000, standard: 500_000, deep: 1_500_000 };
  const legacyPreset = snapshot.hardLimit === priorDefaults[snapshot.tier]
    && snapshot.label === budgetProfile(snapshot.tier).label;
  return new RunTokenBudget({ ...snapshot, unlimited: legacyPreset || snapshot.unlimited }).snapshot();
}

export class RunTokenBudget {
  readonly tier: BudgetTier;
  hardLimit: number | null;
  unlimited: boolean;
  spentInput: number;
  spentOutput: number;
  spentCached: number;
  reservedTokens: number;
  warned: boolean;
  estimatedCalls: number;
  costUsd: number;

  constructor(options: {
    tier: BudgetTier;
    hardLimit?: number | null;
    unlimited?: boolean;
    spentInput?: number;
    spentOutput?: number;
    spentCached?: number;
    warned?: boolean;
    estimatedCalls?: number;
    costUsd?: number;
  }) {
    this.tier = normalizeBudgetTier(options.tier);
    const limit = options.hardLimit;
    this.hardLimit = !options.unlimited && typeof limit === 'number' && Number.isFinite(limit) && limit > 0
      ? Math.max(1, Math.floor(limit)) : null;
    this.unlimited = this.hardLimit === null;
    this.spentInput = Math.max(0, Math.round(options.spentInput ?? 0));
    this.spentOutput = Math.max(0, Math.round(options.spentOutput ?? 0));
    this.spentCached = Math.max(0, Math.round(options.spentCached ?? 0));
    this.reservedTokens = 0;
    this.warned = !this.unlimited && Boolean(options.warned);
    this.estimatedCalls = Math.max(0, Math.round(options.estimatedCalls ?? 0));
    this.costUsd = Number((options.costUsd ?? 0).toFixed(6));
  }

  get spentTotal(): number {
    return this.spentInput + this.spentOutput;
  }

  /**
   * Effective budget usage: Prompt Cache hits are weighted at 10% (matching real provider cache pricing & quota load)
   * instead of penalizing long cached context at 100%.
   */
  get effectiveSpentTotal(): number {
    const cached = Math.min(this.spentInput, Math.max(0, this.spentCached));
    const uncachedIn = Math.max(0, this.spentInput - cached);
    return Math.round(uncachedIn + cached * 0.1 + this.spentOutput);
  }

  get remainingTokens(): number | null {
    if (this.unlimited || this.hardLimit === null) return null;
    return Math.max(0, this.hardLimit - this.effectiveSpentTotal - this.reservedTokens);
  }

  reserveCall(request: {
    model: Model; member: Member; project: Project; prompt: string;
    chatMessages?: Array<Record<string, unknown>>; trustedProtocol?: string;
    recoveryAllowance: number; mayHandoff: boolean; mayUseDeepseek: boolean;
  }) {
    const { model, member, project, prompt, chatMessages, trustedProtocol, recoveryAllowance, mayHandoff } = request;
    const chatInput = chatMessages?.length ? estimateTokens(JSON.stringify(chatMessages)) : 0;
    if (this.hardLimit === null) {
      const estIn = chatInput || estimateTokens(prompt);
      return { reservation: this.reserve(estIn + recoveryAllowance, model.maxOutput), maxAllowedOutput: undefined, estIn };
    }

    // models.ts wraps the request in JSON and prepends a role/permission system
    // message. DeepSeek can send the chat history instead, including tool results.
    const wrapped = estimateTokens(JSON.stringify({ projectGoal: project.goal, memberName: member.name,
      provider: model.provider, model: model.model, functionalIdentity: member.function, request: prompt }));
    const system = (member.role === 'REVIEWER' ? 160 : 448)
      + estimateTokens([member.name, model.name, model.model, project.instructions, project.workspaceDir, trustedProtocol].join('\n'));
    const estIn = system + (chatInput || wrapped);
    const schemaAllowance = request.mayUseDeepseek ? 2048 : 0;
    const input = (mayHandoff ? system + Math.max(chatInput, wrapped) : estIn) + recoveryAllowance + schemaAllowance;

    // A CLI/harness output request is advisory. A handoff can also send the
    // request a second time under another client's system context. Keep one
    // extra request's headroom, never charge it as measured/estimated usage.
    const advisory = model.provider !== 'mock' && model.provider !== 'ollama' && !model.provider.endsWith('-api');
    const headroom = advisory || mayHandoff ? input + model.maxOutput : 0;
    const reservation = this.reserve(input + headroom, model.maxOutput, headroom === 0);
    const maxAllowedOutput = Math.min(model.maxOutput, reservation.amount - input - headroom);
    return { reservation, maxAllowedOutput, estIn };
  }

  reserve(estimatedInput: number, estimatedOutput: number, allowReducedOutput = true): BudgetReservation {
    const reqIn = Math.max(1, Math.round(estimatedInput));
    const reqOut = Math.max(1, Math.round(estimatedOutput));
    const amount = reqIn + reqOut;
    if (this.unlimited || this.hardLimit === null) {
      this.reservedTokens += amount;
      return { amount, settled: false };
    }
    if (this.effectiveSpentTotal + this.reservedTokens + amount > this.hardLimit) {
      const available = this.hardLimit - this.effectiveSpentTotal - this.reservedTokens;
      if (allowReducedOutput && available >= reqIn + 120) {
        this.reservedTokens += available;
        return { amount: available, settled: false };
      }
      const cacheNote = this.spentCached > 0 ? `，另已命中缓存 ${this.spentCached.toLocaleString('zh-CN')} Token（按 10% 折算）` : '';
      throw new StudioError(
        'TOKEN_BUDGET_EXCEEDED',
        `本轮有效 Token 预算不足（有效已用 ${this.effectiveSpentTotal.toLocaleString('zh-CN')} / 上限 ${this.hardLimit.toLocaleString('zh-CN')} Token${cacheNote}，已预留 ${this.reservedTokens.toLocaleString('zh-CN')}，本次待预留 ${amount.toLocaleString('zh-CN')} Token${allowReducedOutput ? '' : '，含客户端或接力安全余量'}）。本次请求未发出，已暂停并保留检查点。`,
      );
    }
    this.reservedTokens += amount;
    return { amount, settled: false };
  }

  release(reservation: BudgetReservation): void {
    if (reservation.settled) return;
    reservation.settled = true;
    this.reservedTokens = Math.max(0, this.reservedTokens - reservation.amount);
  }

  settle(
    reservation: BudgetReservation,
    actual: { input: number | null; output: number | null; cached?: number | null; provider: Provider; model: string; costUsd?: number },
    fallbackEstimate: { input: number; output: number },
  ): { warningTriggered: boolean; snapshot: TokenBudgetSnapshot; callCostUsd: number } {
    this.release(reservation);
    const hasActualIn = typeof actual.input === 'number' && actual.input >= 0;
    const hasActualOut = typeof actual.output === 'number' && actual.output >= 0;
    const usedIn = hasActualIn ? actual.input! : Math.max(0, Math.round(fallbackEstimate.input));
    const usedOut = hasActualOut ? actual.output! : Math.max(0, Math.round(fallbackEstimate.output));
    const usedCached = typeof actual.cached === 'number' && actual.cached >= 0 ? actual.cached : 0;
    if (!hasActualIn || !hasActualOut) this.estimatedCalls++;

    this.spentInput += usedIn;
    this.spentOutput += usedOut;
    this.spentCached += Math.min(usedCached, usedIn);
    const callCostUsd = actual.costUsd ?? estimateCallCost(actual.provider, actual.model, usedIn, usedOut, usedCached).costUsd;
    this.costUsd = Number((this.costUsd + callCostUsd).toFixed(6));

    if (this.hardLimit !== null && this.effectiveSpentTotal > this.hardLimit) {
      this.warned = true;
      throw new StudioError('TOKEN_BUDGET_EXCEEDED',
        '本次模型返回后，本轮有效 Token 已超过预算上限（' + this.effectiveSpentTotal.toLocaleString('zh-CN')
        + ' / ' + this.hardLimit.toLocaleString('zh-CN') + '）。已保留检查点，补足已结算用量还需 '
        + (this.effectiveSpentTotal - this.hardLimit).toLocaleString('zh-CN') + ' Token。');
    }
    const prof = budgetProfile(this.tier);
    let warningTriggered = false;
    if (!this.unlimited && this.hardLimit !== null && !this.warned && this.effectiveSpentTotal / this.hardLimit >= prof.warnRatio) {
      this.warned = true;
      warningTriggered = true;
    }
    return { warningTriggered, snapshot: this.snapshot(), callCostUsd };
  }

  topUp(extraTokens: number): void {
    if (this.unlimited || this.hardLimit === null) return;
    const added = Number.isFinite(extraTokens) ? Math.max(0, Math.floor(extraTokens)) : 0;
    this.hardLimit += added;
    if (this.effectiveSpentTotal / this.hardLimit < budgetProfile(this.tier).warnRatio) {
      this.warned = false;
    }
  }

  setLimit(hardLimit: number | null): void {
    if (hardLimit === null || hardLimit <= 0 || !Number.isFinite(hardLimit)) {
      this.unlimited = true;
      this.hardLimit = null;
      this.warned = false;
      return;
    }
    this.unlimited = false;
    this.hardLimit = Math.max(1, Math.floor(hardLimit));
    this.warned = this.effectiveSpentTotal / this.hardLimit >= budgetProfile(this.tier).warnRatio;
  }

  snapshot(): TokenBudgetSnapshot {
    const prof = budgetProfile(this.tier);
    const label = this.unlimited ? prof.label : `自定义（${this.hardLimit!.toLocaleString('zh-CN')} Token）`;
    return {
      limitSource: this.unlimited ? 'unlimited' : 'explicit',
      tier: this.tier,
      label,
      hardLimit: this.hardLimit,
      unlimited: this.unlimited,
      spentInput: this.spentInput,
      spentOutput: this.spentOutput,
      spentCached: this.spentCached,
      spentTotal: this.spentTotal,
      effectiveSpentTotal: this.effectiveSpentTotal,
      reservedTokens: this.reservedTokens,
      remainingTokens: this.remainingTokens,
      usagePercent: this.unlimited || !this.hardLimit ? null : Math.min(100, Math.round((this.effectiveSpentTotal / Math.max(1, this.hardLimit)) * 100)),
      warned: this.warned,
      estimatedCalls: this.estimatedCalls,
      costUsd: this.costUsd,
    };
  }
}

export class LoopGuard {
  private readonly failures = new Map<string, { signature: string; count: number }>();

  recordFileMutation(scope: string) {
    this.failures.delete(scope);
  }

  recordOperation(scope: string, signature: string, failed: boolean, testInWorktree = false): string | null {
    if (!failed) {
      this.failures.delete(scope);
      return null;
    }
    const last = this.failures.get(scope);
    const count = last?.signature === signature ? last.count + 1 : 1;
    this.failures.set(scope, { signature, count });
    const stopAt = testInWorktree ? 10 : 5;
    if (count >= stopAt) {
      throw new StudioError('LOOP_DETECTED', `连续${testInWorktree ? '十次' : '五次'}相同的写入或命令失败，已暂停。最近操作：` + signature.slice(0, 100));
    }
    const warnAt = testInWorktree ? 6 : 3;
    return count === warnAt ? `同一写入或命令已连续失败${testInWorktree ? '六次' : '三次'}。请先修正路径、内容或命令，再尝试不同的操作。` : null;
  }
}

/**
 * Rolling dialogue compression: keeps latest round detailed, compresses older rounds into concise decision/constraint lines.
 */
export function compressDialogueHistory(
  rounds: Array<{ prompt: string; reply: string; state: string }>,
  maxChars: number,
): string {
  if (!rounds.length) return '';
  const pieces: string[] = [];
  for (let i = 0; i < rounds.length; i++) {
    const r = rounds[i];
    const isLatest = i === rounds.length - 1;
    if (isLatest) {
      pieces.push(`第 ${i + 1} 轮（最近）：\n用户：${r.prompt.slice(0, 420)}\n结论：${r.reply.slice(0, 520)}`);
    } else {
      const pOne = r.prompt.replace(/\s+/g, ' ').slice(0, 140);
      const aOne = r.reply.replace(/\s+/g, ' ').slice(0, 180);
      pieces.push(`第 ${i + 1} 轮滚动摘要：需求「${pOne}」→ 决策/结果「${aOne}」`);
    }
  }
  let joined = '';
  for (let i = pieces.length - 1; i >= 0; i--) {
    const candidate = pieces[i] + (joined ? '\n' + joined : '');
    if (candidate.length > maxChars && joined) break;
    joined = candidate;
  }
  return joined.slice(0, maxChars);
}

/**
 * Reconcile session-cumulative CLI usage (e.g. `agy --resume`, which reports
 * conversation-wide totals on every turn) into accurate per-turn deltas.
 * If a counter resets/compacts below the previous high-water mark, treat the
 * current reading as a fresh turn delta rather than clamping to zero.
 */
export function reconcileCumulativeSessionUsage(
  raw: { input: number | null; output: number | null; cached?: number | null },
  previous: SessionCumulativeUsage | null | undefined,
  sameSession: boolean,
): {
  delta: { input: number | null; output: number | null; cached: number | null };
  cumulative: SessionCumulativeUsage;
} {
  const clean = (value: number | null | undefined) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : null);
  const rawIn = clean(raw.input);
  const rawOut = clean(raw.output);
  const rawCached = clean(raw.cached);

  if (!sameSession || !previous) {
    return {
      delta: { input: rawIn, output: rawOut, cached: rawCached },
      cumulative: {
        input: rawIn ?? 0,
        output: rawOut ?? 0,
        cached: rawCached ?? 0,
      },
    };
  }

  const diffField = (curr: number | null, prev: number) => {
    if (curr === null) return { delta: null, next: prev };
    if (curr >= prev) return { delta: curr - prev, next: curr };
    return { delta: curr, next: curr };
  };

  const dIn = diffField(rawIn, Math.max(0, previous.input));
  const dOut = diffField(rawOut, Math.max(0, previous.output));
  const dCached = diffField(rawCached, Math.max(0, previous.cached));
  return {
    delta: { input: dIn.delta, output: dOut.delta, cached: dCached.delta },
    cumulative: { input: dIn.next, output: dOut.next, cached: dCached.next },
  };
}
