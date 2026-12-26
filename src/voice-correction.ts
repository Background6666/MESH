import type { Account } from './accounts.ts';
import type { AccountBinding, Member, Provider } from './types.ts';

export type VoiceCorrectionRiskKind = 'negation' | 'number' | 'qualifier' | 'length_shift';

export type VoiceCorrectionRisk = {
  kind: VoiceCorrectionRiskKind;
  severity: 'high' | 'medium';
  message: string;
  originalSnippet?: string;
  correctedSnippet?: string;
};

export type VoiceCorrectionChange = {
  from: string;
  to: string;
  reason?: string;
};

export type VoiceCorrectionServiceInfo = {
  eligible: boolean;
  mode: 'model' | 'local_rules_only';
  providerId: Provider | null;
  providerLabel: string;
  accountId: string | null;
  accountAlias: string | null;
  modelId: string | null;
  modelName: string | null;
  billingType: 'local' | 'subscription' | null;
  sendsExternally: boolean;
  dataDestination: string;
  excludedReasons: string[];
};

export type VoiceCorrectionResult = {
  original: string;
  corrected: string;
  changed: boolean;
  usedModel: boolean;
  mode: 'model' | 'local_rules_only';
  service: VoiceCorrectionServiceInfo;
  changes: VoiceCorrectionChange[];
  risks: VoiceCorrectionRisk[];
  fallbackReason?: string | null;
};

export type VoiceCorrectionCandidate = {
  memberId: string;
  providerId: Provider;
  modelId: string;
  modelName: string;
  accountId: string | null;
  accountAlias: string | null;
  billingType: 'local' | 'subscription';
  binding?: AccountBinding;
};

const PROVIDER_LABELS: Record<Provider, string> = {
  ollama: '本机 Ollama',
  'claude-code': 'Claude Code 订阅',
  antigravity: 'Antigravity 订阅',
  'grok-build': 'Grok Build 订阅',
  'deepseek-harness': 'DeepSeek Harness',
  'minimax-code': 'MiniMax Code',
  codex: 'Codex',
  'openai-api': 'OpenAI API',
  'anthropic-api': 'Claude API',
  'gemini-api': 'Gemini API',
  'deepseek-api': 'DeepSeek API',
  'compatible-api': 'OpenAI 兼容 API',
  mock: '内置模拟',
};

export function providerDisplayName(provider: Provider): string {
  return PROVIDER_LABELS[provider] || provider;
}

// Strict policy: reuse existing non-paid, non-key, non-Codex connected accounts/models only.
export function isVoiceCorrectionProviderAllowed(provider: Provider): boolean {
  if (provider === 'codex') return false;
  if (provider === 'mock') return false;
  if (provider.endsWith('-api')) return false;
  return true;
}

export function isVoiceCorrectionAccountAllowed(
  account: Pick<Account, 'providerId' | 'status' | 'billingType'>,
): boolean {
  if (account.status !== 'connected') return false;
  if (account.billingType === 'payg') return false;
  return isVoiceCorrectionProviderAllowed(account.providerId);
}

export function explainExcludedProvider(provider: Provider, billingType?: string): string | null {
  if (provider === 'codex') return '已按策略跳过 Codex 账号';
  if (provider.endsWith('-api') || billingType === 'payg') return `已按策略跳过 ${providerDisplayName(provider)}（不调用付费/密钥直连 API）`;
  if (provider === 'mock') return '内置模拟模型不用于 AI 纠错';
  return null;
}

