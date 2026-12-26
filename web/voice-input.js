// MESH Desktop Chat Voice Input & AI Smart Correction helper module.
// Pure ESM with zero top-level DOM side effects so it can be unit tested in Node.

export function getSpeechRecognitionCtor(win = globalThis) {
  if (!win || typeof win !== 'object') return null;
  return win.SpeechRecognition || win.webkitSpeechRecognition || null;
}

export function isSpeechRecognitionSupported(win = globalThis) {
  return typeof getSpeechRecognitionCtor(win) === 'function';
}

export function createVoiceProjectState() {
  return {
    open: false,
    target: 'composer', // 'composer' | 'dm'
    dmKey: '',
    recording: false,
    interimText: '',
    rawTranscript: '',
    correctedText: '',
    changes: [],
    risks: [],
    usedModel: false,
    mode: null, // 'model' | 'local_rules_only' | null
    serviceInfo: null,
    serviceLoading: false,
    serviceError: '',
    correcting: false,
    requestSeq: 0,
    error: '',
    notice: '',
    fallbackReason: '',
    lastApplied: null,
  };
}

export function appendTranscriptChunk(existingRaw, chunk) {
  const prev = String(existingRaw || '');
  const next = String(chunk || '').trim();
  if (!next) return prev;
  if (!prev.trim()) return next;
  const endsWithCjkOrPunct = /[\u4e00-\u9fff，。！？；：、\s]$/.test(prev);
  const startsWithCjkOrPunct = /^[\u4e00-\u9fff，。！？；：、]/.test(next);
  const sep = endsWithCjkOrPunct || startsWithCjkOrPunct ? '' : ' ';
  return prev + sep + next;
}

export function composeDraftWithVoice(existingDraft, insertionText, mode = 'append') {
  const beforeDraft = String(existingDraft ?? '');
  const appliedText = String(insertionText ?? '').trim();
  if (!appliedText) {
    return {
      nextDraft: beforeDraft,
      beforeDraft,
      separator: '',
      appliedText: '',
      insertMode: 'none',
    };
  }
  if (!beforeDraft.trim()) {
    return {
      nextDraft: appliedText,
      beforeDraft,
      separator: '',
      appliedText,
      insertMode: 'fill',
    };
  }
  if (mode === 'replace') {
    return {
      nextDraft: appliedText,
      beforeDraft,
      separator: '',
      appliedText,
      insertMode: 'replace',
    };
  }
  const separator = /\s$/.test(beforeDraft) ? '' : '\n';
  return {
    nextDraft: beforeDraft + separator + appliedText,
    beforeDraft,
    separator,
    appliedText,
    insertMode: 'append',
  };
}

export function switchAppliedDraftToOriginal(currentDraft, lastApplied) {
  if (!lastApplied || !lastApplied.rawTranscript) {
    return { ok: false, nextDraft: String(currentDraft ?? ''), exact: false };
  }
  const cur = String(currentDraft ?? '');
  const raw = String(lastApplied.rawTranscript).trim();
  const baseTarget = lastApplied.insertMode === 'append'
    ? lastApplied.beforeDraft + lastApplied.separator + raw
    : raw;

  if (cur === lastApplied.afterDraft) {
    return { ok: true, nextDraft: baseTarget, exact: true };
  }
  if (lastApplied.appliedText && cur.includes(lastApplied.appliedText)) {
    const idx = cur.lastIndexOf(lastApplied.appliedText);
    const nextDraft = cur.slice(0, idx) + raw + cur.slice(idx + lastApplied.appliedText.length);
    return { ok: true, nextDraft, exact: false };
  }
  return { ok: true, nextDraft: baseTarget, exact: false, overwroteManualEdits: true };
}

export function undoAppliedVoiceDraft(lastApplied) {
  if (!lastApplied) return { ok: false, nextDraft: '' };
  return { ok: true, nextDraft: String(lastApplied.beforeDraft ?? '') };
}