export function describeVoiceCorrectionService(
  candidate: VoiceCorrectionCandidate | null,
  excludedReasons: string[] = [],
): VoiceCorrectionServiceInfo {
  const uniqueExcluded = [...new Set(excludedReasons.filter(Boolean))];
  if (!candidate) {
    const excludeTail = uniqueExcluded.length ? `（${uniqueExcluded.join('；')}）` : '';
    return {
      eligible: false,
      mode: 'local_rules_only',
      providerId: null,
      providerLabel: '仅本机规则整理',
      accountId: null,
      accountAlias: null,
      modelId: null,
      modelName: null,
      billingType: null,
      sendsExternally: false,
      dataDestination: `当前未找到可用的本机 Ollama 或非付费、非 Codex 订阅模型${excludeTail}。纠错文本仅在本机做基础标点/空白整理，不会发送到任何外部服务。`,
      excludedReasons: uniqueExcluded,
    };
  }
  const providerLabel = providerDisplayName(candidate.providerId);
  const isLocal = candidate.providerId === 'ollama' || candidate.billingType === 'local';
  const accountPart = candidate.accountAlias ? `「${candidate.accountAlias}」` : '';
  const dataDestination = isLocal
    ? `纠错文本仅发送到本机 ${providerLabel}${accountPart}（模型：${candidate.modelName}，127.0.0.1 本机运行），不经过外部云端、不使用付费 API、不读取密钥、不使用 Codex。`
    : `纠错文本将通过 MESH 既有已连接账号${accountPart}发送给 ${providerLabel} 服务（模型：${candidate.modelName}，只读模式、不调用付费 API、不读取密钥、不使用 Codex）。`;
  return {
    eligible: true,
    mode: 'model',
    providerId: candidate.providerId,
    providerLabel,
    accountId: candidate.accountId,
    accountAlias: candidate.accountAlias,
    modelId: candidate.modelId,
    modelName: candidate.modelName,
    billingType: isLocal ? 'local' : 'subscription',
    sendsExternally: !isLocal,
    dataDestination,
    excludedReasons: uniqueExcluded,
  };
}

export function resolveVoiceCorrectionTarget(input: {
  members: Member[];
  getBinding: (memberId: string) => { primary?: AccountBinding; backups?: AccountBinding[] } | null | undefined;
  getAccount: (accountId: string) => Account | null;
  getModel: (modelId: string) => { id: string; provider: Provider; name: string; model: string } | null;
  listAccounts: () => Account[];
}): { candidate: VoiceCorrectionCandidate | null; service: VoiceCorrectionServiceInfo } {
  const excludedReasons: string[] = [];
  const roleOrder: Record<Member['role'], number> = {
    GENERAL_LEADER: 0,
    LEADER: 1,
    PARTICIPANT: 2,
    REVIEWER: 3,
  };
  const sortedMembers = [...input.members].sort((a, b) => roleOrder[a.role] - roleOrder[b.role]);
  const fallbackMember = sortedMembers[0] ?? null;

  const tryBinding = (memberId: string, binding: AccountBinding | undefined): VoiceCorrectionCandidate | null => {
    if (!binding) return null;
    const account = input.getAccount(binding.accountId);
    if (!account) return null;
    if (!isVoiceCorrectionAccountAllowed(account)) {
      const reason = explainExcludedProvider(account.providerId, account.billingType);
      if (reason) excludedReasons.push(reason);
      return null;
    }
    const modelEntry = account.models.find(m => m.id === binding.modelId) ?? null;
    return {
      memberId,
      providerId: account.providerId,
      modelId: binding.modelId,
      modelName: modelEntry?.name || binding.modelId,
      accountId: account.id,
      accountAlias: account.alias,
      billingType: account.providerId === 'ollama' || account.billingType === 'local' ? 'local' : 'subscription',
      binding,
    };
  };

  for (const member of sortedMembers) {
    const bound = input.getBinding(member.id);
    if (bound?.primary) {
      const primary = tryBinding(member.id, bound.primary);
      if (primary) return { candidate: primary, service: describeVoiceCorrectionService(primary, excludedReasons) };
      for (const bk of bound.backups ?? []) {
        const alt = tryBinding(member.id, bk);
        if (alt) return { candidate: alt, service: describeVoiceCorrectionService(alt, excludedReasons) };
      }
      continue;
    }
    const model = input.getModel(member.modelId);
    if (!model) continue;
    if (!isVoiceCorrectionProviderAllowed(model.provider)) {
      const reason = explainExcludedProvider(model.provider);
      if (reason) excludedReasons.push(reason);
      continue;
    }
    const direct: VoiceCorrectionCandidate = {
      memberId: member.id,
      providerId: model.provider,
      modelId: model.model,
      modelName: model.name || model.model,
      accountId: null,
      accountAlias: null,
      billingType: model.provider === 'ollama' ? 'local' : 'subscription',
    };
    return { candidate: direct, service: describeVoiceCorrectionService(direct, excludedReasons) };
  }

  // Priority 2: reuse any other connected non-paid, non-key, non-Codex account in MESH (prefer local Ollama, then AGY/Gemini subscription).
  if (fallbackMember) {
    const accounts = input.listAccounts();
    const providerPriority = (p: Provider) => (p === 'ollama' ? 0 : p === 'antigravity' ? 1 : p === 'claude-code' ? 2 : 3);
    const eligibleAccounts = accounts
      .filter(acc => {
        if (!isVoiceCorrectionAccountAllowed(acc)) {
          const reason = explainExcludedProvider(acc.providerId, acc.billingType);
          if (reason) excludedReasons.push(reason);
          return false;
        }
        return true;
      })
      .sort((a, b) => providerPriority(a.providerId) - providerPriority(b.providerId));

    for (const acc of eligibleAccounts) {
      const avail = acc.models.find(m => !acc.unavailableModels.includes(m.id)) ?? acc.models[0];
      if (!avail) continue;
      const binding: AccountBinding = {
        providerId: acc.providerId,
        accountId: acc.id,
        modelId: avail.id,
        effort: avail.efforts?.[0] || 'default',
      };
      const candidate: VoiceCorrectionCandidate = {
        memberId: fallbackMember.id,
        providerId: acc.providerId,
        modelId: avail.id,
        modelName: avail.name || avail.id,
        accountId: acc.id,
        accountAlias: acc.alias,
        billingType: acc.providerId === 'ollama' || acc.billingType === 'local' ? 'local' : 'subscription',
        binding,
      };
      return { candidate, service: describeVoiceCorrectionService(candidate, excludedReasons) };
    }
  }

  return { candidate: null, service: describeVoiceCorrectionService(null, excludedReasons) };
}

// ---------- Safe local cleanup & prompt construction ----------

export function localTranscriptCleanup(raw: string): string {
  const normalized = String(raw ?? '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(line => line
      .replace(/[ \t\u3000]+/g, ' ')
      .replace(/\s+([，。！？；：、,.!?;:）】》」』])/g, '$1')
      .replace(/([，。！？；：、（【《「『])\s+/g, '$1')
      .replace(/([\u4e00-\u9fff])\s+([\u4e00-\u9fff])/g, '$1$2')
      .trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return normalized;
}

export function buildVoiceCorrectionPrompt(
  rawTranscript: string,
  context?: { projectName?: string; workspaceName?: string; existingDraftExcerpt?: string },
): string {
  const ctxLines: string[] = [];
  if (context?.projectName) ctxLines.push(`当前项目名：${context.projectName}`);
  if (context?.workspaceName) ctxLines.push(`当前目录名：${context.workspaceName}`);
  if (context?.existingDraftExcerpt) ctxLines.push(`输入框已有草稿（仅供上下文参考，不要合并进输出）：${context.existingDraftExcerpt.slice(0, 240)}`);
  return [
    '你是中文语音转写纠错助手。请把用户口述得到的原始转写文本做轻量智能纠错。',
    '严格要求：',
    '1. 只修正明显的语音识别同音错别字、中英技术词误识别、明显标点缺失和无意义口头禅（如重复的“嗯/啊”）。',
    '2. 严禁改变原意：必须严格保留所有数字、金额、比例、版本号、端口、时间、单位，以及所有否定词/限制词（如“不/不要/不能/不得/没/没有/别/禁止/跳过/取消/只/仅/不要自动发送”等）。',
    '3. 严禁扩写需求、严禁回答用户问题、严禁把草稿改写成任务书、严禁添加用户未说过的要求。',
    '4. 不要合并“输入框已有草稿”，只输出当前这段语音转写的纠错结果。',
    '5. 只输出合法 JSON（不要 Markdown 代码块外的多余说明）：',
    '{"corrected":"纠错后的文本","changes":[{"from":"原片段","to":"改后片段","reason":"错别字/标点/口头禅"}]}',
    ...(ctxLines.length ? ['', ...ctxLines] : []),
    '',
    '原始语音转写：',
    rawTranscript,
  ].join('\n');
}

export function parseVoiceCorrectionModelReply(
  rawReply: string,
  original: string,
): { corrected: string; changes: VoiceCorrectionChange[] } | null {
  const text = String(rawReply ?? '').trim();
  if (!text) return null;
  const unwrapped = text.replace(/^```(?:json)?\s*|\s*```$/gi, '').trim();
  const tryParse = (src: string) => {
    try {
      return JSON.parse(src) as { corrected?: unknown; changes?: unknown };
    } catch {
      return null;
    }
  };
  let parsed = tryParse(unwrapped);
  if (!parsed) {
    const start = unwrapped.indexOf('{');
    const end = unwrapped.lastIndexOf('}');
    if (start >= 0 && end > start) parsed = tryParse(unwrapped.slice(start, end + 1));
  }
  if (!parsed || typeof parsed.corrected !== 'string') return null;
  const corrected = parsed.corrected.trim();
  if (!corrected || corrected.length > Math.max(8000, original.length * 4)) return null;
  const changes: VoiceCorrectionChange[] = [];
  if (Array.isArray(parsed.changes)) {
    for (const item of parsed.changes.slice(0, 20)) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as { from?: unknown; to?: unknown; reason?: unknown };
      const from = typeof rec.from === 'string' ? rec.from.trim() : '';
      const to = typeof rec.to === 'string' ? rec.to.trim() : '';
      if (!from && !to) continue;
      if (from === to) continue;
      const reason = typeof rec.reason === 'string' ? rec.reason.trim().slice(0, 60) : undefined;
      changes.push({ from: from.slice(0, 120), to: to.slice(0, 120), ...(reason ? { reason } : {}) });
    }
  }
  return { corrected, changes };
}