export function mapSpeechErrorCode(code) {
  switch (String(code || '')) {
    case 'not-allowed':
    case 'service-not-allowed':
      return 'voice.errPermission';
    case 'audio-capture':
      return 'voice.errNoMic';
    case 'no-speech':
      return 'voice.errNoSpeech';
    case 'network':
      return 'voice.errNetwork';
    case 'language-not-supported':
      return 'voice.errLang';
    case 'aborted':
      return '';
    default:
      return 'voice.errGeneric';
  }
}

export function createSpeechRecognitionSession({
  win = globalThis,
  lang = 'zh-CN',
  onInterim,
  onFinal,
  onError,
  onEnd,
} = {}) {
  const Ctor = getSpeechRecognitionCtor(win);
  if (typeof Ctor !== 'function') return null;

  const rec = new Ctor();
  rec.lang = lang;
  rec.continuous = true;
  rec.interimResults = true;
  if ('maxAlternatives' in rec) rec.maxAlternatives = 1;

  let active = false;
  let disposed = false;
  let latestInterim = '';

  rec.onresult = event => {
    if (disposed) return;
    let finalChunk = '';
    let interimChunk = '';
    const startIdx = typeof event?.resultIndex === 'number' ? event.resultIndex : 0;
    const results = event?.results || [];
    for (let i = startIdx; i < results.length; i++) {
      const res = results[i];
      const transcript = res?.[0]?.transcript || '';
      if (!transcript) continue;
      if (res.isFinal) finalChunk += transcript;
      else interimChunk += transcript;
    }
    latestInterim = interimChunk;
    if (finalChunk) onFinal?.(finalChunk);
    onInterim?.(interimChunk);
  };

  rec.onerror = event => {
    if (disposed) return;
    const code = String(event?.error || 'unknown');
    if (code === 'aborted') return;
    onError?.({ code, key: mapSpeechErrorCode(code) });
  };

  rec.onend = () => {
    active = false;
    if (disposed) return;
    const pending = latestInterim.trim();
    latestInterim = '';
    onEnd?.({ pendingInterim: pending });
  };

  return {
    start() {
      if (disposed || active) return false;
      active = true;
      latestInterim = '';
      try {
        rec.start();
        return true;
      } catch (err) {
        active = false;
        onError?.({ code: 'start-failed', key: 'voice.errStartFailed', error: err });
        return false;
      }
    },
    stop() {
      if (!active) return latestInterim.trim();
      const pending = latestInterim.trim();
      active = false;
      try { rec.stop(); } catch {}
      return pending;
    },
    dispose() {
      const pending = latestInterim.trim();
      disposed = true;
      active = false;
      latestInterim = '';
      try { rec.abort?.(); } catch {}
      try { rec.stop?.(); } catch {}
      return pending;
    },
    isActive() {
      return active && !disposed;
    },
    getPendingInterim() {
      return latestInterim.trim();
    },
  };
}

// ---------- Lightweight client-side cleanup & meaning-risk mirror ----------
// Used for demo mode and live verification when the user edits corrected text before inserting.

export function localCleanupTranscript(raw) {
  return String(raw ?? '')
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
}