// ---------- Deterministic meaning-change risk detection ----------

const ZH_DIGIT_MAP: Record<string, number> = {
  '零': 0, '〇': 0, '一': 1, '二': 2, '两': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9,
};
const ZH_UNIT_MAP: Record<string, number> = { '十': 10, '百': 100, '千': 1000 };
const ZH_BIG_MAP: Record<string, number> = { '万': 10_000, '亿': 100_000_000 };
const NON_NUMERIC_ZH_IDIOMS = new Set([
  '一下', '一般', '一起', '一定', '一样', '一直', '一些', '一点', '一会', '一会儿',
  '一并', '一致', '一旦', '一向', '万一', '千万', '十分', '唯一', '统一',
]);

function parseChineseNumeral(text: string): number | null {
  if (!text) return null;
  if (text === '半') return 0.5;
  if (/^[零〇一二两三四五六七八九]+$/.test(text)) {
    // Sequence of single digits (e.g. "二零二六" -> 2026)
    let out = '';
    for (const ch of text) out += String(ZH_DIGIT_MAP[ch] ?? '');
    const n = Number(out);
    return Number.isFinite(n) ? n : null;
  }
  let total = 0;
  let section = 0;
  let num = 0;
  let seen = false;
  for (const ch of text) {
    if (ch in ZH_DIGIT_MAP) {
      num = ZH_DIGIT_MAP[ch];
      seen = true;
    } else if (ch in ZH_UNIT_MAP) {
      const unit = ZH_UNIT_MAP[ch];
      section += (seen ? num : 1) * unit;
      num = 0;
      seen = false;
    } else if (ch in ZH_BIG_MAP) {
      section = (section + (seen ? num : 0)) || 1;
      total += section * ZH_BIG_MAP[ch];
      section = 0;
      num = 0;
      seen = false;
    } else {
      return null;
    }
  }
  return total + section + (seen ? num : 0);
}

type NumberToken = {
  raw: string;
  normalizedValue: string;
  unit: string;
  index: number;
};

const UNIT_PATTERN = '(?:%|％|个|次|天|小时|分钟|分|秒|周|月|年|元|块|美元|万|千|百|亿|步|轮|行|页|倍|条|项|人|K|M|GB|MB|KB|ms|s|px)?';

function extractNumberTokens(text: string): NumberToken[] {
  const tokens: NumberToken[] = [];
  const used = new Uint8Array(text.length);

  // 1. Version strings & dates/times & Arabic numbers with optional units
  const arabicRe = new RegExp(
    `(?:v?\\d+(?:\\.\\d+){2,}|\\d{4}[-/]\\d{1,2}[-/]\\d{1,2}|\\d{1,2}:\\d{2}(?::\\d{2})?|\\d+(?:\\.\\d+)?${UNIT_PATTERN})`,
    'gi',
  );
  for (const m of text.matchAll(arabicRe)) {
    const raw = m[0];
    const start = m.index ?? 0;
    const end = start + raw.length;
    for (let i = start; i < end; i++) used[i] = 1;
    const numMatch = raw.match(/^v?(\d+(?:\.\d+)?)(.*)$/i);
    if (raw.includes(':') || raw.includes('-') || raw.includes('/') || (raw.match(/\./g)?.length ?? 0) >= 2) {
      tokens.push({ raw, normalizedValue: raw.toLowerCase(), unit: '', index: start });
    } else if (numMatch) {
      const numVal = String(Number(numMatch[1]));
      const unit = normalizeUnit(numMatch[2].trim());
      tokens.push({ raw, normalizedValue: numVal, unit, index: start });
    }
  }

  // 2. Chinese "百分之X"
  for (const m of text.matchAll(/百分之([零〇一二两三四五六七八九十百千万亿\d.]+)/g)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    let overlap = false;
    for (let i = start; i < end; i++) if (used[i]) { overlap = true; break; }
    if (overlap) continue;
    for (let i = start; i < end; i++) used[i] = 1;
    const val = /^\d/.test(m[1]) ? String(Number(m[1])) : String(parseChineseNumeral(m[1]) ?? m[1]);
    tokens.push({ raw: m[0], normalizedValue: val, unit: '%', index: start });
  }

  // 3. Chinese numeral expressions (with optional trailing unit)
  const zhNumRe = new RegExp(`([零〇一二两三四五六七八九十百千万亿半]+)(${UNIT_PATTERN})`, 'g');
  for (const m of text.matchAll(zhNumRe)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    let overlap = false;
    for (let i = start; i < end; i++) if (used[i]) { overlap = true; break; }
    if (overlap) continue;
    const prevTwo = text.slice(Math.max(0, start - 1), end);
    const nextTwo = text.slice(start, Math.min(text.length, start + 2));
    const nextThree = text.slice(start, Math.min(text.length, start + 3));
    if (
      NON_NUMERIC_ZH_IDIOMS.has(m[0])
      || NON_NUMERIC_ZH_IDIOMS.has(nextTwo)
      || NON_NUMERIC_ZH_IDIOMS.has(nextThree)
      || NON_NUMERIC_ZH_IDIOMS.has(prevTwo)
    ) {
      continue;
    }
    const parsed = parseChineseNumeral(m[1]);
    if (parsed === null) continue;
    for (let i = start; i < end; i++) used[i] = 1;
    tokens.push({
      raw: m[0],
      normalizedValue: String(parsed),
      unit: normalizeUnit(m[2] || ''),
      index: start,
    });
  }

  return tokens.sort((a, b) => a.index - b.index);
}

function normalizeUnit(u: string): string {
  if (u === '％') return '%';
  if (u === '块') return '元';
  if (u === '分') return '分钟';
  return u.toLowerCase();
}

function snippetAround(text: string, index: number, len: number, pad = 8): string {
  const from = Math.max(0, index - pad);
  const to = Math.min(text.length, index + len + pad);
  const prefix = from > 0 ? '…' : '';
  const suffix = to < text.length ? '…' : '';
  return `${prefix}${text.slice(from, to).replace(/\s+/g, ' ').trim()}${suffix}`;
}

type WordMatch = { token: string; canonical: string; index: number };