const ZH_DIGIT_MAP = { '零': 0, '〇': 0, '一': 1, '二': 2, '两': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9 };
const ZH_UNIT_MAP = { '十': 10, '百': 100, '千': 1000 };
const ZH_BIG_MAP = { '万': 10_000, '亿': 100_000_000 };
const NON_NUMERIC_IDIOMS = new Set([
  '一下', '一般', '一起', '一定', '一样', '一直', '一些', '一点', '一会', '一会儿',
  '一并', '一致', '一旦', '一向', '万一', '千万', '十分', '唯一', '统一',
]);
const NEGATION_ZH = [
  '不需要', '不支持', '不包含', '不修改', '不发送', '不应该', '不可以', '不允许', '不自动',
  '不要', '不能', '不得', '不用', '不是', '不必', '不可', '不再', '不会', '不准', '不许', '不改', '不删',
  '没有', '并非', '切勿', '严禁', '禁止', '绝不', '毫不', '无需', '无法', '无效',
  '跳过', '取消', '忽略', '停止', '别', '没', '未', '无', '勿', '非', '不',
];
const NEGATION_EN_RE = /\b(?:must\s+not|don't|doesn't|didn't|won't|can't|cannot|never|without|disable|disabled|skip|cancel|stop|not|no)\b/gi;
const QUALIFIER_ZH = [
  '开启', '关闭', '启用', '禁用', '允许', '拒绝', '增加', '减少',
  '大于', '小于', '超过', '低于', '以上', '以下', '之前', '之后',
  '全部', '部分', '所有', '至少', '最多', '保留', '删除', '自动', '手动',
  '公开', '私有', '只读', '可写', '必须', '可选', '仅限', '除了', '仅', '只',
];
const UNIT_RE = '(?:%|％|个|次|天|小时|分钟|分|秒|周|月|年|元|块|美元|万|千|百|亿|步|轮|行|页|倍|条|项|人|K|M|GB|MB|KB|ms|s|px)?';

function parseZhNum(text) {
  if (!text) return null;
  if (text === '半') return 0.5;
  if (/^[零〇一二两三四五六七八九]+$/.test(text)) {
    let out = '';
    for (const ch of text) out += String(ZH_DIGIT_MAP[ch] ?? '');
    const n = Number(out);
    return Number.isFinite(n) ? n : null;
  }
  let total = 0, section = 0, num = 0, seen = false;
  for (const ch of text) {
    if (ch in ZH_DIGIT_MAP) { num = ZH_DIGIT_MAP[ch]; seen = true; }
    else if (ch in ZH_UNIT_MAP) { section += (seen ? num : 1) * ZH_UNIT_MAP[ch]; num = 0; seen = false; }
    else if (ch in ZH_BIG_MAP) { section = (section + (seen ? num : 0)) || 1; total += section * ZH_BIG_MAP[ch]; section = 0; num = 0; seen = false; }
    else return null;
  }
  return total + section + (seen ? num : 0);
}

function normUnit(u) {
  if (u === '％') return '%';
  if (u === '块') return '元';
  if (u === '分') return '分钟';
  return u.toLowerCase();
}

function extractNumbers(text) {
  const tokens = [];
  const used = new Uint8Array(text.length);
  const arabicRe = new RegExp(`(?:v?\\d+(?:\\.\\d+){2,}|\\d{4}[-/]\\d{1,2}[-/]\\d{1,2}|\\d{1,2}:\\d{2}(?::\\d{2})?|\\d+(?:\\.\\d+)?${UNIT_RE})`, 'gi');
  for (const m of text.matchAll(arabicRe)) {
    const raw = m[0];
    const start = m.index ?? 0;
    for (let i = start; i < start + raw.length; i++) used[i] = 1;
    const nm = raw.match(/^v?(\d+(?:\.\d+)?)(.*)$/i);
    if (raw.includes(':') || raw.includes('-') || raw.includes('/') || (raw.match(/\./g)?.length ?? 0) >= 2) {
      tokens.push({ raw, val: raw.toLowerCase(), unit: '', index: start });
    } else if (nm) {
      tokens.push({ raw, val: String(Number(nm[1])), unit: normUnit(nm[2].trim()), index: start });
    }
  }
  for (const m of text.matchAll(/百分之([零〇一二两三四五六七八九十百千万亿\d.]+)/g)) {
    const start = m.index ?? 0;
    let overlap = false;
    for (let i = start; i < start + m[0].length; i++) if (used[i]) { overlap = true; break; }
    if (overlap) continue;
    for (let i = start; i < start + m[0].length; i++) used[i] = 1;
    const val = /^\d/.test(m[1]) ? String(Number(m[1])) : String(parseZhNum(m[1]) ?? m[1]);
    tokens.push({ raw: m[0], val, unit: '%', index: start });
  }
  const zhRe = new RegExp(`([零〇一二两三四五六七八九十百千万亿半]+)(${UNIT_RE})`, 'g');
  for (const m of text.matchAll(zhRe)) {
    const start = m.index ?? 0;
    let overlap = false;
    for (let i = start; i < start + m[0].length; i++) if (used[i]) { overlap = true; break; }
    if (overlap) continue;
    const prevTwo = text.slice(Math.max(0, start - 1), start + m[0].length);
    const nextTwo = text.slice(start, Math.min(text.length, start + 2));
    const nextThree = text.slice(start, Math.min(text.length, start + 3));
    if (NON_NUMERIC_IDIOMS.has(m[0]) || NON_NUMERIC_IDIOMS.has(nextTwo) || NON_NUMERIC_IDIOMS.has(nextThree) || NON_NUMERIC_IDIOMS.has(prevTwo)) continue;
    const parsed = parseZhNum(m[1]);
    if (parsed === null) continue;
    for (let i = start; i < start + m[0].length; i++) used[i] = 1;
    tokens.push({ raw: m[0], val: String(parsed), unit: normUnit(m[2] || ''), index: start });
  }
  return tokens.sort((a, b) => a.index - b.index);
}

function extractWords(text, zhList, enRe) {
  const out = [];
  const used = new Uint8Array(text.length);
  const sorted = [...zhList].sort((a, b) => b.length - a.length);
  for (let i = 0; i < text.length; i++) {
    if (used[i]) continue;
    for (const w of sorted) {
      if (text.startsWith(w, i)) {
        let overlap = false;
        for (let k = i; k < i + w.length; k++) if (used[k]) { overlap = true; break; }
        if (overlap) continue;
        for (let k = i; k < i + w.length; k++) used[k] = 1;
        out.push({ token: w, canonical: w, index: i });
        break;
      }
    }
  }
  if (enRe) {
    for (const m of text.matchAll(enRe)) {
      out.push({ token: m[0], canonical: m[0].toLowerCase().replace(/\s+/g, ' '), index: m.index ?? 0 });
    }
  }
  return out.sort((a, b) => a.index - b.index);
}

function diffMultiset(a, b, keyOf) {
  const bMap = new Map();
  for (const x of b) bMap.set(keyOf(x), (bMap.get(keyOf(x)) || 0) + 1);
  const removed = [];
  for (const x of a) {
    const k = keyOf(x);
    if ((bMap.get(k) || 0) > 0) bMap.set(k, bMap.get(k) - 1);
    else removed.push(x);
  }
  const aMap = new Map();
  for (const x of a) aMap.set(keyOf(x), (aMap.get(keyOf(x)) || 0) + 1);
  const added = [];
  for (const x of b) {
    const k = keyOf(x);
    if ((aMap.get(k) || 0) > 0) aMap.set(k, aMap.get(k) - 1);
    else added.push(x);
  }
  return { removed, added };
}

function snippet(text, index, len, pad = 8) {
  const from = Math.max(0, index - pad);
  const to = Math.min(text.length, index + len + pad);
  return `${from > 0 ? '…' : ''}${text.slice(from, to).replace(/\s+/g, ' ').trim()}${to < text.length ? '…' : ''}`;
}

export function detectClientMeaningRisks(original, corrected) {
  const orig = String(original ?? '').trim();
  const corr = String(corrected ?? '').trim();
  if (!orig || !corr || orig === corr) return [];
  const risks = [];

  const negDiff = diffMultiset(extractWords(orig, NEGATION_ZH, NEGATION_EN_RE), extractWords(corr, NEGATION_ZH, NEGATION_EN_RE), x => x.canonical);
  if (negDiff.removed.length || negDiff.added.length) {
    const parts = [];
    if (negDiff.removed.length) parts.push(`移除了 ${negDiff.removed.map(x => `「${x.token}」`).join('、')}`);
    if (negDiff.added.length) parts.push(`新增了 ${negDiff.added.map(x => `「${x.token}」`).join('、')}`);
    risks.push({
      kind: 'negation',
      severity: 'high',
      message: `检测到否定/限制词变动（${parts.join('，')}），可能反转原意，发送前请重点核对。`,
      originalSnippet: negDiff.removed[0] ? snippet(orig, negDiff.removed[0].index, negDiff.removed[0].token.length) : undefined,
      correctedSnippet: negDiff.added[0] ? snippet(corr, negDiff.added[0].index, negDiff.added[0].token.length) : undefined,
    });
  }

  const origNums = extractNumbers(orig);
  const corrNums = extractNumbers(corr);
  const numDiff = diffMultiset(origNums, corrNums, x => `${x.val}|${x.unit}`);
  if (numDiff.removed.length || numDiff.added.length) {
    const rem = numDiff.removed.map(x => `「${x.raw}」`).join('、');
    const add = numDiff.added.map(x => `「${x.raw}」`).join('、');
    const detail = rem && add ? `原文 ${rem} → 纠错后 ${add}` : rem ? `原文中的 ${rem} 被移除或改写` : `纠错后新增了 ${add}`;
    risks.push({
      kind: 'number',
      severity: 'high',
      message: `检测到数字/数量/单位变动（${detail}），可能改变原意，请核对准确数值。`,
      originalSnippet: numDiff.removed[0] ? snippet(orig, numDiff.removed[0].index, numDiff.removed[0].raw.length) : undefined,
      correctedSnippet: numDiff.added[0] ? snippet(corr, numDiff.added[0].index, numDiff.added[0].raw.length) : undefined,
    });
  } else {
    const rawDiff = diffMultiset(origNums, corrNums, x => x.raw);
    if (rawDiff.removed.length || rawDiff.added.length) {
      risks.push({
        kind: 'number',
        severity: 'medium',
        message: `数字写法已转换（${rawDiff.removed.map(x => `「${x.raw}」`).join('、')} → ${rawDiff.added.map(x => `「${x.raw}」`).join('、')}），请确认数值无误。`,
        originalSnippet: rawDiff.removed[0] ? snippet(orig, rawDiff.removed[0].index, rawDiff.removed[0].raw.length) : undefined,
        correctedSnippet: rawDiff.added[0] ? snippet(corr, rawDiff.added[0].index, rawDiff.added[0].raw.length) : undefined,
      });
    }
  }

  const qualDiff = diffMultiset(extractWords(orig, QUALIFIER_ZH), extractWords(corr, QUALIFIER_ZH), x => x.canonical);
  if (qualDiff.removed.length || qualDiff.added.length) {
    const rem = qualDiff.removed.map(x => `「${x.token}」`).join('、');
    const add = qualDiff.added.map(x => `「${x.token}」`).join('、');
    const detail = rem && add ? `原文 ${rem} → 纠错后 ${add}` : rem ? `移除了 ${rem}` : `新增了 ${add}`;
    risks.push({
      kind: 'qualifier',
      severity: 'medium',
      message: `检测到范围/方向限定词变动（${detail}），请确认未改变约束条件。`,
      originalSnippet: qualDiff.removed[0] ? snippet(orig, qualDiff.removed[0].index, qualDiff.removed[0].token.length) : undefined,
      correctedSnippet: qualDiff.added[0] ? snippet(corr, qualDiff.added[0].index, qualDiff.added[0].token.length) : undefined,
    });
  }

  const compact = s => s.replace(/[\s，。！？；：、,.!?;:()（）【】《》「」『』"'`~—-]/g, '');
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

export function localDemoVoiceCorrect(rawTranscript) {
  const original = String(rawTranscript ?? '').trim();
  const corrected = localCleanupTranscript(original) || original;
  return {
    original,
    corrected,
    changed: corrected !== original,
    usedModel: false,
    mode: 'local_rules_only',
    service: {
      eligible: false,
      mode: 'local_rules_only',
      providerId: null,
      providerLabel: '演示模式本机整理',
      accountId: null,
      accountAlias: null,
      modelId: null,
      modelName: null,
      billingType: null,
      sendsExternally: false,
      dataDestination: '当前为演示模式，纠错文本仅在浏览器本机做基础格式整理，不会发送到任何外部服务，不调用付费 API、不读取密钥、不使用 Codex。',
      excludedReasons: [],
    },
    changes: corrected !== original ? [{ from: original.slice(0, 120), to: corrected.slice(0, 120) }] : [],
    risks: detectClientMeaningRisks(original, corrected),
    fallbackReason: null,
  };
}