const NEGATION_ZH_WORDS = [
  '不需要', '不支持', '不包含', '不修改', '不发送', '不应该', '不可以', '不允许', '不自动',
  '不要', '不能', '不得', '不用', '不是', '不必', '不可', '不再', '不会', '不准', '不许', '不改', '不删',
  '没有', '并非', '切勿', '严禁', '禁止', '绝不', '毫不', '无需', '无法', '无效',
  '跳过', '取消', '忽略', '停止', '别', '没', '未', '无', '勿', '非', '不',
];
const NEGATION_EN_RE = /\b(?:must\s+not|don't|doesn't|didn't|won't|can't|cannot|never|without|disable|disabled|skip|cancel|stop|not|no)\b/gi;

const QUALIFIER_ZH_WORDS = [
  '开启', '关闭', '启用', '禁用', '允许', '拒绝', '增加', '减少',
  '大于', '小于', '超过', '低于', '以上', '以下', '之前', '之后',
  '全部', '部分', '所有', '至少', '最多', '保留', '删除', '自动', '手动',
  '公开', '私有', '只读', '可写', '必须', '可选', '仅限', '除了', '仅', '只',
];

function extractLexiconMatches(text: string, zhWords: string[], enRe?: RegExp): WordMatch[] {
  const matches: WordMatch[] = [];
  const used = new Uint8Array(text.length);
  const sorted = [...zhWords].sort((a, b) => b.length - a.length);
  for (let i = 0; i < text.length; i++) {
    if (used[i]) continue;
    for (const word of sorted) {
      if (text.startsWith(word, i)) {
        let overlap = false;
        for (let k = i; k < i + word.length; k++) if (used[k]) { overlap = true; break; }
        if (overlap) continue;
        for (let k = i; k < i + word.length; k++) used[k] = 1;
        matches.push({ token: word, canonical: word, index: i });
        break;
      }
    }
  }
  if (enRe) {
    for (const m of text.matchAll(enRe)) {
      const start = m.index ?? 0;
      matches.push({ token: m[0], canonical: m[0].toLowerCase().replace(/\s+/g, ' '), index: start });
    }
  }
  return matches.sort((a, b) => a.index - b.index);
}

function multisetDiff<T>(
  origItems: T[],
  corrItems: T[],
  keyOf: (item: T) => string,
): { removed: T[]; added: T[] } {
  const counts = new Map<string, number>();
  for (const item of corrItems) {
    const k = keyOf(item);
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const removed: T[] = [];
  for (const item of origItems) {
    const k = keyOf(item);
    const c = counts.get(k) ?? 0;
    if (c > 0) counts.set(k, c - 1);
    else removed.push(item);
  }
  const origCounts = new Map<string, number>();
  for (const item of origItems) {
    const k = keyOf(item);
    origCounts.set(k, (origCounts.get(k) ?? 0) + 1);
  }
  const added: T[] = [];
  for (const item of corrItems) {
    const k = keyOf(item);
    const c = origCounts.get(k) ?? 0;
    if (c > 0) origCounts.set(k, c - 1);
    else added.push(item);
  }
  return { removed, added };
}

export function detectMeaningRiskChanges(original: string, corrected: string): VoiceCorrectionRisk[] {
  const orig = String(original ?? '').trim();
  const corr = String(corrected ?? '').trim();
  if (!orig || !corr || orig === corr) return [];
  const risks: VoiceCorrectionRisk[] = [];

  // 1. Negation / prohibition checks
  const origNeg = extractLexiconMatches(orig, NEGATION_ZH_WORDS, NEGATION_EN_RE);
  const corrNeg = extractLexiconMatches(corr, NEGATION_ZH_WORDS, NEGATION_EN_RE);
  const negDiff = multisetDiff(origNeg, corrNeg, m => m.canonical);
  if (negDiff.removed.length || negDiff.added.length) {
    const removedWords = negDiff.removed.map(m => `「${m.token}」`).join('、');
    const addedWords = negDiff.added.map(m => `「${m.token}」`).join('、');
    const parts: string[] = [];
    if (removedWords) parts.push(`移除了 ${removedWords}`);
    if (addedWords) parts.push(`新增了 ${addedWords}`);
    risks.push({
      kind: 'negation',
      severity: 'high',
      message: `检测到否定/限制词变动（${parts.join('，')}），可能反转原意，发送前请重点核对。`,
      originalSnippet: negDiff.removed[0] ? snippetAround(orig, negDiff.removed[0].index, negDiff.removed[0].token.length) : undefined,
      correctedSnippet: negDiff.added[0] ? snippetAround(corr, negDiff.added[0].index, negDiff.added[0].token.length) : undefined,
    });
  }

  // 2. Number / quantity / unit / version checks
  const origNums = extractNumberTokens(orig);
  const corrNums = extractNumberTokens(corr);
  const numValDiff = multisetDiff(origNums, corrNums, t => `${t.normalizedValue}|${t.unit}`);
  if (numValDiff.removed.length || numValDiff.added.length) {
    const removedText = numValDiff.removed.map(t => `「${t.raw}」`).join('、');
    const addedText = numValDiff.added.map(t => `「${t.raw}」`).join('、');
    const detail = removedText && addedText
      ? `原文 ${removedText} → 纠错后 ${addedText}`
      : removedText ? `原文中的 ${removedText} 被移除或改写` : `纠错后新增了 ${addedText}`;
    risks.push({
      kind: 'number',
      severity: 'high',
      message: `检测到数字/数量/单位变动（${detail}），可能改变原意，请核对准确数值。`,
      originalSnippet: numValDiff.removed[0] ? snippetAround(orig, numValDiff.removed[0].index, numValDiff.removed[0].raw.length) : undefined,
      correctedSnippet: numValDiff.added[0] ? snippetAround(corr, numValDiff.added[0].index, numValDiff.added[0].raw.length) : undefined,
    });
  } else {
    // Same numeric value & unit, check if representation changed (e.g. "十五分钟" -> "15分钟")
    const rawNumDiff = multisetDiff(origNums, corrNums, t => t.raw);
    if (rawNumDiff.removed.length || rawNumDiff.added.length) {
      risks.push({
        kind: 'number',
        severity: 'medium',
        message: `数字写法已转换（${rawNumDiff.removed.map(t => `「${t.raw}」`).join('、')} → ${rawNumDiff.added.map(t => `「${t.raw}」`).join('、')}），请确认数值无误。`,
        originalSnippet: rawNumDiff.removed[0] ? snippetAround(orig, rawNumDiff.removed[0].index, rawNumDiff.removed[0].raw.length) : undefined,
        correctedSnippet: rawNumDiff.added[0] ? snippetAround(corr, rawNumDiff.added[0].index, rawNumDiff.added[0].raw.length) : undefined,
      });
    }
  }

  // 3. Directional / scope / boundary qualifier checks
  const origQual = extractLexiconMatches(orig, QUALIFIER_ZH_WORDS);
  const corrQual = extractLexiconMatches(corr, QUALIFIER_ZH_WORDS);
  const qualDiff = multisetDiff(origQual, corrQual, m => m.canonical);
  if (qualDiff.removed.length || qualDiff.added.length) {
    const removedText = qualDiff.removed.map(m => `「${m.token}」`).join('、');
    const addedText = qualDiff.added.map(m => `「${m.token}」`).join('、');
    const detail = removedText && addedText
      ? `原文 ${removedText} → 纠错后 ${addedText}`
      : removedText ? `移除了 ${removedText}` : `新增了 ${addedText}`;
    risks.push({
      kind: 'qualifier',
      severity: 'medium',
      message: `检测到范围/方向限定词变动（${detail}），请确认未改变约束条件。`,
      originalSnippet: qualDiff.removed[0] ? snippetAround(orig, qualDiff.removed[0].index, qualDiff.removed[0].token.length) : undefined,
      correctedSnippet: qualDiff.added[0] ? snippetAround(corr, qualDiff.added[0].index, qualDiff.added[0].token.length) : undefined,
    });
  }

  // 4. Significant omission or expansion check
  const compact = (s: string) => s.replace(/[\s，。！？；：、,.!?;:()（）【】《》「」『』"'`~—-]/g, '');
  const origLen = compact(orig).length;
  const corrLen = compact(corr).length;
  if (origLen >= 12 && corrLen < origLen * 0.65) {
    risks.push({
      kind: 'length_shift',
      severity: 'high',
      message: `纠错后文本长度明显缩短（${origLen} 字 → ${corrLen} 字），请核对是否遗漏原有信息。`,
    });
  } else if (origLen >= 8 && corrLen > origLen * 1.65) {
    risks.push({
      kind: 'length_shift',
      severity: 'medium',
      message: `纠错后文本明显变长（${origLen} 字 → ${corrLen} 字），请核对是否引入了未表达的内容。`,
    });
  }

  return risks;
}

export function buildSimpleTextChanges(original: string, corrected: string): VoiceCorrectionChange[] {
  const a = String(original ?? '');
  const b = String(corrected ?? '');
  if (a === b) return [];
  let start = 0;
  const minLen = Math.min(a.length, b.length);
  while (start < minLen && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const from = a.slice(Math.max(0, start - 2), Math.min(a.length, endA + 2)).trim();
  const to = b.slice(Math.max(0, start - 2), Math.min(b.length, endB + 2)).trim();
  if (!from && !to) return [];
  return [{ from: from.slice(0, 120), to: to.slice(0, 120) }];
}
