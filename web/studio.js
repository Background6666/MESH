import { chooseDiscussionMember, importFromFile, inspectAccount, showSessionHub } from './session-hub.js';
import { createFaultReports, showDiagnostics, showClaudeRuntimeCheck } from './diagnostic-report.js';
import {
  ADD_ACCOUNT_PRESETS,
  AGENT_CATALOG,
  BASE_ROLE_META,
  BUDGET_OPTIONS,
  defaultEffortFor,
  EFFORT_LABELS,
  PERMISSION_OPTIONS,
  PROVIDER_SVGS,
  RECOMMENDED_CANDIDATES,
  SAMPLE_ATTACHMENTS,
  STATUS_META,
} from './demo-data.js';
import { createStudioAdapter } from './ui-adapter.js';
import { rankAccountModels, suggestTeamBlueprint } from './model-recommendations.js';
import {
  appendTranscriptChunk,
  composeDraftWithVoice,
  createSpeechRecognitionSession,
  createVoiceProjectState,
  detectClientMeaningRisks,
  isSpeechRecognitionSupported,
  switchAppliedDraftToOriginal,
  undoAppliedVoiceDraft,
} from './voice-input.js';
import {
  applyDocumentLang,
  getDeadlinePresetLabel,
  getEffortLabel,
  getEvidenceKindLabel,
  getIntlLocale,
  getLocale,
  getPermissionActionLabel,
  getPermissionMeta,
  getReworkPresetLabel,
  getRoleDesc,
  getRoleLabel,
  getStageLabel,
  getStageStatusLabel,
  getStatusLabel,
  getTabLabel,
  getToolModeLabel,
  renderLangSwitchHtml,
  setLocale,
  t,
} from './i18n.js';

applyDocumentLang();

let RELEASE_VERSION = 'v1.6.3';
const BASE_DOCUMENT_TITLE = document.title || 'MESH';
const $ = (sel, root = document) => root.querySelector(sel);
const esc = (v = '') => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function localizedResponseMessage(message, key) {
  return (getLocale() === 'zh' && message) || t(key);
}

function formatClock(iso) {
  if (!iso) return '';
  try {
    return new Intl.DateTimeFormat(getIntlLocale(), { hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(new Date(iso));
  } catch {
    return '';
  }
}

const COPY_ICON_SVG = '<svg class="copy-ico-svg" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5.5" y="2.5" width="8" height="9.5" rx="1.6"/><path d="M10.5 12v1a1.5 1.5 0 0 1-1.5 1.5H4a1.5 1.5 0 0 1-1.5-1.5V6.5A1.5 1.5 0 0 1 4 5h1.5"/></svg>';
const CHECK_ICON_SVG = '<svg class="copy-ico-svg" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.2 8.5 6.5 11.8 13 4.8"/></svg>';

function copyIconBtnHtml(attrs, title = t('btn.copy'), label = '') {
  return `<button type="button" class="copy-icon-btn${label ? ' has-label' : ''}" ${attrs} title="${esc(title)}" aria-label="${esc(title)}">${COPY_ICON_SVG}${label ? `<span>${esc(label)}</span>` : ''}</button>`;
}

function copyTextToClipboard(text) {
  const val = String(text ?? '');
  if (!val) return Promise.resolve(false);
  if (navigator.clipboard?.writeText) {
    return navigator.clipboard.writeText(val).then(() => true).catch(() => fallbackCopyText(val));
  }
  return Promise.resolve(fallbackCopyText(val));
}

function fallbackCopyText(val) {
  try {
    const ta = document.createElement('textarea');
    ta.value = val;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    ta.style.pointerEvents = 'none';
    (document.querySelector('.fault-report-dialog[open]') || document.body).appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return Boolean(ok);
  } catch {
    return false;
  }
}

function flashCopyButton(btn, label = t('btn.copied')) {
  if (!btn) return;
  const orig = btn.innerHTML;
  btn.classList.add('is-copied');
  const hasLabel = btn.classList.contains('has-label');
  btn.innerHTML = `${CHECK_ICON_SVG}${hasLabel ? `<span>${esc(t('btn.copied'))}</span>` : ''}`;
  clearTimeout(btn._copyTimer);
  btn._copyTimer = setTimeout(() => {
    btn.classList.remove('is-copied');
    btn.innerHTML = orig;
  }, 1500);
  notify(label);
}

function renderMarkdown(raw = '') {
  const lines = String(raw || '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let i = 0;
  const inline = txt => esc(txt)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');

  while (i < lines.length) {
    const l = lines[i].trim();
    if (!l) { i++; continue; }
    if (l.startsWith('```')) {
      const lang = l.slice(3).trim();
      i++;
      const codeLines = [];
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length && lines[i].trim().startsWith('```')) i++;
      const codeText = codeLines.join('\n');
      out.push(`<div class="md-code-block"><div class="md-code-head"><span>${esc(lang || 'code')}</span>${copyIconBtnHtml('data-copy-code="1"', t('btn.copyCode'))}</div><pre><code>${esc(codeText)}</code></pre></div>`);
      continue;
    }
    if (l.startsWith('# ')) { out.push(`<h1>${inline(l.slice(2))}</h1>`); i++; continue; }
    if (l.startsWith('## ')) { out.push(`<h2>${inline(l.slice(3))}</h2>`); i++; continue; }
    if (l.startsWith('### ')) { out.push(`<h3>${inline(l.slice(4))}</h3>`); i++; continue; }
    if (l.startsWith('> ')) {
      const q = [];
      while (i < lines.length && lines[i].trim().startsWith('> ')) {
        q.push(inline(lines[i].trim().slice(2)));
        i++;
      }
      out.push(`<blockquote>${q.join('<br>')}</blockquote>`);
      continue;
    }
    if (l.includes('|') && i + 1 < lines.length && /^\|?[\s:-]+\|[\s|:-]+$/.test(lines[i + 1].trim())) {
      const splitRow = s => s.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
      const head = splitRow(lines[i]);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim().includes('|')) {
        rows.push(splitRow(lines[i]));
        i++;
      }
      out.push(`<div class="md-table-wrap"><table class="md-table"><thead><tr>${head.map(h => `<th>${inline(h)}</th>`).join('')}</tr></thead><tbody>${rows.map(r => `<tr>${head.map((_, idx) => `<td>${inline(r[idx] || '')}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`);
      continue;
    }
    if (/^[-*]\s+/.test(l)) {
      const items = [];
      while (i < lines.length && /^[-*]\s+/.test(lines[i].trim())) {
        items.push(`<li>${inline(lines[i].trim().replace(/^[-*]\s+/, ''))}</li>`);
        i++;
      }
      out.push(`<ul>${items.join('')}</ul>`);
      continue;
    }
    if (/^\d+\.\s+/.test(l)) {
      const items = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        items.push(`<li>${inline(lines[i].trim().replace(/^\d+\.\s+/, ''))}</li>`);
        i++;
      }
      out.push(`<ol>${items.join('')}</ol>`);
      continue;
    }
    const p = [];
    while (i < lines.length && lines[i].trim() && !/^(```|#{1,3}\s|> |[-*]\s|\d+\.\s)/.test(lines[i].trim())) {
      if (lines[i].includes('|') && i + 1 < lines.length && /^\|?[\s:-]+\|[\s|:-]+$/.test(lines[i + 1].trim())) break;
      p.push(inline(lines[i].trim()));
      i++;
    }
    out.push(`<p>${p.join('<br>')}</p>`);
  }
  return out.join('');
}

const ui = {
  steerDrafts: new Map(),
  sendingSteers: new Set(),
  view: 'home', // 'home' | 'wizard' | 'project'
  projectId: null,
  runId: null,
  tab: 'output', // 'mindmap' | 'output' | 'chat'
  // Minimal layout: the right tools rail starts hidden; its entries live in the sidebar's "Tools" fold.
  toolsOpen: false,
  // Open <details data-fold> sections. render() rebuilds the DOM, so each fold's open state is kept here.
  folds: new Set(),
  mobileSidebarOpen: false,
  selectedTarget: null, // { type: 'node' | 'edge', id }
  issueOverride: null,
  navBackStack: [],
  chatMembers: new Map(),
  chatDrafts: new Map(),
  chatScroll: new Map(),
  composerByProject: new Map(),
  voiceByProject: new Map(),
  wizard: null,
  completionNotifs: [],
  popover: null,
  drag: null,
  connectAddProvider: 'codex',
  connectAddFormOpen: false,
  connectTab: 'all',
  accountPicker: null, // { prefixKey, slot: 'primary' | 'backup', backupIndex: number, label: string }
  memberAccountsDraft: null,
  connectFlow: null, // null | { step: 'choose_provider' | 'api_key' | 'ollama_port' | 'waiting' | 'setup', ... }
  connectPollTimer: null,
  acpProbes: new Map(),
  agentChecks: new Map(),
  agentChecksLoaded: false,
  archivedCollapsed: true,
  customNodePos: new Map(), // 仅记录用户手动拖拽后的临时覆盖位置
  expandedEvidenceIds: new Set(),
  tour: null, // { context: 'home' | 'wizard-1' | 'wizard-2' | 'project', step: number }
  scheduleModal: null, // { projectId, editingId, action, scheduleType, name, timeHhmm, onceDate, weekdays, timezone, prompt, permissionLevel, budgetTier, maxReworkRounds, deadlineMinutes, enabled, error, feedback, confirmDeleteId, loading, saving }
  settingsModal: null, // { tab: 'profile' | 'memory', memories: [], query: '', loading: false, saving: false, error: '', editorMode: null | 'create' | 'edit', editingId: null, draftContent: '', draftScope: 'global', draftProjectId: '', draftEnabled: true, confirmDeleteId: null, searchSeq: 0, togglingId: null }
  seenDeadlineAlarms: new Set(),
  autoSwitchedRunIds: new Set(),
  staffingPool: null, // { projectId, mode: 'auto' | 'pool', candidates: AccountBinding[], accountId, modelId, effort }
  collapsedRunPrompts: new Set(), // run ids whose full task text the user folded; default is expanded
};

const TOOL_MODE_LABEL = {
  platform: { icon: '', label: '平台工具' },
  hybrid_native_search: { icon: '🌐', label: '爬墙 · 原生联网' },
  native_full: { icon: '⚡', label: '满血直通 · 兜底保护' },
};

const EVIDENCE_KIND_LABEL = {
  web_fetch: '网页抓取',
  web_search: '联网搜索',
  native_search: '模型引用',
  file_read: '文件读取',
  finding: '阶段结论',
};

const STAGE_LABELS = {
  plan: '规划与标准',
  decompose: '拆解分工',
  execute: '并行执行',
  exchange: '成员互通',
  summary: '汇总统稿',
  review: '独立审查',
};

const STAGE_STATUS_META = {
  completed: { icon: '✓', label: '已完成', tone: 'success' },
  running: { icon: '◌', label: '进行中', tone: 'active' },
  skipped: { icon: '—', label: '已跳过', tone: 'neutral' },
  pending: { icon: '○', label: '待执行', tone: 'neutral' },
};

function renderToolModePill(mode) {
  if (!mode || mode === 'platform') return '';
  const m = TOOL_MODE_LABEL[mode];
  if (!m) return '';
  const label = getToolModeLabel(mode) || m.label;
  return `<span class="tool-mode-pill" title="${esc(t('tele.toolModeTip'))}">${m.icon} ${esc(label)}</span>`;
}

function findMemberAssignment(checkpoint, memberId) {
  if (!checkpoint || !memberId) return null;
  const fromRoot = checkpoint.taskPlan?.assignments?.find(a => a.memberId === memberId);
  if (fromRoot) return fromRoot;
  for (const st of checkpoint.stages || []) {
    for (const area of st.areas || []) {
      const hit = area.taskPlan?.assignments?.find(a => a.memberId === memberId);
      if (hit) return hit;
    }
  }
  return null;
}

const PROVIDER_LOGIN_META = {
  codex: { kind: 'oauth' },
  antigravity: { kind: 'oauth' },
  'claude-code': { kind: 'oauth' },
  'grok-build': { kind: 'oauth', installUrl: 'https://x.ai/build' },
  'compatible-api': { kind: 'api' },
  'openai-api': { kind: 'api', keyUrl: 'https://platform.openai.com/api-keys' },
  'anthropic-api': { kind: 'api', keyUrl: 'https://console.anthropic.com/settings/keys' },
  'gemini-api': { kind: 'api', keyUrl: 'https://aistudio.google.com/apikey' },
  'deepseek-api': { kind: 'api', keyUrl: 'https://platform.deepseek.com/api_keys' },
  // Connecting an ACP harness lists models. MESH-Probe checks task permissions separately.
  'deepseek-harness': { kind: 'oauth', harness: true, installUrl: 'https://github.com/deepseek-ai/deepseek-harness' },
  'minimax-code': { kind: 'oauth', harness: true, installUrl: 'https://github.com/MiniMax-AI/minimax-code' },
  ollama: { kind: 'ollama' },
};

function getProviderLoginMeta(providerId, fallbackBillingType = '') {
  const base = PROVIDER_LOGIN_META[providerId];
  if (!base) return { method: fallbackBillingType ? billingLabel(fallbackBillingType) : '', hint: '', kind: '' };
  const methodKey = `providerLogin.${providerId}.method`;
  const hintKey = `providerLogin.${providerId}.hint`;
  const method = t(methodKey);
  const hint = t(hintKey);
  return {
    ...base,
    method: method === methodKey ? (fallbackBillingType ? billingLabel(fallbackBillingType) : '') : method,
    hint: hint === hintKey ? '' : hint,
  };
}

let toastTimer = null;
const adapter = createStudioAdapter(() => {
  checkDeadlineAlarms();
  if (!document.activeElement?.matches('input,textarea,select') && !ui.drag && !ui.budgetDragging) render();
  else refreshModelSignals();
});
const faultReports = createFaultReports(adapter.faultReports, copyTextToClipboard);
const modeSuffix = () => (adapter.demo ? t('app.demoSuffix') : '');
const brandIcon = id => PROVIDER_SVGS[id] || (id?.endsWith('-api') ? PROVIDER_SVGS.api : PROVIDER_SVGS.mock || '');
const joinMeta = (...parts) => parts.map(p => String(p || '').trim()).filter(Boolean).join(' · ');
const acctLabel = acc => joinMeta(acc?.alias, acc?.maskedEmail);

function notify(msg) {
  const dlg = $('#dialog');
  const mainToast = $('#toast');
  const modalToast = $('#modal-toast');
  const useModal = Boolean(dlg?.open && modalToast);
  const el = useModal ? modalToast : mainToast;
  const other = useModal ? mainToast : modalToast;
  if (other) other.hidden = true;
  if (!el) return;
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 2800);
}

const BUDGET_SLIDER_STOPS = [
  100_000, 150_000, 200_000, 250_000, 300_000, 400_000,
  500_000, 600_000, 750_000, 1_000_000, 1_200_000, 1_500_000,
  2_000_000, 2_500_000, 3_000_000, 4_000_000, 5_000_000, 0,
];

function formatBudgetLimit(limit) {
  if (limit === null || limit === undefined || limit === 0 || limit === -1) return t('composer.budgetUnlimited');
  if (limit >= 1_000_000) {
    const m = limit / 1_000_000;
    return (Number.isInteger(m) ? String(m) : m.toFixed(1)) + 'M';
  }
  return Math.round(limit / 1000) + 'K';
}

function budgetStopIndex(limit) {
  if (limit === null || limit === undefined || limit === 0 || limit === -1) return BUDGET_SLIDER_STOPS.length - 1;
  let best = 0;
  let bestDiff = Infinity;
  for (let i = 0; i < BUDGET_SLIDER_STOPS.length - 1; i++) {
    const diff = Math.abs(BUDGET_SLIDER_STOPS[i] - limit);
    if (diff < bestDiff) { bestDiff = diff; best = i; }
  }
  return best;
}

function tierForBudgetLimit(limit) {
  if (limit === null || limit === undefined || limit === 0 || limit === -1) return 'unlimited';
  if (limit <= 200_000) return 'lean';
  if (limit <= 800_000) return 'standard';
  return 'deep';
}

const PROJECT_COMPOSER_STORE_KEY = 'ai_studio_project_composer_prefs_v1';

function readProjectComposerPrefsMap() {
  try {
    const raw = localStorage.getItem(PROJECT_COMPOSER_STORE_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function saveProjectComposerPrefs(projectId, comp) {
  if (!projectId || !comp) return;
  try {
    const map = readProjectComposerPrefsMap();
    map[projectId] = {
      budgetId: comp.budgetId,
      budgetLimit: comp.budgetLimit,
      limitVersion: 2,
      permissionId: comp.permissionId,
      customPolicy: comp.customPolicy || null,
      allowNativeSubagents: Boolean(comp.allowNativeSubagents),
      allowHostWide: Boolean(comp.allowHostWide),
      requirePlanApproval: Boolean(comp.requirePlanApproval),
      reworkPreset: comp.reworkPreset ?? '2',
      reworkCustom: comp.reworkCustom ?? 4,
      deadlinePreset: comp.deadlinePreset ?? 'none',
      deadlineCustomMinutes: comp.deadlineCustomMinutes ?? 45,
      autoWorktree: Boolean(comp.autoWorktree),
      executionMode: comp.executionMode || 'auto',
      checkMode: comp.checkMode || 'project',
    };
    localStorage.setItem(PROJECT_COMPOSER_STORE_KEY, JSON.stringify(map));
  } catch {}
}

function getComposer(projectId) {
  if (!ui.composerByProject.has(projectId)) {
    const saved = readProjectComposerPrefsMap()[projectId] || null;
    const proj = adapter?.getProject?.(projectId);
    const boundWork = Boolean(proj?.workspaceDir && proj?.workMode === 'work');
    const defaultPerm = boundWork ? 'workspace' : 'read_only';
    // The old UI saved 500K even if the only change was a permission.
    const budgetLimit = !saved?.limitVersion && saved?.budgetLimit === 500_000 ? 0 : (saved?.budgetLimit ?? 0);
    ui.composerByProject.set(projectId, {
      text: '',
      attachments: [],
      budgetId: tierForBudgetLimit(budgetLimit),
      budgetLimit,
      permissionId: saved?.permissionId || defaultPerm,
      customPolicy: saved?.customPolicy || null,
      allowNativeSubagents: Boolean(saved?.allowNativeSubagents),
      allowHostWide: Boolean(saved?.allowHostWide),
      requirePlanApproval: Boolean(saved?.requirePlanApproval),
      reworkPreset: saved?.reworkPreset ?? '2',
      reworkCustom: saved?.reworkCustom ?? 4,
      deadlinePreset: saved?.deadlinePreset ?? 'none',
      deadlineCustomMinutes: saved?.deadlineCustomMinutes ?? 45,
      autoWorktree: saved?.autoWorktree ?? boundWork,
      executionMode: saved?.executionMode || 'auto',
      checkMode: saved?.checkMode || 'project',
      deadlineAtInput: '',
    });
  }
  return ui.composerByProject.get(projectId);
}

/* ==================== VOICE INPUT & AI CHINESE CORRECTION ==================== */

let activeVoiceSession = null; // { projectId, session }

function getVoiceState(projectId) {
  if (!ui.voiceByProject.has(projectId)) {
    const st = createVoiceProjectState();
    st.riskConfirmed = false;
    ui.voiceByProject.set(projectId, st);
  }
  return ui.voiceByProject.get(projectId);
}

function stopActiveVoiceSession({ notifySwitch = false } = {}) {
  if (!activeVoiceSession) return false;
  const { projectId, session } = activeVoiceSession;
  activeVoiceSession = null;
  const pending = session.dispose();
  const vs = getVoiceState(projectId);
  vs.recording = false;
  vs.interimText = '';
  if (pending) {
    vs.rawTranscript = appendTranscriptChunk(vs.rawTranscript, pending);
  }
  if (notifySwitch) {
    notify(t('voice.toastProjectSwitchedStop'));
  }
  return true;
}

async function ensureVoiceServiceInfo(projectId, force = false) {
  if (!projectId) return;
  const vs = getVoiceState(projectId);
  if (!force && (vs.serviceInfo || vs.serviceLoading)) return;
  vs.serviceLoading = true;
  vs.serviceError = '';
  if (ui.view === 'project' && ui.projectId === projectId) render();
  try {
    const info = await adapter.getVoiceCorrectionService(projectId);
    vs.serviceInfo = info || null;
    vs.serviceError = '';
  } catch (err) {
    vs.serviceError = err?.message || t('voice.disclosureAiUnavailable');
  } finally {
    vs.serviceLoading = false;
    if (ui.view === 'project' && ui.projectId === projectId) render();
  }
}

function toggleVoicePanel(projectId) {
  if (!projectId) return;
  const vs = getVoiceState(projectId);
  if (vs.open) {
    if (activeVoiceSession?.projectId === projectId) stopActiveVoiceSession();
    vs.open = false;
    render();
    return;
  }
  vs.open = true;
  vs.error = '';
  render();
  void ensureVoiceServiceInfo(projectId, true);
}

function toggleVoiceRecording(projectId) {
  if (!projectId) return;
  const vs = getVoiceState(projectId);
  if (activeVoiceSession?.projectId === projectId) {
    stopActiveVoiceSession();
    render();
    return;
  }
  if (activeVoiceSession) {
    stopActiveVoiceSession({ notifySwitch: true });
  }
  vs.open = true;
  vs.error = '';
  if (!isSpeechRecognitionSupported(window)) {
    render();
    return;
  }
  const session = createSpeechRecognitionSession({
    win: window,
    lang: 'zh-CN',
    onInterim: text => {
      const cur = getVoiceState(projectId);
      cur.interimText = text;
      const liveEl = ui.projectId === projectId ? $('#voiceInterimText') : null;
      if (liveEl) {
        liveEl.textContent = text;
        const wrap = liveEl.closest('.voice-interim-box');
        if (wrap) wrap.hidden = !text;
      }
    },
    onFinal: chunk => {
      const cur = getVoiceState(projectId);
      cur.rawTranscript = appendTranscriptChunk(cur.rawTranscript, chunk);
      cur.interimText = '';
      if (ui.projectId === projectId) {
        const rawEl = $('#voiceRawInput');
        if (rawEl && document.activeElement === rawEl) {
          rawEl.value = cur.rawTranscript;
          const liveEl = $('#voiceInterimText');
          if (liveEl) {
            liveEl.textContent = '';
            const wrap = liveEl.closest('.voice-interim-box');
            if (wrap) wrap.hidden = true;
          }
        } else {
          render();
        }
      }
    },
    onError: ({ key }) => {
      const cur = getVoiceState(projectId);
      cur.recording = false;
      cur.interimText = '';
      cur.error = key ? t(key) : '';
      if (activeVoiceSession?.projectId === projectId) activeVoiceSession = null;
      if (ui.projectId === projectId) render();
    },
    onEnd: ({ pendingInterim }) => {
      const cur = getVoiceState(projectId);
      cur.recording = false;
      cur.interimText = '';
      if (pendingInterim) {
        cur.rawTranscript = appendTranscriptChunk(cur.rawTranscript, pendingInterim);
      }
      if (activeVoiceSession?.projectId === projectId) activeVoiceSession = null;
      if (ui.projectId === projectId) render();
    },
  });
  if (!session) {
    vs.error = t('voice.errStartFailed');
    render();
    return;
  }
  activeVoiceSession = { projectId, session };
  const started = session.start();
  if (started) {
    vs.recording = true;
    vs.interimText = '';
  } else {
    activeVoiceSession = null;
    vs.recording = false;
  }
  render();
  void ensureVoiceServiceInfo(projectId);
}

async function runVoiceCorrection(projectId) {
  if (!projectId) return;
  const vs = getVoiceState(projectId);
  if (activeVoiceSession?.projectId === projectId) {
    stopActiveVoiceSession();
  }
  const raw = String(vs.rawTranscript || '').trim();
  if (!raw) {
    notify(t('voice.toastNeedTranscript'));
    $('#voiceRawInput')?.focus();
    return;
  }
  const seq = ++vs.requestSeq;
  vs.correcting = true;
  vs.error = '';
  vs.fallbackReason = '';
  vs.riskConfirmed = false;
  render();
  try {
    const existingDraft = getComposer(projectId).text;
    const res = await adapter.correctVoiceTranscript(projectId, raw, existingDraft);
    if (vs.requestSeq !== seq) return;
    vs.correcting = false;
    vs.correctedText = String(res?.corrected ?? raw).trim() || raw;
    vs.changes = Array.isArray(res?.changes) ? res.changes : [];
    const serverRisks = Array.isArray(res?.risks) ? res.risks : [];
    vs.risks = serverRisks.length ? serverRisks : detectClientMeaningRisks(raw, vs.correctedText);
    vs.usedModel = Boolean(res?.usedModel);
    vs.mode = res?.mode || null;
    if (res?.service) vs.serviceInfo = res.service;
    vs.fallbackReason = res?.fallbackReason || '';
    vs.riskConfirmed = false;
  } catch (err) {
    if (vs.requestSeq !== seq) return;
    vs.correcting = false;
    vs.error = err?.message || t('voice.errGeneric');
  }
  if (ui.view === 'project' && ui.projectId === projectId) render();
}

function applyVoiceTextToComposer(projectId, source, mode = 'append') {
  if (!projectId) return;
  const vs = getVoiceState(projectId);
  if (activeVoiceSession?.projectId === projectId) {
    stopActiveVoiceSession();
  }
  const raw = String(vs.rawTranscript || '').trim();
  const corrected = String(vs.correctedText || '').trim();
  const useCorrected = source === 'corrected' && Boolean(corrected);
  const liveRisks = useCorrected ? detectClientMeaningRisks(raw, corrected) : [];
  const effectiveRisks = useCorrected ? (liveRisks.length ? liveRisks : (vs.risks || [])) : [];
  if (useCorrected && effectiveRisks.length > 0 && !vs.riskConfirmed) {
    notify(t('voice.riskConfirmRequired'));
    $('#voiceRiskConfirm')?.focus();
    return;
  }
  const textToInsert = useCorrected ? corrected : raw;
  if (!textToInsert) {
    notify(t('voice.toastNeedTranscript'));
    return;
  }
  const comp = getComposer(projectId);
  const composed = composeDraftWithVoice(comp.text, textToInsert, mode);
  comp.text = composed.nextDraft;
  vs.lastApplied = {
    source: useCorrected ? 'corrected' : 'original',
    insertMode: composed.insertMode,
    beforeDraft: composed.beforeDraft,
    afterDraft: composed.nextDraft,
    separator: composed.separator,
    appliedText: composed.appliedText,
    rawTranscript: raw,
    correctedText: corrected,
    risksCount: effectiveRisks.length,
  };
  vs.open = false;
  render();
  const input = $('#composerInput');
  if (input) {
    input.focus();
    input.selectionStart = input.selectionEnd = input.value.length;
  }
  notify(t('voice.toastApplied'));
}

function undoVoiceInsertion(projectId) {
  if (!projectId) return;
  const vs = getVoiceState(projectId);
  const res = undoAppliedVoiceDraft(vs.lastApplied);
  if (!res.ok) return;
  getComposer(projectId).text = res.nextDraft;
  vs.lastApplied = null;
  render();
  $('#composerInput')?.focus();
  notify(t('voice.toastUndone'));
}

function switchVoiceInsertedToOriginal(projectId) {
  if (!projectId) return;
  const vs = getVoiceState(projectId);
  const comp = getComposer(projectId);
  const res = switchAppliedDraftToOriginal(comp.text, vs.lastApplied);
  if (!res.ok) return;
  comp.text = res.nextDraft;
  vs.lastApplied = {
    ...vs.lastApplied,
    source: 'original',
    appliedText: String(vs.lastApplied.rawTranscript || '').trim(),
    afterDraft: res.nextDraft,
    risksCount: 0,
  };
  render();
  $('#composerInput')?.focus();
  notify(res.overwroteManualEdits ? t('voice.toastSwitchedRawManual') : t('voice.toastSwitchedRaw'));
}

function revertVoiceCorrection(projectId) {
  if (!projectId) return;
  const vs = getVoiceState(projectId);
  vs.requestSeq += 1;
  vs.correcting = false;
  vs.correctedText = '';
  vs.changes = [];
  vs.risks = [];
  vs.usedModel = false;
  vs.mode = null;
  vs.fallbackReason = '';
  vs.riskConfirmed = false;
  render();
  notify(t('voice.toastRevertedCorrection'));
}

function renderVoiceRiskRegionHtml(vs) {
  const risks = vs.risks || [];
  if (!risks.length) return '';
  return `
    <div class="voice-risk-box" role="alert">
      <div class="voice-risk-title">⚠ ${esc(t('voice.riskHeading'))}</div>
      <ul class="voice-risk-list">
        ${risks.map(risk => `
          <li class="voice-risk-item is-${esc(risk.severity || 'medium')}">
            <span class="voice-risk-tag">${esc(t('voice.riskKind.' + risk.kind))}</span>
            <span class="voice-risk-msg">${esc(risk.message)}</span>
            ${risk.originalSnippet || risk.correctedSnippet ? `
              <div class="voice-risk-snippets">
                ${risk.originalSnippet ? `<span>${esc(t('voice.riskOrigPrefix'))}<code>${esc(risk.originalSnippet)}</code></span>` : ''}
                ${risk.correctedSnippet ? `<span>${esc(t('voice.riskCorrPrefix'))}<code>${esc(risk.correctedSnippet)}</code></span>` : ''}
              </div>
            ` : ''}
          </li>
        `).join('')}
      </ul>
      <label class="voice-risk-confirm">
        <input type="checkbox" id="voiceRiskConfirm" ${vs.riskConfirmed ? 'checked' : ''}>
        <span>${esc(t('voice.riskConfirmLabel'))}</span>
      </label>
    </div>
  `;
}

function renderVoiceUndoStrip(projectId) {
  const vs = getVoiceState(projectId);
  if (!vs.lastApplied) return '';
  const la = vs.lastApplied;
  return `
    <div class="voice-undo-strip" role="status">
      <div class="voice-undo-meta">
        <span>${esc(la.source === 'corrected' ? t('voice.undoStripCorrected') : t('voice.undoStripRaw'))}</span>
        ${la.risksCount > 0 ? `<span class="voice-risk-mini-badge">${esc(t('voice.undoStripRiskBadge', { count: la.risksCount }))}</span>` : ''}
      </div>
      <div class="voice-undo-actions">
        ${la.source === 'corrected' && la.rawTranscript ? `<button type="button" class="btn ghost xs" data-voice-switch-original="${esc(projectId)}">${esc(t('voice.switchToOriginalBtn'))}</button>` : ''}
        <button type="button" class="btn ghost xs" data-voice-reopen-review="${esc(projectId)}">${esc(t('voice.reopenReviewBtn'))}</button>
        <button type="button" class="btn xs" data-voice-undo-insert="${esc(projectId)}">${esc(t('voice.undoInsertBtn'))}</button>
      </div>
    </div>
  `;
}

function renderVoicePanel(proj, comp) {
  const vs = getVoiceState(proj.id);
  if (!vs.open) return '';
  const speechSupported = isSpeechRecognitionSupported(window);
  const hasExistingDraft = Boolean(String(comp.text || '').trim());
  const hasRaw = Boolean(String(vs.rawTranscript || '').trim());
  const hasCorrected = Boolean(String(vs.correctedText || '').trim());
  const needsRiskConfirm = hasCorrected && (vs.risks?.length || 0) > 0 && !vs.riskConfirmed;
  const statusLabel = vs.recording
    ? t('voice.statusRecording')
    : vs.correcting
      ? t('voice.statusCorrecting')
      : t('voice.statusReady');
  const aiDisclosure = vs.serviceLoading
    ? t('voice.disclosureAiLoading')
    : vs.serviceInfo?.dataDestination
      ? t('voice.disclosureAiPrefix', { destination: vs.serviceInfo.dataDestination })
      : (vs.serviceError ? t('voice.disclosureAiPrefix', { destination: vs.serviceError }) : t('voice.disclosureAiUnavailable'));

  return `
    <section class="voice-panel" aria-label="${esc(t('voice.panelAria'))}">
      <div class="voice-panel-head">
        <div class="voice-panel-title-wrap">
          <strong>🎤 ${esc(t('voice.panelTitle'))}</strong>
          <span class="voice-status-pill ${vs.recording ? 'is-recording' : vs.correcting ? 'is-busy' : ''}">${esc(statusLabel)}</span>
        </div>
        <button type="button" class="btn ghost xs" data-voice-close-panel="${esc(proj.id)}" aria-label="${esc(t('btn.close'))}">✕</button>
      </div>

      <div class="voice-disclosure-box">
        <div class="voice-disclosure-head">${esc(t('voice.disclosureTitle'))}</div>
        <p>${esc(speechSupported ? t('voice.disclosureSpeechSupported') : t('voice.disclosureSpeechUnsupported'))}</p>
        <p>${esc(aiDisclosure)}</p>
      </div>

      <div class="voice-controls-row">
        ${speechSupported ? `
          <button type="button" class="btn sm ${vs.recording ? 'danger' : 'primary'}" data-voice-toggle-record="${esc(proj.id)}">
            ${esc(vs.recording ? t('voice.stopRecord') : t('voice.startRecord'))}
          </button>
        ` : `<span class="voice-unsupported-badge">${esc(t('voice.unsupportedBadge'))}</span>`}
        <button type="button" class="btn sm" data-voice-correct="${esc(proj.id)}" ${vs.correcting ? 'disabled' : ''}>
          ${esc(vs.correcting ? t('voice.correctingBtn') : t('voice.correctBtn'))}
        </button>
        <button type="button" class="btn ghost sm" data-voice-insert-raw="${esc(proj.id)}" data-voice-insert-mode="${hasExistingDraft ? 'append' : 'replace'}" ${hasRaw ? '' : 'disabled'}>
          ${esc(hasExistingDraft ? t('voice.appendRawDirect') : t('voice.insertRawDirect'))}
        </button>
        <button type="button" class="btn ghost sm" data-voice-clear="${esc(proj.id)}" ${hasRaw || hasCorrected ? '' : 'disabled'}>
          ${esc(t('voice.clearBtn'))}
        </button>
      </div>

      ${vs.error ? `<div class="voice-error-box" role="alert">${esc(vs.error)}</div>` : ''}

      <div class="voice-interim-box" ${vs.interimText ? '' : 'hidden'}>
        <span>${esc(t('voice.interimLabel'))}</span>
        <span id="voiceInterimText">${esc(vs.interimText)}</span>
      </div>

      <div class="voice-field-group">
        <label for="voiceRawInput">${esc(t('voice.rawLabel'))}</label>
        <textarea class="voice-textarea" id="voiceRawInput" rows="3" placeholder="${esc(t('voice.rawPlaceholder'))}">${esc(vs.rawTranscript)}</textarea>
      </div>

      ${hasCorrected ? `
        <div class="voice-review-box">
          <div class="voice-review-head">
            <strong>${esc(t('voice.reviewTitle'))}</strong>
            <span class="voice-service-badge ${vs.usedModel ? 'is-model' : 'is-local'}">
              ${esc(vs.usedModel && vs.serviceInfo
                ? t('voice.serviceUsedModel', { provider: vs.serviceInfo.providerLabel, model: vs.serviceInfo.modelName || vs.serviceInfo.modelId || '' })
                : t('voice.serviceUsedLocal'))}
            </span>
          </div>
          ${vs.fallbackReason ? `<div class="voice-fallback-note">${esc(vs.fallbackReason)}</div>` : ''}
          <div id="voiceRiskRegion">${renderVoiceRiskRegionHtml(vs)}</div>
          <div class="voice-compare-grid">
            <div class="voice-compare-col">
              <div class="voice-compare-label">${esc(t('voice.originalSnapshotLabel'))}</div>
              <div class="voice-original-snapshot">${esc(vs.rawTranscript)}</div>
            </div>
            <div class="voice-compare-col">
              <label class="voice-compare-label" for="voiceCorrectedInput">${esc(t('voice.correctedLabel'))}</label>
              <textarea class="voice-textarea is-corrected" id="voiceCorrectedInput" rows="3">${esc(vs.correctedText)}</textarea>
            </div>
          </div>
          ${vs.changes?.length ? `
            <div class="voice-changes-row">
              <span class="voice-changes-label">${esc(t('voice.changesLabel'))}：</span>
              ${vs.changes.slice(0, 8).map(ch => `<span class="voice-change-chip">${esc(ch.from || '∅')} → <strong>${esc(ch.to || '∅')}</strong>${ch.reason ? ` (${esc(ch.reason)})` : ''}</span>`).join('')}
            </div>
          ` : `<div class="field-hint">${esc(t('voice.noChangesHint'))}</div>`}
          <div class="voice-apply-bar">
            <span class="voice-never-autosend">${esc(t('voice.neverAutoSendHint'))}</span>
            <div class="voice-apply-actions">
              <button type="button" class="btn ghost sm" data-voice-revert-correction="${esc(proj.id)}">${esc(t('voice.revertCorrection'))}</button>
              <button type="button" class="btn sm" data-voice-apply-original="${esc(proj.id)}" data-voice-insert-mode="${hasExistingDraft ? 'append' : 'replace'}">
                ${esc(hasExistingDraft ? t('voice.appendOriginal') : t('voice.fillOriginal'))}
              </button>
              ${hasExistingDraft ? `
                <button type="button" class="btn sm" data-voice-apply-corrected="${esc(proj.id)}" data-voice-insert-mode="replace" ${needsRiskConfirm ? 'disabled' : ''}>
                  ${esc(t('voice.replaceCorrected'))}
                </button>
                <button type="button" class="btn primary sm" data-voice-apply-corrected="${esc(proj.id)}" data-voice-insert-mode="append" ${needsRiskConfirm ? 'disabled' : ''}>
                  ${esc(t('voice.appendCorrected'))}
                </button>
              ` : `
                <button type="button" class="btn primary sm" data-voice-apply-corrected="${esc(proj.id)}" data-voice-insert-mode="replace" ${needsRiskConfirm ? 'disabled' : ''}>
                  ${esc(t('voice.fillCorrected'))}
                </button>
              `}
            </div>
          </div>
        </div>
      ` : `<div class="voice-never-autosend">${esc(t('voice.neverAutoSendHint'))}</div>`}
    </section>
  `;
}

const DEADLINE_PRESETS = [
  { id: 'none', label: '闹钟：不限' },
  { id: '15', label: '闹钟：15 分钟' },
  { id: '30', label: '闹钟：30 分钟' },
  { id: '60', label: '闹钟：60 分钟' },
  { id: '120', label: '闹钟：120 分钟' },
  { id: 'custom_min', label: '闹钟：自定义分钟' },
  { id: 'at_time', label: '闹钟：指定时间' },
];

function resolveComposerDeadline(comp) {
  if (!comp || !comp.deadlinePreset || comp.deadlinePreset === 'none') {
    return { deadlineMinutes: null, deadlineAt: null, error: null };
  }
  if (comp.deadlinePreset === 'at_time') {
    const raw = String(comp.deadlineAtInput || '').trim();
    if (!raw) return { deadlineMinutes: null, deadlineAt: null, error: t('composer.deadlineErrEmpty') };
    const dt = new Date(raw);
    if (Number.isNaN(dt.getTime())) return { deadlineMinutes: null, deadlineAt: null, error: t('composer.deadlineErrInvalid') };
    if (dt.getTime() <= Date.now()) return { deadlineMinutes: null, deadlineAt: null, error: t('composer.deadlineErrPast') };
    return { deadlineMinutes: null, deadlineAt: dt.toISOString(), error: null };
  }
  const mins = Number(comp.deadlinePreset === 'custom_min' ? comp.deadlineCustomMinutes : comp.deadlinePreset);
  if (!Number.isInteger(mins) || mins < 1 || mins > 1440) {
    return { deadlineMinutes: null, deadlineAt: null, error: t('composer.deadlineErrRange') };
  }
  return { deadlineMinutes: mins, deadlineAt: null, error: null };
}

function formatDeadlineTime(iso) {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return new Intl.DateTimeFormat(getIntlLocale(), { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(d);
  } catch {
    return '';
  }
}

function formatDeadlineCountdown(targetMs) {
  const seconds = Math.max(0, Math.ceil((targetMs - Date.now()) / 1000));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = seconds % 60;
  const pad = value => String(value).padStart(2, '0');
  return hours ? `${hours}:${pad(minutes)}:${pad(rest)}` : `${pad(minutes)}:${pad(rest)}`;
}

// Shared by the first render and the 1s refresh so the running deadline pill text cannot drift between them.
function deadlineRunningText(time, targetMs) {
  return t('tele.deadlineRunning', { time, countdown: formatDeadlineCountdown(targetMs) });
}

function updateDeadlineCountdowns() {
  // Expire live badges even when the snapshot feed or the browser connection stalls.
  for (const el of document.querySelectorAll('time.model-age')) {
    const at = Date.parse(el.dateTime);
    el.textContent = modelAge(at);
    const box = el.closest('.model-progress');
    const out = Date.parse(box.querySelector('time.model-out')?.dateTime);
    const reasoning = Date.parse(box.querySelector('time.model-reasoning')?.dateTime);
    const client = Date.parse(box.querySelector('time.model-client')?.dateTime);
    const next = reasoning > (out || 0) && Date.now() - reasoning < 15000 ? 'reasoning'
      : Date.now() - out < 15000 ? 'generating' : Date.now() - at >= 180000 ? 'quiet'
      : Date.now() - client < 15000 ? 'client' : 'waiting';
    if (box.classList.contains(next)) continue;
    box.className = 'model-progress ' + next;
    box.querySelector('b').textContent = t('progress.' + next);
    box.querySelector('p').textContent = progressHint(next, Number.isFinite(out));
  }
  for (const el of document.querySelectorAll('[data-deadline-countdown]')) {
    const targetMs = Number(el.dataset.deadlineCountdown);
    if (!Number.isFinite(targetMs)) continue;
    el.textContent = `⏰ ${deadlineRunningText(el.dataset.deadlineTime || '', targetMs)}`;
  }
}

function formatDeadlineBadge(run) {
  if (!run) return '';
  if (run.deadlineAlarm || run.pauseKind === 'DEADLINE') {
    const atLabel = formatDeadlineTime(run.deadlineAt || run.deadlineAlarm?.deadlineAt);
    const tip = run.deadlineAlarm?.message || t('tele.deadlineReachedTip');
    const text = atLabel ? t('tele.deadlineReachedAt', { time: atLabel }) : t('tele.deadlineReached');
    return `<span class="deadline-pill alarm" title="${esc(tip)}">⏰ ${esc(text)}</span>`;
  }
  if (!run.deadlineAt) return '';
  const targetMs = new Date(run.deadlineAt).getTime();
  if (Number.isNaN(targetMs)) return '';
  const atLabel = formatDeadlineTime(run.deadlineAt);
  const remaining = Math.max(0, targetMs - Date.now());
  const soonCls = run.status === 'running' && remaining <= 5 * 60_000 ? 'soon' : '';
  if (run.status === 'running') {
    const text = deadlineRunningText(atLabel, targetMs);
    return `<span class="deadline-pill ${soonCls}" data-deadline-countdown="${targetMs}" data-deadline-time="${esc(atLabel)}" title="${esc(t('tele.deadlineAtTip', { time: atLabel }))}">⏰ ${esc(text)}</span>`;
  }
  return `<span class="deadline-pill" title="${esc(t('tele.deadlineAtTip', { time: atLabel }))}">⏰ ${esc(t('tele.deadlineIdle', { time: atLabel }))}</span>`;
}

function checkDeadlineAlarms() {
  const st = adapter.getState();
  for (const proj of st.projects || []) {
    for (const run of proj.runs || []) {
      const alarm = run.deadlineAlarm;
      if (!alarm) continue;
      const key = `${proj.id}:${run.id}:${alarm.id || alarm.time}`;
      if (ui.seenDeadlineAlarms.has(key)) continue;
      ui.seenDeadlineAlarms.add(key);
      if (run.status === 'running' || run.status === 'paused') {
        ui.completionNotifs.push({
          id: `alarm-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
          kind: 'deadline',
          projectId: proj.id,
          projectName: proj.name,
          runId: run.id,
          round: run.round,
          message: alarm.message || t('notif.deadlineDefault'),
        });
        notify(t('notif.deadlineToast', { project: proj.name, round: run.round }));
      }
    }
  }
}

function resolveComposerMaxRework(comp) {
  if (!comp) return 2;
  if (comp.reworkPreset === 'unlimited') return null;
  if (comp.reworkPreset === 'custom') {
    const n = Math.trunc(Number(comp.reworkCustom));
    return Number.isFinite(n) && n >= 1 ? Math.min(999, n) : 3;
  }
  const n = Math.trunc(Number(comp.reworkPreset));
  return Number.isFinite(n) && n >= 0 ? Math.min(999, n) : 2;
}

const REWORK_PRESETS = [
  { id: '0', label: '返工：不自动' },
  { id: '1', label: '返工：1 轮' },
  { id: '2', label: '返工：2 轮' },
  { id: '3', label: '返工：3 轮' },
  { id: '5', label: '返工：5 轮' },
  { id: '10', label: '返工：10 轮' },
  { id: 'custom', label: '返工：自定义' },
  { id: 'unlimited', label: '返工：无上限 ∞' },
];

const permissionActions = {
  file_read: '读取文件', file_search: '搜索文件', file_write: '修改或新建文件', file_delete: '删除文件',
  git_read: '查看 Git', git_write: '修改本地 Git', git_push: '推送到远端',
  command_build_test: '运行构建与测试', command_shell: '运行通用终端命令',
  network: '联网工具', external_tool: '在浏览器操作本机网页',
};
const permissionChoices = [...PERMISSION_OPTIONS, { id: 'custom', label: '自定义规则', short: '自定义', desc: '按细粒度规则逐项放行或审批' }];

function composerPolicy(composer) {
  if (composer.permissionId === 'public_research' || composer.permissionId === 'research') {
    return { permissionLevel: 'research', customPolicy: null, allowNativeSubagents: false };
  }
  return {
    permissionLevel: composer.permissionId,
    customPolicy: composer.permissionId === 'custom' ? composer.customPolicy : null,
    allowNativeSubagents: composer.permissionId === 'full_access' ? Boolean(composer.allowNativeSubagents) : false,
    allowHostWide: composer.permissionId === 'full_access' && composer.allowHostWide === true,
  };
}

function budgetPreview(project, composer) {
  const limit = composer.budgetLimit ?? 0;
  const tierId = tierForBudgetLimit(limit);
  const budget = BUDGET_OPTIONS.find(item => item.id === tierId) ?? BUDGET_OPTIONS[1];
  const recent = project.runs.find(run => run.status === 'completed' && run.budgetSpentTokens > 0);
  const reviewers = project.members.filter(member => member.baseRole === 'REVIEWER').length;
  const leaders = project.members.filter(member => member.baseRole === 'LEADER').length;
  const workers = project.members.filter(member => member.baseRole === 'PARTICIPANT').length;
  const baseline = reviewers || leaders ? 2 + leaders * 2 + workers + reviewers : 1;
  const localeStr = getIntlLocale();
  const previous = recent ? t('composer.budgetPreviewPrev', { tokens: recent.budgetSpentTokens.toLocaleString(localeStr) }) : '';
  const amount = limit ? `${limit.toLocaleString(localeStr)} Token` : t('composer.budgetPreviewUnlimited');
  const native = composer.permissionId !== 'full_access' ? '' : composer.allowHostWide
    ? t('composer.budgetPreviewNativeHost', { turns: budget.claudeNativeTurns })
    : t('composer.budgetPreviewNativeLocal');
  return t('composer.budgetPreviewBase', { baseline, previous, amount, native });
}

function openCustomPermissionModal(composer) {
  const custom = composer.customPolicy;
  openModal(t('modal.customPerm.title'), `
    <form id="custom-permission-form">
      <p class="field-hint">${esc(t('modal.customPerm.hint'))}</p>
      <div class="permission-rules">
        ${Object.keys(permissionActions).map(action => `
          <label class="input-label">${esc(getPermissionActionLabel(action))}
            <select class="select-input" name="${action}">
              ${Object.entries({ deny: t('modal.customPerm.deny'), ask: t('modal.customPerm.ask'), allow: t('modal.customPerm.allow') }).map(([id, name]) =>
                `<option value="${id}" ${id === custom?.rules?.[action] ? 'selected' : ''}>${esc(name)}</option>`).join('')}
            </select>
          </label>`).join('')}
      </div>
      <label class="permission-check"><input type="checkbox" name="publicWebOnly" ${custom?.publicWebOnly !== false ? 'checked' : ''}> ${esc(t('modal.customPerm.publicWebOnly'))}</label>
      <div class="modal-actions"><button class="btn primary" type="submit">${esc(t('modal.customPerm.save'))}</button></div>
    </form>`);
}

/**
 * 渲染账号头像（优先 Google 个人照片，拿不到时显示账号姓名首字）+ 右下角独立 AI 品牌小图标。
 */
function accountAvatarHtml(account, providerId, size = '') {
  const provId = providerId || account?.providerId || 'codex';
  const nameChar = (account?.ownerName || account?.alias || '?').trim().slice(0, 1).toUpperCase();
  const demoTip = account?.googleAvatarUrl
    ? t(account.avatarIsDemo ? 'account.avatarDemoTip' : 'account.avatarPhotoTip', { alias: account.alias, email: account.maskedEmail })
    : t('account.avatarInitialTip', { alias: account?.alias || t('account.unselected') });
  return `
    <span class="acct-avatar-wrap ${size}" title="${esc(demoTip)}">
      ${account?.googleAvatarUrl
        ? `<img class="acct-photo" src="${esc(account.googleAvatarUrl)}" data-avatar-initial="${esc(nameChar)}" alt="${esc(account.alias)}" referrerpolicy="no-referrer">`
        : `<span class="acct-initial">${esc(nameChar)}</span>`}
      <span class="acct-brand-badge" title="${esc(adapter.getProvider(provId)?.name || provId)}">${brandIcon(provId)}</span>
    </span>
  `;
}

function statusPillHtml(statusKey, customLabel = '') {
  const meta = STATUS_META[statusKey] || STATUS_META.idle;
  const label = customLabel || getStatusLabel(statusKey) || meta.label;
  return `<span class="status-pill ${meta.tone}"><span>${meta.icon}</span><span>${esc(label)}</span></span>`;
}

function accountStatusBadge(acc) {
  if (!acc || acc.status === 'disconnected') return `<span class="status-pill neutral">${esc(t('accountStatus.disconnected'))}</span>`;
  if (acc.status === 'quota_exhausted') return `<span class="status-pill error">${esc(t('accountStatus.quota_exhausted'))}</span>`;
  if (acc.status === 'reauth_needed') return `<span class="status-pill waiting">${esc(t('accountStatus.reauth_needed'))}</span>`;
  return `<span class="status-pill success">${esc(t('accountStatus.connected'))}</span>`;
}

// Older catalogs and saved accounts may still label the metered deepseek-account route as a subscription.
function billingTypeOf(account, provider) {
  if ((account?.providerId ?? provider?.id) === 'deepseek-harness') return 'payg';
  return account?.billingType ?? provider?.billingType;
}

function billingLabel(type) {
  if (type === 'payg') return t('billing.payg');
  if (type === 'local') return t('billing.local');
  return t('billing.subscription');
}

function hasValidQuotaPct(pct) {
  return pct !== null && pct !== undefined && pct !== '' && Number.isFinite(Number(pct));
}

function formatQuotaPctLabel(pct) {
  if (!hasValidQuotaPct(pct)) return t('tele.na');
  return `${Math.max(0, Math.min(100, Number(pct)))}%`;
}

// quotaState comes from /api/accounts?quota=1 ('ok' | 'exhausted' | 'unsupported' | 'failed' | 'payg' | 'local' | 'offline').
// Older payloads lack it, so fall back to the provider heuristic. A missing reading is never shown as exhausted.
function accountQuotaStateOf(acc) {
  if (acc?.providerId === 'deepseek-harness' && !['offline', 'exhausted'].includes(acc.quotaState)) {
    return acc.status === 'quota_exhausted' ? 'exhausted' : 'payg';
  }
  if (acc?.quotaState) return acc.quotaState;
  if (acc?.status === 'quota_exhausted') return 'exhausted';
  if (acc?.billingType === 'payg') return 'payg';
  if (acc?.billingType === 'local') return 'local';
  if (acc?.quota) return 'ok';
  return ['codex', 'antigravity'].includes(acc?.providerId) ? 'failed' : 'unsupported';
}

function accountQuotaStateText(acc, compact = false) {
  const state = accountQuotaStateOf(acc);
  if (state === 'payg') return t(compact ? 'tele.quotaPaygNa' : 'account.quotaPayg');
  if (state === 'local') return t('account.quotaLocalFree');
  if (state === 'exhausted') return t('account.quotaExhausted');
  if (state === 'offline') return t('account.quotaOffline');
  if (state === 'failed') return t(compact ? 'tele.quotaFailed' : 'account.quotaQueryFailed');
  return t(compact ? 'tele.quotaUnsupported' : 'account.quotaUnsupported');
}

function formatAccountQuotaFoot(acc) {
  if (acc.providerId === 'deepseek-harness') return accountQuotaStateText(acc);
  if (!acc.quota) return accountQuotaStateText(acc) + (accountQuotaStateOf(acc) === 'failed' && acc.quotaNote ? ' · ' + acc.quotaNote : '');
  const shortLabel = acc.quota.shortLabel || t('account.quotaShortFallback');
  const shortPart = hasValidQuotaPct(acc.quota.shortRemainPct)
    ? t('account.quotaShortRemain', { label: shortLabel, pct: formatQuotaPctLabel(acc.quota.shortRemainPct) })
    : t('account.quotaShortNa', { label: shortLabel }) + (acc.quota.shortNote ? '（' + acc.quota.shortNote + '）' : '');
  const weekPart = hasValidQuotaPct(acc.quota.weeklyRemainPct)
    ? t('account.quotaWeekRemain', { pct: formatQuotaPctLabel(acc.quota.weeklyRemainPct) })
    : '';
  return shortPart + weekPart;
}

function weeklyRingHtml(pct) {
  if (!hasValidQuotaPct(pct)) return '';
  const clamped = Math.max(0, Math.min(100, Number(pct)));
  const r = 13;
  const c = 2 * Math.PI * r;
  const offset = c * (1 - clamped / 100);
  const lowCls = clamped <= 20 ? 'low' : '';
  return `<div class="week-ring" title="${esc(t('account.weekRingTitle', { pct: clamped }))}">
    <svg viewBox="0 0 34 34" aria-hidden="true">
      <circle class="week-ring-bg" cx="17" cy="17" r="${r}"></circle>
      <circle class="week-ring-fg ${lowCls}" cx="17" cy="17" r="${r}" stroke-dasharray="${c.toFixed(1)}" stroke-dashoffset="${offset.toFixed(1)}"></circle>
    </svg>
    <span>${clamped}%</span>
  </div>`;
}

function defaultAccountForProvider(provId) {
  const list = adapter.getConnectedAccounts(provId);
  return list[0] || null;
}

const PROVIDER_ROLE_PROFILES = {
  codex: {
    REVIEWER: { displayName: '独立审查员', responsibility: '独立核验代码改动、逻辑漏洞与验收标准', fitReason: '适合严格代码与逻辑把关，降低单模型盲区', effort: 'high' },
    LEADER: { displayName: '技术组长', responsibility: '拆解开发任务、协调成员实现并汇总验证结果', fitReason: '适合研发类任务拆分与多成员进度统筹', effort: 'medium' },
    PARTICIPANT: { displayName: '实现执行员', responsibility: '执行具体编码、脚本验证与接口实现任务', fitReason: '适合精准补丁修改、脚本验证与接口实现', effort: 'medium' },
  },
  'openai-api': {
    REVIEWER: { displayName: '独立审查员', responsibility: '独立核验代码改动、逻辑漏洞与验收标准', fitReason: '适合严格代码与逻辑把关，降低单模型盲区', effort: 'high' },
    LEADER: { displayName: '技术组长', responsibility: '拆解研发任务、协调执行并汇总测试结果', fitReason: '适合研发类任务拆分与多成员进度统筹', effort: 'medium' },
    PARTICIPANT: { displayName: '实现执行员', responsibility: '承担编码修改、脚本验证与接口实现', fitReason: '适合精准补丁修改与接口实现', effort: 'medium' },
  },
  antigravity: {
    REVIEWER: { displayName: '交付质检员', responsibility: '核查最终报告完整度、可读性与事实一致性', fitReason: '适合报告、简报与多资料汇总成品核验', effort: 'medium' },
    LEADER: { displayName: '内容策划组长', responsibility: '统筹多份资料调研、结构规划与成稿整合', fitReason: '适合多份资料调研、方案撰写与结构统筹', effort: 'medium' },
    PARTICIPANT: { displayName: '资料整理员', responsibility: '汇总多份文件要点并提炼清晰结构', fitReason: '适合多文件汇总、摘要提炼与视觉结构梳理', effort: 'medium' },
  },
  'gemini-api': {
    REVIEWER: { displayName: '交付质检员', responsibility: '核查报告完整度、可读性与多资料一致性', fitReason: '适合报告、简报与长上下文成品核验', effort: 'medium' },
    LEADER: { displayName: '内容策划组长', responsibility: '统筹多份资料调研、方案撰写与结构梳理', fitReason: '适合长上下文调研与多资料方案统筹', effort: 'medium' },
    PARTICIPANT: { displayName: '资料整理员', responsibility: '汇总多份文档要点并提炼清晰结论', fitReason: '适合多文件汇总与摘要提炼', effort: 'medium' },
  },
  'claude-code': {
    REVIEWER: { displayName: '逻辑审查员', responsibility: '独立核验长文推理、边界条件与代码质量', fitReason: '适合深度逻辑核验、边界挑刺与质量把关', effort: 'high' },
    LEADER: { displayName: '架构与方案组长', responsibility: '拆解复杂架构、协调撰写并统筹整体质量', fitReason: '适合复杂架构拆解与高质量方案统筹', effort: 'medium' },
    PARTICIPANT: { displayName: '写作与代码执行员', responsibility: '负责深度写作、代码重构与细节核对', fitReason: '适合长文本撰写、代码重构与细节打磨', effort: 'medium' },
  },
  'anthropic-api': {
    REVIEWER: { displayName: '逻辑审查员', responsibility: '独立核验长文推理、边界条件与代码质量', fitReason: '适合深度逻辑核验、边界挑刺与质量把关', effort: 'high' },
    LEADER: { displayName: '架构与方案组长', responsibility: '拆解复杂架构、协调撰写并统筹整体质量', fitReason: '适合复杂架构拆解与高质量方案统筹', effort: 'medium' },
    PARTICIPANT: { displayName: '写作与代码执行员', responsibility: '负责深度写作、代码重构与细节核对', fitReason: '适合长文本撰写、代码重构与细节打磨', effort: 'medium' },
  },
  'deepseek-api': {
    REVIEWER: { displayName: '推理复核员', responsibility: '复算推理步骤并核查逻辑一致性', fitReason: '适合高性价比逻辑复核与步骤验证', effort: 'medium' },
    LEADER: { displayName: '分析与算法组长', responsibility: '拆解推理与分析子任务并汇总结果', fitReason: '适合复杂推理拆解与数据处理统筹', effort: 'medium' },
    PARTICIPANT: { displayName: '推理分析执行员', responsibility: '承担数据分析、算法实现与批量整理', fitReason: '适合高性价比代码与数据处理任务', effort: 'medium' },
  },
  ollama: {
    REVIEWER: { displayName: '本机隐私审查员', responsibility: '在本地离线核验敏感资料与输出合规性', fitReason: '适合敏感资料本机离线核验，零数据外传', effort: 'default' },
    LEADER: { displayName: '离线协调组长', responsibility: '在本机环境下拆分并统筹隐私敏感任务', fitReason: '适合本机隐私任务拆分与免费统筹', effort: 'default' },
    PARTICIPANT: { displayName: '本地快速执行员', responsibility: '在本地离线完成文档整理与初稿生成', fitReason: '适合零额度本机文档整理与快速初稿', effort: 'default' },
  },
  api: {
    REVIEWER: { displayName: '按量独立审查员', responsibility: '使用按量 API 独立核验最终交付结果', fitReason: '适合订阅额度紧张时以按量 API 做独立把关', effort: 'medium' },
    LEADER: { displayName: '按量任务组长', responsibility: '拆解子任务并协调团队推进', fitReason: '适合独立配额下的弹性任务统筹', effort: 'medium' },
    PARTICIPANT: { displayName: '按量执行员', responsibility: '承担具体调研、写作或实现任务', fitReason: '适合按量计费的弹性并发执行', effort: 'medium' },
  },
  mock: {
    REVIEWER: { displayName: '模拟审查员', responsibility: '使用内置模拟模型演练独立审查流程', fitReason: '零额度测试多角色与审查验收流程', effort: 'default' },
    LEADER: { displayName: '模拟组长', responsibility: '使用内置模拟模型演练子任务拆分流程', fitReason: '零额度测试分组协作流程', effort: 'default' },
    PARTICIPANT: { displayName: '模拟执行员', responsibility: '使用内置模拟模型演练具体执行流程', fitReason: '零额度测试多成员协作流程', effort: 'default' },
  },
};

function formatRecommendationItems(roleKey, items) {
  return (Array.isArray(items) ? items : []).map(({ account: acc, model: mod, effort, reason, remainingPercent, occupiedSeats }) => {
    const prov = adapter.getProvider(acc.providerId);
    const tpl = PROVIDER_ROLE_PROFILES[acc.providerId]?.[roleKey] || {
      displayName: BASE_ROLE_META[roleKey]?.label || '参与者',
      responsibility: BASE_ROLE_META[roleKey]?.desc || '',
    };
    return {
      providerId: acc.providerId,
      accountId: acc.id,
      modelId: mod.id,
      providerName: prov?.name || acc.providerId,
      modelName: mod.name || mod.id,
      displayName: tpl.displayName,
      responsibility: tpl.responsibility,
      accountLabel: acctLabel(acc),
      fitReason: reason,
      effort,
      remainingPercent: remainingPercent ?? null,
      occupiedSeats: occupiedSeats ?? 0,
    };
  });
}

function buildRecommendationPayload(roleKey, general = {}, coordinatorMode = 'team', options = {}) {
  const current = general?.providerId ? adapter.getModel(general.providerId, general.modelId, general.accountId) : null;
  const accounts = adapter.getConnectedAccounts().map(acc => ({
    ...acc,
    models: adapter.getModels(acc.providerId, acc.id),
  }));
  return {
    role: roleKey,
    memberName: options.memberName || '',
    memberFunction: options.memberFunction || '',
    coordinatorMode,
    existingMembers: Array.isArray(options.existingMembers) ? options.existingMembers : [],
    accounts,
    general: general?.providerId ? { ...current, ...general, providerId: general.providerId } : undefined,
    demo: adapter.demo,
  };
}

/**
 * 严格按用户已连接且有可用模型的 AI 账号动态生成多维推荐候选（未连接的厂商绝不推荐）。
 */
function getDynamicRecommendations(roleKey, general = {}, coordinatorMode = 'team', options = {}) {
  const payload = buildRecommendationPayload(roleKey, general, coordinatorMode, options);
  return formatRecommendationItems(roleKey, rankAccountModels(payload));
}

let amRecTimer = null;
let amRecSeq = 0;

function renderAddMemberRecHtml(recommendations, loading = false) {
  if (!recommendations.length) {
    return `<p class="field-hint">${loading ? '正在结合实时剩余额度计算推荐…' : '连接有可用模型的 AI 账号后即可获得智能推荐。'}</p>`;
  }
  return `<div class="rec-strip am-rec-strip">${recommendations.map(rc => `
    <div class="rec-card">
      <div>
        <strong>${esc(joinMeta(rc.providerName, rc.modelName, EFFORT_LABELS[rc.effort] || rc.effort))}</strong>
        <small>${esc(joinMeta(rc.accountLabel, rc.fitReason))}</small>
      </div>
      <button type="button" class="btn xs" data-am-pick-rec="1"
        data-rec-provider="${esc(rc.providerId)}"
        data-rec-account="${esc(rc.accountId)}"
        data-rec-model="${esc(rc.modelId)}"
        data-rec-effort="${esc(rc.effort || 'default')}">选用</button>
    </div>`).join('')}</div>`;
}

function applyAddMemberRecommendation(rec) {
  const provSel = $('#amProv');
  const acctSel = $('#amAcct');
  const modSel = $('#amModel');
  const effSel = $('#amEffort');
  if (!provSel || !acctSel || !modSel || !effSel || !rec) return;
  provSel.value = rec.providerId;
  const accts = adapter.getConnectedAccounts(rec.providerId);
  acctSel.innerHTML = accts.length
    ? accts.map(a => `<option value="${esc(a.id)}">${esc(acctLabel(a))}</option>`).join('')
    : '<option value="">该 AI 暂无已连接账号</option>';
  if (rec.accountId) acctSel.value = rec.accountId;
  const models = adapter.getModels(rec.providerId, acctSel.value);
  modSel.innerHTML = models.map(x => `<option value="${esc(x.id)}">${esc(x.name)}</option>`).join('');
  if (rec.modelId) modSel.value = rec.modelId;
  const chosenModel = adapter.getModel(rec.providerId, modSel.value, acctSel.value) || models[0];
  const efforts = chosenModel?.efforts?.length ? chosenModel.efforts : ['default'];
  const targetEffort = efforts.includes(rec.effort) ? rec.effort : defaultEffortFor(chosenModel);
  effSel.innerHTML = efforts.map(ef => `<option value="${esc(ef)}" ${ef === targetEffort ? 'selected' : ''}>${esc(EFFORT_LABELS[ef] || ef)}</option>`).join('');
}

function refreshAddMemberRecommendations(projectId, immediate = false) {
  clearTimeout(amRecTimer);
  const run = async () => {
    const box = $('#amRecBox');
    if (!box) return;
    const roleKey = $('#amRole')?.value || 'PARTICIPANT';
    const memberName = $('#amName')?.value || '';
    const memberFunction = $('#amResp')?.value || '';
    const proj = adapter.getProject(projectId);
    const generalMember = proj?.members?.find(m => m.baseRole === 'GENERAL_LEADER');
    const general = generalMember?.primary || {};
    const existingMembers = proj?.members || [];
    const localRecs = getDynamicRecommendations(roleKey, general, 'team', { memberName, memberFunction, existingMembers });
    box.innerHTML = renderAddMemberRecHtml(localRecs);
    if (adapter.demo) return;
    const seq = ++amRecSeq;
    try {
      const res = await fetch('/api/recommendations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          role: roleKey,
          memberName,
          memberFunction,
          existingMembers,
          general: general?.providerId ? general : undefined,
          coordinatorMode: 'team',
        }),
      });
      if (!res.ok || seq !== amRecSeq) return;
      const data = await res.json();
      const targetBox = $('#amRecBox');
      if (targetBox && Array.isArray(data?.recommendations) && data.recommendations.length) {
        targetBox.innerHTML = renderAddMemberRecHtml(formatRecommendationItems(roleKey, data.recommendations));
      }
    } catch {}
  };
  if (immediate) void run();
  else amRecTimer = setTimeout(() => { void run(); }, 180);
}

function renderRecommendations(role, general, coordinatorMode, options = {}) {
  const recommendations = getDynamicRecommendations(role, general, coordinatorMode, options);
  if (!recommendations.length) {
    return '<p class="field-hint">连接有可用模型的 AI 账号后即可获得推荐。</p>';
  }
  return `<div class="rec-strip">${recommendations.map(rc => `
    <div class="rec-card">
      <div>
        <strong>${esc(joinMeta(rc.providerName, rc.modelName, EFFORT_LABELS[rc.effort] || rc.effort))}</strong>
        <small>${esc(joinMeta(rc.accountLabel, rc.fitReason))}</small>
      </div>
      <button type="button" class="btn xs" data-wiz-pick-rec="${role}" data-rec-account="${esc(rc.accountId)}" data-rec-model="${esc(rc.modelId)}">${esc(t('btn.select'))}</button>
    </div>`).join('')}</div>`;
}

const coordinatorModes = {
  team: { label: '团队统筹', hint: '优先轻量模型，负责拆分、派发和汇总，具体执行交给队友。' },
  solo: { label: '单模型执行', hint: '由一个模型直接完成任务，优先推荐能独立交付的通用模型。' },
};

function applyGeneralRecommendation(wizard, rec) {
  Object.assign(wizard.general, { providerId: rec.providerId, accountId: rec.accountId, modelId: rec.modelId, effort: rec.effort });
  wizard.general.backups = ensureBackupsArray(wizard.general).filter(backup => backup.accountId !== rec.accountId);
}

function applyBlueprintToWizard(wizard) {
  const goal = String(wizard.projectGoal || '').trim();
  if (!goal) {
    wizard.goalMatchedKey = '';
    wizard.autoMatchedSummary = '';
    return false;
  }
  const bp = suggestTeamBlueprint(goal, adapter.getConnectedAccounts(), adapter.getModels, adapter.demo);
  if (!bp.hasGoal || !bp.seats.length) return false;
  const genSeat = bp.seats.find(s => s.role === 'GENERAL_LEADER');
  if (genSeat) {
    wizard.general.displayName = genSeat.displayName;
    wizard.general.responsibility = genSeat.responsibility;
    if (genSeat.recommendation) {
      const rec = genSeat.recommendation;
      Object.assign(wizard.general, {
        providerId: rec.account.providerId,
        accountId: rec.account.id,
        modelId: rec.model.id,
        effort: rec.effort,
      });
      wizard.general.backups = ensureBackupsArray(wizard.general).filter(b => b.accountId !== rec.account.id);
    }
  }
  wizard.members = bp.seats.filter(s => s.role !== 'GENERAL_LEADER').map((seat, idx) => {
    const rec = seat.recommendation;
    const acc = rec ? rec.account : adapter.getConnectedAccounts()[0];
    const prov = adapter.getProvider(acc?.providerId || 'codex');
    const mod = rec ? rec.model : (adapter.getModels(prov?.id, acc?.id)[0] || prov?.models?.[0] || null);
    return {
      tempId: `tmp-bp-${Date.now().toString(36)}-${idx}`,
      baseRole: seat.role,
      displayName: seat.displayName,
      responsibility: seat.responsibility,
      providerId: acc?.providerId || 'codex',
      accountId: acc?.id || '',
      modelId: mod?.id || '',
      effort: rec?.effort || defaultEffortFor(mod),
      fitReason: rec?.reason || '',
      backups: [],
      leaderId: '',
    };
  });
  wizard.coordinatorMode = wizard.members.length ? 'team' : 'solo';
  wizard.goalMatchedKey = goal;
  wizard.autoMatchedSummary = bp.summary;
  wizard.expandedMemberId = null;
  wizard.expandedGeneral = false;
  return true;
}

function renderWizMemberRecStrip(targetKey, roleKey, memberName, memberFunction, general, coordinatorMode, existingMembers) {
  if (ui.wizard?.nativeSession && (targetKey === 'general' || findWizardTarget(targetKey)?.nativeSession)) return '';
  const recs = getDynamicRecommendations(roleKey, general, coordinatorMode, {
    memberName,
    memberFunction,
    existingMembers,
  });
  if (!recs.length) {
    return '<p class="field-hint">连接有可用额度的 AI 账号后即可实时推荐匹配模型。</p>';
  }
  return `<div class="rec-strip wiz-member-rec-strip">${recs.map(rc => `
    <div class="rec-card">
      <div>
        <strong>${esc(joinMeta(rc.providerName, rc.modelName, EFFORT_LABELS[rc.effort] || rc.effort))}</strong>
        <small>${esc(joinMeta(rc.accountLabel, rc.fitReason))}</small>
      </div>
      <button type="button" class="btn xs" data-wiz-apply-rec="${esc(targetKey)}" data-rec-account="${esc(rc.accountId)}" data-rec-model="${esc(rc.modelId)}" data-rec-effort="${esc(rc.effort || '')}">${esc(t('btn.select'))}</button>
    </div>`).join('')}</div>`;
}

function initWizardDraft() {
  const st = adapter.getState();
  const recommended = getDynamicRecommendations('GENERAL_LEADER')[0];
  const firstAcc = recommended ? adapter.getAccount(recommended.accountId)
    : adapter.getConnectedAccounts().find(account => account.status === 'connected' && account.providerId === 'mock');
  const provId = firstAcc?.providerId || 'codex';
  const prov = adapter.getProvider(provId) || st.providers[0];
  const firstModel = adapter.getModels(prov?.id, firstAcc?.id)[0];
  return {
    step: 1,
    coordinatorMode: 'team',
    generalManualSelection: false,
    expandedGeneral: false,
    autoStaffing: false,
    nativeSession: null,
    nativeSessionAccountId: '',
    nativeSessionCandidates: [],
    nativeSessionLoading: false,
    nativeSessionFeedback: '',
    nativeSessionAlternatives: [],
    goalMatchedKey: '',
    autoMatchedSummary: '',
    general: {
      providerId: provId,
      accountId: firstAcc?.id || '',
      modelId: recommended?.modelId || firstModel?.id || '',
      effort: recommended?.effort || defaultEffortFor(firstModel),
      displayName: '总负责人',
      responsibility: BASE_ROLE_META.GENERAL_LEADER.desc,
      backups: [],
    },
    members: [],
    projectName: '',
    projectGoal: '',
    workspaceDir: '',
    groupId: st.groups[0]?.id || null,
  };
}

const TAB_LABELS = { mindmap: '思维导图', output: '输出', chat: '成员私聊', evidence: '资料库' };

function captureNavSnapshot() {
  return {
    view: ui.view,
    projectId: ui.projectId,
    runId: ui.runId,
    tab: ui.tab,
    selectedTarget: ui.selectedTarget ? { ...ui.selectedTarget } : null,
  };
}

function navSnapshotKey(snap) {
  if (!snap) return '';
  return `${snap.view}|${snap.projectId || ''}|${snap.runId || ''}|${snap.tab || ''}|${snap.selectedTarget?.type || ''}|${snap.selectedTarget?.id || ''}`;
}

function pushNavHistory() {
  const snap = captureNavSnapshot();
  if (snap.view === 'wizard') return;
  const last = ui.navBackStack[ui.navBackStack.length - 1];
  if (last && navSnapshotKey(last) === navSnapshotKey(snap)) return;
  ui.navBackStack.push(snap);
  if (ui.navBackStack.length > 40) ui.navBackStack.shift();
}

function describeNavSnapshot(snap) {
  if (!snap) return '';
  if (snap.view === 'home') return t('nav.home');
  if (snap.view === 'project') {
    const proj = adapter.getProject(snap.projectId);
    const tabLabel = getTabLabel(snap.tab);
    return proj ? `${proj.name} · ${tabLabel}` : tabLabel;
  }
  return t('nav.prevView');
}

function goBackUiStep() {
  const curKey = navSnapshotKey(captureNavSnapshot());
  while (ui.navBackStack.length) {
    const prev = ui.navBackStack.pop();
    if (!prev || navSnapshotKey(prev) === curKey) continue;
    if (prev.view === 'project' && !adapter.getProject(prev.projectId)) continue;
    ui.wizard = null;
    ui.popover = null;
    ui.issueOverride = null;
    if (prev.view === 'home') {
      openHome({ skipHistory: true });
      return true;
    }
    if (prev.view === 'project') {
      openProject(prev.projectId, { runId: prev.runId, tab: prev.tab, skipHistory: true });
      ui.selectedTarget = prev.selectedTarget ? { ...prev.selectedTarget } : null;
      render();
      return true;
    }
  }
  return false;
}

function navBackBtnHtml() {
  const top = ui.navBackStack[ui.navBackStack.length - 1];
  const disabled = !top;
  const tip = top ? t('nav.backTip', { target: describeNavSnapshot(top) }) : t('nav.backEmpty');
  return `<button type="button" class="btn sm ghost nav-back-btn" data-ui-go-back="1" ${disabled ? 'disabled' : ''} title="${esc(tip)}" aria-label="${esc(tip)}">${esc(t('nav.back'))}</button>`;
}

function openWizard() {
  if (ui.projectId) stopActiveVoiceSession({ notifySwitch: true });
  pushNavHistory();
  ui.wizard = initWizardDraft();
  ui.view = 'wizard';
  ui.mobileSidebarOpen = false;
  ui.popover = null;
  render();
}

const PROJECT_VIEW_STATE_KEY = 'mesh_project_view_state_v1';
const projectViewStateMap = new Map();
let lastSavedViewSig = '';

function readAllProjectViewStates() {
  try {
    const raw = localStorage.getItem(PROJECT_VIEW_STATE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function loadProjectViewState(projectId) {
  if (!projectId) return null;
  if (projectViewStateMap.has(projectId)) return projectViewStateMap.get(projectId);
  const all = readAllProjectViewStates();
  const entry = all[projectId] || null;
  if (entry) projectViewStateMap.set(projectId, entry);
  return entry;
}

function saveCurrentProjectViewState() {
  if (ui.view !== 'project' || !ui.projectId) return;
  const proj = adapter.getProject(ui.projectId);
  const latestRunId = proj?.runs?.[0]?.id || null;
  const entry = {
    tab: ui.tab || 'output',
    runId: ui.runId || latestRunId,
    wasLatest: !ui.runId || ui.runId === latestRunId,
    selectedTarget: ui.selectedTarget ? { type: ui.selectedTarget.type, id: ui.selectedTarget.id } : null,
  };
  const sig = `${ui.projectId}|${entry.tab}|${entry.runId || ''}|${entry.wasLatest}|${entry.selectedTarget ? `${entry.selectedTarget.type}:${entry.selectedTarget.id}` : ''}`;
  if (sig === lastSavedViewSig) return;
  lastSavedViewSig = sig;
  projectViewStateMap.set(ui.projectId, entry);
  try {
    const all = readAllProjectViewStates();
    all[ui.projectId] = entry;
    localStorage.setItem(PROJECT_VIEW_STATE_KEY, JSON.stringify(all));
  } catch {}
}

function openProject(projectId, opts = {}) {
  const proj = adapter.getProject(projectId);
  if (!proj) return;
  if (ui.projectId && ui.projectId !== proj.id) {
    stopActiveVoiceSession({ notifySwitch: true });
  }
  saveCurrentProjectViewState();
  if (!opts.skipHistory) pushNavHistory();
  const saved = loadProjectViewState(proj.id);
  ui.view = 'project';
  ui.projectId = proj.id;
  const savedRunValid = saved?.runId && proj.runs.some(r => r.id === saved.runId);
  ui.runId = opts.runId || (saved && !saved.wasLatest && savedRunValid ? saved.runId : proj.runs[0]?.id || null);
  const validTabs = new Set(['mindmap', 'output', 'chat', 'evidence', ...(!adapter.demo ? ['supervision'] : [])]);
  const savedTab = saved?.tab && validTabs.has(saved.tab) ? saved.tab : null;
  ui.tab = opts.tab || savedTab || (proj.runs.length === 0 ? 'output' : proj.defaultTab || 'output');
  ui.toolsOpen = false;
  ui.mobileSidebarOpen = false;
  if (opts.selectTarget !== undefined) {
    ui.selectedTarget = opts.selectTarget;
  } else if (saved?.selectedTarget) {
    const t = saved.selectedTarget;
    const okNode = t.type === 'node' && proj.members.some(m => m.id === t.id);
    ui.selectedTarget = (t.type === 'edge' || okNode) ? { type: t.type, id: t.id } : null;
  } else {
    ui.selectedTarget = null;
  }
  ui.issueOverride = opts.issue ? { runId: ui.runId, issue: opts.issue } : null;
  ui.popover = null;
  if (ui.tab === 'output') adapter.markRunRead(proj.id, ui.runId);
  if (ui.tab === 'evidence' && ui.runId) {
    void adapter.fetchRunEvidence(proj.id, ui.runId).catch(() => {});
  }
  if (!adapter.demo) {
    void adapter.fetchProjectSchedules(proj.id).catch(() => {});
  }
  render();
}

function alertIssue(alert) {
  return {
    kind: alert.targetType, targetId: alert.targetId, reason: alert.reason,
    label: alert.targetType === 'edge' ? '成员交流异常' : '成员执行异常',
  };
}

function getRunIssue(project, run) {
  if (!run) return null;
  if (run.issue) return run.issue;
  const alert = (adapter.getState().alerts || []).findLast(item => item.projectId === project.id && item.runId === run.id);
  if (alert) return alertIssue(alert);
  if (run.status !== 'error') return null;
  if (run.reviewStatus === 'rejected') {
    return { kind: 'review', targetId: project.members.find(member => member.baseRole === 'REVIEWER')?.id,
      label: '独立审查未通过', reason: run.deliverable?.reviewNotes || '本轮没有保存具体审查说明。' };
  }
  return { kind: 'run', label: '运行失败', reason: '本轮没有保存具体异常说明。' };
}

function formatRunIssueReason(reason) {
  return String(reason ?? '').replace(/(?<!\d)[ \t]*(\d{1,2}）)/g, '\n$1').trim();
}

function jumpToRunIssue(project, run, issue = getRunIssue(project, run)) {
  if (!issue) return;
  const nodeExists = issue.kind === 'node' && project.members.some(member => member.id === issue.targetId);
  const edgeExists = issue.kind === 'edge' && run.edges?.some(edge => edge.id === issue.targetId);
  const graph = nodeExists || edgeExists;
  openProject(project.id, {
    runId: run.id, tab: graph ? 'mindmap' : 'output', issue: graph ? null : issue,
    selectTarget: graph ? { type: issue.kind, id: issue.targetId } : null,
  });
  requestAnimationFrame(() => {
    if (ui.projectId !== project.id || ui.runId !== run.id) return;
    if (graph) {
      const diagramItem = $(`[data-select-${issue.kind}="${CSS.escape(issue.targetId)}"]`);
      diagramItem?.scrollIntoView({ block: 'center', inline: 'center' });
    }
    const detail = graph ? $('.detail-drawer .drawer-error-box') : $('#run-issue-detail');
    detail?.scrollIntoView({ block: 'start', inline: 'nearest' });
    detail?.focus({ preventScroll: true });
  });
}

function openHome(opts = {}) {
  if (ui.projectId) stopActiveVoiceSession({ notifySwitch: true });
  if (!opts.skipHistory) pushNavHistory();
  ui.view = 'home';
  ui.projectId = null;
  ui.selectedTarget = null;
  ui.issueOverride = null;
  ui.toolsOpen = window.innerWidth > 860 && adapter.getState().settings.rightRailOpenOnHome;
  ui.mobileSidebarOpen = false;
  ui.popover = null;
  render();
}

/* ==================== GLOBAL ALERTS & SIDEBAR ==================== */

function renderGlobalAlerts() {
  const bar = $('#global-alert-bar');
  const alerts = adapter.getState().alerts || [];
  if (!alerts.length) {
    bar.hidden = true;
    bar.innerHTML = '';
    return;
  }
  bar.hidden = false;
  bar.innerHTML = alerts.map(a => `
    <div class="global-alert-item">
      <button type="button" class="global-alert-trigger" data-jump-alert="${esc(a.id)}">
        <span class="alert-icon-badge" aria-hidden="true">!</span>
        <span class="alert-copy">
          ${a.projectPaused ? `<span class="alert-paused-pill">${esc(t('alert.projectPaused'))}</span>` : ''}
          <strong>${esc(a.projectName || adapter.getProject(a.projectId)?.name)}</strong>
          <span>· ${esc(a.who)}</span>
          <span>· ${esc(a.step)}：${esc(a.reason)}</span>
        </span>
        <span class="alert-cta">${esc(t('alert.locateIssue'))}</span>
      </button>
      <button type="button" class="alert-dismiss" data-dismiss-alert="${esc(a.id)}" aria-label="${esc(t('alert.dismiss'))}">×</button>
    </div>
  `).join('');
}

function renderSidebar() {
  const st = adapter.getState();
  const userName = st.user.isDefaultName ? t('sidebar.localUser') : st.user.name;
  const userInitials = st.user.isDefaultName ? t('sidebar.localUserInitials') : st.user.initials;
  const showUnread = st.settings.showUnreadBadges;
  const activeProjects = st.projects.filter(p => !p.archived);
  const archivedProjects = st.projects.filter(p => p.archived);
  const pinned = activeProjects.filter(p => p.pinned);
  const unpinned = activeProjects.filter(p => !p.pinned);

  const renderProjRow = p => {
    const active = ui.view === 'project' && ui.projectId === p.id;
    const latestRun = p.runs[0];
    const hasAlert = st.alerts.some(a => a.projectId === p.id);
    const dotCls = hasAlert || latestRun?.status === 'paused' || latestRun?.status === 'error'
      ? 'error'
      : latestRun?.status === 'running' ? 'running' : '';
    return `<div class="proj-row ${active ? 'active' : ''} ${p.archived ? 'archived' : ''}">
      <button type="button" class="proj-open-btn" data-open-project="${esc(p.id)}">
        <span class="proj-status-dot ${dotCls}" aria-hidden="true"></span>
        ${p.pinned && !p.archived ? `<span class="proj-pin-glyph" title="${esc(t('sidebar.pinnedTip'))}">★</span>` : ''}
        <span class="proj-name">${esc(p.name)}</span>
        ${showUnread && p.unreadCount > 0 && !p.archived ? `<span class="proj-unread-badge" title="${esc(t('sidebar.unreadTip', { count: p.unreadCount }))}">${p.unreadCount}</span>` : ''}
      </button>
      <button type="button" class="proj-more-btn" data-proj-menu="${esc(p.id)}" aria-label="${esc(t('sidebar.moreActions'))}" title="${esc(t('sidebar.moreActionsTip'))}">⋯</button>
    </div>`;
  };

  const groupsHtml = st.groups.map(g => {
    const items = unpinned.filter(p => p.groupId === g.id);
    return `<section class="tree-section">
      <div class="tree-section-head">
        <button type="button" class="group-toggle" data-toggle-group="${esc(g.id)}" aria-expanded="${!g.collapsed}">
          <span>${g.collapsed ? '▸' : '▾'}</span>
          <span>${esc(g.name)} (${items.length})</span>
        </button>
      </div>
      ${g.collapsed ? '' : (items.length ? items.map(renderProjRow).join('') : `<div style="padding:4px 10px;font-size:11.5px;color:#8a9b92">${esc(t('sidebar.noProjects'))}</div>`)}
    </section>`;
  }).join('');

  const ungrouped = unpinned.filter(p => !p.groupId || !st.groups.some(g => g.id === p.groupId));
  const archivedHtml = archivedProjects.length ? `
    <section class="tree-section" style="margin-top:8px;padding-top:6px;border-top:1px solid var(--border)">
      <div class="tree-section-head">
        <button type="button" class="group-toggle" data-toggle-archived="1" aria-expanded="${!ui.archivedCollapsed}">
          <span>${ui.archivedCollapsed ? '▸' : '▾'}</span>
          <span>${esc(t('sidebar.archived', { count: archivedProjects.length }))}</span>
        </button>
      </div>
      ${ui.archivedCollapsed ? '' : archivedProjects.map(renderProjRow).join('')}
    </section>
  ` : '';
  const sidebar = $('#sidebar');
  sidebar.className = `sidebar ${ui.mobileSidebarOpen ? 'mobile-open' : ''}`;
  $('#sidebar-scrim').hidden = !(ui.mobileSidebarOpen || (window.innerWidth <= 860 && ui.toolsOpen));

  sidebar.innerHTML = `
    <div class="sidebar-top">
      <button type="button" class="brand-btn" data-go-home="1" title="${esc(t('app.brandTitle'))}">
        <img class="brand-mark-img" src="/icons/apple-touch-icon.png" alt="${esc(t('app.brand'))}" width="28" height="28">
        <span class="brand-wordmark">MESH ${getLocale() === 'zh' ? '<span class="brand-cn">脉思</span>' : ''}</span>
      </button>
      ${adapter.demo ? `<span class="demo-pill">${esc(t('app.demoMode'))}</span>`
        : `<button type="button" class="demo-pill version-pill" data-open-self-update="1" title="${esc(t('selfUpdate.open'))}">${esc(RELEASE_VERSION)}</button>`}
    </div>
    <div class="sidebar-actions">
      <button type="button" class="btn primary sidebar-new-btn" data-open-wizard="1">${esc(t('sidebar.newProject'))}</button>
      <button type="button" class="btn ghost sidebar-home-btn ${ui.view === 'home' ? 'active' : ''}" data-go-home="1">${esc(t('sidebar.home'))}</button>
      ${!adapter.demo ? reminderSidebarButton() : ''}
    </div>
    <div class="project-tree">
      ${pinned.length ? `<section class="tree-section"><div class="tree-section-head"><span>${esc(t('sidebar.pinned'))}</span></div>${pinned.map(renderProjRow).join('')}</section>` : ''}
      <div class="tree-section-head" style="padding-top:4px">
        <span>${esc(t('sidebar.groups'))}</span>
        <button type="button" class="group-add-btn" data-new-group="1" title="${esc(t('sidebar.newGroupTip'))}">＋</button>
      </div>
      ${groupsHtml}
      ${ungrouped.length ? `<section class="tree-section"><div class="tree-section-head"><span>${esc(t('sidebar.ungrouped'))}</span></div>${ungrouped.map(renderProjRow).join('')}</section>` : ''}
      ${archivedHtml}
    </div>
    ${renderSidebarToolsFold()}
    <div class="sidebar-user">
      <button type="button" class="user-card-btn" data-open-profile="1" title="${esc(t('sidebar.profileTip'))}">
        ${st.user.googleAvatarUrl
          ? `<img class="user-avatar" style="object-fit:cover;border:1.5px solid #c5dece" src="${st.user.googleAvatarUrl}" alt="${esc(userName)}">`
          : `<span class="user-avatar">${esc(userInitials)}</span>`}
        <span class="user-meta">
          <strong>${esc(userName)}</strong>
          ${st.user.roleTitle ? `<small>${esc(st.user.roleTitle)}</small>` : ''}
        </span>
      </button>
      <button type="button" class="sidebar-lang-btn" data-set-lang="${getLocale() === 'zh' ? 'en' : 'zh'}" title="${getLocale() === 'zh' ? '切换为英文界面 (Switch to English)' : 'Switch to Chinese (切换为中文界面)'}" aria-label="${esc(t('lang.label'))}">${getLocale() === 'zh' ? 'EN' : '中'}</button>
    </div>
  `;
}

// `<details>` attributes for a fold whose open state survives render(); see the capture 'toggle' listener.
function foldAttrs(key) {
  return `data-fold="${esc(key)}"${ui.folds.has(key) ? ' open' : ''}`;
}

// Secondary entry points, folded at the bottom of the sidebar instead of a permanent right rail.
function renderSidebarToolsFold() {
  const connected = adapter.getConnectedAccounts();
  const memoryLabel = getLocale() === 'en' ? 'Global Memory' : '全局记忆';
  return `<details class="sidebar-tools" ${foldAttrs('sidebar-tools')}>
    <summary>${esc(t('rail.tools'))}</summary>
    <div class="sidebar-tools-list">
      <button type="button" class="sidebar-tool" data-open-tool="connect">${esc(t('rail.connectAi'))}<span class="sidebar-tool-count">${connected.length}</span></button>
      ${!adapter.demo ? `<a class="sidebar-tool social-account-link" id="sidebarSocialAccounts" href="/gmail-inbox">${esc(t('home.connections'))}</a>` : ''}
      ${!adapter.demo ? `<button type="button" class="sidebar-tool" data-open-tool="skills">${esc(t('skills.title'))}</button>` : ''}
      ${!adapter.demo ? `<button type="button" class="sidebar-tool" data-open-tool="mcp">${esc(t('mcp.title'))}</button>` : ''}
      <button type="button" class="sidebar-tool" data-open-tool="memory">${esc(memoryLabel)}</button>
      <button type="button" class="sidebar-tool" data-open-tool="mobile">${esc(t('rail.mobile'))}</button>
      <button type="button" class="sidebar-tool" data-open-tool="agents">${esc(t('rail.agents'))}</button>
      <button type="button" class="sidebar-tool" data-open-tool="onboarding">${esc(t('rail.onboarding'))}</button>
      ${adapter.demo ? `<a class="sidebar-tool" href="/">${esc(t('rail.backToProd'))}</a>` : `<a class="sidebar-tool" href="/?demo=1">${esc(t('rail.openDemo'))}</a>`}
    </div>
  </details>`;
}

function renderToolsRail() {
  const connected = adapter.getConnectedAccounts();
  $('#app-shell').classList.toggle('tools-collapsed', !ui.toolsOpen);

  // Collapsed means hidden: the same entries are in the sidebar's Tools fold.
  if (!ui.toolsOpen) {
    $('#tools-rail').innerHTML = '';
    return;
  }

  $('#tools-rail').innerHTML = `
    <div class="rail-head">
      <strong>${esc(t('rail.tools'))}</strong>
      <button type="button" class="btn ghost xs" data-toggle-tools="0" title="${esc(t('rail.collapseTip'))}">${esc(t('rail.collapse'))}</button>
    </div>
    <div class="rail-list">
      <button type="button" class="rail-item" data-open-tool="connect">
        <span class="rail-item-icon">⚡</span>
        <span class="rail-item-body">
          <span class="rail-item-title"><span>${esc(t('rail.connectAi'))}</span><span class="rail-item-count">${connected.length}</span></span>
        </span>
      </button>
      <button type="button" class="rail-item" data-open-tool="memory">
        <span class="rail-item-icon">🧠</span>
        <span class="rail-item-body">
          <span class="rail-item-title"><span>${getLocale() === 'en' ? 'Global Memory' : '全局记忆'}</span></span>
        </span>
      </button>
      <button type="button" class="rail-item" data-open-tool="mobile">
        <span class="rail-item-icon">📱</span>
        <span class="rail-item-body">
          <span class="rail-item-title"><span>${esc(t('rail.mobile'))}</span></span>
        </span>
      </button>
      <button type="button" class="rail-item" data-open-tool="onboarding">
        <span class="rail-item-icon">📖</span>
        <span class="rail-item-body">
          <span class="rail-item-title"><span>${esc(t('rail.onboarding'))}</span></span>
        </span>
      </button>
      <button type="button" class="rail-item" data-open-tool="agents">
        <span class="rail-item-icon">◈</span>
        <span class="rail-item-body">
          <span class="rail-item-title"><span>${esc(t('rail.agents'))}</span><span class="demo-pill">${esc(t('rail.demoTag'))}</span></span>
        </span>
      </button>
    </div>
    <div class="rail-foot-note">
      <span>${adapter.demo ? esc(t('app.demoMode')) : `${esc(t('app.brand'))} ${RELEASE_VERSION}`}</span>
      ${adapter.demo ? `<a href="/">${esc(t('rail.backToProd'))}</a>` : `<a href="/?demo=1">${esc(t('rail.openDemo'))}</a>`}
    </div>
  `;
}

/* ==================== HOME VIEW ==================== */

let gmailUnread = 0;

function faultReportsButton() {
  return faultReports ? `<button type="button" class="btn sm" data-fault-reports="1" aria-haspopup="dialog">${getLocale() === 'en' ? 'Fault reports' : '故障报告'}</button>` : '';
}

function renderHomeView() {
  const st = adapter.getState();
  const showUnread = st.settings.showUnreadBadges;
  const connected = adapter.getConnectedAccounts();
  const activeProjects = st.projects.filter(p => !p.archived);
  const archivedCount = st.projects.length - activeProjects.length;
  const recent = activeProjects.slice(0, 6);

  return `
    <div class="home-scroll">
      <div class="home-topbar">
        <button type="button" class="btn sm mobile-menu-btn" data-toggle-mobile-nav="1">${esc(t('home.mobileMenu'))}</button>
        ${navBackBtnHtml()}
        ${localDirectorButton()}
        ${faultReportsButton()}
        ${!ui.toolsOpen && window.innerWidth <= 860 ? `<button type="button" class="btn sm ghost" style="margin-left:auto" data-toggle-tools="1">${esc(t('home.toolsBtn'))}</button>` : ''}
      </div>
      <div class="home-inner">
        <section class="home-hero">
          <h1>${esc(t('home.greeting', { name: st.user.name }))}</h1>
          <div class="home-cta-row">
            <button type="button" class="btn primary home-cta-primary" id="homeNewProjectBtn" data-open-wizard="1">${esc(t('home.newProject'))}</button>
            <button type="button" class="btn home-cta-primary" data-open-tool="connect" id="homeConnectAiBtn">${esc(t('home.connectAi'))} <span class="home-cta-count">${connected.length}</span></button>
            <details class="fold-menu home-more" ${foldAttrs('home-more')}>
              <summary class="btn ghost">${esc(t('home.more'))}${gmailUnread ? '<span class="fold-dot" aria-hidden="true"></span>' : ''}</summary>
              <div class="fold-menu-panel">
                ${!adapter.demo ? `<a class="fold-menu-item social-account-link" id="homeGmailInbox" href="/gmail-inbox">${esc(t('home.connections'))}<span class="home-cta-count" id="homeGmailUnread" ${gmailUnread ? '' : 'hidden'}>${gmailUnread || ''}</span></a>` : ''}
                ${!adapter.demo ? '<button type="button" class="fold-menu-item" data-open-tool="skills">' + esc(t('skills.title')) + '</button>' : ''}
                <button type="button" class="fold-menu-item" data-open-tool="onboarding">${esc(t('home.onboarding'))}</button>
                ${adapter.demo ? `<button type="button" class="fold-menu-item" data-try-sample="1">${esc(t('home.trySample'))}</button>` : ''}
              </div>
            </details>
          </div>
          <div class="home-acct-strip" aria-label="${esc(t('home.acctStripAria'))}">
            ${adapter.demo ? `<span class="demo-pill" style="align-self:center">${esc(t('home.sampleAccts'))}</span>` : ''}
            ${connected.slice(0, 5).map(acc => `
              <button type="button" class="home-acct-pill" data-open-tool="connect" title="${esc(joinMeta(acc.alias, acc.maskedEmail, acc.userNote))}">
                ${accountAvatarHtml(acc, acc.providerId, 'sm')}
                <span><strong>${esc(acc.alias)}</strong></span>
                ${acc.status === 'quota_exhausted' ? `<span style="color:var(--red);font-size:11px;font-weight:700">${esc(t('home.quotaExhausted'))}</span>` : ''}
              </button>
            `).join('')}
          </div>
        </section>

        <section class="home-section" aria-label="${esc(t('home.recentProjects'))}">
          <div class="home-section-head">
            <h2>${esc(t('home.recentProjects'))}</h2>
            <span style="font-size:12px;color:var(--text-muted)">${activeProjects.length}${archivedCount ? esc(t('home.archivedCount', { count: archivedCount })) : ''}</span>
          </div>
          <div class="recent-list">
            ${recent.map(p => {
              const latest = p.runs[0];
              const stKey = latest?.status || 'idle';
              const showGoal = p.goal && p.goal.trim() && p.goal.trim() !== p.name.trim();
              return `<button type="button" class="recent-row" data-open-project="${esc(p.id)}">
                <span class="recent-main">
                  <span class="recent-title-line">
                    <strong>${esc(p.name)}</strong>
                    ${p.pinned ? `<span style="font-size:11px;color:var(--green);font-weight:700">${esc(t('home.pinnedTag'))}</span>` : ''}
                    ${showUnread && p.unreadCount > 0 ? `<span class="proj-unread-badge">${p.unreadCount}</span>` : ''}
                  </span>
                  ${showGoal ? `<span class="recent-goal">${esc(p.goal)}</span>` : ''}
                </span>
                <span class="recent-meta">
                  ${p.members.length > 1 ? `<span>${esc(t('home.memberCount', { count: p.members.length }))}</span>` : ''}
                  ${statusPillHtml(stKey)}
                </span>
              </button>`;
            }).join('')}
          </div>
        </section>
      </div>
    </div>
  `;
}

/* ==================== REUSABLE ACCOUNT + MODEL + BACKUP PICKER (WIZARD) ==================== */

function ensureBackupsArray(cfg) {
  if (!cfg) return [];
  if (!Array.isArray(cfg.backups)) {
    cfg.backups = cfg.backup && cfg.backup.enabled !== false && cfg.backup.accountId ? [{ ...cfg.backup }] : [];
  }
  return cfg.backups;
}

function renderRoleAccountPickerHtml(cfg, prefixKey, titleHint = '', opts = {}) {
  const st = adapter.getState();
  const prov = adapter.getProvider(cfg.providerId) || st.providers[0];
  const provAccounts = adapter.getConnectedAccounts(prov.id);
  const selAcc = adapter.getAccount(cfg.accountId) || provAccounts[0] || null;
  const models = adapter.getModels(prov.id, selAcc?.id);
  const selMod = models.find(m => m.id === cfg.modelId) || models[0];
  const backups = ensureBackupsArray(cfg);
  const bare = Boolean(opts.bare);
  const lockPrimary = Boolean(opts.lockPrimary);

  return `
    <div class="role-account-card ${bare ? 'bare' : ''}">
      ${titleHint ? `<div class="field-label"><span>${esc(titleHint)}</span></div>` : ''}
      <div class="role-account-primary-row">
        <button type="button" class="acct-pick-trigger" data-open-account-picker="${esc(prefixKey)}:primary" title="${esc(t('acctPicker.triggerTitle'))}" ${lockPrimary ? 'disabled' : ''}>
          <span class="acct-pick-trigger-left">
            ${accountAvatarHtml(selAcc, prov.id, bare ? '' : 'lg')}
            <span class="acct-pick-trigger-meta">
              <strong>${esc(selAcc ? selAcc.alias : t('acctPicker.chooseAccount'))}</strong>
              <small>${esc(selAcc ? joinMeta(prov.name, selAcc.maskedEmail) : t('acctPicker.chooseByProvider'))}</small>
            </span>
          </span>
          <span class="acct-pick-cta">${esc(selAcc ? t('acctPicker.switchCta') : t('acctPicker.selectCta'))}</span>
        </button>

        <div class="role-model-selects">
          <label class="input-label">${esc(t('acctPicker.modelLabel'))}
            <select class="select-input" data-acct-bind="${esc(prefixKey)}" data-slot="primary" data-field="modelId" ${lockPrimary ? 'disabled' : ''}>
              ${models.length ? models.map(m => `<option value="${esc(m.id)}" ${m.id === selMod?.id ? 'selected' : ''}>${esc(m.name)}</option>`).join('') : `<option value="">${esc(t('acctPicker.pickAccountFirst'))}</option>`}
            </select>
          </label>
          <label class="input-label">${esc(t('acctPicker.effortLabel'))}
            <select class="select-input" data-acct-bind="${esc(prefixKey)}" data-slot="primary" data-field="effort" ${lockPrimary ? 'disabled' : ''}>
              ${(selMod?.efforts || ['default']).map(ef => `<option value="${esc(ef)}" ${ef === cfg.effort ? 'selected' : ''}>${esc(getEffortLabel(ef))}</option>`).join('')}
            </select>
          </label>
        </div>
      </div>

      ${lockPrimary ? '<p class="field-hint">账号和模型已按原生对话绑定，取消连接后可重新选择。</p>' : `<div class="backup-section">
        ${backups.length ? `
          <div class="backup-list">
            ${backups.map((b, bIdx) => {
              const bProv = adapter.getProvider(b.providerId) || st.providers[0];
              const bSelAcc = adapter.getAccount(b.accountId) || null;
              const backupModels = adapter.getModels(bProv.id, bSelAcc?.id);
              const bSelMod = backupModels.find(m => m.id === b.modelId) || backupModels[0];
              const isPaygBackup = billingTypeOf(bSelAcc, bProv) === 'payg';
              return `
                <div class="backup-box">
                  <div class="backup-head">
                    <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                      <strong style="font-size:12px;color:var(--green)">${esc(t('acctPicker.backupIndex', { index: bIdx + 1 }))}</strong>
                      <span class="base-role-chip">${esc(bProv.name)}</span>
                    </div>
                    <div style="display:flex;align-items:center;gap:4px">
                      ${backups.length > 1 && bIdx > 0 ? `<button type="button" class="btn ghost xs" data-move-backup="${esc(prefixKey)}:${bIdx}:up" title="${esc(t('acctPicker.moveUp'))}">↑</button>` : ''}
                      ${backups.length > 1 && bIdx < backups.length - 1 ? `<button type="button" class="btn ghost xs" data-move-backup="${esc(prefixKey)}:${bIdx}:down" title="${esc(t('acctPicker.moveDown'))}">↓</button>` : ''}
                      <button type="button" class="btn ghost xs" data-remove-backup="${esc(prefixKey)}:${bIdx}">${esc(t('btn.remove'))}</button>
                    </div>
                  </div>
                  <div class="role-account-primary-row">
                    <button type="button" class="acct-pick-trigger" data-open-account-picker="${esc(prefixKey)}:backup:${bIdx}" style="padding:7px 10px">
                      <span class="acct-pick-trigger-left">
                        ${accountAvatarHtml(bSelAcc, bProv.id, '')}
                        <span class="acct-pick-trigger-meta">
                          <strong>${esc(bSelAcc ? bSelAcc.alias : t('acctPicker.chooseBackup'))}</strong>
                          <small>${esc(bSelAcc ? joinMeta(bProv.name, bSelAcc.maskedEmail) : t('acctPicker.clickToSelect'))}</small>
                        </span>
                      </span>
                      <span class="acct-pick-cta">${esc(t('acctPicker.switchCta'))}</span>
                    </button>
                    <div class="role-model-selects">
                      <label class="input-label">${esc(t('acctPicker.modelLabel'))}
                        <select class="select-input" data-acct-bind="${esc(prefixKey)}" data-slot="backup" data-bidx="${bIdx}" data-field="modelId">
                          ${backupModels.length ? backupModels.map(m => `<option value="${esc(m.id)}" ${m.id === bSelMod?.id ? 'selected' : ''}>${esc(m.name)}</option>`).join('') : `<option value="">${esc(t('acctPicker.noModels'))}</option>`}
                        </select>
                      </label>
                      <label class="input-label">${esc(t('acctPicker.effortLabel'))}
                        <select class="select-input" data-acct-bind="${esc(prefixKey)}" data-slot="backup" data-bidx="${bIdx}" data-field="effort">
                          ${(bSelMod?.efforts || ['default']).map(ef => `<option value="${esc(ef)}" ${ef === b.effort ? 'selected' : ''}>${esc(getEffortLabel(ef))}</option>`).join('')}
                        </select>
                      </label>
                    </div>
                  </div>
                  <div class="backup-controls-row">
                    <label style="display:inline-flex;align-items:center;gap:6px;font-size:12px;font-weight:560;cursor:pointer">
                      <input type="checkbox" style="width:15px;height:15px;accent-color:var(--green)" data-acct-bind="${esc(prefixKey)}" data-slot="backup" data-bidx="${bIdx}" data-field="autoSwitchOnQuota" ${b.autoSwitchOnQuota !== false ? 'checked' : ''}>
                      <span>${esc(t('acctPicker.autoSwitch'))}</span>
                    </label>
                    ${isPaygBackup ? `
                      <label class="cost-cap-inline">
                        <span>${esc(t('acctPicker.costCap'))}</span>
                        <input type="number" min="0.5" max="500" step="0.5" data-acct-bind="${esc(prefixKey)}" data-slot="backup" data-bidx="${bIdx}" data-field="costLimitUsd" value="${esc(b.costLimitUsd ?? 5)}">
                      </label>
                    ` : ''}
                  </div>
                </div>
              `;
            }).join('')}
          </div>
        ` : ''}
        <div class="backup-add-row">
          <button type="button" class="btn ghost xs" data-add-backup="${esc(prefixKey)}">${esc(backups.length ? t('acctPicker.addMoreBackup', { count: backups.length }) : t('acctPicker.addBackup'))}</button>
        </div>
      </div>`}
    </div>
  `;
}

function renderWizardView() {
  const w = ui.wizard;
  // Account discovery may finish while the steps are open. Apply newly available models to an unconfigured draft.
  if (w.step === 2 && !w.generalManualSelection && w.projectGoal.trim()
    && !adapter.getModel(w.general.providerId, w.general.modelId, w.general.accountId)
    && adapter.getConnectedAccounts().some(account => account.providerId !== "mock" && account.models?.length)) {
    applyBlueprintToWizard(w);
  }
  const st = adapter.getState();
  const glAcc = adapter.getAccount(w.general.accountId);
  const glProv = adapter.getProvider(w.general.providerId);
  const glMod = adapter.getModel(w.general.providerId, w.general.modelId, w.general.accountId);

  if (w.step === 1) {
    const hasGoal = Boolean((w.projectGoal || '').trim());
    return `
      <div class="wizard-wrap">
        <header class="wizard-header">
          <div style="display:flex;align-items:center;gap:10px">
            <button type="button" class="btn sm mobile-menu-btn" data-toggle-mobile-nav="1">☰</button>
            ${navBackBtnHtml()}
            <div class="wizard-steps">
              <span class="wizard-step-tag active"><span class="step-num">1</span>${esc(t('wizard.step1'))}</span>
              <span style="color:var(--border-strong)">/</span>
              <span class="wizard-step-tag"><span class="step-num">2</span>${esc(t('wizard.step2'))}</span>
            </div>
          </div>
          <div style="display:flex;align-items:center;gap:6px">
            <button type="button" class="btn ghost sm" data-open-tool="onboarding">${esc(t('topbar.guide'))}</button>
            <button type="button" class="btn ghost sm" data-wizard-cancel="1">${esc(t('btn.cancel'))}</button>
            ${renderLangSwitchHtml({ variant: 'topbar' })}
          </div>
        </header>

        <div class="wizard-body">
          <div class="wizard-inner wizard-inner-narrow">
            <div class="wizard-intro">
              <h1>${esc(t('wizard.step1Title'))}</h1>
              <p class="field-hint">${esc(t('wizard.step1Hint'))}</p>
            </div>
            <section class="wiz-project-card">
              <div class="wiz-project-row">
                <input class="text-input wiz-name-input" id="wizProjectName" maxlength="60" placeholder="${esc(t('wizard.namePlaceholder'))}" value="${esc(w.projectName)}">
                <select class="select-input wiz-group-select" id="wizGroupId" aria-label="${esc(t('wizard.groupAria'))}">
                  <option value="">${esc(t('wizard.noGroup'))}</option>
                  ${st.groups.map(g => `<option value="${esc(g.id)}" ${g.id === w.groupId ? 'selected' : ''}>${esc(g.name)}</option>`).join('')}
                </select>
              </div>
              ${adapter.demo?'':`<div class="wiz-native-session-controls"><button class="btn sm" type="button" data-import-project-note="1">${getLocale()==='en'?'Import conversation history':'导入对话历史'}</button>
                 ${w.importedNote?`<span class="field-hint">${esc(w.importedNote.title)} · ${w.importedNote.text.length}</span><button type="button" class="btn xs" data-remove-import="1">${getLocale()==='en'?'Remove':'移除'}</button>`:''}</div>`}
              <textarea class="textarea-input wiz-goal-textarea" id="wizProjectGoal" rows="3" maxlength="300" placeholder="${esc(t('wizard.goalPlaceholder'))}">${esc(w.projectGoal)}</textarea>
              <div style="display:flex;gap:8px;align-items:center;margin-top:8px">
                <input class="text-input" id="wizWorkspaceDir" style="flex:1" maxlength="400" placeholder="${esc(t('wizard.wsPlaceholder'))}" value="${esc(w.workspaceDir || '')}" ${w.nativeSession ? 'readonly' : ''}>
                ${adapter.demo || w.nativeSession ? '' : `<button type="button" class="btn sm" data-pick-ws-input="wizWorkspaceDir">${esc(t('wizard.pickFolder'))}</button><button type="button" class="btn ghost sm" data-toggle-ws-browser="wizWorkspaceDir" title="${esc(t('modal.workspace.dirListTip'))}">${esc(t('wizard.dirList'))}</button>`}
              </div>
              ${adapter.demo ? '' : '<div class="ws-inline-browser" id="ws-browser-wizWorkspaceDir" hidden></div>'}
              ${adapter.demo ? '' : (() => {
                const sessionAccounts = wizardSessionAccounts();
                const selected = w.nativeSession;
                const selectedSessions = [selected, ...w.members.map(member => member.nativeSession)].filter(Boolean);
                return `<section class="wiz-native-session" aria-label="${esc(t('nativePicker.title'))}">
                  <div class="wiz-native-session-heading"><strong>${esc(t('nativePicker.title'))}</strong><span class="field-hint">${esc(t(selected ? 'nativePicker.nextHint' : 'nativePicker.firstHint'))}</span></div>
                  ${selected ? `<div class="wiz-native-session-selected">
                    <strong id="wiz-native-session-count">${esc(t('nativePicker.selectedCount', { count: selectedSessions.length }))}</strong>
                    ${selectedSessions.map((session, index) => `<div class="wiz-native-session-picked-row"><div>
                      <strong>${index + 1}. ${esc(session.title)}</strong>
                      <small>${esc(wizardSessionAccountLabel(adapter.getAccount(session.accountId)))}</small>
                      </div>${index > 0 ? `<button type="button" class="btn ghost xs" data-wiz-native-session-remove="${esc(session.sessionId)}">${esc(t('btn.remove'))}</button>` : ''}</div>`).join('')}
                    <label class="wiz-native-session-confirm"><input type="checkbox" id="wizNativeSessionTakeoverConfirmed" ${selected.takeoverConfirmed ? 'checked' : ''}><span>${esc(t('nativePicker.confirm'))}</span></label>
                  </div>` : ''}
                  ${sessionAccounts.length ? `<div class="wiz-native-session-controls">
                    <select class="select-input" id="wizNativeSessionAccount" aria-label="${esc(t('nativePicker.account'))}" ${w.nativeSessionLoading ? 'disabled' : ''}>
                      ${sessionAccounts.map(account => `<option value="${esc(account.id)}" ${(w.nativeSessionAccountId || selected?.accountId) === account.id ? 'selected' : ''}>${esc(wizardSessionAccountLabel(account))}</option>`).join('')}
                    </select>
                    <button type="button" class="btn sm" data-wiz-native-session-browse="1" ${w.nativeSessionLoading ? 'disabled' : ''}>${esc(t(w.nativeSessionLoading ? 'nativePicker.loading' : 'nativePicker.browse'))}</button>
                    ${selected ? `<button type="button" class="btn sm" data-wiz-native-session-next="1" ${w.nativeSessionLoading || w.members.length >= 3 ? 'disabled' : ''}>${esc(t('nativePicker.addNext'))}</button>
                    <button type="button" class="btn ghost sm" data-wiz-native-session-clear="1" ${w.nativeSessionLoading ? 'disabled' : ''}>${esc(t('nativePicker.clear'))}</button>` : ''}
                  </div>
                  ${w.nativeSessionFeedback ? `<p class="field-hint" id="wiz-native-session-feedback" role="status">${esc(w.nativeSessionFeedback)}</p>` : ''}
                  ${w.nativeSessionAlternatives.length ? `<div class="wiz-native-session-controls">${w.nativeSessionAlternatives.map(item => `
                    <button type="button" class="btn sm" data-wiz-native-session-alt="${esc(item.accountId)}">${esc(t('nativePicker.alternative', { account: wizardSessionAccountLabel(adapter.getAccount(item.accountId)), count: item.count }))}</button>`).join('')}
                  </div>` : ''}
                  ${selected ? `<div class="wiz-native-session-controls">
                    <button type="button" class="btn sm" data-add-discussion-member="1" ${w.members.length>=3?'disabled':''}>${getLocale()==='en'?'Invite another model':'邀请其他模型'}</button>
                    <button type="button" class="btn sm" data-wiz-add-gemini="1" ${w.members.length >= 3 || w.members.some(member => member.providerId === 'gemini-api') ? 'disabled' : ''}>添加 Gemini API</button>
                    <span class="field-hint">${w.members.some(member => member.providerId === 'gemini-api') ? 'Gemini 已加入小组。' : '使用独立 Gemini API 账号。'}</span>
                  </div>` : ''}
                  ${w.members.length && selected ? '<p class="field-hint">默认只读讨论。接入两场订阅原对话后，可在项目「会话与记忆」中授权隔离开发。</p>' : ''}
                  ${w.nativeSessionCandidates.length ? `<div class="wiz-native-session-list">${w.nativeSessionCandidates.map(item => `<button type="button" class="wiz-native-session-item" ${selectedSessions.some(session => session.sessionId === item.sessionId && session.provider === item.provider) ? 'disabled' : ''} data-wiz-native-session="${esc(item.sessionId)}">
                    <strong>${esc(item.title)}</strong><small>${esc(item.cwd || 'Antigravity · 可续聊')} · ${esc(new Date(item.updatedAt).toLocaleString())}</small>
                  </button>`).join('')}</div>` : ''}
                  ` : `<p class="field-hint">${esc(t('nativePicker.noAccounts'))}</p>`}
                  <p class="field-hint">${esc(t('nativePicker.geminiAppNote'))}</p>
                </section>`;
              })()}
              <label class="wiz-auto-staff-row">
                <input type="checkbox" id="wizAutoStaffing" ${w.autoStaffing && !w.nativeSession ? 'checked' : ''} ${w.nativeSession ? 'disabled' : ''}>
                <span>${esc(t('wizard.autoStaffing'))}</span>
              </label>
            </section>
          </div>
        </div>

        <footer class="wizard-footer">
          <button type="button" class="btn ghost" data-wizard-cancel="1">${esc(t('btn.cancel'))}</button>
          <div class="wizard-footer-right">
            <button type="button" class="btn primary" data-wizard-next="1" id="wizStep1NextBtn">${esc(t(w.nativeSession ? 'nativePicker.reviewSelection' : hasGoal ? 'wizard.nextAuto' : 'wizard.nextManual'))}</button>
          </div>
        </footer>
      </div>
    `;
  }

  // Step 2: Role & Quota-Aware Model Matching (auto-matched from goal OR manual role/remark matching)
  const leadersInDraft = w.members.filter(m => m.baseRole === 'LEADER');
  const hasReviewer = w.members.some(m => m.baseRole === 'REVIEWER');
  const glBackups = ensureBackupsArray(w.general);
  const roleOrder = { REVIEWER: 0, LEADER: 1, PARTICIPANT: 2 };
  const roleShort = {
    REVIEWER: t('wizard.roleShortReviewer'),
    LEADER: t('wizard.roleShortLeader'),
    PARTICIPANT: t('wizard.roleShortParticipant'),
  };
  const orderedMembers = [...w.members].sort((a, b) => (roleOrder[a.baseRole] ?? 9) - (roleOrder[b.baseRole] ?? 9));

  const quickChips = [];
  const draftExisting = [{ ...w.general, role: 'GENERAL_LEADER' }, ...w.members];
  for (const rKey of w.nativeSession ? [] : ['REVIEWER', 'LEADER', 'PARTICIPANT']) {
    if (rKey === 'REVIEWER' && hasReviewer) continue;
    const rec = getDynamicRecommendations(rKey, w.general, w.coordinatorMode, { existingMembers: draftExisting })[0];
    if (rec) quickChips.push({ roleKey: rKey, rec });
  }

  const canCreate = Boolean(glAcc && glAcc.status !== 'disconnected' && glMod && (!w.nativeSession || w.nativeSession.takeoverConfirmed));
  const hasGoal = Boolean((w.projectGoal || '').trim());

  return `
    <div class="wizard-wrap">
      <header class="wizard-header">
        <div style="display:flex;align-items:center;gap:10px">
          <button type="button" class="btn sm mobile-menu-btn" data-toggle-mobile-nav="1">☰</button>
          ${navBackBtnHtml()}
          <div class="wizard-steps">
            <span class="wizard-step-tag done"><span class="step-num">✓</span>${esc(t('wizard.step1'))}</span>
            <span style="color:var(--border-strong)">/</span>
            <span class="wizard-step-tag active"><span class="step-num">2</span>${esc(t('wizard.step2'))}</span>
          </div>
        </div>
        <div style="display:flex;align-items:center;gap:6px">
          <button type="button" class="btn ghost sm" data-open-tool="onboarding">${esc(t('topbar.guide'))}</button>
          <button type="button" class="btn ghost sm" data-wizard-cancel="1">${esc(t('btn.cancel'))}</button>
          ${renderLangSwitchHtml({ variant: 'topbar' })}
        </div>
      </header>

      <div class="wizard-body">
        <div class="wizard-inner wizard-inner-narrow">
          <section class="wiz-match-banner ${hasGoal ? 'is-auto' : ''}">
            <div class="wiz-match-banner-copy">
              <strong>${esc(w.projectName.trim() || t('wizard.unnamed'))}</strong>
              ${hasGoal
                ? `<span>✨ ${esc(w.autoMatchedSummary ? t('wizard.matchedSummary', { summary: w.autoMatchedSummary }) : t('wizard.matchedDefault'))}${esc(t('wizard.goalPrefix', { goal: w.projectGoal.trim() }))}</span>`
                : `<span>${esc(t('wizard.noGoalHint'))}</span>`}
            </div>
            <div style="display:flex;gap:6px;flex-wrap:wrap">
              ${hasGoal && !w.nativeSession ? `<button type="button" class="btn xs" data-wiz-rematch="1">${esc(t('wizard.rematch'))}</button>` : ''}
              <button type="button" class="btn ghost xs" data-wizard-prev="1">${esc(t('wizard.editNameGoal'))}</button>
            </div>
          </section>

          <section class="wiz-roster-card">
            <div class="wiz-roster-head">
              <div class="wiz-roster-title">
                <strong>${esc(t('wizard.rosterTitle'))}</strong>
                <span class="wiz-count-pill">${esc(t('wizard.memberCount', { count: w.members.length + 1 }))}</span>
              </div>
              <div class="wiz-add-pills">
                ${w.nativeSession ? '<span class="field-hint">返回上一步可继续添加原对话。</span>' : `${hasReviewer ? '' : `<button type="button" class="btn sm" data-wiz-add-role="REVIEWER">${esc(t('wizard.addReviewer'))}</button>`}
                <button type="button" class="btn sm" data-wiz-add-role="LEADER">${esc(t('wizard.addLeader'))}</button>
                <button type="button" class="btn sm" data-wiz-add-role="PARTICIPANT">${esc(t('wizard.addParticipant'))}</button>`}
              </div>
            </div>

            <div class="wiz-roster-list">
              ${w.expandedGeneral ? `
                <div class="wiz-member-expanded" data-draft-member="general">
                  <div class="wiz-member-exp-head">
                    <div style="display:flex;align-items:center;gap:8px">
                      <span class="wiz-role-pill role-general">${esc(getRoleLabel('GENERAL_LEADER'))}</span>
                      <strong style="font-size:13px">${esc(w.general.displayName || getRoleLabel('GENERAL_LEADER'))}</strong>
                    </div>
                    <button type="button" class="btn ghost xs" data-wiz-toggle-general="1">${esc(t('btn.collapse'))}</button>
                  </div>
                  <div class="wiz-member-fields cols-2">
                    <label class="input-label">${esc(t('wizard.roleTitleLabel'))}
                      <input class="text-input" maxlength="40" data-wiz-gfield="displayName" value="${esc(w.general.displayName)}">
                    </label>
                    <label class="input-label">${esc(t('wizard.roleRespLabel'))}
                      <input class="text-input" maxlength="160" data-wiz-gfield="responsibility" value="${esc(w.general.responsibility)}">
                    </label>
                  </div>
                  ${w.nativeSession ? `<p class="field-hint">${esc(w.nativeSession.title)}</p>` : renderRoleAccountPickerHtml(w.general, 'general', '', { bare: true })}
                  <div id="wizRecBox-general">
                    ${w.nativeSession ? '' : renderWizMemberRecStrip('general', 'GENERAL_LEADER', w.general.displayName, w.general.responsibility, w.general, w.coordinatorMode, w.members)}
                  </div>
                </div>
              ` : `
                <div class="wiz-member-row wiz-member-general">
                  <button type="button" class="wiz-member-row-trigger" data-wiz-toggle-general="1">
                    ${accountAvatarHtml(glAcc, w.general.providerId, 'sm')}
                    <span class="wiz-role-pill role-general">${esc(t('wizard.roleShortGeneral'))}</span>
                    <strong class="wiz-member-name">${esc(w.general.displayName || getRoleLabel('GENERAL_LEADER'))}</strong>
                    <span class="wiz-member-meta">${esc(joinMeta(glAcc?.alias, glMod?.name || glProv?.name, getEffortLabel(w.general.effort)))}</span>
                    ${glBackups.length ? `<span class="wiz-backup-pill">${esc(t('wizard.backupPill', { count: glBackups.length }))}</span>` : ''}
                  </button>
                  <button type="button" class="btn ghost xs" data-wiz-toggle-general="1">${esc(t('btn.edit'))}</button>
                </div>
              `}

              ${orderedMembers.map(item => {
                const roleLabel = getRoleLabel(item.baseRole);
                const isOpen = w.expandedMemberId === item.tempId;
                const mAcc = adapter.getAccount(item.accountId);
                const mProv = adapter.getProvider(item.providerId);
                const mMod = adapter.getModel(item.providerId, item.modelId, item.accountId);
                const mBackups = ensureBackupsArray(item);
                const roleCls = item.baseRole === 'REVIEWER' ? 'role-reviewer' : item.baseRole === 'LEADER' ? 'role-leader' : 'role-participant';
                const otherMembers = [{ ...w.general, role: 'GENERAL_LEADER' }, ...w.members.filter(x => x.tempId !== item.tempId)];

                if (!isOpen) {
                  return `
                    <div class="wiz-member-row" data-draft-member="${esc(item.tempId)}">
                      <button type="button" class="wiz-member-row-trigger" data-wiz-toggle-member="${esc(item.tempId)}">
                        ${accountAvatarHtml(mAcc, item.providerId, 'sm')}
                        <span class="wiz-role-pill ${roleCls}">${esc(roleShort[item.baseRole])}</span>
                        <strong class="wiz-member-name">${esc(item.displayName || roleLabel)}</strong>
                        <span class="wiz-member-meta">${esc(joinMeta(mAcc?.alias, mMod?.name || mProv?.name, item.fitReason ? item.fitReason.split('，').slice(0, 2).join(' · ') : ''))}</span>
                        ${mBackups.length ? `<span class="wiz-backup-pill">${esc(t('wizard.backupPill', { count: mBackups.length }))}</span>` : ''}
                      </button>
                      <div class="wiz-member-row-actions">
                        <button type="button" class="btn ghost xs" data-wiz-toggle-member="${esc(item.tempId)}">${esc(t('btn.edit'))}</button>
                        <button type="button" class="btn ghost xs" data-wiz-remove-member="${esc(item.tempId)}" aria-label="${esc(t('btn.remove'))}">✕</button>
                      </div>
                    </div>
                  `;
                }

                return `
                  <div class="wiz-member-expanded" data-draft-member="${esc(item.tempId)}">
                    <div class="wiz-member-exp-head">
                      <div style="display:flex;align-items:center;gap:8px">
                        <span class="wiz-role-pill ${roleCls}">${esc(roleLabel)}</span>
                        <strong style="font-size:13px">${esc(item.displayName || roleLabel)}</strong>
                      </div>
                      <div style="display:flex;align-items:center;gap:4px">
                        <button type="button" class="btn ghost xs" data-wiz-toggle-member="${esc(item.tempId)}">${esc(t('btn.collapse'))}</button>
                        <button type="button" class="btn ghost xs" data-wiz-remove-member="${esc(item.tempId)}">${esc(t('btn.remove'))}</button>
                      </div>
                    </div>
                    <div class="wiz-member-fields ${item.baseRole === 'PARTICIPANT' && leadersInDraft.length ? 'cols-3' : 'cols-2'}">
                      <label class="input-label">${esc(t('wizard.memberTitleLabel'))}
                        <input class="text-input" maxlength="40" data-wiz-mfield="displayName" data-mid="${esc(item.tempId)}" value="${esc(item.displayName)}">
                      </label>
                      <label class="input-label">${esc(t('wizard.memberRespLabel'))}
                        <input class="text-input" maxlength="160" data-wiz-mfield="responsibility" data-mid="${esc(item.tempId)}" value="${esc(item.responsibility)}">
                      </label>
                      ${item.baseRole === 'PARTICIPANT' && leadersInDraft.length ? `
                        <label class="input-label">${esc(t('wizard.reportsToLabel'))}
                          <select class="select-input" data-wiz-mfield="leaderId" data-mid="${esc(item.tempId)}">
                            <option value="">${esc(getRoleLabel('GENERAL_LEADER'))}</option>
                            ${leadersInDraft.map(ld => `<option value="${esc(ld.tempId)}" ${ld.tempId === item.leaderId ? 'selected' : ''}>${esc(ld.displayName || getRoleLabel('LEADER'))}</option>`).join('')}
                          </select>
                        </label>
                      ` : ''}
                    </div>
                    ${item.nativeSession ? `<p class="field-hint">${esc(item.nativeSession.title)}</p>` : renderRoleAccountPickerHtml(item, `member:${item.tempId}`, '', { bare: true })}
                    <div id="wizRecBox-${esc(item.tempId)}">
                      ${renderWizMemberRecStrip(`member:${item.tempId}`, item.baseRole, item.displayName, item.responsibility, w.general, w.coordinatorMode, otherMembers)}
                    </div>
                  </div>
                `;
              }).join('')}
            </div>

            ${quickChips.length ? `
              <div class="wiz-quick-row">
                <span class="wiz-quick-label">${esc(t('wizard.quickAdd'))}</span>
                ${quickChips.map(q => `
                  <button type="button" class="wiz-quick-chip" data-wiz-pick-rec="${q.roleKey}"
                    data-rec-account="${esc(q.rec.accountId)}" data-rec-model="${esc(q.rec.modelId)}" title="${esc(q.rec.fitReason)}">
                    <span>＋ ${esc(q.rec.displayName)}</span>
                    <small>${esc(joinMeta(q.rec.accountLabel, q.rec.modelName, getEffortLabel(q.rec.effort)))}</small>
                  </button>
                `).join('')}
              </div>
            ` : ''}
          </section>
        </div>
      </div>

      <footer class="wizard-footer">
        <button type="button" class="btn ghost" data-wizard-cancel="1">${esc(t('btn.cancel'))}</button>
        <div class="wizard-footer-right">
          <button type="button" class="btn" data-wizard-prev="1">${esc(t('wizard.prevStep'))}</button>
          <button type="button" class="btn primary" data-wizard-create="1" ${canCreate ? '' : 'disabled'}>${esc(w.members.length === 0 ? t('wizard.createSolo') : t('wizard.createTeam', { count: w.members.length + 1 }))}</button>
        </div>
      </footer>
    </div>
  `;
}

/* ==================== PROJECT VIEW (QUOTA POOLS + LIVE ACCOUNT HANDOFF) ==================== */

function renderQuotaChips(proj) {
  // Group participating accounts by quotaPoolId so shared pools explicitly show 「共用一份额度」
  const byPool = new Map();
  for (const m of proj.members) {
    const activeCfg = adapter.getActiveConfig(m);
    const acc = activeCfg.account;
    if (!acc) continue;
    const key = acc.quotaPoolId || acc.id;
    if (!byPool.has(key)) byPool.set(key, { acc, prov: activeCfg.provider, members: [] });
    const entry = byPool.get(key);
    if (!entry.members.includes(m.displayName)) entry.members.push(m.displayName);
  }

  return [...byPool.values()].map(({ acc, prov, members }) => {
    const shared = members.length > 1;
    const tip = t('tele.quotaTip', { alias: acc.alias, email: acc.maskedEmail, members: members.join(getLocale() === 'en' ? ', ' : '、') });
    if (!acc.quota || acc.providerId === 'deepseek-harness') {
      const quotaText = accountQuotaStateText(acc, true);
      return `
        <div class="quota-chip" title="${esc(acc.quotaNote ? `${tip} · ${acc.quotaNote}` : tip)}">
          ${accountAvatarHtml(acc, acc.providerId, 'sm')}
          <div class="quota-chip-meta">
            <div class="quota-chip-head"><span>${esc(acc.alias)}</span>${shared ? `<span class="shared-pool-tag">${esc(t('tele.sharedPool'))}</span>` : ''}</div>
            <span class="quota-unavailable">${esc(quotaText)}</span>${acc.quotaNote ? `<span class="quota-reason" data-quota-reason="1">${esc(acc.quotaNote)}</span>` : ''}
          </div>
        </div>
      `;
    }
    const sPct = acc.quota.shortRemainPct;
    const wPct = acc.quota.weeklyRemainPct;
    const sValid = hasValidQuotaPct(sPct);
    const sNum = sValid ? Math.max(0, Math.min(100, Number(sPct))) : 0;
    const barCls = !sValid ? '' : sNum <= 15 ? 'low' : sNum <= 45 ? 'mid' : '';
    return `
      <div class="quota-chip" title="${esc(tip)} · ${esc(acc.quota.resetHint || '')}">
        ${accountAvatarHtml(acc, acc.providerId, 'sm')}
        <div class="quota-chip-meta">
          <div class="quota-chip-head">
            <span>${esc(acc.alias)}</span>
            ${shared ? `<span class="shared-pool-tag">${esc(t('tele.sharedPool'))}</span>` : ''}
          </div>
          ${sValid ? `<div class="quota-bar-track"><div class="quota-bar-fill ${barCls}" style="width:${sNum}%"></div></div>` : ''}
          <span class="quota-sub">${esc(prov?.name || '')} · ${esc(sValid ? t('tele.quotaRemain', { pct: sNum }) : t('tele.na') + (acc.quota.shortNote ? '：' + acc.quota.shortNote : ''))}${hasValidQuotaPct(wPct) ? esc(t('tele.quotaWeekly')) : ''}</span>
        </div>
        ${weeklyRingHtml(wPct)}
      </div>
    `;
  }).join('');
}

const MINDMAP_TIERS = [
  { role: 'REVIEWER', label: '审查', cls: 'tier-reviewer', addLabel: '审查员' },
  { role: 'GENERAL_LEADER', label: '总负责', cls: 'tier-general', addLabel: '' },
  { role: 'LEADER', label: '负责', cls: 'tier-leader', addLabel: '负责人' },
  { role: 'PARTICIPANT', label: '执行', cls: 'tier-participant', addLabel: '执行成员' },
];

const MM_HALF_W = 119;
const MM_HALF_H = 56;

function roundedPolyline(points, radius = 9) {
  const clean = [];
  for (const pt of points) {
    const prev = clean.at(-1);
    if (!prev || Math.hypot(pt[0] - prev[0], pt[1] - prev[1]) > 0.5) clean.push(pt);
  }
  const simplified = [];
  for (let i = 0; i < clean.length; i++) {
    if (i > 0 && i < clean.length - 1) {
      const a = clean[i - 1], b = clean[i], c = clean[i + 1];
      const cross = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
      if (Math.abs(cross) < 0.5) continue;
    }
    simplified.push(clean[i]);
  }
  if (simplified.length < 2) return '';
  if (simplified.length === 2) return `M${simplified[0][0]} ${simplified[0][1]} L${simplified[1][0]} ${simplified[1][1]}`;
  let d = `M${simplified[0][0]} ${simplified[0][1]}`;
  for (let i = 1; i < simplified.length - 1; i++) {
    const prev = simplified[i - 1], curr = simplified[i], next = simplified[i + 1];
    const v1x = curr[0] - prev[0], v1y = curr[1] - prev[1];
    const v2x = next[0] - curr[0], v2y = next[1] - curr[1];
    const l1 = Math.hypot(v1x, v1y), l2 = Math.hypot(v2x, v2y);
    const r = Math.min(radius, l1 / 2, l2 / 2);
    const ax = curr[0] - (v1x / l1) * r, ay = curr[1] - (v1y / l1) * r;
    const bx = curr[0] + (v2x / l2) * r, by = curr[1] + (v2y / l2) * r;
    d += ` L${ax.toFixed(1)} ${ay.toFixed(1)} Q${curr[0]} ${curr[1]} ${bx.toFixed(1)} ${by.toFixed(1)}`;
  }
  const last = simplified.at(-1);
  return `${d} L${last[0]} ${last[1]}`;
}


function getCrossProjectLinks(proj) {
  if (!proj || proj.archived) return [];
  const allProjects = adapter.getState()?.projects || [];
  const activeIds = new Set(allProjects.filter(p => !p.archived).map(p => p.id));
  const hasProjectCatalog = allProjects.length > 0;
  if (Array.isArray(proj?.crossProjectLinks) && proj.crossProjectLinks.length) {
    return proj.crossProjectLinks.filter(link => link?.peerProjectId && (!hasProjectCatalog || activeIds.has(link.peerProjectId)));
  }
  const nameMap = new Map(allProjects.map(p => [p.id, p.name]));
  const combined = [
    ...(proj?.crossProjectInbox || []).map(m => ({ ...m, _dir: 'in' })),
    ...(proj?.crossProjectOutbox || []).map(m => ({ ...m, _dir: 'out' })),
  ];
  const byPeer = new Map();
  for (const m of combined) {
    const isOut = m._dir === 'out' || m.fromProjectId === proj.id;
    const peerId = isOut ? m.toProjectId : m.fromProjectId;
    if (!peerId || peerId === proj.id || (hasProjectCatalog && !activeIds.has(peerId))) continue;
    const peerName = nameMap.get(peerId) || (isOut ? m.toProjectName : m.fromProjectName) || '合作项目';
    if (!byPeer.has(peerId)) {
      byPeer.set(peerId, {
        id: `xproj-${peerId}`,
        peerProjectId: peerId,
        peerProjectName: peerName,
        unreadCount: 0,
        latestTime: m.time || m.sentAt || '',
        messages: [],
      });
    }
    const bucket = byPeer.get(peerId);
    const ts = m.time || m.sentAt || '';
    if (!isOut && m.unread) bucket.unreadCount += 1;
    if (ts > (bucket.latestTime || '')) bucket.latestTime = ts;
    bucket.messages.push({
      id: m.id,
      direction: isOut ? 'out' : 'in',
      fromProjectId: m.fromProjectId,
      fromProjectName: m.fromProjectName || nameMap.get(m.fromProjectId) || proj.name,
      toProjectId: m.toProjectId || proj.id,
      toProjectName: m.toProjectName || nameMap.get(m.toProjectId) || peerName,
      content: m.content,
      time: ts,
      unread: Boolean(!isOut && m.unread),
    });
  }
  return [...byPeer.values()]
    .map(link => ({
      ...link,
      messages: [...link.messages].sort((a, b) => String(b.time || '').localeCompare(String(a.time || ''))),
    }))
    .sort((a, b) => String(b.latestTime || '').localeCompare(String(a.latestTime || '')));
}

function edgePathAndMid(from, to, kind, boxes, width, height, slot) {
  const horizontal = Math.abs(to.x - from.x) > Math.abs(to.y - from.y);
  const candidates = [];
  const clearance = 12;
  const port = (box, axis, side, offset, end = false) => {
    const cross = axis === 'x' ? 'y' : 'x';
    const border = axis === 'x' ? (side < 0 ? box.left : box.right) : (side < 0 ? box.top : box.bottom);
    const reach = axis === 'x' ? (box.bottom - box.top) / 2 : (box.right - box.left) / 2;
    const shift = Math.sign(offset) * Math.min(Math.abs(offset), Math.max(0, reach - 10));
    const point = { [axis]: border + side * (end ? 8 : 2), [cross]: box[cross] + shift };
    return point;
  };
  const add = (fromPort, toPort, axis, lane, penalty) => {
    const cross = axis === 'x' ? 'y' : 'x';
    const a = { ...fromPort, [axis]: lane };
    const b = { ...toPort, [axis]: lane };
    const points = [fromPort, a, b, toPort];
    let score = penalty;
    for (let i = 1; i < points.length; i++) {
      const p = points[i - 1], q = points[i];
      const left = Math.min(p.x, q.x), right = Math.max(p.x, q.x);
      const top = Math.min(p.y, q.y), bottom = Math.max(p.y, q.y);
      score += right - left + bottom - top;
      for (const box of boxes) {
        const gap = box === from || box === to ? 0 : 8;
        if (right > box.left - gap && left < box.right + gap && bottom > box.top - gap && top < box.bottom + gap) score += 100000;
      }
    }
    candidates.push({ points, score, mx: lane, my: (a[cross] + b[cross]) / 2, axis });
  };
  for (const axis of ['x', 'y']) {
    const low = axis === 'x' ? 'left' : 'top';
    const high = axis === 'x' ? 'right' : 'bottom';
    const limit = axis === 'x' ? width : height;
    const cross = axis === 'x' ? 'y' : 'x';
    const preferred = from === to ? 'x' : horizontal ? 'x' : 'y';
    const penalty = axis === preferred ? 0 : 22;
    const lanes = new Set([12, limit - 12, ...boxes.flatMap(box => [box[low] - clearance, box[high] + clearance])]);
    const offset = Math.sign(slot) * Math.min(24, Math.abs(slot) * 11);
    if (from === to) {
      for (const side of [1, -1]) {
        const gap = (axis === 'x' ? 90 : 46) + Math.abs(offset);
        const lane = (side === 1 ? from[high] : from[low]) + side * gap;
        if (lane > 8 && lane < limit - 8) {
          add(port(from, axis, side, -20 + offset), port(to, axis, side, 20 + offset, true), axis, lane, penalty);
        }
      }
      continue;
    }
    const acrossTiers = kind !== 'hierarchy' && Math.abs(to.y - from.y) > 200;
    const sidePenalty = acrossTiers && axis === 'y' ? 65 : penalty;
    for (const startSide of [1, -1]) {
      for (const endSide of [1, -1]) {
        const a = port(from, axis, startSide, offset);
        const b = port(to, axis, endSide, offset, true);
        const mid = (a[axis] + b[axis]) / 2 + offset;
        const outer = startSide === endSide;
        const usableLanes = outer ? lanes : [mid];
        for (const lane of usableLanes) {
          if (lane < 8 || lane > limit - 8 || (lane - a[axis]) * startSide < 0 || (lane - b[axis]) * endSide < 0) continue;
          const sharedRow = Math.abs(a[cross] - b[cross]) < 3;
          const prefersCrossAxis = kind !== 'hierarchy' && slot !== 0 && sharedRow;
          const slotPenalty = prefersCrossAxis && !outer ? 18 : 0;
          add(a, b, axis, lane, sidePenalty + slotPenalty);
        }
      }
    }
  }
  const route = candidates.reduce((best, item) => !best || item.score < best.score ? item : best, null);
  if (!route) return { d: '', mx: from.x, my: from.y };
  return {
    d: roundedPolyline(route.points.map(p => [p.x, p.y]), 8),
    mx: route.axis === 'x' ? route.mx : route.my,
    my: route.axis === 'x' ? route.my : route.mx,
  };
}

function layoutMindMapEdges(stage) {
  const boxes = new Map([...stage.querySelectorAll('[data-edge-node]')].map(node => {
    const x = node.offsetLeft, y = node.offsetTop;
    const w = node.offsetWidth / 2, h = node.offsetHeight / 2;
    return [node.dataset.edgeNode, { x, y, left: x - w, right: x + w, top: y - h, bottom: y + h }];
  }));
  const width = stage.clientWidth;
  const height = stage.clientHeight;
  const nodes = [...boxes.values()];
  const obstacles = [...nodes];
  const badges = new Map([...stage.querySelectorAll('.mm-edge-badge')].map(badge => [badge.dataset.selectEdge, badge]));
  const routes = [...stage.querySelectorAll('.mm-edge-group')].map(group => {
    const { from, to, kind, slot, edgeId } = group.dataset;
    const path = group.querySelector('.mm-edge');
    const start = boxes.get(from), end = boxes.get(to);
    if (!start || !end) return null;
    const route = edgePathAndMid(start, end, kind, nodes, width, height, Number(slot));
    path.setAttribute('d', route.d);
    group.querySelector('.mm-edge-hit').setAttribute('d', route.d);
    const badge = badges.get(edgeId);
    return { path, route, badge, halfW: badge ? badge.offsetWidth / 2 + 6 : 0, halfH: badge ? badge.offsetHeight / 2 + 6 : 0 };
  }).filter(Boolean);
  let requiredHeight = height;
  for (const { path, route: { d, mx, my }, badge, halfW, halfH } of routes) {
    if (!badge) continue;
    const clampX = x => Math.max(halfW, Math.min(width - halfW, x));
    const clampY = y => Math.max(halfH, Math.min(height - halfH, y));
    const free = (x, y, boxes) => boxes.every(box =>
      x + halfW <= box.left || x - halfW >= box.right || y + halfH <= box.top || y - halfH >= box.bottom);
    const candidates = [[clampX(mx), clampY(my)]];
    if (d) {
      const length = path.getTotalLength();
      for (const fraction of [0.5, 0.4, 0.6, 0.3, 0.7, 0.2, 0.8]) {
        const point = path.getPointAtLength(length * fraction);
        candidates.push([clampX(point.x), clampY(point.y)]);
      }
    }
    const choose = boxes => {
      const alongPath = candidates.find(([x, y]) => free(x, y, boxes));
      if (alongPath) return alongPath;
      let nearest;
      let distance = Infinity;
      for (const box of boxes) {
        const xs = [box.left - halfW, box.right + halfW];
        const ys = [box.top - halfH, box.bottom + halfH];
        for (const [x0, y0] of [...xs.map(x => [x, my]), ...ys.map(y => [mx, y]), ...xs.flatMap(x => ys.map(y => [x, y]))]) {
          const x = clampX(x0), y = clampY(y0);
          const dist = Math.hypot(x - mx, y - my);
          if (dist < distance && free(x, y, boxes)) { nearest = [x, y]; distance = dist; }
        }
      }
      return nearest;
    };
    const [x, y] = choose(obstacles)
      || [clampX(mx), Math.max(requiredHeight, ...nodes.map(box => box.bottom)) + halfH];
    badge.style.left = x + 'px';
    badge.style.top = y + 'px';
    obstacles.push({ left: x - halfW, right: x + halfW, top: y - halfH, bottom: y + halfH });
    requiredHeight = Math.max(requiredHeight, y + halfH);
  }
  if (requiredHeight > height) stage.style.height = Math.ceil(requiredHeight) + 'px';
}

// Leader and executor tiers keep their add button however many members they already hold; the independent
// reviewer seat stays single (matching the server's IMMUTABLE_OFFICE rule) and the general leader is fixed.
function mindMapTierCanAdd(role, memberCount) {
  if (role === 'LEADER' || role === 'PARTICIPANT') return true;
  if (role === 'REVIEWER') return !memberCount;
  return false;
}

function renderMindMapTierLabels(tierBands) {
  return tierBands.map(band => `
    <span class="mm-tier-label ${band.cls}" style="top:${band.top + 14}px">${esc(band.label)}</span>
    ${band.addLabel && mindMapTierCanAdd(band.role, band.count ?? (band.empty ? 0 : 1)) ? `<button type="button" class="mm-tier-empty-btn" style="top:${band.top + 13}px" data-open-add-member="${esc(band.role)}">＋ 添加${esc(band.addLabel)}</button>` : ''}
  `).join('');
}

function computeVerticalFourTierLayout(proj, partnerLinks = []) {
  const colGap = 332;
  const maxPerRow = 3;
  const leftMargin = 88;
  const grouped = new Map(MINDMAP_TIERS.map(t => [t.role, []]));
  for (const m of proj.members) {
    const bucket = grouped.get(m.baseRole) || grouped.get('PARTICIPANT');
    bucket.push(m);
  }
  const maxCols = Math.max(1, ...MINDMAP_TIERS.map(t => Math.min(maxPerRow, (grouped.get(t.role) || []).length || 1)));
  const stageW = Math.max(780, leftMargin + maxCols * colGap + 88);
  const centerX = Math.round(leftMargin + (stageW - leftMargin - 44) / 2);

  const posMap = new Map();
  const tierBands = [];
  let cursorY = 28;

  for (const [tierIdx, tier] of MINDMAP_TIERS.entries()) {
    const list = grouped.get(tier.role) || [];
    const bandTop = cursorY;
    let bandH = 66;
    if (list.length > 0) {
      const rows = Math.ceil(list.length / maxPerRow);
      for (const [idx, m] of list.entries()) {
        const row = Math.floor(idx / maxPerRow);
        const col = idx % maxPerRow;
        const inRow = Math.min(list.length - row * maxPerRow, maxPerRow);
        const offsetX = (col - (inRow - 1) / 2) * colGap;
        const defaultX = Math.round(centerX + offsetX);
        const defaultY = Math.round(bandTop + 82 + row * 144);
        const custom = ui.customNodePos.get(`${proj.id}:${m.id}`);
        posMap.set(m.id, custom ? { x: custom.x, y: custom.y } : { x: defaultX, y: defaultY });
      }
      bandH = rows * 144 + 24;
    }
    tierBands.push({
      ...tier,
      index: tierIdx,
      top: bandTop,
      height: bandH,
      count: list.length,
      empty: list.length === 0,
      centerX,
      centerY: Math.round(bandTop + bandH / 2),
    });
    cursorY += bandH;
  }

  // 在总负责人右侧排布跨项目合作节点（不遮挡内部四层节点）
  const gl = proj.members.find(m => m.baseRole === 'GENERAL_LEADER');
  if (partnerLinks.length > 0 && gl && posMap.has(gl.id)) {
    const glPos = posMap.get(gl.id);
    let rightmostInner = glPos.x;
    for (const p of posMap.values()) rightmostInner = Math.max(rightmostInner, p.x);
    const partnerX = Math.round(Math.max(glPos.x + 390, rightmostInner + 330));
    const gapY = 136;
    const totalH = (partnerLinks.length - 1) * gapY;
    const baseY = Math.max(92, glPos.y - Math.round(totalH / 2));
    partnerLinks.forEach((link, idx) => {
      posMap.set(link.id, { x: partnerX, y: Math.round(baseY + idx * gapY) });
    });
  }

  let maxX = stageW;
  let maxY = Math.max(460, cursorY + 24);
  for (const p of posMap.values()) {
    maxX = Math.max(maxX, p.x + MM_HALF_W + 52);
    maxY = Math.max(maxY, p.y + MM_HALF_H + 34);
  }
  return { posMap, tierBands, maxX, maxY };
}

function renderMindMapTab(proj, activeRun) {
  const runIssue = getRunIssue(proj, activeRun);
  if (activeRun) {
    proj = { ...proj, members: proj.members.map(member => {
      const issue = runIssue?.targetId === member.id && ['review', 'node'].includes(runIssue.kind) ? runIssue : null;
      const alert = activeRun.nodeAlerts?.[member.id];
      if (issue) return { ...member, status: 'error', issueLabel: issue.label, taskSummary: issue.reason };
      return alert ? { ...member, status: activeRun.status === 'paused' ? 'paused' : 'error',
        issueLabel: '成员执行异常', taskSummary: alert.reason } : member;
    }) };
  }

  const gl = proj.members.find(m => m.baseRole === 'GENERAL_LEADER');
  const reviewers = proj.members.filter(m => m.baseRole === 'REVIEWER');
  const partnerLinks = getCrossProjectLinks(proj);

  // 基础四层纵向组织连线（总负责 -> 审查、总负责 -> 负责、负责/总负责 -> 执行）
  const baseEdges = [];
  const basePairSet = new Set();
  const addBaseEdge = (from, to, label, kind = 'hierarchy', stepName = '任务分派与成果回传通道') => {
    if (!from || !to || from === to) return;
    baseEdges.push({ id: `org-${from}-${to}`, from, to, kind, status: 'idle', label, stepName, transfers: [] });
    basePairSet.add(`${from}:${to}`);
  };
  if (gl) {
    for (const rv of reviewers) addBaseEdge(gl.id, rv.id, '提交审查', 'hierarchy', '交付物审查与返工通道');
  }
  for (const m of proj.members) {
    if (m.baseRole === 'LEADER' && gl) addBaseEdge(gl.id, m.id, '分派', 'hierarchy', '任务分派与成果回传通道');
    if (m.baseRole === 'PARTICIPANT') {
      const p = m.leaderId || gl?.id;
      if (p) addBaseEdge(p, m.id, '协作', 'hierarchy', '任务分派与成果回传通道');
    }
  }

  // 合并运行期动态连线（保留状态、传输记录、红线异常和跨层交接）
  const runEdges = activeRun?.edges || [];
  const runEdgeByPair = new Map(runEdges.map(e => [`${e.from}:${e.to}`, e]));
  const edges = baseEdges.map(be => {
    const matched = runEdgeByPair.get(`${be.from}:${be.to}`);
    return matched ? { ...be, ...matched, label: matched.label || be.label, stepName: matched.stepName || be.stepName } : be;
  });
  for (const re of runEdges) {
    if (!basePairSet.has(`${re.from}:${re.to}`)) edges.push(re);
  }

  // 追加跨项目合作连线（线上直接标注合作项目名称）
  if (gl) {
    for (const link of partnerLinks) {
      edges.push({
        id: `xedge-${link.peerProjectId}`,
        from: gl.id,
        to: link.id,
        kind: 'cross_project',
        status: link.unreadCount > 0 ? 'running' : 'completed',
        label: link.peerProjectName,
        stepName: `跨项目合作通道 · ${link.peerProjectName}`,
        detail: link.messages[0]?.content || '',
        crossProject: link,
        transfers: link.messages,
        isTransferring: link.unreadCount > 0,
      });
    }
  }

  const { posMap, tierBands, maxX, maxY } = computeVerticalFourTierLayout(proj, partnerLinks);
  const hasCustomPos = proj.members.some(m => ui.customNodePos.has(`${proj.id}:${m.id}`));

  const dividerLines = tierBands.slice(1).map(band =>
    `<line x1="16" x2="${maxX - 16}" y1="${band.top}" y2="${band.top}" stroke="#cfe0d4" stroke-width="1" stroke-dasharray="5 5"/>`
  ).join('');

  const tierLabelsHtml = renderMindMapTierLabels(tierBands);

  const edgeSvgs = [];
  const edgeBadges = [];
  // 按无向节点对分组，为双向/多条边分配对称错开槽位（避免两个「成员交流」胶囊重叠）
  const pairGroups = new Map();
  for (const e of edges) {
    if (e.kind === 'hierarchy' || e.kind === 'cross_project') continue;
    const key = [e.from, e.to].sort().join('::');
    if (!pairGroups.has(key)) pairGroups.set(key, []);
    pairGroups.get(key).push(e.id);
  }
  for (const e of edges) {
    const a = posMap.get(e.from);
    const b = posMap.get(e.to);
    if (!a || !b) continue;
    let curveSlot = 0;
    if (e.kind !== 'hierarchy' && e.kind !== 'cross_project') {
      const group = pairGroups.get([e.from, e.to].sort().join('::')) || [];
      if (group.length >= 2) {
        const idx = group.indexOf(e.id);
        curveSlot = idx % 2 === 0 ? -(Math.floor(idx / 2) + 1) : (Math.floor(idx / 2) + 1);
      }
    }
    const isSel = ui.selectedTarget?.type === 'edge' && ui.selectedTarget.id === e.id;
    const isCross = e.kind === 'cross_project';
    const txCount = Array.isArray(e.transfers) ? e.transfers.length : 0;
    const marker = isCross
      ? 'url(#arrow-partner)'
      : e.status === 'error' ? 'url(#arrow-red)' : e.status === 'running' ? 'url(#arrow-green)' : 'url(#arrow-muted)';
    const markerStart = isCross ? ' marker-start="url(#arrow-partner-start)"' : '';
    const kindCls = isCross ? 'cross-project' : ['handoff', 'peer'].includes(e.kind) ? e.kind : '';
    edgeSvgs.push(`
      <g class="mm-edge-group ${isSel ? 'selected' : ''}" data-edge-id="${esc(e.id)}" data-from="${esc(e.from)}" data-to="${esc(e.to)}" data-kind="${esc(e.kind)}" data-slot="${curveSlot}">
        <path class="mm-edge ${kindCls} ${e.status} ${isSel ? 'selected' : ''}" marker-end="${marker}"${markerStart}></path>
        <path class="mm-edge-hit" data-select-edge="${esc(e.id)}"><title>点击查看连线传输与交流记录</title></path>
      </g>
    `);
    if (isCross) {
      const shortName = (e.label || '合作项目').length > 16 ? (e.label || '').slice(0, 16) + '…' : (e.label || '合作项目');
      edgeBadges.push(`
        <button type="button" class="mm-edge-badge cross-project ${e.isTransferring ? 'live' : ''} ${isSel ? 'selected' : ''}"
          data-select-edge="${esc(e.id)}"
          title="跨项目合作：${esc(e.label || '合作项目')}（共 ${txCount} 条交流，点击查看）">
          <span>⇄</span>
          <span class="mm-edge-badge-name">${esc(shortName)}</span>
          ${txCount ? `<span class="mm-edge-count">${txCount}</span>` : ''}
        </button>
      `);
    } else if (e.status === 'error' || e.status === 'waiting_reply' || e.status === 'waiting_approval' || e.kind === 'handoff' || e.isTransferring || txCount > 0) {
      const badgeCls = e.status === 'error'
        ? 'error'
        : e.isTransferring
          ? 'live'
          : (e.status === 'waiting_reply' || e.status === 'waiting_approval') ? 'waiting' : (e.kind === 'hierarchy' ? 'subtle' : '');
      const icon = e.status === 'error' ? '✕' : e.isTransferring ? '◌' : e.status === 'waiting_reply' ? '⏳' : e.status === 'waiting_approval' ? '⚑' : '⇄';
      const labelText = e.isTransferring ? '正在传输' : (e.label || '交流');
      edgeBadges.push(`
        <button type="button" class="mm-edge-badge ${badgeCls} ${isSel ? 'selected' : ''}"
          data-select-edge="${esc(e.id)}"
          title="点击查看此连线上正在传输/交流的内容">
          <span>${icon}</span>
          <span>${esc(labelText)}</span>
          ${txCount > 0 && e.status !== 'error' ? `<span class="mm-edge-count">${txCount}</span>` : ''}
        </button>
      `);
    }
  }

  const glOnBackup = gl?.activeSlot === 'backup';

  const restedSet = new Set(activeRun?.difficultyAssessment?.restedMemberIds || []);
  const addedSet = new Set(activeRun?.addedMemberIds || []);
  const waitingUserApproval = Boolean(activeRun?.awaitingPlanApproval || activeRun?.awaitingStaffingApproval);
  const nodesHtml = proj.members.map(m => {
    const pos = posMap.get(m.id);
    const activeCfg = adapter.getActiveConfig(m);
    const roleMeta = BASE_ROLE_META[m.baseRole] || BASE_ROLE_META.PARTICIPANT;
    const isSel = ui.selectedTarget?.type === 'node' && ui.selectedTarget.id === m.id;
    const isRested = restedSet.has(m.id);
    const isTempAdded = addedSet.has(m.id);
    const isApprovalWaitNode = waitingUserApproval && m.baseRole === 'GENERAL_LEADER';
    const stInfo = isRested
      ? { tone: 'neutral', icon: '☾', label: '本轮暂休' }
      : isApprovalWaitNode
        ? { tone: 'waiting', icon: '⏳', label: activeRun.awaitingPlanApproval ? '待你批方案' : '待你批增员' }
        : (STATUS_META[m.status] || STATUS_META.idle);
    const onBackup = activeCfg.slot === 'backup';
    const roleCls = m.baseRole === 'GENERAL_LEADER' ? 'role-general' : m.baseRole === 'REVIEWER' ? 'role-reviewer' : '';

    return `
      <button type="button" class="mm-node ${roleCls} state-${isRested ? 'rested' : isApprovalWaitNode ? 'paused' : m.status} ${isRested ? 'is-rested' : ''} ${isSel ? 'selected' : ''}" style="left:${pos.x}px;top:${pos.y}px" data-edge-node="${esc(m.id)}" data-select-node="${esc(m.id)}">
        <span class="mm-node-head">
          ${accountAvatarHtml(activeCfg.account, activeCfg.providerId)}
          <span class="mm-node-titles">
            <span class="mm-node-name-row">
              <span class="mm-role-icon" title="${esc(roleMeta.label)}">${roleMeta.icon}</span>
              <span class="mm-node-name">${esc(m.displayName)}</span>
              ${isTempAdded ? '<span class="mm-temp-chip">临时增援</span>' : ''}
            </span>
            <span class="mm-node-acct-line">
              <span>${esc(activeCfg.account?.alias || '未选账号')}</span>
              ${onBackup ? '<span class="mm-backup-chip">⇄ 备用接手</span>' : ''}
            </span>
            <span class="mm-node-model">${esc(activeCfg.model?.name || activeCfg.modelId)} · ${esc(EFFORT_LABELS[activeCfg.effort] || activeCfg.effort)}</span>
          </span>
        </span>
        <span class="mm-node-foot">
          <span class="mm-node-role-sub">${m.displayName !== roleMeta.label ? `底层：${esc(roleMeta.label)}` : esc(roleMeta.label)}</span>
          <span class="status-pill ${stInfo.tone}" style="padding:1px 6px;font-size:10.5px"><span>${stInfo.icon}</span><span>${esc(isRested ? '本轮暂休' : isApprovalWaitNode ? stInfo.label : (m.issueLabel || stInfo.label))}</span></span>
        </span>
      </button>
    `;
  }).join('');

  const partnerNodesHtml = partnerLinks.map(link => {
    const pos = posMap.get(link.id);
    if (!pos) return '';
    const edgeId = `xedge-${link.peerProjectId}`;
    const isSel = ui.selectedTarget?.type === 'edge' && ui.selectedTarget.id === edgeId;
    const latestMsg = link.messages[0];
    const preview = latestMsg?.content ? (latestMsg.content.length > 34 ? latestMsg.content.slice(0, 34) + '…' : latestMsg.content) : '点击查看跨项目交流';
    return `
      <div class="mm-node mm-partner-node ${isSel ? 'selected' : ''}" style="left:${pos.x}px;top:${pos.y}px" data-edge-node="${esc(link.id)}" data-select-edge="${esc(edgeId)}" role="button" tabindex="0">
        <div class="mm-partner-head">
          <span class="mm-partner-tag">⇄ 合作项目</span>
          ${link.unreadCount > 0 ? `<span class="mm-partner-unread">${link.unreadCount} 条未读</span>` : `<span class="mm-node-role-sub">共 ${link.messages.length} 条</span>`}
        </div>
        <div class="mm-partner-name" title="${esc(link.peerProjectName)}">${esc(link.peerProjectName)}</div>
        <div class="mm-partner-preview">${esc(preview)}</div>
        <div class="mm-partner-foot">
          <span class="mm-node-role-sub">${latestMsg?.time ? esc(formatClock(latestMsg.time)) : '已连接'}</span>
          <button type="button" class="btn ghost xs mm-partner-jump" data-open-project="${esc(link.peerProjectId)}">进入 ↗</button>
        </div>
      </div>
    `;
  }).join('');

  const otherProjectsCount = (adapter.getState()?.projects || []).filter(p => p.id !== proj.id && !p.archived).length;

  return `
    <div class="mindmap-canvas-wrap">
      <div class="mindmap-toolbar" style="flex-wrap:wrap">
        <button type="button" class="btn xs" data-open-add-member="PARTICIPANT">＋ 添加成员</button>
        ${(!proj.archived && otherProjectsCount > 0) || hasCustomPos || adapter.demo ? `
        <details class="fold-menu mindmap-more" ${foldAttrs('mindmap-more')}>
          <summary class="btn xs ghost">${esc(t('home.more'))}</summary>
          <div class="fold-menu-panel">
            ${!proj.archived && otherProjectsCount > 0 ? `<button type="button" class="fold-menu-item" data-open-cross-send="${esc(proj.id)}">⇄ 跨项目合作</button>` : ''}
            ${hasCustomPos ? '<button type="button" class="fold-menu-item" data-reset-mm-layout="1">重置四层排版</button>' : ''}
            ${adapter.demo ? `${glOnBackup
              ? `<button type="button" class="fold-menu-item" data-sim-recover-primary="${esc(gl.id)}">模拟：主账号恢复并安全切回（演示）</button>`
              : `<button type="button" class="fold-menu-item" data-sim-primary-exhaust="${esc(gl?.id || '')}">模拟：主账号额度用尽 → 备用接手（演示）</button>`}
            <button type="button" class="fold-menu-item" data-sim-both-unavailable="${esc(gl?.id || '')}">模拟：备用也不可用 → 暂停警报（演示）</button>
            ${proj.members.some(m => m.baseRole === 'REVIEWER') && proj.members.length > 1
              ? '<button type="button" class="fold-menu-item" data-trigger-handoff-fail="1">模拟：成员交接红线（演示）</button>'
              : ''}` : ''}
          </div>
        </details>` : ''}
      </div>
      <div class="mindmap-stage" id="mindmap-stage" style="width:${maxX}px;height:${maxY}px">
        ${tierLabelsHtml}
        <svg class="mindmap-svg" width="${maxX}" height="${maxY}" viewBox="0 0 ${maxX} ${maxY}">
          <defs>
            <marker id="arrow-muted" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="8" markerHeight="8" markerUnits="userSpaceOnUse" orient="auto"><path d="M1.5 1.8 L8.5 5 L1.5 8.2 Z" fill="#89aa96"/></marker>
            <marker id="arrow-green" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="8" markerHeight="8" markerUnits="userSpaceOnUse" orient="auto"><path d="M1.5 1.8 L8.5 5 L1.5 8.2 Z" fill="#157a4e"/></marker>
            <marker id="arrow-red" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="9" markerHeight="9" markerUnits="userSpaceOnUse" orient="auto"><path d="M1.5 1.8 L8.5 5 L1.5 8.2 Z" fill="#c82829"/></marker>
            <marker id="arrow-partner" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="8" markerHeight="8" markerUnits="userSpaceOnUse" orient="auto"><path d="M1.5 1.8 L8.5 5 L1.5 8.2 Z" fill="#2563eb"/></marker>
            <marker id="arrow-partner-start" viewBox="0 0 10 10" refX="2" refY="5" markerWidth="8" markerHeight="8" markerUnits="userSpaceOnUse" orient="auto"><path d="M8.5 1.8 L1.5 5 L8.5 8.2 Z" fill="#2563eb"/></marker>
          </defs>
          ${dividerLines}
          ${edgeSvgs.join('')}
        </svg>
        ${edgeBadges.join('')}
        ${nodesHtml}
        ${partnerNodesHtml}
      </div>
    </div>
    ${renderDetailDrawer(proj, activeRun, edges)}
  `;
}

function renderCollapsibleTextHtml(text, key, maxChars = 360) {
  const full = String(text || '').trim();
  if (!full) return '';
  if (full.length <= maxChars || ui.expandedEvidenceIds.has(key)) {
    return `<div class="copy-source mm-tx-text">${esc(full)}</div>${full.length > maxChars ? `<button type="button" class="btn ghost xs mm-tx-expand" data-toggle-evidence-excerpt="${esc(key)}">${esc(t('btn.collapse'))}</button>` : ''}`;
  }
  return `<div class="copy-source mm-tx-text" data-full-text="${esc(full)}">${esc(full.slice(0, maxChars))}…</div><button type="button" class="btn ghost xs mm-tx-expand" data-toggle-evidence-excerpt="${esc(key)}">展开全文（${full.length} 字）</button>`;
}

function renderDetailDrawer(proj, activeRun, edges) {
  if (!ui.selectedTarget) return '';

  if (ui.selectedTarget.type === 'edge') {
    const edge = edges.find(e => e.id === ui.selectedTarget.id);
    if (!edge) return '';

    // 跨项目合作连线详情
    if (edge.kind === 'cross_project' && edge.crossProject) {
      const link = edge.crossProject;
      const msgs = link.messages || [];
      return `
        <aside class="detail-drawer" aria-label="跨项目合作交流详情">
          <header class="drawer-head">
            <div style="min-width:0">
              <div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap">
                <strong>${esc(proj.name)} ⇄ ${esc(link.peerProjectName)}</strong>
                <span class="status-pill ${link.unreadCount > 0 ? 'running' : 'completed'}" style="padding:1px 7px;font-size:11px">⇄ 跨项目合作</span>
              </div>
              <small style="color:var(--text-muted);font-size:12px">双向跨项目协作连线 · 共 ${msgs.length} 条交流（最新在上）</small>
            </div>
            <button type="button" class="btn ghost xs" data-close-drawer="1">✕</button>
          </header>
          <div class="drawer-body">
            <div style="display:flex;gap:8px;flex-wrap:wrap">
              <button type="button" class="btn primary xs" data-open-cross-send="${esc(proj.id)}" data-cross-target="${esc(link.peerProjectId)}">＋ 给「${esc(link.peerProjectName)}」发消息</button>
              <button type="button" class="btn xs" data-open-project="${esc(link.peerProjectId)}">↗ 进入合作项目</button>
            </div>
            <div class="drawer-section">
              <div class="drawer-section-title">
                <span>跨项目传输与交流记录（${msgs.length}）</span>
                <span class="mm-order-hint">最新在上 ↑</span>
              </div>
              <div class="mm-transfer-list">
                ${msgs.length ? msgs.map((m, idx) => {
                  const isOut = m.direction === 'out';
                  const key = `xtx-${link.peerProjectId}-${m.id || idx}`;
                  return `
                    <article class="mm-transfer-card ${m.unread ? 'is-live' : ''} ${isOut ? 'dir-out' : 'dir-in'}">
                      <div class="mm-tx-head">
                        <span class="mm-tx-route">${isOut ? `↗ 本项目 → ${esc(link.peerProjectName)}` : `↙ ${esc(link.peerProjectName)} → 本项目`}</span>
                        <div class="mm-tx-meta">
                          <span class="mm-tx-tag ${isOut ? 'tag-out' : 'tag-in'}">${isOut ? '我方发出' : (m.unread ? '新收到' : '对方发来')}</span>
                          ${m.time ? `<time>${esc(formatClock(m.time))}</time>` : ''}
                          ${copyIconBtnHtml('data-copy-snippet="1"', '复制消息内容')}
                        </div>
                      </div>
                      ${renderCollapsibleTextHtml(m.content, key, 380)}
                    </article>
                  `;
                }).join('') : '<div class="drawer-summary-box">尚无跨项目交流记录。</div>'}
              </div>
            </div>
          </div>
        </aside>
      `;
    }

    const fromM = proj.members.find(m => m.id === edge.from);
    const toM = proj.members.find(m => m.id === edge.to);
    const isErr = edge.status === 'error';
    const transfers = Array.isArray(edge.transfers) ? edge.transfers : [];
    const nameOf = id => proj.members.find(m => m.id === id)?.displayName || '成员';
    return `
      <aside class="detail-drawer" aria-label="连线通信详情">
        <header class="drawer-head">
          <div style="min-width:0">
            <div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap">
              <strong>${esc(fromM?.displayName || '发送方')} ⇄ ${esc(toM?.displayName || '接收方')}</strong>
              ${statusPillHtml(edge.isTransferring ? 'running' : edge.status, edge.isTransferring ? '正在传输' : edge.label)}
            </div>
            <small style="color:var(--text-muted);font-size:12px">${esc(edge.stepName || '成员间双向通信连线')} · ${transfers.length ? `共 ${transfers.length} 条记录` : '等待传输'}</small>
          </div>
          <button type="button" class="btn ghost xs" data-close-drawer="1">✕</button>
        </header>
        <div class="drawer-body">
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            ${fromM ? `<button type="button" class="btn xs" data-select-node="${esc(fromM.id)}">查看 ${esc(fromM.displayName)}</button>` : ''}
            ${toM ? `<button type="button" class="btn xs" data-select-node="${esc(toM.id)}">查看 ${esc(toM.displayName)}</button>` : ''}
            ${isErr && adapter.demo ? `<button type="button" class="btn primary xs" data-retry-edge="${esc(edge.id)}">重新交接（演示）</button>` : ''}
          </div>
          ${isErr ? `
            <div class="drawer-error-box" tabindex="-1">
              <strong>交流/交接异常原因${modeSuffix()}</strong>
              ${edge.errorCode ? `<code>${esc(edge.errorCode)}</code>` : ''}
              <p>${esc(edge.detail || '')}</p>
            </div>
          ` : ''}
          <div class="drawer-section">
            <div class="drawer-section-title">
              <span>正在传输与历史交流（${transfers.length}）</span>
              <span class="mm-order-hint">最新在上 ↑</span>
            </div>
            <div class="mm-transfer-list">
              ${transfers.length ? transfers.map((tx, idx) => {
                const key = `etx-${edge.id}-${tx.id || idx}`;
                const route = tx.fromId && tx.toId
                  ? `${nameOf(tx.fromId)} → ${nameOf(tx.toId)}`
                  : `${fromM?.displayName || '发送方'} → ${toM?.displayName || '接收方'}`;
                return `
                  <article class="mm-transfer-card ${tx.isActive ? 'is-live' : ''} ${tx.isError ? 'is-err' : ''}">
                    <div class="mm-tx-head">
                      <span class="mm-tx-route">${tx.isActive ? '<span class="mm-live-dot"></span>' : ''}${esc(route)}</span>
                      <div class="mm-tx-meta">
                        <span class="mm-tx-tag ${tx.isActive ? 'tag-live' : tx.isError ? 'tag-err' : ''}">${esc(tx.kindLabel || '交流')}</span>
                        ${tx.time ? `<time>${esc(formatClock(tx.time))}</time>` : ''}
                        ${copyIconBtnHtml('data-copy-snippet="1"', '复制本条交流内容')}
                      </div>
                    </div>
                    ${renderCollapsibleTextHtml(tx.text, key, 340)}
                  </article>
                `;
              }).join('') : (edge.detail
                ? `<div class="drawer-summary-box">${esc(edge.detail)}</div>`
                : '<div class="drawer-summary-box">本轮尚未在此连线上产生任务分派或消息传输；开始执行后，点击任意连线即可查看正在传输与已交流的内容。</div>')}
            </div>
          </div>
        </div>
      </aside>
    `;
  }

  const member = proj.members.find(m => m.id === ui.selectedTarget.id);
  if (!member) return '';
  const activeCfg = adapter.getActiveConfig(member);
  const pAcc = adapter.getAccount(member.accountId);
  const pProv = adapter.getProvider(member.providerId);
  const pMod = adapter.getModel(member.providerId, member.modelId, member.accountId);
  const roleMeta = BASE_ROLE_META[member.baseRole] || BASE_ROLE_META.PARTICIPANT;
  const runChk = activeRun ? adapter.getRunCheckpoint(proj.id, activeRun.id) : null;
  const assignment = findMemberAssignment(runChk, member.id);
  const memberToolMode = activeRun?.modelToolModes?.[member.id]?.toolMode;
  const memberAlertId = activeRun?.nodeAlerts?.[member.id]?.id
    || (activeRun?.issue?.targetId === member.id ? activeRun.issue.alertId : null)
    || (adapter.getState().alerts || []).findLast(a => a.projectId === proj.id && a.runId === activeRun?.id && a.targetId === member.id)?.id
    || null;
  // 优先读取当前选中轮次的日志，并保证「正在做/最新永远在最上面，从下到上累积」
  const rawLogs = (activeRun?.memberLogs && Array.isArray(activeRun.memberLogs[member.id]))
    ? activeRun.memberLogs[member.id]
    : (member.logs || []);
  const orderedLogs = [...rawLogs].sort((a, b) => {
    if (Boolean(a.isActive) !== Boolean(b.isActive)) return a.isActive ? -1 : 1;
    const aid = Number(a.id);
    const bid = Number(b.id);
    if (Number.isFinite(aid) && Number.isFinite(bid) && aid !== bid) return bid - aid;
    const at = String(a.time || '');
    const bt = String(b.time || '');
    if (at && bt && at !== bt) return bt.localeCompare(at);
    return 0;
  });

  return `
    <aside class="detail-drawer" aria-label="成员与主备账号详情">
      <header class="drawer-head">
        <div style="display:flex;align-items:center;gap:10px;min-width:0">
          ${accountAvatarHtml(activeCfg.account, activeCfg.providerId, 'lg')}
          <div style="min-width:0">
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
              <strong style="font-size:14.5px">${esc(member.displayName)}</strong>
              ${statusPillHtml(member.status, member.issueLabel)}
              ${renderToolModePill(memberToolMode)}
            </div>
            <small style="color:var(--text-muted);font-size:11.5px">当前执行：${esc(activeCfg.account?.alias || '')}（${activeCfg.slot === 'backup' ? '备用接手中' : '主账号'}）</small>
            <small style="display:block;color:var(--text-muted);font-size:11px">底层职位：${esc(roleMeta.label)} · ${esc(activeCfg.provider?.name || '')} ${esc(activeCfg.model?.name || '')}</small>
          </div>
        </div>
        <div class="drawer-actions">
          ${!adapter.demo && activeRun ? `<button type="button" class="btn xs" data-supervise="${esc(member.id)}">${esc(t('tab.supervision'))}</button>` : ''}
          <button type="button" class="btn xs" data-open-member-chat="${esc(member.id)}">私聊</button>
          <button type="button" class="btn ghost xs" data-close-drawer="1">✕</button>
        </div>
      </header>

      <div class="drawer-body">
        ${['error', 'paused'].includes(member.status) ? `
          <div class="drawer-error-box" tabindex="-1">
            <strong>${esc(member.issueLabel || '节点故障 / 暂停原因')}${modeSuffix()}</strong>
            <p class="run-issue-note">${esc(formatRunIssueReason(member.taskSummary))}</p>
            <div style="display:flex;gap:7px;flex-wrap:wrap;margin-top:4px">
              ${adapter.demo ? `<button type="button" class="btn primary xs" data-sim-recover-primary="${esc(member.id)}">恢复主账号额度并切回（演示）</button>` : ''}
              <button type="button" class="btn xs" data-open-member-accounts="${esc(member.id)}">配置新备用账号</button>
              ${memberAlertId ? `<button type="button" class="btn ghost xs" data-dismiss-alert="${esc(memberAlertId)}">清除故障提示</button>` : ''}
            </div>
          </div>
        ` : `<div class="drawer-summary-box">${esc(member.taskSummary || '暂无执行摘要。')}</div>`}
        ${assignment ? `
          <div class="drawer-assignment-box">
            <div class="drawer-assignment-head">本轮分工单</div>
            ${assignment.scope ? `<div class="drawer-assignment-scope">${esc(assignment.scope)}</div>` : ''}
            ${assignment.ownedPaths?.length ? `
              <div class="drawer-assignment-paths">🔒 独占范围：${esc(assignment.ownedPaths.join(' · '))}</div>
            ` : ''}
            ${assignment.deliverables?.length ? `
              <ul class="drawer-assignment-list">
                ${assignment.deliverables.map(d => `<li>${esc(d)}</li>`).join('')}
              </ul>
            ` : ''}
            ${assignment.avoidOverlapWith?.length ? `
              <div class="drawer-assignment-avoid">避重边界：${esc(assignment.avoidOverlapWith.join(' · '))}</div>
            ` : ''}
          </div>
        ` : ''}
        ${(proj.approvals ?? []).filter(approval => approval.member_id === member.id && approval.run_id === activeRun?.id && approval.status === 'PENDING').map(approval => `
          <div class="drawer-summary-box">
            <strong>待审批</strong><p>${esc(approval.target)}</p>
            <button type="button" class="btn primary xs" data-resolve-approval="${esc(approval.id)}" data-decision="APPROVED_ONCE">仅本次允许</button>
            <button type="button" class="btn xs" data-resolve-approval="${esc(approval.id)}" data-decision="DENIED">拒绝</button>
          </div>`).join('')}

        <div class="drawer-section">
          <div class="drawer-section-title">
            <span>工作与交接记录（${orderedLogs.length}）</span>
            <span class="mm-order-hint">正在做 / 最新在上 ↑</span>
          </div>
          <div class="log-list log-timeline">
            ${orderedLogs.length
              ? orderedLogs.map((lg, idx) => {
                  const key = `mlog-${member.id}-${lg.id || idx}`;
                  const isTopLatest = idx === 0;
                  const stateCls = lg.isActive ? 'is-live' : lg.isError ? 'err' : lg.isHandoff ? 'handoff' : isTopLatest ? 'is-latest' : '';
                  const tagText = lg.isActive ? '正在执行' : (lg.kindLabel || (isTopLatest ? '最新' : '记录'));
                  return `
                    <div class="log-row ${stateCls}">
                      <span class="log-dot" aria-hidden="true"></span>
                      <div class="log-row-head">
                        <div class="log-row-tags">
                          <span class="mm-tx-tag ${lg.isActive ? 'tag-live' : lg.isError ? 'tag-err' : isTopLatest ? 'tag-latest' : ''}">${esc(tagText)}</span>
                          ${lg.time ? `<time>${esc(formatClock(lg.time))}</time>` : ''}
                        </div>
                        ${copyIconBtnHtml('data-copy-snippet="1"', '复制此条工作记录')}
                      </div>
                      ${renderCollapsibleTextHtml(lg.text, key, 280)}
                    </div>
                  `;
                }).join('')
              : '<div class="log-row">尚无工作记录。</div>'}
          </div>
        </div>

        <div class="drawer-section">
          <div class="drawer-section-title">
            <span>主账号与备用账号</span>
            <button type="button" class="btn ghost xs" data-open-member-accounts="${esc(member.id)}">编辑主备（弹层）</button>
          </div>
          <div class="drawer-acct-pair">
            <div class="drawer-acct-row ${activeCfg.slot === 'primary' ? 'active-slot' : ''}">
              ${accountAvatarHtml(pAcc, member.providerId, 'sm')}
              <div style="min-width:0;flex:1">
                <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                  <strong style="font-size:12.5px">主：${esc(pAcc?.alias || '未设置')}</strong>
                  ${activeCfg.slot === 'primary' ? '<span class="demo-pill">当前执行</span>' : ''}
                  ${accountStatusBadge(pAcc)}
                </div>
                <small style="font-size:11px;color:var(--text-muted)">${esc(joinMeta(pAcc?.maskedEmail, [pProv?.name, pMod?.name].filter(Boolean).join(' ')))}（${esc(EFFORT_LABELS[member.effort] || member.effort)}）</small>
              </div>
            </div>

            ${(() => {
              const bList = member.backups?.length ? member.backups : (member.backup ? [member.backup] : []);
              if (!bList.length) {
                return `<div class="drawer-acct-row" style="justify-content:space-between">
                  <span style="font-size:12px;color:var(--text-muted)">尚未设置备用账号</span>
                  <button type="button" class="btn xs" data-open-member-accounts="${esc(member.id)}">＋ 添加备用</button>
                </div>`;
              }
              return bList.map((bk, idx) => {
                const bkAcc = adapter.getAccount(bk.accountId);
                const bkProv = adapter.getProvider(bk.providerId);
                const bkMod = adapter.getModel(bk.providerId, bk.modelId, bk.accountId);
                const isRunningThis = activeCfg.slot === 'backup' && activeCfg.accountId === bk.accountId;
                return `<div class="drawer-acct-row ${isRunningThis ? 'backup-active' : ''}">
                  ${accountAvatarHtml(bkAcc, bk.providerId, 'sm')}
                  <div style="min-width:0;flex:1">
                    <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                      <strong style="font-size:12.5px">备 ${idx + 1}：${esc(bkAcc?.alias || '未设置')}</strong>
                      ${isRunningThis ? '<span class="mm-backup-chip">⇄ 正在接手</span>' : ''}
                      ${accountStatusBadge(bkAcc)}
                    </div>
                    <small style="font-size:11px;color:var(--text-muted)">${esc(joinMeta(bkAcc?.maskedEmail, [bkProv?.name, bkMod?.name].filter(Boolean).join(' '), bk.costLimitUsd ? `上限 $${bk.costLimitUsd}` : ''))}</small>
                    <small style="display:block;font-size:10.5px;color:var(--green)">${bk.autoSwitchOnQuota !== false ? '✓ 额度用完自动切换' : '未开启自动切换'}</small>
                  </div>
                </div>`;
              }).join('');
            })()}
          </div>

          <div style="display:flex;gap:6px;flex-wrap:wrap">
            <button type="button" class="btn xs" data-open-rename-member="${esc(member.id)}">改显示名与职责</button>
            ${adapter.demo ? `<button type="button" class="btn xs danger" data-stop-member="${esc(member.id)}">停止任务（演示）</button>` : member.baseRole !== 'GENERAL_LEADER' && !proj.runs.some(r => r.status === 'running') ? `<button type="button" class="btn xs danger" data-remove-member="${esc(member.id)}">移除成员</button>` : ''}
          </div>
        </div>

      </div>
    </aside>
  `;
}

function renderMemberChatPage(proj, run) {
  const member = proj.members.find(item => item.id === ui.chatMembers.get(proj.id)) || proj.members[0];
  if (!member) return '<p class="field-hint">项目还没有成员。</p>';
  const runWritable = ['running', 'paused'].includes(run?.status);
  const key = [proj.id, member.id, run?.id || 'none'].join('/');
  const draft = ui.chatDrafts.get(key);
  const scope = runWritable ? draft?.scope || 'run' : 'long_term';
  const messages = (member.directMessages || []).filter(note =>
    note.scope === 'long_term' || (run && (note.run_id === run.id || (adapter.demo && !note.run_id))));
  const date = note => note.created_at || note.time || '';
  messages.sort((a, b) => date(a).localeCompare(date(b)));
  return `
    <section class="member-chat" aria-label="成员私聊">
      <aside class="member-chat-list" aria-label="项目成员">
        ${proj.members.map(item => `
          <button type="button" class="member-chat-person ${item.id === member.id ? 'active' : ''}"
            aria-pressed="${item.id === member.id}" data-open-member-chat="${esc(item.id)}">
            ${accountAvatarHtml(adapter.getAccount(item.accountId), item.providerId)}
            <span><strong>${esc(item.displayName)}</strong><small>${esc(BASE_ROLE_META[item.baseRole]?.label)}</small></span>
          </button>`).join('')}
      </aside>
      <div class="member-chat-conversation">
        <header class="member-chat-heading">
          <strong>${esc(member.displayName)}${modeSuffix()}</strong>
          <span class="field-hint">${run ? `第 ${run.round} 轮` : '长期说明'}</span>
        </header>
        <div class="member-chat-messages" role="log" data-chat-key="${esc(key)}" tabindex="0">
          ${messages.length ? messages.map(note => `
            <article class="member-chat-note">
              <div class="member-chat-note-meta">
                <span class="dm-scope-tag ${note.scope === 'long_term' ? 'long' : ''}">${note.scope === 'long_term' ? '长期说明' : '仅本轮'}</span>
                <time>${esc(formatClock(date(note)))}</time>
              </div>
              <div>${esc(note.text)}</div>
            </article>`).join('') : '<p class="field-hint">还没有私聊说明。</p>'}
        </div>
        <form class="member-chat-compose" id="member-dm-form" data-dm-member="${esc(member.id)}" data-chat-key="${esc(key)}" data-dm-run="${esc(run?.id || '')}">
          <textarea class="textarea-input" id="memberDmInput" name="memberDmInput" rows="2" maxlength="2000" aria-label="私聊说明" placeholder="只给这位成员补充要求…">${esc(draft?.text)}</textarea>
          <div class="member-chat-compose-bar">
            <select class="mini-select" name="dmScope" aria-label="说明范围">
              <option value="run" ${scope === 'run' ? 'selected' : ''} ${runWritable ? '' : 'disabled'}>仅本轮</option>
              <option value="long_term" ${scope === 'long_term' ? 'selected' : ''}>长期说明</option>
            </select>
            <span class="field-hint">在这位成员下次被调用时生效</span>
            <button type="submit" class="btn primary sm">发送${modeSuffix()}</button>
          </div>
        </form>
      </div>
    </section>`;
}

// Full original task text on running and finished delivery cards: expanded by default and never truncated.
// Folding is a button backed by ui.collapsedRunPrompts (not <details open>), so the periodic live re-render
// does not re-open what the user folded.
function renderRunPromptBlock(run, collapsedRunPrompts) {
  const prompt = String(run?.prompt || '');
  if (!prompt.trim()) return '';
  const collapsed = Boolean(collapsedRunPrompts?.has(run.id));
  return `
    <section class="prompt-collapse ${collapsed ? 'is-collapsed' : 'is-open'}" aria-label="${esc(t('runPrompt.title'))}">
      <button type="button" class="prompt-collapse-toggle" data-toggle-run-prompt="${esc(run.id)}" aria-expanded="${collapsed ? 'false' : 'true'}">${esc(collapsed ? t('runPrompt.expand') : t('runPrompt.collapse'))}</button>
      ${collapsed ? '' : `<div class="md-body prompt-md-body">${renderMarkdown(prompt)}</div>`}
    </section>`;
}

function extractPromptTitle(raw = '', fallback = '任务交付') {
  const cleaned = String(raw || '')
    .split(/\r?\n/)
    .map(line => line.replace(/^#+\s*/, '').replace(/[`*_~>]/g, '').trim())
    .find(Boolean) || fallback;
  return cleaned.length > 56 ? cleaned.slice(0, 56).trim() + '…' : cleaned;
}

function renderRunWorktree(project, run) {
  const wt = run?.worktree;
  if (!wt) return '';
  const statusKey = ({ active: 'active', merged: 'merged', conflict: 'conflict', discarded: 'discarded', preserved: 'preserved' })[wt.status] || 'active';
  const files = wt.changedFiles?.length ? wt.changedFiles : (wt.mergePreview?.files || []);
  const conflicts = wt.conflictFiles || wt.mergePreview?.conflictFiles || [];
  const busy = run.status === 'running';
  const actions = !adapter.demo && !busy && !['merged', 'discarded'].includes(wt.status) ? `
    <div class="worktree-actions">
      <button type="button" class="btn sm" data-worktree-action="preview" data-run-id="${esc(run.id)}">${esc(t('worktree.preview'))}</button>
      <button type="button" class="btn sm primary" data-worktree-action="merge-confirm" data-run-id="${esc(run.id)}" ${wt.mergePreview?.canMerge === false ? 'disabled' : ''}>${esc(t('worktree.merge'))}</button>
      <button type="button" class="btn sm ghost" data-worktree-action="preserve" data-run-id="${esc(run.id)}">${esc(t('worktree.preserveAction'))}</button>
      <button type="button" class="btn sm danger" data-worktree-action="discard-confirm" data-run-id="${esc(run.id)}">${esc(t('worktree.discard'))}</button>
    </div>` : '';
  return `<section class="worktree-card" aria-label="${esc(t('worktree.title'))}">
    <header class="worktree-head"><div><strong>${esc(t('worktree.title'))}</strong><span class="worktree-status status-${esc(statusKey)}">${esc(t('worktree.status.' + statusKey))}</span></div></header>
    <dl class="worktree-meta"><div><dt>${esc(t('worktree.branch'))}</dt><dd><code>${esc(wt.branchName)}</code></dd></div>
      <div><dt>${esc(t('worktree.base'))}</dt><dd><code title="${esc(wt.baseCommit)}">${esc(wt.baseCommit || '—')}</code></dd></div></dl>
    ${busy ? `<p class="field-hint">${esc(t('worktree.runningHint'))}</p>` : ''}
    ${conflicts.length ? `<p class="worktree-conflicts">${esc(t('worktree.conflicts'))}: ${conflicts.map(esc).join(', ')}</p>` : ''}
    <div class="worktree-files"><strong>${esc(t('worktree.files'))}</strong>${files.length ? `<ul>${files.map(file => `<li><code>${esc(file)}</code></li>`).join('')}</ul>` : `<span class="field-hint">${esc(t('worktree.noFiles'))}</span>`}</div>
    ${actions}
  </section>`;
}

function showWorktreePreview(worktree) {
  const preview = worktree?.mergePreview;
  const files = preview?.files || worktree?.changedFiles || [];
  const conflicts = preview?.conflictFiles || worktree?.conflictFiles || [];
  const reason = preview?.reason === 'WORKTREE_CHANGED' ? t('worktree.approvalMismatch') : preview?.reason;
  openModal(t('worktree.previewTitle'), `<div class="worktree-preview"><p>${esc(preview?.stat || t('worktree.previewEmpty'))}</p>
    ${reason ? `<p class="worktree-conflicts">${esc(t('worktree.previewReason', { reason }))}</p>` : ''}
    ${conflicts.length ? `<p class="worktree-conflicts">${esc(t('worktree.conflicts'))}: ${conflicts.map(esc).join(', ')}</p>` : ''}
    <ul>${files.map(file => `<li><code>${esc(file)}</code></li>`).join('') || `<li>${esc(t('worktree.noFiles'))}</li>`}</ul>
    <div class="modal-actions"><button type="button" class="btn primary sm" data-close-modal="1">${esc(t('btn.close'))}</button></div></div>`);
}

async function actOnRunWorktree(runId, action, options = {}) {
  try {
    const result = await adapter.changeRunWorktree(ui.projectId, runId, action, options);
    if (action === 'preview') showWorktreePreview(result);
    else { render(); notify(t('worktree.actionDone')); }
  } catch (error) {
    if (action === 'discard' && error?.code === 'WORKTREE_DISCARD_PROTECTED' && !options.force) {
      const details = error.worktree || {};
      const reasons = [
        (details.changedFiles || []).length ? t('worktree.protectedDirty', { files: details.changedFiles.join(', ') }) : '',
        details.hasUnmergedCommits ? t('worktree.protectedCommits') : '',
      ].filter(Boolean).join(' ');
      openModal(t('worktree.forceTitle'), `<p class="worktree-warning">${esc(t('worktree.forceWarning'))}</p><p>${esc(reasons)}</p>
        <div class="modal-actions"><button type="button" class="btn ghost sm" data-close-modal="1">${esc(t('btn.cancel'))}</button>
        <button type="button" class="btn danger sm" data-worktree-force-discard="${esc(runId)}">${esc(t('worktree.forceDiscard'))}</button></div>`);
      return;
    }
    openModal(t('worktree.actionFailed'), `<p>${esc(error.message || t('worktree.actionFailed'))}</p>${error.recoveryHint ? `<p class="field-hint">${esc(error.recoveryHint)}</p>` : ''}
      <div class="modal-actions"><button type="button" class="btn primary sm" data-close-modal="1">${esc(t('btn.close'))}</button></div>`);
  }
}
const deliverableViews = new Map();

function renderDeliverableDiff(text) {
  return text.split('\n').map(line => {
    const kind = /^(?:diff --git |--- |\+\+\+ |@@)/.test(line) ? 'header'
      : line.startsWith('+') ? 'added' : line.startsWith('-') ? 'removed' : '';
    return kind ? `<span class="diff-${kind}">${esc(line)}</span>` : esc(line);
  }).join('\n');
}

function renderVersionedDeliverables(projectId, run) {
  if (!run?.deliverableRevision || adapter.demo) return '';
  const key = `${projectId}:${run.id}`;
  let view = deliverableViews.get(key);
  if (!view) {
    view = { revision: 0, versions: [], selected: null, details: new Map(), folds: new Set(), listError: false };
    deliverableViews.set(key, view);
  }
  const repaint = () => {
    if ($('[data-delivery-view]')?.dataset.deliveryView === key) render();
  };
  if (view.revision < run.deliverableRevision) {
    const revision = run.deliverableRevision;
    view.revision = revision;
    view.listError = false;
    void adapter.fetchRunDeliverables(projectId, run.id).then(versions => {
      if (view.revision !== revision) return;
      view.versions = versions;
      repaint();
    }).catch(() => {
      if (view.revision !== revision) return;
      view.listError = true;
      repaint();
    });
  }
  const selected = view.versions.find(item => item.versionNo === view.selected) || view.versions[0];
  const detailKey = selected && `${selected.versionNo}:${selected.reviewStatus}`;
  if (selected && !view.details.has(detailKey)) {
    view.details.set(detailKey, null);
    void adapter.fetchRunDeliverables(projectId, run.id, selected.versionNo).then(detail => {
      view.details.set(detailKey, detail);
      repaint();
    }).catch(() => {
      view.details.set(detailKey, false);
      repaint();
    });
  }
  const detail = selected && view.details.get(detailKey);
  const diffOpen = selected && view.folds.has(`${selected.versionNo}:diff`);
  const evidenceOpen = selected && view.folds.has(`${selected.versionNo}:evidence`);
  const evidence = detail?.testEvidence;
  const failed = view.listError || detail === false;
  return `<section class="delivery-versions" data-delivery-view="${esc(key)}" aria-label="${esc(t('delivery.title'))}">
    <div class="delivery-versions-head"><strong>${esc(t('delivery.title'))}</strong><div role="group" aria-label="${esc(t('delivery.select'))}">
      ${view.versions.map(({ versionNo }) => `<button type="button" class="btn sm" aria-pressed="${versionNo === selected?.versionNo}" data-delivery-version="${versionNo}">v${versionNo}</button>`).join('')}
    </div></div>
    ${failed ? `<p role="status">${esc(t('delivery.error'))} <button type="button" class="btn sm" data-delivery-retry="1">${esc(t('delivery.retry'))}</button></p>` : ''}
    ${selected ? `<p class="delivery-version-meta">
      <strong class="delivery-review-${esc(selected.reviewStatus)}">${esc(t('delivery.' + selected.reviewStatus))}</strong>
      ${selected.checkMethod ? `<span>${esc(t('composer.checkMode.' + selected.checkMethod))}</span>` : ''}
      <time datetime="${esc(selected.createdAt)}">${esc(new Date(selected.createdAt).toLocaleString(getIntlLocale()))}</time>
      <span>${esc(t('delivery.fileCount', { count: selected.changedFileCount }))}</span>
      ${selected.commitHash ? `<code title="${esc(selected.commitHash)}">${esc(selected.commitHash.slice(0, 12))}</code>` : ''}
    </p>
    ${selected.summary ? `<p class="delivery-version-summary">${esc(selected.summary)}</p>` : ''}
    ${detail?.approvalMeta?.review?.notes ? `<p class="delivery-version-summary"><strong>${esc(t('delivery.reviewNotes'))}</strong> ${esc(detail.approvalMeta.review.notes)}</p>` : ''}
    ${selected.testSummary ? `<p class="field-hint">${esc(selected.testSummary)}</p>` : ''}
    ${detail ? `<strong>${esc(t('delivery.files'))}</strong>
      ${detail.changedFiles.length ? `<ul class="delivery-files">${detail.changedFiles.map(file => `<li><span>${esc(t('delivery.file.' + file.action))}</span> <code>${esc(file.path)}</code></li>`).join('')}</ul>` : `<p class="field-hint">${esc(t('delivery.noFiles'))}</p>`}
      <div class="delivery-folds">
        <button type="button" class="btn sm" data-delivery-fold="${selected.versionNo}:diff" aria-expanded="${diffOpen}">${esc(t(diffOpen ? 'delivery.hideDiff' : 'delivery.showDiff'))}</button>
        <button type="button" class="btn sm" data-delivery-export="${selected.versionNo}" data-project-id="${esc(projectId)}" data-run-id="${esc(run.id)}">${esc(t('delivery.exportTitle'))}</button>
        <button type="button" class="btn sm" data-delivery-fold="${selected.versionNo}:evidence" aria-expanded="${evidenceOpen}">${esc(t(evidenceOpen ? 'delivery.hideEvidence' : 'delivery.showEvidence'))}</button>
      </div>
      ${diffOpen ? `<div class="delivery-diff-area">
        ${detail.diffTruncated ? `<p class="field-hint">${esc(t('delivery.diffTruncated'))}</p>` : ''}
        ${detail.approvalMeta.coverageNotes.length ? `<ul class="field-hint">${detail.approvalMeta.coverageNotes.map(note => `<li>${esc(note)}</li>`).join('')}</ul>` : ''}
        ${detail.diffText ? `<pre class="delivery-diff" tabindex="0">${renderDeliverableDiff(detail.diffText)}</pre>` : `<p class="field-hint">${esc(t('delivery.noDiff'))}</p>`}
      </div>` : ''}
      ${evidenceOpen ? `<div class="delivery-diff-area">
        ${evidence.truncated ? `<p class="field-hint">${esc(t('delivery.evidenceTruncated'))}</p>` : ''}
        ${evidence.report ? `<pre class="delivery-evidence" tabindex="0">${esc(evidence.report)}</pre>` : ''}
        ${[...evidence.checks, ...evidence.commandLogs].map(log => `<div class="delivery-command">
          <code>${esc(log.command)}</code> <span class="field-hint">${(log.timedOut || log.status === 'timed_out') ? `${esc(t('delivery.gate.timed_out'))} · ` : log.status === 'pending_verification' ? `${esc(t('delivery.gate.pending_verification'))} · ` : log.status === 'failed' ? `${esc(t('delivery.gate.failed'))} · ` : log.status === 'passed' ? `${esc(t('delivery.gate.passed'))} · ` : ''}${esc(t('delivery.exitCode', { code: log.exitCode ?? '—' }))}${typeof log.durationMs === 'number' ? ` · ${(log.durationMs / 1000).toFixed(1)}s` : ''}</span>
          ${log.output ? `<pre class="delivery-evidence" tabindex="0">${esc(log.output)}</pre>` : ''}
        </div>`).join('') || (evidence.report ? '' : `<p class="field-hint">${esc(t('delivery.noEvidence'))}</p>`)}
      </div>` : ''}
    ` : ''}
    ` : ''}
    ${!failed && !detail ? `<p class="field-hint" role="status">${esc(t('delivery.loading'))}</p>` : ''}
  </section>`;
}

function modelAge(ms) {
  const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  return sec < 60 ? t('progress.ago', { n: sec }) : t('progress.mins', { n: Math.floor(sec / 60), s: sec % 60 });
}

function progressHint(status, output) {
  if (status === 'client') return t('progress.clientHint');
  if (status === 'reasoning') return t('progress.thinking');
  if (status === 'quiet') return t('progress.idle');
  if (status === 'generating') return t('progress.recent');
  return t(output ? 'progress.pause' : 'progress.unknown');
}

// Refresh only the counters when the user is writing a draft.
function refreshModelSignals() {
  if (ui.view !== 'project' || !ui.projectId) return;
  const proj = adapter.getProject(ui.projectId);
  if (!proj) return;
  for (const node of document.querySelectorAll('.model-signals')) {
    const run = proj.runs.find(r => r.id === node.dataset.runId);
    if (!run) continue;
    const member = node.closest('[data-supervisor-member]')?.dataset.supervisorMember;
    const open = node.querySelector('details')?.open;
    node.innerHTML = renderModelProgress(proj, run, member);
    if (open && node.querySelector('details')) node.querySelector('details').open = true;
  }
}

function modelSignals(proj, run, memberId) {
  const hint = !memberId && run.status === 'running' ? '<p class="deliverable-hint-text">' + esc(t('progress.busy')) + '</p>' : '';
  return `<div class="model-signals" data-run-id="${esc(run.id)}">${renderModelProgress(proj, run, memberId) || hint}</div>`;
}

function renderModelProgress(proj, run, memberId) {
  const rows = (run?.modelProgress || []).filter(x => !memberId || x.memberId === memberId);
  if (!rows.length) return '';
  const isLive = r => ['generating', 'waiting', 'quiet', 'reasoning', 'client'].includes(r.status);
  const show = row => {
    const name = proj.members?.find(m => m.id === row.memberId)?.displayName || row.provider;
    const prior = rows.find(r => r.callId === row.callId && r.attempt === row.attempt - 1);
    const facts = [t('progress.attempt', { n: row.attempt })];
    if (row.answerChars != null) facts.push(t('progress.chars', { n: row.answerChars.toLocaleString(getIntlLocale()) }));
    if (row.outputTokens != null) facts.push(t('progress.tokens', { n: row.outputTokens.toLocaleString(getIntlLocale()) }));
    if (row.answerChars == null && row.outputTokens == null) facts.push(t('progress.noUpdates'));
    const at = row.lastActivityAt ?? row.startedAt;
    if (row.lastClientAt) facts.push(t('progress.writeAt', { time:formatClock(row.lastClientAt) }));
    if (at !== row.lastClientAt) facts.push(t(row.lastActivityAt == null ? 'progress.start' : 'progress.signal', { time: formatClock(at) }));
    if (row.finishedAt) facts.push(t('progress.finishedAt', { time: formatClock(row.finishedAt) }));
    const deadlineStop = row.errorCode === 'RUN_STOPPED' && (run.deadlineAlarm || run.pauseKind === 'DEADLINE')
      && row.finishedAt >= Date.parse(run.deadlineAt || run.deadlineAlarm?.deadlineAt);
    if (row.errorCode) facts.push(deadlineStop ? t('progress.deadlineStop') : row.errorCode);
    if (prior?.errorCode) facts.push(t('progress.retry', { code: prior.errorCode }));
    const tip = row.errorCode === 'MODEL_CREDITS_REQUIRED' ? t('progress.credit')
      : isLive(row) ? progressHint(row.status, row.lastOutputAt) : '';
    return `<div class="model-progress ${esc(row.status)}">
      <div class="model-facts"><b>${esc(t('progress.' + row.status))}</b><strong>${esc(name)}</strong>
        ${facts.map(f => '<span>' + esc(f) + '</span>').join('')}
        ${isLive(row) ? `<time class="model-age" datetime="${new Date(at).toISOString()}">${esc(modelAge(at))}</time>
        ${row.lastClientAt ? `<time class="model-client" hidden datetime="${new Date(row.lastClientAt).toISOString()}"></time>` : ''}
        ${row.lastReasoningAt ? `<time class="model-reasoning" hidden datetime="${new Date(row.lastReasoningAt).toISOString()}"></time>` : ''}
        ${row.lastOutputAt ? `<time class="model-out" hidden datetime="${new Date(row.lastOutputAt).toISOString()}"></time>` : ''}` : ''}
      </div>${tip ? '<p>' + esc(tip) + '</p>' : ''}
    </div>`;
  };
  const live = rows.filter(isLive);
  const history = rows.filter(row => !isLive(row));
  const failure = !live.length && ['failed','stopped'].includes(history[0]?.status) ? show(history.shift()) : '';
  return live.map(show).join('') + failure + (history.length
    ? `<details class="model-history" ${foldAttrs('calls-' + run.id + '-' + (memberId || 'all'))}><summary>${esc(t('progress.diag'))} (${history.length})</summary>${history.map(show).join('')}</details>` : '');
}

function renderOutputTab(proj, activeRun) {
  const issue = ui.issueOverride?.runId === activeRun?.id ? ui.issueOverride?.issue : getRunIssue(proj, activeRun);
  const worktreeHtml = renderRunWorktree(proj, activeRun);
  const versionsHtml = renderVersionedDeliverables(proj.id, activeRun);
  const issueAuthor = issue?.targetId && ['review', 'node'].includes(issue.kind) ? proj.members.find(member => member.id === issue.targetId) : null;
  const activeProjIds = new Set((adapter.getState()?.projects || []).filter(p => !p.archived).map(p => p.id));
  const inbox = proj.archived ? [] : (proj.crossProjectInbox || []).filter(xm => !xm.fromProjectId || activeProjIds.has(xm.fromProjectId));
  const inboxHtml = inbox.map(xm => `
    <div class="cross-msg-banner">
      <div class="cross-msg-head">
        <span>↗ 收到跨项目消息 · 来源项目：${esc(xm.fromProjectName)}</span>
        ${adapter.demo ? '<span class="demo-pill">演示</span>' : ''}
      </div>
      <div>${esc(xm.content)}</div>
    </div>
  `).join('');

  let deliverableHtml = '';
  if (!activeRun) {
    deliverableHtml = `
      <section class="output-empty">
        <span class="status-pill neutral"><span>—</span><span>等待首次任务</span></span>
        <h2>在下方输入任务，开始第 1 轮交付</h2>
        <p>${adapter.demo ? '也可以在思维导图里体验演示接力。' : '在下方发送任务，运行结果会出现在这里。'}</p>
      </section>
    `;
  } else if (activeRun.status === 'running') {
    const shortTitle = extractPromptTitle(activeRun.prompt, `第 ${activeRun.round} 轮任务`);
    deliverableHtml = `
      <section class="deliverable-card">
        <header class="deliverable-head">
          <div class="deliverable-title-area">
            <div class="deliverable-badges">
              ${statusPillHtml('running', t('progress.working') + modeSuffix())}
              <span class="field-hint">第 ${activeRun.round} 轮 · ${esc(activeRun.elapsedLabel)}</span>
              ${formatDeadlineBadge(activeRun)}
            </div>
            <h2>${esc(shortTitle)}</h2>
          </div>
          <button type="button" class="btn sm" data-switch-tab="mindmap">去导图看谁在接手 →</button>
        </header>
        <div class="deliverable-body">
          ${modelSignals(proj, activeRun)}
          ${renderRunPromptBlock(activeRun, ui.collapsedRunPrompts)}
          ${versionsHtml}
        </div>
      </section>
    `;
  } else {
    const d = activeRun.deliverable;
    const isUnreviewed = activeRun.reviewStatus === 'unreviewed';
    const isAwaitingApproval = Boolean(activeRun.awaitingPlanApproval || activeRun.awaitingStaffingApproval);
    const isStopped = activeRun.status === 'stopped';
    const isFailed = !isAwaitingApproval && (isStopped || activeRun.status === 'paused' || activeRun.status === 'error');
    const toneCls = isAwaitingApproval ? 'tone-approval' : isFailed ? 'tone-error' : 'tone-success';
    const reviewPill = isAwaitingApproval
      ? `<span class="status-pill waiting"><span>⏳</span><span>${activeRun.awaitingPlanApproval ? '等待确认执行方案' : '等待确认增员申请'}</span></span>`
      : isStopped ? statusPillHtml('stopped', activeRun.pauseKind === 'DEADLINE' ? '已到截止时间' : '已停止')
      : isFailed
        ? statusPillHtml(activeRun.status, activeRun.reviewStatus === 'rejected' ? '审查要求返工' : activeRun.status === 'paused' ? '项目已暂停 · 待处理' : '运行失败')
        : isUnreviewed
          ? '<span class="status-pill waiting"><span>✓</span><span>执行完成 · 未独立审查</span></span>'
          : `<span class="status-pill success"><span>✓</span><span>${activeRun.checkMethod === 'self' ? '同一 AI 自检通过' : '审查通过 · 可交付'}</span></span>`;
    const hasReviewerMember = proj.members.some(m => m.baseRole === 'REVIEWER');
    const canSuggestAddReviewer = isUnreviewed && activeRun.status === 'completed' && !hasReviewerMember;
    const hasDeliverableBody = Boolean((d?.markdown || '').trim());
    const shortTitle = extractPromptTitle(d?.title || activeRun.prompt, `第 ${activeRun.round} 轮交付结果`);

    deliverableHtml = `
      <section class="deliverable-card ${toneCls}">
        <header class="deliverable-head">
          <div class="deliverable-title-area">
            <div class="deliverable-badges">
              ${reviewPill}
              ${activeRun.checkMethod ? `<span class="field-hint">${esc(t('composer.checkMode.' + activeRun.checkMethod))}</span>` : ''}
              <span class="field-hint">第 ${activeRun.round} 轮 · ${esc(activeRun.elapsedLabel)}</span>
              ${formatDeadlineBadge(activeRun)}
              ${activeRun.isDemo ? '<span class="demo-pill">演示成果</span>' : ''}
            </div>
            <h2>${esc(shortTitle)}</h2>
            ${d?.summary ? `<p class="deliverable-summary">${esc(d.summary)}</p>` : ''}
          </div>
          <div class="deliverable-actions">
            ${hasDeliverableBody ? copyIconBtnHtml('data-copy-deliverable="1"', '复制交付正文', '复制') : ''}
            <button type="button" class="btn sm" data-switch-tab="mindmap">查看导图</button>
            ${canSuggestAddReviewer ? '<button type="button" class="btn primary sm" data-open-add-member="REVIEWER">＋ 补充独立审查</button>' : ''}
          </div>
        </header>
        <div class="deliverable-body">
          ${modelSignals(proj, activeRun)}
          ${hasDeliverableBody
            ? `<div class="md-body">${renderMarkdown(d.markdown)}</div>`
            : `<p class="deliverable-hint-text">${isAwaitingApproval ? '方案已拟定并在上方展示，确认无误后点击「✓ 批准并开工」即可正式开始执行。' : activeRun.status === 'stopped' ? (activeRun.pauseKind === 'DEADLINE' ? esc(t('progress.deadlineStop')) : '本轮已停止，尚未生成最终交付正文。') : '本轮尚未生成最终交付正文。'}</p>`}
          ${renderRunPromptBlock(activeRun, ui.collapsedRunPrompts)}
          ${(d?.files || []).length ? `
            <div class="deliverable-files">
              <span style="font-size:12px;font-weight:700;color:var(--text-muted)">关联文件：</span>
              ${d.files.map(f => `<button type="button" class="file-pill" data-preview-demo-file="${esc(f.name)}"><span>📄</span><span>${esc(f.name)}</span><small>${esc(f.tag)} · ${esc(f.size)}</small></button>`).join('')}
            </div>
          ` : ''}
          ${!issue && !isAwaitingApproval && d?.reviewNotes && !(isUnreviewed && d.reviewNotes === '本轮未独立审查。') ? `<div class="review-strip"><div class="review-strip-body"><strong>审查说明：</strong><span>${esc(d.reviewNotes)}</span></div>${copyIconBtnHtml('data-copy-review-notes="1"', '复制审查说明')}</div>` : ''}
          ${versionsHtml}
        </div>
      </section>
    `;
  }

  const deadlineBannerHtml = activeRun && (activeRun.deadlineAlarm || activeRun.pauseKind === 'DEADLINE') ? `
    <div class="deadline-alarm-banner" role="status">
      <div class="deadline-alarm-copy">
        <strong>⏰ 截止时间已到</strong>
        <span>${esc(activeRun.status === 'stopped' ? t('progress.deadlineStop') : activeRun.deadlineAlarm?.message || '已到达本轮设定的截止时间，系统已安全暂停并保存可恢复检查点。')}</span>
      </div>
      ${!adapter.demo && activeRun.status === 'paused' ? `
        <div class="deadline-alarm-actions">
          <button type="button" class="btn primary xs" data-resume-real="${esc(activeRun.id)}">${esc(t('tele.resumeCheckpoint'))}</button>
          <button type="button" class="btn xs danger" data-stop-real="${esc(activeRun.id)}">⏹ 停止本轮</button>
        </div>
      ` : ''}
    </div>
  ` : '';

  const diffMap = { simple: '简单', moderate: '中等', complex: '复杂', large: '大型' };
  const assessment = activeRun?.difficultyAssessment;
  const restedNames = (assessment?.restedMemberIds || [])
    .map(mid => proj.members.find(m => m.id === mid)?.displayName)
    .filter(Boolean);
  const staffingCardHtml = activeRun && assessment ? `
    <section class="staffing-assessment-card ${activeRun.awaitingStaffingApproval ? 'is-pending' : ''}" role="region" aria-label="总负责人难度评估与编排">
      <div class="staffing-card-head">
        <div class="staffing-card-title">
          <span class="staffing-diff-pill diff-${esc(assessment.difficulty || 'moderate')}">难度：${esc(diffMap[assessment.difficulty] || assessment.difficulty || '中等')}</span>
          <strong>总负责人前置评估与动态编排</strong>
        </div>
        ${activeRun.awaitingStaffingApproval && !adapter.demo ? `
          <div class="staffing-card-actions">
            <button type="button" class="btn primary sm" data-decide-staffing="${esc(activeRun.id)}" data-approved="1">✓ 同意增员并开工</button>
            <button type="button" class="btn sm" data-decide-staffing="${esc(activeRun.id)}" data-approved="0">仅用现有成员开工</button>
          </div>
        ` : ''}
      </div>
      ${assessment.reason ? `<p class="staffing-card-reason">${esc(assessment.reason)}</p>` : ''}
      ${activeRun.staffingPoolIssue ? `
        <div class="staffing-pool-issue" role="alert">
          <span>${esc(activeRun.staffingPoolIssue)}</span>
          ${!adapter.demo ? `<button type="button" class="btn xs" data-open-staffing-pool="${esc(proj.id)}">${esc(t('staffingPool.adjust'))}</button>` : ''}
        </div>
      ` : ''}
      ${restedNames.length ? `<div class="staffing-meta-row"><span class="staffing-rested-tag">☾ 本轮暂休省额度</span><span>${esc(restedNames.join('、'))}（仅本轮不唤醒，不删除成员）</span></div>` : ''}
      ${(assessment.staffingRequests || []).length ? `
        <div class="staffing-req-list">
          <div class="staffing-req-heading">${activeRun.awaitingStaffingApproval ? (proj.staffingPool?.mode === 'pool' ? '申请新增以下临时 AI（仅从项目增援候选池挑选模型）：' : '申请新增以下临时 AI（按剩余额度与职位自动匹配模型）：') : activeRun.staffingDecision === 'applied' ? '本轮临时增员清单：' : '总负责人曾建议增员（已按现有成员继续）：'}</div>
          ${assessment.staffingRequests.map(req => `
            <div class="staffing-req-item">
              <strong>＋ ${esc(req.memberName)}</strong>
              <span class="staffing-req-fn">${esc(req.memberFunction)}</span>
              ${req.reason ? `<small class="staffing-req-why">理由：${esc(req.reason)}</small>` : ''}
            </div>
          `).join('')}
        </div>
      ` : ''}
    </section>
  ` : '';

  const memberNameById = id => proj.members.find(m => m.id === id)?.displayName || id;
  const planApprovalCardHtml = activeRun && activeRun.awaitingPlanApproval ? `
    <section class="plan-approval-card" role="region" aria-label="总负责人执行方案待批准">
      <div class="plan-approval-head">
        <div class="plan-approval-title">
          <span class="status-pill waiting"><span>📋</span><span>待你批准方案</span></span>
          <strong>总负责人拟定的执行方案</strong>
          <span class="field-hint">第 ${activeRun.round} 轮 · 确认后团队立即开工</span>
        </div>
        <div class="plan-approval-actions">
          ${copyIconBtnHtml('data-copy-plan="1"', '复制执行方案')}
          <button type="button" class="btn primary sm" data-inline-approve-plan="${esc(activeRun.id)}">✓ 批准并开工</button>
          <button type="button" class="btn xs danger" data-stop-real="${esc(activeRun.id)}">⏹ 停止</button>
        </div>
      </div>
      <div class="plan-approval-body">
        <div class="md-body">${renderMarkdown(activeRun.planPreview || '已完成初步规划，点击「✓ 批准并开工」后团队按以下分工启动执行。')}</div>
        ${(activeRun.taskPlan?.assignments || []).length ? `
          <div class="plan-section-box">
            <div class="plan-section-label">成员分工与负责范围</div>
            <div class="plan-assignments-list">
              ${activeRun.taskPlan.assignments.map(a => `
                <div class="plan-assign-item">
                  <strong>${esc(memberNameById(a.memberId))}</strong>
                  <span>${esc(a.scope || '')}</span>
                  ${(a.ownedPaths || []).length ? `<code>${esc(a.ownedPaths.join(', '))}</code>` : ''}
                </div>
              `).join('')}
            </div>
          </div>
        ` : ''}
        ${(activeRun.taskPlan?.acceptanceCriteria || []).length ? `
          <div class="plan-section-box">
            <div class="plan-section-label">验收标准</div>
            <ul class="plan-criteria-list">
              ${activeRun.taskPlan.acceptanceCriteria.map(c => `<li>${esc(c)}</li>`).join('')}
            </ul>
          </div>
        ` : ''}
      </div>
      <div class="plan-approval-foot">
        <input class="text-input" id="inlinePlanFeedback" maxlength="1000" placeholder="可选：补充要求或调整意见（留空则直接按上述方案开工）">
        <button type="button" class="btn primary sm" data-inline-approve-plan="${esc(activeRun.id)}">✓ 批准并开工</button>
      </div>
    </section>
  ` : '';

  return `
    <div class="output-scroll">
      ${deadlineBannerHtml}
      ${planApprovalCardHtml}
      ${staffingCardHtml}
      ${issue ? `<section class="run-issue-detail" id="run-issue-detail" tabindex="-1" aria-labelledby="run-issue-title">
        <div class="run-issue-head">
          <div>
            <h2 id="run-issue-title">${esc(issue.label)}</h2>
            <div class="field-hint">
              ${issueAuthor ? `${esc(issueAuthor.displayName)} · ` : ''}第 ${activeRun.round} 轮${activeRun.reviewStatus === 'rejected' ? ` · 已自动返工 ${activeRun.reworkRound ?? 0} / ${activeRun.maxReworkRounds === null ? '∞' : (activeRun.maxReworkRounds ?? 2)} 轮` : ''}
            </div>
          </div>
          <div class="run-issue-actions">
            ${copyIconBtnHtml('data-copy-issue="1"', '复制此条详情')}
            ${!adapter.demo && activeRun && activeRun.status !== 'running' ? `
              ${activeRun.reviewStatus === 'rejected' ? `
                <button type="button" class="btn primary sm" data-rework-run="${esc(activeRun.id)}" data-rework-rounds="1" title="保留前面已完成步骤，按审查意见直接返工并复审 1 轮">↻ 按审查意见再改 1 轮</button>
                <button type="button" class="btn sm" data-rework-run="${esc(activeRun.id)}" data-rework-rounds="unlimited" title="解除返工轮次上限，持续按审查意见返工直到审查通过或手动停止">∞ 持续改到通过</button>
              ` : ''}
              <button type="button" class="btn ghost sm" data-restart-run="${esc(activeRun.id)}" title="用同一句任务重新开始新一轮">↺ 重新开始</button>
            ` : ''}
          </div>
        </div>
        <div class="run-issue-note">${esc(formatRunIssueReason(issue.reason))}</div>
      </section>` : ''}
      <div class="output-inner">
        ${inboxHtml}
        ${worktreeHtml}
        ${deliverableHtml}
      </div>
    </div>
  `;
}

function renderEvidenceTab(proj, activeRun) {
  if (!activeRun) {
    return `<div class="output-scroll"><div class="output-inner"><div class="output-empty"><strong>暂无共享资料</strong><p>发送任务后，成员搜索、抓取或读取的资料会自动去重收录在这里。</p></div></div></div>`;
  }
  const ev = adapter.getRunEvidence(proj.id, activeRun.id);
  const items = ev?.items || [];
  const stats = ev?.stats || { total: 0, cacheHits: 0, estimatedSavedChars: 0 };
  const savedK = stats.estimatedSavedChars >= 1000
    ? `${(stats.estimatedSavedChars / 1000).toFixed(1)}K 字`
    : `${stats.estimatedSavedChars || 0} 字`;
  const memberName = id => proj.members.find(m => m.id === id)?.displayName || '';

  return `
    <div class="output-scroll">
      <div class="output-inner evidence-inner">
        <div class="evidence-topbar">
          <div class="evidence-stats">
            <strong>共享资料库</strong>
            <span class="wiz-count-pill">共 ${stats.total} 条</span>
            ${stats.cacheHits > 0 ? `<span class="evidence-stat-hit">跨成员复用 ${stats.cacheHits} 次 · 约省 ${esc(savedK)}</span>` : '<span class="field-hint">自动去重缓存</span>'}
          </div>
          <button type="button" class="btn xs" data-refresh-evidence="${esc(activeRun.id)}">刷新</button>
        </div>

        ${!ev ? `
          <div class="output-empty"><p>正在读取本轮共享资料…</p></div>
        ` : !items.length ? `
          <div class="output-empty">
            <strong>本轮暂无归档资料</strong>
            <p>运行公开资料调研、网页抓取或文件读取后，去重后的资料条目（#E1、#E2…）会汇总在这里供全员复用。</p>
          </div>
        ` : `
          <div class="evidence-list">
            ${items.map(item => {
              const kindLabel = EVIDENCE_KIND_LABEL[item.kind] || item.kind;
              const who = memberName(item.discoveredBy);
              const isExpanded = ui.expandedEvidenceIds.has(item.id);
              let hostLabel = '';
              if (item.sourceUrl) {
                try { hostLabel = new URL(item.sourceUrl).hostname; } catch { hostLabel = item.sourceUrl; }
              }
              return `
                <article class="evidence-card">
                  <div class="evidence-card-head">
                    <div class="evidence-card-title-row">
                      <span class="evidence-code-pill">${esc(item.code)}</span>
                      <span class="base-role-chip">${esc(kindLabel)}</span>
                      <strong class="evidence-title">${esc(item.title || item.sourceUrl || item.code)}</strong>
                    </div>
                    <div class="evidence-card-badges">
                      ${item.hitCount > 1 ? `<span class="evidence-reuse-pill">复用 ×${item.hitCount}</span>` : ''}
                      ${who ? `<span class="field-hint">${esc(who)}</span>` : ''}
                    </div>
                  </div>
                  ${item.summary ? `<p class="evidence-summary">${esc(item.summary)}</p>` : ''}
                  <div class="evidence-card-foot">
                    <div class="evidence-source-row">
                      ${item.sourceUrl ? `
                        <span class="evidence-host" title="${esc(item.sourceUrl)}">${esc(hostLabel)}</span>
                        <button type="button" class="btn ghost xs" data-copy-login-url="${esc(item.sourceUrl)}">复制链接</button>
                      ` : '<span class="field-hint">内部资料</span>'}
                    </div>
                    ${item.excerpt ? `<button type="button" class="btn ghost xs" data-toggle-evidence-excerpt="${esc(item.id)}">${isExpanded ? '收起原文' : '展开原文'}</button>` : ''}
                  </div>
                  ${isExpanded && item.excerpt ? `<pre class="evidence-excerpt">${esc(item.excerpt)}</pre>` : ''}
                </article>
              `;
            }).join('')}
          </div>
        `}
      </div>
    </div>
  `;
}

function renderCheckpointModalBody(proj, runId, chk, snapData) {
  if (!chk) {
    return `<div class="preview-box" style="padding:18px;text-align:center"><span class="field-hint">${esc(t('modal.checkpoint.loading'))}</span></div>`;
  }
  const memberName = id => proj?.members.find(m => m.id === id)?.displayName || id?.slice(0, 6) || '';
  const stages = chk.stages || [];
  const savedLabel = chk.savedAt ? formatClock(chk.savedAt) : t('modal.checkpoint.notSaved');
  const statusKey = { COMPLETED: 'completed', APPROVED: 'completed', REJECTED: 'error', RUNNING: 'running', PAUSED: 'paused', INTERRUPTED: 'paused', STOPPED: 'stopped', FAILED: 'error' }[chk.runState] || 'idle';
  const statusLabel = getStatusLabel(statusKey);
  const snapshots = snapData?.snapshots || (proj?.stepSnapshots || []).filter(s => s.runId === runId);
  const newest = snapshots.find(s => !s.reverted);
  const revertibleCount = newest?.canRevert ? snapshots.filter(s => s.canRevert).length : 0;
  const warnings = proj?.runs.find(run => run.id === runId)?.snapshotWarnings ?? [];
  const isRunning = chk.runState === 'RUNNING';
  const listSep = getLocale() === 'en' ? ', ' : '、';

  return `
    <div class="chk-summary-strip">
      <span>${esc(t('modal.checkpoint.currentStatus'))}<strong>${esc(statusLabel)}</strong></span>
      <span>${esc(t('modal.checkpoint.lastSaved'))}<strong>${esc(savedLabel)}</strong></span>
      ${chk.phase ? `<span>${esc(t('modal.checkpoint.phase'))}<code>${esc(chk.phase)}</code></span>` : ''}
    </div>

    <div class="chk-stage-list">
      ${stages.map(st => {
        const meta = STAGE_STATUS_META[st.status] || STAGE_STATUS_META.pending;
        const stageStatusText = getStageStatusLabel(st.status || 'pending');
        const label = getStageLabel(st.key);
        const workers = (st.areas || []).flatMap(a => a.workers || []);
        return `
          <div class="chk-stage-row">
            <div class="chk-stage-main">
              <span class="status-pill ${meta.tone}"><span>${meta.icon}</span><span>${esc(stageStatusText)}</span></span>
              <strong>${esc(label)}</strong>
            </div>
            ${workers.length ? `
              <div class="chk-stage-sub">
                ${workers.map(w => {
                  const wSt = st.key === 'exchange' ? w.exchangeStatus : w.status;
                  const wm = STAGE_STATUS_META[wSt] || STAGE_STATUS_META.pending;
                  return `<span class="chk-worker-chip">${wm.icon} ${esc(memberName(w.memberId))}</span>`;
                }).join('')}
              </div>
            ` : ''}
          </div>
        `;
      }).join('')}
    </div>

    ${warnings.map(warning => `<p class="field-hint" role="status">${esc(warning)}</p>`).join('')}
    ${snapshots.length ? `
      <div class="chk-plan-box">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px">
          <strong>${esc(t('modal.checkpoint.snapshotsHeading', { revertible: revertibleCount, total: snapshots.length }))}</strong>
          ${!isRunning && revertibleCount > 0 ? `<button type="button" class="btn xs" data-revert-step="${esc(runId)}">${esc(t('btn.rollbackLast'))}</button>` : ''}
        </div>
        <div class="chk-snap-list">
          ${snapshots.slice(0, 8).map(s => `
            <div class="chk-snap-row">
              <div style="min-width:0;flex:1">
                <span class="chk-snap-title">#${s.stepSeq} ${esc(s.memberName)} · ${esc(s.label)}</span>
                <span class="field-hint">${esc(t('modal.checkpoint.filesChanged', { count: s.changedFiles.length, files: s.changedFiles.slice(0, 3).map(f => f.path).join(listSep), more: s.changedFiles.length > 3 ? '…' : '' }))}</span>
                ${s.coverageNote ? `<span class="field-hint">${esc(s.coverageNote)}</span>` : ''}
              </div>
              ${s.reverted
                ? `<span class="base-role-chip">${esc(t('modal.checkpoint.reverted'))}</span>`
                : !s.canRevert ? `<span class="field-hint">${esc(t('modal.checkpoint.viewOnly'))}</span>`
                  : !isRunning && s.id === newest?.id ? `<button type="button" class="btn ghost xs" data-revert-step="${esc(runId)}" data-snapshot-id="${esc(s.id)}">${esc(t('btn.rollbackStep'))}</button>`
                    : `<span class="field-hint">${esc(isRunning ? t('modal.checkpoint.pauseToRollback') : t('modal.checkpoint.rollbackLaterFirst'))}</span>`}
            </div>
          `).join('')}
        </div>
      </div>
    ` : ''}

    ${chk.taskPlan ? `
      <div class="chk-plan-box">
        <strong>${esc(t('modal.checkpoint.taskPlanHeading'))}</strong>
        ${chk.taskPlan.summary ? `<p>${esc(chk.taskPlan.summary)}</p>` : ''}
        ${chk.taskPlan.acceptanceCriteria?.length ? `
          <ul class="drawer-assignment-list">
            ${chk.taskPlan.acceptanceCriteria.map(c => `<li>${esc(c)}</li>`).join('')}
          </ul>
        ` : ''}
      </div>
    ` : ''}

    <div class="modal-actions">
      <button type="button" class="btn ghost sm" data-close-modal="1">${esc(t('btn.close'))}</button>
      ${!isRunning && revertibleCount > 0 ? `<button type="button" class="btn sm" data-revert-step="${esc(runId)}">${esc(t('btn.rollbackLast'))}</button>` : ''}
      ${chk.canResume ? `<button type="button" class="btn primary sm" data-resume-from-modal="${esc(runId)}">${esc(t('tele.resumeCheckpoint'))}</button>` : ''}
    </div>
  `;
}

async function openCheckpointModal(projectId, runId) {
  const proj = adapter.getProject(projectId);
  const cached = adapter.getRunCheckpoint(projectId, runId);
  const cachedSnaps = adapter.getRunSnapshots(projectId, runId);
  openModal(t('modal.checkpoint.title'), renderCheckpointModalBody(proj, runId, cached, cachedSnaps));
  try {
    const [fresh, freshSnaps] = await Promise.all([
      adapter.fetchRunCheckpoint(projectId, runId),
      adapter.fetchRunSnapshots(projectId, runId).catch(() => null),
    ]);
    if ($('#dialog')?.open) {
      openModal(t('modal.checkpoint.title'), renderCheckpointModalBody(adapter.getProject(projectId), runId, fresh, freshSnaps));
    }
  } catch (err) {
    notify(err?.message || t('modal.checkpoint.loadFailed'));
  }
}

function shortFolderName(dir) {
  const cleaned = String(dir || '').trim().replace(/[\\/]+$/, '');
  if (!cleaned) return '';
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts.at(-1) || cleaned;
}

function openWorkspaceModal(projectId) {
  const proj = adapter.getProject(projectId);
  if (!proj) return;
  openModal(t('modal.workspace.title'), `
    <form id="workspace-dir-form" data-project-id="${esc(proj.id)}">
      <div class="field-group">
        <label for="wsDirInput">${esc(t('modal.workspace.label'))}</label>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <input class="text-input" id="wsDirInput" style="flex:1;min-width:220px" maxlength="400" placeholder="${esc(t('modal.workspace.placeholder'))}" value="${esc(proj.workspaceDir || '')}">
          ${adapter.demo ? '' : `<button type="button" class="btn sm" data-pick-ws-input="wsDirInput">${esc(t('modal.workspace.browse'))}</button><button type="button" class="btn ghost sm" data-toggle-ws-browser="wsDirInput" title="${esc(t('modal.workspace.dirListTip'))}">${esc(t('modal.workspace.dirList'))}</button>`}
        </div>
        ${adapter.demo ? '' : '<div class="ws-inline-browser" id="ws-browser-wsDirInput" hidden></div>'}
        <span class="field-hint">${esc(t('modal.workspace.hint'))}</span>
      </div>
      <div class="modal-actions">
        ${proj.workspaceDir ? `<button type="button" class="btn ghost sm" data-clear-workspace="${esc(proj.id)}" style="margin-right:auto">${esc(t('modal.workspace.unbind'))}</button>` : ''}
        <button type="button" class="btn ghost sm" data-close-modal="1">${esc(t('btn.cancel'))}</button>
        <button type="submit" class="btn primary sm">${esc(t('modal.workspace.save'))}</button>
      </div>
    </form>
  `);
}

async function loadInlineFolderBrowser(inputId, targetDir) {
  const host = $('#ws-browser-' + inputId);
  if (!host) return;
  host.hidden = false;
  host.dataset.inputId = inputId;
  host.innerHTML = `<div class="ws-browser-loading">${esc(t('modal.workspace.dirLoading'))}</div>`;
  try {
    const res = await adapter.browseWorkspaceFolders(targetDir || undefined);
    const cur = res?.currentPath || '';
    const parent = res?.parentPath || '';
    const shortcuts = res?.shortcuts || [];
    const entries = res?.entries || [];
    host.dataset.currentPath = cur;
    host.innerHTML = `
      <div class="ws-browser-shortcuts">
        ${shortcuts.map(s => `<button type="button" class="ws-browser-chip" data-ws-browse-go="${esc(s.path)}" data-ws-browse-target="${esc(inputId)}">${esc(s.kind ? t(`modal.workspace.shortcut.${s.kind}`) : s.label)}</button>`).join('')}
      </div>
      <div class="ws-browser-bar">
        <button type="button" class="btn ghost xs" data-ws-browse-go="${esc(parent || '__DRIVES__')}" data-ws-browse-target="${esc(inputId)}" ${parent ? '' : 'disabled'}>${esc(t('btn.parentFolder'))}</button>
        <span class="ws-browser-path" title="${esc(cur || t('modal.workspace.localDrives'))}">${esc(cur || t('modal.workspace.selectDrive'))}</span>
        ${cur ? `<button type="button" class="btn ghost xs" data-ws-browse-mkdir-toggle="${esc(inputId)}">${esc(t('btn.newFolder'))}</button>` : ''}
        ${cur ? `<button type="button" class="btn primary xs" data-ws-browse-select="${esc(cur)}" data-ws-browse-target="${esc(inputId)}">${esc(t('btn.selectFolder'))}</button>` : ''}
      </div>
      <div class="ws-browser-mkdir-row" id="ws-mkdir-row-${esc(inputId)}" hidden>
        <input type="text" class="text-input" id="ws-mkdir-input-${esc(inputId)}" placeholder="${esc(t('modal.workspace.newFolderPlaceholder'))}" maxlength="80">
        <button type="button" class="btn primary xs" data-ws-browse-mkdir-confirm="${esc(inputId)}">${esc(t('btn.create'))}</button>
        <button type="button" class="btn ghost xs" data-ws-browse-mkdir-toggle="${esc(inputId)}">${esc(t('btn.cancel'))}</button>
      </div>
      <div class="ws-browser-list">
        ${entries.length ? entries.map(e => `
          <div class="ws-browser-item">
            <button type="button" class="ws-browser-enter" data-ws-browse-go="${esc(e.path)}" data-ws-browse-target="${esc(inputId)}">
              <span class="ws-browser-ico">${e.kind === 'drive' ? '💽' : '📁'}</span>
              <span class="ws-browser-name">${esc(e.kind === 'drive' ? t('modal.workspace.driveName', { drive: e.path.slice(0, 2) }) : e.name)}</span>
            </button>
            ${e.kind === 'dir' ? `<button type="button" class="btn ghost xs ws-browser-pick" data-ws-browse-select="${esc(e.path)}" data-ws-browse-target="${esc(inputId)}">${esc(t('btn.select'))}</button>` : ''}
          </div>
        `).join('') : `<div class="ws-browser-empty">${esc(t('modal.workspace.dirEmpty'))}</div>`}
      </div>
    `;
  } catch (err) {
    host.innerHTML = `<div class="ws-browser-empty">${esc(localizedResponseMessage(err?.message, 'modal.workspace.dirErrorFallback'))}</div>`;
  }
}

function openProjectRulesModal(projectId) {
  const proj = adapter.getProject(projectId);
  if (!proj) return;
  const prof = proj.projectProfile;
  const rules = proj.projectRules || [];
  openModal(t('modal.rules.title'), `
    ${prof?.summaryText ? `
      <div class="chk-plan-box" style="margin-bottom:12px">
        <strong>${esc(t('modal.rules.profileHeading'))}</strong>
        <pre style="white-space:pre-wrap;font-size:12px;margin:6px 0 0;color:var(--text-secondary)">${esc(prof.summaryText)}</pre>
      </div>
    ` : `<p class="field-hint" style="margin-bottom:10px">${esc(t('modal.rules.profileEmpty'))}</p>`}
    <div class="field-group">
      <label>${esc(t('modal.rules.listLabel', { count: rules.length }))}</label>
      ${rules.length ? `
        <div class="chk-snap-list" style="margin-bottom:10px">
          ${rules.map(r => `
            <div class="chk-snap-row">
              <span style="font-size:12.5px;flex:1">${esc(r.text)}</span>
              <button type="button" class="btn ghost xs" data-delete-rule="${esc(r.id)}" data-project-id="${esc(proj.id)}">${esc(t('btn.delete'))}</button>
            </div>
          `).join('')}
        </div>
      ` : `<p class="field-hint" style="margin-bottom:10px">${esc(t('modal.rules.emptyHint'))}</p>`}
      <form id="add-project-rule-form" data-project-id="${esc(proj.id)}" style="display:flex;gap:8px;align-items:center">
        <input class="text-input" id="newProjectRuleInput" style="flex:1" maxlength="600" placeholder="${esc(t('modal.rules.inputPlaceholder'))}">
        <button type="submit" class="btn primary sm">${esc(t('modal.rules.add'))}</button>
      </form>
    </div>
    <div class="modal-actions">
      <button type="button" class="btn ghost sm" data-close-modal="1">${esc(t('btn.done'))}</button>
    </div>
  `);
}

const WEEKDAY_OPTIONS = [
  { id: 1, short: '一', label: '周一' },
  { id: 2, short: '二', label: '周二' },
  { id: 3, short: '三', label: '周三' },
  { id: 4, short: '四', label: '周四' },
  { id: 5, short: '五', label: '周五' },
  { id: 6, short: '六', label: '周六' },
  { id: 0, short: '日', label: '周日' },
];

const COMMON_TIMEZONES = [
  'Asia/Shanghai',
  'Asia/Hong_Kong',
  'Asia/Tokyo',
  'Asia/Singapore',
  'America/New_York',
  'America/Los_Angeles',
  'Europe/London',
  'UTC',
];

function localTimezoneName() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
  } catch {
    return 'Asia/Shanghai';
  }
}

function localDateInputValue(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function localTimeInputValue(d = new Date()) {
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function scheduleWallTime(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date);
  const { year, month, day, hour, minute } = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${year}-${month}-${day}T${hour}:${minute}`;
}

function resolveOnceScheduleAt(date, time, timezone) {
  const requested = `${date}T${time}`;
  const target = Date.parse(requested + 'Z');
  if (!Number.isFinite(target)) return null;
  let candidate = target;
  for (let attempt = 0; attempt < 4; attempt++) {
    const local = scheduleWallTime(new Date(candidate), timezone);
    if (local === requested) return new Date(candidate).toISOString();
    candidate += target - Date.parse(local + 'Z');
  }
  return null;
}

function createScheduleDraft(projectId, item = null) {
  const defaultTz = localTimezoneName();
  if (!item) {
    const soon = new Date(Date.now() + 10 * 60_000);
    return {
      projectId,
      editingId: null,
      name: '',
      action: 'start',
      scheduleType: 'daily',
      timeHhmm: localTimeInputValue(soon),
      onceDate: '',
      weekdays: [1, 2, 3, 4, 5],
      timezone: defaultTz,
      prompt: '',
      permissionLevel: 'read_only',
      budgetTier: 'standard',
      maxReworkRounds: '2',
      deadlineMinutes: '',
      enabled: true,
      error: '',
      feedback: '',
      confirmDeleteId: null,
      loading: false,
      saving: false,
    };
  }
  let onceDate = '';
  const timeHhmm = item.timeHhmm || '09:00';
  if (item.scheduleType === 'once' && item.onceAt) {
    const parsed = new Date(item.onceAt);
    if (!Number.isNaN(parsed.getTime())) {
      onceDate = scheduleWallTime(parsed, item.timezone || defaultTz).slice(0, 10);
    }
  }
  const opts = item.options || {};
  const maxRework = opts.maxReworkRounds === null ? 'unlimited' : String(opts.maxReworkRounds ?? 2);
  return {
    projectId,
    editingId: item.id,
    name: item.name || '',
    action: item.action === 'stop' ? 'stop' : 'start',
    scheduleType: ['once', 'daily', 'weekly'].includes(item.scheduleType) ? item.scheduleType : 'daily',
    timeHhmm,
    onceDate,
    weekdays: Array.isArray(item.weekdays) && item.weekdays.length ? [...item.weekdays] : [1, 2, 3, 4, 5],
    timezone: item.timezone || defaultTz,
    prompt: item.prompt || '',
    permissionLevel: opts.permissionLevel || 'read_only',
    budgetTier: opts.budgetTier || 'standard',
    maxReworkRounds: maxRework,
    deadlineMinutes: opts.deadlineMinutes != null && Number(opts.deadlineMinutes) > 0 ? String(opts.deadlineMinutes) : '',
    enabled: item.enabled !== false,
    error: '',
    feedback: '',
    confirmDeleteId: null,
    loading: false,
    saving: false,
  };
}

function formatScheduleFreq(item) {
  const time = item.timeHhmm || '09:00';
  if (item.scheduleType === 'once') {
    const dt = item.onceAt ? formatDeadlineTime(item.onceAt) : t('modal.sched.freqToday', { time });
    return t('modal.sched.freqOnceLabel', { dt });
  }
  if (item.scheduleType === 'weekly') {
    const sep = getLocale() === 'en' ? ', ' : '、';
    const days = WEEKDAY_OPTIONS.filter(w => (item.weekdays || []).includes(w.id)).map(w => t(`weekday.short.${w.id}`)).join(sep);
    return t('modal.sched.freqWeeklyLabel', { days: days || t('modal.sched.freqNoneSelected'), time });
  }
  return t('modal.sched.freqDailyLabel', { time });
}

function renderSchedulesModalBody(proj, draft) {
  const list = adapter.getProjectSchedules(proj.id) || [];
  const enabledCount = list.filter(s => s.enabled).length;
  const tzOptions = [...new Set([draft.timezone, localTimezoneName(), ...COMMON_TIMEZONES].filter(Boolean))];
  const isEditing = Boolean(draft.editingId);
  return `
    <div class="sched-modal-wrap">
      ${draft.error ? `<div class="sched-banner error" role="alert">${esc(draft.error)}</div>` : ''}
      ${draft.feedback ? `<div class="sched-banner success" role="status">${esc(draft.feedback)}</div>` : ''}

      <form id="schedule-rule-form" class="sched-form" data-project-id="${esc(proj.id)}">
        <div class="sched-form-head">
          <strong>${esc(isEditing ? t('modal.sched.editTitle') : t('modal.sched.newTitle'))}</strong>
          ${isEditing ? `<button type="button" class="btn ghost xs" data-sched-cancel-edit="1">${esc(t('btn.cancelEdit'))}</button>` : `<span class="field-hint">${esc(t('modal.sched.hint'))}</span>`}
        </div>

        <div class="sched-grid-2">
          <label class="input-label">${esc(t('modal.sched.action'))}
            <select class="select-input" id="schedAction" name="action">
              <option value="start" ${draft.action === 'start' ? 'selected' : ''}>${esc(t('modal.sched.actionStart'))}</option>
              <option value="stop" ${draft.action === 'stop' ? 'selected' : ''}>${esc(t('modal.sched.actionStop'))}</option>
            </select>
          </label>
          <label class="input-label">${esc(t('modal.sched.freq'))}
            <select class="select-input" id="schedType" name="scheduleType">
              <option value="once" ${draft.scheduleType === 'once' ? 'selected' : ''}>${esc(t('modal.sched.freqOnce'))}</option>
              <option value="daily" ${draft.scheduleType === 'daily' ? 'selected' : ''}>${esc(t('modal.sched.freqDaily'))}</option>
              <option value="weekly" ${draft.scheduleType === 'weekly' ? 'selected' : ''}>${esc(t('modal.sched.freqWeekly'))}</option>
            </select>
          </label>
        </div>

        <div class="sched-grid-2">
          <label class="input-label">${esc(t('modal.sched.nameOptional'))}
            <input class="text-input" id="schedName" name="name" maxlength="60" placeholder="${esc(draft.action === 'stop' ? t('modal.sched.namePlaceholderStop') : t('modal.sched.namePlaceholderStart'))}" value="${esc(draft.name)}">
          </label>
          <label class="input-label">${esc(t('modal.sched.timezone'))}
            <input class="text-input" id="schedTimezone" name="timezone" list="schedTimezoneList" maxlength="64" value="${esc(draft.timezone)}" placeholder="Asia/Shanghai">
            <datalist id="schedTimezoneList">
              ${tzOptions.map(tz => `<option value="${esc(tz)}"></option>`).join('')}
            </datalist>
          </label>
        </div>

        <div class="sched-time-row">
          ${draft.scheduleType === 'once' ? `
            <label class="input-label">${esc(t('modal.sched.dateOptional'))}
              <input type="date" class="text-input" id="schedOnceDate" name="onceDate" value="${esc(draft.onceDate)}">
            </label>
          ` : ''}
          <label class="input-label">${esc(t('modal.sched.triggerTime'))}
            <input type="time" class="text-input" id="schedTimeHhmm" name="timeHhmm" value="${esc(draft.timeHhmm)}" required>
          </label>
        </div>

        ${draft.scheduleType === 'weekly' ? `
          <div class="field-group">
            <span class="input-label">${esc(t('modal.sched.repeatWeekdays'))}</span>
            <div class="sched-weekdays" role="group" aria-label="${esc(t('modal.sched.weekdaysAria'))}">
              ${WEEKDAY_OPTIONS.map(w => {
                const active = draft.weekdays.includes(w.id);
                return `<button type="button" class="sched-day-btn ${active ? 'active' : ''}" data-sched-weekday="${w.id}" aria-pressed="${active}">${esc(t(`weekday.label.${w.id}`))}</button>`;
              }).join('')}
            </div>
          </div>
        ` : ''}

        ${draft.action === 'start' ? `
          <label class="input-label">${esc(t('modal.sched.taskPrompt'))}
            <textarea class="textarea-input" id="schedPrompt" name="prompt" rows="2" maxlength="4000" placeholder="${esc(t('modal.sched.taskPromptPlaceholder'))}">${esc(draft.prompt)}</textarea>
          </label>
          <div class="sched-opts-grid">
            <label class="input-label">${esc(t('modal.sched.permTier'))}
              <select class="select-input" id="schedPermission" name="permissionLevel">
                ${PERMISSION_OPTIONS.map(p => `<option value="${esc(p.id)}" ${p.id === draft.permissionLevel ? 'selected' : ''}>${esc(getPermissionMeta(p.id).label)}</option>`).join('')}
              </select>
            </label>
            <label class="input-label">${esc(t('modal.sched.budgetTier'))}
              <select class="select-input" id="schedBudget" name="budgetTier">
                <option value="lean" ${draft.budgetTier === 'lean' ? 'selected' : ''}>${esc(t('modal.sched.budgetLean'))}</option>
                <option value="standard" ${draft.budgetTier === 'standard' ? 'selected' : ''}>${esc(t('modal.sched.budgetStandard'))}</option>
                <option value="deep" ${draft.budgetTier === 'deep' ? 'selected' : ''}>${esc(t('modal.sched.budgetDeep'))}</option>
              </select>
            </label>
            <label class="input-label">${esc(t('modal.sched.autoRework'))}
              <select class="select-input" id="schedRework" name="maxReworkRounds">
                <option value="0" ${draft.maxReworkRounds === '0' ? 'selected' : ''}>${esc(t('modal.sched.reworkOff'))}</option>
                <option value="1" ${draft.maxReworkRounds === '1' ? 'selected' : ''}>${esc(t('modal.sched.reworkRounds', { n: 1 }))}</option>
                <option value="2" ${draft.maxReworkRounds === '2' ? 'selected' : ''}>${esc(t('modal.sched.reworkRounds', { n: 2 }))}</option>
                <option value="5" ${draft.maxReworkRounds === '5' ? 'selected' : ''}>${esc(t('modal.sched.reworkRounds', { n: 5 }))}</option>
                <option value="unlimited" ${draft.maxReworkRounds === 'unlimited' ? 'selected' : ''}>${esc(t('modal.sched.reworkUnlimited'))}</option>
              </select>
            </label>
            <label class="input-label">${esc(t('modal.sched.deadlineOptional'))}
              <input type="number" class="text-input" id="schedDeadlineMin" name="deadlineMinutes" min="1" max="1440" step="1" placeholder="${esc(t('modal.sched.unlimited'))}" value="${esc(draft.deadlineMinutes)}">
            </label>
          </div>
        ` : `<p class="field-hint">${esc(t('modal.sched.stopHint'))}</p>`}

        <div class="sched-form-foot">
          <label class="subagent-toggle">
            <input type="checkbox" id="schedEnabled" ${draft.enabled ? 'checked' : ''}>
            <span>${esc(t('modal.sched.enableNow'))}</span>
          </label>
          <div style="display:flex;gap:8px">
            ${isEditing ? `<button type="button" class="btn sm" data-sched-cancel-edit="1">${esc(t('btn.cancel'))}</button>` : ''}
            <button type="submit" class="btn primary sm" ${draft.saving ? 'disabled' : ''}>${draft.saving ? t('btn.saving') : isEditing ? t('btn.saveChanges') : t('btn.createSchedule')}</button>
          </div>
        </div>
      </form>

      <div class="sched-list-section">
        <div class="sched-list-head">
          <strong>${esc(t('modal.sched.listHeading', { enabled: enabledCount, total: list.length }))}</strong>
          ${draft.loading ? `<span class="field-hint">${esc(t('modal.sched.loading'))}</span>` : ''}
        </div>
        ${list.length ? `
          <div class="sched-list">
            ${list.map(item => {
              const confirming = draft.confirmDeleteId === item.id;
              const optDeadline = item.options?.deadlineMinutes;
              return `
                <article class="sched-item ${item.enabled ? '' : 'disabled'}">
                  <div class="sched-item-main">
                    <div class="sched-item-title-row">
                      <span class="sched-action-tag ${item.action === 'stop' ? 'stop' : 'start'}">${esc(item.action === 'stop' ? t('modal.sched.tagStop') : t('modal.sched.tagStart'))}</span>
                      <strong>${esc(item.name || formatScheduleFreq(item))}</strong>
                      <span class="status-pill ${item.enabled ? 'success' : 'neutral'}" style="padding:1px 6px;font-size:10.5px">${esc(item.enabled ? t('modal.sched.enabled') : t('modal.sched.disabled'))}</span>
                    </div>
                    <div class="sched-item-meta">
                      <span>${esc(formatScheduleFreq(item))}</span>
                      <span>· ${esc(item.timezone)}</span>
                      ${optDeadline ? `<span>${esc(t('modal.sched.deadlineLimit', { min: optDeadline }))}</span>` : ''}
                      ${item.nextFireAt && item.enabled ? `<span>${esc(t('modal.sched.nextFire', { time: formatDeadlineTime(item.nextFireAt) }))}</span>` : ''}
                      ${item.lastFiredAt ? `<span>${esc(t('modal.sched.lastFire', { time: formatDeadlineTime(item.lastFiredAt) }))}</span>` : ''}
                    </div>
                    ${item.action === 'start' && item.prompt ? `<div class="sched-item-prompt">${esc(item.prompt)}</div>` : ''}
                  </div>
                  <div class="sched-item-actions">
                    ${confirming ? `
                      <span class="sched-confirm-copy">${esc(t('modal.sched.confirmDelete'))}</span>
                      <button type="button" class="btn danger xs" data-sched-confirm-delete="${esc(item.id)}">${esc(t('btn.confirm'))}</button>
                      <button type="button" class="btn ghost xs" data-sched-cancel-delete="1">${esc(t('btn.cancel'))}</button>
                    ` : `
                      <button type="button" class="btn xs" data-sched-toggle="${esc(item.id)}">${item.enabled ? t('btn.disable') : t('btn.enable')}</button>
                      <button type="button" class="btn xs" data-sched-edit="${esc(item.id)}">${esc(t('btn.edit'))}</button>
                      <button type="button" class="btn xs" data-sched-trigger="${esc(item.id)}" title="${esc(t('btn.runNowTip'))}">${esc(t('btn.runNow'))}</button>
                      <button type="button" class="btn ghost xs danger-text" data-sched-ask-delete="${esc(item.id)}">${esc(t('btn.delete'))}</button>
                    `}
                  </div>
                </article>
              `;
            }).join('')}
          </div>
        ` : `<div class="preview-box"><span class="field-hint">${esc(t('modal.sched.empty'))}</span></div>`}
      </div>

      <div class="modal-actions">
        <button type="button" class="btn ghost sm" data-close-modal="1">${esc(t('btn.close'))}</button>
      </div>
    </div>
  `;
}

function renderSchedulesModal() {
  const draft = ui.scheduleModal;
  if (!draft) return;
  const proj = adapter.getProject(draft.projectId);
  if (!proj) return;
  openModal(t('modal.schedules.title', { project: esc(proj.name) }), renderSchedulesModalBody(proj, draft));
}

function openSchedulesModal(projectId, opts = {}) {
  const proj = adapter.getProject(projectId);
  if (!proj) return;
  if (!ui.scheduleModal || ui.scheduleModal.projectId !== projectId || opts.reset) {
    ui.scheduleModal = createScheduleDraft(projectId);
  }
  if (opts.feedback) ui.scheduleModal.feedback = opts.feedback;
  if (opts.error) ui.scheduleModal.error = opts.error;
  if (!adapter.demo && opts.fetch !== false) {
    ui.scheduleModal.loading = true;
    renderSchedulesModal();
    void adapter.fetchProjectSchedules(projectId).then(() => {
      if (ui.scheduleModal?.projectId === projectId) {
        ui.scheduleModal.loading = false;
        renderSchedulesModal();
      }
      render();
    }).catch(err => {
      if (ui.scheduleModal?.projectId === projectId) {
        ui.scheduleModal.loading = false;
        ui.scheduleModal.error = err?.message || t('modal.sched.loadFailed');
        renderSchedulesModal();
      }
    });
    return;
  }
  renderSchedulesModal();
}

function openPlanApprovalModal(projectId, runId) {
  const proj = adapter.getProject(projectId);
  const run = proj?.runs.find(r => r.id === runId);
  if (!proj || !run) return;
  openModal(t('modal.planApproval.title'), `
    <div class="chk-plan-box" style="margin-bottom:12px">
      <strong>${esc(t('modal.planApproval.heading'))}</strong>
      <div class="md-body" style="margin-top:6px;max-height:260px;overflow:auto">${renderMarkdown(run.planPreview || t('modal.planApproval.fallback'))}</div>
    </div>
    <form id="approve-plan-form" data-project-id="${esc(proj.id)}" data-run-id="${esc(run.id)}">
      <div class="field-group">
        <label for="approvePlanFeedback">${esc(t('modal.planApproval.feedbackLabel'))}</label>
        <input class="text-input" id="approvePlanFeedback" maxlength="1000" placeholder="${esc(t('modal.planApproval.feedbackPlaceholder'))}">
      </div>
      <div class="modal-actions">
        <button type="button" class="btn ghost sm" data-close-modal="1">${esc(t('modal.planApproval.defer'))}</button>
        <button type="submit" class="btn primary sm">${esc(t('modal.planApproval.approve'))}</button>
      </div>
    </form>
  `);
}

function openDraftBriefModal(projectId, res) {
  const questions = res.openQuestions || [];
  openModal(t('modal.draftBrief.title'), `
    <p class="field-hint" style="margin-bottom:8px">${esc(res.usedModel ? t('modal.draftBrief.hintModel') : t('modal.draftBrief.hintTemplate'))}</p>
    ${questions.length ? `
      <div class="chk-plan-box" style="margin-bottom:10px">
        <strong>${esc(t('modal.draftBrief.questionsHeading'))}</strong>
        <ul class="drawer-assignment-list">${questions.map(q => `<li>${esc(q)}</li>`).join('')}</ul>
      </div>
    ` : ''}
    <textarea class="text-input" id="draftBriefTextarea" rows="10" style="width:100%;font-family:inherit;line-height:1.55">${esc(res.brief || '')}</textarea>
    <div class="modal-actions">
      <button type="button" class="btn ghost sm" data-close-modal="1">${esc(t('btn.cancel'))}</button>
      <button type="button" class="btn sm" data-apply-draft-brief="${esc(projectId)}">${esc(t('modal.draftBrief.fillInput'))}</button>
      <button type="button" class="btn primary sm" data-send-draft-brief="${esc(projectId)}">${esc(t('modal.draftBrief.sendNow'))}</button>
    </div>
  `);
}

function renderRunMeter(usage) {
  const en = getLocale() === 'en';
  if (!usage) return '<small>' + (en ? 'No linked calls yet.' : '暂无可关联到任务的调用记录。') + '</small>';
  const number = n => n == null ? '—' : n.toLocaleString(en ? 'en-US' : 'zh-CN');
  const row = (name, value) => {
    const usd = value.estimatedUsd == null ? '—' : '$' + value.estimatedUsd.toFixed(6);
    const info = [
      number(value.calls) + (en ? ' calls' : ' 次调用'),
      value.running && number(value.running) + (en ? ' running' : ' 进行中'),
      value.failed && number(value.failed) + (en ? ' failed' : ' 失败'),
      value.retries && number(value.retries) + (en ? ' retries' : ' 次重试'),
      value.unmeteredAttempts && number(value.unmeteredAttempts) + (en ? ' incomplete' : ' 次用量不全'),
    ].filter(Boolean).join(' · ');
    return `<section><b>${esc(name)}</b><small>${esc(info)}</small>
      ${number(value.input)} / ${number(value.output)} / ${number(value.cached)} · ${usd}</section>`;
  };
  return `<div class="run-meter">
    <small>${en ? 'Reported input / output / cached tokens · estimated USD. Missing values excluded. Negotiation and retries can overlap.' : '已上报的输入 / 输出 / 缓存 Token · 估算美元。缺失值不计，协商与重试可能重叠。'}</small>
    ${row(en ? 'Linked calls' : '本轮已关联调用', usage.total)}
    ${usage.negotiation.calls ? row(en ? 'Negotiation' : '其中 · 协商', usage.negotiation) : ''}
    ${usage.retry.calls ? row(en ? 'Retries' : '其中 · 重试', usage.retry) : ''}
    <strong>${en ? 'By model' : '按模型'}</strong>
    ${usage.models.map(m => row(m.provider + ' · ' + m.model, m)).join('')}
    <strong>${en ? 'By task' : '按任务'}</strong>
    ${usage.tasks.slice().reverse().map(task => row(task.code + ' · ' + task.member + ' · ' + task.label, task)).join('')}
  </div>`;
}

// Read only the selected run while this tab is visible. A GET started before a
// command must never overwrite the command's newer server acknowledgement.
let supervision = null;
function watchingRun(state) {
  return state && state === supervision && ui.view === 'project' && ui.tab === 'supervision'
    && ui.projectId === state.projectId && ui.runId === state.runId;
}

async function refreshSupervision(state) {
  if (!watchingRun(state) || state.loading || state.sending) return;
  clearTimeout(state.timer);
  state.loading = true;
  const revision = state.revision;
  try {
    const data = await adapter.getSupervision(state.projectId, state.runId);
    if (!watchingRun(state) || revision !== state.revision) return;
    if (data?.runId !== state.runId || !Array.isArray(data.members)) throw new Error(t('supervision.expired'));
    const changed = !state.data || state.error || JSON.stringify(data) !== JSON.stringify(state.data);
    state.data = data;
    state.error = '';
    state.at = formatClock(new Date());
    if (changed) {
      render();
      if (state.focusMember) {
        const card = [...document.querySelectorAll('.supervision-card')].find(el => el.dataset.supervisorMember === state.focusMember);
        card?.scrollIntoView({ block: 'nearest' });
        card?.focus({ preventScroll: true });
        state.focusMember = null;
      }
    } else {
      const stamp = $('.supervision-stamp');
      if (stamp) stamp.textContent = t('supervision.sync', { at: state.at });
    }
  } catch (error) {
    if (watchingRun(state) && revision === state.revision) {
      state.error = error.message || t('supervision.expired');
      render();
    }
  } finally {
    state.loading = false;
    if (watchingRun(state) && !state.sending && !document.hidden && (state.error || state.data?.active)) {
      const waitMs = state.error ? 10000 : state.data.members.some(m => m.stopping) ? 850 : 3200;
      state.timer = setTimeout(() => refreshSupervision(state), waitMs);
    }
  }
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) clearTimeout(supervision?.timer);
  else if (watchingRun(supervision)) void refreshSupervision(supervision);
});

function supervisionCandidates(data, from) {
  return data.members.filter(m => m.id !== from.id && ['PARTICIPANT', 'LEADER'].includes(m.role)
    && m.mode === 'active' && !m.stopping);
}

function supervisionActions(data, m) {
  if (!data.active || !m.controllable || m.role !== 'PARTICIPANT' || m.stopping || !['paused','active'].includes(m.mode)) return [];
  return ['query', 'warn', m.mode === 'paused' ? 'resume' : 'pause', 'replace', 'fire'];
}

function renderSupervisionTab(proj, run) {
  if (!run) return `<p class="supervision-panel field-hint">${esc(t('supervision.noRun'))}</p>`;
  if (!watchingRun(supervision)) {
    clearTimeout(supervision?.timer);
    const state = supervision = { projectId: proj.id, runId: run.id, revision: 0, status: run.status };
    queueMicrotask(() => refreshSupervision(state));
  } else if (supervision.status !== run.status) {
    supervision.status = run.status;
    const state = supervision;
    queueMicrotask(() => refreshSupervision(state));
  }
  const state = supervision;
  const { data, error } = state;
  const num = value => value == null ? '—' : value.toLocaleString(getIntlLocale());
  const summary = data ? t('supervision.summary', { total: data.members.length,
    busy: data.members.filter(m => m.busy).length, flags: data.members.filter(m => m.flags?.length).length }) : '';
  const reviewStatus = String(data?.review?.status || 'none').toLowerCase();
  const reviewLabel = ['none','pending','approved','rejected'].includes(reviewStatus) ? t('supervision.' + reviewStatus) : data?.review?.status;
  const memberCard = m => {
    const done = !data.active && run.status !== 'paused';
    const mode = m.stopping ? 'stopping' : m.mode !== 'active' ? m.mode : m.busy ? 'running'
      : run.status === 'paused' ? 'pausedRun' : done ? 'closed' : 'standby';
    const tone = ({ stopping:'waiting', paused:'waiting', pausedRun:'waiting', fired:'error', replaced:'rerouted', running:'active' })[mode] || 'neutral';
    const next = data.members.find(other => other.id === m.replacementId);
    const assignee = proj.members.find(member => member.id === m.id);
    const config = assignee && data.active && run.id === proj.runs[0]?.id ? adapter.getActiveConfig(assignee) : null;
    const metrics = [
      [t('supervision.calls'), num(m.usage?.calls)], [t('supervision.commands'), num(m.commands)],
      [t('supervision.failed'), num(m.failures)], [t('supervision.files'), num(m.files)],
      [t('supervision.tokens'), num(m.usage?.input) + ' / ' + num(m.usage?.output)],
      [t('supervision.cost'), m.usage?.estimatedUsd == null ? '—' : '$' + m.usage.estimatedUsd.toFixed(4)],
    ];
    const actions = supervisionActions(data, m);
    return `<article class="supervision-card${m.flags?.length ? ' flagged' : ''}" tabindex="-1" data-supervisor-member="${esc(m.id)}">
      <div class="supervision-line">
        <div class="supervision-who"><strong>${esc(m.name)}</strong>
          <span class="status-pill ${tone}">${esc(t('supervision.' + mode))}</span>
          <small>${esc(getRoleLabel(m.role))}</small>
          ${config?.model?.name ? `<small>${esc([config.model.name, getEffortLabel(config.effort)].filter(Boolean).join(' · '))}</small>` : ''}
          ${next ? `<small>${esc(t('supervision.next', { who: next.name }))}</small>` : ''}
        </div>
        <small>${esc(t('supervision.last'))} <time title="${esc(m.lastAt)}">${esc(formatClock(m.lastAt) || '—')}</time></small>
      </div>
      ${m.task ? `<p class="supervision-task">${esc(m.task)}</p>` : ''}
      ${m.flags?.length ? `<div class="supervision-flags"><b>${esc(t('supervision.signal'))}</b> ${esc(m.flags.join(' · '))}</div>` : ''}
      <dl class="supervision-metrics">${metrics.map(([label, value]) => `<div><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`).join('')}</dl>
      <div class="supervision-line">
        <div class="supervision-actions">
          ${assignee ? `<button class="btn xs" type="button" data-supervisor-node="${esc(m.id)}">${esc(t('supervision.details'))}</button>` : ''}
          ${actions.map(action => `<button class="btn xs ${action === 'fire' ? 'danger' : action === 'resume' ? 'primary' : ''}"
            type="button" data-supervisor-action="${action}" ${error || state.sending ? 'disabled' : ''}>${esc(t('supervision.' + action))}</button>`).join('')}
        </div>
      </div>
      ${modelSignals(proj, run, m.id)}
      ${m.recent?.length ? `<details ${foldAttrs('supervision-' + run.id + '-' + m.id)}>
        <summary>${esc(t('supervision.events'))} · ${esc(m.recent.length)}</summary>
        <ol>${m.recent.map(e => `<li><time title="${esc(e.at)}">${esc(formatClock(e.at))}</time><code>${esc(e.kind)}</code><span>${esc(e.text)}</span></li>`).join('')}</ol>
      </details>` : ''}
    </article>`;
  };
  return `<section class="supervision-panel" aria-label="${esc(t('tab.supervision'))}">
    <div class="supervision-inner">
      <div class="supervision-line">
        <div class="supervision-who"><strong>${esc(t('supervision.title', { round: run.round }))}</strong> ${esc(summary)}</div>
        <div class="supervision-actions"><small class="supervision-stamp">${state.at ? esc(t('supervision.sync',{at: state.at})) : ''}</small>
          <button type="button" class="btn xs" data-supervisor-refresh="1">${esc(t('supervision.refresh'))}</button>
        </div>
      </div>
      ${error ? `<p class="supervision-error" role="alert">${esc(t('supervision.loadingIssue'))} ${esc(error)}</p>` : ''}
      ${data ? `<div class="supervision-review">
        <div class="supervision-line">
          <div class="supervision-who"><strong>${esc(t('supervision.review'))}</strong>
            <span class="status-pill ${reviewStatus === 'approved' ? 'success' : reviewStatus === 'rejected' ? 'error' : 'neutral'}">${esc(reviewLabel)}</span>
            ${['self','independent'].includes(run.checkMethod) ? `<small>${esc(t('composer.checkMode.' + run.checkMethod))}</small>` : ''}
          </div>
          <div class="supervision-actions">
            <button type="button" class="btn xs" data-switch-tab="output">${esc(t('delivery.title'))}</button>
            <button type="button" class="btn xs" data-switch-tab="evidence">${esc(t('tab.evidence'))}</button>
          </div>
        </div>
        ${data.review?.notes ? `<details ${foldAttrs('supervisor-review-' + run.id)}><summary>${esc(t('supervision.reviewNotes'))}</summary><p>${esc(data.review.notes)}</p></details>` : ''}
      </div>
      <small>${esc(t('supervision.timing'))} ${esc(t('supervision.roleHint'))}</small>
      ${data.members.map(memberCard).join('') || esc(t('supervision.noMembers'))}` : error ? '' : `<p role="status">${esc(t('supervision.loading'))}</p>`}
    </div>
  </section>`;
}

function openSupervisionControl(id, action) {
  const state = supervision;
  const m = state?.data?.members.find(item => item.id === id);
  if (!watchingRun(state) || state.sending || state.error || !m || !supervisionActions(state.data,m).includes(action)) {
    return notify(t('supervision.expired'));
  }
  const choices = supervisionCandidates(state.data, m);
  const message = ['query','warn'].includes(action);
  const blocked = action === 'replace' && !choices.length;
  const title = t('supervision.' + action);
  openModal(esc(title + ' · ' + m.name), `
    <form id="supervisor-control-form" data-project-id="${esc(state.projectId)}" data-run-id="${esc(state.runId)}"
        data-member-id="${esc(id)}" data-mode="${esc(m.mode)}" data-supervisor-command="${action}">
      <p>${esc(t('supervision.' + (message ? 'message' : action) + 'Hint'))}</p>
      ${action !== 'replace' ? '' : blocked ? `<p class="supervision-error">${esc(t('supervision.noCandidate'))}</p>` : `
        <label class="input-label">${esc(t('supervision.recipient'))}
          <select class="text-input" name="replacementId" required>
            <option value="">${esc(t('supervision.choose'))}</option>
            ${choices.map(other => `<option value="${esc(other.id)}">${esc(other.name)} · ${esc(getRoleLabel(other.role))}</option>`).join('')}
          </select>
        </label>`}
      ${message ? `<label class="input-label">${esc(t('supervision.note'))}
          <textarea class="textarea-input" name="note" required maxlength="600" rows="4" placeholder="${esc(t('supervision.notesHint'))}"></textarea></label>` : ''}
      <div class="modal-actions">
        <button type="button" class="btn" data-close-modal="1">${esc(t('btn.cancel'))}</button>
        <button type="submit" class="btn ${action === 'fire' ? 'danger' : 'primary'}" ${blocked ? 'disabled' : ''}>${esc(title)}</button>
      </div>
    </form>`);
}

async function sendSupervisionControl(form) {
  const { projectId, runId, memberId, mode, supervisorCommand: action } = form.dataset;
  const state = supervision;
  const member = state?.data?.members.find(item => item.id === memberId);
  if (!watchingRun(state) || state.error || state.projectId !== projectId || state.runId !== runId
    || !member || member.mode !== mode || !supervisionActions(state.data, member).includes(action)) return notify(t('supervision.expired'));
  if (state.sending) return;
  const payload = { action };
  if (action === 'replace') {
    payload.replacementId = form.elements.replacementId.value;
    if (!supervisionCandidates(state.data, member).some(m => m.id === payload.replacementId)) return notify(t('supervision.expired'));
  }
  if (['warn', 'query'].includes(action)) {
    payload.note = form.elements.note.value.trim();
    if (!payload.note) return notify(t('supervision.notesHint'));
  }
  const submit = $('button[type=submit]', form);
  submit.disabled = true;
  submit.textContent = t('supervision.requested');
  clearTimeout(state.timer);
  state.revision++;
  state.sending = true;
  try {
    const data = await adapter.controlMember(projectId, runId, memberId, payload);
    if (data?.runId !== runId || !Array.isArray(data.members)) throw new Error(t('supervision.expired'));
    state.data = data;
    state.at = formatClock(new Date());
    if (form.isConnected) closeModal();
    notify(t('supervision.sent'));
  } catch (error) {
    notify(error.message);
    submit.disabled = false;
    submit.textContent = t('supervision.' + action);
  } finally {
    state.sending = false;
    if (watchingRun(state)) {
      render();
      void refreshSupervision(state);
    }
  }
}

function renderProjectView() {
  const proj = adapter.getProject(ui.projectId);
  if (!proj) return renderHomeView();
  const st = adapter.getState();
  const runningRun = proj.runs.find(r => r.status === 'running') || null;
  let activeRun = proj.runs.find(r => r.id === ui.runId) || proj.runs[0] || null;
  if (runningRun && activeRun && activeRun.id !== runningRun.id && ['completed', 'error', 'stopped'].includes(activeRun.status) && !ui.autoSwitchedRunIds.has(runningRun.id)) {
    ui.autoSwitchedRunIds.add(runningRun.id);
    activeRun = runningRun;
    ui.runId = runningRun.id;
  }
  if (activeRun && ui.runId !== activeRun.id) ui.runId = activeRun.id;

  const composer = getComposer(proj.id);
  const applyToRun = !adapter.demo && activeRun && ['running', 'paused'].includes(activeRun.status) && activeRun.id === proj.runs[0]?.id;
  const pendingApproval = proj.approvals?.find(item => item.run_id === activeRun?.id && item.status === 'PENDING');
  const activePermission = activeRun?.permissionId === 'research' || (activeRun?.customPolicy?.publicWebOnly
    && Object.keys(activeRun.customPolicy.rules || {}).length === 1 && activeRun.customPolicy.rules?.network === 'allow')
    ? 'research' : activeRun?.permissionId;
  const runStatus = activeRun?.status || 'idle';
  const etaText = activeRun?.elapsedLabel || t('tele.ready');
  const budgetOpt = BUDGET_OPTIONS.find(b => b.id === (activeRun?.budgetId || composer.budgetId)) || BUDGET_OPTIONS[1];
  const spentK = activeRun ? (activeRun.budgetSpentTokens / 1000).toFixed(1) + 'K' : '0K';
  const cachedK = activeRun && activeRun.budgetCachedTokens >= 1000 ? (activeRun.budgetCachedTokens / 1000).toFixed(0) + 'K' : '';
  const activeLimit = activeRun
    ? (activeRun.budgetUnlimited ? 0 : (activeRun.budgetHardLimit ?? budgetOpt.tokens ?? 500_000))
    : (composer.budgetLimit ?? 0);
  const activeLimitIdx = budgetStopIndex(activeLimit);
  const activeFillPct = Math.round((activeLimitIdx / (BUDGET_SLIDER_STOPS.length - 1)) * 100);
  const composerLimit = composer.budgetLimit ?? 0;
  const composerLimitIdx = budgetStopIndex(composerLimit);
  const composerFillPct = Math.round((composerLimitIdx / (BUDGET_SLIDER_STOPS.length - 1)) * 100);
  const canAdjustRunBudget = !adapter.demo && activeRun && ['running', 'paused', 'stopped', 'error'].includes(activeRun.status);
  const issue = getRunIssue(proj, activeRun);
  const showUnread = st.settings.showUnreadBadges && proj.unreadCount > 0;
  const projectSchedules = adapter.getProjectSchedules(proj.id) || [];
  const enabledSchedulesCount = projectSchedules.filter(s => s.enabled).length;

  return `
    <div class="project-shell">
      <header class="project-topbar">
        <div class="project-topbar-row1">
          <div class="project-title-cluster">
            <button type="button" class="btn sm mobile-menu-btn" data-toggle-mobile-nav="1">☰</button>
            ${navBackBtnHtml()}
            <h1>${esc(proj.name)}</h1>
            ${proj.runs.length ? `
              <select class="run-select" id="projectRunSelect" aria-label="${esc(t('topbar.switchRoundAria'))}">
                ${proj.runs.map(r => `<option value="${esc(r.id)}" ${r.id === activeRun?.id ? 'selected' : ''}>${esc(t('topbar.roundOption', { round: r.round, status: getStatusLabel(r.status) || STATUS_META[r.status]?.label || r.status }))}</option>`).join('')}
              </select>
            ` : `<span class="field-hint">${esc(t('topbar.newProjectIdle'))}</span>`}
            ${runningRun && activeRun && runningRun.id !== activeRun.id ? `<button type="button" class="btn xs primary" data-select-run="${esc(runningRun.id)}">● ${esc(t('topbar.runningJump', { round: runningRun.round }))}</button>` : ''}
          </div>
          <div class="project-top-actions">
            ${localDirectorButton()}
            ${adapter.demo?'':`<button class="btn sm" type="button" data-session-hub="${esc(proj.id)}">${getLocale()==='en'?'Sessions & memory':'会话与记忆'}</button>`}
            ${adapter.demo ? '' : `<button class="btn sm" type="button" data-diagnostics="${esc(proj.id)}" aria-haspopup="dialog">${getLocale() === 'en' ? 'Export diagnostic logs' : '导出诊断日志'}</button>`}
            ${faultReportsButton()}
            <button type="button" class="btn sm ghost top-ws-btn" data-open-workspace-modal="${esc(proj.id)}" title="${esc(proj.workspaceDir ? t('topbar.workspaceCurrentTip', { dir: proj.workspaceDir }) : t('topbar.workspaceBindTip'))}">📁 ${proj.workspaceDir ? esc(shortFolderName(proj.workspaceDir)) : esc(t('topbar.workspaceBind'))}</button>
            <button type="button" class="btn sm ghost project-config-trigger ${ui.popover?.kind === 'project_config' && ui.popover.projectId === proj.id ? 'active' : ''}" data-open-project-config="${esc(proj.id)}" aria-haspopup="menu" aria-expanded="${ui.popover?.kind === 'project_config' && ui.popover.projectId === proj.id ? 'true' : 'false'}" title="${getLocale() === 'en' ? 'Project settings: Auto-staffing, Rules, Schedules & Cross-project' : '项目配置：自动增员、项目规则、定时任务与跨项目协作'}">
              <span>⚙ ${getLocale() === 'en' ? 'Project' : '项目配置'}</span>
              ${proj.autoStaffing || proj.autoFallbackAccounts || enabledSchedulesCount > 0 ? `<span class="top-cfg-dot" aria-hidden="true"></span>` : ''}
            </button>
            ${window.innerWidth <= 860 ? `<button type="button" class="btn sm ghost" data-toggle-tools="${ui.toolsOpen ? '0' : '1'}">${esc(ui.toolsOpen ? t('topbar.collapseTools') : t('topbar.openTools'))}</button>` : ''}
          </div>
        </div>

        <div class="telemetry-strip">
          <div class="tele-block">
            ${issue ? `<button type="button" class="status-pill error run-issue-trigger" data-jump-run-issue="${esc(activeRun.id)}">
              <span aria-hidden="true">!</span><span>${esc(t('tele.viewReason', { label: issue.label }))}</span>
            </button>` : statusPillHtml(runStatus)}
            ${issue ? '' : `<span class="tele-label">${esc(etaText)}</span>`}
            ${formatDeadlineBadge(activeRun)}
            ${renderToolModePill(activeRun?.toolMode)}
            ${!adapter.demo && activeRun ? `
              <button type="button" class="btn ghost xs chk-pill-btn" data-open-checkpoint="${esc(activeRun.id)}" title="${esc(t('tele.checkpointTip'))}">
                ${esc(t('tele.checkpoint'))}${activeRun.checkpointSteps?.total ? ` ${activeRun.checkpointSteps.completed}/${activeRun.checkpointSteps.total}` : ''} ▾
              </button>
            ` : ''}
            ${!adapter.demo && activeRun && activeRun.status !== 'running' && activeRun.revertibleStepsCount > 0 ? `
              <button type="button" class="btn xs" data-revert-step="${esc(activeRun.id)}" title="${esc(t('tele.revertStepTip'))}">${esc(t('tele.revertStep', { count: activeRun.revertibleStepsCount }))}</button>
            ` : ''}
            ${!adapter.demo && activeRun?.status === 'running' ? `
              <button type="button" class="btn xs" data-pause-real="${esc(activeRun.id)}">${esc(t('tele.pause'))}</button>
              <button type="button" class="btn xs danger" data-stop-real="${esc(activeRun.id)}">${esc(t('tele.stop'))}</button>
            ` : !adapter.demo && activeRun?.status === 'paused' ? `
              ${activeRun.awaitingPlanApproval ? `<button type="button" class="btn xs primary" data-open-plan-approval="${esc(activeRun.id)}">${esc(t('tele.approveAndStart'))}</button>` : ''}
              ${activeRun.awaitingStaffingApproval ? `
                <button type="button" class="btn xs primary" data-decide-staffing="${esc(activeRun.id)}" data-approved="1">${esc(t('tele.approveStaffing'))}</button>
                <button type="button" class="btn xs" data-decide-staffing="${esc(activeRun.id)}" data-approved="0">${esc(t('tele.keepCurrentTeam'))}</button>
              ` : ''}
              ${activeRun.pauseKind === 'BUDGET' || (activeRun.budgetHardLimit && activeRun.budgetSpentTokens >= activeRun.budgetHardLimit) ? `<button type="button" class="btn xs primary" data-topup-resume="${esc(activeRun.id)}" title="${esc(t('tele.topupResumeTip'))}">${esc(t('tele.topupResume'))}</button>` : ''}
              ${!activeRun.awaitingPlanApproval && !activeRun.awaitingStaffingApproval ? `<button type="button" class="btn xs ${activeRun.pauseKind === 'BUDGET' ? '' : 'primary'}" data-resume-real="${esc(activeRun.id)}">${esc(t('tele.resume'))}</button>` : ''}
              <button type="button" class="btn xs danger" data-stop-real="${esc(activeRun.id)}">${esc(t('tele.stop'))}</button>
            ` : !adapter.demo && activeRun?.status === 'stopped' && activeRun?.hasCheckpoint ? `
              <button type="button" class="btn xs primary" data-resume-real="${esc(activeRun.id)}">${esc(t('tele.resumeCheckpoint'))}</button>
              <button type="button" class="btn xs" data-restart-run="${esc(activeRun.id)}">${esc(t('tele.restart'))}</button>
            ` : !adapter.demo && activeRun?.reviewStatus === 'rejected' ? `
              <button type="button" class="btn xs primary" data-rework-run="${esc(activeRun.id)}" data-rework-rounds="1" title="${esc(t('tele.reworkOneTip'))}">${esc(t('tele.reworkOne'))}</button>
              <button type="button" class="btn xs" data-restart-run="${esc(activeRun.id)}" title="${esc(t('tele.restartTip'))}">${esc(t('tele.restart'))}</button>
            ` : !adapter.demo && activeRun && ['error', 'stopped'].includes(activeRun.status) ? `
              <button type="button" class="btn xs" data-restart-run="${esc(activeRun.id)}" title="${esc(t('tele.restartTip'))}">${esc(t('tele.restart'))}</button>
            ` : ''}
          </div>
          <details class="fold-menu tele-usage" ${foldAttrs('tele-usage')}>
          <summary class="btn ghost xs">${esc(t('tele.usage'))} ${esc(spentK)} / ${esc(formatBudgetLimit(activeLimit))}</summary>
          <div class="fold-menu-panel tele-usage-panel">
          <div class="tele-block tele-budget-box" title="${esc(cachedK ? t('tele.budgetTipCached', { cached: cachedK }) : t('tele.budgetTipDefault'))}">
            <div class="tele-budget-head">
              <span class="tele-label">${esc(t('tele.effectiveBudget'))}</span>
              <span class="tele-value" id="liveRunBudgetVal">${esc(spentK)} / ${esc(formatBudgetLimit(activeLimit))}${cachedK ? esc(t('tele.cachedSuffix', { cached: cachedK })) : ''}</span>
            </div>
            ${canAdjustRunBudget ? `
              <input type="range" class="budget-range tele-budget-range" id="liveRunBudgetRange"
                data-run-id="${esc(activeRun.id)}" data-spent-k="${esc(spentK)}" data-cached-k="${esc(cachedK)}"
                min="0" max="${BUDGET_SLIDER_STOPS.length - 1}" step="1" value="${activeLimitIdx}"
                style="--fill-pct:${activeFillPct}%"
                aria-label="${esc(t('tele.budgetRangeAria'))}">
            ` : ''}
          </div>
          <div class="quota-group" aria-label="${esc(t('tele.quotaGroupAria'))}">
            ${renderQuotaChips(proj)}
          </div>
          ${!adapter.demo && activeRun ? renderRunMeter(activeRun.usage) : ''}
          </div>
          </details>
        </div>
        ${!adapter.demo && activeRun?.status === 'running' ? `
          <form class="run-steer-form" id="run-steer-form" data-run-id="${esc(activeRun.id)}" data-project-id="${esc(proj.id)}">
            <input name="text" type="text" maxlength="2000" required
              placeholder="${esc(t('steer.label'))}" aria-label="${esc(t('steer.label'))}" value="${esc(ui.steerDrafts.get(activeRun.id) || '')}">
            <button class="btn" type="submit" ${ui.sendingSteers.has(activeRun.id) ? 'disabled' : ''}>${esc(t('steer.send'))}</button>
          </form>` : ''}
        ${activeRun?.steerEvents?.length ? `
          <details class="run-steer-history">
            <summary>${esc(t('steer.history'))} · ${activeRun.steerEvents.length}</summary>
            <ol>${activeRun.steerEvents.map(item => `<li><strong>${esc(t(item.kind === 'USER_STEER' ? 'steer.queued' : 'steer.applied'))}</strong> ${esc(item.text)}</li>`).join('')}</ol>
          </details>` : ''}
      </header>

      <div class="browser-tabs-bar">
        <div class="browser-tabs" role="tablist">
          <div class="graph-tab-container ${issue ? 'has-issue' : ''}" role="presentation">
            <button type="button" class="browser-tab ${ui.tab === 'mindmap' ? 'active' : ''}" role="tab" aria-selected="${ui.tab === 'mindmap'}" data-switch-tab="mindmap">
              <span>◈</span><span>${esc(t('tab.mindmap'))}</span>
            </button>
            ${issue ? `<button type="button" class="tab-dot-error tab-issue-jump" title="${esc(t('tab.viewReason'))}" aria-label="${esc(t('tab.viewIssueAria', { label: issue.label }))}"
              data-jump-run-issue="${esc(activeRun.id)}">!</button>` : ''}
          </div>
          <button type="button" class="browser-tab ${ui.tab === 'output' ? 'active' : ''}" role="tab" aria-selected="${ui.tab === 'output'}" data-switch-tab="output">
            <span>▤</span><span>${esc(t('tab.output'))}</span>
            ${showUnread ? `<span class="tab-dot-unread" title="${esc(t('tab.unreadTip'))}"></span>` : ''}
          </button>
          <button type="button" class="browser-tab ${ui.tab === 'chat' ? 'active' : ''}" role="tab" aria-selected="${ui.tab === 'chat'}" data-switch-tab="chat">
            <span>${esc(t('tab.chat'))}</span>
          </button>
          ${adapter.demo ? '' : `
            <button type="button" class="browser-tab ${ui.tab === 'evidence' ? 'active' : ''}" role="tab" aria-selected="${ui.tab === 'evidence'}" data-switch-tab="evidence">
              <span>◫</span><span>${esc(t('tab.evidence'))}${activeRun?.evidenceCount > 0 ? ` (${activeRun.evidenceCount})` : ''}</span>
            </button>
            <button type="button" class="browser-tab ${ui.tab === 'supervision' ? 'active' : ''}" role="tab" aria-selected="${ui.tab === 'supervision'}" data-switch-tab="supervision">
              <span>${esc(t('tab.supervision'))}</span>
            </button>
          `}
        </div>
        <div class="tabs-bar-extra">
          <span class="field-hint">${esc(proj.members.length === 1 ? t('tab.singleMode') : t('tab.teamMode', { count: proj.members.length }))}</span>
        </div>
      </div>

      <div class="workspace-body">
        ${ui.tab === 'mindmap' ? renderMindMapTab(proj, activeRun)
          : ui.tab === 'chat' ? renderMemberChatPage(proj, activeRun)
          : ui.tab === 'evidence' ? renderEvidenceTab(proj, activeRun)
          : ui.tab === 'supervision' && !adapter.demo ? renderSupervisionTab(proj, activeRun)
          : renderOutputTab(proj, activeRun)}
      </div>

      ${['chat','supervision'].includes(ui.tab) ? '' : `<section class="composer-dock" aria-label="${esc(t('composer.dockAria'))}">
        ${renderVoiceUndoStrip(proj.id)}
        ${renderVoicePanel(proj, composer)}
        <form class="composer-inner" id="project-composer-form">
          ${proj.sessionMembers?.length > 1 ? `<div class="composer-mode-bar"><label>发给
            <select id="composerSessionTarget" class="mini-select" aria-label="选择对话接收人">
              <option value="">整个对话小组</option>
              ${proj.members.filter(member => proj.sessionMembers.includes(member.id)).map(member => `<option value="${esc(member.id)}" ${composer.sessionTargetMemberId === member.id ? 'selected' : ''}>${esc(member.displayName)}</option>`).join('')}
            </select></label><span class="field-hint">只读讨论</span></div>` : ''}
          ${composer.attachments.length ? `
            <div class="attachment-strip">
              ${composer.attachments.map(a => `
                <span class="att-chip">
                  <span>📎 ${esc(a.name)}</span>
                  <small style="opacity:0.75">${esc(a.size)}</small>
                  <button type="button" data-remove-att="${esc(a.id)}" aria-label="${esc(t('composer.removeAtt'))}">×</button>
                </span>
              `).join('')}
            </div>
          ` : ''}
          <textarea class="composer-textarea" id="composerInput" rows="2" placeholder="${esc(t('composer.placeholder', { project: proj.name }))}">${esc(composer.text)}</textarea>
          ${!adapter.demo ? '<div id="composerSkillOptions" class="skill-suggestions" hidden></div>' : ''}
          <div class="composer-bar">
            <div class="composer-tools-left">
              <button type="button" class="attach-btn ${ui.popover?.kind === 'attach' ? 'active' : ''}" id="attachMenuBtn" title="${esc(t('composer.attachTip'))}">＋</button>
              <input type="file" id="realFilePicker" multiple hidden>
              <details class="fold-menu composer-options" ${foldAttrs('composer-options')}>
              <summary class="btn ghost sm" title="${esc(t('composer.optionsTip'))}">${esc(t('composer.options'))} · ${esc(getPermissionMeta(composer.permissionId).short)}${composerLimit ? ' · ' + esc(formatBudgetLimit(composerLimit)) : ''}</summary>
              <div class="fold-menu-panel composer-options-panel">
              <label class="composer-budget-slider" title="${esc(t('composer.budgetSliderTip'))}">
                <span class="composer-budget-text">${esc(t('composer.budgetLabel'))} <strong id="composerBudgetVal">${esc(formatBudgetLimit(composerLimit))}</strong></span>
                <input type="range" class="budget-range composer-budget-range" id="composerBudgetRange"
                  min="0" max="${BUDGET_SLIDER_STOPS.length - 1}" step="1" value="${composerLimitIdx}"
                  style="--fill-pct:${composerFillPct}%"
                  aria-label="${esc(t('composer.budgetSliderAria'))}">
              </label>
              <select class="mini-select" id="composerPermission" aria-label="${esc(t('composer.permissionAria'))}" title="${esc(getPermissionMeta(composer.permissionId).desc)}">
                ${permissionChoices.map(p => `<option value="${esc(p.id)}" ${p.id === composer.permissionId ? 'selected' : ''}>${esc(t('composer.permissionPrefix', { label: getPermissionMeta(p.id).label }))}</option>`).join('')}
              </select>
              <select class="mini-select" id="composerRework" aria-label="${esc(t('composer.reworkAria'))}" title="${esc(t('composer.reworkTip'))}">
                ${REWORK_PRESETS.map(opt => `<option value="${esc(opt.id)}" ${opt.id === (composer.reworkPreset ?? '2') ? 'selected' : ''}>${esc(getReworkPresetLabel(opt.id))}</option>`).join('')}
              </select>
              ${composer.reworkPreset === 'custom' ? `
                <input type="number" class="mini-select composer-rework-num" id="composerReworkCustom" min="1" max="999" step="1" value="${esc(composer.reworkCustom || 4)}" aria-label="${esc(t('composer.reworkCustomAria'))}" title="${esc(t('composer.reworkCustomTip'))}">
              ` : ''}
              <select class="mini-select" id="composerDeadlinePreset" aria-label="${esc(t('composer.deadlineAria'))}" title="${esc(t('composer.deadlineTip'))}">
                ${DEADLINE_PRESETS.map(opt => `<option value="${esc(opt.id)}" ${opt.id === (composer.deadlinePreset ?? 'none') ? 'selected' : ''}>${esc(getDeadlinePresetLabel(opt.id))}</option>`).join('')}
              </select>
              ${composer.deadlinePreset === 'custom_min' ? `
                <input type="number" class="mini-select composer-rework-num" id="composerDeadlineCustomMin" min="1" max="1440" step="1" value="${esc(composer.deadlineCustomMinutes || 45)}" aria-label="${esc(t('composer.deadlineCustomAria'))}" title="${esc(t('composer.deadlineCustomTip'))}">
              ` : ''}
              ${composer.deadlinePreset === 'at_time' ? `
                <input type="datetime-local" class="mini-select composer-deadline-dt" id="composerDeadlineAt" value="${esc(composer.deadlineAtInput || '')}" aria-label="${esc(t('composer.deadlineAtAria'))}" title="${esc(t('composer.deadlineAtTip'))}">
              ` : ''}
              ${composer.permissionId === 'full_access' ? `
                <label class="subagent-toggle" title="${esc(t('composer.allowHostWideTip'))}">
                  <input type="checkbox" id="composerHostWide" ${composer.allowHostWide ? 'checked' : ''}>
                  <span>${esc(t('composer.allowHostWide'))}</span>
                </label>
                <label class="subagent-toggle" title="${esc(t('composer.allowSubagentsTip'))}">
                  <input type="checkbox" id="composerNativeSubagents" ${composer.allowHostWide && composer.allowNativeSubagents ? 'checked' : ''} ${composer.allowHostWide ? '' : 'disabled'}>
                  <span>${esc(t('composer.allowSubagents'))}</span>
                </label>
              ` : ''}
              ${composer.permissionId === 'workspace' || composer.permissionId === 'full_access' ? `
                <label class="subagent-toggle" title="${esc(t('composer.requirePlanTip'))}">
                  <input type="checkbox" id="composerRequirePlan" ${composer.requirePlanApproval ? 'checked' : ''}>
                  <span>${esc(t('composer.requirePlan'))}</span>
                </label>
              ` : ''}
              ${proj.workspaceDir && !adapter.demo ? `<label class="subagent-toggle worktree-toggle" title="${esc(t('worktree.toggleTip'))}"><input type="checkbox" id="composerAutoWorktree" ${composer.autoWorktree ? 'checked' : ''}><span>${esc(t('worktree.toggle'))}</span></label>` : ''}
              ${!adapter.demo ? `<select class="mini-select" id="composerExecutionMode" aria-label="${esc(t('composer.execModeAria'))}" title="${esc(t('composer.execModeTip'))}"><option value="smart" ${composer.executionMode === 'smart' ? 'selected' : ''}>${esc(t('composer.execMode.smart'))}</option><option value="fast_direct" ${(composer.executionMode || (proj.workspaceDir ? 'fast_direct' : 'auto')) === 'fast_direct' ? 'selected' : ''}>${esc(t('composer.execMode.fast_direct'))}</option><option value="team" ${composer.executionMode === 'team' ? 'selected' : ''}>${esc(t('composer.execMode.team'))}</option><option value="auto" ${(composer.executionMode || (proj.workspaceDir ? 'fast_direct' : 'auto')) === 'auto' ? 'selected' : ''}>${esc(t('composer.execMode.auto'))}</option></select>` : ''}
              ${!adapter.demo ? `<select class="mini-select" id="composerCheckMode" aria-label="${esc(t('composer.checkModeAria'))}" title="${esc(t('composer.checkModeTip'))}"><option value="project" ${composer.checkMode === 'project' ? 'selected' : ''}>${esc(t('composer.checkMode.project'))}</option><option value="self" ${composer.checkMode === 'self' ? 'selected' : ''}>${esc(t('composer.checkMode.self'))}</option><option value="independent" ${composer.checkMode === 'independent' ? 'selected' : ''} ${proj.members.some(member => member.baseRole === 'REVIEWER') ? '' : 'disabled'}>${esc(t('composer.checkMode.independent'))}</option></select>` : ''}
              ${composer.permissionId === 'custom' ? `<button type="button" class="btn xs" data-edit-task-permission="1">${esc(t('composer.editPermission'))}</button>` : ''}
              <p class="field-hint composer-budget-preview">${esc(budgetPreview(proj, composer))}</p>
              ${composer.permissionId === 'full_access' && composer.allowHostWide
                ? `<p class="field-hint">${esc(t('composer.hostWideWarning'))}</p>` : ''}
              </div>
              </details>
              ${applyToRun ? `<button type="button" class="btn xs" data-apply-run-permission="${esc(activeRun.id)}">${esc(t('composer.applyRunPermission'))}</button>
                <span class="field-hint">${esc(t('composer.currentRunPerm', { label: getPermissionMeta(activePermission || 'read_only').short }))}</span>` : ''}
              ${pendingApproval ? `<button type="button" class="btn xs" data-open-run-approval="${esc(pendingApproval.member_id)}">${esc(t('composer.viewPendingApproval'))}</button>` : ''}
            </div>
            <div style="display:flex;align-items:center;gap:8px;margin-left:auto;flex:none">
              <button type="button" class="btn ghost sm voice-trigger-btn ${getVoiceState(proj.id).recording ? 'is-recording' : getVoiceState(proj.id).open ? 'active' : ''}" data-voice-toggle-panel="${esc(proj.id)}" aria-expanded="${getVoiceState(proj.id).open ? 'true' : 'false'}" title="${esc(t('composer.voiceBtnTip'))}">${esc(getVoiceState(proj.id).recording ? t('composer.voiceBtnRecording') : t('composer.voiceBtn'))}</button>
              <button type="button" class="btn ghost sm" data-draft-brief="${esc(proj.id)}" title="${esc(t('composer.draftBriefTip'))}">${esc(t('composer.draftBrief'))}</button>
              ${!adapter.demo && activeRun?.status === 'running' ? `
                <button type="button" class="btn sm" data-pause-real="${esc(activeRun.id)}">${esc(t('tele.pause'))}</button>
                <button type="button" class="btn danger sm" data-stop-real="${esc(activeRun.id)}">${esc(t('composer.stopRun'))}</button>
              ` : ''}
              <button type="submit" class="btn primary sm">${esc(t('composer.send', { suffix: modeSuffix() }))}</button>
            </div>
          </div>
          ${composer.permissionId === 'full_access' && composer.allowHostWide && !ui.folds.has('composer-options')
            ? `<p class="field-hint">${esc(t('composer.hostWideWarning'))}</p>` : ''}
        </form>
      </section>`}
    </div>
  `;
}

function renderNotifStack() {
  const stack = $('#notif-stack');
  if (!ui.completionNotifs.length) { stack.innerHTML = ''; return; }
  stack.innerHTML = ui.completionNotifs.map(n => `
    <article class="notif-card ${n.kind === 'deadline' ? 'deadline' : ''}" role="status">
      <div class="notif-head">
        <strong>${esc(n.kind === 'deadline' ? t('notif.deadlineTitle') : t('notif.completedTitle', { suffix: modeSuffix() }))}</strong>
        <button type="button" class="btn ghost xs" data-dismiss-notif="${esc(n.id)}">×</button>
      </div>
      <p><strong>${esc(n.projectName)}</strong> · ${esc(t('notif.roundPrefix', { round: n.round }))}${n.kind === 'deadline' ? `：${esc(n.message || t('notif.deadlineDefault'))}` : ` ${esc(t('notif.completedDesc'))}`}</p>
      <div class="notif-actions">
        <button type="button" class="btn primary sm" data-open-notif="${esc(n.id)}">${esc(n.kind === 'deadline' ? t('notif.viewOrResume') : t('notif.viewOutput'))}</button>
      </div>
    </article>
  `).join('');
}

function renderPopover() {
  const layer = $('#popover-layer');
  if (!ui.popover) { layer.innerHTML = ''; return; }
  const { kind, x, y, projectId } = ui.popover;
  const clampedX = Math.max(10, Math.min(window.innerWidth - 210, x));
  const clampedY = Math.max(10, Math.min(window.innerHeight - 275, y));

  if (kind === 'project') {
    const p = adapter.getProject(projectId);
    if (!p) { layer.innerHTML = ''; return; }
    layer.innerHTML = p.archived ? `
      <div class="popover-menu" style="left:${clampedX}px;top:${clampedY}px">
        <button type="button" data-pop-archive="${esc(p.id)}">${esc(t('popover.unarchive'))}</button>
        <button type="button" data-pop-rename="${esc(p.id)}">${esc(t('popover.rename'))}</button>
        <div class="popover-sep"></div>
        <button type="button" class="danger" data-pop-delete="${esc(p.id)}">${esc(t('popover.delete'))}</button>
      </div>
    ` : `
      <div class="popover-menu" style="left:${clampedX}px;top:${clampedY}px">
        <button type="button" data-pop-pin="${esc(p.id)}">${esc(p.pinned ? t('popover.unpin') : t('popover.pin'))}</button>
        <button type="button" data-pop-rename="${esc(p.id)}">${esc(t('popover.rename'))}</button>
        <button type="button" data-pop-move="${esc(p.id)}">${esc(t('popover.moveGroup'))}</button>
        <button type="button" data-pop-cross="${esc(p.id)}">${esc(t('popover.crossSend', { suffix: modeSuffix() }))}</button>
        <div class="popover-sep"></div>
        <button type="button" data-pop-archive="${esc(p.id)}">${esc(t('popover.archive'))}</button>
        <button type="button" class="danger" data-pop-delete="${esc(p.id)}">${esc(t('popover.delete'))}</button>
      </div>
    `;
  } else if (kind === 'project_config') {
    const p = adapter.getProject(projectId);
    if (!p) { layer.innerHTML = ''; return; }
    const schedCount = (adapter.getProjectSchedules(p.id) || []).filter(s => s.enabled).length;
    const ruleCount = p.projectRules?.length || 0;
    const menuX = Math.max(10, Math.min(window.innerWidth - 252, x));
    const menuY = Math.max(10, Math.min(window.innerHeight - 280, y));
    layer.innerHTML = `
      <div class="popover-menu project-config-popover" style="left:${menuX}px;top:${menuY}px">
        <button type="button" class="pop-row-spread" data-toggle-auto-staffing="${esc(p.id)}">
          <span><span class="auto-staffing-dot ${p.autoStaffing ? 'is-on' : ''}" style="margin-right:6px;display:inline-block;vertical-align:middle"></span>${getLocale() === 'en' ? 'Auto-Staffing' : '自动增员'}</span>
          <span class="pop-pill ${p.autoStaffing ? 'is-on' : ''}">${p.autoStaffing ? (getLocale() === 'en' ? 'ON' : '已开') : (getLocale() === 'en' ? 'OFF' : '已关')}</span>
        </button>
        <button type="button" class="pop-row-spread" data-open-staffing-pool="${esc(p.id)}" title="${esc(t('staffingPool.menuTip'))}">
          <span>🧩 ${esc(t('staffingPool.menu'))}</span>
          <span class="pop-pill ${p.staffingPool?.mode === 'pool' ? 'is-on' : ''}">${esc(p.staffingPool?.mode === 'pool'
            ? t('staffingPool.menuPool', { count: p.staffingPool.candidates?.length || 0 })
            : t('staffingPool.menuAuto'))}</span>
        </button>
        <button type="button" class="pop-row-spread" data-toggle-auto-fallback="${esc(p.id)}" title="${getLocale() === 'en' ? 'Automatically borrow other connected subscription/local accounts when a seat fails with no backup left (excludes pay-as-you-go APIs)' : '当成员主/备账号均不可用且无替代成员时，自动借用本机其他已连订阅/本地账号兜底（不自动扣按量付费 API）'}">
          <span><span class="auto-staffing-dot ${p.autoFallbackAccounts ? 'is-on' : ''}" style="margin-right:6px;display:inline-block;vertical-align:middle"></span>${getLocale() === 'en' ? 'Auto Fallback Pool' : '自动借用备用号'}</span>
          <span class="pop-pill ${p.autoFallbackAccounts ? 'is-on' : ''}">${p.autoFallbackAccounts ? (getLocale() === 'en' ? 'ON' : '已开') : (getLocale() === 'en' ? 'OFF' : '已关')}</span>
        </button>
        <div class="popover-sep"></div>
        <button type="button" class="pop-row-spread" data-open-rules-modal="${esc(p.id)}">
          <span>📋 ${esc(t('topbar.rules'))}</span>
          ${ruleCount ? `<span class="pop-pill">${ruleCount}</span>` : ''}
        </button>
        <button type="button" class="pop-row-spread" data-open-schedules-modal="${esc(p.id)}">
          <span>⏰ ${esc(t('topbar.schedules'))}</span>
          ${schedCount ? `<span class="pop-pill is-on">${schedCount}</span>` : ''}
        </button>
        ${p.archived ? '' : `
        <button type="button" class="pop-row-spread" data-open-cross-send="${esc(p.id)}">
          <span>↗ ${esc(t('topbar.crossProject'))}</span>
        </button>`}
      </div>
    `;
  } else if (kind === 'attach') {
    const bottomPx = Math.max(12, window.innerHeight - y + 8);
    const panelLeft = Math.max(12, Math.min(x, window.innerWidth - 348));
    const toolGrid = adapter.demo ? '' : `
        <div class="composer-tool-grid" role="group" aria-label="${esc(t('composer.attachTip'))}">
          <button type="button" class="composer-tool-tile" data-open-tool="automations">
            <span class="composer-tool-square" aria-hidden="true">⚡</span>
            <span class="composer-tool-label">${esc(t('automations.title'))}</span>
          </button>
          <button type="button" class="composer-tool-tile" data-open-tool="browser">
            <span class="composer-tool-square" aria-hidden="true">🌐</span>
            <span class="composer-tool-label">${esc(t('browser.title'))}</span>
          </button>
          <button type="button" class="composer-tool-tile" data-open-tool="gemini-app">
            <span class="composer-tool-square" aria-hidden="true">✦</span>
            <span class="composer-tool-label">${esc(t('geminiApp.title'))}</span>
          </button>
          <button type="button" class="composer-tool-tile" data-open-tool="mesh-core">
            <span class="composer-tool-square" aria-hidden="true">🧠</span>
            <span class="composer-tool-label">MESH-Core</span>
          </button>
          <button type="button" class="composer-tool-tile" data-open-tool="skills">
            <span class="composer-tool-square" aria-hidden="true">📚</span>
            <span class="composer-tool-label">${esc(t('skills.title'))}</span>
          </button>
        </div>
        <div class="popover-sep"></div>`;
    layer.innerHTML = `
      <div class="popover-menu composer-plus-panel" style="left:${panelLeft}px;bottom:${bottomPx}px">
        ${toolGrid}
        <button type="button" data-pick-real-files="1">${esc(t('popover.pickFiles'))}</button>
        ${adapter.demo ? `
          <div class="popover-sep"></div>
          <button type="button" data-add-all-samples="1">${esc(t('popover.addAllSamples'))}</button>
          ${SAMPLE_ATTACHMENTS.map(a => `<button type="button" data-add-sample-one="${esc(a.id)}">📎 ${esc(a.name)}${esc(t('popover.sampleSuffix'))}</button>`).join('')}
        ` : ''}
      </div>
    `;
  }
}

let lastDrawerKeyRendered = '';

function render() {
  if (supervision && !watchingRun(supervision)) {
    clearTimeout(supervision.timer);
    supervision = null;
  }
  const curDrawerKey = ui.view === 'project' && ui.selectedTarget
    ? `${ui.projectId}:${ui.selectedTarget.type}:${ui.selectedTarget.id}`
    : '';
  const scrollSnap = {
    usagePanel: $('.tele-usage[open] .tele-usage-panel')?.scrollTop ?? null,
    wizard: $('.wizard-body')?.scrollTop ?? null,
    mindmapTop: $('.mindmap-canvas-wrap')?.scrollTop ?? null,
    mindmapLeft: $('.mindmap-canvas-wrap')?.scrollLeft ?? null,
    drawerTop: $('.drawer-body')?.scrollTop ?? null,
    drawerKey: lastDrawerKeyRendered,
    output: $('.output-scroll')?.scrollTop ?? null,
    supervision: $('.supervision-panel')?.scrollTop ?? null,
    evidence: $('.evidence-scroll, .evidence-panel')?.scrollTop ?? null,
    home: $('.home-scroll')?.scrollTop ?? null,
    sidebar: $('.sidebar-scroll')?.scrollTop ?? null,
    projectTree: $('.project-tree')?.scrollTop ?? null,
  };
  saveCurrentProjectViewState();
  renderGlobalAlerts();
  renderSidebar();
  renderToolsRail();
  const main = $('#main');
  const oldMessages = $('.member-chat-messages', main);
  if (oldMessages && oldMessages.dataset.chatKey) {
    const atBottom = oldMessages.scrollHeight - oldMessages.clientHeight - oldMessages.scrollTop < 24;
    ui.chatScroll.set(oldMessages.dataset.chatKey, atBottom ? null : oldMessages.scrollTop);
  }
  if (ui.view === 'wizard') main.innerHTML = renderWizardView();
  else if (ui.view === 'project') main.innerHTML = renderProjectView();
  else main.innerHTML = renderHomeView();
  const mindmap = $('#mindmap-stage', main);
  if (mindmap) layoutMindMapEdges(mindmap);
  if (scrollSnap.usagePanel !== null && $('.tele-usage-panel')) $('.tele-usage-panel').scrollTop = scrollSnap.usagePanel;
  if (scrollSnap.wizard !== null && $('.wizard-body')) $('.wizard-body').scrollTop = scrollSnap.wizard;
  if (scrollSnap.mindmapTop !== null && $('.mindmap-canvas-wrap')) {
    $('.mindmap-canvas-wrap').scrollTop = scrollSnap.mindmapTop;
    $('.mindmap-canvas-wrap').scrollLeft = scrollSnap.mindmapLeft;
  }
  if (scrollSnap.drawerTop !== null && curDrawerKey && curDrawerKey === scrollSnap.drawerKey && $('.drawer-body')) {
    $('.drawer-body').scrollTop = scrollSnap.drawerTop;
  }
  lastDrawerKeyRendered = curDrawerKey;
  if (scrollSnap.output !== null && $('.output-scroll')) $('.output-scroll').scrollTop = scrollSnap.output;
  if (scrollSnap.supervision !== null && $('.supervision-panel')) $('.supervision-panel').scrollTop = scrollSnap.supervision;
  if (scrollSnap.evidence !== null && $('.evidence-scroll, .evidence-panel')) $('.evidence-scroll, .evidence-panel').scrollTop = scrollSnap.evidence;
  if (scrollSnap.home !== null && $('.home-scroll')) $('.home-scroll').scrollTop = scrollSnap.home;
  if (scrollSnap.sidebar !== null && $('.sidebar-scroll')) $('.sidebar-scroll').scrollTop = scrollSnap.sidebar;
  if (scrollSnap.projectTree !== null && $('.project-tree')) $('.project-tree').scrollTop = scrollSnap.projectTree;
  const messages = $('.member-chat-messages', main);
  if (messages) messages.scrollTop = ui.chatScroll.get(messages.dataset.chatKey) ?? messages.scrollHeight;
  renderNotifStack();
  renderPopover();
  renderTour();
  syncAttentionPopups();
}

/* ==================== MODALS (CONNECT AI / MEMBER BACKUP / SETTINGS) ==================== */

function openModal(title, bodyHtml) {
  if (ui.popover) {
    ui.popover = null;
    renderPopover();
  }
  const dlg = $('#dialog');
  $('#dialog-body').innerHTML = `
    <header class="modal-head">
      <h2 id="dialog-title">${title}</h2>
      <button type="button" class="btn ghost xs" data-close-modal="1" aria-label="${esc(t('btn.close'))}">✕</button>
    </header>
    <div class="modal-body">${bodyHtml}</div>
  `;
  if (!dlg.open) dlg.showModal();
}

const geminiAppHome = 'https://gemini.google.com/app';

function geminiConversationUrl(value) {
  try {
    const url = new URL(String(value).trim());
    if (url.origin !== 'https://gemini.google.com' || url.username || url.password
      || !/^\/(?:u\/\d+\/)?app\/[a-z0-9_-]{6,128}\/?$/i.test(url.pathname)) return '';
    return url.origin + url.pathname.replace(/\/$/, '');
  } catch { return ''; }
}

function openGeminiAppHandoff(projectId) {
  if (!projectId || adapter.demo) return;
  const key = 'mesh.geminiApp.' + projectId;
  const url = geminiConversationUrl(localStorage.getItem(key));
  openModal(esc(t('geminiApp.title')), `
    <div class="skills-list">
      <p class="field-hint">${esc(t('geminiApp.hint'))}</p>
      <form id="gemini-app-link-form" class="skills-list" data-project-id="${esc(projectId)}">
        <label class="input-label">${esc(t('geminiApp.link'))}
          <input name="url" class="text-input" type="url" maxlength="512" value="${esc(url)}" placeholder="https://gemini.google.com/app/…">
        </label>
        <div class="modal-actions">
          <button class="btn sm" type="submit">${esc(t('geminiApp.save'))}</button>
          <a id="gemini-app-original" class="btn sm" href="${esc(url || geminiAppHome)}" target="_blank" rel="noopener noreferrer">${esc(t(url ? 'geminiApp.openSaved' : 'geminiApp.open'))}</a>
          <button class="btn sm" type="button" data-gemini-app-copy="${esc(projectId)}">${esc(t('geminiApp.copyDraft'))}</button>
        </div>
      </form>
      <form id="gemini-app-reply-form" class="skills-list" data-project-id="${esc(projectId)}">
        <label class="input-label">${esc(t('geminiApp.reply'))}
          <textarea name="reply" class="textarea-input" rows="5" maxlength="12000" required></textarea>
        </label>
        <div class="modal-actions">
          <button class="btn sm" type="button" data-gemini-app-paste="1">${esc(t('geminiApp.paste'))}</button>
          <button class="btn primary" type="submit">${esc(t('geminiApp.addDraft'))}</button>
        </div>
      </form>
    </div>`);
}

function stopConnectPolling() {
  if (ui.connectPollTimer) {
    clearTimeout(ui.connectPollTimer);
    ui.connectPollTimer = null;
  }
}

const googleAvatarFallbacks = new Map();

function cancelActiveConnectFlow(keepOpen = false) {
  stopConnectPolling();
  const flow = ui.connectFlow;
  ui.connectFlow = null;
  if (flow?.step === 'waiting' && flow.sessionId) {
    void adapter.cancelAccountLogin(flow.sessionId).catch(() => {});
  }
  if (keepOpen) openConnectModal();
}

function closeModal() {
  $('#supervisor-control-form')?.remove();
  clearInterval(browserRefresh);
  cancelActiveConnectFlow(false);
  ui.accountPicker = null;
  ui.scheduleModal = null;
  ui.staffingPool = null;
  ui.remindersOpen = false;
  clearSettingsModalState();
  const modalToast = $('#modal-toast');
  if (modalToast) modalToast.hidden = true;
  const dlg = $('#dialog');
  if (dlg.open) dlg.close();
}

function scheduleConnectPoll(sessionId) {
  stopConnectPolling();
  ui.connectPollTimer = setTimeout(async () => {
    if (ui.connectFlow?.step !== 'waiting' || ui.connectFlow.sessionId !== sessionId) return;
    try {
      const res = await adapter.pollAccountLogin(sessionId);
      if (ui.connectFlow?.step !== 'waiting' || ui.connectFlow.sessionId !== sessionId) return;
      if (res.status === 'completed' && res.account) {
        stopConnectPolling();
        if (ui.connectFlow.accountId) {
          ui.connectFlow = null;
          openConnectModal(res.account.providerId);
          notify(t('modal.connect.reauthorized', { alias: res.account.alias, count: res.account.models?.length ?? 0 }));
        } else {
          ui.connectFlow = { step: 'setup', providerId: res.account.providerId, account: res.account };
          openConnectModal(res.account.providerId);
          notify(t('modal.connect.connectedToast', { provider: adapter.getProvider(res.account.providerId)?.name || res.account.providerId }));
        }
        return;
      }
      if (res.status === 'failed' || res.status === 'cancelled') {
        stopConnectPolling();
        ui.connectFlow = {
          ...ui.connectFlow,
          failed: true,
          error: localizedResponseMessage(res.error || res.message, res.status === 'cancelled' ? 'modal.connect.loginCancelled' : 'modal.connect.loginIncomplete'),
        };
        openConnectModal();
        return;
      }
      let dirty = false;
      if (res.authUrl && !ui.connectFlow.authUrl) { ui.connectFlow.authUrl = res.authUrl; dirty = true; }
      if (res.browserOpenError !== ui.connectFlow.browserOpenError) { ui.connectFlow.browserOpenError = res.browserOpenError; dirty = true; }
      if (res.needsCode && !ui.connectFlow.needsCode) { ui.connectFlow.needsCode = true; dirty = true; }
      if (res.message && res.message !== ui.connectFlow.message) { ui.connectFlow.message = res.message; dirty = true; }
      if (dirty) openConnectModal();
      scheduleConnectPoll(sessionId);
    } catch {
      scheduleConnectPoll(sessionId);
    }
  }, 1200);
}

async function startProviderConnectFlow(providerId, extra = {}) {
  const meta = PROVIDER_LOGIN_META[providerId];
  if (!meta) return;
  stopConnectPolling();
  ui.connectTab = providerId;
  ui.connectAddProvider = providerId;
  const targetAcc = extra.accountId ? adapter.getAccount(extra.accountId) : null;
  if (providerId === 'grok-build' && !adapter.demo) {
    const originalFlow = ui.connectFlow;
    const status = await adapter.grokBuildAvailability();
    if (!$('#dialog')?.open || ui.connectTab !== providerId || ui.connectFlow !== originalFlow) return;
    if (!status.installed) {
      ui.connectFlow = { step: 'waiting', providerId, accountId: extra.accountId || '', targetAlias: targetAcc?.alias || '',
        failed: true, grokStatus: status, error: status.desktopOnlyDetected && !status.installed ? localizedResponseMessage(status.reason, 'accounts.grokDesktopOnly') : localizedResponseMessage(status.reason, status.installed ? 'accounts.grokSignIn' : 'accounts.grokMissing') };
      return openConnectModal(providerId);
    }
  }


  if (meta.kind === 'api' && !extra.key) {
    if (providerId === 'compatible-api' && !adapter.demo) await adapter.prepareApiPresets();
    ui.connectFlow = { step: 'api_key', providerId, accountId: extra.accountId || '', targetAlias: targetAcc?.alias || '', preset: extra.preset || targetAcc?.apiConfig?.preset || 'custom', baseUrl: extra.baseUrl || targetAcc?.apiConfig?.baseUrl || '', manualModels: extra.manualModels ?? targetAcc?.apiConfig?.manualModels?.join('\n') ?? '', billingType: extra.billingType || (extra.accountId ? 'payg' : targetAcc?.billingType) || 'payg', billingTypeTouched: Boolean(extra.billingType), busy: false, error: '' };
    return openConnectModal(providerId);
  }
  if (meta.kind === 'ollama' && !extra.directScan) {
    ui.connectFlow = { step: 'ollama_port', providerId: 'ollama', accountId: extra.accountId || '', port: Number(extra.port) || targetAcc?.port || 11434, busy: true, error: '' };
    openConnectModal('ollama');
    try {
      const res = await adapter.startAccountLogin({ providerId: 'ollama', port: ui.connectFlow.port, ...(extra.accountId ? { accountId: extra.accountId } : {}) });
      if (res.status === 'completed' && res.account) {
        if (extra.accountId) {
          ui.connectFlow = null;
          openConnectModal('ollama');
          return notify(t('modal.connect.reconnected', { alias: res.account.alias, count: res.account.models?.length ?? 0 }));
        }
        ui.connectFlow = { step: 'setup', providerId: 'ollama', account: res.account };
        openConnectModal('ollama');
        return notify(t('modal.connect.connectedToast', { provider: 'Ollama' }));
      }
    } catch (err) {
      ui.connectFlow = { step: 'ollama_port', providerId: 'ollama', accountId: extra.accountId || '', port: Number(extra.port) || targetAcc?.port || 11434, busy: false, error: localizedResponseMessage(err?.message, 'modal.connect.ollamaScanFailed') };
      return openConnectModal('ollama');
    }
    return;
  }

  ui.connectFlow = {
    step: 'waiting',
    providerId,
    accountId: extra.accountId || '',
    targetAlias: targetAcc?.alias || '',
    sessionId: '',
    authUrl: null,
    needsCode: false,
    starting: true,
    message: targetAcc
      ? t('modal.connect.waitingReauthStart', { alias: targetAcc.alias, provider: adapter.getProvider(providerId)?.name || providerId })
      : t('modal.connect.waitingNewStart', { provider: adapter.getProvider(providerId)?.name || providerId }),
  };
  openConnectModal(providerId);
  const waitingFlow = ui.connectFlow;

  try {
    const res = await adapter.startAccountLogin({ providerId, ...extra });
    if (ui.connectFlow !== waitingFlow || !$('#dialog')?.open) return;
    if (res.status === 'completed' && res.account) {
      if (extra.accountId) {
        ui.connectFlow = null;
        openConnectModal(res.account.providerId);
        return notify(t('modal.connect.reauthorized', { alias: res.account.alias, count: res.account.models?.length ?? 0 }));
      }
      ui.connectFlow = { step: 'setup', providerId: res.account.providerId, account: res.account };
      openConnectModal(res.account.providerId);
      return notify(t('modal.connect.connectedToast', { provider: adapter.getProvider(res.account.providerId)?.name || providerId }));
    }
    ui.connectFlow = {
      step: 'waiting',
      providerId,
      accountId: extra.accountId || '',
      targetAlias: targetAcc?.alias || '',
      sessionId: res.sessionId,
      authUrl: res.authUrl || null,
      browserOpenError: res.browserOpenError,
      needsCode: Boolean(res.needsCode),
      starting: false,
      message: res.message,
    };
    openConnectModal(providerId);
    if (res.sessionId) scheduleConnectPoll(res.sessionId);
  } catch (err) {
    if (ui.connectFlow !== waitingFlow || !$('#dialog')?.open) return;
    if (meta.kind === 'api') {
      ui.connectFlow = { step: 'api_key', providerId, accountId: extra.accountId || '', targetAlias: targetAcc?.alias || '', preset: extra.preset || targetAcc?.apiConfig?.preset || 'custom', baseUrl: extra.baseUrl || targetAcc?.apiConfig?.baseUrl || '', manualModels: extra.manualModels ?? targetAcc?.apiConfig?.manualModels?.join('\n') ?? '', billingType: extra.billingType || (extra.accountId ? 'payg' : targetAcc?.billingType) || 'payg', billingTypeTouched: Boolean(extra.billingType), busy: false, error: localizedResponseMessage(err?.message, 'modal.connect.apiKeyVerifyFailed') };
    } else if (meta.kind === 'ollama') {
      ui.connectFlow = { step: 'ollama_port', providerId: 'ollama', accountId: extra.accountId || '', port: Number(extra.port) || targetAcc?.port || 11434, busy: false, error: localizedResponseMessage(err?.message, 'modal.connect.ollamaScanFailed') };
    } else {
      ui.connectFlow = { step: 'waiting', providerId, accountId: extra.accountId || '', targetAlias: targetAcc?.alias || '', sessionId: '', authUrl: null, failed: true, error: localizedResponseMessage(err?.message, 'modal.connect.waitingStartFailed') };
    }
    openConnectModal(providerId);
  }
}

const skillIndexCache = new Map();

function shortSkillUse(description) {
  const oneLine = String(description || '').replace(/\s+/g, ' ').trim();
  const sentenceEnd = oneLine.search(/[.!?](?:\s|$)/);
  const first = sentenceEnd >= 0 ? oneLine.slice(0, sentenceEnd + 1) : oneLine;
  if (first.length <= 110) return first;
  const boundary = Math.max(first.lastIndexOf('; ', 105), first.lastIndexOf(', ', 105), first.lastIndexOf(' ', 105));
  return first.slice(0, boundary > 55 ? boundary : 105).replace(/[ ,;:.]+$/, '') + '…';
}

function listSkills(projectId = '') {
  if (!skillIndexCache.has(projectId)) {
    skillIndexCache.set(projectId, adapter.listSkills(projectId).catch(error => {
      skillIndexCache.delete(projectId);
      throw error;
    }));
  }
  return skillIndexCache.get(projectId);
}

async function openMcpBridgeModal(projectId = ui.projectId) {
  if (adapter.demo) return;
  try {
    const cfg = await adapter.getMcpConfig();
    if (!cfg) return;
    const proj = projectId ? adapter.getProject(projectId) : null;
    openModal(t('mcp.title'), `
      <div style="display:grid;gap:12px">
        <p class="field-hint" style="margin:0;line-height:1.55">${esc(t('mcp.hint'))}</p>
        <div>
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:5px">
            <strong style="font-size:12.5px">${esc(t('mcp.jsonLabel'))}</strong>
            <button type="button" class="btn xs" data-mcp-copy-json="1">${esc(t('mcp.copyJson'))}</button>
          </div>
          <pre class="preview-box" id="mcpJsonPre" style="margin:0;font-size:11.5px;overflow:auto;white-space:pre">${esc(cfg.mcpServersJson)}</pre>
        </div>
        <div>
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:5px">
            <strong style="font-size:12.5px">${esc(t('mcp.codexLabel'))}</strong>
            <button type="button" class="btn xs" data-mcp-copy-codex="1">${esc(t('mcp.copyCodex'))}</button>
          </div>
          <pre class="preview-box" id="mcpCodexPre" style="margin:0;font-size:11.5px;overflow:auto;white-space:pre">${esc(cfg.codexToml)}</pre>
        </div>
        <div class="preview-box" style="font-size:12px">
          <strong>${esc(t('mcp.toolsLabel'))}</strong>
          <div style="margin-top:4px;color:var(--text-secondary)">${(cfg.tools || []).map(name => `<code>${esc(name)}</code>`).join(' · ')}</div>
        </div>
        <div class="modal-actions" style="flex-wrap:wrap;gap:8px">
          ${proj ? `<button type="button" class="btn sm" data-mcp-copy-handoff="${esc(proj.id)}">${esc(t('mcp.copyHandoff'))}</button>` : ''}
          <button type="button" class="btn primary sm" data-close-modal="1">${esc(t('btn.close'))}</button>
        </div>
      </div>
    `);
  } catch (err) {
    notify(err?.message || t('mcp.loadFailed'));
  }
}

function localDirectorButton() {
  return adapter.demo ? '' : `<button type="button" class="btn sm" data-open-local-director="1" aria-haspopup="dialog">${esc(t('director.title'))}</button>`;
}

function openLocalDirector() {
  if (adapter.demo) return;
  const projectId = ui.view === 'project' ? ui.projectId : null;
  const source = projectId && ($('#composerInput') || $('#memberDmInput'));
  const chatKey = source?.form?.dataset.chatKey;
  openModal(t('director.title'), `
    <section id="localDirector">
      <p class="field-hint">${esc(t('director.hint'))}</p>
      <div class="director-controls">
        <label class="input-label">${esc(t('core.model'))}<select class="select-input" id="localDirectorModel"></select></label>
        <label class="input-label">${esc(t('core.port'))}<input class="text-input" id="localDirectorPort" type="number" required min="1" max="65535" value="11434"></label>
        <button type="button" class="btn sm" id="localDirectorRefresh">${esc(t('btn.refreshModels'))}</button>
      </div>
      <div id="localDirectorPreview" class="preview-box" role="log" hidden></div>
      <div class="modal-actions" id="localDirectorActions" hidden>
        <button type="button" class="btn sm" id="localDirectorCopy">${esc(t('btn.copy'))}</button>
        ${source ? `<button type="button" class="btn sm" id="localDirectorInsert">${esc(t('director.insert'))}</button>
        <span class="field-hint">${esc(t('director.draft'))}</span>` : ''}
      </div>
      <label class="input-label">${esc(t('director.prompt'))}
        <textarea id="localDirectorPrompt" class="textarea-input" rows="3" maxlength="12000" required></textarea>
      </label>
      <div class="modal-actions">
        <span class="field-hint" id="localDirectorStatus" role="status"></span>
        <button type="button" class="btn sm" id="localDirectorChat">${esc(t('director.chat'))}</button>
        <button type="button" class="btn sm primary" id="localDirectorBreakdown">${esc(t('director.breakdown'))}</button>
      </div>
    </section>`);
  const root = $('#localDirector');
  const control = name => $('#localDirector' + name, root);
  const port = control('Port'), model = control('Model'), prompt = control('Prompt');
  const preview = control('Preview'), actions = control('Actions'), status = control('Status');
  const controller = new AbortController();
  $('#dialog').addEventListener('close', () => {
    controller.abort();
    root.remove();
  }, { once: true });
  // Keep the conversation in this dialog only. Never include project files, attachments or run history.
  prompt.value = source?.value || '';
  let history = [];
  let busy = false;
  function note(text = '', error = false) {
    status.textContent = text;
    status.classList.toggle('director-error', error);
  }
  function fail(error) {
    const key = ({
      INVALID_INPUT: 'invalid', MODEL_RESPONSE: 'incomplete', MODEL_TIMEOUT: 'timeout',
      MODEL_LOCAL_ONLY: 'incompatible', MODEL_INCOMPATIBLE: 'incompatible', MODEL_NOT_INSTALLED: 'incompatible',
    })[error?.code] || 'unavailable';
    note(localizedResponseMessage(error?.message, 'director.' + key), true);
  }
  function sync() {
    port.disabled = control('Refresh').disabled = prompt.readOnly = busy;
    model.disabled = busy || !model.options.length;
    control('Chat').disabled = control('Breakdown').disabled = busy || !model.value || !prompt.value.trim();
  }
  function clearConversation() {
    history = [];
    preview.replaceChildren();
    preview.hidden = actions.hidden = true;
    note();
  }
  let previous = '';
  async function scan() {
    if (busy || !port.reportValidity()) return;
    if (model.value) previous = model.value;
    busy = true;
    model.replaceChildren();
    sync();
    note(t('director.scan'));
    try {
      const { models } = await adapter.localDirectorModels(port.valueAsNumber, controller.signal);
      if (!root.isConnected) return;
      if (previous && !models.includes(previous)) {
        clearConversation();
        if (models.length) model.add(new Option(t('director.choose'), ''));
      }
      for (const tag of models) model.add(new Option(tag, tag));
      if (models.includes(previous)) model.value = previous;
      note(models.length ? '' : t('director.empty'), !models.length);
    } catch (error) {
      fail(error);
    } finally {
      busy = false;
      sync();
    }
  }
  async function ask(mode) {
    const text = prompt.value.trim();
    if (busy || !model.value || !text) return;
    if (text.length > 12000) return note(t('director.invalid'), true);
    busy = true;
    actions.hidden = true;
    sync();
    note(t('director.waiting'));
    try {
      const context = history.slice();
      while (context.reduce((n, turn) => n + turn.content.length, 0) > 24000) context.splice(0, 2);
      const reply = await adapter.localDirectorChat({
        port: port.valueAsNumber, model: model.value, mode, prompt: text, history: context,
      }, controller.signal);
      if (!root.isConnected || !$('#dialog').open) return;
      history.push({ role: 'user', content: text }, { role: 'assistant', content: reply.text });
      if (history.length > 8) history.splice(0, 2);
      preview.innerHTML = history.map(turn => `<div><strong>${esc(turn.role === 'user' ? t('director.you') : reply.model)}</strong><div>${esc(turn.content)}</div></div>`).join('');
      preview.hidden = actions.hidden = false;
      preview.scrollTop = preview.scrollHeight;
      prompt.value = '';
      note();
    } catch (error) {
      fail(error);
    } finally {
      busy = false;
      sync();
      if (root.isConnected && $('#dialog').open) prompt.focus();
    }
  }
  port.oninput = () => {
    previous = '';
    clearConversation();
    model.replaceChildren();
    note(t('director.refresh'));
    sync();
  };
  model.onchange = () => { clearConversation(); sync(); };
  prompt.oninput = sync;
  control('Refresh').onclick = scan;
  control('Chat').onclick = () => ask('chat');
  control('Breakdown').onclick = () => ask('breakdown');
  control('Copy').onclick = async () => {
    const copied = await copyTextToClipboard(history.at(-1).content);
    note(t(copied ? 'btn.copied' : 'director.copyFailed'), !copied);
  };
  if (source) control('Insert').onclick = () => {
    const target = $('#' + source.id);
    if (ui.view !== 'project' || ui.projectId !== projectId || !target || target.form?.dataset.chatKey !== chatKey) {
      return note(t('director.stale'), true);
    }
    const draft = [target.value, history.at(-1).content].filter(Boolean).join('\n\n');
    if (target.maxLength > 0 && draft.length > target.maxLength) return note(t('director.tooLong'), true);
    if (chatKey) ui.chatDrafts.set(chatKey, { ...ui.chatDrafts.get(chatKey), text: draft });
    else getComposer(projectId).text = draft;
    target.value = draft;
    closeModal();
    target.focus();
  };
  prompt.focus();
  void scan();
}

async function openMeshCore(projectId) {
  if (adapter.demo || !projectId) return;
  const settings = await adapter.getMeshCore();
  const text = getComposer(projectId).text;
  openModal(t('core.title'), `
    <div class="skills-list" data-mesh-core-project="${esc(projectId)}">
      <form id="mesh-core-settings-form" class="skills-list" data-project-id="${esc(projectId)}">
        <label class="input-label">${esc(t('core.mode'))}<select name="mode" class="select-input">
          <option value="auto" ${settings.mode === 'auto' ? 'selected' : ''}>${esc(t('core.auto'))}</option>
          <option value="low_resource" ${settings.mode === 'low_resource' ? 'selected' : ''}>${esc(t('core.low_resource'))}</option>
        </select></label>
        <label class="input-label">${esc(t('core.model'))}<input name="model" class="text-input" required value="${esc(settings.model)}" maxlength="100"></label>
        <label class="input-label">${esc(t('core.port'))}<input name="port" type="number" class="text-input" required min="1" max="65535" value="${esc(settings.port)}"></label>
        <div class="modal-actions"><button type="submit" class="btn sm">${esc(t('btn.save'))}</button></div>
      </form>
      <form id="mesh-core-route-form" class="skills-list" data-project-id="${esc(projectId)}">
        <label class="input-label">${esc(t('core.task'))}<textarea name="text" class="textarea-input" rows="3" required maxlength="12000">${esc(text)}</textarea></label>
        <div class="modal-actions"><button type="submit" class="btn primary sm">${esc(t('core.inspect'))}</button></div>
      </form>
      <div id="mesh-core-result" role="status"></div>
    </div>`);
}

async function showCoreRoute(projectId, text) {
  const composer = getComposer(projectId);
  const recommendation = await adapter.routeMeshCore({ projectId, text,
    permission: composerPolicy(composer).permissionLevel, budget: tierForBudgetLimit(composer.budgetLimit) });
  const result = $('#mesh-core-result');
  if (!result) return;
  result.dataset.source = recommendation.source;
  result.dataset.reason = recommendation.reason || '';
  result.dataset.intent = recommendation.intent;
  result.innerHTML = `<article class="preview-box">
    <strong>${esc(t('core.intent.' + recommendation.intent))} · ${esc(t('core.source.' + recommendation.source))}</strong>
    ${recommendation.reason ? `<p class="field-hint">${esc(t('core.reason.' + recommendation.reason))}</p>` : ''}
    <p>${esc(t('core.permission.' + recommendation.permission))} · ${esc(t('core.budget.' + recommendation.budget))}</p>
    ${recommendation.skill ? `<button type="button" class="btn sm" data-project-id="${esc(projectId)}" data-skill-insert="${esc(recommendation.skill)}">${esc(t('skills.insert'))} /${esc(recommendation.skill)}</button>` : ''}
    ${recommendation.requiresConfirmation ? `<p class="field-hint">${esc(t('core.confirmNotification'))}</p>` : ''}
  </article>`;
}

function showDeliveryExport(projectId, runId, version) {
  const path = '/api/projects/' + encodeURIComponent(projectId) + '/runs/' + encodeURIComponent(runId)
    + '/deliverables/' + encodeURIComponent(version) + '/export';
  openModal(t('delivery.exportTitle'), `<div class="skills-list">${['html', 'markdown', 'ppt-outline'].map(format =>
    `<a class="btn" download data-export-format="${format}" href="${path}?format=${format}&amp;lang=${esc(getLocale())}">${esc(t('delivery.export.' + format))}</a>`).join('')}</div>`);
}

let browserRefresh;
let browserRefreshing = false;

async function refreshBrowserPanel() {
  const panel = $('#mesh-browser-panel');
  if (!panel || !$('#dialog')?.open) {
    clearInterval(browserRefresh);
    return;
  }
  if (browserRefreshing) return;
  browserRefreshing = true;
  try {
    const view = await adapter.getBrowser(panel.dataset.projectId, true);
    if (!panel.isConnected) return;
    panel.dataset.mode = view.mode;
    $('#mesh-browser-status').textContent = t('browser.' + view.mode) + (view.reason ? ' · ' + view.reason : '');
    const shot = $('#mesh-browser-image');
    shot.hidden = !view.image;
    if (view.image) {
      shot.src = 'data:image/jpeg;base64,' + view.image;
      shot.dataset.width = view.width || 1000;
      shot.dataset.height = view.height || 720;
    }
    $('#mesh-browser-manual-tools').hidden = view.mode !== 'manual';
    for (const button of panel.querySelectorAll('[data-browser-command]')) {
      const mode = view.mode;
      button.disabled = button.dataset.browserCommand === 'start' ? mode !== 'closed'
        : button.dataset.browserCommand === 'takeover' ? !['agent', 'human_required'].includes(mode)
        : button.dataset.browserCommand === 'return' ? mode !== 'manual'
        : mode === 'closed' || mode === 'busy';
    }
    $('#mesh-browser-open').disabled = view.mode === 'busy' || view.mode === 'human_required';
  } catch (error) {
    if (panel.isConnected) $('#mesh-browser-status').textContent = error.message;
  } finally {
    browserRefreshing = false;
  }
}

function openBrowserPanel(projectId) {
  if (adapter.demo || !projectId) return;
  clearInterval(browserRefresh);
  openModal(t('browser.title'), `
    <div id="mesh-browser-panel" class="skills-list" data-project-id="${esc(projectId)}">
      <strong id="mesh-browser-status">${esc(t('browser.closed'))}</strong>
      <form id="mesh-browser-url-form" class="browser-controls">
        <input type="url" name="url" class="text-input" placeholder="https://" required aria-label="${esc(t('browser.url'))}">
        <button id="mesh-browser-open" class="btn primary" type="submit">${esc(t('browser.open'))}</button>
      </form>
      <div class="browser-controls">
        <button type="button" class="btn sm" data-browser-command="start">${esc(t('browser.start'))}</button>
        <button type="button" class="btn sm" data-browser-command="takeover">${esc(t('browser.takeover'))}</button>
        <button type="button" class="btn sm" data-browser-command="return">${esc(t('browser.return'))}</button>
        <button type="button" class="btn sm" data-browser-command="close">${esc(t('btn.close'))}</button>
      </div>
      <img id="mesh-browser-image" class="browser-frame" alt="${esc(t('browser.frame'))}" hidden>
      <div id="mesh-browser-manual-tools" class="skills-list" hidden>
        <p class="field-hint">${esc(t('browser.manualHint'))}</p>
        <form id="mesh-browser-text-form" class="browser-controls">
          <input name="text" type="password" class="text-input" autocomplete="off" aria-label="${esc(t('browser.manualText'))}" required>
          <button type="submit" class="btn sm">${esc(t('browser.insert'))}</button>
        </form>
        <div class="browser-controls">
          ${['Tab', 'Enter', 'Backspace', 'Escape'].map(key => `<button type="button" class="btn xs" data-browser-key="${key}">${key}</button>`).join('')}
        </div>
      </div>
    </div>`);
  void refreshBrowserPanel();
  browserRefresh = setInterval(() => { void refreshBrowserPanel(); }, 1500);
}

async function browserControl(payload) {
  const panel = $('#mesh-browser-panel');
  if (!panel) return;
  await adapter.useBrowser(panel.dataset.projectId, payload);
  await refreshBrowserPanel();
}

async function openAutomations(projectId, previousControl) {
  if (adapter.demo || !projectId) return;
  const { triggers, history, channels, drafts, deliveries } = await adapter.getAutomations(projectId);
  if (previousControl && !previousControl.closest('#dialog[open]')) return;
  const project = adapter.getProject(projectId);
  const sources = adapter.getState().projects.filter(item => item.id !== projectId);
  openModal(t('automations.title'), `
    <section class="skills-list" data-automation-section="triggers">
      <h3>${esc(t('automations.triggers'))}</h3>
      ${triggers.map(item => `<article class="preview-box"><strong>${esc(item.name)}</strong>
        <p>${esc(item.path || adapter.getProject(item.sourceProjectId)?.name || '')}</p>
        ${item.lastError ? `<p class="connect-flow-err">${esc(item.lastError)}</p>` : ''}
        <div class="modal-actions">
          <button type="button" class="btn xs" data-automation-trigger="${esc(item.id)}" data-enabled="${item.enabled ? 'false' : 'true'}" data-project-id="${esc(projectId)}">${esc(t(item.enabled ? 'automations.disable' : 'automations.enable'))}</button>
          <button type="button" class="btn xs" data-automation-trigger="${esc(item.id)}" data-action="delete" data-project-id="${esc(projectId)}">${esc(t('btn.delete'))}</button>
        </div>
      </article>`).join('')}
      <form id="automation-trigger-form" data-project-id="${esc(projectId)}" class="skills-list">
        <label class="input-label">${esc(t('automations.ruleName'))}<input name="name" class="text-input" required maxlength="80"></label>
        <label class="input-label">${esc(t('automations.kind'))}<select name="kind" id="automation-trigger-kind" class="select-input">
          <option value="file" ${project?.workspaceDir ? '' : 'disabled'}>${esc(t('automations.file'))}</option>
          <option value="deliverable" ${project?.workspaceDir ? '' : 'selected'}>${esc(t('automations.cross'))}</option>
        </select></label>
        <label id="automation-trigger-path" class="input-label" ${project?.workspaceDir ? '' : 'hidden'}>${esc(t('automations.path'))}<input name="path" class="text-input" maxlength="320" placeholder="inbox/work.txt"></label>
        <label id="automation-trigger-source" class="input-label" ${project?.workspaceDir ? 'hidden' : ''}>${esc(t('automations.source'))}
          <select name="sourceProjectId" class="select-input"><option value=""></option>${sources.map(source => `<option value="${esc(source.id)}">${esc(source.name)}</option>`).join('')}</select>
        </label>
        <label class="input-label">${esc(t('automations.prompt'))}<textarea name="prompt" class="textarea-input" rows="2" required maxlength="4000"></textarea></label>
        <p class="field-hint">${esc(t('automations.readOnly'))}</p>
        <div class="modal-actions"><button class="btn primary" type="submit">${esc(t('automations.addRule'))}</button></div>
      </form>
      ${history.length ? `<details><summary>${esc(t('automations.history'))}</summary><ul>${history.map(item => `<li><a href="?project=${esc(projectId)}&run=${esc(item.runId || '')}&amp;view=issue">${esc(item.createdAt)}</a> · ${esc(adapter.getProject(item.originProjectId)?.name || t('automations.file'))}</li>`).join('')}</ul></details>` : ''}
    </section>
    <section class="skills-list" data-automation-section="notifications">
      <h3>${esc(t('automations.notifications'))}</h3>
      <p class="field-hint">${esc(t('automations.draftOnly'))}</p>
      ${channels.map(channel => `<p class="field-hint">${esc(t('automations.' + channel.channel))} · ${esc(channel.recipient)} · ${esc(t(channel.enabled ? 'automations.enabled' : 'automations.disabled'))}</p>`).join('')}
      <form id="automation-channel-form" data-project-id="${esc(projectId)}" class="skills-list">
        <label class="input-label">${esc(t('automations.channel'))}<select name="channel" class="select-input"><option value="gmail">Gmail</option><option value="wecom">${esc(t('automations.wecom'))}</option></select></label>
        <label class="input-label">${esc(t('automations.recipient'))}<input name="recipient" class="text-input" required maxlength="160"></label>
        <label class="field-hint"><input type="checkbox" name="enabled" checked> ${esc(t('automations.enabled'))}</label>
        <div class="modal-actions"><button class="btn" type="submit">${esc(t('btn.save'))}</button></div>
      </form>
      ${deliveries.length && channels.some(channel => channel.enabled) ? `
        <form id="automation-draft-form" data-project-id="${esc(projectId)}" class="skills-list">
          <label class="input-label">${esc(t('automations.delivery'))}
            <select class="select-input" name="delivery">${deliveries.map(item => `<option value="${esc(item.runId)}:${item.version}">v${item.version} · ${esc((item.summary || '').slice(0, 55))}</option>`).join('')}</select>
          </label>
          <label class="input-label">${esc(t('automations.channel'))}
            <select class="select-input" name="channel">${channels.filter(channel => channel.enabled).map(channel => `<option value="${esc(channel.channel)}">${esc(t('automations.' + channel.channel))}</option>`).join('')}</select>
          </label>
          <button class="btn" type="submit">${esc(t('automations.createDraft'))}</button>
        </form>` : ''}
      ${drafts.map(draft => `<article class="preview-box" data-notification-draft="${esc(draft.id)}">
        <strong>${esc(draft.subject)}</strong><p>${esc(draft.recipient)} · ${esc(t('automations.' + draft.status))}</p>
        <pre class="skill-body">${esc(draft.body)}</pre>
        ${draft.status === 'pending' ? `<div class="modal-actions">
          <button type="button" class="btn primary" data-automation-draft="${esc(draft.id)}" data-project-id="${esc(projectId)}" data-revision="${esc(draft.revision)}" data-action="confirm">${esc(t('automations.confirm'))}</button>
          <button type="button" class="btn" data-automation-draft="${esc(draft.id)}" data-project-id="${esc(projectId)}" data-revision="${esc(draft.revision)}" data-action="discard">${esc(t('btn.cancel'))}</button>
        </div>` : ''}
      </article>`).join('')}
    </section>`);
}

async function openSkills(projectId) {
  if (adapter.demo) return;
  const skills = await adapter.listSkills(projectId);
  skillIndexCache.set(projectId || '', Promise.resolve(skills));
  const categories = [...new Set(skills.map(skill => skill.category).filter(Boolean))].sort();
  openModal(t('skills.title'), `
    <div class="skills-list">
      ${skills.length ? `<div class="skills-list">
        <input class="text-input" data-skill-search="1" placeholder="${esc(t('skills.search'))}" aria-label="${esc(t('skills.search'))}">
        <select class="select-input" data-skill-category="1" aria-label="${esc(t('skills.category'))}">
          <option value="">${esc(t('skills.allCategories'))}</option>
          ${categories.map(category => `<option value="${esc(category)}">${esc(t('skills.category.' + category))}</option>`).join('')}
        </select>
      </div><div id="mesh-skill-items" class="skills-list"></div>
      <p class="field-hint" id="mesh-skill-count"></p>
      <button type="button" class="btn" id="mesh-skill-more" hidden>${esc(t('skills.more'))}</button>` : `<p class="field-hint">${esc(t('skills.empty'))}</p>`}
    </div>
    <div class="modal-actions">
      <button class="btn primary" data-skill-new="1" data-project-id="${esc(projectId || '')}">${esc(t('skills.new'))}</button>
      <button class="btn" type="button" data-skill-download="1">${esc(t('skills.downloadEntry'))}</button>
    </div>`);
  if (!skills.length) return;
  const dialog = $('#dialog');
  const search = dialog?.querySelector('[data-skill-search]');
  const category = dialog?.querySelector('[data-skill-category]');
  const list = dialog?.querySelector('#mesh-skill-items');
  const count = dialog?.querySelector('#mesh-skill-count');
  const more = dialog?.querySelector('#mesh-skill-more');
  let shown = 80;
  const draw = () => {
    if (!list || !count || !more) return;
    const query = (search?.value || '').trim().toLowerCase();
    const selectedCategory = category?.value || '';
    const matches = skills.filter(skill => (!selectedCategory || skill.category === selectedCategory)
      && (!query || (skill.name + ' ' + skill.description + ' ' + (skill.sourceRepo || '')).toLowerCase().includes(query)));
    list.innerHTML = matches.slice(0, shown).map(skill => `
      <article class="preview-box">
        <strong>/${esc(skill.name)}</strong>
        ${skill.category ? `<span class="field-hint">${esc(t('skills.category.' + skill.category))}</span>` : ''}
        <p class="skill-use"><strong>${esc(t('skills.use'))}:</strong> ${esc(skill.use || shortSkillUse(skill.description))}</p>
        ${skill.trust === 'unreviewed' ? `<p class="field-hint">${esc(t('skills.unreviewed'))}</p>` : ''}
        ${skill.sourceRepo ? `<p class="field-hint"><a href="${esc(skill.sourceUrl || ('https://github.com/' + skill.sourceRepo))}" target="_blank" rel="noopener noreferrer">${esc(skill.sourceRepo)}</a> · ${esc(t('skills.license'))}: ${esc(skill.license || t('skills.licenseUnknown'))}</p>` : ''}
        <div class="modal-actions">
          <span class="field-hint">${esc(t('skills.' + skill.scope))}</span>
          <button class="btn sm" data-skill-view="${esc(skill.name)}" data-project-id="${esc(projectId || '')}">${esc(t('skills.open'))}</button>
          ${projectId ? `<button class="btn primary sm" data-skill-insert="${esc(skill.name)}" data-project-id="${esc(projectId)}">${esc(t('skills.insert'))}</button>` : ''}
        </div>
      </article>`).join('');
    count.textContent = t('skills.count', { shown: Math.min(shown, matches.length), total: matches.length });
    more.hidden = matches.length <= shown;
  };
  search?.addEventListener('input', () => { shown = 80; draw(); });
  category?.addEventListener('change', () => { shown = 80; draw(); });
  more?.addEventListener('click', () => { shown += 80; draw(); });
  draw();
}

function openSkillEditor(projectId) {
  const canSaveProject = Boolean(adapter.getProject(projectId)?.workspaceDir);
  openModal(t('skills.new'), `
    <form id="mesh-skill-form" data-project-id="${esc(projectId || '')}" class="skills-list">
      <label class="input-label">${esc(t('skills.name'))}
        <input name="name" class="text-input" required maxlength="64" pattern="[a-z0-9]+(?:\\x2d[a-z0-9]+)*" placeholder="${esc(t('skills.example'))}">
      </label>
      <label class="input-label">${esc(t('skills.description'))}
        <input name="description" class="text-input" required maxlength="1024">
      </label>
      <label class="input-label">${esc(t('skills.body'))}
        <textarea name="body" class="textarea-input" rows="7" required></textarea>
      </label>
      <select name="scope" class="select-input" aria-label="${esc(t('skills.title'))}">
        <option value="global">${esc(t('skills.global'))}</option>
        ${canSaveProject ? `<option value="project">${esc(t('skills.project'))}</option>` : ''}
      </select>
      <div class="modal-actions"><button type="submit" class="btn primary">${esc(t('btn.save'))}</button></div>
    </form>`);
}

function openSkillDownload() {
  openModal(t('skills.downloadTitle'), `
    <div class="skills-list">
      <p class="field-hint">${esc(t('skills.downloadHelp'))}</p>
      <label class="input-label">${esc(t('skills.downloadSource'))}
        <input class="text-input" type="url" placeholder="https://github.com/owner/repository" disabled>
      </label>
      <label class="input-label">${esc(t('skills.downloadPath'))}
        <input class="text-input" placeholder="skills/my-skill/SKILL.md（可选）" disabled>
      </label>
      <button class="btn" type="button" disabled>${esc(t('skills.downloadComingSoon'))}</button>
    </div>`);
}

function insertSkill(projectId, name) {
  const composer = getComposer(projectId);
  composer.text = /(?:^|\s)\/[a-z0-9-]*$/i.test(composer.text)
    ? composer.text.replace(/\/[a-z0-9-]*$/i, '/' + name + ' ')
    : [composer.text.trimEnd(), '/' + name + ' '].filter(Boolean).join(' ');
  closeModal();
  render();
  $('#composerInput')?.focus();
}

async function suggestComposerSkills(input, projectId) {
  const box = $('#composerSkillOptions');
  if (!box) return;
  const prefix = /(?:^|\s)\/([a-z0-9-]*)$/i.exec(input.value)?.[1];
  if (prefix === undefined) { box.hidden = true; return; }
  try {
    const skills = await listSkills(projectId);
    if (!box.isConnected || /(?:^|\s)\/([a-z0-9-]*)$/i.exec(input.value)?.[1] !== prefix) return;
    const matching = skills.filter(skill => skill.name.startsWith(prefix.toLowerCase())).slice(0, 6);
    box.innerHTML = matching.map(skill => `<button type="button" class="btn xs" data-skill-insert="${esc(skill.name)}" data-project-id="${esc(projectId)}" title="${esc(skill.description)}">/${esc(skill.name)}</button>`).join('');
    box.hidden = matching.length === 0;
  } catch {
    box.hidden = true;
  }
}

function allowMockAccountUI() {
  try { return adapter.demo || localStorage.getItem('mesh.dev.mock') === 'true'; }
  catch { return adapter.demo; }
}

function accountGroups(providers) {
  return ['subscription', 'payg', 'local'].map(id => ({
    id, title: t('accounts.group.' + id),
    providers: providers.filter(provider => billingTypeOf(null, provider) === id && (provider.id !== 'mock' || allowMockAccountUI())),
  }));
}

function accountProviderTitle(provider) {
  if (provider.id === 'compatible-api') return t('accounts.compatibleLabel');
  if (provider.id === 'ollama') return t('accounts.ollamaLabel');
  return provider.name;
}

function apiPresetTitle(id, entry) {
  const label = t('accounts.preset.' + id);
  return label === 'accounts.preset.' + id ? entry?.name || id : label;
}

function renderPresetControls(flow) {
  const compatible = flow.providerId === 'compatible-api';
  const entries = Object.entries(adapter.getState().compatiblePresets || {});
  const preset = flow.preset || 'custom';
  return (compatible ? `
    <label class="input-label">${esc(t('accounts.apiPreset'))}
      <select class="select-input" id="connectApiPreset" ${flow.busy ? 'disabled' : ''}>
        ${entries.map(([id, entry]) => `<option value="${esc(id)}" ${preset === id ? 'selected' : ''}>${esc(apiPresetTitle(id, entry))}</option>`).join('')}
      </select>
    </label>
    ${preset === 'custom' ? `<label class="input-label">${esc(t('accounts.baseUrl'))}
      <input class="text-input" id="connectApiBaseUrl" type="url" required value="${esc(flow.baseUrl || '')}" placeholder="https://api.example.com/v1" ${flow.busy ? 'disabled' : ''}>
    </label>` : ''}
    <label class="switch-row" style="padding:8px 10px;border:1px solid var(--border);border-radius:9px;background:var(--bg-subtle);cursor:pointer">
      <div><strong>${esc(t('accounts.compatibleBillingToggle'))}</strong><small>${esc(t('accounts.compatibleBillingHint'))}</small></div>
      <input type="checkbox" id="connectApiSubscription" ${flow.billingType === 'subscription' ? 'checked' : ''} ${flow.busy ? 'disabled' : ''}>
    </label>
  ` : '') + `
    <label class="input-label">${esc(t('accounts.manualModels'))}
      <textarea class="text-input" id="connectApiManualModels" rows="2" placeholder="${esc(t('accounts.manualModelsHint'))}" ${flow.busy ? 'disabled' : ''}>${esc(flow.manualModels || '')}</textarea>
    </label>`;
}

function renderConnectFlowPanel() {
  const flow = ui.connectFlow;
  if (!flow) return '';
  const st = adapter.getState();

  if (flow.step === 'choose_provider') {
    const providers = st.providers.filter(p => p.id !== 'mock');
    return `
      <div class="connect-flow-card">
        <div class="connect-flow-head">
          <strong>${esc(t('modal.connect.chooseTitle'))}</strong>
          <button type="button" class="btn ghost xs" data-cancel-connect-flow="1">${esc(t('btn.collapse'))}</button>
        </div>
        <div class="connect-flow-sub">${esc(t('modal.connect.chooseSub'))}</div>
        ${accountGroups(providers).map(group => `
          <section class="connect-tool-group" data-connect-option-group="${esc(group.id)}">
            <strong>${esc(group.title)}</strong>
            <div class="connect-provider-grid">
              ${group.providers.map(p => {
                const meta = getProviderLoginMeta(p.id, p.billingType);
                return `<button type="button" class="connect-provider-tile" data-start-connect-provider="${esc(p.id)}">
                  <span class="connect-provider-tile-icon">${brandIcon(p.id)}</span>
                  <span class="connect-provider-tile-copy"><strong>${esc(accountProviderTitle(p))}</strong><small>${esc(meta.method)}</small></span>
                  <span class="connect-provider-tile-go">${esc(t('modal.connect.tileGo'))}</span>
                </button>`;
              }).join('')}
            </div>
          </section>`).join('')}
      </div>
    `;
  }

  const prov = adapter.getProvider(flow.providerId);
  const meta = getProviderLoginMeta(flow.providerId);

  if (flow.step === 'api_key') {
    return `
      <form id="connect-apikey-form" class="connect-flow-card" data-provider="${esc(flow.providerId)}" data-account="${esc(flow.accountId || '')}">
        <div class="connect-flow-head">
          <div style="display:flex;align-items:center;gap:8px">
            <span class="connect-flow-icon">${brandIcon(flow.providerId)}</span>
            <strong>${esc(flow.accountId ? t('modal.connect.reauthTitle', { name: flow.targetAlias || prov?.name || '' }) : t('modal.connect.step1Connect', { name: prov?.name || flow.providerId }))}</strong>
          </div>
          <button type="button" class="btn ghost xs" data-cancel-connect-flow="1">${esc(t('btn.cancel'))}</button>
        </div>
        <div class="connect-flow-sub">${esc(meta.hint || t('modal.connect.apiKeyHintFallback'))}</div>
        ${flow.error ? `<div class="connect-flow-err">${esc(flow.error)}</div>` : ''}
        <label class="input-label">${esc(t('modal.connect.apiKeyLabel'))}
          <input class="text-input" id="connectFlowApiKey" type="password" autocomplete="off" placeholder="${esc(t('modal.connect.apiKeyPlaceholder', { provider: prov?.name || '' }))}" required ${flow.busy ? 'disabled' : ''}>
        </label>
        ${renderPresetControls(flow)}
        <div class="modal-actions" style="justify-content:space-between;flex-wrap:wrap;gap:8px">
          ${meta.keyUrl ? `
            <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
              <button type="button" class="btn ghost sm" data-open-official-url="${esc(meta.keyUrl)}" data-browser="chrome">${esc(t('btn.chromeKey'))}</button>
              <button type="button" class="btn ghost xs" data-open-official-url="${esc(meta.keyUrl)}" data-browser="edge">Edge ↗</button>
              <button type="button" class="btn ghost xs" data-copy-login-url="${esc(meta.keyUrl)}">${esc(t('btn.copyIcon'))}</button>
            </div>
          ` : '<span></span>'}
          <button type="submit" class="btn primary sm" ${flow.busy ? 'disabled' : ''}>${esc(flow.busy ? t('btn.verifyingModels') : t('btn.verifyConnect'))}</button>
        </div>
      </form>
    `;
  }

  if (flow.step === 'ollama_port') {
    return `
      <form id="connect-ollama-form" class="connect-flow-card" data-account="${esc(flow.accountId || '')}">
        <div class="connect-flow-head">
          <div style="display:flex;align-items:center;gap:8px">
            <span class="connect-flow-icon">${brandIcon('ollama')}</span>
            <strong>${esc(flow.accountId ? t('modal.connect.ollamaRescanTitle') : t('modal.connect.ollamaStep1Title'))}</strong>
          </div>
          <button type="button" class="btn ghost xs" data-cancel-connect-flow="1">${esc(t('btn.cancel'))}</button>
        </div>
        <div class="connect-flow-sub">${esc(flow.busy ? t('modal.connect.ollamaBusySub') : t('modal.connect.ollamaIdleSub'))}</div>
        ${flow.error ? `<div class="connect-flow-err">${esc(flow.error)}</div>` : ''}
        <label class="input-label">${esc(t('modal.connect.ollamaPortLabel'))}
          <input class="text-input" id="connectFlowOllamaPort" type="number" min="1" max="65535" value="${esc(flow.port || 11434)}" ${flow.busy ? 'disabled' : ''}>
        </label>
        <div class="modal-actions">
          <button type="submit" class="btn primary sm" ${flow.busy ? 'disabled' : ''}>${esc(flow.busy ? t('btn.scanning') : t('btn.scanConnect'))}</button>
        </div>
      </form>
    `;
  }

  if (flow.step === 'waiting') {
    const title = flow.accountId
      ? t('modal.connect.reauthTitle', { name: flow.targetAlias || prov?.name || flow.providerId })
      : t('modal.connect.waitingStep1Title', { name: prov?.name || flow.providerId });
    return `
      <div class="connect-flow-card">
        <div class="connect-flow-head">
          <div style="display:flex;align-items:center;gap:8px">
            <span class="connect-flow-icon">${brandIcon(flow.providerId)}</span>
            <strong>${esc(title)}</strong>
          </div>
          <button type="button" class="btn ghost xs" data-cancel-connect-flow="1">${esc(t('btn.cancelSignIn'))}</button>
        </div>
        ${flow.failed ? `
          <div class="connect-flow-err">${esc(flow.error || t('modal.connect.loginIncomplete'))}</div>
          ${flow.providerId === 'grok-build' && flow.grokStatus ? `<div class="preview-box" style="font-size:12px;color:var(--text-secondary);gap:4px" role="status">${flow.grokStatus.executablePath ? `<div>${esc(t('accounts.grokDetectedPath', { path: flow.grokStatus.executablePath }))}</div>` : ''}${flow.grokStatus.desktopOnlyDetected && !flow.grokStatus.installed ? `<div>${esc(t('accounts.grokDesktopOnlyHint'))}</div>` : ''}${flow.grokStatus.installed && !flow.grokStatus.loggedIn ? `<div>${esc(t('accounts.grokLoginCmdHint'))}</div>` : ''}</div>` : ''}
          <div class="modal-actions">
            ${meta.installUrl ? '<button type="button" class="btn sm" data-open-official-url="' + esc(meta.installUrl) + '">' + esc(t('accounts.installGrok')) + '</button>' : ''}
            ${flow.providerId === 'codex' && !flow.accountId ? `<button type="button" class="btn sm" data-import-local-codex="1">${esc(t('btn.importCodex'))}</button>` : ''}
            <button type="button" class="btn primary sm" ${flow.accountId ? `data-reauth-acct="${esc(flow.accountId)}"` : `data-start-connect-provider="${esc(flow.providerId)}"`}>${esc(t('btn.retrySignIn'))}</button>
          </div>
        ` : `
          <div class="connect-wait-box">
            <span class="connect-wait-dot" aria-hidden="true"></span>
            <div style="display:grid;gap:4px">
              <strong style="font-size:13px">${esc(flow.starting ? flow.message : localizedResponseMessage(flow.message,
                flow.codeSubmitted ? 'modal.connect.authCodeSubmitted' : 'modal.connect.waitingDefaultMsg'))}</strong>
              <small style="color:var(--text-muted)">${esc(flow.providerId === 'antigravity'
                ? t('modal.connect.waitingAntigravityHint')
                : t('modal.connect.waitingDefaultHint'))}</small>
            </div>
          </div>
          ${flow.needsCode && flow.sessionId ? `
            <form id="connect-code-form" data-session="${esc(flow.sessionId)}" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
              <input class="text-input" id="connectFlowCode" placeholder="${esc(t('modal.connect.authCodePlaceholder'))}" style="flex:1;min-width:220px" required>
              <button type="submit" class="btn primary sm">${esc(t('btn.submitAuthCode'))}</button>
            </form>
          ` : ''}
          ${flow.authUrl ? `
            <div class="connect-url-box">
              <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
                <span style="font-size:11.5px;color:var(--text-muted)">${esc(t('modal.connect.authUrlHint'))}</span>
              </div>
              <input type="text" class="text-input connect-url-input" readonly value="${esc(flow.authUrl)}" title="${esc(t('modal.connect.authUrlTitle'))}">
              ${flow.browserOpenError ? `<div role="status">${esc(flow.browserOpenError)}</div>` : ''}
            </div>
          ` : ''}
          <div class="modal-actions" style="justify-content:space-between;flex-wrap:wrap">
            <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
              ${flow.authUrl && flow.sessionId ? `<button type="button" class="btn primary sm" data-open-login-url="${esc(flow.sessionId)}">${esc(t('btn.openSignIn'))}</button>` : ''}
              ${flow.authUrl ? `<button type="button" class="btn sm" data-copy-login-url="${esc(flow.authUrl)}">${esc(t('btn.copySignIn'))}</button>` : ''}
              ${flow.providerId === 'codex' && !flow.accountId ? `<button type="button" class="btn sm" data-import-local-codex="1">${esc(t('btn.importCodexDirect'))}</button>` : ''}
            </div>
            <button type="button" class="btn ghost sm" data-cancel-connect-flow="1">${esc(t('btn.cancel'))}</button>
          </div>
        `}
      </div>
    `;
  }

  if (flow.step === 'setup' && flow.account) {
    const acc = flow.account;
    const pk = ui.accountPicker;
    const modelCount = (acc.models || []).length;
    return `
      <form id="connect-setup-form" class="connect-flow-card connect-flow-success" data-account="${esc(acc.id)}">
        <div class="connect-flow-head">
          <div style="display:flex;align-items:center;gap:8px">
            <span class="connect-flow-icon">${brandIcon(acc.providerId)}</span>
            <strong>${esc(t('modal.connect.setupTitle'))}</strong>
          </div>
          <span class="demo-pill">${esc(t('modal.connect.setupConnectedPill', { count: modelCount }))}</span>
        </div>
        <div class="connect-detected-strip">
          <span>${esc(t('modal.connect.setupPlatform'))}<strong>${esc(prov?.name || acc.providerId)}</strong></span>
          ${acc.maskedEmail ? `<span>${esc(t('modal.connect.setupAccount'))}<strong>${esc(acc.maskedEmail)}</strong></span>` : ''}
        </div>
        <div class="draft-grid-2">
          <label class="input-label">${esc(t('modal.connect.setupAliasLabel'))}
            <input class="text-input" id="setupAccAlias" maxlength="32" value="${esc(acc.alias)}" required>
          </label>
          <label class="input-label">${esc(t('modal.connect.setupOwnerLabel'))}
            <input class="text-input" id="setupAccOwner" maxlength="32" value="${esc(acc.ownerName || '')}" placeholder="${esc(t('modal.connect.setupOwnerPlaceholder'))}">
          </label>
        </div>
        <label class="input-label">${esc(t('modal.connect.setupNoteLabel'))}
          <input class="text-input" id="setupAccNote" maxlength="120" value="${esc(acc.userNote || '')}" placeholder="${esc(t('modal.connect.setupNotePlaceholder'))}">
        </label>
        <div class="modal-actions">
          <button type="button" class="btn ghost sm" data-skip-connect-setup="1">${esc(t('btn.keepDefaults'))}</button>
          <button type="submit" class="btn primary sm">${esc(pk ? t('btn.saveSelect') : t('btn.finishSetup'))}</button>
        </div>
      </form>
    `;
  }
  return '';
}

// Execution tool detection for each AI the user has connected. It runs once per added provider when this list opens,
// and again only on request; the desktop decides from inventory and isolated probe results, not from the AI itself.
const agentChecksInFlight = new Set();
// Re-render only while the account list itself is the open dialog; other dialogs share #dialog.
const connectModalOpen = () => Boolean($('#dialog')?.open && $('#dialog [data-connect-tab]'));
async function ensureAgentChecks(providers) {
  if (adapter.demo || typeof adapter.listAgentChecks !== 'function') return;
  let changed = false;
  if (!ui.agentChecksLoaded) {
    ui.agentChecksLoaded = true;
    const before = new Map(ui.agentChecks);
    try { for (const check of await adapter.listAgentChecks()) {
      if (!agentChecksInFlight.has(check.provider) && before.get(check.provider) === ui.agentChecks.get(check.provider)) ui.agentChecks.set(check.provider, check);
    } changed = true; }
    catch { ui.agentChecksLoaded = false; return; }
  }
  // Adapter contracts (built in and registered by MESH_AGENT_ADAPTERS). Loaded once; a failure only hides the list.
  if (!ui.agentAdapters && typeof adapter.listAgentAdapters === 'function') {
    try { ui.agentAdapters = await adapter.listAgentAdapters(); changed = true; }
    catch { ui.agentAdapters = null; }
  }
  for (const provider of new Set([...providers, ...configAgentAdapters().map(item => item.id)])) {
    if (!ui.agentChecks.has(provider) && !agentChecksInFlight.has(provider)) void runAgentCheck(provider, false);
  }
  if (changed && connectModalOpen()) openConnectModal();
}
// Subscription consent never authorizes a metered DSH probe. Free checks still use spendQuota=false.
async function runAgentCheck(provider, force, spendQuota = false, allowMeteredProbe = false) {
  if (agentChecksInFlight.has(provider)) return;
  if (provider === 'deepseek-harness' && spendQuota && !allowMeteredProbe) return notify(t('accounts.dsh.probeNotice'));
  agentChecksInFlight.add(provider);
  const previous = ui.agentChecks.get(provider);
  ui.agentChecks.set(provider, { provider, pending: true, name: previous?.name || adapter.getProvider(provider)?.name || provider });
  if (force && connectModalOpen()) openConnectModal();
  try {
    const check = await adapter.runAgentCheck(provider, force, spendQuota === true, allowMeteredProbe);
    ui.agentChecks.set(provider, check);
    // Both the account card and the adapter list use this cache. Refresh the live part on a free re-check.
    const item = ui.agentAdapters?.adapters?.find?.(candidate => candidate.id === provider);
    if (item?.harness && check?.harness) item.harness = { ...item.harness, ...check.harness };
  }
  catch (error) { ui.agentChecks.set(provider, { provider, error: localizedResponseMessage(error?.message, 'agentCheck.title') }); }
  finally { agentChecksInFlight.delete(provider); }
  if (connectModalOpen()) openConnectModal();
}
function configAgentAdapters() {
  return Array.isArray(ui.agentAdapters?.adapters) ? ui.agentAdapters.adapters.filter(item => item.source === 'config') : [];
}
// The Windows catalog is independent of the isolated runtime, even for a connected account.
function deepseekHarnessStatusHtml(item) {
  const harness = item?.harness;
  const { hostCatalogAvailable: catalog, runtimeState: state, runtimeLevel: level } = harness || {};
  const catalogStatus = catalog === true ? 'accounts.dsh.installed' : catalog === false ? 'accounts.dsh.missing' : 'agentCheck.unverified';
  const ready = state === 'ready' && item.invocable !== false && harness.integrated !== false
    && (level === 'read_only' || level === 'execute');
  const blocked = ['not_installed', 'manifest', 'not_signed_in', 'needs_probe', 'sandbox', 'unavailable'].includes(state);
  const status = ready || blocked ? t('accounts.dsh.' + state) : t('agentCheck.unverified');
  const permissions = ready || blocked || level === 'refused' ? t('accounts.dsh.permissions', {
    read: t(ready && harness.canReadOnly === true ? 'agentCheck.allowed' : 'agentCheck.denied'),
    write: t(ready && level === 'execute' && harness.canWriteBack === true ? 'agentCheck.allowed' : 'agentCheck.denied'),
  }) : '';
  return `<div data-harness-runtime-state="${esc(state || 'unknown')}" role="status" style="font-size:12px;line-height:1.6;overflow-wrap:anywhere">
    <div data-dsh-billing="payg"><strong>${esc(t('accounts.dsh.billing'))}</strong> ${esc(t('accounts.dsh.paygDisabled'))}</div>
    <div><strong>${esc(t('accounts.dsh.catalog'))}</strong> · ${esc(t(catalogStatus))}</div>
    <div style="color:var(--text-secondary)">${esc(t('accounts.dsh.catalogHint'))}</div>
    <div data-dsh-text-only="1"><strong>${esc(t('accounts.dsh.textTitle'))}</strong> · ${esc(harness?.textOnly?.available
      ? harness.textOnly.models.map(id=>id.split('/').pop()).join(' / ') : t('accounts.dsh.textUnknown'))}</div>
    <div style="color:var(--text-secondary)">${esc(t('accounts.dsh.textHint'))}</div>
    <div><strong>MESH-Probe · ${esc(status)}</strong>${permissions ? ' · ' + esc(permissions) : ''}</div>
    ${harness?.runtimeReason ? `<div data-harness-runtime-reason="1">${esc(harness.runtimeReason)}</div>` : ''}
    <div style="color:var(--text-secondary)">${esc(t('accounts.dsh.probeNotice'))}</div>
    <button type="button" class="btn xs" data-harness-probe="deepseek-harness" ${agentChecksInFlight.has('deepseek-harness') ? 'disabled' : ''}>${esc(t('accounts.dsh.probeStart'))}</button>
  </div>`;
}

// Built-in ACP harnesses without an integrated call path are labelled as prototypes.
function harnessAgentsHtml() {
  const items = Array.isArray(ui.agentAdapters?.adapters) ? ui.agentAdapters.adapters.filter(item => item.kind === 'harness' && item.source === 'builtin') : [];
  if (!items.length) return '';
  return `<section class="harness-agents" data-harness-agents="1" style="margin-top:12px;display:grid;gap:8px">
    <strong style="font-size:13px">${esc(t('agentCheck.harnessTitle'))}</strong>
    <span style="font-size:12px;color:var(--text-muted)">${esc(t('agentCheck.harnessHint'))}</span>
    ${items.map(item => {
      const integrated = Boolean(item.harness?.integrated && item.invocable);
      const dsh = integrated && item.id === 'deepseek-harness';
      // A call path is not evidence: only a live MESH-Probe build with matching probe evidence is "ready".
      const ready = integrated && item.harness?.runtimeState === 'ready';
      const args = Array.isArray(item.harness?.acpArgs) ? item.harness.acpArgs.join(' ') : '';
      return `<article class="account-card" data-harness-agent="${esc(item.id)}" data-harness-integrated="${integrated ? '1' : '0'}" data-harness-ready="${ready ? '1' : '0'}">
      <strong>${esc(item.name)}${dsh ? '' : ' · ' + esc(t(ready ? 'agentCheck.harnessIntegrated' : integrated ? 'agentCheck.harnessNoEvidence' : 'agentCheck.harnessPrototype'))}</strong>
      ${dsh ? deepseekHarnessStatusHtml(item) : integrated && !ready ? `<small data-harness-runtime-reason="1">${esc(item.harness?.runtimeReason || t('agentCheck.harnessNoEvidenceReason'))}</small>` : ''}
      <small>${esc(t('agentCheck.harnessLaunch', { args: args || '—', source: item.harness?.officialSource || '—' }))}</small>
      ${integrated ? '' : `<div style="font-size:12px" data-agent-invocation="1">${esc(t('agentCheck.harnessNotIntegrated'))}</div>`}
      ${integrated && !dsh ? `<div style="font-size:12px" data-harness-probe-notice="1">${esc(t('agentCheck.harnessProbeNotice'))}</div>
      <div><button type="button" class="btn xs" data-harness-probe="${esc(item.id)}">${esc(t('agentCheck.harnessProbeStart'))}</button></div>` : ''}
      ${agentCheckHtml(item.id)}
    </article>`;
    }).join('')}
  </section>`;
}
// Agents registered by configuration have no account card. They are listed here with the same check box; the
// ceiling shown is fixed by MESH (read-only for ACP/CLI agents, refused for MCP tools), never by the configuration.
function configAgentsHtml() {
  const items = configAgentAdapters();
  const errors = Array.isArray(ui.agentAdapters?.errors) ? ui.agentAdapters.errors : [];
  if (!items.length && !errors.length) return harnessAgentsHtml();
  return harnessAgentsHtml() + `<section class="config-agents" data-config-agents="1" style="margin-top:12px;display:grid;gap:8px">
    <strong style="font-size:13px">${esc(t('agentCheck.configTitle'))}</strong>
    <span style="font-size:12px;color:var(--text-muted)">${esc(t('agentCheck.configHint'))}</span>
    ${errors.map(error => `<div class="agent-check" role="alert" style="font-size:12px;color:#9b2424">${esc(t('agentCheck.configError', { error }))}</div>`).join('')}
    ${items.map(item => `<article class="account-card" data-config-agent="${esc(item.id)}" data-agent-invocable="${item.invocable ? '1' : '0'}">
      <strong>${esc(item.name)}${item.invocable ? '' : ` · ${esc(t('agentCheck.detectOnly'))}`}</strong>
      ${item.invocable || (item.invocation && item.invocation === item.ceilingReason) ? '' : `<div style="font-size:12px" data-agent-invocation="1">${esc(item.invocation || t('agentCheck.notInvocable'))}</div>`}
      <small>${esc(t('agentCheck.adapter', { launch: String(item.launch).toUpperCase(), ceiling: t('agentCheck.level.' + item.ceiling), source: t('agentCheck.source.' + item.source) }))}</small>
      ${item.ceilingReason ? `<div style="font-size:12px">${esc(item.ceilingReason)}</div>` : ''}
      ${agentCheckHtml(item.id)}
    </article>`).join('')}
  </section>`;
}
function agentCheckHtml(provider) {
  const check = ui.agentChecks.get(provider);
  if (!check) return '';
  const box = 'margin-top:6px;padding:6px 10px;border-radius:8px;font-size:12px;line-height:1.5;';
  const muted = 'background:var(--bg-subtle);border:1px solid var(--border);color:var(--text-secondary)';
  const red = 'background:var(--red-soft);border:1px solid var(--red-border);color:#9b2424';
  const dsh = provider === 'deepseek-harness';
  const recheck = `<button type="button" class="btn xs" data-agent-check="${esc(provider)}">${esc(t(dsh ? 'accounts.dsh.recheck' : 'agentCheck.recheck'))}</button>`;
  if (check.pending) return `<div class="agent-check" style="${box}${muted}" role="status">${esc(t('agentCheck.checking', { name: check.name }))}</div>`;
  if (check.error) return `<div class="agent-check" style="${box}${red}" role="alert">${esc(t('agentCheck.error', { error: check.error }))} ${recheck}</div>`;
  const tone = check.level === 'execute' ? 'background:var(--green-soft);border:1px solid var(--green-border);color:var(--green)'
    : check.level === 'read_only' ? 'background:var(--amber-soft);border:1px solid var(--amber-border);color:var(--amber)' : red;
  const probes = Array.isArray(check.probes) ? check.probes : [];
  const group = outcome => {
    const items = probes.filter(probe => probe.outcome === outcome);
    if (!items.length) return '';
    const text = outcome === 'unverified' ? items.map(probe => probe.label).join('、') : items.map(probe => probe.detail).join('；');
    return `<div><strong>${esc(t('agentCheck.' + outcome))}：</strong>${esc(text)}</div>`;
  };
  const isolation = check.isolation?.available
    ? t('agentCheck.isolationOn', { driver: check.isolation.driver || '', version: check.isolation.version || '' })
    : t('agentCheck.isolationOff');
  return `<div class="agent-check" data-agent-level="${esc(check.level)}" style="${box}${tone}" role="status">
    <div style="display:flex;justify-content:space-between;gap:8px;align-items:center;flex-wrap:wrap">
      <strong>${esc(t('agentCheck.title'))}${check.projectNative ? ' · ' + esc(t('agentCheck.host')) : ''} · ${esc(t('agentCheck.summary', { name: check.name, version: check.inventory?.version || t('agentCheck.unknownVersion'),
        level: t('agentCheck.level.' + check.level), basis: t('agentCheck.basis.' + check.basis), time: new Date(check.checkedAt).toLocaleString() }))}</strong>
      ${recheck}
    </div>
    ${check.projectNative ? `<div data-project-native="${check.projectNative.ready ? 'ready' : 'off'}" style="margin:5px 0">
      <strong>${esc(t(check.projectNative.ready ? 'agentCheck.projectReady' : 'agentCheck.projectOff'))}</strong>
      ${check.projectNative.ready ? esc(t('agentCheck.projectScope')) : esc(check.projectNative.reason)}</div>` : ''}
    <div>${esc(isolation)}</div>
    ${check.inventory?.versionNote ? `<div data-agent-version-note="1">${esc(check.inventory.versionNote)}</div>` : ''}
    ${check.adapter ? `<div data-agent-adapter="${esc(check.adapter.launch)}">${esc(check.adapter.known
      ? t('agentCheck.adapter', { launch: String(check.adapter.launch).toUpperCase(), ceiling: t('agentCheck.level.' + check.adapter.ceiling), source: t('agentCheck.source.' + check.adapter.source) })
      : t('agentCheck.noAdapter'))}</div>` : ''}
    ${check.adapter?.invocable === false
      // A passing check is not a call path: without a call adapter no use is shown as available.
      ? `<div data-agent-uses="0" data-agent-invocable="0">${esc(t('agentCheck.notInvocable'))}</div>`
      : check.uses ? `<div data-agent-uses="1">${esc(t('agentCheck.uses', {
      chat: t(check.uses.chat ? 'agentCheck.allowed' : 'agentCheck.denied'), boss: t(check.uses.boss ? 'agentCheck.allowed' : 'agentCheck.denied'),
      execute: t(check.uses.execute ? 'agentCheck.allowed' : 'agentCheck.denied') }))}</div>` : ''}
    ${(check.reasons || []).map(reason => `<div>${esc(reason)}</div>`).join('')}
    ${!dsh && check.probeNotice && check.kind === 'cli' ? `<div data-agent-probe-notice="1">${esc(check.probeNotice)}
      <button type="button" class="btn xs" data-agent-probe="${esc(provider)}">${esc(t('agentCheck.probeStart'))}</button></div>` : ''}
    ${group('passed')}${group('failed')}${group('unverified')}
  </div>`;
}

function openConnectModal(defaultTab = '', picker = undefined) {
  // Refresh on reopening, never on redraws inside the modal.
  if (!connectModalOpen()) { ui.agentChecksLoaded = false; ui.agentAdapters = null; }
  if (picker !== undefined) ui.accountPicker = picker;
  const st = adapter.getState();
  if (defaultTab) {
    ui.connectTab = defaultTab;
    if (defaultTab !== 'all' && defaultTab !== 'mock') ui.connectAddProvider = defaultTab;
  } else if (!ui.connectTab) {
    ui.connectTab = 'all';
  }
  if (ui.connectTab === 'mock' && !allowMockAccountUI()) ui.connectTab = 'all';
  const visibleAccounts = st.accounts.filter(account => account.providerId !== 'mock' || allowMockAccountUI());
  const activeTab = ui.connectTab;
  const activeProv = activeTab !== 'all' ? adapter.getProvider(activeTab) : null;
  if (activeProv && activeProv.id !== 'mock') ui.connectAddProvider = activeProv.id;
  const preset = ADD_ACCOUNT_PRESETS[ui.connectAddProvider] || ADD_ACCOUNT_PRESETS.codex;

  // 按已连接数量排序 AI 分页，常用且已连的排前面
  const orderedProviders = [...st.providers].sort((a, b) => {
    const ca = st.accounts.filter(x => x.providerId === a.id && x.status !== 'disconnected').length;
    const cb = st.accounts.filter(x => x.providerId === b.id && x.status !== 'disconnected').length;
    if (Boolean(cb) !== Boolean(ca)) return Number(Boolean(cb)) - Number(Boolean(ca));
    if (a.id === 'mock' && b.id !== 'mock') return 1;
    if (b.id === 'mock' && a.id !== 'mock') return -1;
    return 0;
  });

  const filteredAccounts = activeTab === 'all'
    ? visibleAccounts
    : visibleAccounts.filter(a => a.providerId === activeTab);
  void ensureAgentChecks(filteredAccounts.filter(account => account.status !== 'disconnected').map(account => account.providerId));

  // Picker 上下文：判断哪些账号已被当前角色选中
  const pk = ui.accountPicker;
  const pkTarget = pk ? findWizardTarget(pk.prefixKey) : null;
  const pkBackups = pkTarget ? ensureBackupsArray(pkTarget) : [];
  const currentSelectedId = !pk || !pkTarget ? ''
    : pk.slot === 'primary' ? pkTarget.accountId
    : (pk.backupIndex >= 0 ? pkBackups[pk.backupIndex]?.accountId || '' : '');
  const usedOtherIds = new Set();
  if (pk && pkTarget) {
    if (pk.slot === 'backup' && pkTarget.accountId) usedOtherIds.add(pkTarget.accountId);
    pkBackups.forEach((b, i) => {
      if (pk.slot === 'primary' || i !== pk.backupIndex) {
        if (b?.accountId) usedOtherIds.add(b.accountId);
      }
    });
  }

  const modalTitle = pk
    ? (pk.slot === 'primary'
      ? t('modal.connect.pickPrimary', { suffix: modeSuffix() })
      : pk.backupIndex === -1
        ? t('modal.connect.addBackup', { suffix: modeSuffix() })
        : t('modal.connect.replaceBackup', { index: pk.backupIndex + 1, suffix: modeSuffix() }))
    : t('modal.connect.title', { suffix: modeSuffix() });

  openModal(modalTitle, `
    ${pk ? `
      <div class="picker-context-bar">
        <span>${esc(pk.slot === 'primary' ? t('modal.connect.pickPrimaryHint') : t('modal.connect.pickBackupHint'))}</span>
        ${pk.prefixKey === 'memberModal' ? `<button type="button" class="btn xs" data-close-picker-back="1">${esc(t('modal.connect.backToMember'))}</button>` : ''}
      </div>
    ` : ''}

    <div class="acct-provider-tabs" role="tablist" aria-label="${esc(t('modal.connect.tabsAria'))}">
      <button type="button" class="acct-prov-tab ${activeTab === 'all' ? 'active' : ''}" data-connect-tab="all">
        <span>${esc(t('modal.connect.allTab'))}</span>
        <span class="acct-prov-tab-count">${visibleAccounts.length}</span>
      </button>
      ${accountGroups(orderedProviders).map(group => `
        <section class="account-center-group" data-account-group="${esc(group.id)}">
          <small>${esc(group.title)}</small>
          <div class="account-center-tabs">
          ${group.providers.map(p => {
            const cnt = visibleAccounts.filter(a => a.providerId === p.id).length;
            return `<button type="button" class="acct-prov-tab ${activeTab === p.id ? 'active' : ''}" data-connect-tab="${esc(p.id)}">
              <span class="acct-prov-tab-icon">${brandIcon(p.id)}</span>
              <span>${esc(accountProviderTitle(p))}</span>
              ${cnt > 0 ? `<span class="acct-prov-tab-count">${cnt}</span>` : ''}
            </button>`;
          }).join('')}
          </div>
        </section>`).join('')}
      ${!adapter.demo ? `<label class="muted"><input type="checkbox" id="showMockAccountUI" ${allowMockAccountUI() ? 'checked' : ''}> ${esc(t('accounts.showMock'))}</label>` : ''}
    </div>

    <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
      <strong style="font-size:13px">${esc(activeProv ? t('modal.connect.providerAccountsCount', { provider: activeProv.name, count: filteredAccounts.length }) : t('modal.connect.allAccountsCount', { count: filteredAccounts.length }))}</strong>
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
        ${adapter.demo ? '' : `<button type="button" class="btn sm" data-auto-detect-accts="1">${esc(t('btn.detectAccounts'))}</button>`}
        ${!adapter.demo && activeTab === 'claude-code' ? `<button type="button" class="btn sm" data-claude-runtime-check="1" aria-haspopup="dialog">${getLocale() === 'en' ? 'Check isolation (free)' : '检查隔离环境（免费）'}</button>` : ''}
        ${activeTab !== 'mock'
          ? (activeProv
            ? `<button type="button" class="btn primary sm" data-start-connect-provider="${esc(activeProv.id)}">${esc(t('btn.connectProvider', { provider: activeProv.name }))}${modeSuffix()}</button>`
            : `<button type="button" class="btn primary sm" data-toggle-add-acct-form="1">${ui.connectFlow?.step === 'choose_provider' ? t('btn.hideProviders') : `${esc(t('btn.connectAccount'))}${modeSuffix()}`}</button>`)
          : ''}
      </div>
    </div>

    ${renderConnectFlowPanel()}
    ${activeTab === 'deepseek-harness' && !filteredAccounts.some(acc => acc.status !== 'disconnected')
      ? `<small>${esc(t('accounts.dsh.billing'))} ${esc(t('accounts.dsh.paygDisabled'))}</small>` : ''}

    <div style="display:grid;gap:10px">
      ${filteredAccounts.length ? filteredAccounts.map(acc => {
        const prov = adapter.getProvider(acc.providerId);
        const cls = acc.status === 'quota_exhausted' ? 'exhausted' : acc.status === 'disconnected' ? 'disconnected' : '';
        const isCurrentPicked = pk && acc.id === currentSelectedId;
        const isDuplicateInRole = pk && pk.slot === 'backup' && usedOtherIds.has(acc.id);
        const canPick = pk && acc.status !== 'disconnected' && !isDuplicateInRole;
        const dsh = acc.providerId === 'deepseek-harness';
        const acpProbe = acc.providerId === 'antigravity' ? ui.acpProbes.get(acc.id) : null;
        return `
          <article class="account-card ${cls}" style="${isCurrentPicked ? 'border-color:var(--green);background:#f7fcf9' : ''}">
            <div class="account-card-top">
              <div class="account-card-id">
                ${accountAvatarHtml(acc, acc.providerId, 'lg')}
                <div class="account-card-meta">
                  <strong>
                    <span>${esc(acc.alias)}</span>
                    ${dsh && acc.status === 'connected'
                      ? `<span class="status-pill neutral">${esc(t('accounts.dsh.modelCount', { count: acc.models?.length ?? 0 }))}</span>`
                      : accountStatusBadge(acc)}
                    <span class="base-role-chip">${esc(acc.apiConfig?.preset ? apiPresetTitle(acc.apiConfig.preset, adapter.getState().compatiblePresets?.[acc.apiConfig.preset]) : prov?.name || acc.providerId)} · ${esc(billingLabel(billingTypeOf(acc)))}</span>
                  </strong>
                  <small>${esc(joinMeta(acc.maskedEmail, acc.googleAvatarUrl ? t('modal.connect.googlePhoto', { suffix: modeSuffix() }) : t('modal.connect.initialAvatar')))}</small>
                </div>
              </div>
              <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
                ${pk ? (isCurrentPicked
                  ? `<span class="demo-pill">${esc(t('modal.connect.currentlySelected'))}</span>`
                  : isDuplicateInRole
                    ? `<span class="base-role-chip">${esc(t('modal.connect.alreadyInList'))}</span>`
                    : canPick
                      ? `<button type="button" class="btn primary xs" data-pick-account="${esc(acc.id)}">${esc(t('btn.selectAccount'))}</button>`
                      : '') : ''}
                ${acc.providerId === 'mock' ? '' : `<button type="button" class="btn xs" data-edit-acct="${esc(acc.id)}">${esc(t('btn.editNote'))}</button>`}
                ${acc.providerId === 'mock' ? '' : acc.status === 'disconnected'
                  ? `<button type="button" class="btn primary xs" data-reauth-acct="${esc(acc.id)}">${esc(t('btn.reconnect'))}${modeSuffix()}</button>
                     <button type="button" class="btn danger xs" data-delete-acct="${esc(acc.id)}">${esc(t('btn.delete'))}</button>`
                  : `<button type="button" class="btn xs" data-reauth-acct="${esc(acc.id)}">${esc(t('btn.reauthorize'))}${modeSuffix()}</button>
                     ${adapter.demo ? '' : `<button type="button" class="btn xs" data-readiness="${esc(acc.id)}">${getLocale()==='en'?'Check sign-in & sessions':'检查登录与对话'}</button>
                       <button type="button" class="btn xs" data-refresh-acct="${esc(acc.id)}">${esc(t('btn.refreshModels'))}</button>
                       ${acc.providerId === 'antigravity' && ['connected', 'quota_exhausted'].includes(acc.status) ? `<button type="button" class="btn xs" data-probe-acp="${esc(acc.id)}" ${acpProbe?.state === 'probing' ? 'disabled' : ''}>${esc(acpProbe?.state === 'probing' ? t('accounts.acpProbing') : t('accounts.acpProbe'))}</button>` : ''}
                       <button type="button" class="btn xs" data-google-avatar="${esc(acc.id)}">${esc(t('btn.authorizeAvatar'))}</button>
                       ${googleAvatarFallbacks.has(acc.id) ? `<button type="button" class="btn xs" data-copy-login-url="${esc(googleAvatarFallbacks.get(acc.id))}">${esc(t('btn.copySignIn'))}</button>` : ''}`}
                     ${acc.status === 'reauth_needed'
                       ? `<button type="button" class="btn danger xs" data-delete-acct="${esc(acc.id)}">${esc(t('btn.delete'))}</button>`
                       : `<button type="button" class="btn danger xs" data-disconnect-acct="${esc(acc.id)}">${esc(t('btn.disconnect'))}</button>`}`}
              </div>
            </div>
            ${acc.userNote ? `<div class="acct-user-note">${esc(t('modal.connect.notePrefix', { note: acc.userNote }))}</div>` : ''}
            ${dsh && acc.status !== 'disconnected' ? deepseekHarnessStatusHtml(ui.agentAdapters?.adapters?.find?.(item => item.id === acc.providerId)) : ''}
            ${acc.status === 'disconnected' ? '' : agentCheckHtml(acc.providerId)}
            ${acpProbe ? `<div style="margin-top:6px;padding:6px 10px;border-radius:8px;font-size:12px;line-height:1.45;${acpProbe.state === 'ok' ? 'background:var(--green-soft);border:1px solid var(--green-border);color:var(--green)' : acpProbe.state === 'error' ? 'background:var(--red-soft);border:1px solid var(--red-border);color:#9b2424' : 'background:var(--bg-subtle);border:1px solid var(--border);color:var(--text-secondary)'}" role="${acpProbe.state === 'error' ? 'alert' : 'status'}">${esc(acpProbe.state === 'probing' ? t('accounts.acpProbingDetail') : acpProbe.state === 'ok' ? t('accounts.acpOk', { agent: acpProbe.agentName || 'Antigravity', version: acpProbe.protocolVersion || '-', ms: acpProbe.durationMs ?? 0 }) : t('accounts.acpFailed', { error: acpProbe.error || '' }))}</div>` : ''}
            <div class="account-card-foot">
              <span>${esc(formatAccountQuotaFoot(acc))}</span>
              <span>${esc(acc.authNote && localizedResponseMessage(acc.authNote,
                acc.status === 'reauth_needed' ? 'modal.connect.reauthHint' : 'accountStatus.' + acc.status))}</span>
            </div>
          </article>
        `;
      }).join('') : `
        <div class="preview-box" style="align-items:center;text-align:center;padding:22px 16px">
          <strong style="font-size:13.5px">${esc(activeProv ? t('modal.connect.emptyProviderTitle', { provider: activeProv.name }) : t('modal.connect.emptyAllTitle'))}</strong>
          <span style="font-size:12px;color:var(--text-muted)">${esc(activeProv
            ? t('modal.connect.emptyProviderHint', { provider: activeProv.name })
            : t('modal.connect.emptyAllHint'))}</span>
        </div>
      `}
    </div>
    ${activeTab === 'all' && !pk ? configAgentsHtml() : ''}

    <div class="modal-actions">
      ${pk && pk.prefixKey === 'memberModal'
        ? `<button type="button" class="btn" data-close-picker-back="1">${esc(t('btn.backToAccounts'))}</button>`
        : `<button type="button" class="btn primary" data-close-modal="1">${pk ? t('btn.cancelSelection') : t('btn.doneReturn')}</button>`}
    </div>
  `);
}

function renderMemberAccountsModal() {
  const d = ui.memberAccountsDraft;
  if (!d) return;
  openModal(t('modal.memberAccounts.title', { name: esc(d.displayName), suffix: modeSuffix() }), `
    <form id="member-accounts-modal-form" data-pid="${esc(d.projectId)}" data-mid="${esc(d.memberId)}" style="display:grid;gap:14px">
      ${renderRoleAccountPickerHtml(d, 'memberModal', t('modal.memberAccounts.pickerLabel'))}
      <div class="modal-actions">
        <button type="button" class="btn" data-close-modal="1">${esc(t('btn.cancel'))}</button>
        <button type="submit" class="btn primary">${esc(t('btn.saveAccounts'))}${modeSuffix()}</button>
      </div>
    </form>
  `);
}

function openMemberAccountsModal(projectId, memberId) {
  const proj = adapter.getProject(projectId);
  const m = proj?.members.find(x => x.id === memberId);
  if (!m) return;
  const existingBackups = m.backups?.length ? m.backups : (m.backup ? [m.backup] : []);
  ui.memberAccountsDraft = {
    projectId,
    memberId,
    displayName: m.displayName,
    providerId: m.providerId,
    accountId: m.accountId,
    modelId: m.modelId,
    effort: m.effort,
    backups: existingBackups.map(b => ({ ...b })),
  };
  ui.accountPicker = null;
  renderMemberAccountsModal();
}

let memorySearchTimer = null;

function clearSettingsModalState() {
  if (memorySearchTimer) {
    clearTimeout(memorySearchTimer);
    memorySearchTimer = null;
  }
  ui.settingsModal = null;
}

function formatMemoryTime(iso) {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return new Intl.DateTimeFormat('zh-CN', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(d);
  } catch {
    return '';
  }
}

function createSettingsModalState(tab = 'profile') {
  return {
    tab: tab === 'memory' ? 'memory' : 'profile',
    memories: [],
    query: '',
    loading: false,
    saving: false,
    error: '',
    editorMode: null,
    editingId: null,
    draftContent: '',
    draftScope: 'global',
    draftProjectId: ui.projectId || '',
    draftEnabled: true,
    confirmDeleteId: null,
    searchSeq: 0,
    togglingId: null,
  };
}

function memoryScopeBadgeHtml(entry) {
  if (entry.scope === 'project') {
    const proj = entry.projectId ? adapter.getProject(entry.projectId) : null;
    const label = proj ? `项目 · ${proj.name}` : `项目 · ${entry.projectId || '未知项目'}`;
    return `<span class="memory-badge is-project" title="${esc(label)}">${esc(label)}</span>`;
  }
  return '<span class="memory-badge is-global">全局</span>';
}

function renderMemoryStatsText(sm) {
  const total = sm.memories.length;
  const enabledCount = sm.memories.filter(item => item.enabled).length;
  if (sm.query.trim()) return `匹配 ${total} 条 · 已启用 ${enabledCount} 条`;
  return `共 ${total} 条 · 已启用 ${enabledCount} 条`;
}

function renderMemoryListHtml(sm) {
  if (sm.loading && !sm.memories.length) {
    return '<div class="memory-empty">正在读取长期记忆…</div>';
  }
  if (!sm.memories.length) {
    if (sm.query.trim()) {
      return `
        <div class="memory-empty">
          <p>未找到包含「${esc(sm.query.trim())}」的记忆。</p>
          <button type="button" class="btn sm" data-memory-clear-search="1">清空搜索</button>
        </div>
      `;
    }
    return `
      <div class="memory-empty">
        <p>还没有长期记忆。你可以在这里手动新增，或在对话中说「记住，xxx」自动沉淀。</p>
        <button type="button" class="btn primary sm" data-memory-new="1">＋ 新增第一条记忆</button>
      </div>
    `;
  }
  return `
    <div class="memory-list">
      ${sm.memories.map(entry => {
        const confirming = sm.confirmDeleteId === entry.id;
        const sourceLabel = entry.source === 'conversation' ? '来自对话' : '手动设置';
        const timeText = formatMemoryTime(entry.updatedAt);
        const busy = sm.togglingId === entry.id || sm.saving;
        return `
          <article class="memory-item ${entry.enabled ? '' : 'is-disabled'}" data-memory-id="${esc(entry.id)}">
            <div class="memory-item-main">
              <div class="memory-item-content">${esc(entry.content)}</div>
              <div class="memory-item-meta">
                ${memoryScopeBadgeHtml(entry)}
                <span class="memory-badge is-source">${sourceLabel}</span>
                <span class="memory-badge ${entry.enabled ? 'is-on' : 'is-off'}">${entry.enabled ? '已启用' : '已停用'}</span>
                ${timeText ? `<span class="memory-time">更新于 ${esc(timeText)}</span>` : ''}
              </div>
            </div>
            <div class="memory-item-actions">
              <label class="memory-toggle-label" title="${entry.enabled ? '点击停用此记忆' : '点击启用此记忆'}">
                <input type="checkbox" data-memory-toggle="${esc(entry.id)}" ${entry.enabled ? 'checked' : ''} ${busy ? 'disabled' : ''}>
                <span>${entry.enabled ? '启用' : '停用'}</span>
              </label>
              <button type="button" class="btn ghost xs" data-memory-edit="${esc(entry.id)}" ${busy ? 'disabled' : ''}>编辑</button>
              ${confirming ? `
                <button type="button" class="btn danger xs" data-memory-confirm-delete="${esc(entry.id)}" ${busy ? 'disabled' : ''}>确认删除</button>
                <button type="button" class="btn ghost xs" data-memory-cancel-delete="1" ${busy ? 'disabled' : ''}>取消</button>
              ` : `
                <button type="button" class="btn ghost xs memory-del-btn" data-memory-delete="${esc(entry.id)}" ${busy ? 'disabled' : ''}>删除</button>
              `}
            </div>
          </article>
        `;
      }).join('')}
    </div>
  `;
}

function renderMemoryEditorHtml(sm) {
  if (!sm.editorMode) return '';
  const st = adapter.getState();
  const projects = st.projects || [];
  const isEdit = sm.editorMode === 'edit';
  const charCount = (sm.draftContent || '').length;
  return `
    <form id="memory-editor-form" class="memory-editor">
      <div class="memory-editor-head">
        <strong>${isEdit ? '编辑长期记忆' : '新增长期记忆'}</strong>
        <button type="button" class="btn ghost xs" data-memory-cancel-edit="1">取消</button>
      </div>
      <label class="input-label">记忆内容 *
        <textarea class="text-input memory-textarea" id="memoryContentInput" rows="3" maxlength="2000" placeholder="例如：输出统一使用简洁中文；优先保持向后兼容，不改动无关模块。" required>${esc(sm.draftContent)}</textarea>
        <span class="memory-char-count" id="memoryCharCount">${charCount} / 2000</span>
      </label>
      <div class="draft-grid-2">
        <label class="input-label">适用范围
          <select class="select-input" id="memoryScopeSelect">
            <option value="global" ${sm.draftScope === 'global' ? 'selected' : ''}>全部项目（全局记忆）</option>
            <option value="project" ${sm.draftScope === 'project' ? 'selected' : ''}>指定项目（可覆盖全局）</option>
          </select>
        </label>
        <label class="input-label" id="memoryProjectField" ${sm.draftScope === 'project' ? '' : 'hidden'}>选择项目
          <select class="select-input" id="memoryProjectSelect" ${sm.draftScope === 'project' ? 'required' : ''}>
            ${projects.length
              ? projects.map(p => `<option value="${esc(p.id)}" ${sm.draftProjectId === p.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')
              : '<option value="">暂无可用项目</option>'}
          </select>
        </label>
      </div>
      <div class="switch-row memory-switch-row">
        <div><strong>立即启用</strong><small>启用后会在适用范围的任务执行时自动注入上下文</small></div>
        <input type="checkbox" id="memoryEnabledInput" ${sm.draftEnabled ? 'checked' : ''}>
      </div>
      <div class="modal-actions" style="padding-top:4px">
        <button type="button" class="btn sm" data-memory-cancel-edit="1" ${sm.saving ? 'disabled' : ''}>取消</button>
        <button type="submit" class="btn primary sm" ${sm.saving ? 'disabled' : ''}>${sm.saving ? '保存中…' : (isEdit ? '保存修改' : '保存记忆')}</button>
      </div>
    </form>
  `;
}

function renderProfileModalBody() {
  const st = adapter.getState();
  const sm = ui.settingsModal || (ui.settingsModal = createSettingsModalState('profile'));
  const tabsHtml = `
    <div class="settings-tabs" role="tablist" aria-label="用户设置页签">
      <button type="button" role="tab" aria-selected="${sm.tab === 'profile'}" class="settings-tab-btn ${sm.tab === 'profile' ? 'active' : ''}" data-settings-tab="profile">个人信息与通知</button>
      <button type="button" role="tab" aria-selected="${sm.tab === 'memory'}" class="settings-tab-btn ${sm.tab === 'memory' ? 'active' : ''}" data-settings-tab="memory">全局记忆</button>
    </div>
  `;

  if (sm.tab === 'memory') {
    return `
      ${tabsHtml}
      <div class="memory-panel">
        <div class="memory-toolbar">
          <div class="memory-search-wrap">
            <input type="search" class="text-input memory-search-input" id="memorySearchInput" value="${esc(sm.query)}" placeholder="搜索记忆内容…" autocomplete="off">
            <button type="button" class="btn ghost xs memory-search-clear" data-memory-clear-search="1" title="清空搜索" ${sm.query ? '' : 'hidden'}>✕</button>
          </div>
          <button type="button" class="btn primary sm" data-memory-new="1">＋ 新增记忆</button>
        </div>
        <div class="memory-subbar">
          <span class="memory-stats" id="memory-stats-badge">${esc(renderMemoryStatsText(sm))}</span>
          <span class="memory-hint">对话中说「记住，xxx」自动保存；说「忘掉这条」自动停用。</span>
        </div>
        ${sm.error ? `<div class="memory-error" role="alert">${esc(sm.error)}</div>` : ''}
        ${renderMemoryEditorHtml(sm)}
        <div id="memory-list-region">${renderMemoryListHtml(sm)}</div>
        <div class="modal-actions" style="justify-content:flex-end;padding-top:4px">
          <button type="button" class="btn" data-close-modal="1">关闭</button>
        </div>
      </div>
    `;
  }

  const draft = sm.profileDraft || null;
  const userName = draft?.name ?? st.user.name;
  const userRole = draft?.roleTitle ?? st.user.roleTitle;
  const showPopup = draft?.showCompletionPopup ?? st.settings.showCompletionPopup;
  const showUnread = draft?.showUnreadBadges ?? st.settings.showUnreadBadges;
  return `
    ${tabsHtml}
    <form id="profile-settings-form" style="display:grid;gap:12px">
      <div class="draft-grid-2">
        <label class="input-label">${esc(t('modal.profile.userName'))}
          <input class="text-input" id="setUserName" maxlength="32" value="${esc(userName)}" required>
        </label>
        <label class="input-label">${esc(t('modal.profile.userRole'))}
          <input class="text-input" id="setUserRole" maxlength="40" value="${esc(userRole)}">
        </label>
      </div>
      <div class="switch-row">
        <div><strong>${esc(t('lang.label'))}</strong><small>${esc(t('lang.desc'))}</small></div>
        ${renderLangSwitchHtml({ variant: 'settings' })}
      </div>
      <div class="switch-row">
        <div><strong>${esc(t('modal.profile.popupTitle'))}</strong><small>${esc(t('modal.profile.popupDesc'))}</small></div>
        <input type="checkbox" id="setShowPopup" ${showPopup ? 'checked' : ''}>
      </div>
      <div class="switch-row">
        <div><strong>${esc(t('modal.profile.unreadTitle'))}</strong><small>${esc(t('modal.profile.unreadDesc'))}</small></div>
        <input type="checkbox" id="setShowUnread" ${showUnread ? 'checked' : ''}>
      </div>
      <div class="modal-actions" style="justify-content:space-between;padding-top:6px">
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button type="button" class="btn sm" data-open-tool="onboarding">${esc(t('modal.profile.viewGuide'))}</button>
          ${adapter.demo ? `<button type="button" class="btn danger sm" data-reset-demo="1">${esc(t('modal.profile.resetDemo'))}</button>` : ''}
        </div>
        <div style="display:flex;gap:8px">
          <button type="button" class="btn" data-close-modal="1">${esc(t('btn.cancel'))}</button>
          <button type="submit" class="btn primary">${esc(t('modal.profile.save'))}</button>
        </div>
      </div>
    </form>
  `;
}

function updateMemoryListRegion() {
  const sm = ui.settingsModal;
  if (!sm || sm.tab !== 'memory') return;
  const region = $('#memory-list-region');
  const stats = $('#memory-stats-badge');
  if (region) region.innerHTML = renderMemoryListHtml(sm);
  if (stats) stats.textContent = renderMemoryStatsText(sm);
}

async function loadSettingsMemories(partialOnly = false) {
  const sm = ui.settingsModal;
  if (!sm) return;
  const seq = ++sm.searchSeq;
  sm.loading = true;
  sm.error = '';
  if (partialOnly) updateMemoryListRegion();
  else renderProfileModal();
  try {
    const list = await adapter.listMemories(sm.query);
    if (!ui.settingsModal || ui.settingsModal.searchSeq !== seq) return;
    ui.settingsModal.memories = Array.isArray(list) ? list : [];
    ui.settingsModal.loading = false;
    if (partialOnly) updateMemoryListRegion();
    else renderProfileModal();
  } catch (err) {
    if (!ui.settingsModal || ui.settingsModal.searchSeq !== seq) return;
    ui.settingsModal.loading = false;
    ui.settingsModal.error = err?.message || '读取长期记忆失败。';
    renderProfileModal();
  }
}

function renderProfileModal() {
  if (!ui.settingsModal) ui.settingsModal = createSettingsModalState('profile');
  openModal(t('modal.profile.title'), renderProfileModalBody());
}

function openProfileModal(tabOrDraft = 'profile') {
  if (tabOrDraft && typeof tabOrDraft === 'object') {
    if (!ui.settingsModal) ui.settingsModal = createSettingsModalState('profile');
    ui.settingsModal.profileDraft = tabOrDraft;
  } else {
    ui.settingsModal = createSettingsModalState(tabOrDraft);
  }
  renderProfileModal();
  if (ui.settingsModal.tab === 'memory') {
    void loadSettingsMemories(false);
  }
}

function openEditAccountModal(accountId) {
  const acc = adapter.getAccount(accountId);
  if (!acc) return;
  const prov = adapter.getProvider(acc.providerId);
  openModal(t('modal.editAccount.title', { alias: esc(acc.alias) }), `
    <form id="edit-account-form" data-account="${esc(acc.id)}" style="display:grid;gap:12px">
      <div class="preview-box" style="display:flex;align-items:center;gap:10px">
        ${accountAvatarHtml(acc, acc.providerId, 'sm')}
        <div>
          <strong style="font-size:13px">${esc(prov?.name || acc.providerId)}</strong>
          <div style="font-size:11.5px;color:var(--text-muted)">${esc(t('modal.editAccount.hint'))}</div>
        </div>
      </div>
      <div class="draft-grid-2">
        <label class="input-label">${esc(t('modal.editAccount.alias'))}
          <input class="text-input" id="editAccAlias" maxlength="40" value="${esc(acc.alias)}" required>
        </label>
        <label class="input-label">${esc(t('modal.editAccount.owner'))}
          <input class="text-input" id="editAccOwner" maxlength="40" value="${esc(acc.ownerName || '')}">
        </label>
      </div>
      <label class="input-label">${esc(t('modal.editAccount.email'))}
        <input class="text-input" id="editAccEmail" maxlength="120" value="${esc(acc.maskedEmail || '')}" placeholder="e.g. zh***72@example.com">
      </label>
      ${acc.providerId === 'compatible-api' ? `<label class="switch-row" style="padding:8px 10px;border:1px solid var(--border);border-radius:9px;background:var(--bg-subtle);cursor:pointer"><div><strong>${esc(t('accounts.compatibleBillingToggle'))}</strong><small>${esc(t('accounts.compatibleBillingHint'))}</small></div><input type="checkbox" id="editAccBillingSubscription" ${acc.billingType === 'subscription' ? 'checked' : ''}></label>` : ''}
      <label class="input-label">${esc(t('modal.editAccount.note'))}
        <input class="text-input" id="editAccNote" maxlength="120" value="${esc(acc.userNote || '')}">
      </label>
      <div class="modal-actions">
        <button type="button" class="btn" data-open-tool="connect">${esc(t('modal.editAccount.backToList'))}</button>
        <button type="submit" class="btn primary">${esc(t('modal.editAccount.save'))}</button>
      </div>
    </form>
  `);
}

function openDeleteProjectModal(pid) {
  const p = adapter.getProject(pid);
  if (!p) return;
  openModal(t('modal.deleteProject.title'), `
    <div style="display:grid;gap:14px">
      <div class="preview-box" style="border-color:var(--red-border);background:var(--red-soft);color:#7c1819">
        <strong>${esc(t('modal.deleteProject.heading', { name: p.name }))}</strong>
        <span style="font-size:12.5px">${esc(t('modal.deleteProject.desc'))}</span>
      </div>
      <div class="modal-actions" style="justify-content:space-between">
        ${p.archived ? '<span></span>' : `<button type="button" class="btn sm" data-archive-instead="${esc(p.id)}">${esc(t('modal.deleteProject.archiveInstead'))}</button>`}
        <div style="display:flex;gap:8px">
          <button type="button" class="btn" data-close-modal="1">${esc(t('btn.cancel'))}</button>
          <button type="button" class="btn danger" data-confirm-delete-project="${esc(p.id)}">${esc(t('modal.deleteProject.confirm'))}</button>
        </div>
      </div>
    </div>
  `);
}

const TOUR_FLOWS = {
  home: [
    {
      selector: '#homeConnectAiBtn',
      placement: 'bottom',
      cue: '↑ 点这里',
      title: '连接 AI 账号',
      desc: '绑定 Codex、Antigravity、API 或本地模型，并自定义账号备注。',
    },
    {
      selector: '#homeNewProjectBtn',
      placement: 'bottom',
      cue: '↑ 点这里',
      title: '新建项目',
      desc: '选好总负责人与备用账号，单人或组队都能直接开工。',
    },
    {
      selector: '#sidebar .project-tree',
      placement: 'right',
      cue: '← 看这里',
      title: '管理项目',
      desc: '点项目右侧「⋯」可置顶、分组、跨项目发消息、归档或删除。',
    },
    {
      selector: '#sidebar .sidebar-tools',
      placement: 'right',
      cue: '← 看这里',
      title: '工具',
      desc: '连接 AI、社交账号、技能库、全局记忆、手机端与引导都收在这里，用时点开。',
      prepare: () => { ui.folds.add('sidebar-tools'); },
    },
    {
      selector: '#sidebar .sidebar-user',
      placement: 'right',
      cue: '← 点这里',
      title: '个人与提醒设置',
      desc: '修改首页用户名、提醒开关，或随时重新打开引导。',
    },
  ],
  'wizard-1': [
    {
      selector: '.role-account-primary-row',
      placement: 'bottom',
      cue: '↑ 在这里选',
      title: '总负责人与主账号',
      desc: '依次选 AI 来源、主账号、具体模型和推理强度；点左侧头像可随时连新号。',
    },
    {
      selector: '.backup-section',
      placement: 'top',
      cue: '↓ 可选兜底',
      title: '添加跨厂商备用账号',
      desc: '默认不设；添加后主账号额度用尽会自动接力，按量付费还可设费用上限。',
    },
    {
      selector: '[data-wizard-next="1"]',
      placement: 'top',
      cue: '↓ 点这里',
      title: '进入下一步',
      desc: '选好总负责人后点这里去填项目名称，往返切换会保留草稿。',
    },
  ],
  'wizard-2': [
    {
      selector: '.wiz-project-card',
      placement: 'bottom',
      cue: '↑ 先命名',
      title: '填写项目名称',
      desc: '起个好认的名字，分组和目标都可以留空。',
    },
    {
      selector: '.wiz-roster-card',
      placement: 'top',
      cue: '↓ 按需加人',
      title: '精简团队名册',
      desc: '默认仅总负责人就能开工；点右上角按需加人，点成员行可展开或收起配置。',
    },
    {
      selector: '[data-wizard-create="1"]',
      placement: 'top',
      cue: '↓ 点这里',
      title: '创建并进入项目',
      desc: '点击立即建好项目，进入工作区发第一条任务。',
    },
  ],
  project: [
    {
      selector: '.browser-tabs',
      placement: 'bottom',
      cue: '↑ 点这里切换',
      title: '思维导图 / 输出页签',
      desc: '随时在协作导图和交付成果之间切换，底部输入草稿与附件都会保留。',
    },
    {
      selector: '.telemetry-strip',
      placement: 'bottom',
      cue: '↑ 看这里',
      title: '状态、预算与账号额度',
      desc: '实时显示运行状态、本轮预算，以及各参与账号的剩余额度。',
    },
    {
      selector: '.mm-node, .mindmap-canvas',
      placement: 'right',
      cue: '← 点节点',
      title: '思维导图协作画布',
      desc: '点任意节点看工作记录、换主备账号或单独交代任务；异常时节点或连线会标红。',
      prepare: () => { ui.tab = 'mindmap'; ui.selectedTarget = null; },
    },
    {
      selector: '.deliverable-card, .output-empty',
      placement: 'bottom',
      cue: '↑ 看成果',
      title: '输出交付卡',
      desc: '任务完成后的正文、文件和审查状态汇总在这里，有新成果时会亮未读绿点。',
      prepare: () => { ui.tab = 'output'; },
    },
    {
      selector: '#project-composer-form',
      placement: 'top',
      cue: '↓ 在这里发任务',
      title: '底部固定输入栏',
      desc: '输入任务、点「＋」加附件，选好本轮预算与权限后直接发送。',
    },
  ],
};

function currentTourContext() {
  if (ui.view === 'project' && ui.projectId) return 'project';
  if (ui.view === 'wizard' && ui.wizard) return ui.wizard.step === 2 ? 'wizard-2' : 'wizard-1';
  return 'home';
}

function startOnboardingTour(step = 0, context = currentTourContext()) {
  closeModal();
  ui.popover = null;
  const flow = TOUR_FLOWS[context] || TOUR_FLOWS.home;
  const idx = Math.max(0, Math.min(flow.length - 1, Number(step) || 0));
  ui.tour = { context, step: idx };
  flow[idx].prepare?.();
  if (window.innerWidth <= 860) {
    if (flow[idx].selector.startsWith('#sidebar')) {
      ui.mobileSidebarOpen = true;
      ui.toolsOpen = false;
    } else if (flow[idx].selector === '#tools-rail') {
      ui.mobileSidebarOpen = false;
      ui.toolsOpen = true;
    } else {
      ui.mobileSidebarOpen = false;
      ui.toolsOpen = false;
    }
  }
  render();
}

function closeOnboardingTour(markDone = false) {
  ui.tour = null;
  renderTour();
  if (markDone) void adapter.updateUserAndSettings({ onboardingDone: true }).catch(() => {});
}

function renderTour() {
  const layer = $('#tour-layer');
  if (!layer) return;
  const flow = ui.tour ? TOUR_FLOWS[ui.tour.context] : null;
  if (!ui.tour || !flow || ui.tour.step < 0 || ui.tour.step >= flow.length) {
    layer.hidden = true;
    layer.innerHTML = '';
    return;
  }
  const idx = ui.tour.step;
  const step = flow[idx];
  const target = $(step.selector);
  if (!target) {
    layer.hidden = true;
    layer.innerHTML = '';
    return;
  }

  target.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  const r = target.getBoundingClientRect();
  const pad = 6;
  const spotLeft = Math.max(4, r.left - pad);
  const spotTop = Math.max(4, r.top - pad);
  const spotW = Math.min(window.innerWidth - spotLeft - 4, Math.max(36, r.width + pad * 2));
  const spotH = Math.min(window.innerHeight - spotTop - 4, Math.max(32, r.height + pad * 2));

  const isFirst = idx === 0;
  const isLast = idx === flow.length - 1;
  layer.hidden = false;
  layer.innerHTML = `
    <div class="tour-click-shield" data-tour-close="1"></div>
    <div class="tour-spotlight" style="left:${spotLeft}px;top:${spotTop}px;width:${spotW}px;height:${spotH}px"></div>
    <aside class="tour-popover" id="tourPopover" data-place="${step.placement}" role="dialog" aria-label="${esc(t('tour.aria'))}">
      <span class="tour-arrow" id="tourArrow" aria-hidden="true"></span>
      <div class="tour-badge-row">
        <span class="tour-step-tag">${esc(step.cue)} · ${idx + 1} / ${flow.length}</span>
        <button type="button" class="btn ghost xs" data-tour-close="1" aria-label="${esc(t('tour.closeAria'))}">✕</button>
      </div>
      <div class="tour-title">${esc(step.title)}</div>
      <div class="tour-desc">${esc(step.desc)}</div>
      <div class="tour-actions">
        <button type="button" class="btn ghost xs" data-tour-close="1">${esc(t('tour.skip'))}</button>
        <div style="display:flex;gap:6px">
          ${!isFirst ? `<button type="button" class="btn xs" data-tour-step="${idx - 1}">${esc(t('tour.prev'))}</button>` : ''}
          ${isLast
            ? `<button type="button" class="btn primary xs" data-tour-finish="1">${esc(t('tour.done'))}</button>`
            : `<button type="button" class="btn primary xs" data-tour-step="${idx + 1}">${esc(t('tour.next'))}</button>`}
        </div>
      </div>
    </aside>
  `;

  const pop = $('#tourPopover');
  const arrow = $('#tourArrow');
  if (!pop || !arrow) return;
  const pw = pop.offsetWidth || 284;
  const ph = pop.offsetHeight || 156;
  const gap = 14;
  const vw = window.innerWidth;
  const vh = window.innerHeight;

  let place = step.placement;
  if (place === 'right' && spotLeft + spotW + gap + pw > vw - 10) place = spotLeft - gap - pw > 10 ? 'left' : 'bottom';
  if (place === 'left' && spotLeft - gap - pw < 10) place = spotLeft + spotW + gap + pw < vw - 10 ? 'right' : 'bottom';
  if (place === 'bottom' && spotTop + spotH + gap + ph > vh - 10) place = 'top';
  if (place === 'top' && spotTop - gap - ph < 10) place = 'bottom';

  let left = spotLeft;
  let top = spotTop + spotH + gap;
  if (place === 'bottom') {
    left = spotLeft + spotW / 2 - pw / 2;
    top = spotTop + spotH + gap;
  } else if (place === 'top') {
    left = spotLeft + spotW / 2 - pw / 2;
    top = spotTop - ph - gap;
  } else if (place === 'right') {
    left = spotLeft + spotW + gap;
    top = spotTop + spotH / 2 - ph / 2;
  } else if (place === 'left') {
    left = spotLeft - pw - gap;
    top = spotTop + spotH / 2 - ph / 2;
  }

  left = Math.max(12, Math.min(vw - pw - 12, left));
  top = Math.max(12, Math.min(vh - ph - 12, top));
  pop.dataset.place = place;
  pop.style.left = `${Math.round(left)}px`;
  pop.style.top = `${Math.round(top)}px`;

  if (place === 'bottom' || place === 'top') {
    const targetCenterX = spotLeft + spotW / 2;
    const arrowX = Math.max(18, Math.min(pw - 30, targetCenterX - left - 6));
    arrow.style.left = `${Math.round(arrowX)}px`;
    arrow.style.top = '';
  } else {
    const targetCenterY = spotTop + spotH / 2;
    const arrowY = Math.max(18, Math.min(ph - 30, targetCenterY - top - 6));
    arrow.style.top = `${Math.round(arrowY)}px`;
    arrow.style.left = '';
  }
}

function openAgentsModal() {
  const dynamicTemplates = ['REVIEWER', 'LEADER', 'PARTICIPANT'].flatMap(role =>
    getDynamicRecommendations(role).slice(0, 2).map(rc => ({ ...rc, roleLabel: getRoleLabel(role) || BASE_ROLE_META[role].label }))
  );
  openModal(t('modal.agents.title', { suffix: modeSuffix() }), `
    <div style="display:grid;gap:9px">
      ${dynamicTemplates.length ? dynamicTemplates.map(a => `
        <div class="preview-box">
          <div style="display:flex;justify-content:space-between;gap:8px;align-items:center">
            <strong>${esc(a.displayName)}</strong>
            <span class="field-hint">${esc(joinMeta(a.providerName, a.modelName))}</span>
          </div>
          <span style="font-size:12.5px;color:var(--text-secondary)">${esc(a.responsibility)}</span>
        </div>
      `).join('') : `<div class="preview-box"><span style="font-size:12.5px;color:var(--text-secondary)">${esc(t('modal.agents.empty'))}</span></div>`}
    </div>
    <div class="modal-actions"><button type="button" class="btn primary" data-close-modal="1">${esc(t('btn.close'))}</button></div>
  `);
}

function renderMobileStatus(panel, status) {
  const intlLocale = getIntlLocale();
  const expiry = status.codeExpiresAt && new Date(status.codeExpiresAt).toLocaleTimeString(intlLocale);
  panel.innerHTML = `
    <div class="preview-box">
      <strong>${esc(t('modal.mobile.lanStatus', { state: status.enabled ? t('modal.mobile.stateEnabled') : t('modal.mobile.stateDisabled'), port: status.port }))}</strong>
      <p>${esc(status.enabled ? t('modal.mobile.enabledDesc') : t('modal.mobile.disabledDesc'))}</p>
      ${status.enabled ? (status.urls.length
        ? status.urls.map(url => `<code class="mobile-access-url">${esc(url)}</code>`).join('')
        : `<p>${esc(t('modal.mobile.noIpv4'))}</p>`) : ''}
    </div>
    ${status.enabled ? `
      <div class="preview-box">
        <div class="mobile-share-row">
          <strong>${esc(t('modal.mobile.pairingCodeTitle'))}</strong>
          <button type="button" class="btn sm" data-mobile-action="code">${esc(t('btn.newPairingCode'))}</button>
        </div>
        ${status.code ? `<code class="mobile-pairing-code">${esc(status.code)}</code><span class="field-hint">${esc(t('modal.mobile.pairingExpiry', { time: expiry }))}</span>`
          : `<span class="field-hint">${esc(status.codeLocked ? t('modal.mobile.pairingLocked') : t('modal.mobile.pairingNone'))}</span>`}
      </div>
      <div class="preview-box">
        <div class="mobile-share-row">
          <strong>${esc(t('modal.mobile.pairedDevicesTitle'))}</strong>
          ${status.sessions.length ? `<button type="button" class="btn sm" data-mobile-action="revoke" data-mobile-all="1">${esc(t('btn.revokeAll'))}</button>` : ''}
        </div>
        ${status.sessions.length ? status.sessions.map(session => `
          <div class="mobile-share-row">
            <span>${esc(session.deviceName)}<br><small class="field-hint">${esc(t('modal.mobile.lastSeen', { time: new Date(session.lastSeenAt).toLocaleString(intlLocale) }))}</small></span>
            <button type="button" class="btn sm" data-mobile-action="revoke" data-mobile-session="${esc(session.id)}">${esc(t('btn.revoke'))}</button>
          </div>`).join('') : `<span class="field-hint">${esc(t('modal.mobile.noPairedDevices'))}</span>`}
      </div>` : ''}
    <div class="modal-actions">
      <button type="button" class="btn" data-mobile-action="status">${esc(t('modal.mobile.refresh'))}</button>
      <button type="button" class="btn ${status.enabled ? '' : 'primary'}" data-mobile-action="${status.enabled ? 'disable' : 'enable'}">
        ${esc(status.enabled ? t('modal.mobile.disable') : t('modal.mobile.enable'))}
      </button>
    </div>`;
}

async function updateMobileStatus(panel, action = 'status', input = {}) {
  if (panel.dataset.busy) return;
  panel.dataset.busy = '1';
  for (const button of panel.querySelectorAll('button')) button.disabled = true;
  try {
    const options = action === 'status' ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
    };
    const res = await fetch(`/api/mobile/${action}`, { ...options, cache: 'no-store' });
    const status = await res.json();
    if (!res.ok) throw new Error(status.error || t('modal.mobile.updateFailed'));
    if (panel.isConnected) renderMobileStatus(panel, status);
  } catch (error) {
    if (!panel.isConnected) return;
    if (!panel.querySelector('button')) {
      panel.innerHTML = `<button type="button" class="btn" data-mobile-action="status">${esc(t('btn.retry'))}</button>`;
    }
    notify(localizedResponseMessage(error.message, action === 'enable' ? 'modal.mobile.enableFailed' : 'modal.mobile.updateFailed'));
  } finally {
    delete panel.dataset.busy;
    for (const button of panel.querySelectorAll('button')) button.disabled = false;
  }
}

async function showRemoteMobilePairing(panel) {
  let rendered = '';
  let busy = false;
  let qr;
  const invoke = async (action, input = {}) => {
    if (busy || !panel.isConnected) return;
    busy = true;
    try {
      const response = await fetch('/api/mobile/remote/' + action, action === 'status' ? { cache: 'no-store' } : {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
      });
      const status = await response.json();
      if (!response.ok) throw new Error(status.error || t('modal.mobile.updateFailed'));
      if (!panel.isConnected || (action === 'status' && rendered === JSON.stringify(status))) return;
      rendered = JSON.stringify(status);
      if (status.invite) qr ??= (await import('/mesh-qr.js')).default;
      let pairingImage = '';
      if (status.invite) {
        const symbol = qr(0, 'M');
        symbol.addData(status.invite, 'Byte');
        symbol.make();
        pairingImage = symbol.createDataURL(4, 16);
      }
      panel.innerHTML = `<div class="preview-box">
        <strong>${esc(t('modal.mobile.remoteTitle'))}</strong>
        <p>${esc(t(status.device ? (status.online ? 'modal.mobile.remoteConnected' : 'modal.mobile.remoteReconnecting')
          : status.configured ? 'modal.mobile.remoteScan' : 'modal.mobile.remoteUnavailable'))}</p>
        ${status.device ? `<p>${esc(status.device)}</p>` : ''}
        ${pairingImage ? `<img class="remote-mobile-qr" alt="${esc(t('modal.mobile.remoteScan'))}" src="${esc(pairingImage)}">
          <div class="modal-actions"><button class="btn sm" id="remote-copy" type="button">${esc(t('modal.mobile.remoteCopy'))}</button></div>` : ''}
        ${status.pending ? `<p>${esc(status.pending.name)}</p><button class="btn primary sm" id="remote-approve" type="button">${esc(t('modal.mobile.remoteApprove'))}</button>` : ''}
        ${status.configured && !status.device ? `<button class="btn sm" id="remote-invite" type="button">${esc(t('modal.mobile.remoteGenerate'))}</button>` : ''}
        ${status.enabled ? `<button class="btn sm" id="remote-revoke" type="button">${esc(t('btn.revoke'))}</button>` : ''}
      </div>`;
      panel.querySelector('#remote-invite')?.addEventListener('click', () => { void invoke('invite'); });
      panel.querySelector('#remote-approve')?.addEventListener('click', () => { void invoke('approve', { deviceId: status.pending.id }); });
      panel.querySelector('#remote-revoke')?.addEventListener('click', () => { void invoke('revoke'); });
      panel.querySelector('#remote-copy')?.addEventListener('click', async () => {
        try { await navigator.clipboard.writeText(status.invite); }
        catch (error) { notify(error.message || t('modal.mobile.updateFailed')); }
      });
    } catch (error) {
      if (action !== 'status' || !rendered) notify(error.message || t('modal.mobile.updateFailed'));
    } finally {
      busy = false;
    }
  };
  await invoke('status');
  const monitor = setInterval(() => {
    if (!panel.isConnected) clearInterval(monitor);
    else void invoke('status');
  }, 1500);
}

function openMobileInstallModal() {
  if (adapter.demo) {
    openModal(t('modal.mobile.title'), `<p>${esc(t('modal.mobile.demoHint'))}</p><div class="modal-actions"><a class="btn primary" href="/">${esc(t('modal.mobile.openProd'))}</a></div>`);
    return;
  }
  openModal(t('modal.mobile.title'), `<div id="remote-mobile-panel"></div>
    <div id="mobile-share-panel" class="mobile-share-panel" aria-live="polite">${esc(t('modal.mobile.loading'))}</div>`);
  void showRemoteMobilePairing($('#remote-mobile-panel'));
  return updateMobileStatus($('#mobile-share-panel'));
}

function openCrossProjectModal(fromProjectId, defaultTargetId = '') {
  const st = adapter.getState();
  const fromProj = adapter.getProject(fromProjectId);
  const targets = st.projects.filter(p => p.id !== fromProjectId && !p.archived);
  if (!fromProj || fromProj.archived || !targets.length) return notify(t('modal.cross.noTargets'));
  const selectedTarget = targets.find(t => t.id === defaultTargetId) || targets[0];
  openModal(t('modal.cross.title', { suffix: modeSuffix(), project: esc(fromProj.name) }), `
    <form id="cross-msg-form" data-from-proj="${esc(fromProj.id)}" style="display:grid;gap:12px">
      <label class="input-label">${esc(t('modal.cross.targetLabel'))}
        <select class="select-input" id="crossTargetId">${targets.map(item => `<option value="${esc(item.id)}" ${item.id === selectedTarget.id ? 'selected' : ''}>${esc(item.name)}</option>`).join('')}</select>
      </label>
      <label class="input-label">${esc(t('modal.cross.contentLabel'))}
        <textarea class="textarea-input" id="crossMsgContent" rows="3" required>${adapter.demo ? esc(t('modal.cross.demoMsg', { project: fromProj.name })) : ''}</textarea>
      </label>
      <div class="preview-box">
        <strong style="font-size:12px;color:var(--green)">${esc(t('modal.cross.previewHeading'))}</strong>
        <div><strong id="crossPrevTarget">${esc(selectedTarget.name)}</strong> · <strong>${esc(fromProj.name)}</strong></div>
        <div id="crossPrevBody" style="color:var(--text-secondary)">${adapter.demo ? esc(t('modal.cross.demoMsg', { project: fromProj.name })) : ''}</div>
      </div>
      <div class="modal-actions"><button type="button" class="btn" data-close-modal="1">${esc(t('btn.cancel'))}</button><button type="submit" class="btn primary">${esc(t('modal.cross.confirm', { suffix: modeSuffix() }))}</button></div>
    </form>
  `);
}

function openRenameProjectModal(pid) {
  const p = adapter.getProject(pid);
  if (!p) return;
  openModal(t('modal.renameProject.title'), `<form id="rename-proj-form" data-pid="${esc(p.id)}" style="display:grid;gap:12px"><label class="input-label">${esc(t('modal.renameProject.label'))}<input class="text-input" id="renameProjInput" maxlength="60" value="${esc(p.name)}" required></label><div class="modal-actions"><button type="button" class="btn" data-close-modal="1">${esc(t('btn.cancel'))}</button><button type="submit" class="btn primary">${esc(t('btn.save'))}</button></div></form>`);
}

function openMoveGroupModal(pid) {
  const st = adapter.getState();
  const p = adapter.getProject(pid);
  if (!p) return;
  openModal(t('modal.moveGroup.title', { name: esc(p.name) }), `<form id="move-group-form" data-pid="${esc(p.id)}" style="display:grid;gap:12px"><label class="input-label">${esc(t('modal.moveGroup.label'))}<select class="select-input" id="moveGroupSelect"><option value="" ${!p.groupId ? 'selected' : ''}>${esc(t('sidebar.ungrouped'))}</option>${st.groups.map(g => `<option value="${esc(g.id)}" ${g.id === p.groupId ? 'selected' : ''}>${esc(g.name)}</option>`).join('')}</select></label><div class="modal-actions"><button type="button" class="btn" data-close-modal="1">${esc(t('btn.cancel'))}</button><button type="submit" class="btn primary">${esc(t('modal.moveGroup.confirm'))}</button></div></form>`);
}

function openNewGroupModal() {
  openModal(t('modal.newGroup.title'), `<form id="new-group-form" style="display:grid;gap:12px"><label class="input-label">${esc(t('modal.newGroup.label'))}<input class="text-input" id="newGroupName" maxlength="30" placeholder="${esc(t('modal.newGroup.placeholder'))}" required></label><div class="modal-actions"><button type="button" class="btn" data-close-modal="1">${esc(t('btn.cancel'))}</button><button type="submit" class="btn primary">${esc(t('modal.newGroup.confirm'))}</button></div></form>`);
}

function openRenameMemberModal(projectId, memberId) {
  const m = adapter.getProject(projectId)?.members.find(x => x.id === memberId);
  if (!m) return;
  const roleLabel = getRoleLabel(m.baseRole) || (BASE_ROLE_META[m.baseRole] || BASE_ROLE_META.PARTICIPANT).label;
  openModal(t('modal.renameMember.title'), `<form id="edit-member-profile-form" data-pid="${esc(projectId)}" data-mid="${esc(memberId)}" style="display:grid;gap:12px"><div class="base-role-chip" style="width:fit-content">${esc(t('modal.renameMember.roleFixed', { role: roleLabel }))}</div><label class="input-label">${esc(t('modal.renameMember.name'))}<input class="text-input" id="editMemName" maxlength="40" value="${esc(m.displayName)}" required></label><label class="input-label">${esc(t('modal.renameMember.resp'))}<textarea class="textarea-input" id="editMemResp" rows="3" maxlength="160">${esc(m.responsibility || '')}</textarea></label><div class="modal-actions"><button type="button" class="btn" data-close-modal="1">${esc(t('btn.cancel'))}</button><button type="submit" class="btn primary">${esc(t('modal.renameMember.save'))}</button></div></form>`);
}

function openAddMemberModal(projectId, preRole = 'PARTICIPANT') {
  const st = adapter.getState();
  const proj = adapter.getProject(projectId);
  // Only one independent reviewer per project; leaders and executors may be added repeatedly.
  const reviewerTaken = !mindMapTierCanAdd('REVIEWER', (proj?.members || []).filter(m => m.baseRole === 'REVIEWER').length);
  const roleKey = ['REVIEWER', 'LEADER', 'PARTICIPANT'].includes(preRole) && !(preRole === 'REVIEWER' && reviewerTaken) ? preRole : 'PARTICIPANT';
  const generalMember = proj?.members?.find(m => m.baseRole === 'GENERAL_LEADER');
  const initialName = getRoleLabel(roleKey) || BASE_ROLE_META[roleKey].label;
  const initialResp = getRoleDesc(roleKey) || BASE_ROLE_META[roleKey].desc;
  const recs = getDynamicRecommendations(roleKey, generalMember?.primary || {}, 'team', {
    memberName: initialName,
    memberFunction: initialResp,
    existingMembers: proj?.members || [],
  });
  const best = recs[0];
  const firstAcc = best ? adapter.getAccount(best.accountId) : adapter.getConnectedAccounts()[0];
  const prov = adapter.getProvider(best?.providerId || firstAcc?.providerId || 'codex') || st.providers[0];
  const accts = adapter.getConnectedAccounts(prov.id);
  const selectedAcctId = best?.accountId || firstAcc?.id || accts[0]?.id || '';
  const models = adapter.getModels(prov.id, selectedAcctId);
  const mod = (best?.modelId ? models.find(x => x.id === best.modelId) : null) || models[0] || prov.models[0];
  const selectedEffort = best?.effort || defaultEffortFor(mod);

  openModal(t('modal.addMember.title'), `
    <form id="add-proj-member-form" data-pid="${esc(projectId)}" style="display:grid;gap:12px">
      <div class="draft-grid-2">
        <label class="input-label">${esc(t('modal.addMember.roleType'))}
          <select class="select-input" id="amRole">
            <option value="REVIEWER" ${roleKey === 'REVIEWER' ? 'selected' : ''} ${reviewerTaken ? 'disabled' : ''}>${esc(getRoleLabel('REVIEWER'))}${reviewerTaken ? esc(t('modal.addMember.reviewerTaken')) : ''}</option>
            <option value="LEADER" ${roleKey === 'LEADER' ? 'selected' : ''}>${esc(getRoleLabel('LEADER'))}</option>
            <option value="PARTICIPANT" ${roleKey === 'PARTICIPANT' ? 'selected' : ''}>${esc(getRoleLabel('PARTICIPANT'))}</option>
          </select>
        </label>
        <label class="input-label">${esc(t('modal.addMember.name'))}<input class="text-input" id="amName" maxlength="40" value="${esc(initialName)}" required></label>
      </div>
      <label class="input-label">${esc(t('modal.addMember.resp'))}<input class="text-input" id="amResp" maxlength="160" value="${esc(initialResp)}"></label>
      <div class="am-rec-section">
        <span class="input-label" style="margin-bottom:4px">${esc(t('modal.addMember.recTitle'))}</span>
        <div id="amRecBox">${renderAddMemberRecHtml(recs)}</div>
      </div>
      <div class="draft-grid-2">
        <label class="input-label">${esc(t('modal.addMember.provider'))}<select class="select-input" id="amProv">${st.providers.map(p => `<option value="${esc(p.id)}" ${p.id === prov.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></label>
        <label class="input-label">${esc(t('modal.addMember.account'))}<select class="select-input" id="amAcct">${accts.map(a => `<option value="${esc(a.id)}" ${a.id === selectedAcctId ? 'selected' : ''}>${esc(acctLabel(a))}</option>`).join('')}</select></label>
        <label class="input-label">${esc(t('modal.addMember.model'))}<select class="select-input" id="amModel">${(models.length ? models : prov.models).map(x => `<option value="${esc(x.id)}" ${x.id === mod?.id ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select></label>
        <label class="input-label">${esc(t('modal.addMember.effort'))}<select class="select-input" id="amEffort">${(mod?.efforts || ['default']).map(ef => `<option value="${esc(ef)}" ${ef === selectedEffort ? 'selected' : ''}>${esc(getEffortLabel(ef) || EFFORT_LABELS[ef] || ef)}</option>`).join('')}</select></label>
      </div>
      <div class="modal-actions"><button type="button" class="btn" data-close-modal="1">${esc(t('btn.cancel'))}</button><button type="submit" class="btn primary">${esc(t('modal.addMember.confirm'))}</button></div>
    </form>
  `);
  refreshAddMemberRecommendations(projectId, true);
}

/* ==================== AUTO-STAFFING CANDIDATE POOL ==================== */

// Billing drives the wording: a Claude API key is pay-as-you-go and must never read like the Claude Code subscription.
function staffingPoolBillingLabel(account) {
  const providerId = String(account?.providerId || '');
  const billing = billingTypeOf(account)
    || (providerId.endsWith('-api') ? 'payg' : ['ollama', 'mock'].includes(providerId) ? 'local' : 'subscription');
  if (billing === 'payg') return t('staffingPool.billingPayg');
  if (billing === 'local') return t('staffingPool.billingLocal');
  return t('staffingPool.billingSubscription');
}

function staffingPoolCandidateView(candidate, account, providerName) {
  const model = account?.models?.find(item => item.id === candidate.modelId) || null;
  const efforts = model?.efforts?.length ? model.efforts : ['default'];
  let problem = '';
  if (!account) problem = t('staffingPool.issueMissingAccount');
  else if (account.providerId !== candidate.providerId) problem = t('staffingPool.issueProviderChanged');
  else if (account.status === 'quota_exhausted') problem = t('staffingPool.issueExhausted');
  else if (account.status !== 'connected') problem = t('staffingPool.issueReauth');
  else if (!model || (account.unavailableModels || []).includes(candidate.modelId)) problem = t('staffingPool.issueModel');
  else if (!efforts.includes(candidate.effort)) problem = t('staffingPool.issueEffort');
  const title = [providerName || candidate.providerId, account ? staffingPoolBillingLabel(account) : '',
    account?.alias || '', model?.name || candidate.modelId, getEffortLabel(candidate.effort) || candidate.effort]
    .filter(Boolean).join(' · ');
  return { title, usable: !problem, problem };
}

function renderStaffingPoolModalBody(draft, accounts, providerName) {
  const choices = accounts.filter(item => ['connected', 'quota_exhausted'].includes(item.status) && item.providerId !== 'mock');
  const account = choices.find(item => item.id === draft.accountId) || choices[0] || null;
  const models = account?.models || [];
  const model = models.find(item => item.id === draft.modelId) || models[0] || null;
  const efforts = model?.efforts?.length ? model.efforts : ['default'];
  const effort = efforts.includes(draft.effort) ? draft.effort : efforts.includes('medium') ? 'medium' : efforts[0];
  const views = draft.candidates.map(candidate =>
    staffingPoolCandidateView(candidate, accounts.find(item => item.id === candidate.accountId) || null, providerName(candidate.providerId)));
  const rows = views.map((view, index) => `
    <li class="staffing-pool-item ${view.usable ? '' : 'is-unavailable'}">
      <span class="staffing-pool-item-title">${esc(view.title)}</span>
      <span class="staffing-pool-item-status">${esc(view.usable ? t('staffingPool.usable') : view.problem)}</span>
      <button type="button" class="btn xs ghost" data-staffing-pool-remove="${index}" aria-label="${esc(t('staffingPool.remove'))}">✕</button>
    </li>`).join('');
  const warning = draft.mode !== 'pool' ? ''
    : !views.length ? t('staffingPool.warnEmpty')
      : views.every(view => !view.usable) ? t('staffingPool.warnAllUnavailable') : '';
  const accountOption = item => [providerName(item.providerId), staffingPoolBillingLabel(item), item.alias || item.maskedEmail || item.id.slice(0, 8)]
    .filter(Boolean).join(' · ');
  return `
    <div class="staffing-pool-modal">
      <p class="field-hint">${esc(t('staffingPool.intro'))}</p>
      <fieldset class="staffing-pool-mode">
        <label><input type="radio" name="staffingPoolMode" value="auto" ${draft.mode === 'pool' ? '' : 'checked'}> ${esc(t('staffingPool.modeAuto'))}</label>
        <label><input type="radio" name="staffingPoolMode" value="pool" ${draft.mode === 'pool' ? 'checked' : ''}> ${esc(t('staffingPool.modePool'))}</label>
      </fieldset>
      ${draft.mode === 'pool' ? `<label class="staffing-pool-fill"><input type="checkbox" id="spFillAll" ${draft.fillAll ? 'checked' : ''}> ${esc(t('staffingPool.fillAll'))}</label>`: ''}
      <h3 class="staffing-pool-subtitle">${esc(t('staffingPool.current', { count: views.length }))}</h3>
      ${rows ? `<ul class="staffing-pool-list">${rows}</ul>` : `<p class="field-hint">${esc(t('staffingPool.none'))}</p>`}
      ${warning ? `<p class="staffing-pool-warning" role="alert">${esc(warning)}</p>` : ''}
      <div class="draft-grid-2">
        <label class="input-label">${esc(t('staffingPool.account'))}<select class="select-input" id="spAccount">${choices.length
          ? choices.map(item => `<option value="${esc(item.id)}" ${item.id === account?.id ? 'selected' : ''}>${esc(accountOption(item))}</option>`).join('')
          : `<option value="">${esc(t('staffingPool.noAccounts'))}</option>`}</select></label>
        <label class="input-label">${esc(t('staffingPool.model'))}<select class="select-input" id="spModel">${models.map(item =>
          `<option value="${esc(item.id)}" ${item.id === model?.id ? 'selected' : ''}>${esc(item.name || item.id)}</option>`).join('')}</select></label>
        <label class="input-label">${esc(t('staffingPool.effort'))}<select class="select-input" id="spEffort">${efforts.map(item =>
          `<option value="${esc(item)}" ${item === effort ? 'selected' : ''}>${esc(getEffortLabel(item) || item)}</option>`).join('')}</select></label>
        <div class="input-label staffing-pool-add-cell">
          <button type="button" class="btn sm" data-staffing-pool-add="1" ${account && model ? '' : 'disabled'}>${esc(t('staffingPool.add'))}</button>
        </div>
      </div>
      <div class="modal-actions">
        <button type="button" class="btn" data-close-modal="1">${esc(t('btn.cancel'))}</button>
        <button type="button" class="btn primary" data-staffing-pool-save="1">${esc(t('staffingPool.save'))}</button>
      </div>
    </div>`;
}

function openStaffingPoolModal(projectId) {
  const proj = adapter.getProject(projectId);
  if (!proj) return;
  const pool = proj.staffingPool || { mode: 'auto', candidates: [] };
  ui.staffingPool = {
    projectId, mode: pool.mode === 'pool' ? 'pool' : 'auto', fillAll: pool.fillAll === true,
    candidates: (pool.candidates || []).map(item => ({ providerId: item.providerId, accountId: item.accountId, modelId: item.modelId, effort: item.effort })),
    accountId: '', modelId: '', effort: '',
  };
  renderStaffingPoolModal();
}

/* ==================== REMINDERS ==================== */

// One list for desktop and phone, kept by the server. The countdown uses the server clock (offset), so every screen
// shows the same remaining time. Each reminder pops up once per device; dismissing it anywhere removes it everywhere.
const reminderState = { list: [], offset: 0, loaded: false, error: '', requestId: 0 };

function reminderTargetMs(reminder) {
  return Date.parse(reminder.dueAt) - reminderState.offset;
}

function reminderSidebarButton() {
  const next = reminderState.list.find(item => reminderTargetMs(item) > Date.now());
  const due = reminderState.list.filter(item => reminderTargetMs(item) <= Date.now()).length;
  const label = due ? t('reminders.dueCount', { count: due })
    : next ? t('reminders.next', { countdown: formatDeadlineCountdown(reminderTargetMs(next)) }) : t('reminders.none');
  return `<button type="button" class="btn ghost sidebar-home-btn reminder-sidebar ${due ? 'is-due' : ''}" data-open-reminders="1">
    ⏰ ${esc(t('reminders.title'))}<small ${next && !due ? `data-reminder-countdown="${reminderTargetMs(next)}"` : ''}>${esc(label)}</small></button>`;
}

function remindersBody() {
  const rows = reminderState.list.map(item => {
    const target = reminderTargetMs(item);
    const due = target <= Date.now();
    return `<li class="reminder-item ${due ? 'is-due' : ''}" data-reminder-id="${esc(item.id)}">
      <span class="reminder-item-title">${esc(item.title)}</span>
      <span class="reminder-item-when">${esc(formatDeadlineTime(item.dueAt))}</span>
      <span class="reminder-item-countdown" ${due ? '' : `data-reminder-countdown="${target}"`}>${esc(due ? t('reminders.dueNow') : formatDeadlineCountdown(target))}</span>
      <span class="reminder-item-actions">
        ${due ? `<button type="button" class="btn xs" data-reminder-act="snooze" data-reminder-target="${esc(item.id)}">${esc(t('reminders.snooze'))}</button>` : ''}
        <button type="button" class="btn xs ghost" data-reminder-act="${due ? 'dismiss' : 'delete'}" data-reminder-target="${esc(item.id)}">${esc(due ? t('reminders.dismiss') : t('reminders.delete'))}</button>
      </span>
    </li>`;
  }).join('');
  return `<div class="reminder-modal">
    <p class="field-hint">${esc(t('reminders.intro'))}</p>
    <div class="draft-grid-2">
      <label class="input-label">${esc(t('reminders.what'))}<input class="text-input" id="reminderTitle" maxlength="120" placeholder="${esc(t('reminders.whatPlaceholder'))}"></label>
      <label class="input-label">${esc(t('reminders.minutes'))}<input class="text-input" id="reminderMinutes" type="number" min="1" max="43200" value="30"></label>
      <label class="input-label">${esc(t('reminders.at'))}<input class="text-input" id="reminderAt" type="datetime-local"></label>
      <div class="input-label staffing-pool-add-cell"><button type="button" class="btn sm primary" data-reminder-add="1">${esc(t('reminders.add'))}</button></div>
    </div>
    ${reminderState.error ? `<p class="staffing-pool-warning" role="alert">${esc(reminderState.error)}</p>` : ''}
    <h3 class="staffing-pool-subtitle">${esc(t('reminders.list', { count: reminderState.list.length }))}</h3>
    ${rows ? `<ul class="reminder-list">${rows}</ul>` : `<p class="field-hint">${esc(t('reminders.empty'))}</p>`}
  </div>`;
}

function renderRemindersModal() {
  if (!ui.remindersOpen) return;
  const keep = ['reminderTitle', 'reminderMinutes', 'reminderAt'].map(id => [id, document.getElementById(id)?.value]);
  openModal(esc(t('reminders.title')), remindersBody());
  ui.remindersOpen = true;
  for (const [id, value] of keep) if (value !== undefined && document.getElementById(id)) document.getElementById(id).value = value;
}

function seenReminders() {
  try { return new Set(JSON.parse(localStorage.getItem('mesh.remindersSeen') || '[]')); } catch { return new Set(); }
}

async function refreshReminders() {
  if (adapter.demo || !adapter.listReminders) return;
  const requestId = ++reminderState.requestId;
  try {
    const data = await adapter.listReminders();
    if (requestId !== reminderState.requestId) return;
    reminderState.offset = Date.parse(data.now) - Date.now();
    reminderState.list = data.reminders;
    reminderState.loaded = true;
  } catch {
    return;
  }
  // A reminder pops up once on this device per due time, however often the list is polled.
  const seen = seenReminders();
  for (const item of reminderState.list.filter(entry => reminderTargetMs(entry) <= Date.now())) {
    const key = item.id + '@' + item.dueAt;
    if (seen.has(key)) continue;
    seen.add(key);
    notify(t('reminders.dueToast', { title: item.title }));
  }
  const kept = [...seen].filter(key => reminderState.list.some(item => key === item.id + '@' + item.dueAt));
  localStorage.setItem('mesh.remindersSeen', JSON.stringify(kept));
  const side = document.querySelector('[data-open-reminders]');
  if (side) side.outerHTML = reminderSidebarButton();
  renderRemindersModal();
}

async function reminderCommand(run) {
  reminderState.error = '';
  // A list request started when the modal opened must not overwrite a newer add/delete result.
  reminderState.requestId++;
  try {
    const data = await run();
    if (data?.reminders) {
      reminderState.offset = Date.parse(data.now) - Date.now();
      reminderState.list = data.reminders;
      if ($('#dialog[open] #reminderTitle')) {
        ui.remindersOpen = true;
        renderRemindersModal();
      }
    }
    await refreshReminders();
    return true;
  } catch (error) {
    reminderState.error = error.message;
    renderRemindersModal();
    return false;
  }
}

function updateReminderCountdowns() {
  let crossed = false;
  for (const el of document.querySelectorAll('[data-reminder-countdown]')) {
    const target = Number(el.dataset.reminderCountdown);
    if (!Number.isFinite(target)) continue;
    if (target <= Date.now()) crossed = true;
    const text = formatDeadlineCountdown(target);
    el.textContent = el.closest('.reminder-sidebar') ? t('reminders.next', { countdown: text }) : text;
  }
  if (crossed) void refreshReminders();
}

/* ==================== SELF-UPDATE ==================== */

// Keep watching a release after the dialog closes. Only the watched ID survives a page reload.
const iterationWatchKey = 'mesh.selfIterationId';
const updateState = {
  info: null, check: null, busy: '', error: '', connectionError: '', reconcile: '', timer: null, revision: 0,
  watchedId: null, progressHtml: '',
};
try { updateState.watchedId = sessionStorage.getItem(iterationWatchKey); } catch {}

function iterationAccounts() {
  return adapter.getConnectedAccounts().filter(account =>
    account.status === 'connected' && billingTypeOf(account) === 'subscription'
    && account.providerId && !account.providerId.endsWith('-api') && !['mock', 'ollama'].includes(account.providerId)
    && !['exhausted', 'offline', 'payg', 'local'].includes(accountQuotaStateOf(account)))
    .map(account => ({
      ...account,
      models: (account.models || []).filter(model => model.id && !account.unavailableModels?.includes(model.id)),
    })).filter(account => account.models.length);
}

function iterationRoleFields(role) {
  return `<fieldset class="iteration-role">
    <legend>${esc(t('selfUpdate.' + role))}</legend>
    <div class="draft-grid-2">
      <select class="select-input" data-iteration-account="${role}" aria-label="${esc(t('selfUpdate.account'))}"></select>
      <select class="select-input" data-iteration-model="${role}" aria-label="${esc(t('selfUpdate.model'))}" disabled></select>
    </div>
  </fieldset>`;
}

function selfUpdateFields() {
  return `<div class="self-update-modal">
    <div data-update-progress aria-live="polite">${esc(t('selfUpdate.loading'))}</div>
    <p data-self-update-restarting class="field-hint" role="status" hidden></p>
    <div data-iteration-actions hidden>
      <button type="button" class="btn sm" data-iteration-cancel="1">${esc(t('selfUpdate.cancel'))}</button>
      <span class="field-hint">${esc(t('selfUpdate.cancelHint'))}</span>
    </div>
    <div data-update-fields></div>
    <p class="staffing-pool-warning" role="alert" data-update-error hidden></p>
  </div>`;
}

function updateInputs() {
  return `<details class="self-iteration" hidden>
      <summary data-iteration-open>${esc(t('selfUpdate.iteration'))}</summary>
      <fieldset class="iteration-fields">
        <label class="input-label">${esc(t('selfUpdate.prompt'))}
          <textarea class="textarea-input" id="iterationPrompt" rows="3" maxlength="32000" data-iteration-prompt></textarea>
        </label>
        <p class="field-hint">${esc(t('selfUpdate.roles'))}</p>
        <p class="staffing-pool-warning" data-iteration-empty hidden>${esc(t('selfUpdate.empty'))}</p>
        ${iterationRoleFields('developer')}
        ${iterationRoleFields('reviewer')}
        <label class="iteration-authorization">
          <input type="checkbox" id="iterationAuthorize" data-iteration-authorize>
          ${esc(t('selfUpdate.authorize'))}
        </label>
        <div class="modal-actions">
          <button type="button" class="btn primary" data-iteration-start="1" disabled>${esc(t('selfUpdate.iterate'))}</button>
        </div>
      </fieldset>
    </details>
    <section data-manual-update>
      <h3 class="staffing-pool-subtitle">${esc(t('selfUpdate.manual'))}</h3>
      <label class="input-label">${esc(t('selfUpdate.source'))}
        <input class="text-input" id="selfUpdateSource" value="${esc(localStorage.getItem('mesh.selfUpdateSource') || '')}" placeholder="D:\\AI Studio\\dev\\mesh">
      </label>
      <p class="field-hint">${esc(t('selfUpdate.sourceHint'))}</p>
      <div data-update-inspection></div>
      <div class="modal-actions">
        <button type="button" class="btn" data-self-update-check="1">${esc(t('selfUpdate.check'))}</button>
        <button type="button" class="btn primary" data-self-update-start="1" disabled>${esc(t('selfUpdate.start'))}</button>
      </div>
    </section>`;
}

// Reconcile changed lists without choosing an account or model on the user's behalf.
function iterationOptions(select, label, options) {
  const html = `<option value="">${esc(label)}</option>` +
    options.map(({ id, name }) => `<option value="${esc(id)}">${esc(name || id)}</option>`).join('');
  if (select.options.length === options.length + 1 && options.every((option, i) =>
    select.options[i + 1].value === option.id && select.options[i + 1].textContent === (option.name || option.id))) return;
  const previous = select.value;
  select.innerHTML = html;
  if (options.some(option => option.id === previous)) select.value = previous;
}

function syncIterationChoices() {
  const accounts = iterationAccounts();
  $('[data-iteration-empty]').hidden = Boolean(accounts.length);
  const options = accounts.map(account => ({
    id: account.id,
    name: joinMeta(adapter.getProvider(account.providerId)?.name || account.providerId, acctLabel(account) || account.id),
  }));
  for (const role of ['developer', 'reviewer']) {
    const select = $(`[data-iteration-account="${role}"]`);
    iterationOptions(select, t('selfUpdate.account'), options);
    const account = accounts.find(item => item.id === select.value);
    const models = $(`[data-iteration-model="${role}"]`);
    if (models.dataset.account !== select.value) models.value = '';
    models.dataset.account = select.value;
    models.disabled = !account;
    iterationOptions(models, t('selfUpdate.model'), account?.models || []);
  }
}

function iterationRequest() {
  const prompt = $('#iterationPrompt').value.trim();
  if (!prompt || !$('#iterationAuthorize').checked) return null;
  const accounts = iterationAccounts();
  function binding(role) {
    const accountId = $(`[data-iteration-account="${role}"]`).value;
    const account = accounts.find(item => item.id === accountId);
    const modelId = $(`[data-iteration-model="${role}"]`).value;
    if (!account?.models.some(model => model.id === modelId)) return null;
    return { accountId, providerId: account.providerId, modelId };
  }
  const developer = binding('developer');
  const reviewer = binding('reviewer');
  return developer && reviewer ? { prompt, developer, reviewer, authorize: true } : null;
}

function iterationLabel(iteration) {
  if (iteration.active) return t('selfUpdate.running');
  if (iteration.phase === 'succeeded') return t('selfUpdate.succeeded');
  if (iteration.phase === 'cancelled') return t('selfUpdate.cancelled');
  return t('selfUpdate.failed');
}

function updateRunning(info) {
  return info?.status?.result === 'running' && !info.status.stale;
}

// Compute real overall percentage strictly from recorded steps and byte/file counters.
// Never reaches 100% until the helper confirms the restarted new version passed health checks.
function selfUpdatePercent(status) {
  if (!status || !Array.isArray(status.steps)) return 0;
  if (status.result === 'succeeded') return 100;
  const weights = { inspect: 5, copy: 40, verify: 25, backup: 10, switch: 5, restart: 5, health: 10 };
  let score = 0;
  for (const step of status.steps) {
    const w = weights[step.key];
    if (!w) continue;
    if (step.state === 'done' || step.state === 'skipped') score += w;
    else if (step.state === 'running' && step.total > 0) score += w * Math.min(1, Math.max(0, (step.done || 0) / step.total));
    else if (step.state === 'running') score += w * 0.4;
  }
  return Math.max(0, Math.min(99, Math.round(score)));
}

function sendDesktopNotice(title, body) {
  try {
    if (typeof Notification === 'function' && Notification.permission === 'granted') {
      new Notification(title, { body });
    }
  } catch { /* Desktop notifications are optional. */ }
}

// Every line shown here is what the server or the update helper recorded: copied bytes, verified files, finished steps.
// "Done" appears only when the helper saw the new version answer after the restart.
function selfUpdateProgress(info) {
  const { status, iteration, history } = info;
  const active = updateRunning(info);
  const mb = bytes => (Number(bytes || 0) / 1048576).toFixed(1);
  const parts = [`<p class="field-hint">${esc(t('selfUpdate.current', { version: info.current || RELEASE_VERSION }))}</p>`];
  if (!info.available) parts.push(`<p class="staffing-pool-warning" role="alert">${esc(info.reason)}</p>`);
  if (iteration) {
    const filesLine = Array.isArray(iteration.changedFiles) && iteration.changedFiles.length
      ? `<p class="iteration-meta">${esc(t('selfUpdate.changedFiles', {
        count: iteration.changedFiles.length,
        files: iteration.changedFiles.slice(0, 8).join(', ') + (iteration.changedFiles.length > 8 ? '…' : ''),
      }))}</p>` : '';
    const testLine = iteration.testSummary
      ? `<p class="iteration-meta">${esc(t('selfUpdate.testEvidence', { summary: iteration.testSummary }))}</p>` : '';
    const promptLine = iteration.prompt
      ? `<p class="iteration-meta">${esc(iteration.prompt)}</p>` : '';
    parts.push(`<div class="iteration-progress" data-iteration-phase="${esc(iteration.phase)}" data-iteration-active="${iteration.active}">
      <strong>${esc(iterationLabel(iteration))}</strong>
      ${esc(t('selfUpdate.progress', { from: iteration.from, to: iteration.to }))}
      ${promptLine}
      <p>${esc(iteration.message || iteration.phase)}</p>
      ${filesLine}${testLine}
      ${iteration.projectId && adapter.getProject(iteration.projectId)
        ? `<button type="button" class="btn sm" data-iteration-project="${esc(iteration.projectId)}">${esc(t('selfUpdate.project'))}</button>` : ''}
    </div>`);
  }
  // Don't show a previous release's result as the outcome of an ongoing iteration.
  if (status && (!iteration?.active || active || iteration.phase === 'installing')) {
    const pct = selfUpdatePercent(status);
    const rows = status.steps.filter(step => step.key !== 'rollback' || step.state !== 'pending').map(step => {
      const amount = step.key === 'copy' && step.total ? `${mb(step.done)}/${mb(step.total)} MB`
        : step.key === 'verify' && step.total && step.state === 'running' ? `${step.done || 0}/${step.total}` : '';
      const bar = step.total && step.state === 'running'
        ? `<progress max="${esc(String(step.total))}" value="${esc(String(step.done || 0))}"></progress>` : '';
      return `<li class="self-update-step is-${esc(step.state)}" data-update-step="${esc(step.key)}">
        <span class="self-update-step-state">${esc(t('selfUpdate.state.' + step.state))}</span>
        <span class="self-update-step-label">${esc(t('selfUpdate.step.' + step.key))}</span>
        <span class="self-update-step-detail">${esc([amount, step.detail].filter(Boolean).join(' · '))}</span>${bar}
      </li>`;
    }).join('');
    parts.push(`<h3 class="staffing-pool-subtitle">${esc(t('selfUpdate.progress', { from: status.from, to: status.to }))}</h3>
      <div class="self-update-overall" data-self-update-percent="${pct}">
        <div class="self-update-overall-head">
          <span>${esc(t('selfUpdate.overallProgress', { percent: pct }))}</span>
          <span>${esc(status.from)} → ${esc(status.to)}</span>
        </div>
        <progress max="100" value="${pct}"></progress>
      </div>
      <ol class="self-update-steps">${rows}</ol>`);
    if (status.stale) parts.push(`<p class="staffing-pool-warning" role="alert">${esc(t('selfUpdate.stale'))}</p>`);
    if (!active && !status.stale) {
      const ok = status.result === 'succeeded';
      parts.push(`<p class="${ok ? 'field-hint' : 'staffing-pool-warning'}" role="${ok ? 'status' : 'alert'}" data-self-update-result="${esc(status.result)}">${esc(status.message)}</p>`);
      if (ok) {
        parts.push(`<button type="button" class="btn sm" data-self-update-reload="1">${esc(t('selfUpdate.reload'))}</button>`);
      }
    }
  }
  if (Array.isArray(history) && history.length) {
    const items = history.slice(0, 10).map(item => {
      const label = item.phase === 'succeeded' ? t('selfUpdate.succeeded')
        : item.phase === 'cancelled' ? t('selfUpdate.cancelled') : t('selfUpdate.failed');
      const time = item.finishedAt || item.updatedAt ? new Date(item.finishedAt || item.updatedAt).toLocaleString() : '';
      const files = Array.isArray(item.changedFiles) && item.changedFiles.length
        ? `<div class="iteration-meta">${esc(t('selfUpdate.changedFiles', {
          count: item.changedFiles.length,
          files: item.changedFiles.slice(0, 5).join(', ') + (item.changedFiles.length > 5 ? '…' : ''),
        }))}</div>` : '';
      const evidence = item.testSummary
        ? `<div class="iteration-meta">${esc(t('selfUpdate.testEvidence', { summary: item.testSummary }))}</div>` : '';
      return `<li class="iteration-history-item" data-phase="${esc(item.phase)}">
        <div class="iteration-history-head">
          <strong>${esc(label)} · ${esc(item.from)} → ${esc(item.to)}</strong>
          <span>${esc(time)}</span>
        </div>
        ${item.prompt ? `<div class="iteration-meta">${esc(item.prompt)}</div>` : ''}
        <p>${esc(item.message || '')}</p>
        ${files}${evidence}
      </li>`;
    }).join('');
    parts.push(`<details class="iteration-history">
      <summary>${esc(t('selfUpdate.history', { count: history.length }))}</summary>
      <ul class="iteration-history-list">${items}</ul>
    </details>`);
  }
  return parts.join('');
}

function updateDialogOpen() {
  return Boolean($('#dialog[open] .self-update-modal'));
}

function refreshUpdateButtons() {
  const { info, check, busy, connectionError } = updateState;
  const blocked = Boolean(busy || connectionError || updateState.reconcile || updateRunning(info) || info?.iteration?.active);
  const source = $('#selfUpdateSource').value.trim();
  $('#selfUpdateSource').disabled = Boolean(busy);
  $('button[data-self-update-check]').disabled = blocked || !source;
  $('[data-self-update-start]').disabled = blocked || !check || check.input !== source || Boolean(check.problems.length);
  $('.iteration-fields').disabled = Boolean(busy);
  const start = $('[data-iteration-start]');
  start.disabled = blocked || !iterationRequest();
  start.textContent = t(busy === 'iterate' ? 'selfUpdate.submitting' : 'selfUpdate.iterate');
}

function renderSelfUpdateModal() {
  if (!updateDialogOpen()) return;
  const state = updateState;
  const { info, connectionError, error, busy, check } = state;
  const message = $('[data-update-error]');
  message.textContent = error || (!info ? connectionError : '');
  message.hidden = !message.textContent;
  const reconnect = $('[data-self-update-restarting]');
  reconnect.hidden = !connectionError || !info;
  reconnect.textContent = t('selfUpdate.reconnecting');
  if (!info) {
    if (connectionError) $('[data-update-progress]').textContent = '';
    return;
  }
  // Polling must not replace a focused field, its selection, or a partially composed prompt.
  const progress = selfUpdateProgress(info);
  if (state.progressHtml !== progress) {
    $('[data-update-progress]').innerHTML = progress;
    state.progressHtml = progress;
  }
  $('[data-iteration-actions]').hidden = !info.iteration?.active || info.iteration.phase === 'installing';
  $('[data-iteration-cancel]').disabled = Boolean(busy || connectionError || state.reconcile);
  const fields = $('[data-update-fields]');
  fields.hidden = !info.available || updateRunning(info) || Boolean(info.iteration?.active);
  if (fields.hidden) return;
  if (!fields.firstElementChild) fields.innerHTML = updateInputs();
  $('.self-iteration').hidden = !('iteration' in info);
  syncIterationChoices();
  const inspection = $('[data-update-inspection]');
  inspection.innerHTML = check ? `<p class="field-hint" data-self-update-check="1">${esc(t('selfUpdate.checked', {
    from: check.from, to: check.to, files: check.files, mb: (Number(check.bytes || 0) / 1048576).toFixed(1),
  }))}${check.reuse ? ' ' + esc(t('selfUpdate.reuse')) : ''}</p>` +
    check.problems.map(problem => `<p class="staffing-pool-warning" role="alert">${esc(problem)}</p>`).join('') : '';
  refreshUpdateButtons();
}

function observeIteration(iteration, submitted = false) {
  const state = updateState;
  const nextId = iteration?.active ? iteration.id : null;
  if (iteration && !iteration.active && (submitted || state.watchedId === iteration.id)) {
    const headline = iterationLabel(iteration);
    notify(joinMeta(headline, iteration.message));
    sendDesktopNotice(`MESH · ${headline}`, iteration.message || `${iteration.from} → ${iteration.to}`);
  }
  if (state.watchedId === nextId) return;
  state.watchedId = nextId;
  try {
    if (nextId) sessionStorage.setItem(iterationWatchKey, nextId);
    else sessionStorage.removeItem(iterationWatchKey);
  } catch { /* In-memory polling still works without browser storage. */ }
}

function scheduleUpdatePoll() {
  const state = updateState;
  clearTimeout(state.timer);
  const running = updateRunning(state.info) || state.watchedId || state.reconcile;
  if (running || updateDialogOpen()) {
    state.timer = setTimeout(refreshSelfUpdate, running ? 1500 : 5000);
  }
}

async function refreshSelfUpdate() {
  const state = updateState;
  if (state.busy) return;
  clearTimeout(state.timer);
  const revision = ++state.revision;
  try {
    const info = await adapter.selfUpdateInfo();
    if (revision !== state.revision) return;
    const finished = (updateRunning(state.info) && !updateRunning(info))
      || (state.watchedId && state.watchedId === info.iteration?.id && !info.iteration.active);
    const recovered = state.reconcile === 'iterate' && info.iteration && info.iteration.id !== state.info?.iteration?.id;
    if (recovered || (state.reconcile === 'cancel' && info.iteration?.phase === 'cancelled')
      || (state.reconcile === 'start' && info.status?.id !== state.info?.status?.id)) state.error = '';
    state.reconcile = '';
    state.connectionError = '';
    state.info = info;
    observeIteration(info.iteration, recovered);
    if (finished) {
      state.check = null;
      void fetch('/api/health').then(response => response.json()).then(health => {
        if (typeof health?.version !== 'string') return;
        RELEASE_VERSION = health.version;
        const pill = $('[data-open-self-update]');
        if (pill) pill.textContent = RELEASE_VERSION;
      }).catch(() => {});
    }
  } catch (error) {
    if (revision !== state.revision) return;
    // Restart gaps aren't failures. Retry reads only, never replay a POST.
    state.connectionError = error.message;
  }
  renderSelfUpdateModal();
  scheduleUpdatePoll();
}

function openSelfUpdateModal() {
  const state = updateState;
  state.progressHtml = '';
  state.check = null;
  state.error = '';
  openModal(esc(t('selfUpdate.title')), selfUpdateFields());
  const fields = $('[data-update-fields]');
  fields.addEventListener('input', event => {
    if (event.target.id === 'selfUpdateSource') {
      state.check = null;
      $('[data-update-inspection]').replaceChildren();
    }
    refreshUpdateButtons();
  });
  fields.addEventListener('change', event => {
    if (event.target.matches('[data-iteration-account]')) syncIterationChoices();
    refreshUpdateButtons();
  });
  void refreshSelfUpdate();
}

async function selfUpdateAction(kind) {
  const state = updateState;
  const { info } = state;
  if (!updateDialogOpen() || !info || state.busy || state.connectionError || state.reconcile) return;
  const cancel = kind === 'cancel';
  if (cancel) {
    if (!info.iteration?.active || info.iteration.phase === 'installing') return;
  } else if (!info.available || info.iteration?.active || updateRunning(info)) return;
  const request = kind === 'iterate' ? iterationRequest() : null;
  if (kind === 'iterate' && !request) return;
  const source = $('#selfUpdateSource')?.value.trim();
  if (kind === 'check' || kind === 'start') {
    if (!source || (kind === 'start' && (state.check?.input !== source || state.check.problems.length))) return;
    localStorage.setItem('mesh.selfUpdateSource', source);
  }
  // Invalidate an outstanding GET before starting a mutation, even across close/reopen.
  ++state.revision;
  clearTimeout(state.timer);
  state.busy = kind;
  state.error = '';
  renderSelfUpdateModal();
  try {
    if (kind === 'check') {
      state.check = null;
      // The backend resolves paths, so compare edits with the original input, not the normalized path.
      state.check = { ...await adapter.checkSelfUpdate(source), input: source };
    } else if (kind === 'start') info.status = await adapter.startSelfUpdate(source);
    else {
      info.iteration = cancel ? await adapter.cancelSelfIteration(info.iteration.id) : await adapter.startSelfIteration(request);
      observeIteration(info.iteration, true);
      if (!cancel && updateDialogOpen() && $('.self-iteration')) {
        $('.self-iteration').open = false;
        $('#iterationAuthorize').checked = false;
        $('#iterationPrompt').value = '';
        for (const select of document.querySelectorAll('.iteration-role select')) select.value = '';
      }
    }
  } catch (error) {
    state.error = error.message;
    // A lost response can mean the server accepted the request. Confirm status before enabling a retry.
    if (kind !== 'check') state.reconcile = kind;
    if (kind === 'iterate' && $('#iterationAuthorize')) $('#iterationAuthorize').checked = false;
    if (!updateDialogOpen()) notify(state.error);
  } finally {
    state.busy = '';
    renderSelfUpdateModal();
    void refreshSelfUpdate();
  }
}

function renderStaffingPoolModal() {
  if (!ui.staffingPool) return;
  const providerName = id => adapter.getProvider(id)?.name || id;
  openModal(esc(t('staffingPool.title')), renderStaffingPoolModalBody(ui.staffingPool, adapter.getState().accounts || [], providerName));
}

/* ==================== WIZARD DRAFT HELPERS ==================== */

function findWizardTarget(prefixKey) {
  if (prefixKey === 'memberModal') return ui.memberAccountsDraft || null;
  if (!ui.wizard) return null;
  if (prefixKey === 'general') return ui.wizard.general;
  if (prefixKey.startsWith('member:')) {
    const mid = prefixKey.slice(7);
    return ui.wizard.members.find(m => m.tempId === mid) || null;
  }
  return null;
}

function syncWizardStep2Inputs() {
  if (!ui.wizard) return;
  const pn = $('#wizProjectName');
  const pg = $('#wizProjectGoal');
  const grp = $('#wizGroupId');
  const ws = $('#wizWorkspaceDir');
  const asEl = $('#wizAutoStaffing');
  const takeover = $('#wizNativeSessionTakeoverConfirmed');
  if (pn) ui.wizard.projectName = pn.value;
  if (pg) ui.wizard.projectGoal = pg.value;
  if (grp) ui.wizard.groupId = grp.value || null;
  if (ws) ui.wizard.workspaceDir = ws.value;
  if (asEl) ui.wizard.autoStaffing = Boolean(asEl.checked);
  if (takeover && ui.wizard.nativeSession) ui.wizard.nativeSession.takeoverConfirmed = Boolean(takeover.checked);
}

function wizardSessionAccounts() {
  return ['codex', 'antigravity', 'claude-code'].flatMap(provider => adapter.getConnectedAccounts(provider));
}

function wizardSessionAccountLabel(account) {
  if (!account) return t('nativePicker.account');
  const provider = adapter.getProvider(account.providerId)?.name || account.providerId;
  return account.alias?.toLowerCase().startsWith(provider.toLowerCase()) ? account.alias : `${provider} · ${account.alias || ''}`;
}

async function browseWizardNativeSessions(wizard, account) {
  syncWizardStep2Inputs();
  if (!account || wizard.nativeSessionLoading) return;
  wizard.nativeSessionAccountId = account.id;
  wizard.nativeSessionCandidates = [];
  wizard.nativeSessionAlternatives = [];
  wizard.nativeSessionFeedback = '';
  wizard.nativeSessionLoading = true;
  render();
  const canUpdate = () => ui.wizard === wizard && wizard.step === 1;
  const chosen = [wizard.nativeSession, ...wizard.members.map(member => member.nativeSession)].filter(Boolean);
  const remaining = items => items.filter(item => !chosen.some(session => item.provider === session.provider && item.sessionId === session.sessionId));
  try {
    const candidates = await adapter.browseNativeSessions(account.providerId, account.id);
    if (!canUpdate()) return;
    wizard.nativeSessionCandidates = candidates;
    if (remaining(candidates).length) return;
    wizard.nativeSessionFeedback = t('nativePicker.empty', { account: wizardSessionAccountLabel(account) });
    const alternatives = wizardSessionAccounts().filter(item => item.id !== account.id);
    const results = await Promise.allSettled(alternatives.map(item => adapter.browseNativeSessions(item.providerId, item.id)));
    if (!canUpdate()) return;
    wizard.nativeSessionAlternatives = results.flatMap((result, index) => {
      const count = result.status === 'fulfilled' ? remaining(result.value).length : 0;
      return count ? [{ accountId: alternatives[index].id, count, sameProvider: alternatives[index].providerId === account.providerId }] : [];
    }).sort((a, b) => Number(b.sameProvider) - Number(a.sameProvider));
  } catch {
    if (canUpdate()) wizard.nativeSessionFeedback = t('nativePicker.loadFailed', { account: wizardSessionAccountLabel(account) });
  } finally {
    wizard.nativeSessionLoading = false;
    if (canUpdate()) { syncWizardStep2Inputs(); render(); }
  }
}

/* ==================== EVENT HANDLERS ==================== */

function switchAppLanguage(nextLang) {
  if (!nextLang) return;
  // Snapshot any uncommitted inputs before re-rendering
  const composerEl = $('#composerInput');
  if (composerEl && ui.projectId) {
    getComposer(ui.projectId).text = composerEl.value;
  }
  const dmEl = $('#memberDmInput');
  if (dmEl && dmEl.form?.dataset?.chatKey) {
    const key = dmEl.form.dataset.chatKey;
    ui.chatDrafts.set(key, { ...ui.chatDrafts.get(key), text: dmEl.value });
  }
  if (ui.view === 'wizard' && ui.wizard) {
    const wizName = $('#wizProjectName');
    const wizGoal = $('#wizProjectGoal');
    const wizWs = $('#wizWorkspaceDir');
    const wizGroup = $('#wizGroupId');
    const wizAuto = $('#wizAutoStaffing');
    if (wizName) ui.wizard.projectName = wizName.value;
    if (wizGoal) ui.wizard.projectGoal = wizGoal.value;
    if (wizWs) ui.wizard.workspaceDir = wizWs.value;
    if (wizGroup) ui.wizard.groupId = wizGroup.value;
    if (wizAuto) ui.wizard.autoStaffing = wizAuto.checked;
    if (ui.wizard.step === 2) syncWizardStep2Inputs();
  }
  const profileForm = $('#profile-settings-form');
  const profileDraft = profileForm ? {
    name: $('#setUserName')?.value ?? '',
    roleTitle: $('#setUserRole')?.value ?? '',
    showCompletionPopup: Boolean($('#setShowPopup')?.checked),
    showUnreadBadges: Boolean($('#setShowUnread')?.checked),
  } : null;

  setLocale(nextLang);
  faultReports?.localizeNotice();
  render();
  if (profileDraft && $('#dialog')?.open) {
    openProfileModal(profileDraft);
  }
}

async function handleClick(event) {
  const btn = event.target.closest('button');
  const targetLang = btn?.dataset?.setLang || btn?.dataset?.setLocale;
  if (targetLang) {
    switchAppLanguage(targetLang);
    return;
  }
  const edgeHit = event.target.closest('[data-select-edge]');

  if (ui.popover && !event.target.closest('.popover-menu') && !event.target.closest('[data-proj-menu]') && !event.target.closest('#attachMenuBtn') && !event.target.closest('[data-open-project-config]')) {
    ui.popover = null;
    renderPopover();
  }
  if (event.target.dataset?.tourClose && !btn) return closeOnboardingTour(false);
  if (event.target.id === 'sidebar-scrim') {
    ui.mobileSidebarOpen = false;
    if (window.innerWidth <= 860) ui.toolsOpen = false;
    return render();
  }
  if (edgeHit && !btn) {
    pushNavHistory();
    ui.selectedTarget = { type: 'edge', id: edgeHit.dataset.selectEdge };
    return render();
  }
  if (!btn) return;

  const deliveryView = btn.closest('[data-delivery-view]');
  if (deliveryView) {
    if (btn.dataset.deliveryExport) return showDeliveryExport(btn.dataset.projectId, btn.dataset.runId, btn.dataset.deliveryExport);
    const view = deliverableViews.get(deliveryView.dataset.deliveryView);
    if (btn.dataset.deliveryVersion) view.selected = Number(btn.dataset.deliveryVersion);
    if (btn.dataset.deliveryFold) {
      const fold = btn.dataset.deliveryFold;
      if (!view.folds.delete(fold)) view.folds.add(fold);
    }
    if (btn.dataset.deliveryRetry) {
      view.revision = 0;
      for (const [key, value] of view.details) if (value === false) view.details.delete(key);
    }
    render();
    if (btn.dataset.deliveryVersion) $(`[data-delivery-version="${btn.dataset.deliveryVersion}"]`)?.focus({ preventScroll: true });
    if (btn.dataset.deliveryFold) $(`[data-delivery-fold="${btn.dataset.deliveryFold}"]`)?.focus({ preventScroll: true });
    return;
  }

  if (btn.dataset.worktreeAction) {
    const runId = btn.dataset.runId;
    if (btn.dataset.worktreeAction === 'preview') return actOnRunWorktree(runId, 'preview');
    if (btn.dataset.worktreeAction === 'preserve') return actOnRunWorktree(runId, 'preserve');
    if (btn.dataset.worktreeAction === 'merge-confirm') {
      openModal(t('worktree.mergeTitle'), `<p>${esc(t('worktree.mergeConfirm'))}</p><div class="modal-actions"><button type="button" class="btn ghost sm" data-close-modal="1">${esc(t('btn.cancel'))}</button><button type="button" class="btn primary sm" data-worktree-merge="${esc(runId)}">${esc(t('worktree.merge'))}</button></div>`);
      return;
    }
    if (btn.dataset.worktreeAction === 'discard-confirm') {
      openModal(t('worktree.discardTitle'), `<p>${esc(t('worktree.discardConfirm'))}</p><div class="modal-actions"><button type="button" class="btn ghost sm" data-close-modal="1">${esc(t('btn.cancel'))}</button><button type="button" class="btn danger sm" data-worktree-discard="${esc(runId)}">${esc(t('worktree.discard'))}</button></div>`);
      return;
    }
  }
  if (btn.dataset.toggleRunPrompt) {
    const runId = btn.dataset.toggleRunPrompt;
    if (!ui.collapsedRunPrompts.delete(runId)) ui.collapsedRunPrompts.add(runId);
    render();
    $(`[data-toggle-run-prompt="${CSS.escape(runId)}"]`)?.focus({ preventScroll: true });
    return;
  }
  if (btn.dataset.worktreeMerge) { const id = btn.dataset.worktreeMerge; closeModal(); return actOnRunWorktree(id, 'merge'); }
  if (btn.dataset.worktreeDiscard) { const id = btn.dataset.worktreeDiscard; closeModal(); return actOnRunWorktree(id, 'discard'); }
  if (btn.dataset.worktreeForceDiscard) { const id = btn.dataset.worktreeForceDiscard; closeModal(); return actOnRunWorktree(id, 'discard', { force: true }); }
  if (btn.dataset.selectRun) { ui.runId = btn.dataset.selectRun; ui.selectedTarget = null; ui.issueOverride = null; return render(); }
  if (btn.dataset.closeModal) return closeModal();
  if (btn.dataset.pauseReal) {
    const runId = btn.dataset.pauseReal;
    btn.disabled = true;
    btn.textContent = t('btn.pausing');
    await adapter.pauseRun(ui.projectId, runId);
    render();
    return notify('已立即暂停本轮运行（进行中的模型调用已中止，可随时继续或停止）。');
  }
  if (btn.dataset.stopReal) {
    const runId = btn.dataset.stopReal;
    btn.disabled = true;
    btn.textContent = t('btn.stopping');
    await adapter.stopRun(ui.projectId, runId);
    render();
    return notify('已彻底停止本轮运行。');
  }
  if (btn.dataset.resumeReal) {
    const runId = btn.dataset.resumeReal;
    btn.disabled = true;
    btn.textContent = t('btn.resuming');
    await adapter.resumeRun(ui.projectId, runId);
    render();
    return notify('已从检查点继续运行。');
  }
  if (btn.dataset.reworkRun && ui.projectId) {
    const runId = btn.dataset.reworkRun;
    const rawRounds = btn.dataset.reworkRounds;
    const extraRounds = rawRounds === 'unlimited' ? null : Math.max(1, Number(rawRounds || 1));
    const prevText = btn.textContent;
    btn.disabled = true;
    btn.textContent = t('btn.startingRework');
    try {
      await adapter.reworkRun(ui.projectId, runId, extraRounds);
      ui.issueOverride = null;
      render();
      return notify(extraRounds === null
        ? '已解除返工上限，正在按审查意见持续返工直到通过…'
        : `已按审查意见直接发起再改 ${extraRounds} 轮（无需重跑前面步骤）。`);
    } finally {
      btn.disabled = false;
      btn.textContent = prevText;
    }
  }
  if (btn.dataset.restartRun && ui.projectId) {
    const proj = adapter.getProject(ui.projectId);
    const oldRun = proj?.runs.find(r => r.id === btn.dataset.restartRun);
    if (!oldRun?.prompt) return notify('未找到原轮次的任务内容。');
    if (oldRun.textOnly) return notify(t('accounts.dsh.textResend'));
    const linked = Boolean(proj.sessionMembers?.length || oldRun.hasDirectEvent || oldRun.restartTarget);
    const target = linked ? oldRun.restartTarget : undefined;
    if (linked && (typeof target !== 'string' || (target === '' && oldRun.hasDirectEvent)
      || (target && !proj.sessionMembers?.includes(target)))) {
      return notify('无法确认原收件人，已阻止重新开始。请重新选择收件人并发送。');
    }
    const comp = getComposer(ui.projectId);
    if (comp.permissionId === 'full_access' && !comp.allowHostWide && !proj?.workspaceDir) {
      return notify('请先绑定工作目录，或单独授权项目外访问。');
    }
    const prevText = btn.textContent;
    const deadlineCfg = resolveComposerDeadline(comp);
    if (deadlineCfg.error) return notify(deadlineCfg.error);
    const paid = sessionUsesPayg(proj, target);
    if (paid && !confirmSessionPayg()) return;
    btn.disabled = true;
    btn.textContent = t('btn.restarting');
    try {
      const next = await adapter.startRun(ui.projectId, {
        prompt: oldRun.prompt,
        sessionTargetMemberId: target || undefined,
        allowPayg: paid || undefined,
        attachments: [],
        budgetId: tierForBudgetLimit(comp.budgetLimit ?? 0),
        customTokenBudget: comp.budgetLimit ?? 0,
        permissionId: comp.permissionId,
        requirePlanApproval: Boolean((comp.permissionId === 'workspace' || comp.permissionId === 'full_access') && comp.requirePlanApproval),
        maxReworkRounds: resolveComposerMaxRework(comp),
        deadlineMinutes: deadlineCfg.deadlineMinutes,
        deadlineAt: deadlineCfg.deadlineAt,
        autoWorktree: comp.autoWorktree && proj?.workspaceDir && proj.workMode === 'work' && ['workspace', 'full_access'].includes(comp.permissionId) && !comp.allowHostWide ? undefined : false,
        executionMode: comp.executionMode || 'auto',
        checkMode: comp.checkMode || 'project',
        ...composerPolicy(comp),
      }, {
        onCompleted: ({ project, run: doneRun }) => {
          if (adapter.getState().settings.showCompletionPopup) {
            ui.completionNotifs.push({ id: `ntf-${Date.now()}`, projectId: project.id, projectName: project.name, runId: doneRun.id, round: doneRun.round });
            renderNotifStack();
          }
        },
      });
      if (next) {
        ui.runId = next.id;
        ui.issueOverride = null;
        render();
        return notify('已重新开始新一轮执行…');
      }
    } finally {
      btn.disabled = false;
      btn.textContent = prevText;
    }
    return;
  }
  if (btn.dataset.removeMember) {
    await adapter.removeMember(ui.projectId, btn.dataset.removeMember);
    ui.selectedTarget = null;
    return render();
  }
  if (btn.dataset.resolveApproval) return adapter.resolveApproval(ui.projectId, btn.dataset.resolveApproval, btn.dataset.decision);
  if (btn.dataset.googleAvatar) {
    const accountId = btn.dataset.googleAvatar;
    btn.disabled = true;
    googleAvatarFallbacks.delete(accountId);
    let attemptId;
    try {
      const result = await adapter.googleAvatar(accountId);
      attemptId = result.attemptId;
      if (!result.opened) {
        googleAvatarFallbacks.set(accountId, result.url);
        if ($('#dialog')?.open) openConnectModal();
      }
      notify(result.opened ? t('modal.connect.loginPageOpened') : result.error || t('modal.connect.loginPageFailed'));
      for (let step = 0; step < 300; step++) {
        await new Promise(resolve => setTimeout(resolve, 2000));
        const progress = await adapter.googleAvatarStatus(attemptId);
        if (progress.status === 'waiting') continue;
        if (googleAvatarFallbacks.get(accountId) === result.url) googleAvatarFallbacks.delete(accountId);
        if (progress.status === 'connected') {
          if ($('#dialog')?.open) openConnectModal();
          else render();
          return notify(t('modal.connect.avatarUpdated'));
        }
        return notify(progress.error || t('modal.connect.loginIncomplete'));
      }
      return notify(t('modal.connect.loginIncomplete'));
    } finally {
      btn.disabled = false;
    }
  }
  if (btn.dataset.harnessProbe === 'deepseek-harness' || btn.dataset.agentProbe === 'deepseek-harness') {
    if (agentChecksInFlight.has('deepseek-harness') || !window.confirm(t('accounts.dsh.probeConfirm'))) return;
    return runAgentCheck('deepseek-harness', true, true, true);
  }
  if (btn.dataset.harnessProbe) {
    const id = btn.dataset.harnessProbe;
    const name = ui.agentAdapters?.adapters?.find?.(item => item.id === id)?.name || id;
    if (!window.confirm(t('agentCheck.harnessProbeConfirm', { name }))) return;
    return runAgentCheck(id, true, true);
  }
  if (btn.dataset.agentCheck) return runAgentCheck(btn.dataset.agentCheck, true);
  // A CLI agent's live check calls its model seven times on the user's subscription: only after this confirmation.
  if (btn.dataset.agentProbe) {
    const id = btn.dataset.agentProbe;
    if (!window.confirm(t('agentCheck.probeConfirm', { name: ui.agentChecks.get(id)?.name || id }))) return;
    return runAgentCheck(id, true, true);
  }
  if (btn.dataset.probeAcp) {
    const accountId = btn.dataset.probeAcp;
    const acc = adapter.getAccount(accountId);
    if (!acc) return;
    ui.acpProbes.set(accountId, { state: 'probing' });
    openConnectModal();
    try {
      const res = await adapter.probeAccountAcp(accountId);
      ui.acpProbes.set(accountId, { state: 'ok', protocolVersion: res?.protocolVersion ?? '', agentName: res?.agentName ?? 'Antigravity', durationMs: res?.durationMs ?? 0 });
      if ($('#dialog')?.open) openConnectModal();
      return notify(t('accounts.acpOkToast', { ms: res?.durationMs ?? 0 }));
    } catch (error) {
      const msg = localizedResponseMessage(error?.message, 'accounts.acpFailedFallback');
      ui.acpProbes.set(accountId, { state: 'error', error: msg });
      if ($('#dialog')?.open) openConnectModal();
      return notify(t('accounts.acpFailed', { error: msg }));
    }
  }
  if (btn.dataset.refreshAcct) {
    const account = await adapter.refreshAccount(btn.dataset.refreshAcct);
    openConnectModal(account.providerId);
    return notify(t('modal.connect.modelsRefreshed', { alias: account.alias, count: account.models.length }));
  }
  if (btn.dataset.goHome) return openHome();
  if (btn.dataset.openWizard) return openWizard();
  if (btn.dataset.toggleMobileNav) { ui.mobileSidebarOpen = !ui.mobileSidebarOpen; return render(); }
  if (btn.dataset.toggleTools !== undefined) {
    ui.toolsOpen = btn.dataset.toggleTools === '1';
    if (ui.view === 'home') adapter.getState().settings.rightRailOpenOnHome = ui.toolsOpen;
    return render();
  }
  if (btn.dataset.openProfile) return openProfileModal();
  if (btn.dataset.settingsTab) {
    if (!ui.settingsModal) ui.settingsModal = createSettingsModalState(btn.dataset.settingsTab);
    ui.settingsModal.tab = btn.dataset.settingsTab === 'memory' ? 'memory' : 'profile';
    ui.settingsModal.error = '';
    ui.settingsModal.confirmDeleteId = null;
    renderProfileModal();
    if (ui.settingsModal.tab === 'memory') void loadSettingsMemories(false);
    return;
  }
  if (btn.dataset.memoryNew && ui.settingsModal) {
    const projects = adapter.getState().projects || [];
    ui.settingsModal.editorMode = 'create';
    ui.settingsModal.editingId = null;
    ui.settingsModal.draftContent = '';
    ui.settingsModal.draftScope = 'global';
    ui.settingsModal.draftProjectId = ui.projectId || projects[0]?.id || '';
    ui.settingsModal.draftEnabled = true;
    ui.settingsModal.confirmDeleteId = null;
    ui.settingsModal.error = '';
    renderProfileModal();
    $('#memoryContentInput')?.focus();
    return;
  }
  if (btn.dataset.memoryEdit && ui.settingsModal) {
    const target = ui.settingsModal.memories.find(item => item.id === btn.dataset.memoryEdit);
    if (!target) return;
    const projects = adapter.getState().projects || [];
    ui.settingsModal.editorMode = 'edit';
    ui.settingsModal.editingId = target.id;
    ui.settingsModal.draftContent = target.content || '';
    ui.settingsModal.draftScope = target.scope === 'project' ? 'project' : 'global';
    ui.settingsModal.draftProjectId = target.projectId || ui.projectId || projects[0]?.id || '';
    ui.settingsModal.draftEnabled = Boolean(target.enabled);
    ui.settingsModal.confirmDeleteId = null;
    ui.settingsModal.error = '';
    renderProfileModal();
    $('#memoryContentInput')?.focus();
    return;
  }
  if (btn.dataset.memoryCancelEdit && ui.settingsModal) {
    ui.settingsModal.editorMode = null;
    ui.settingsModal.editingId = null;
    ui.settingsModal.error = '';
    return renderProfileModal();
  }
  if (btn.dataset.memoryClearSearch && ui.settingsModal) {
    ui.settingsModal.query = '';
    if (memorySearchTimer) { clearTimeout(memorySearchTimer); memorySearchTimer = null; }
    renderProfileModal();
    void loadSettingsMemories(false);
    return;
  }
  if (btn.dataset.memoryDelete && ui.settingsModal) {
    ui.settingsModal.confirmDeleteId = btn.dataset.memoryDelete;
    return updateMemoryListRegion();
  }
  if (btn.dataset.memoryCancelDelete && ui.settingsModal) {
    ui.settingsModal.confirmDeleteId = null;
    return updateMemoryListRegion();
  }
  if (btn.dataset.memoryConfirmDelete && ui.settingsModal) {
    const id = btn.dataset.memoryConfirmDelete;
    ui.settingsModal.saving = true;
    ui.settingsModal.error = '';
    updateMemoryListRegion();
    try {
      await adapter.deleteMemory(id);
      if (!ui.settingsModal) return;
      if (ui.settingsModal.editingId === id) {
        ui.settingsModal.editorMode = null;
        ui.settingsModal.editingId = null;
      }
      ui.settingsModal.confirmDeleteId = null;
      ui.settingsModal.saving = false;
      ui.settingsModal.memories = ui.settingsModal.memories.filter(item => item.id !== id);
      renderProfileModal();
      notify('记忆已删除。');
    } catch (err) {
      if (!ui.settingsModal) return;
      ui.settingsModal.saving = false;
      ui.settingsModal.error = err?.message || '删除记忆失败。';
      renderProfileModal();
    }
    return;
  }
  if (btn.dataset.resetDemo) {
    adapter.resetDemo();
    ui.completionNotifs = [];
    ui.composerByProject.clear();
    closeModal();
    openHome();
    return notify('已重置全部演示数据。');
  }

  // Connect AI & Account Management (Provider-Tabbed Picker + Manager)
  if (btn.dataset.openTool === 'connect') { cancelActiveConnectFlow(false); return openConnectModal('all', null); }
  if (btn.dataset.openTool === 'mesh-core') { ui.popover = null; renderPopover(); return openMeshCore(ui.projectId); }
  if (btn.dataset.openTool === 'browser') { ui.popover = null; renderPopover(); return openBrowserPanel(ui.projectId); }
  if (btn.dataset.openTool === 'gemini-app') return openGeminiAppHandoff(ui.projectId);
  if (btn.dataset.geminiAppCopy) {
    const copied = await copyTextToClipboard(getComposer(btn.dataset.geminiAppCopy).text.trim());
    return notify(t(copied ? 'geminiApp.copied' : 'geminiApp.copyUnavailable'));
  }
  if (btn.dataset.geminiAppPaste) {
    const field = btn.closest('form')?.elements.reply;
    const reply = await navigator.clipboard?.readText().catch(() => null);
    if (!field?.isConnected) return;
    if (!reply || reply.length > field.maxLength) return notify(t('geminiApp.pasteUnavailable'));
    field.value = reply;
    field.focus();
    return;
  }
  if (btn.dataset.browserCommand) return browserControl({ action: btn.dataset.browserCommand });
  if (btn.dataset.browserKey) return browserControl({ action: 'input', type: 'key', key: btn.dataset.browserKey });
  if (btn.dataset.openTool === 'automations') { ui.popover = null; renderPopover(); return openAutomations(ui.projectId); }
  if (btn.dataset.automationTrigger) {
    const projectId = btn.dataset.projectId;
    await adapter.mutateAutomations(projectId, 'triggers/' + encodeURIComponent(btn.dataset.automationTrigger),
      btn.dataset.action === 'delete' ? { action: 'delete' } : { enabled: btn.dataset.enabled === 'true' });
    return openAutomations(projectId, btn);
  }
  if (btn.dataset.automationDraft) {
    const projectId = btn.dataset.projectId;
    await adapter.mutateAutomations(projectId, 'drafts/' + encodeURIComponent(btn.dataset.automationDraft),
      { action: btn.dataset.action, revision: btn.dataset.revision });
    return openAutomations(projectId, btn);
  }
  if (btn.dataset.openTool === 'skills') { ui.popover = null; renderPopover(); return openSkills(ui.projectId).catch(error => notify(error.message || t('skills.loadFailed'))); }
  if (btn.dataset.openTool === 'mcp') { ui.popover = null; renderPopover(); return openMcpBridgeModal(ui.projectId); }
  if (btn.dataset.mcpCopyJson) {
    const txt = $('#mcpJsonPre')?.textContent || '';
    if (txt) { await copyTextToClipboard(txt); notify(t('mcp.copiedJson')); }
    return;
  }
  if (btn.dataset.mcpCopyCodex) {
    const txt = $('#mcpCodexPre')?.textContent || '';
    if (txt) { await copyTextToClipboard(txt); notify(t('mcp.copiedCodex')); }
    return;
  }
  if (btn.dataset.mcpCopyHandoff) {
    const ctx = await adapter.getProjectHandoff(btn.dataset.mcpCopyHandoff);
    if (ctx?.summaryMarkdown) {
      await copyTextToClipboard(ctx.summaryMarkdown);
      notify(t('mcp.copiedHandoff'));
    }
    return;
  }
  if (btn.dataset.skillNew) return openSkillEditor(btn.dataset.projectId);
  if (btn.dataset.skillDownload) return openSkillDownload();
  if (btn.dataset.skillInsert) return insertSkill(btn.dataset.projectId, btn.dataset.skillInsert);
  if (btn.dataset.skillView) {
    const skill = await adapter.getSkill(btn.dataset.skillView, btn.dataset.projectId);
    const source = skill.sourceRepo ? `<p class="field-hint"><a href="${esc(skill.sourceUrl || ('https://github.com/' + skill.sourceRepo))}" target="_blank" rel="noopener noreferrer">${esc(skill.sourceRepo)}</a> · ${esc(t('skills.license'))}: ${esc(skill.license || t('skills.licenseUnknown'))}</p>` : '';
    const trust = skill.trust === 'unreviewed' ? `<p class="field-hint">${esc(t('skills.unreviewed'))}</p>` : '';
    return openModal('/' + skill.name, '<p>' + esc(skill.description) + '</p>' + trust + source + '<pre class="skill-body">' + esc(skill.body) + '</pre>');
  }
  if (btn.dataset.connectTab) {
    if (ui.connectFlow?.step === 'waiting' && ui.connectFlow.providerId !== btn.dataset.connectTab) {
      cancelActiveConnectFlow(false);
    } else if (ui.connectFlow?.step === 'choose_provider' || ui.connectFlow?.step === 'api_key' || ui.connectFlow?.step === 'ollama_port') {
      ui.connectFlow = null;
    }
    return openConnectModal(btn.dataset.connectTab);
  }
  if (btn.dataset.autoDetectAccts) {
    const prevText = btn.textContent;
    btn.disabled = true;
    btn.textContent = t('btn.detectingAccounts');
    try {
      const res = await adapter.autoDetectAccounts(true);
      const added = res?.detected?.length || 0;
      openConnectModal();
      return notify(added > 0 ? t('modal.connect.detectedAccounts', { count: added }) : t('modal.connect.accountsSynced'));
    } finally {
      btn.disabled = false;
      btn.textContent = prevText;
    }
  }
  if (btn.dataset.startConnectProvider) {
    return startProviderConnectFlow(btn.dataset.startConnectProvider);
  }
  if (btn.dataset.importLocalCodex) {
    return startProviderConnectFlow('codex', { importLocal: true });
  }
  if (btn.dataset.openLoginUrl) {
    try {
      const result = await adapter.openAccountLoginUrl(btn.dataset.openLoginUrl);
      return notify(result.opened ? t('modal.connect.loginPageOpened') : result.error || t('modal.connect.loginPageFailed'));
    } catch (error) {
      return notify(localizedResponseMessage(error.message, 'modal.connect.loginPageFailed'));
    }
  }
  if (btn.dataset.openOfficialUrl) {
    const res = await adapter.openOfficialUrl(btn.dataset.openOfficialUrl, btn.dataset.browser || 'auto');
    return notify(res.opened ? t('modal.connect.loginPageOpened') : res.error || t('modal.connect.loginPageFailed'));
  }
  if (btn.dataset.copyLoginUrl) {
    const url = btn.dataset.copyLoginUrl;
    let copied = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(url);
        copied = true;
      }
    } catch {}
    if (!copied) {
      const ta = document.createElement('textarea');
      ta.value = url;
      ta.style.cssText = 'position:fixed;opacity:0;pointer-events:none';
      document.body.appendChild(ta);
      ta.select();
      try { copied = document.execCommand('copy'); } catch {}
      ta.remove();
    }
    return notify(t(copied ? 'modal.connect.loginLinkCopied' : 'modal.connect.loginLinkManualCopy'));
  }
  if (btn.dataset.cancelConnectFlow) {
    return cancelActiveConnectFlow(true);
  }
  if (btn.dataset.skipConnectSetup) {
    const acc = ui.connectFlow?.account;
    ui.connectFlow = null;
    openConnectModal(acc?.providerId || '');
    return notify(t('modal.connect.keptAlias', { alias: acc?.alias || '' }));
  }
  if (btn.dataset.closePickerBack) { ui.accountPicker = null; return renderMemberAccountsModal(); }
  if (btn.dataset.openAccountPicker) {
    syncWizardStep2Inputs();
    const parts = btn.dataset.openAccountPicker.split(':');
    const slot = parts[parts.length - 1] === 'primary' ? 'primary' : 'backup';
    const backupIndex = slot === 'backup' ? Number(parts[parts.length - 1]) : -1;
    const prefixKey = slot === 'primary' ? parts.slice(0, -1).join(':') : parts.slice(0, -2).join(':');
    const target = findWizardTarget(prefixKey);
    const holder = slot === 'backup' ? ensureBackupsArray(target)[backupIndex] : target;
    ui.connectAddFormOpen = false;
    return openConnectModal(holder?.providerId || 'all', { prefixKey, slot, backupIndex });
  }
  if (btn.dataset.addBackup) {
    syncWizardStep2Inputs();
    const prefixKey = btn.dataset.addBackup;
    const target = findWizardTarget(prefixKey);
    if (!target) return;
    const usedIds = new Set([target.accountId, ...ensureBackupsArray(target).map(b => b.accountId)].filter(Boolean));
    const altAcc = adapter.getConnectedAccounts().find(a => !usedIds.has(a.id) && a.providerId !== target.providerId)
      || adapter.getConnectedAccounts().find(a => !usedIds.has(a.id));
    ui.connectAddFormOpen = false;
    return openConnectModal(altAcc?.providerId || 'all', { prefixKey, slot: 'backup', backupIndex: -1 });
  }
  if (btn.dataset.pickAccount) {
    const acc = adapter.getAccount(btn.dataset.pickAccount);
    const pk = ui.accountPicker;
    const target = pk ? findWizardTarget(pk.prefixKey) : null;
    if (!acc || !pk || !target) return;
    const prov = adapter.getProvider(acc.providerId);
    const mod = adapter.getModels(acc.providerId, acc.id)[0] || prov?.models?.[0] || null;
    if (pk.slot === 'primary') {
      if (pk.prefixKey === 'general' && ui.wizard) ui.wizard.generalManualSelection = true;
      target.providerId = acc.providerId;
      target.accountId = acc.id;
      target.modelId = mod?.id || '';
      target.effort = defaultEffortFor(mod);
      // 若原备用队列中包含刚选的主账号，自动移除避免冲突
      target.backups = ensureBackupsArray(target).filter(b => b.accountId !== acc.id);
    } else {
      const backups = ensureBackupsArray(target);
      const entry = {
        providerId: acc.providerId,
        accountId: acc.id,
        modelId: mod?.id || '',
        effort: defaultEffortFor(mod),
        autoSwitchOnQuota: true,
        costLimitUsd: (acc.billingType ?? prov?.billingType) === 'payg' ? 5 : null,
      };
      if (pk.backupIndex >= 0 && pk.backupIndex < backups.length) {
        backups[pk.backupIndex] = { ...backups[pk.backupIndex], ...entry };
      } else {
        backups.push(entry);
      }
    }
    const backToMemberModal = pk.prefixKey === 'memberModal';
    ui.accountPicker = null;
    if (backToMemberModal) {
      renderMemberAccountsModal();
    } else {
      closeModal();
      render();
    }
    return notify(`已选用「${acc.alias}」（${prov?.name || acc.providerId}）。`);
  }
  if (btn.dataset.removeBackup) {
    syncWizardStep2Inputs();
    const parts = btn.dataset.removeBackup.split(':');
    const idx = Number(parts.pop());
    const prefixKey = parts.join(':');
    const target = findWizardTarget(prefixKey);
    if (!target) return;
    ensureBackupsArray(target).splice(idx, 1);
    return prefixKey === 'memberModal' ? renderMemberAccountsModal() : render();
  }
  if (btn.dataset.moveBackup) {
    syncWizardStep2Inputs();
    const parts = btn.dataset.moveBackup.split(':');
    const dir = parts.pop();
    const idx = Number(parts.pop());
    const prefixKey = parts.join(':');
    const target = findWizardTarget(prefixKey);
    const list = ensureBackupsArray(target);
    const swap = dir === 'up' ? idx - 1 : idx + 1;
    if (swap >= 0 && swap < list.length) {
      [list[idx], list[swap]] = [list[swap], list[idx]];
    }
    return prefixKey === 'memberModal' ? renderMemberAccountsModal() : render();
  }
  if (btn.dataset.openTool === 'memory') return openProfileModal('memory');
  if (btn.dataset.openTool === 'onboarding') return startOnboardingTour(0);
  if (btn.dataset.openTool === 'agents') return openAgentsModal();
  if (btn.dataset.openTool === 'mobile') return openMobileInstallModal();
  if (btn.dataset.openProjectConfig) {
    const pid = btn.dataset.openProjectConfig;
    if (ui.popover?.kind === 'project_config' && ui.popover.projectId === pid) {
      ui.popover = null;
      return renderPopover();
    }
    const r = btn.getBoundingClientRect();
    ui.popover = { kind: 'project_config', projectId: pid, x: r.right - 236, y: r.bottom + 6 };
    return renderPopover();
  }
  if (btn.dataset.mobileAction) {
    const panel = btn.closest('#mobile-share-panel');
    if (panel) return updateMobileStatus(panel, btn.dataset.mobileAction,
      btn.dataset.mobileAll ? { all: true } : { sessionId: btn.dataset.mobileSession });
  }
  if (btn.dataset.tourStep !== undefined) return startOnboardingTour(Number(btn.dataset.tourStep), ui.tour?.context);
  if (btn.dataset.tourClose) return closeOnboardingTour(false);
  if (btn.dataset.tourFinish) {
    closeOnboardingTour(true);
    return notify('引导完成，随时可以点击「📖 新手引导」重新查看。');
  }
  if (btn.dataset.editAcct) return openEditAccountModal(btn.dataset.editAcct);
  if (btn.dataset.openConnectFor) {
    const provId = btn.dataset.openConnectFor;
    if (adapter.getConnectedAccounts(provId).length === 0) {
      return startProviderConnectFlow(provId);
    }
    return openConnectModal(provId);
  }
  if (btn.dataset.toggleAddAcctForm) {
    if (ui.connectFlow?.step === 'choose_provider') {
      ui.connectFlow = null;
    } else {
      cancelActiveConnectFlow(false);
      ui.connectFlow = { step: 'choose_provider' };
    }
    return openConnectModal();
  }
  if (btn.dataset.reauthAcct) {
    const target = adapter.getAccount(btn.dataset.reauthAcct);
    if (!target) return;
    if (adapter.demo) {
      const acc = await adapter.reauthAccount(target.id);
      openConnectModal();
      return notify(t('modal.connect.demoChecked', { alias: acc?.alias || '', suffix: modeSuffix() }));
    }
    return startProviderConnectFlow(target.providerId, { accountId: target.id });
  }
  if (btn.dataset.deleteAcct) {
    const target = adapter.getAccount(btn.dataset.deleteAcct);
    await adapter.deleteAccount(btn.dataset.deleteAcct);
    openConnectModal();
    return notify(t('modal.connect.accountDeleted', { alias: target?.alias || '' }));
  }
  if (btn.dataset.disconnectAcct) {
    const acc = await adapter.disconnectAccount(btn.dataset.disconnectAcct);
    openConnectModal();
    return notify(t('modal.connect.accountDisconnected', { alias: acc?.alias || '', suffix: modeSuffix() }));
  }

  // Sidebar / Project Menu
  if (btn.dataset.openProject) return openProject(btn.dataset.openProject);
  if (btn.dataset.toggleGroup) return adapter.toggleGroupCollapse(btn.dataset.toggleGroup);
  if (btn.dataset.toggleArchived) { ui.archivedCollapsed = !ui.archivedCollapsed; return render(); }
  if (btn.dataset.newGroup) return openNewGroupModal();
  if (btn.dataset.projMenu) {
    const r = btn.getBoundingClientRect();
    ui.popover = { kind: 'project', projectId: btn.dataset.projMenu, x: r.right + 4, y: r.top };
    return renderPopover();
  }
  if (btn.dataset.popPin) { await adapter.togglePinProject(btn.dataset.popPin); ui.popover = null; return renderPopover(); }
  if (btn.dataset.popRename) { const id = btn.dataset.popRename; ui.popover = null; renderPopover(); return openRenameProjectModal(id); }
  if (btn.dataset.popMove) { const id = btn.dataset.popMove; ui.popover = null; renderPopover(); return openMoveGroupModal(id); }
  if (btn.dataset.popCross || btn.dataset.openCrossSend) { const id = btn.dataset.popCross || btn.dataset.openCrossSend; const targetId = btn.dataset.crossTarget || ''; ui.popover = null; renderPopover(); return openCrossProjectModal(id, targetId); }
  if (btn.dataset.popArchive) {
    const id = btn.dataset.popArchive;
    const target = adapter.getProject(id);
    const willArchive = !target?.archived;
    ui.popover = null;
    renderPopover();
    await adapter.toggleArchiveProject(id);
    if (willArchive && ui.view === 'project' && ui.projectId === id) openHome();
    return notify(willArchive ? `已归档项目「${target?.name || ''}」，可在侧栏底部「已归档」中恢复。` : `已恢复项目「${target?.name || ''}」。`);
  }
  if (btn.dataset.popDelete) { const id = btn.dataset.popDelete; ui.popover = null; renderPopover(); return openDeleteProjectModal(id); }
  if (btn.dataset.archiveInstead) {
    const id = btn.dataset.archiveInstead;
    const target = adapter.getProject(id);
    await adapter.toggleArchiveProject(id);
    closeModal();
    if (ui.view === 'project' && ui.projectId === id) openHome();
    return notify(`已将「${target?.name || ''}」移入已归档。`);
  }
  if (btn.dataset.confirmDeleteProject) {
    const id = btn.dataset.confirmDeleteProject;
    const target = adapter.getProject(id);
    await adapter.deleteProject(id);
    closeModal();
    if (ui.view === 'project' && ui.projectId === id) openHome();
    return notify(`已永久删除项目「${target?.name || ''}」。`);
  }

  // Home Sample Task
  if (btn.dataset.trySample) {
    const prim = adapter.getConnectedAccounts('codex')[0] || adapter.getConnectedAccounts()[0];
    const back = adapter.getConnectedAccounts('antigravity')[0] || adapter.getConnectedAccounts('api')[0];
    const sampleProj = adapter.createProjectFromWizard({
      general: {
        providerId: prim.providerId,
        accountId: prim.id,
        modelId: adapter.getProvider(prim.providerId).models[0].id,
        effort: 'medium',
        displayName: '总负责人',
        responsibility: BASE_ROLE_META.GENERAL_LEADER.desc,
        backup: back ? {
          enabled: true,
          providerId: back.providerId,
          accountId: back.id,
          modelId: adapter.getProvider(back.providerId).models[0].id,
          effort: 'medium',
          autoSwitchOnQuota: true,
          costLimitUsd: 5,
        } : { enabled: false },
      },
      members: [],
      projectName: '示例 · 主备接力简报（演示）',
      projectGoal: '一键体验总负责人主备账号接力与交付卡片',
      groupId: adapter.getState().groups[1]?.id || null,
    });
    openProject(sampleProj.id, { tab: 'mindmap' });
    return notify('已创建绑定主备账号的示例项目，点击上方按钮即可模拟额度耗尽接力！');
  }

  if (btn.dataset.readiness) return inspectAccount(adapter,btn.dataset.readiness);
  if (btn.dataset.claudeRuntimeCheck) return showClaudeRuntimeCheck(adapter);
  if (btn.dataset.faultReports) return faultReports?.show();
  if (btn.dataset.diagnostics) {
    const project = adapter.getProject(btn.dataset.diagnostics);
    if (project) return showDiagnostics(adapter, project);
  }
  if (btn.dataset.sessionHub) {
    const pid=btn.dataset.sessionHub;
    return showSessionHub(adapter,pid,async runId=>{
      await adapter.refresh(false);
      openProject(pid,{runId,tab:'output'});
    });
  }
  if (btn.dataset.importProjectNote && ui.wizard) {
    syncWizardStep2Inputs();
    const wizard=ui.wizard;
    return importFromFile(async note=>{
      if(ui.wizard!==wizard)return;
      wizard.importedNote=note;
      if(!wizard.projectName.trim())wizard.projectName=note.title.slice(0,60);
      render();
    });
  }
  if (btn.dataset.removeImport && ui.wizard) {
    syncWizardStep2Inputs();ui.wizard.importedNote=null;return render();
  }
  if (btn.dataset.addDiscussionMember && ui.wizard?.nativeSession) {
    const wizard=ui.wizard;
    if(wizard.members.length>=3)return;
    return chooseDiscussionMember(adapter,(account,model)=>{
      if(ui.wizard!==wizard||wizard.members.length>=3)return;
      const member={tempId:'discussion-'+crypto.randomUUID(),baseRole:'PARTICIPANT',displayName:(model.name||model.id).slice(0,40),
        responsibility:'根据项目共享资料参与小组讨论',providerId:account.providerId,accountId:account.id,modelId:model.id,effort:defaultEffortFor(model),leaderId:'',backups:[]};
      wizard.members.push(member);
      wizard.expandedMemberId=member.tempId;
      render();
    });
  }
  // Wizard Controls
  if (btn.dataset.wizardCancel) { ui.wizard = null; return openHome(); }
  if (btn.dataset.wizAddGemini && ui.wizard?.nativeSession) {
    syncWizardStep2Inputs();
    const wizard = ui.wizard;
    if (wizard.members.length >= 3 || wizard.members.some(member => member.providerId === 'gemini-api')) return;
    const account = adapter.getConnectedAccounts('gemini-api').find(item => item.models?.length);
    if (!account) return openConnectModal('gemini-api', null);
    const model = adapter.getModels('gemini-api', account.id)[0];
    if (!model) return notify('请先刷新 Gemini 账号的模型列表。');
    const member = {
      tempId: 'gemini-' + account.id, baseRole: 'PARTICIPANT', displayName: 'Gemini',
      responsibility: '独立提供意见并参与小组讨论', providerId: 'gemini-api', accountId: account.id,
      modelId: model.id, effort: defaultEffortFor(model), leaderId: '', backups: [],
    };
    wizard.members.push(member);
    wizard.expandedMemberId = member.tempId;
    return render();
  }
  if (btn.dataset.wizNativeSessionBrowse && ui.wizard) {
    return browseWizardNativeSessions(ui.wizard, adapter.getAccount($('#wizNativeSessionAccount')?.value));
  }
  if (btn.dataset.wizNativeSessionAlt && ui.wizard) {
    return browseWizardNativeSessions(ui.wizard, adapter.getAccount(btn.dataset.wizNativeSessionAlt));
  }
  if (btn.dataset.wizNativeSessionNext && ui.wizard?.nativeSession) {
    const current = adapter.getAccount($('#wizNativeSessionAccount')?.value);
    const first = ui.wizard.nativeSession;
    const next = current && (current.id !== first.accountId || current.id === ui.wizard.manualSessionAccountId) ? current
      : wizardSessionAccounts().find(account => account.providerId !== first.provider)
        || wizardSessionAccounts().find(account => account.id !== first.accountId) || current;
    return browseWizardNativeSessions(ui.wizard, next);
  }
  if (btn.dataset.wizNativeSession && ui.wizard) {
    syncWizardStep2Inputs();
    const candidate = ui.wizard.nativeSessionCandidates.find(item => item.sessionId === btn.dataset.wizNativeSession);
    if (!candidate) return notify('这个对话已不在列表中，请重新浏览。');
    const account = adapter.getAccount(candidate.accountId);
    if (account?.providerId !== candidate.provider || !['connected', 'quota_exhausted'].includes(account.status)) {
      return notify('这个对话对应的账号已断开，请重新连接后再选。');
    }
    const models = account ? adapter.getModels(candidate.provider, account.id) : [];
    const selectedModel = models.find(item => item.id === ui.wizard.general.modelId)
      || (candidate.provider === 'antigravity' && models.find(item => /^gemini/i.test(item.id))) || models[0];
    if (!account || !selectedModel) return notify('请先连接这个 AI 的账号并读取模型列表。');
    const wizard = ui.wizard;
    const target = {
      providerId: candidate.provider, accountId: account.id, modelId: selectedModel.id,
      effort: defaultEffortFor(selectedModel), backups: [], backup: null,
    };
    if (wizard.nativeSession) {
      if ([wizard.nativeSession, ...wizard.members.map(member => member.nativeSession)].some(session => session?.provider === candidate.provider && session?.sessionId === candidate.sessionId)) return;
      if (wizard.members.length >= 3) return notify('一个对话小组最多选 4 场原对话。');
      wizard.members.push({ ...target, tempId: 'session-' + candidate.sessionId, baseRole: 'PARTICIPANT',
        displayName: candidate.title.slice(0, 40), responsibility: '根据原对话向小组提供意见', leaderId: '', nativeSession: candidate });
      wizard.nativeSession.takeoverConfirmed = false;
      wizard.nativeSessionFeedback = '';
      wizard.nativeSessionAlternatives = [];
      return render();
    }
    ui.wizard.nativeSession = candidate;
    ui.wizard.nativeSession.takeoverConfirmed = false;
    ui.wizard.nativeSessionAccountId = account.id;
    ui.wizard.manualSessionAccountId = '';
    ui.wizard.workspaceDir = candidate.cwd;
    Object.assign(ui.wizard.general, target);
    ui.wizard.generalManualSelection = true;
    ui.wizard.expandedGeneral = false;
    ui.wizard.coordinatorMode = 'solo';
    ui.wizard.members = [];
    ui.wizard.autoStaffing = false;
    if (!ui.wizard.projectName.trim()) ui.wizard.projectName = candidate.title.slice(0, 60);
    return render();
  }
  if (btn.dataset.wizNativeSessionClear && ui.wizard) {
    syncWizardStep2Inputs();
    ui.wizard.nativeSession = null;
    ui.wizard.nativeSessionCandidates = [];
    ui.wizard.nativeSessionFeedback = '';
    ui.wizard.nativeSessionAlternatives = [];
    ui.wizard.members = [];
    return render();
  }
  if (btn.dataset.wizNativeSessionRemove && ui.wizard?.nativeSession) {
    syncWizardStep2Inputs();
    ui.wizard.members = ui.wizard.members.filter(member => member.nativeSession?.sessionId !== btn.dataset.wizNativeSessionRemove);
    return render();
  }
  if (btn.dataset.wizardNext) {
    if (ui.wizard) {
      syncWizardStep2Inputs();
      if (ui.wizard.nativeSession && !ui.wizard.nativeSession.takeoverConfirmed) {
        $('#wizNativeSessionTakeoverConfirmed')?.focus();
        return notify(t('nativePicker.confirmRequired'));
      }
      const goal = (ui.wizard.projectGoal || '').trim();
      if (!ui.wizard.nativeSession && goal && ui.wizard.goalMatchedKey !== goal) {
        applyBlueprintToWizard(ui.wizard);
      } else if (!goal && ui.wizard.goalMatchedKey) {
        ui.wizard.goalMatchedKey = '';
        ui.wizard.autoMatchedSummary = '';
      }
      ui.wizard.step = 2;
      render();
    }
    return;
  }
  if (btn.dataset.wizardPrev) { if (ui.wizard) { syncWizardStep2Inputs(); ui.wizard.step = 1; render(); } return; }
  if (btn.dataset.wizRematch && ui.wizard) {
    applyBlueprintToWizard(ui.wizard);
    render();
    return notify('已按项目备注与实时剩余额度重新匹配职位和模型。');
  }
  if (btn.dataset.wizToggleGeneral && ui.wizard) {
    ui.wizard.expandedGeneral = !ui.wizard.expandedGeneral;
    if (ui.wizard.expandedGeneral) ui.wizard.expandedMemberId = null;
    return render();
  }
  if (btn.dataset.wizApplyRec && ui.wizard) {
    const target = findWizardTarget(btn.dataset.wizApplyRec);
    if (ui.wizard.nativeSession && (target === ui.wizard.general || target?.nativeSession)) return;
    const acc = adapter.getAccount(btn.dataset.recAccount);
    if (target && acc) {
      target.providerId = acc.providerId;
      target.accountId = acc.id;
      target.modelId = btn.dataset.recModel;
      const mod = adapter.getModel(acc.providerId, btn.dataset.recModel, acc.id);
      target.effort = btn.dataset.recEffort || defaultEffortFor(mod);
      target.backups = ensureBackupsArray(target).filter(b => b.accountId !== acc.id);
      render();
      return notify(`已为「${target.displayName || '成员'}」应用推荐模型。`);
    }
    return;
  }
  if (btn.dataset.coordinatorMode && ui.wizard) {
    const wizard = ui.wizard;
    const mode = btn.dataset.coordinatorMode;
    if (!Object.hasOwn(coordinatorModes, mode)) return;
    syncWizardStep2Inputs();
    wizard.coordinatorMode = mode;
    wizard.step = 1;
    if (!wizard.generalManualSelection && !ensureBackupsArray(wizard.general).length) {
      const recommendation = getDynamicRecommendations('GENERAL_LEADER', wizard.general, mode)[0];
      if (recommendation) applyGeneralRecommendation(wizard, recommendation);
    }
    return render();
  }
  if (btn.dataset.toggleBackup) {
    syncWizardStep2Inputs();
    const target = findWizardTarget(btn.dataset.toggleBackup);
    if (!target) return;
    const enable = btn.dataset.enable === '1';
    if (!target.backup) {
      target.backup = { enabled: false, providerId: 'antigravity', accountId: '', modelId: '', effort: 'medium', autoSwitchOnQuota: true, costLimitUsd: 5 };
    }
    target.backup.enabled = enable;
    if (enable) {
      // Pick a different provider by default to show cross-AI backup power!
      const altProv = adapter.getState().providers.find(p => p.id !== target.providerId && adapter.getConnectedAccounts(p.id).length > 0)
        || adapter.getProvider(target.providerId);
      const altAcc = defaultAccountForProvider(altProv.id);
      const altMod = altProv.models[0];
      target.backup.providerId = altProv.id;
      target.backup.accountId = altAcc?.id || '';
      target.backup.modelId = altMod?.id || '';
      target.backup.effort = defaultEffortFor(altMod);
      target.backup.autoSwitchOnQuota = true;
      target.backup.costLimitUsd = (altAcc?.billingType ?? altProv.billingType) === 'payg' ? 5 : null;
    }
    return render();
  }
  if (btn.dataset.wizToggleMember) {
    if (!ui.wizard) return;
    syncWizardStep2Inputs();
    const id = btn.dataset.wizToggleMember;
    ui.wizard.expandedMemberId = ui.wizard.expandedMemberId === id ? null : id;
    render();
    if (ui.wizard.expandedMemberId) {
      document.querySelector(`[data-draft-member="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
    return;
  }
  if (btn.dataset.wizAddRole) {
    if (!ui.wizard || ui.wizard.nativeSession) return;
    syncWizardStep2Inputs();
    const role = btn.dataset.wizAddRole;
    if (role === 'REVIEWER' && ui.wizard.members.some(m => m.baseRole === 'REVIEWER')) {
      return notify('每个项目最多添加 1 位独立审查员。');
    }
    const draftExisting = [{ ...ui.wizard.general, role: 'GENERAL_LEADER' }, ...ui.wizard.members];
    const rec = getDynamicRecommendations(role, ui.wizard.general, ui.wizard.coordinatorMode, {
      memberName: BASE_ROLE_META[role].label,
      memberFunction: BASE_ROLE_META[role].desc,
      existingMembers: draftExisting,
    })[0];
    const firstAcc = rec ? adapter.getAccount(rec.accountId) : adapter.getConnectedAccounts()[0];
    const prov = adapter.getProvider(rec?.providerId || firstAcc?.providerId || 'codex');
    const mod = (rec?.modelId ? adapter.getModel(prov?.id, rec.modelId, firstAcc?.id) : null)
      || adapter.getModels(prov?.id, firstAcc?.id)[0] || prov?.models?.[0] || null;
    const tempId = `tmp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
    ui.wizard.members.push({
      tempId,
      baseRole: role,
      displayName: BASE_ROLE_META[role].label,
      responsibility: BASE_ROLE_META[role].desc,
      providerId: prov?.id || 'codex',
      accountId: firstAcc?.id || '',
      modelId: mod?.id || '',
      effort: rec?.effort || defaultEffortFor(mod),
      backups: [],
      leaderId: '',
    });
    ui.wizard.expandedMemberId = tempId;
    render();
    document.querySelector(`[data-draft-member="${CSS.escape(tempId)}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    return;
  }
  if (btn.dataset.wizPickRec) {
    if (!ui.wizard || ui.wizard.nativeSession) return;
    syncWizardStep2Inputs();
    const role = btn.dataset.wizPickRec;
    if (role === 'REVIEWER' && ui.wizard.members.some(m => m.baseRole === 'REVIEWER')) {
      return notify('每个项目最多添加 1 位独立审查员。');
    }
    const draftExisting = role === 'GENERAL_LEADER'
      ? ui.wizard.members
      : [{ ...ui.wizard.general, role: 'GENERAL_LEADER' }, ...ui.wizard.members];
    const rc = getDynamicRecommendations(role, ui.wizard.general, ui.wizard.coordinatorMode, {
      memberName: role === 'GENERAL_LEADER' ? ui.wizard.general.displayName : '',
      memberFunction: role === 'GENERAL_LEADER' ? ui.wizard.general.responsibility : '',
      existingMembers: draftExisting,
    }).find(item => item.accountId === btn.dataset.recAccount && item.modelId === btn.dataset.recModel);
    if (!rc) { render(); return notify('账号或模型状态已变化，请重新选择。'); }
    if (role === 'GENERAL_LEADER') {
      ui.wizard.generalManualSelection = true;
      applyGeneralRecommendation(ui.wizard, rc);
      return render();
    }
    const tempId = `tmp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
    ui.wizard.members.push({
      tempId,
      baseRole: role,
      displayName: rc.displayName,
      responsibility: rc.responsibility,
      providerId: rc.providerId,
      accountId: rc.accountId,
      modelId: rc.modelId,
      effort: rc.effort,
      backups: [],
      leaderId: '',
    });
    ui.wizard.expandedMemberId = tempId;
    render();
    document.querySelector(`[data-draft-member="${CSS.escape(tempId)}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    return;
  }
  if (btn.dataset.wizRemoveMember) {
    if (!ui.wizard) return;
    syncWizardStep2Inputs();
    if (ui.wizard.expandedMemberId === btn.dataset.wizRemoveMember) ui.wizard.expandedMemberId = null;
    ui.wizard.members = ui.wizard.members.filter(m => m.tempId !== btn.dataset.wizRemoveMember);
    return render();
  }
  if (btn.dataset.wizardCreate) {
    if (!ui.wizard) return;
    syncWizardStep2Inputs();
    if (!ui.wizard.projectName.trim()) {
      ui.wizard.projectName = `主备接力项目 · ${new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date())}`;
    }
    const wantAutoStaffing = Boolean(ui.wizard.autoStaffing);
    const created = await adapter.createProjectFromWizard(ui.wizard);
    if (wantAutoStaffing && created?.id) {
      if (adapter.demo) {
        created.autoStaffing = true;
      } else {
        await fetch(`/api/projects/${encodeURIComponent(created.id)}/auto-staffing`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: true }),
        }).catch(() => {});
        await adapter.refresh?.(false);
      }
    }
    ui.wizard = null;
    openProject(created.id, { tab: 'mindmap' });
    return notify(`已创建项目「${created.name}」。`);
  }

  // UI Back Navigation
  if (btn.dataset.uiGoBack) {
    if (!goBackUiStep()) notify('没有更早的上一步页面。');
    return;
  }

  // Project Tabs & Node/Edge Interactions
  if (btn.dataset.jumpRunIssue && ui.projectId) {
    const project = adapter.getProject(ui.projectId);
    const run = project?.runs.find(item => item.id === btn.dataset.jumpRunIssue);
    if (project && run) jumpToRunIssue(project, run);
    return;
  }
  if (btn.dataset.supervise) {
    pushNavHistory();
    ui.tab = 'supervision';
    render();
    if (supervision) supervision.focusMember = btn.dataset.supervise;
    return;
  }
  if (btn.dataset.supervisorNode) {
    pushNavHistory();
    ui.tab = 'mindmap';
    ui.selectedTarget = { type: 'node', id: btn.dataset.supervisorNode };
    return render();
  }
  if (btn.dataset.supervisorRefresh) return refreshSupervision(supervision);
  if (btn.dataset.supervisorAction) {
    const card = btn.closest('[data-supervisor-member]');
    return openSupervisionControl(card?.dataset.supervisorMember, btn.dataset.supervisorAction);
  }
  if (btn.dataset.switchTab) {
    if (ui.tab !== btn.dataset.switchTab) pushNavHistory();
    ui.tab = btn.dataset.switchTab;
    if (ui.tab === 'output' && ui.projectId) adapter.markRunRead(ui.projectId, ui.runId);
    if (ui.tab === 'evidence' && ui.projectId && ui.runId) {
      void adapter.fetchRunEvidence(ui.projectId, ui.runId).catch(() => {});
    }
    return render();
  }
  if (btn.dataset.refreshEvidence && ui.projectId) {
    await adapter.fetchRunEvidence(ui.projectId, btn.dataset.refreshEvidence);
    return notify('已刷新共享资料库。');
  }
  if (btn.dataset.toggleEvidenceExcerpt) {
    const id = btn.dataset.toggleEvidenceExcerpt;
    if (ui.expandedEvidenceIds.has(id)) ui.expandedEvidenceIds.delete(id);
    else ui.expandedEvidenceIds.add(id);
    return render();
  }
  if (btn.dataset.openCheckpoint && ui.projectId) {
    return openCheckpointModal(ui.projectId, btn.dataset.openCheckpoint);
  }
  if (btn.dataset.amPickRec) {
    applyAddMemberRecommendation({
      providerId: btn.dataset.recProvider,
      accountId: btn.dataset.recAccount,
      modelId: btn.dataset.recModel,
      effort: btn.dataset.recEffort,
    });
    return notify('已套用推荐模型配置。');
  }
  if (btn.dataset.openStaffingPool) {
    return openStaffingPoolModal(btn.dataset.openStaffingPool);
  }
  if (btn.dataset.openLocalDirector) return openLocalDirector();
  if (btn.dataset.openSelfUpdate) return openSelfUpdateModal();
  if (btn.dataset.openReminders) {
    ui.remindersOpen = true;
    reminderState.error = '';
    renderRemindersModal();
    return void refreshReminders();
  }
  if (btn.dataset.reminderAdd) {
    const title = document.getElementById('reminderTitle')?.value || '';
    const at = document.getElementById('reminderAt')?.value || '';
    const input = at ? { title, dueAt: new Date(at).toISOString() } : { title, minutes: Number(document.getElementById('reminderMinutes')?.value) };
    if (await reminderCommand(() => adapter.createReminder(input))) {
      for (const id of ['reminderTitle', 'reminderAt']) { const el = document.getElementById(id); if (el) el.value = ''; }
      notify(t('reminders.added'));
    }
    return;
  }
  if (btn.dataset.reminderAct && btn.dataset.reminderTarget) {
    const action = btn.dataset.reminderAct;
    if (!['snooze', 'dismiss', 'delete'].includes(action)) return;
    return void reminderCommand(() => adapter.reminderAction(btn.dataset.reminderTarget, action, action === 'snooze' ? { minutes: 10 } : {}));
  }
  if (btn.dataset.iterationProject) {
    closeModal();
    return openProject(btn.dataset.iterationProject, { runId: updateState.info?.iteration?.runId, tab: 'output' });
  }
  if (btn.dataset.iterationStart) return selfUpdateAction('iterate');
  if (btn.dataset.iterationCancel) return selfUpdateAction('cancel');
  if (btn.dataset.selfUpdateCheck) return selfUpdateAction('check');
  if (btn.dataset.selfUpdateStart) return selfUpdateAction('start');
  if (btn.dataset.selfUpdateReload) return location.reload();
  if (btn.dataset.staffingPoolAdd && ui.staffingPool) {
    const draft = ui.staffingPool;
    const account = adapter.getAccount($('#spAccount')?.value || '');
    const modelId = $('#spModel')?.value || '';
    const effort = $('#spEffort')?.value || '';
    if (!account || !modelId || !effort) return notify(t('staffingPool.pickFirst'));
    const candidate = { providerId: account.providerId, accountId: account.id, modelId, effort };
    const duplicate = draft.candidates.some(item => item.providerId === candidate.providerId && item.accountId === candidate.accountId
      && item.modelId === candidate.modelId && item.effort === candidate.effort);
    if (!duplicate) draft.candidates.push(candidate);
    Object.assign(draft, { accountId: account.id, modelId, effort });
    renderStaffingPoolModal();
    return notify(duplicate ? t('staffingPool.duplicate') : t('staffingPool.added'));
  }
  if (btn.dataset.staffingPoolRemove !== undefined && ui.staffingPool) {
    ui.staffingPool.candidates.splice(Number(btn.dataset.staffingPoolRemove), 1);
    return renderStaffingPoolModal();
  }
  if (btn.dataset.staffingPoolSave && ui.staffingPool) {
    const draft = ui.staffingPool;
    btn.disabled = true;
    try {
      await adapter.setStaffingPool(draft.projectId, { mode: draft.mode, candidates: draft.candidates, fillAll: draft.mode === 'pool' && draft.fillAll === true });
      closeModal();
      render();
      return notify(draft.mode === 'pool'
        ? t('staffingPool.savedPool', { count: draft.candidates.length })
        : t('staffingPool.savedAuto'));
    } catch (error) {
      btn.disabled = false;
      return notify(error?.message || t('staffingPool.saveFailed'));
    }
  }
  if (btn.dataset.toggleAutoStaffing) {
    const projectId = btn.dataset.toggleAutoStaffing;
    const proj = adapter.getProject(projectId);
    if (!proj) return;
    const nextEnabled = !proj.autoStaffing;
    if (adapter.demo) {
      proj.autoStaffing = nextEnabled;
      render();
      return notify(nextEnabled
        ? '已开启自动增员：复杂任务将由总负责人自动按推荐增员。'
        : '已关闭自动增员：复杂任务增员前将先提交审批。');
    }
    btn.disabled = true;
    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/auto-staffing`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: nextEnabled }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || '切换自动增员开关失败。');
      proj.autoStaffing = Boolean(data.autoStaffing ?? nextEnabled);
      if (typeof adapter.refresh === 'function') await adapter.refresh();
      render();
      return notify(proj.autoStaffing
        ? '已开启自动增员：复杂任务将由总负责人自动按推荐增员。'
        : '已关闭自动增员：复杂任务增员前将先提交审批。');
    } catch (error) {
      render();
      return notify(error?.message || '切换自动增员开关失败。');
    } finally {
      btn.disabled = false;
    }
  }
  if (btn.dataset.toggleAutoFallback) {
    const projectId = btn.dataset.toggleAutoFallback;
    const proj = adapter.getProject(projectId);
    if (!proj) return;
    const nextEnabled = !proj.autoFallbackAccounts;
    if (adapter.demo) {
      proj.autoFallbackAccounts = nextEnabled;
      render();
      return notify(nextEnabled
        ? (getLocale() === 'en' ? 'Auto Fallback Pool enabled.' : '已开启自动借用备用号：主备均不可用时将自动借用其他已连订阅/本地账号兜底。')
        : (getLocale() === 'en' ? 'Auto Fallback Pool disabled.' : '已关闭自动借用备用号：仅使用已明确指定的账号。'));
    }
    btn.disabled = true;
    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/auto-fallback-accounts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: nextEnabled }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || '切换自动借用备用号开关失败。');
      proj.autoFallbackAccounts = Boolean(data.autoFallbackAccounts ?? nextEnabled);
      if (typeof adapter.refresh === 'function') await adapter.refresh();
      render();
      return notify(proj.autoFallbackAccounts
        ? (getLocale() === 'en' ? 'Auto Fallback Pool enabled.' : '已开启自动借用备用号：主备均不可用时将自动借用其他已连订阅/本地账号兜底。')
        : (getLocale() === 'en' ? 'Auto Fallback Pool disabled.' : '已关闭自动借用备用号：仅使用已明确指定的账号。'));
    } catch (error) {
      render();
      return notify(error?.message || '切换自动借用备用号开关失败。');
    } finally {
      btn.disabled = false;
    }
  }
  if (btn.dataset.openWorkspaceModal) {
    return openWorkspaceModal(btn.dataset.openWorkspaceModal);
  }
  if (btn.dataset.openRulesModal) {
    return openProjectRulesModal(btn.dataset.openRulesModal);
  }
  if (btn.dataset.openSchedulesModal) {
    return openSchedulesModal(btn.dataset.openSchedulesModal, { reset: true });
  }
  if (btn.dataset.schedWeekday !== undefined && ui.scheduleModal) {
    const day = Number(btn.dataset.schedWeekday);
    const list = ui.scheduleModal.weekdays || [];
    ui.scheduleModal.weekdays = list.includes(day) ? list.filter(d => d !== day) : [...list, day].sort((a, b) => a - b);
    ui.scheduleModal.error = '';
    return renderSchedulesModal();
  }
  if (btn.dataset.schedCancelEdit && ui.scheduleModal) {
    ui.scheduleModal = createScheduleDraft(ui.scheduleModal.projectId);
    return renderSchedulesModal();
  }
  if (btn.dataset.schedEdit && ui.scheduleModal) {
    const item = (adapter.getProjectSchedules(ui.scheduleModal.projectId) || []).find(s => s.id === btn.dataset.schedEdit);
    if (!item) return;
    ui.scheduleModal = createScheduleDraft(ui.scheduleModal.projectId, item);
    return renderSchedulesModal();
  }
  if (btn.dataset.schedToggle && ui.scheduleModal) {
    const pid = ui.scheduleModal.projectId;
    const item = (adapter.getProjectSchedules(pid) || []).find(s => s.id === btn.dataset.schedToggle);
    if (!item) return;
    btn.disabled = true;
    try {
      await adapter.updateSchedule(pid, item.id, { enabled: !item.enabled });
      if (ui.scheduleModal && ui.scheduleModal.projectId === pid && $('#dialog')?.open) {
        ui.scheduleModal.error = '';
        ui.scheduleModal.feedback = t(item.enabled ? 'modal.sched.disabledFeedback' : 'modal.sched.enabledFeedback', { name: item.name || formatScheduleFreq(item) });
        renderSchedulesModal();
      }
      render();
    } catch (err) {
      if (ui.scheduleModal && ui.scheduleModal.projectId === pid && $('#dialog')?.open) {
        ui.scheduleModal.error = err?.message || t('modal.sched.toggleFailed');
        renderSchedulesModal();
      } else {
        notify(err?.message || t('modal.sched.toggleFailed'));
      }
    }
    return;
  }
  if (btn.dataset.schedTrigger && ui.scheduleModal) {
    const pid = ui.scheduleModal.projectId;
    const sid = btn.dataset.schedTrigger;
    const item = (adapter.getProjectSchedules(pid) || []).find(s => s.id === sid);
    btn.disabled = true;
    btn.textContent = t('btn.running');
    try {
      const res = await adapter.triggerSchedule(pid, sid);
      const label = item?.action === 'stop' ? t('modal.sched.triggeredStop') : t('modal.sched.triggeredStart');
      const msg = res?.message || `${label}${res?.runId ? t('modal.sched.triggeredNewRun') : ''}`;
      if (ui.scheduleModal && ui.scheduleModal.projectId === pid && $('#dialog')?.open) {
        ui.scheduleModal.error = '';
        ui.scheduleModal.feedback = msg;
        renderSchedulesModal();
      } else {
        notify(msg);
      }
      render();
    } catch (err) {
      if (ui.scheduleModal && ui.scheduleModal.projectId === pid && $('#dialog')?.open) {
        ui.scheduleModal.error = err?.message || t('modal.sched.runNowFailed');
        renderSchedulesModal();
      } else {
        notify(err?.message || t('modal.sched.runNowFailed'));
      }
    }
    return;
  }
  if (btn.dataset.schedAskDelete && ui.scheduleModal) {
    ui.scheduleModal.confirmDeleteId = btn.dataset.schedAskDelete;
    ui.scheduleModal.error = '';
    return renderSchedulesModal();
  }
  if (btn.dataset.schedCancelDelete && ui.scheduleModal) {
    ui.scheduleModal.confirmDeleteId = null;
    return renderSchedulesModal();
  }
  if (btn.dataset.schedConfirmDelete && ui.scheduleModal) {
    const pid = ui.scheduleModal.projectId;
    const sid = btn.dataset.schedConfirmDelete;
    btn.disabled = true;
    try {
      await adapter.deleteSchedule(pid, sid);
      if (ui.scheduleModal.editingId === sid) {
        ui.scheduleModal = createScheduleDraft(pid);
      } else {
        ui.scheduleModal.confirmDeleteId = null;
      }
      ui.scheduleModal.error = '';
      ui.scheduleModal.feedback = t('modal.sched.deletedFeedback');
      renderSchedulesModal();
      render();
    } catch (err) {
      ui.scheduleModal.error = err?.message || t('modal.sched.deleteFailed');
      renderSchedulesModal();
    }
    return;
  }
  if (btn.dataset.deleteRule && btn.dataset.projectId) {
    await adapter.deleteProjectRule(btn.dataset.projectId, btn.dataset.deleteRule);
    openProjectRulesModal(btn.dataset.projectId);
    render();
    return notify('已删除该条项目规则。');
  }
  if (btn.dataset.openPlanApproval && ui.projectId) {
    return openPlanApprovalModal(ui.projectId, btn.dataset.openPlanApproval);
  }
  if (btn.dataset.inlineApprovePlan && ui.projectId) {
    const runId = btn.dataset.inlineApprovePlan;
    const feedback = $('#inlinePlanFeedback')?.value?.trim() || '';
    const prev = btn.textContent;
    btn.disabled = true;
    btn.textContent = t('btn.approvingPlan');
    try {
      await adapter.approvePlan(ui.projectId, runId, feedback || undefined);
      render();
      return notify('方案已批准，团队正式开工！');
    } catch (err) {
      return notify(err?.message || '批准方案失败。');
    } finally {
      btn.disabled = false;
      btn.textContent = prev;
    }
  }
  if (btn.dataset.decideStaffing && ui.projectId) {
    const runId = btn.dataset.decideStaffing;
    const approved = btn.dataset.approved === '1';
    const prev = btn.textContent;
    btn.disabled = true;
    btn.textContent = approved ? '增员并续跑中…' : t('btn.resuming');
    try {
      await adapter.decideStaffing(ui.projectId, runId, approved);
      render();
      return notify(approved ? '已批准增员，正在按额度推荐匹配临时 AI 并继续执行。' : '已按现有成员继续执行本轮任务。');
    } catch (err) {
      return notify(err?.message || '处理增员审批失败。');
    } finally {
      btn.disabled = false;
      btn.textContent = prev;
    }
  }
  if (btn.dataset.topupResume && ui.projectId) {
    const runId = btn.dataset.topupResume;
    btn.disabled = true;
    btn.textContent = t('btn.addingBudgetAndResuming');
    try {
      await adapter.resumeRun(ui.projectId, runId, 500_000);
      render();
      return notify('已追加 500K 有效 Token 预算并从检查点继续运行。');
    } finally {
      btn.disabled = false;
    }
  }
  if (btn.dataset.draftBrief) {
    const projId = btn.dataset.draftBrief;
    const comp = getComposer(projId);
    if (!comp.text.trim()) return notify('请先在输入框写几句大白话需求，再点「转任务单」。');
    const prev = btn.textContent;
    btn.disabled = true;
    btn.textContent = t('btn.organizing');
    try {
      const res = await adapter.draftBrief(projId, comp.text);
      openDraftBriefModal(projId, res);
    } catch (err) {
      notify(err?.message || '整理任务单失败。');
    } finally {
      btn.disabled = false;
      btn.textContent = prev;
    }
    return;
  }
  if (btn.dataset.applyDraftBrief) {
    const projId = btn.dataset.applyDraftBrief;
    const nextText = $('#draftBriefTextarea')?.value?.trim() || '';
    if (nextText) getComposer(projId).text = nextText;
    closeModal();
    render();
    return notify('已填入输入框，可微调后发送。');
  }
  if (btn.dataset.sendDraftBrief) {
    const projId = btn.dataset.sendDraftBrief;
    const nextText = $('#draftBriefTextarea')?.value?.trim() || '';
    if (nextText) getComposer(projId).text = nextText;
    closeModal();
    render();
    $('#project-composer-form')?.requestSubmit();
    return;
  }
  if (btn.dataset.sendMismatchFix) {
    const projId = btn.dataset.sendMismatchFix;
    const comp = getComposer(projId);
    if (btn.dataset.fixPerm) comp.permissionId = btn.dataset.fixPerm;
    if (btn.dataset.fixHost === '1') comp.allowHostWide = true;
    saveProjectComposerPrefs(projId, comp);
    closeModal();
    render();
    return executeComposerSend(projId, { bypassPermissionCheck: true });
  }
  if (btn.dataset.sendMismatchForce) {
    const projId = btn.dataset.sendMismatchForce;
    closeModal();
    return executeComposerSend(projId, { bypassPermissionCheck: true });
  }
  if (btn.dataset.pickWsInput) {
    const inputId = btn.dataset.pickWsInput;
    const inputEl = $('#' + inputId);
    const prevLabel = btn.textContent;
    btn.disabled = true;
    btn.textContent = t('btn.selecting');
    try {
      const res = await adapter.pickWorkspaceFolder(inputEl?.value?.trim() || undefined);
      const picked = res?.path || res?.dir || '';
      if (picked && inputEl) {
        inputEl.value = picked;
        if (inputId === 'wizWorkspaceDir' && ui.wizard) ui.wizard.workspaceDir = picked;
        const browserEl = $('#ws-browser-' + inputId);
        if (browserEl) browserEl.hidden = true;
      }
    } catch (err) {
      await loadInlineFolderBrowser(inputId, inputEl?.value?.trim() || undefined);
      notify(t('modal.workspace.pickerFallbackToast', { reason: localizedResponseMessage(err?.message, 'modal.workspace.pickerNoResponse') }));
    } finally {
      btn.disabled = false;
      btn.textContent = prevLabel;
    }
    return;
  }
  if (btn.dataset.toggleWsBrowser) {
    const inputId = btn.dataset.toggleWsBrowser;
    const host = $('#ws-browser-' + inputId);
    const inputEl = $('#' + inputId);
    if (host && !host.hidden) {
      host.hidden = true;
      return;
    }
    await loadInlineFolderBrowser(inputId, inputEl?.value?.trim() || undefined);
    return;
  }
  if (btn.dataset.wsBrowseGo && btn.dataset.wsBrowseTarget) {
    await loadInlineFolderBrowser(btn.dataset.wsBrowseTarget, btn.dataset.wsBrowseGo);
    return;
  }
  if (btn.dataset.wsBrowseSelect && btn.dataset.wsBrowseTarget) {
    const inputId = btn.dataset.wsBrowseTarget;
    const picked = btn.dataset.wsBrowseSelect;
    const inputEl = $('#' + inputId);
    if (inputEl) inputEl.value = picked;
    if (inputId === 'wizWorkspaceDir' && ui.wizard) ui.wizard.workspaceDir = picked;
    const host = $('#ws-browser-' + inputId);
    if (host) host.hidden = true;
    notify(t('modal.workspace.selectedFolderToast', { name: shortFolderName(picked) }));
    return;
  }
  if (btn.dataset.wsBrowseMkdirToggle) {
    const inputId = btn.dataset.wsBrowseMkdirToggle;
    const row = $('#ws-mkdir-row-' + inputId);
    if (row) {
      row.hidden = !row.hidden;
      if (!row.hidden) $('#ws-mkdir-input-' + inputId)?.focus();
    }
    return;
  }
  if (btn.dataset.wsBrowseMkdirConfirm) {
    const inputId = btn.dataset.wsBrowseMkdirConfirm;
    const host = $('#ws-browser-' + inputId);
    const nameInput = $('#ws-mkdir-input-' + inputId);
    const parentDir = host?.dataset.currentPath || '';
    const folderName = nameInput?.value?.trim() || '';
    if (!parentDir) return notify(t('modal.workspace.openParentFirst'));
    if (!folderName) return notify(t('modal.workspace.missingFolderName'));
    try {
      const created = await adapter.createWorkspaceFolder(parentDir, folderName);
      await loadInlineFolderBrowser(inputId, created?.path || parentDir);
      notify(t('modal.workspace.folderCreated', { name: folderName }));
    } catch (err) {
      notify(localizedResponseMessage(err?.message, 'modal.workspace.createFolderFailed'));
    }
    return;
  }
  if (btn.dataset.clearWorkspace) {
    try {
      await adapter.updateProjectWorkspace(btn.dataset.clearWorkspace, null);
    } catch (error) {
      return notify(localizedResponseMessage(error.message, 'modal.workspace.unbindFailed'));
    }
    closeModal();
    render();
    return notify(t('modal.workspace.unbound'));
  }
  if (btn.dataset.resumeFromModal && ui.projectId) {
    const runId = btn.dataset.resumeFromModal;
    btn.disabled = true;
    btn.textContent = t('btn.resuming');
    await adapter.resumeRun(ui.projectId, runId);
    closeModal();
    render();
    return notify('已从检查点继续运行。');
  }
  if (btn.dataset.revertStep && ui.projectId) {
    const runId = btn.dataset.revertStep;
    const snapshotId = btn.dataset.snapshotId || undefined;
    btn.disabled = true;
    btn.textContent = t('btn.rollingBack');
    try {
      const res = await adapter.revertStep(ui.projectId, runId, snapshotId);
      if ($('#dialog')?.open) {
        const [freshChk, freshSnaps] = await Promise.all([
          adapter.fetchRunCheckpoint(ui.projectId, runId).catch(() => null),
          adapter.fetchRunSnapshots(ui.projectId, runId).catch(() => null),
        ]);
        openModal(t('modal.checkpoint.title'), renderCheckpointModalBody(adapter.getProject(ui.projectId), runId, freshChk, freshSnaps));
      }
      render();
      return notify(`已回滚步骤 #${res.stepSeq}（${res.memberName}），还原 ${res.files?.length || 0} 个文件。`);
    } catch (err) {
      if ($('#dialog')?.open) closeModal();
      return openModal(t('modal.rollbackStopped.title'), `<p>${esc(err?.message || t('modal.rollbackStopped.fallback'))}</p>
        <div class="modal-actions"><button type="button" class="btn primary sm" data-close-modal="1">${esc(t('btn.close'))}</button></div>`);
    } finally {
      btn.disabled = false;
    }
  }
  if (btn.dataset.openMemberChat) {
    ui.chatMembers.set(ui.projectId, btn.dataset.openMemberChat);
    ui.tab = 'chat';
    return render();
  }
  if (btn.dataset.openRunApproval) {
    ui.tab = 'mindmap';
    ui.selectedTarget = { type: 'node', id: btn.dataset.openRunApproval };
    return render();
  }
  if (btn.dataset.editTaskPermission && ui.projectId) return openCustomPermissionModal(getComposer(ui.projectId));
  if (btn.dataset.applyRunPermission && ui.projectId) {
    const composer = getComposer(ui.projectId);
    const proj = adapter.getProject(ui.projectId);
    if (composer.permissionId === 'custom' && !composer.customPolicy) return openCustomPermissionModal(composer);
    const runId = btn.dataset.applyRunPermission;
    const label = getPermissionMeta(composer.permissionId).label;
    const needsHostWide = composer.permissionId === 'full_access' && !proj?.workspaceDir;
    if (composer.permissionId === 'full_access' && !btn.dataset.confirmed) {
      return openModal(t('modal.fullAccess.title'), `
        <p>${needsHostWide
          ? t('modal.fullAccess.noWorkspace')
          : esc(t('modal.fullAccess.withWorkspace'))}</p>
        <div class="modal-actions">
          <button type="button" class="btn ghost sm" data-close-modal="1">${esc(t('btn.cancel'))}</button>
          <button type="button" class="btn primary sm" data-apply-run-permission="${esc(runId)}" data-confirmed="1" data-grant-host-wide="${needsHostWide || composer.allowHostWide ? '1' : '0'}">${esc(t('modal.fullAccess.confirm'))}</button>
        </div>
      `);
    }
    const prevText = btn.textContent;
    btn.disabled = true;
    btn.textContent = t('btn.applying');
    try {
      const policy = composerPolicy(composer);
      if (btn.dataset.grantHostWide === '1' || needsHostWide) {
        policy.allowHostWide = true;
        composer.allowHostWide = true;
      }
      saveProjectComposerPrefs(ui.projectId, composer);
      const result = await adapter.updateRunPermission(ui.projectId, runId, policy);
      if (btn.dataset.confirmed) closeModal();
      render();
      return notify(result?.paused ? `已暂停本轮。点「继续」后将使用「${label}」。` : `本轮权限已更新为「${label}」。`);
    } catch (err) {
      notify(err?.message || '权限切换失败，请重试。');
    } finally {
      btn.disabled = false;
      btn.textContent = prevText;
    }
    return;
  }
  if (btn.dataset.selectNode) {
    if (ui.drag?.moved) return;
    pushNavHistory();
    ui.selectedTarget = { type: 'node', id: btn.dataset.selectNode };
    if (!adapter.demo && ui.projectId && ui.runId && !adapter.getRunCheckpoint(ui.projectId, ui.runId)) {
      void adapter.fetchRunCheckpoint(ui.projectId, ui.runId).catch(() => {});
    }
    return render();
  }
  if (btn.dataset.selectEdge) {
    pushNavHistory();
    ui.selectedTarget = { type: 'edge', id: btn.dataset.selectEdge };
    return render();
  }
  if (btn.dataset.closeDrawer) { ui.selectedTarget = null; return render(); }
  if (btn.dataset.openRenameMember) return openRenameMemberModal(ui.projectId, btn.dataset.openRenameMember);
  if (btn.dataset.openMemberAccounts) return openMemberAccountsModal(ui.projectId, btn.dataset.openMemberAccounts);
  if (btn.dataset.openAddMember) return openAddMemberModal(ui.projectId, btn.dataset.openAddMember);
  if (btn.dataset.resetMmLayout && ui.projectId) {
    for (const key of [...ui.customNodePos.keys()]) {
      if (key.startsWith(`${ui.projectId}:`)) ui.customNodePos.delete(key);
    }
    return render();
  }
  if (btn.dataset.stopMember) { adapter.stopMemberTask(ui.projectId, btn.dataset.stopMember); return notify('已停止该成员任务（演示）。'); }

  // Round 2 Core Demos: Primary Exhausted -> Backup Handoff | Recovery Switchback | Both Unavailable Pause
  if (btn.dataset.simPrimaryExhaust !== undefined) {
    const res = adapter.triggerDemoPrimaryExhaustedHandoff(ui.projectId, btn.dataset.simPrimaryExhaust, {
      onCompleted: ({ project, run: doneRun }) => {
        if (adapter.getState().settings.showCompletionPopup) {
          ui.completionNotifs.push({ id: `ntf-${Date.now()}`, projectId: project.id, projectName: project.name, runId: doneRun.id, round: doneRun.round });
          renderNotifStack();
        }
      },
    });
    if (res?.mode === 'handoff') {
      ui.runId = res.run.id;
      ui.selectedTarget = { type: 'node', id: res.member.id };
      render();
      return notify(`主账号额度耗尽！节点头像已自动切换为备用「${res.backupAcc.alias}」并从检查点继续（演示）。`);
    }
    if (res?.mode === 'paused') {
      ui.runId = res.run.id;
      ui.selectedTarget = { type: 'node', id: res.member.id };
      render();
      return notify('无可用备用账号，项目已暂停并弹出顶部红色警报（演示）。');
    }
    return;
  }
  if (btn.dataset.simRecoverPrimary) {
    const res = adapter.triggerDemoPrimaryRecoverySwitchback(ui.projectId, btn.dataset.simRecoverPrimary);
    if (res) {
      ui.selectedTarget = { type: 'node', id: res.member.id };
      render();
      return notify(`主账号「${res.primaryAcc?.alias}」已恢复，已在安全节点切回并更新头像（演示）。`);
    }
    return;
  }
  if (btn.dataset.simBothUnavailable !== undefined) {
    const res = adapter.triggerDemoBothUnavailablePause(ui.projectId, btn.dataset.simBothUnavailable);
    if (res) {
      ui.runId = res.run.id;
      ui.selectedTarget = null; // 留待用户点击顶部红警报体验跳转定位！
      render();
      return notify('主备账号均不可用！项目已暂停，请点击顶部红色警报验证跳转到故障节点与记录。');
    }
    return;
  }
  if (btn.dataset.triggerHandoffFail) {
    const res = adapter.triggerDemoHandoffFailure(ui.projectId);
    if (res) {
      ui.runId = res.run.id;
      ui.selectedTarget = null;
      render();
      return notify('已模拟成员交接红线，请点击顶部红色警报定位。');
    }
    return;
  }
  if (btn.dataset.retryEdge) {
    adapter.retryDemoEdgeHandoff(ui.projectId, ui.runId, btn.dataset.retryEdge);
    return notify('已重新完成交接并恢复（演示）。');
  }

  // Alerts & Completion Notifications
  if (btn.dataset.jumpAlert) {
    const alert = adapter.getState().alerts.find(a => a.id === btn.dataset.jumpAlert);
    if (!alert) return;
    const project = adapter.getProject(alert.projectId);
    const run = project?.runs.find(item => item.id === alert.runId);
    if (project && run) jumpToRunIssue(project, run, alertIssue(alert));
    return;
  }
  if (btn.dataset.dismissAlert) return adapter.dismissAlert(btn.dataset.dismissAlert);
  if (btn.dataset.openNotif) {
    const n = ui.completionNotifs.find(x => x.id === btn.dataset.openNotif);
    if (!n) return;
    ui.completionNotifs = ui.completionNotifs.filter(x => x.id !== n.id);
    openProject(n.projectId, { runId: n.runId, tab: 'output' });
    adapter.markRunRead(n.projectId, n.runId);
    return;
  }
  if (btn.dataset.dismissNotif) {
    ui.completionNotifs = ui.completionNotifs.filter(x => x.id !== btn.dataset.dismissNotif);
    return renderNotifStack();
  }

  // Composer Attachments
  if (btn.id === 'attachMenuBtn') {
    if (ui.popover?.kind === 'attach') {
      ui.popover = null;
      btn.classList.remove('active');
      return renderPopover();
    }
    const r = btn.getBoundingClientRect();
    ui.popover = { kind: 'attach', x: r.left, y: r.top };
    btn.classList.add('active');
    return renderPopover();
  }
  if (btn.dataset.pickRealFiles) { ui.popover = null; renderPopover(); $('#realFilePicker')?.click(); return; }
  if (btn.dataset.addAllSamples) {
    const comp = getComposer(ui.projectId);
    for (const s of SAMPLE_ATTACHMENTS) { if (!comp.attachments.some(a => a.name === s.name)) comp.attachments.push({ ...s }); }
    ui.popover = null;
    render();
    return notify('已加入 3 份样例资料（演示）。');
  }
  if (btn.dataset.addSampleOne) {
    const s = SAMPLE_ATTACHMENTS.find(x => x.id === btn.dataset.addSampleOne);
    if (s) {
      const comp = getComposer(ui.projectId);
      if (!comp.attachments.some(a => a.name === s.name)) comp.attachments.push({ ...s });
    }
    ui.popover = null;
    return render();
  }
  if (btn.dataset.removeAtt) {
    const comp = getComposer(ui.projectId);
    comp.attachments = comp.attachments.filter(a => a.id !== btn.dataset.removeAtt);
    return render();
  }

  // Voice Input & AI Chinese Correction (never auto-sends)
  if (btn.dataset.voiceTogglePanel) return toggleVoicePanel(btn.dataset.voiceTogglePanel);
  if (btn.dataset.voiceClosePanel) {
    const pid = btn.dataset.voiceClosePanel;
    if (activeVoiceSession?.projectId === pid) stopActiveVoiceSession();
    getVoiceState(pid).open = false;
    return render();
  }
  if (btn.dataset.voiceToggleRecord) return toggleVoiceRecording(btn.dataset.voiceToggleRecord);
  if (btn.dataset.voiceCorrect) return runVoiceCorrection(btn.dataset.voiceCorrect);
  if (btn.dataset.voiceClear) {
    const pid = btn.dataset.voiceClear;
    if (activeVoiceSession?.projectId === pid) stopActiveVoiceSession();
    const vs = getVoiceState(pid);
    vs.requestSeq += 1;
    vs.correcting = false;
    vs.interimText = '';
    vs.rawTranscript = '';
    vs.correctedText = '';
    vs.changes = [];
    vs.risks = [];
    vs.usedModel = false;
    vs.mode = null;
    vs.error = '';
    vs.fallbackReason = '';
    vs.riskConfirmed = false;
    return render();
  }
  if (btn.dataset.voiceInsertRaw) {
    return applyVoiceTextToComposer(btn.dataset.voiceInsertRaw, 'original', btn.dataset.voiceInsertMode || 'append');
  }
  if (btn.dataset.voiceApplyCorrected) {
    return applyVoiceTextToComposer(btn.dataset.voiceApplyCorrected, 'corrected', btn.dataset.voiceInsertMode || 'append');
  }
  if (btn.dataset.voiceApplyOriginal) {
    return applyVoiceTextToComposer(btn.dataset.voiceApplyOriginal, 'original', btn.dataset.voiceInsertMode || 'append');
  }
  if (btn.dataset.voiceRevertCorrection) return revertVoiceCorrection(btn.dataset.voiceRevertCorrection);
  if (btn.dataset.voiceUndoInsert) return undoVoiceInsertion(btn.dataset.voiceUndoInsert);
  if (btn.dataset.voiceSwitchOriginal) return switchVoiceInsertedToOriginal(btn.dataset.voiceSwitchOriginal);
  if (btn.dataset.voiceReopenReview) {
    const pid = btn.dataset.voiceReopenReview;
    const vs = getVoiceState(pid);
    vs.open = true;
    render();
    void ensureVoiceServiceInfo(pid);
    return;
  }

  if (btn.dataset.copyDeliverable) {
    const proj = adapter.getProject(ui.projectId);
    const run = proj?.runs.find(r => r.id === ui.runId) || proj?.runs[0];
    if (run?.deliverable?.markdown) {
      await copyTextToClipboard(run.deliverable.markdown);
      flashCopyButton(btn, '已复制交付正文。');
    }
    return;
  }
  if (btn.dataset.copyReviewNotes) {
    const proj = adapter.getProject(ui.projectId);
    const run = proj?.runs.find(r => r.id === ui.runId) || proj?.runs[0];
    if (run?.deliverable?.reviewNotes) {
      await copyTextToClipboard(run.deliverable.reviewNotes);
      flashCopyButton(btn, '已复制审查说明。');
    }
    return;
  }
  if (btn.dataset.copyIssue) {
    const proj = adapter.getProject(ui.projectId);
    const run = proj?.runs.find(r => r.id === ui.runId) || proj?.runs[0];
    const issue = ui.issueOverride?.runId === run?.id ? ui.issueOverride?.issue : getRunIssue(proj, run);
    if (issue?.reason) {
      await copyTextToClipboard(formatRunIssueReason(issue.reason));
      flashCopyButton(btn, '已复制详情内容。');
    }
    return;
  }
  if (btn.dataset.copyPlan) {
    const proj = adapter.getProject(ui.projectId);
    const run = proj?.runs.find(r => r.id === ui.runId) || proj?.runs[0];
    const text = run?.planPreview || '';
    if (text) {
      await copyTextToClipboard(text);
      flashCopyButton(btn, '已复制执行方案。');
    }
    return;
  }
  if (btn.dataset.copyCode) {
    const codeText = btn.closest('.md-code-block')?.querySelector('pre code')?.textContent || '';
    if (codeText) {
      await copyTextToClipboard(codeText);
      flashCopyButton(btn, '已复制代码。');
    }
    return;
  }
  if (btn.dataset.copySnippet) {
    const srcEl = btn.closest('.mm-transfer-card, .log-row')?.querySelector('.copy-source');
    const txt = srcEl?.dataset?.fullText || srcEl?.textContent || '';
    if (txt.trim()) {
      await copyTextToClipboard(txt.trim());
      flashCopyButton(btn, '已复制内容。');
    }
    return;
  }
  if (btn.dataset.previewDemoFile) {
    const name = btn.dataset.previewDemoFile;
    const sample = SAMPLE_ATTACHMENTS.find(a => a.name === name);
    openModal(t('modal.filePreview.title', { name: esc(name) }), `<div class="preview-box" style="white-space:pre-wrap">${esc(sample?.preview || `${name}`)}</div><div class="modal-actions"><button type="button" class="btn primary" data-close-modal="1">${esc(t('btn.close'))}</button></div>`);
  }
}

document.addEventListener('click', event => { void handleClick(event).catch(error => { console.error(error); notify(error.message); }); });
// 'toggle' does not bubble, so listen in the capture phase to remember which folds are open across re-renders.
document.addEventListener('toggle', event => {
  const fold = event.target instanceof HTMLDetailsElement ? event.target.dataset.fold : '';
  if (!fold) return;
  if (event.target.open) ui.folds.add(fold);
  else ui.folds.delete(fold);
}, true);
// Dropdown folds (.fold-menu) close after a choice inside their panel or a click anywhere outside them.
document.addEventListener('click', event => {
  const inside = event.target.closest?.('details.fold-menu');
  for (const menu of document.querySelectorAll('details.fold-menu[open]')) {
    if (menu !== inside || event.target.closest('.fold-menu-panel button, .fold-menu-panel a')) {
      // Forget it now: a render() in this click's handlers runs before the async 'toggle' event arrives.
      ui.folds.delete(menu.dataset.fold);
      menu.open = false;
    }
  }
}, true);
document.addEventListener('contextmenu', event => {
  const row = event.target.closest('.proj-row');
  if (!row) return;
  const openBtn = row.querySelector('[data-open-project]');
  const projectId = openBtn?.dataset?.openProject;
  if (!projectId) return;
  event.preventDefault();
  ui.popover = { kind: 'project', projectId, x: event.clientX + 4, y: event.clientY + 4 };
  renderPopover();
});
document.addEventListener('input', event => {
  const el = event.target;
  if (el.form?.id === 'run-steer-form') {
    ui.steerDrafts.set(el.form.dataset.runId, el.value);
    return;
  }
  if (el.id === 'composerInput' && ui.projectId) {
    getComposer(ui.projectId).text = el.value;
    if (!adapter.demo) void suggestComposerSkills(el, ui.projectId);
    return;
  }
  if (el.id === 'voiceRawInput' && ui.projectId) {
    const vs = getVoiceState(ui.projectId);
    vs.rawTranscript = el.value;
    if (vs.correctedText) {
      vs.risks = detectClientMeaningRisks(vs.rawTranscript, vs.correctedText);
      vs.riskConfirmed = false;
      const riskEl = $('#voiceRiskRegion');
      if (riskEl) riskEl.innerHTML = renderVoiceRiskRegionHtml(vs);
      for (const b of document.querySelectorAll('[data-voice-apply-corrected]')) {
        b.disabled = vs.risks.length > 0 && !vs.riskConfirmed;
      }
    }
    const rawHas = Boolean(el.value.trim());
    const clearBtn = document.querySelector('[data-voice-clear]');
    if (clearBtn) clearBtn.disabled = !rawHas && !vs.correctedText;
    const rawInsertBtn = document.querySelector('[data-voice-insert-raw]');
    if (rawInsertBtn) rawInsertBtn.disabled = !rawHas;
    return;
  }
  if (el.id === 'voiceCorrectedInput' && ui.projectId) {
    const vs = getVoiceState(ui.projectId);
    vs.correctedText = el.value;
    vs.risks = detectClientMeaningRisks(vs.rawTranscript, vs.correctedText);
    vs.riskConfirmed = false;
    const riskEl = $('#voiceRiskRegion');
    if (riskEl) riskEl.innerHTML = renderVoiceRiskRegionHtml(vs);
    for (const b of document.querySelectorAll('[data-voice-apply-corrected]')) {
      b.disabled = vs.risks.length > 0 && !vs.riskConfirmed;
    }
    return;
  }
  if (el.id === 'memberDmInput') {
    const key = el.form.dataset.chatKey;
    ui.chatDrafts.set(key, { ...ui.chatDrafts.get(key), text: el.value });
    return;
  }
  if (el.id === 'wizProjectName' && ui.wizard) { ui.wizard.projectName = el.value; return; }
  if (el.id === 'wizProjectGoal' && ui.wizard) {
    ui.wizard.projectGoal = el.value;
    const nextBtn = $('#wizStep1NextBtn');
    if (nextBtn) nextBtn.textContent = el.value.trim() ? t('wizard.nextAuto') : t('wizard.nextManual');
    return;
  }
  if (el.id === 'wizWorkspaceDir' && ui.wizard) { ui.wizard.workspaceDir = el.value; return; }
  if (el.id === 'wizAutoStaffing' && ui.wizard) { ui.wizard.autoStaffing = Boolean(el.checked); return; }
  if (el.id === 'amName' || el.id === 'amResp') {
    const pid = el.closest('form')?.dataset?.pid || ui.projectId;
    if (pid) refreshAddMemberRecommendations(pid, false);
    return;
  }
  if (el.dataset.wizGfield && ui.wizard) {
    ui.wizard.general[el.dataset.wizGfield] = el.value;
    const box = $('#wizRecBox-general');
    if (box) {
      box.innerHTML = renderWizMemberRecStrip('general', 'GENERAL_LEADER', ui.wizard.general.displayName, ui.wizard.general.responsibility, ui.wizard.general, ui.wizard.coordinatorMode, ui.wizard.members);
    }
    return;
  }
  if (el.dataset.wizMfield && ui.wizard) {
    const m = ui.wizard.members.find(x => x.tempId === el.dataset.mid);
    if (m) {
      m[el.dataset.wizMfield] = el.value;
      const box = $(`#wizRecBox-${CSS.escape(m.tempId)}`);
      if (box && (el.dataset.wizMfield === 'displayName' || el.dataset.wizMfield === 'responsibility')) {
        const others = [{ ...ui.wizard.general, role: 'GENERAL_LEADER' }, ...ui.wizard.members.filter(x => x.tempId !== m.tempId)];
        box.innerHTML = renderWizMemberRecStrip(`member:${m.tempId}`, m.baseRole, m.displayName, m.responsibility, ui.wizard.general, ui.wizard.coordinatorMode, others);
      }
    }
    return;
  }
  if (el.dataset.acctBind && el.dataset.field === 'costLimitUsd') {
    const target = findWizardTarget(el.dataset.acctBind);
    const bIdx = Number(el.dataset.bidx ?? 0);
    const holder = ensureBackupsArray(target)[bIdx];
    if (holder) holder.costLimitUsd = Number(el.value) || 0;
    return;
  }
  if (el.id === 'composerBudgetRange' && ui.projectId) {
    ui.budgetDragging = true;
    const idx = Math.max(0, Math.min(BUDGET_SLIDER_STOPS.length - 1, Number(el.value)));
    const nextLimit = BUDGET_SLIDER_STOPS[idx];
    const comp = getComposer(ui.projectId);
    comp.budgetLimit = nextLimit;
    comp.budgetId = tierForBudgetLimit(nextLimit);
    saveProjectComposerPrefs(ui.projectId, comp);
    el.style.setProperty('--fill-pct', `${Math.round((idx / (BUDGET_SLIDER_STOPS.length - 1)) * 100)}%`);
    const valEl = $('#composerBudgetVal');
    if (valEl) valEl.textContent = formatBudgetLimit(nextLimit);
    const prevEl = $('.composer-budget-preview');
    const proj = adapter.getProject(ui.projectId);
    if (prevEl && proj) prevEl.textContent = budgetPreview(proj, comp);
    return;
  }
  if (el.id === 'liveRunBudgetRange' && ui.projectId) {
    ui.budgetDragging = true;
    const idx = Math.max(0, Math.min(BUDGET_SLIDER_STOPS.length - 1, Number(el.value)));
    const nextLimit = BUDGET_SLIDER_STOPS[idx];
    el.style.setProperty('--fill-pct', `${Math.round((idx / (BUDGET_SLIDER_STOPS.length - 1)) * 100)}%`);
    const valEl = $('#liveRunBudgetVal');
    if (valEl) {
      const spentK = el.dataset.spentK || '0K';
      const cachedK = el.dataset.cachedK || '';
      valEl.textContent = `${spentK} / ${formatBudgetLimit(nextLimit)}${cachedK ? t('tele.cachedSuffix', { cached: cachedK }) : ''}`;
    }
    return;
  }
  if (el.id === 'composerReworkCustom' && ui.projectId) {
    const n = Math.trunc(Number(el.value));
    if (Number.isFinite(n) && n >= 1) getComposer(ui.projectId).reworkCustom = Math.min(999, n);
    return;
  }
  if (el.id === 'composerDeadlineCustomMin' && ui.projectId) {
    const n = Math.trunc(Number(el.value));
    if (Number.isFinite(n) && n >= 1) getComposer(ui.projectId).deadlineCustomMinutes = Math.min(1440, n);
    return;
  }
  if (el.id === 'voiceRiskConfirm' && ui.projectId) {
    const vs = getVoiceState(ui.projectId);
    vs.riskConfirmed = Boolean(el.checked);
    for (const b of document.querySelectorAll('[data-voice-apply-corrected]')) {
      b.disabled = (vs.risks?.length || 0) > 0 && !vs.riskConfirmed;
    }
    return;
  }
  if (el.id === 'composerDeadlineAt' && ui.projectId) {
    getComposer(ui.projectId).deadlineAtInput = el.value;
    return;
  }
  if (ui.scheduleModal) {
    if (el.id === 'schedName') { ui.scheduleModal.name = el.value; return; }
    if (el.id === 'schedTimezone') { ui.scheduleModal.timezone = el.value; return; }
    if (el.id === 'schedOnceDate') { ui.scheduleModal.onceDate = el.value; return; }
    if (el.id === 'schedTimeHhmm') { ui.scheduleModal.timeHhmm = el.value; return; }
    if (el.id === 'schedPrompt') { ui.scheduleModal.prompt = el.value; return; }
    if (el.id === 'schedDeadlineMin') { ui.scheduleModal.deadlineMinutes = el.value; return; }
  }
  if (ui.settingsModal) {
    if (el.id === 'memorySearchInput') {
      ui.settingsModal.query = el.value;
      const clearBtn = $('.memory-search-clear');
      if (clearBtn) clearBtn.hidden = !el.value;
      if (memorySearchTimer) clearTimeout(memorySearchTimer);
      memorySearchTimer = setTimeout(() => {
        memorySearchTimer = null;
        void loadSettingsMemories(true);
      }, 180);
      return;
    }
    if (el.id === 'memoryContentInput') {
      ui.settingsModal.draftContent = el.value;
      const counter = $('#memoryCharCount');
      if (counter) counter.textContent = `${el.value.length} / 2000`;
      return;
    }
  }
  if (el.id === 'crossMsgContent') {
    const prev = $('#crossPrevBody');
    if (prev) prev.textContent = el.value;
  }
});

document.addEventListener('change', event => {
  const el = event.target;
  if (el.id === 'automation-trigger-kind') {
    $('#automation-trigger-path').hidden = el.value !== 'file';
    $('#automation-trigger-source').hidden = el.value !== 'deliverable';
    return;
  }
  if (el.id === 'showMockAccountUI') {
    try { localStorage.setItem('mesh.dev.mock', String(el.checked)); } catch {}
    return openConnectModal('all');
  }
  if (el.id === 'connectApiSubscription' && ui.connectFlow) {
    ui.connectFlow.billingType = el.checked ? 'subscription' : 'payg';
    ui.connectFlow.billingTypeTouched = true;
    return;
  }
  if (el.id === 'connectApiPreset' && ui.connectFlow) {
    ui.connectFlow.preset = el.value;
    ui.connectFlow.manualModels = $('#connectApiManualModels')?.value || '';
    ui.connectFlow.billingType = $('#connectApiSubscription')?.checked ? 'subscription' : 'payg';
    return openConnectModal('compatible-api');
  }
  if (el.id === 'projectRunSelect') {
    if (ui.runId !== el.value) pushNavHistory();
    ui.runId = el.value;
    ui.selectedTarget = null;
    ui.issueOverride = null;
    if (ui.tab === 'output' && ui.projectId) adapter.markRunRead(ui.projectId, ui.runId);
    if (ui.tab === 'evidence' && ui.projectId && ui.runId) {
      void adapter.fetchRunEvidence(ui.projectId, ui.runId).catch(() => {});
    }
    return render();
  }
  if (el.id === 'composerBudgetRange' && ui.projectId) {
    ui.budgetDragging = false;
    const idx = Math.max(0, Math.min(BUDGET_SLIDER_STOPS.length - 1, Number(el.value)));
    const nextLimit = BUDGET_SLIDER_STOPS[idx];
    const comp = getComposer(ui.projectId);
    comp.budgetLimit = nextLimit;
    comp.budgetId = tierForBudgetLimit(nextLimit);
    saveProjectComposerPrefs(ui.projectId, comp);
    return render();
  }
  if (el.id === 'liveRunBudgetRange' && ui.projectId) {
    ui.budgetDragging = false;
    const runId = el.dataset.runId;
    const idx = Math.max(0, Math.min(BUDGET_SLIDER_STOPS.length - 1, Number(el.value)));
    const nextLimit = BUDGET_SLIDER_STOPS[idx];
    if (runId) {
      void adapter.updateRunBudget(ui.projectId, runId, nextLimit === 0 ? null : nextLimit)
        .then(() => { render(); notify(t('composer.budgetUpdated', { limit: formatBudgetLimit(nextLimit) })); })
        .catch(err => { render(); notify(localizedResponseMessage(err?.message, 'composer.budgetUpdateFailed')); });
    }
    return;
  }
  if (el.id === 'composerBudget' && ui.projectId) {
    const comp = getComposer(ui.projectId);
    comp.budgetId = el.value;
    saveProjectComposerPrefs(ui.projectId, comp);
    return render();
  }
  if (el.id === 'composerRework' && ui.projectId) {
    const comp = getComposer(ui.projectId);
    comp.reworkPreset = el.value;
    saveProjectComposerPrefs(ui.projectId, comp);
    return render();
  }
  if (el.id === 'composerDeadlinePreset' && ui.projectId) {
    const comp = getComposer(ui.projectId);
    comp.deadlinePreset = el.value;
    if (el.value === 'at_time' && !comp.deadlineAtInput) {
      const def = new Date(Date.now() + 30 * 60_000);
      comp.deadlineAtInput = `${localDateInputValue(def)}T${localTimeInputValue(def)}`;
    }
    saveProjectComposerPrefs(ui.projectId, comp);
    return render();
  }
  if (el.id === 'composerDeadlineCustomMin' && ui.projectId) {
    const n = Math.trunc(Number(el.value));
    const comp = getComposer(ui.projectId);
    comp.deadlineCustomMinutes = Number.isFinite(n) && n >= 1 ? Math.min(1440, n) : 30;
    saveProjectComposerPrefs(ui.projectId, comp);
    return;
  }
  if (el.id === 'voiceRiskConfirm' && ui.projectId) {
    const vs = getVoiceState(ui.projectId);
    vs.riskConfirmed = Boolean(el.checked);
    for (const b of document.querySelectorAll('[data-voice-apply-corrected]')) {
      b.disabled = (vs.risks?.length || 0) > 0 && !vs.riskConfirmed;
    }
    return;
  }
  if (el.id === 'composerDeadlineAt' && ui.projectId) {
    getComposer(ui.projectId).deadlineAtInput = el.value;
    return;
  }
  if (ui.scheduleModal) {
    if (el.id === 'schedAction') {
      ui.scheduleModal.action = el.value === 'stop' ? 'stop' : 'start';
      ui.scheduleModal.error = '';
      return renderSchedulesModal();
    }
    if (el.id === 'schedType') {
      ui.scheduleModal.scheduleType = ['once', 'daily', 'weekly'].includes(el.value) ? el.value : 'daily';
      ui.scheduleModal.error = '';
      return renderSchedulesModal();
    }
    if (el.id === 'schedPermission') { ui.scheduleModal.permissionLevel = el.value; return; }
    if (el.id === 'schedBudget') { ui.scheduleModal.budgetTier = el.value; return; }
    if (el.id === 'schedRework') { ui.scheduleModal.maxReworkRounds = el.value; return; }
    if (el.id === 'schedEnabled') { ui.scheduleModal.enabled = Boolean(el.checked); return; }
    if (el.id === 'schedOnceDate') { ui.scheduleModal.onceDate = el.value; return; }
    if (el.id === 'schedTimeHhmm') { ui.scheduleModal.timeHhmm = el.value; return; }
    if (el.id === 'schedTimezone') { ui.scheduleModal.timezone = el.value; return; }
  }
  if (el.id === 'composerBudgetRange' && ui.projectId) {
    ui.budgetDragging = true;
    const idx = Math.max(0, Math.min(BUDGET_SLIDER_STOPS.length - 1, Number(el.value)));
    const nextLimit = BUDGET_SLIDER_STOPS[idx];
    const comp = getComposer(ui.projectId);
    comp.budgetLimit = nextLimit;
    comp.budgetId = tierForBudgetLimit(nextLimit);
    saveProjectComposerPrefs(ui.projectId, comp);
    el.style.setProperty('--fill-pct', `${Math.round((idx / (BUDGET_SLIDER_STOPS.length - 1)) * 100)}%`);
    const valEl = $('#composerBudgetVal');
    if (valEl) valEl.textContent = formatBudgetLimit(nextLimit);
    const prevEl = $('.composer-budget-preview');
    const proj = adapter.getProject(ui.projectId);
    if (prevEl && proj) prevEl.textContent = budgetPreview(proj, comp);
    return;
  }
  if (el.id === 'liveRunBudgetRange' && ui.projectId) {
    ui.budgetDragging = true;
    const idx = Math.max(0, Math.min(BUDGET_SLIDER_STOPS.length - 1, Number(el.value)));
    const nextLimit = BUDGET_SLIDER_STOPS[idx];
    el.style.setProperty('--fill-pct', `${Math.round((idx / (BUDGET_SLIDER_STOPS.length - 1)) * 100)}%`);
    const valEl = $('#liveRunBudgetVal');
    if (valEl) {
      const spentK = el.dataset.spentK || '0K';
      const cachedK = el.dataset.cachedK || '';
      valEl.textContent = `${spentK} / ${formatBudgetLimit(nextLimit)}${cachedK ? t('tele.cachedSuffix', { cached: cachedK }) : ''}`;
    }
    return;
  }
  if (el.id === 'composerReworkCustom' && ui.projectId) {
    const n = Math.trunc(Number(el.value));
    const comp = getComposer(ui.projectId);
    comp.reworkCustom = Number.isFinite(n) && n >= 1 ? Math.min(999, n) : 1;
    saveProjectComposerPrefs(ui.projectId, comp);
    return;
  }
  if (el.id === 'composerHostWide' && ui.projectId) {
    const composer = getComposer(ui.projectId);
    composer.allowHostWide = el.checked;
    if (!el.checked) composer.allowNativeSubagents = false;
    saveProjectComposerPrefs(ui.projectId, composer);
    return render();
  }
  if (el.id === 'composerSessionTarget' && ui.projectId) {
    getComposer(ui.projectId).sessionTargetMemberId = el.value;
    return;
  }
  if (el.id === 'wizNativeSessionAccount' && ui.wizard) {
    syncWizardStep2Inputs();
    ui.wizard.nativeSessionAccountId = el.value;
    ui.wizard.manualSessionAccountId = el.value;
    ui.wizard.nativeSessionCandidates = [];
    ui.wizard.nativeSessionFeedback = '';
    ui.wizard.nativeSessionAlternatives = [];
    render();
    $('#wizNativeSessionAccount')?.focus();
    return;
  }
  if (el.id === 'composerPermission' && ui.projectId) {
    const composer = getComposer(ui.projectId);
    composer.permissionId = el.value;
    saveProjectComposerPrefs(ui.projectId, composer);
    render();
    if (composer.permissionId === 'custom' && !composer.customPolicy) openCustomPermissionModal(composer);
    return;
  }
  if (el.id === 'composerNativeSubagents' && ui.projectId) {
    const comp = getComposer(ui.projectId);
    comp.allowNativeSubagents = Boolean(el.checked);
    saveProjectComposerPrefs(ui.projectId, comp);
    return;
  }
  if (el.id === 'composerExecutionMode' && ui.projectId) {
    const composer = getComposer(ui.projectId);
    composer.executionMode = el.value;
    saveProjectComposerPrefs(ui.projectId, composer);
    return;
  }
  if (el.id === 'composerCheckMode' && ui.projectId) {
    const composer = getComposer(ui.projectId);
    composer.checkMode = el.value;
    saveProjectComposerPrefs(ui.projectId, composer);
    return;
  }
  if (el.id === 'composerAutoWorktree' && ui.projectId) {
    const composer = getComposer(ui.projectId);
    composer.autoWorktree = Boolean(el.checked);
    saveProjectComposerPrefs(ui.projectId, composer);
    return;
  }
  if (el.id === 'composerRequirePlan' && ui.projectId) {
    const comp = getComposer(ui.projectId);
    comp.requirePlanApproval = Boolean(el.checked);
    saveProjectComposerPrefs(ui.projectId, comp);
    return;
  }
  if (el.name === 'dmScope') {
    const key = el.form.dataset.chatKey;
    ui.chatDrafts.set(key, { ...ui.chatDrafts.get(key), scope: el.value });
    return;
  }
  if (el.id === 'realFilePicker' && ui.projectId) {
    const comp = getComposer(ui.projectId);
    for (const file of Array.from(el.files || [])) {
      const kb = file.size < 1024 ? `${file.size} B` : `${Math.max(1, Math.round(file.size / 1024))} KB`;
      comp.attachments.push({ id: `f-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`, name: file.name, size: kb, kind: 'local' });
    }
    el.value = '';
    return render();
  }
  if (el.id === 'wizGroupId' && ui.wizard) { ui.wizard.groupId = el.value || null; return; }
  if (el.dataset.wizMfield === 'leaderId' && ui.wizard) {
    const m = ui.wizard.members.find(x => x.tempId === el.dataset.mid);
    if (m) m.leaderId = el.value;
    return;
  }

  // Wizard / Member Modal unified Primary & Multi-Backup Model+Effort controls
  if (el.dataset.acctBind) {
    syncWizardStep2Inputs();
    const target = findWizardTarget(el.dataset.acctBind);
    if (!target) return;
    const slot = el.dataset.slot; // 'primary' | 'backup'
    const field = el.dataset.field;
    const bIdx = Number(el.dataset.bidx ?? 0);
    const holder = slot === 'backup' ? ensureBackupsArray(target)[bIdx] : target;
    if (!holder) return;

    if (field === 'autoSwitchOnQuota') {
      holder.autoSwitchOnQuota = Boolean(el.checked);
      return;
    }
    holder[field] = el.value;
    if (el.dataset.acctBind === 'general' && slot === 'primary' && ui.wizard) ui.wizard.generalManualSelection = true;
    if (field === 'modelId') {
      const mod = adapter.getModel(holder.providerId, el.value, holder.accountId);
      holder.effort = defaultEffortFor(mod);
    }
    return el.dataset.acctBind === 'memberModal' ? renderMemberAccountsModal() : render();
  }

  // Connect AI Add Account preset switching
  if (el.id === 'newAccProvider') {
    ui.connectAddProvider = el.value;
    if (!adapter.demo) {
      if ($('#account-api-field')) $('#account-api-field').hidden = !el.value.endsWith('-api');
      if ($('#newAccKey')) { $('#newAccKey').required = el.value.endsWith('-api'); $('#newAccKey').value = ''; }
      if ($('#account-port-field')) $('#account-port-field').hidden = el.value !== 'ollama';
      return;
    }
    const preset = ADD_ACCOUNT_PRESETS[el.value] || ADD_ACCOUNT_PRESETS.codex;
    if ($('#newAccAlias')) $('#newAccAlias').value = preset.alias;
    if ($('#newAccOwner')) $('#newAccOwner').value = preset.ownerName;
    if ($('#newAccEmail')) $('#newAccEmail').value = preset.maskedEmail;
    if ($('#newAccUsePhoto')) $('#newAccUsePhoto').checked = Boolean(preset.googleAvatarUrl);
    return;
  }

  if (ui.staffingPool && el.id === 'spFillAll') {
    ui.staffingPool.fillAll = el.checked;
    return;
  }
  if (ui.staffingPool && el.name === 'staffingPoolMode') {
    ui.staffingPool.mode = el.value === 'pool' ? 'pool' : 'auto';
    renderStaffingPoolModal();
    return;
  }
  if (ui.staffingPool && ['spAccount', 'spModel', 'spEffort'].includes(el.id)) {
    const draft = ui.staffingPool;
    if (el.id === 'spAccount') Object.assign(draft, { accountId: el.value, modelId: '', effort: '' });
    else if (el.id === 'spModel') Object.assign(draft, { accountId: $('#spAccount')?.value || draft.accountId, modelId: el.value, effort: '' });
    else draft.effort = el.value;
    if (el.id !== 'spEffort') renderStaffingPoolModal();
    return;
  }
  // Member Accounts Modal dynamic selects
  if (el.id === 'maBackupEnabled') {
    const wrap = $('#maBackupFields');
    if (wrap) wrap.style.display = el.checked ? 'grid' : 'none';
    return;
  }
  if (['maPrimProv','maBackProv','amProv','maPrimAcct','maBackAcct','amAcct'].includes(el.id)) {
    const prefix = el.id.startsWith('maPrim') ? 'maPrim' : el.id.startsWith('maBack') ? 'maBack' : 'am';
    const providerId = $(`#${prefix}Prov`)?.value;
    const prov = adapter.getProvider(providerId);
    const accts = adapter.getConnectedAccounts(providerId);
    const acctSel = $(`#${prefix}Acct`);
    const modSel = $(prefix === 'am' ? '#amModel' : `#${prefix}Mod`);
    const effSel = $(prefix === 'am' ? '#amEffort' : `#${prefix}Eff`);
    if (acctSel && el.id.endsWith('Prov')) acctSel.innerHTML = accts.length ? accts.map(a => `<option value="${esc(a.id)}">${esc(acctLabel(a))}</option>`).join('') : '<option value="">该 AI 暂无已连接账号</option>';
    const models = adapter.getModels(providerId, acctSel?.value);
    if (modSel) modSel.innerHTML = models.map(x => `<option value="${esc(x.id)}">${esc(x.name)}</option>`).join('');
    const firstM = models[0];
    if (effSel) effSel.innerHTML = (firstM?.efforts || ['default']).map(ef => `<option value="${esc(ef)}" ${ef === defaultEffortFor(firstM) ? 'selected' : ''}>${esc(EFFORT_LABELS[ef] || ef)}</option>`).join('');
    if (el.id === 'maBackProv' && $('#maBackCostWrap')) {
      $('#maBackCostWrap').style.display = billingTypeOf(null, prov) === 'payg' ? 'inline-flex' : 'none';
    }
    return;
  }
  if (el.id === 'maPrimMod' || el.id === 'maBackMod' || el.id === 'amModel') {
    const provId = $(el.id === 'maPrimMod' ? '#maPrimProv' : el.id === 'maBackMod' ? '#maBackProv' : '#amProv')?.value;
    const acctId = $(el.id === 'maPrimMod' ? '#maPrimAcct' : el.id === 'maBackMod' ? '#maBackAcct' : '#amAcct')?.value;
    const mod = adapter.getModel(provId, el.value, acctId);
    const effSel = $(el.id === 'maPrimMod' ? '#maPrimEff' : el.id === 'maBackMod' ? '#maBackEff' : '#amEffort');
    if (mod && effSel) effSel.innerHTML = mod.efforts.map(ef => `<option value="${esc(ef)}" ${ef === defaultEffortFor(mod) ? 'selected' : ''}>${esc(EFFORT_LABELS[ef] || ef)}</option>`).join('');
    return;
  }
  if (ui.settingsModal) {
    if (el.id === 'memoryScopeSelect') {
      const projects = adapter.getState().projects || [];
      ui.settingsModal.draftScope = el.value === 'project' ? 'project' : 'global';
      if (ui.settingsModal.draftScope === 'project' && !ui.settingsModal.draftProjectId) {
        ui.settingsModal.draftProjectId = ui.projectId || projects[0]?.id || '';
      }
      const field = $('#memoryProjectField');
      const select = $('#memoryProjectSelect');
      if (field) field.hidden = ui.settingsModal.draftScope !== 'project';
      if (select) {
        select.required = ui.settingsModal.draftScope === 'project';
        if (ui.settingsModal.draftProjectId) select.value = ui.settingsModal.draftProjectId;
      }
      return;
    }
    if (el.id === 'memoryProjectSelect') {
      ui.settingsModal.draftProjectId = el.value;
      return;
    }
    if (el.id === 'memoryEnabledInput') {
      ui.settingsModal.draftEnabled = Boolean(el.checked);
      return;
    }
    if (el.dataset.memoryToggle) {
      const id = el.dataset.memoryToggle;
      const nextEnabled = Boolean(el.checked);
      ui.settingsModal.togglingId = id;
      ui.settingsModal.error = '';
      updateMemoryListRegion();
      void adapter.updateMemory(id, { enabled: nextEnabled })
        .then(updated => {
          if (!ui.settingsModal) return;
          ui.settingsModal.togglingId = null;
          ui.settingsModal.memories = ui.settingsModal.memories.map(item => (item.id === id ? updated : item));
          updateMemoryListRegion();
          notify(updated.enabled ? '记忆已启用。' : '记忆已停用。');
        })
        .catch(err => {
          if (!ui.settingsModal) return;
          ui.settingsModal.togglingId = null;
          ui.settingsModal.error = err?.message || '更新记忆状态失败。';
          renderProfileModal();
        });
      return;
    }
  }
  if (el.id === 'amRole') {
    const meta = BASE_ROLE_META[el.value];
    if (meta && $('#amName') && $('#amResp')) { $('#amName').value = meta.label; $('#amResp').value = meta.desc; }
    const pid = el.closest('form')?.dataset?.pid || ui.projectId;
    if (pid) refreshAddMemberRecommendations(pid, true);
    return;
  }
  if (el.id === 'crossTargetId') {
    const t = adapter.getProject(el.value);
    if (t && $('#crossPrevTarget')) $('#crossPrevTarget').textContent = t.name;
  }
});

function detectPromptPermissionMismatch(promptText, proj, comp) {
  const raw = String(promptText || '').trim();
  if (!raw) return null;
  const perm = comp.permissionId || 'read_only';
  const custom = perm === 'custom' ? (comp.customPolicy || {}) : null;
  const canWrite = perm === 'workspace' || perm === 'full_access'
    || (perm === 'custom' && custom.file_write && custom.file_write !== 'deny');
  const canShell = perm === 'workspace' || perm === 'full_access'
    || (perm === 'custom' && custom.shell && custom.shell !== 'deny');
  const canNet = perm === 'research' || perm === 'public_research' || perm === 'full_access'
    || (perm === 'custom' && custom.network && custom.network !== 'deny');
  const hasWorkspace = Boolean(proj?.workspaceDir?.trim());

  const explicitlyReadOnly = /(只读|不要修改|不要改|别改代码|禁止修改|仅分析|仅查看|只分析不改|不用改文件)/.test(raw);
  const wantsCodeWrite = !explicitlyReadOnly && /(修改|改代码|改动|实现|新增功能|新增|创建文件|新建文件|写入|重写|重构|修复|补丁|删掉|删除文件|改名|替换|更新源码|升级|做个|做一个|加上|接入|配置并保存)/.test(raw);
  const wantsShellOrTest = !explicitlyReadOnly && /(运行测试|跑测试|执行命令|启动预览|启动服务|编译|打包|安装依赖|\bgit\s+(?:init|add|commit|merge|worktree|checkout|reset)\b|\bnpm\s+(?:install|run|test)\b|\bnode\s+--test\b)/i.test(raw);
  const wantsNetwork = /(https?:\/\/|联网搜索|上网查|搜集资料|抓取网页|打开网页|查最新|网上搜|竞品调研|最新官方文档)/i.test(raw);

  // 扫描提示词里出现的本机绝对路径（排除明确写着「禁止访问/不要触碰/不得改动」的保护性提示）
  const externalPaths = [];
  const normWs = (proj?.workspaceDir || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  const absPathRe = /[A-Za-z]:\\[^\s"'`<>|，。；：、）】」》]+/g;
  let match;
  while ((match = absPathRe.exec(raw)) !== null) {
    const found = match[0].replace(/[.,;:!?)]+$/, '');
    const beforeCtx = raw.slice(Math.max(0, match.index - 24), match.index);
    if (/(禁止|不要|不得|别碰|不能|切勿|严禁|勿改|不要触碰|不要访问|不要读取)/.test(beforeCtx)) continue;
    const normFound = found.toLowerCase();
    const aheadNorm = raw.slice(match.index, match.index + 180).replace(/\//g, '\\').toLowerCase();
    // 允许指向带空格路径的本机运行环境 node / git（如 D:\AI Studio\runtime\node.exe）
    if (/^[a-z]:\\[^"'`\r\n<>|]{0,120}\\runtime\\(?:node\.exe|git\\)/.test(aheadNorm)) continue;
    if (normFound.includes('\\runtime\\node.exe') || normFound.includes('\\runtime\\git\\')) continue;
    // 允许指向当前绑定的工作目录内部（兼容含空格的目录名，如 D:\AI Studio\dev\feat-memory）
    if (normWs && (
      normFound === normWs
      || normFound.startsWith(normWs + '\\')
      || aheadNorm === normWs
      || aheadNorm.startsWith(normWs + '\\')
      || /^[\s"'`<>|，。；：、）】」》.,;:!?)]/.test(aheadNorm.slice(normWs.length) || ' ') && aheadNorm.startsWith(normWs)
    )) continue;
    if (!externalPaths.includes(found)) externalPaths.push(found);
  }

  const issues = [];
  let recommendedPerm = null;
  let recommendedHostWide = false;

  if ((wantsCodeWrite || wantsShellOrTest) && !canWrite && !canShell) {
    const label = getPermissionMeta(perm).label;
    const actions = [wantsCodeWrite ? t('modal.mismatch.actWrite') : '', wantsShellOrTest ? t('modal.mismatch.actShell') : ''].filter(Boolean).join(t('modal.mismatch.actJoin'));
    issues.push(t('modal.mismatch.issueWriteShell', { actions, label }));
    recommendedPerm = 'full_access';
    if (!hasWorkspace) recommendedHostWide = true;
  } else if (wantsShellOrTest && !canShell) {
    const label = getPermissionMeta(perm).label;
    issues.push(t('modal.mismatch.issueShellOnly', { label }));
    recommendedPerm = 'full_access';
  }

  if (wantsNetwork && !canNet) {
    const label = getPermissionMeta(perm).label;
    issues.push(t('modal.mismatch.issueNetwork', { label }));
    if (!recommendedPerm) recommendedPerm = (wantsCodeWrite || wantsShellOrTest) ? 'full_access' : 'research';
  }

  if (externalPaths.length && !(perm === 'full_access' && comp.allowHostWide)) {
    const sep = getLocale() === 'zh' ? '、' : ', ';
    issues.push(t('modal.mismatch.issueExternalPaths', { paths: externalPaths.slice(0, 2).join(sep), more: externalPaths.length > 2 ? t('modal.mismatch.pathsMore') : '' }));
    recommendedPerm = 'full_access';
    recommendedHostWide = true;
  }

  if ((wantsCodeWrite || wantsShellOrTest) && !hasWorkspace && !(perm === 'full_access' && comp.allowHostWide)) {
    issues.push(t('modal.mismatch.issueNoWorkspace'));
    recommendedPerm = 'full_access';
    recommendedHostWide = true;
  }

  if (!issues.length) return null;
  return { issues, recommendedPerm, recommendedHostWide, hasWorkspace };
}

function openPermissionMismatchModal(projectId, mismatch) {
  const proj = adapter.getProject(projectId);
  const comp = getComposer(projectId);
  const curLabel = getPermissionMeta(comp.permissionId).label;
  const recLabel = mismatch.recommendedPerm
    ? getPermissionMeta(mismatch.recommendedPerm).label
    : '';
  const recText = mismatch.recommendedHostWide
    ? t('modal.mismatch.switchRecHost', { label: recLabel })
    : t('modal.mismatch.switchRec', { label: recLabel });
  openModal(t('modal.mismatch.title'), `
    <div style="display:grid;gap:12px">
      <div class="drawer-error-box">
        <strong>${esc(t('modal.mismatch.heading'))}</strong>
        <div style="font-size:12px;color:#781718">${esc(t('modal.mismatch.currentPerm'))}<strong>${esc(curLabel)}</strong>${proj?.workspaceDir ? `${esc(t('modal.mismatch.boundDir'))}<code>${esc(proj.workspaceDir)}</code>` : esc(t('modal.mismatch.noDir'))}</div>
        <ul style="margin:6px 0 0 18px;padding:0;display:grid;gap:5px;font-size:12.5px;line-height:1.5">
          ${mismatch.issues.map(item => `<li>${esc(item)}</li>`).join('')}
        </ul>
      </div>
      <div class="modal-actions" style="flex-wrap:wrap;justify-content:flex-end;gap:8px">
        <button type="button" class="btn ghost sm" data-close-modal="1">${esc(t('modal.mismatch.cancel'))}</button>
        ${!mismatch.hasWorkspace ? `<button type="button" class="btn sm" data-open-workspace-modal="${esc(projectId)}">${esc(t('modal.mismatch.bindDir'))}</button>` : ''}
        <button type="button" class="btn sm" data-send-mismatch-force="${esc(projectId)}">${esc(t('modal.mismatch.forceSend'))}</button>
        ${mismatch.recommendedPerm && mismatch.recommendedPerm !== 'workspace' && mismatch.hasWorkspace && !mismatch.recommendedHostWide ? `<button type="button" class="btn sm" data-send-mismatch-fix="${esc(projectId)}" data-fix-perm="workspace" data-fix-host="0">${esc(t('modal.mismatch.switchWorkspace'))}</button>` : ''}
        ${mismatch.recommendedPerm ? `<button type="button" class="btn primary sm" data-send-mismatch-fix="${esc(projectId)}" data-fix-perm="${esc(mismatch.recommendedPerm)}" data-fix-host="${mismatch.recommendedHostWide ? '1' : '0'}">${esc(recText)}</button>` : ''}
      </div>
    </div>
  `);
}

function sessionUsesPayg(proj, target) {
  return proj.members.some(member => (!target || member.id === target)
    && billingTypeOf(adapter.getAccount(member.accountId), adapter.getProvider(member.providerId)) === 'payg');
}

function confirmSessionPayg() {
  return window.confirm(t('billing.actionConfirm'));
}

async function executeComposerSend(projectId, opts = {}) {
  const comp = getComposer(projectId);
  const proj = adapter.getProject(projectId);
  if (!comp.text.trim()) return notify(t('composer.emptyPrompt'));
  if (comp.permissionId === 'custom' && !comp.customPolicy) return openCustomPermissionModal(comp);
  if (!opts.bypassPermissionCheck) {
    const mismatch = detectPromptPermissionMismatch(comp.text, proj, comp);
    if (mismatch) return openPermissionMismatchModal(projectId, mismatch);
  }
  if (comp.permissionId === 'full_access' && !comp.allowHostWide && !proj?.workspaceDir) {
    return notify(t('composer.needWorkspaceOrHost'));
  }
  const deadlineCfg = resolveComposerDeadline(comp);
  if (deadlineCfg.error) return notify(deadlineCfg.error);
  const targetMemberId = proj.sessionMembers?.length > 1 ? comp.sessionTargetMemberId : undefined;
  const paidMember = sessionUsesPayg(proj, targetMemberId);
  const solo = proj.members.length === 1 ? proj.members[0] : null;
  const textOnly = solo?.providerId === 'deepseek-harness' && solo.modelId?.startsWith('deepseek-account/')
    && !proj.workspaceDir && proj.workMode !== 'work' && !proj.sessionMembers?.length
    && comp.permissionId === 'read_only' && ['auto','fast_direct'].includes(comp.executionMode || 'auto')
    && (comp.checkMode || 'project') === 'project';
  if (textOnly ? !window.confirm(t('accounts.dsh.textConfirm',{model:solo.modelId})) : paidMember && !confirmSessionPayg()) return;
  const run = await adapter.startRun(projectId, {
    prompt: comp.text,
    textOnly,
    ...(textOnly ? {textModelId:solo.modelId,textAccountId:solo.accountId} : {}),
    sessionTargetMemberId: targetMemberId,
    allowPayg: paidMember || textOnly || undefined,
    attachments: comp.attachments,
    budgetId: tierForBudgetLimit(comp.budgetLimit ?? 0),
    customTokenBudget: comp.budgetLimit ?? 0,
    permissionId: comp.permissionId,
    requirePlanApproval: Boolean((comp.permissionId === 'workspace' || comp.permissionId === 'full_access') && comp.requirePlanApproval),
    maxReworkRounds: resolveComposerMaxRework(comp),
    deadlineMinutes: deadlineCfg.deadlineMinutes,
    deadlineAt: deadlineCfg.deadlineAt,
    autoWorktree: comp.autoWorktree && proj?.workspaceDir && proj.workMode === 'work' && ['workspace', 'full_access'].includes(comp.permissionId) && !comp.allowHostWide ? undefined : false,
    executionMode: comp.executionMode || 'auto',
    checkMode: comp.checkMode || 'project',
    ...composerPolicy(comp),
  }, {
    onCompleted: ({ project, run: doneRun }) => {
      if (adapter.getState().settings.showCompletionPopup) {
        ui.completionNotifs.push({ id: `ntf-${Date.now()}`, projectId: project.id, projectName: project.name, runId: doneRun.id, round: doneRun.round });
        renderNotifStack();
      }
    },
  });
  if (run) {
    ui.runId = run.id;
    comp.text = '';
    comp.attachments = [];
    getVoiceState(projectId).lastApplied = null;
    saveProjectComposerPrefs(projectId, comp);
    render();
    notify('已发出任务…');
  }
}

async function handleSubmit(event) {
  const form = event.target;
  event.preventDefault();
  if (form.id === 'supervisor-control-form') return sendSupervisionControl(form);
  if (form.id === 'gemini-app-link-form') {
    const value = form.elements.url.value.trim();
    const url = geminiConversationUrl(value);
    if (value && !url) return notify(t('geminiApp.invalidLink'));
    const key = 'mesh.geminiApp.' + form.dataset.projectId;
    if (url) localStorage.setItem(key, url);
    else localStorage.removeItem(key);
    const link = $('#gemini-app-original', form);
    link.href = url || geminiAppHome;
    link.textContent = t(url ? 'geminiApp.openSaved' : 'geminiApp.open');
    form.elements.url.value = url;
    return notify(t('geminiApp.saved'));
  }
  if (form.id === 'gemini-app-reply-form') {
    const reply = form.elements.reply.value.trim();
    if (!reply || reply.length > 12000) return notify(t('geminiApp.pasteUnavailable'));
    const composer = getComposer(form.dataset.projectId);
    const context = t('geminiApp.draftContext') + '\n' + reply.split(/\r?\n/).map(line => '> ' + line).join('\n');
    composer.text = [composer.text.trim(), context].filter(Boolean).join('\n\n');
    closeModal();
    render();
    $('#composerInput')?.focus();
    return;
  }
  if (form.id === 'run-steer-form') {
    const { runId, projectId } = form.dataset;
    const text = String(new FormData(form).get('text') || '').trim();
    if (!text || ui.sendingSteers.has(runId)) return;
    ui.sendingSteers.add(runId);
    const button = form.querySelector('button');
    button.disabled = true;
    try {
      await adapter.steerRun(projectId, runId, text);
      if (ui.steerDrafts.get(runId)?.trim() === text) {
        ui.steerDrafts.delete(runId);
        const liveForm = $('#run-steer-form');
        if (liveForm?.dataset.runId === runId) liveForm.elements.text.value = '';
      }
      notify(t('steer.queued'));
    } finally {
      ui.sendingSteers.delete(runId);
      const liveForm = $('#run-steer-form');
      if (liveForm?.dataset.runId === runId) liveForm.querySelector('button').disabled = false;
    }
    return;
  }
  if (form.id === 'reauth-account-form') {
    const account = await adapter.reauthAccount(form.dataset.account, $('#reauthAccountKey')?.value);
    return openConnectModal(account.providerId);
  }
  if (form.id === 'edit-account-form') {
    const account = await adapter.updateAccountProfile(form.dataset.account, {
      alias: $('#editAccAlias')?.value,
      ownerName: $('#editAccOwner')?.value,
      maskedEmail: $('#editAccEmail')?.value,
      userNote: $('#editAccNote')?.value,
      ...($('#editAccBillingSubscription') ? { billingType: $('#editAccBillingSubscription').checked ? 'subscription' : 'payg' } : {}),
    });
    openConnectModal(account?.providerId || '');
    return notify(t('modal.connect.profileUpdated', { alias: account?.alias || '' }));
  }

  if (form.id === 'mesh-core-settings-form') {
    await adapter.saveMeshCore(Object.fromEntries(new FormData(form)));
    return openMeshCore(form.dataset.projectId);
  }
  if (form.id === 'mesh-core-route-form') {
    const { text } = Object.fromEntries(new FormData(form));
    return showCoreRoute(form.dataset.projectId, text);
  }
  if (form.id === 'mesh-browser-url-form' || form.id === 'mesh-browser-text-form') {
    const input = Object.fromEntries(new FormData(form));
    if (form.id === 'mesh-browser-text-form') {
      form.reset();
      return browserControl({ action: 'input', type: 'text', text: input.text });
    }
    const manual = $('#mesh-browser-panel')?.dataset.mode === 'manual';
    return browserControl(manual ? { action: 'input', type: 'navigate', url: input.url } : { action: 'open', url: input.url });
  }
  if (form.id.startsWith('automation-') && form.dataset.projectId) {
    const projectId = form.dataset.projectId;
    const input = Object.fromEntries(new FormData(form));
    if (form.id === 'automation-trigger-form') await adapter.mutateAutomations(projectId, 'triggers', input);
    if (form.id === 'automation-channel-form') await adapter.mutateAutomations(projectId, 'channels', { ...input, enabled: input.enabled === 'on' });
    if (form.id === 'automation-draft-form') {
      const [runId, version] = String(input.delivery).split(':');
      await adapter.mutateAutomations(projectId, 'drafts', { channel: input.channel, runId, version: Number(version) });
    }
    return openAutomations(projectId, form);
  }
  if (form.id === 'mesh-skill-form') {
    const input = Object.fromEntries(new FormData(form));
    input.projectId = form.dataset.projectId;
    await adapter.saveSkill(input);
    skillIndexCache.clear();
    await openSkills(input.projectId);
    const savedSkillSearch = $('#dialog [data-skill-search]');
    if (savedSkillSearch) {
      savedSkillSearch.value = input.name;
      savedSkillSearch.dispatchEvent(new Event('input', { bubbles: true }));
    }
    return notify(t('skills.saved'));
  }
  if (form.id === 'connect-apikey-form') {
    const provId = form.dataset.provider;
    const accountId = form.dataset.account || '';
    const key = $('#connectFlowApiKey')?.value?.trim();
    const preset = $('#connectApiPreset')?.value;
    const baseUrl = $('#connectApiBaseUrl')?.value?.trim();
    const manualModels = $('#connectApiManualModels')?.value || '';
    const billingTypeTouched = Boolean(ui.connectFlow?.billingTypeTouched);
    const selectedBillingType = provId === 'compatible-api' ? ($('#connectApiSubscription')?.checked ? 'subscription' : 'payg') : undefined;
    const billingType = provId === 'compatible-api' && (!accountId || billingTypeTouched) ? selectedBillingType : undefined;
    if (!key) return notify(t('modal.connect.missingApiKey'));
    ui.connectFlow = { step: 'api_key', providerId: provId, accountId, targetAlias: ui.connectFlow?.targetAlias || '', preset: preset || 'custom', baseUrl: baseUrl || '', manualModels, billingType: selectedBillingType || 'payg', billingTypeTouched, busy: true, error: '' };
    openConnectModal(provId);
    return startProviderConnectFlow(provId, { key, preset, baseUrl, manualModels, ...(billingType ? { billingType } : {}), ...(accountId ? { accountId } : {}) });
  }
  if (form.id === 'connect-ollama-form') {
    const port = Number($('#connectFlowOllamaPort')?.value || 11434);
    const accountId = form.dataset.account || '';
    return startProviderConnectFlow('ollama', { port, ...(accountId ? { accountId } : {}) });
  }
  if (form.id === 'connect-code-form') {
    const sessionId = form.dataset.session;
    const code = $('#connectFlowCode')?.value?.trim();
    if (!code) return notify(t('modal.connect.missingCode'));
    try {
      const res = await adapter.submitAccountLoginCode(sessionId, code);
      if (ui.connectFlow?.step === 'waiting' && ui.connectFlow.sessionId === sessionId) {
        ui.connectFlow.message = res.message;
        ui.connectFlow.codeSubmitted = true;
        openConnectModal();
      }
      return notify(t('modal.connect.authCodeSubmitted'));
    } catch (error) {
      return notify(localizedResponseMessage(error.message, 'modal.connect.submitCodeFailed'));
    }
  }
  if (form.id === 'connect-setup-form') {
    const accountId = form.dataset.account;
    const account = await adapter.updateAccountProfile(accountId, {
      alias: $('#setupAccAlias')?.value,
      ownerName: $('#setupAccOwner')?.value,
      userNote: $('#setupAccNote')?.value,
    });
    ui.connectFlow = null;
    if (!adapter.demo && account?.id) {
      void adapter.accountReadiness(account.id).then(r=>{
        if(['missing','mismatch','unknown'].includes(r.login)) notify(r.detail);
        else if(r.sessionCount!=null) notify((getLocale()==='en'?'Sessions found · ':'已检测到本机对话 · ')+r.sessionCount+(r.sessionCount===100?'+':''));
      }).catch(()=>notify(getLocale()==='en'?'Check the connection in Accounts.':'请到账号中心检查登录与对话。'));
    }
    if (ui.accountPicker && account) {
      const pk = ui.accountPicker;
      const target = findWizardTarget(pk.prefixKey);
      if (target) {
        const prov = adapter.getProvider(account.providerId);
        const acc = account;
        const mod = adapter.getModels(account.providerId, account.id)[0] || prov?.models?.[0] || null;
        if (pk.slot === 'primary') {
          target.providerId = account.providerId;
          target.accountId = account.id;
          target.modelId = mod?.id || '';
          target.effort = defaultEffortFor(mod);
          target.backups = ensureBackupsArray(target).filter(b => b.accountId !== account.id);
        } else {
          const backups = ensureBackupsArray(target);
          const entry = {
            providerId: account.providerId,
            accountId: account.id,
            modelId: mod?.id || '',
            effort: defaultEffortFor(mod),
            autoSwitchOnQuota: true,
            costLimitUsd: (acc.billingType ?? prov?.billingType) === 'payg' ? 5 : null,
          };
          if (pk.backupIndex >= 0 && pk.backupIndex < backups.length) {
            backups[pk.backupIndex] = { ...backups[pk.backupIndex], ...entry };
          } else {
            backups.push(entry);
          }
        }
        const backToMemberModal = pk.prefixKey === 'memberModal';
        ui.accountPicker = null;
        if (backToMemberModal) renderMemberAccountsModal();
        else { closeModal(); render(); }
        return notify(t('modal.connect.savedAndSelected', { alias: account.alias }));
      }
    }
    openConnectModal(account?.providerId || '');
    return notify(t('modal.connect.setupFinished', { alias: account?.alias || '' }));
  }

  if (form.id === 'workspace-dir-form') {
    const projId = form.dataset.projectId;
    const rawDir = $('#wsDirInput')?.value?.trim() || null;
    try {
      await adapter.updateProjectWorkspace(projId, rawDir);
    } catch (error) {
      return notify(localizedResponseMessage(error.message, 'modal.workspace.saveFailed'));
    }
    closeModal();
    render();
    return notify(rawDir ? t('modal.workspace.bound', { path: rawDir }) : t('modal.workspace.unbound'));
  }
  if (form.id === 'schedule-rule-form' && ui.scheduleModal) {
    const d = ui.scheduleModal;
    const pid = form.dataset.projectId || d.projectId;
    const action = $('#schedAction')?.value === 'stop' ? 'stop' : 'start';
    const scheduleType = ['once', 'daily', 'weekly'].includes($('#schedType')?.value) ? $('#schedType').value : 'daily';
    const name = ($('#schedName')?.value || '').trim().slice(0, 60);
    const timezone = ($('#schedTimezone')?.value || '').trim() || localTimezoneName();
    const timeHhmm = ($('#schedTimeHhmm')?.value || '').trim();
    const onceDate = ($('#schedOnceDate')?.value || '').trim();
    const prompt = ($('#schedPrompt')?.value || '').trim();
    const enabled = Boolean($('#schedEnabled')?.checked);

    if (!/^\d{2}:\d{2}$/.test(timeHhmm)) {
      d.error = t('modal.sched.errTime');
      return renderSchedulesModal();
    }
    if (scheduleType === 'weekly' && !(d.weekdays || []).length) {
      d.error = t('modal.sched.errWeekdays');
      return renderSchedulesModal();
    }
    let onceAt = null;
    if (scheduleType === 'once') {
      try {
        const dateStr = onceDate || scheduleWallTime(new Date(), timezone).slice(0, 10);
        onceAt = resolveOnceScheduleAt(dateStr, timeHhmm, timezone);
      } catch {
        d.error = t('modal.sched.errTimezone');
        return renderSchedulesModal();
      }
      if (!onceAt) {
        d.error = t('modal.sched.errDateTime');
        return renderSchedulesModal();
      }
      if (enabled && Date.parse(onceAt) <= Date.now()) {
        d.error = t('modal.sched.errFuture');
        return renderSchedulesModal();
      }
    }
    if (action === 'start' && !prompt) {
      d.error = t('modal.sched.errPrompt');
      return renderSchedulesModal();
    }
    const rawDeadline = ($('#schedDeadlineMin')?.value || '').trim();
    let deadlineMinutes = null;
    if (action === 'start' && rawDeadline !== '') {
      const n = Number(rawDeadline);
      if (!Number.isInteger(n) || n < 1 || n > 1440) {
        d.error = t('modal.sched.errDeadline');
        return renderSchedulesModal();
      }
      deadlineMinutes = n;
    }
    const rawRework = $('#schedRework')?.value ?? '2';
    const maxReworkRounds = rawRework === 'unlimited' ? null : Number(rawRework);
    const autoName = name || `${scheduleType === 'once' ? t('modal.sched.freqOnceWord') : scheduleType === 'weekly' ? t('modal.sched.freqWeeklyWord') : t('modal.sched.freqDailyWord')} ${timeHhmm} ${action === 'stop' ? t('modal.sched.actStopWord') : t('modal.sched.actStartWord')}`;
    const existingEditing = d.editingId ? (adapter.getProjectSchedules(pid) || []).find(s => s.id === d.editingId) : null;
    const preservedDeadlineAt = !deadlineMinutes && existingEditing?.options?.deadlineAt ? existingEditing.options.deadlineAt : null;
    const payload = {
      name: autoName,
      action,
      scheduleType,
      timeHhmm,
      weekdays: scheduleType === 'weekly' ? [...d.weekdays] : [],
      onceAt,
      timezone,
      prompt: action === 'start' ? prompt : '',
      options: action === 'start' ? {
        permissionLevel: $('#schedPermission')?.value || 'read_only',
        budgetTier: $('#schedBudget')?.value || 'standard',
        maxReworkRounds,
        ...(deadlineMinutes ? { deadlineMinutes } : preservedDeadlineAt ? { deadlineAt: preservedDeadlineAt } : {}),
      } : {},
      enabled,
    };
    d.saving = true;
    d.error = '';
    d.feedback = '';
    renderSchedulesModal();
    try {
      if (d.editingId) {
        await adapter.updateSchedule(pid, d.editingId, payload);
        if (ui.scheduleModal && ui.scheduleModal.projectId === pid && $('#dialog')?.open) {
          ui.scheduleModal = createScheduleDraft(pid);
          ui.scheduleModal.feedback = t('modal.sched.updatedFeedback', { name: autoName });
          renderSchedulesModal();
        } else {
          notify(t('modal.sched.updatedFeedback', { name: autoName }));
        }
      } else {
        await adapter.createSchedule(pid, payload);
        if (ui.scheduleModal && ui.scheduleModal.projectId === pid && $('#dialog')?.open) {
          ui.scheduleModal = createScheduleDraft(pid);
          ui.scheduleModal.feedback = t('modal.sched.createdFeedback', { name: autoName });
          renderSchedulesModal();
        } else {
          notify(t('modal.sched.createdFeedback', { name: autoName }));
        }
      }
      render();
    } catch (err) {
      d.saving = false;
      if (ui.scheduleModal && ui.scheduleModal.projectId === pid && $('#dialog')?.open) {
        d.error = err?.message || t('modal.sched.saveFailed');
        renderSchedulesModal();
      } else {
        notify(err?.message || t('modal.sched.saveFailed'));
      }
    }
    return;
  }

  if (form.id === 'add-project-rule-form') {
    const projId = form.dataset.projectId;
    const ruleText = $('#newProjectRuleInput')?.value?.trim() || '';
    if (!ruleText) return notify('请先输入规则内容。');
    await adapter.addProjectRule(projId, ruleText);
    openProjectRulesModal(projId);
    render();
    return notify('已添加项目长期规则。');
  }
  if (form.id === 'approve-plan-form') {
    const projId = form.dataset.projectId;
    const runId = form.dataset.runId;
    const feedback = $('#approvePlanFeedback')?.value?.trim() || '';
    await adapter.approvePlan(projId, runId, feedback || undefined);
    closeModal();
    render();
    return notify('方案已批准，团队正式开工！');
  }

  if (form.id === 'add-account-form') {
    const provId = $('#newAccProvider')?.value;
    const acc = await adapter.addAccount({
      providerId: provId,
      alias: $('#newAccAlias')?.value,
      ownerName: $('#newAccOwner')?.value,
      maskedEmail: $('#newAccEmail')?.value,
      email: $('#newAccEmail')?.value,
      userNote: $('#newAccNote')?.value,
      key: $('#newAccKey')?.value || undefined,
      port: $('#newAccPort')?.value,
      useGooglePhoto: Boolean($('#newAccUsePhoto')?.checked),
    });
    if (acc && ui.wizard) {
      // Auto-select newly added account if wizard was waiting for this provider
      if (ui.wizard.general.providerId === provId && !ui.wizard.general.accountId) {
        ui.wizard.general.accountId = acc.id;
        const mod = adapter.getModels(provId, acc.id)[0];
        ui.wizard.general.modelId = mod?.id || '';
        ui.wizard.general.effort = defaultEffortFor(mod);
      }
      if (ui.wizard.general.backup?.enabled && ui.wizard.general.backup.providerId === provId && !ui.wizard.general.backup.accountId) {
        ui.wizard.general.backup.accountId = acc.id;
      }
    }
    ui.connectAddFormOpen = false;
    openConnectModal(provId);
    return notify(acc?.status === 'reauth_needed' ? '请在官方页面完成授权，然后点刷新模型。' : `已连接账号「${acc?.alias}」${modeSuffix()}。`);
  }

  if (form.id === 'member-accounts-modal-form') {
    const d = ui.memberAccountsDraft;
    if (!d) return;
    const backups = ensureBackupsArray(d).map(b => ({
      enabled: true,
      providerId: b.providerId,
      accountId: b.accountId,
      modelId: b.modelId,
      effort: b.effort,
      autoSwitchOnQuota: b.autoSwitchOnQuota !== false,
      costLimitUsd: b.costLimitUsd,
    }));
    await adapter.updateMemberProfile(d.projectId, d.memberId, {
      primary: {
        providerId: d.providerId,
        accountId: d.accountId,
        modelId: d.modelId,
        effort: d.effort,
      },
      backup: backups[0] || { enabled: false },
      backups,
    });
    ui.memberAccountsDraft = null;
    closeModal();
    return notify(`主备账号配置已更新（共 ${backups.length} 个备用账号）。`);
  }

  if (form.id === 'custom-permission-form' && ui.projectId) {
    const data = new FormData(form);
    const composer = getComposer(ui.projectId);
    composer.customPolicy = {
      rules: Object.fromEntries(Object.keys(permissionActions).map(action => [action, data.get(action)])),
      publicWebOnly: data.has('publicWebOnly'),
    };
    saveProjectComposerPrefs(ui.projectId, composer);
    closeModal();
    render();
    return notify('权限规则已保存。');
  }

  if (form.id === 'project-composer-form' && ui.projectId) {
    return executeComposerSend(ui.projectId);
  }

  if (form.id === 'member-dm-form' && ui.projectId) {
    const text = form.elements.memberDmInput.value;
    if (!text.trim()) return notify('请先输入内容。');
    const scope = form.elements.dmScope.value;
    const key = form.dataset.chatKey;
    const submit = $('button[type="submit"]', form);
    submit.disabled = true;
    try {
      await adapter.sendMemberDirectMessage(ui.projectId, form.dataset.dmMember, text, scope, form.dataset.dmRun || undefined);
    } finally {
      submit.disabled = false;
    }
    const draft = ui.chatDrafts.get(key);
    if (draft?.text === text) ui.chatDrafts.set(key, { ...draft, text: '' });
    render();
    ui.chatScroll.delete(key);
    const messages = $('.member-chat-messages');
    if (messages?.dataset.chatKey === key) messages.scrollTop = messages.scrollHeight;
    return notify(scope === 'long_term' ? '已存为长期说明。' : '已保存本轮说明，在该成员下一次调用时生效。');
  }

  if (form.id === 'profile-settings-form') {
    await adapter.updateUserAndSettings({
      name: $('#setUserName')?.value,
      roleTitle: $('#setUserRole')?.value,
      showCompletionPopup: Boolean($('#setShowPopup')?.checked),
      showUnreadBadges: Boolean($('#setShowUnread')?.checked),
    });
    closeModal();
    return notify('设置已保存。');
  }

  if (form.id === 'memory-editor-form' && ui.settingsModal) {
    const sm = ui.settingsModal;
    const content = ($('#memoryContentInput')?.value ?? '').trim();
    const scope = $('#memoryScopeSelect')?.value === 'project' ? 'project' : 'global';
    const projectId = scope === 'project' ? ($('#memoryProjectSelect')?.value || '').trim() : null;
    const enabled = Boolean($('#memoryEnabledInput')?.checked);
    sm.draftContent = $('#memoryContentInput')?.value ?? '';
    sm.draftScope = scope;
    sm.draftProjectId = projectId || '';
    sm.draftEnabled = enabled;
    if (!content || content.length > 2000) {
      sm.error = '记忆内容须为 1 至 2000 个字符。';
      return renderProfileModal();
    }
    if (scope === 'project' && !projectId) {
      sm.error = '请选择记忆适用的项目。';
      return renderProfileModal();
    }
    sm.saving = true;
    sm.error = '';
    renderProfileModal();
    try {
      const isEdit = sm.editorMode === 'edit' && sm.editingId;
      if (isEdit) {
        await adapter.updateMemory(sm.editingId, { content, scope, projectId, enabled });
      } else {
        await adapter.createMemory({ content, scope, projectId, enabled });
      }
      if (!ui.settingsModal) return;
      ui.settingsModal.saving = false;
      ui.settingsModal.editorMode = null;
      ui.settingsModal.editingId = null;
      ui.settingsModal.confirmDeleteId = null;
      await loadSettingsMemories(false);
      return notify(isEdit ? '记忆已更新。' : '已新增长期记忆。');
    } catch (err) {
      if (!ui.settingsModal) return;
      ui.settingsModal.saving = false;
      ui.settingsModal.error = err?.message || '保存记忆失败。';
      return renderProfileModal();
    }
  }

  if (form.id === 'cross-msg-form') {
    const toId = $('#crossTargetId')?.value;
    await adapter.sendCrossProjectMessage(form.dataset.fromProj, toId, $('#crossMsgContent')?.value || '');
    closeModal();
    return notify(`已发送到「${adapter.getProject(toId)?.name}」。`);
  }
  if (form.id === 'rename-proj-form') { await adapter.renameProject(form.dataset.pid, $('#renameProjInput')?.value || ''); closeModal(); return notify('已重命名。'); }
  if (form.id === 'move-group-form') { await adapter.moveProjectToGroup(form.dataset.pid, $('#moveGroupSelect')?.value || null); closeModal(); return notify('已移动分组。'); }
  if (form.id === 'new-group-form') { await adapter.createGroup($('#newGroupName')?.value || ''); closeModal(); return notify('已新建分组。'); }
  if (form.id === 'edit-member-profile-form') {
    await adapter.updateMemberProfile(form.dataset.pid, form.dataset.mid, { displayName: $('#editMemName')?.value, responsibility: $('#editMemResp')?.value });
    closeModal();
    return notify('已保存显示名称与职责。');
  }
  if (form.id === 'add-proj-member-form') {
    const m = await adapter.addMemberToProject(form.dataset.pid, {
      baseRole: $('#amRole')?.value,
      displayName: $('#amName')?.value,
      responsibility: $('#amResp')?.value,
      providerId: $('#amProv')?.value,
      accountId: $('#amAcct')?.value,
      modelId: $('#amModel')?.value,
      effort: $('#amEffort')?.value,
    });
    closeModal();
    if (m) {
      ui.selectedTarget = { type: 'node', id: m.id };
      ui.tab = 'mindmap';
      render();
      notify(`已添加成员「${m.displayName ?? m.name}」。`);
    }
  }
}

document.addEventListener('submit', event => {
  event.preventDefault();
  void handleSubmit(event).catch(error => { console.error(error); notify(error.message); });
});
// Drag nodes
document.addEventListener('pointerdown', event => {
  const node = event.target.closest('.mm-node[data-select-node]');
  if (!node || event.button !== 0 || ui.view !== 'project') return;
  const proj = adapter.getProject(ui.projectId);
  const member = proj?.members.find(m => m.id === node.dataset.selectNode);
  if (!member) return;
  const { posMap } = computeVerticalFourTierLayout(proj);
  const cur = posMap.get(member.id) || { x: 380, y: 150 };
  ui.drag = { pointerId: event.pointerId, memberId: member.id, startX: event.clientX, startY: event.clientY, origX: cur.x, origY: cur.y, moved: false };
});
window.addEventListener('pointermove', event => {
  if (!ui.drag || event.pointerId !== ui.drag.pointerId) return;
  const dx = event.clientX - ui.drag.startX;
  const dy = event.clientY - ui.drag.startY;
  if (!ui.drag.moved && Math.hypot(dx, dy) < 5) return;
  ui.drag.moved = true;
  const nextPos = { x: Math.max(130, Math.min(1150, Math.round(ui.drag.origX + dx))), y: Math.max(60, Math.min(920, Math.round(ui.drag.origY + dy))) };
  ui.customNodePos.set(`${ui.projectId}:${ui.drag.memberId}`, nextPos);
  render();
});
window.addEventListener('pointerup', event => {
  if (!ui.drag || event.pointerId !== ui.drag.pointerId) return;
  const d = ui.drag;
  if (d.moved) {
    const pos = ui.customNodePos.get(`${ui.projectId}:${d.memberId}`);
    if (pos) adapter.updateMemberProfile(ui.projectId, d.memberId, { pos });
    setTimeout(() => { ui.drag = null; }, 40);
  } else {
    ui.drag = null;
  }
});

window.addEventListener('beforeunload', () => {
  stopActiveVoiceSession();
});
window.addEventListener('resize', () => {
  if (window.innerWidth <= 860 && ui.toolsOpen) {
    ui.toolsOpen = false;
    render();
  } else if (ui.tour) {
    renderTour();
  }
});

$('#dialog')?.addEventListener('close', () => {
  if (!$('#dialog').open) $('#supervisor-control-form')?.remove();
  cancelActiveConnectFlow(false);
  ui.accountPicker = null;
  ui.scheduleModal = null;
  ui.staffingPool = null;
  ui.remindersOpen = false;
  clearSettingsModalState();
});
window.addEventListener('scroll', () => {
  if (ui.tour) renderTour();
}, true);
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && ui.tour) closeOnboardingTour(false);
  if ((event.ctrlKey || event.metaKey) && (event.key === 'r' || event.key === 'R')) {
    event.preventDefault();
    location.reload();
    return;
  }
  if (event.key === 'F5') {
    event.preventDefault();
    location.reload();
    return;
  }
  if (event.altKey && event.key === 'ArrowLeft' && !$('#dialog')?.open) {
    event.preventDefault();
    goBackUiStep();
  }
});
document.addEventListener('error', event => {
  const initial = event.target.dataset?.avatarInitial;
  if (!initial) return;
  const fallback = document.createElement('span');
  fallback.className = 'acct-initial';
  fallback.textContent = initial;
  event.target.replaceWith(fallback);
}, true);

let meshSplashOpenedAt = Date.now();
let meshSplashTimer = null;
let meshSplashRaf = null;
let meshSplashFlipTimers = [];

const MESH_SPLASH_NODES = [
  { cx: 120.3, cy: 111.9 },
  { cx: 84.3, cy: 135.2 },
  { cx: 120.3, cy: 183.0 },
  { cx: 155.9, cy: 135.8 },
];

const MESH_RIBBON_LOOP = [
  { x: 42.5, y: 176, z: 1.0 },
  { x: 42.5, y: 112, z: 1.0 },
  { x: 42.5, y: 92, z: 1.0 },
  { x: 42.5, y: 72, z: 0.36 },
  { x: 45.0, y: 48, z: 0.42 },
  { x: 58.0, y: 42, z: 1.0 },
  { x: 88.0, y: 76, z: 1.0 },
  { x: 120.3, y: 111.9, z: 1.0 },
  { x: 152.0, y: 76, z: 1.0 },
  { x: 184.0, y: 40, z: 1.0 },
  { x: 196.0, y: 58, z: 0.38 },
  { x: 198.5, y: 84, z: 0.42 },
  { x: 198.5, y: 106, z: 1.0 },
  { x: 198.5, y: 148, z: 1.0 },
  { x: 198.5, y: 178, z: 1.0 },
  { x: 188.0, y: 188, z: 1.0 },
  { x: 171.0, y: 161, z: 1.0 },
  { x: 155.9, y: 135.8, z: 1.0 },
  { x: 138.0, y: 159, z: 1.0 },
  { x: 120.3, y: 183.0, z: 1.0 },
  { x: 102.0, y: 159, z: 1.0 },
  { x: 84.3, y: 135.2, z: 1.0 },
  { x: 64.0, y: 162, z: 1.0 },
  { x: 46.5, y: 187, z: 1.0 },
];

const MESH_LOOP_TABLE = (() => {
  const segs = [];
  let total = 0;
  for (let i = 0; i < MESH_RIBBON_LOOP.length; i++) {
    const a = MESH_RIBBON_LOOP[i];
    const b = MESH_RIBBON_LOOP[(i + 1) % MESH_RIBBON_LOOP.length];
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    segs.push({ a, b, len, start: total });
    total += len;
  }
  return { segs, total };
})();

function sampleMeshRibbon(t01) {
  const dist = (((t01 % 1) + 1) % 1) * MESH_LOOP_TABLE.total;
  for (const s of MESH_LOOP_TABLE.segs) {
    if (dist <= s.start + s.len) {
      const u = s.len ? (dist - s.start) / s.len : 0;
      return {
        x: s.a.x + (s.b.x - s.a.x) * u,
        y: s.a.y + (s.b.y - s.a.y) * u,
        z: s.a.z + (s.b.z - s.a.z) * u,
      };
    }
  }
  return MESH_RIBBON_LOOP[0];
}

function stopMeshSplashMotion() {
  if (meshSplashRaf) { cancelAnimationFrame(meshSplashRaf); meshSplashRaf = null; }
  for (const t of meshSplashFlipTimers) clearTimeout(t);
  meshSplashFlipTimers = [];
}

function startMeshSplashMotion() {
  stopMeshSplashMotion();
  const orbLayer = $('#mesh-splash-orbs');
  if (orbLayer) {
    orbLayer.innerHTML = '';
    const svgNS = 'http://www.w3.org/2000/svg';
    const orbDefs = [
      { offset: 0.00, color: '#0F6B46', trail: '#5de2ad', core: '#ffffff' },
      { offset: 0.33, color: '#299C76', trail: '#7ff0c6', core: '#e9fff5' },
      { offset: 0.66, color: '#2668CF', trail: '#7fb7ff', core: '#edf5ff' },
    ];
    const TRAIL_SEGMENTS = 6;
    const orbs = orbDefs.map(d => {
      const g = document.createElementNS(svgNS, 'g');
      const trails = [];
      for (let s = 0; s < TRAIL_SEGMENTS; s++) {
        const seg = document.createElementNS(svgNS, 'path');
        seg.setAttribute('fill', 'none');
        seg.setAttribute('stroke', s < 2 ? d.core : d.trail);
        seg.setAttribute('stroke-linecap', 'round');
        seg.setAttribute('stroke-linejoin', 'round');
        if (s < 3) seg.setAttribute('filter', 'url(#meshOrbSharp)');
        g.appendChild(seg);
        trails.push(seg);
      }
      const halo = document.createElementNS(svgNS, 'circle');
      halo.setAttribute('fill', d.color);
      halo.setAttribute('filter', 'url(#meshOrbBack)');
      const dot = document.createElementNS(svgNS, 'circle');
      dot.setAttribute('fill', d.core);
      dot.setAttribute('stroke', d.color);
      dot.setAttribute('stroke-width', '2');
      dot.setAttribute('filter', 'url(#meshOrbSharp)');
      g.appendChild(halo);
      g.appendChild(dot);
      orbLayer.appendChild(g);
      return { ...d, trails, halo, dot };
    });
    const nodeEls = MESH_SPLASH_NODES.map((n, i) => ({
      ...n,
      ring: $(`#mesh-splash-nodes g[data-node="${i}"] .mesh-n-ring`),
      glow: $(`#mesh-splash-nodes g[data-node="${i}"] .mesh-n-glow`),
      energy: 0,
    }));
    const t0 = performance.now();
    const durMs = 5600;
    const tick = now => {
      const splash = $('#mesh-splash');
      if (!splash || splash.hidden) { meshSplashRaf = null; return; }
      const baseT = ((now - t0) % durMs) / durMs;
      for (const nd of nodeEls) nd.energy = Math.max(0, nd.energy - 0.025);
      for (const o of orbs) {
        const curT = baseT + o.offset;
        const p = sampleMeshRibbon(curT);
        const frontFactor = Math.max(0, Math.min(1, (p.z - 0.36) / 0.64));

        // 沿丝带中线反向采样 6 段渐细渐隐流光拖尾（每段独立遵循前后透光关系）
        let prev = p;
        for (let s = 0; s < TRAIL_SEGMENTS; s++) {
          const midPt = sampleMeshRibbon(curT - (s + 0.5) * 0.014);
          const nextPt = sampleMeshRibbon(curT - (s + 1) * 0.014);
          const segFront = Math.max(0, Math.min(1, (midPt.z - 0.36) / 0.64));
          const decay = 1 - s / TRAIL_SEGMENTS;
          const width = (1.1 + decay * 2.9) * (0.68 + segFront * 0.32);
          const op = (0.08 + decay * decay * 0.78) * (0.34 + segFront * 0.66);
          const seg = o.trails[s];
          seg.setAttribute('d', `M ${prev.x.toFixed(1)} ${prev.y.toFixed(1)} Q ${midPt.x.toFixed(1)} ${midPt.y.toFixed(1)} ${nextPt.x.toFixed(1)} ${nextPt.y.toFixed(1)}`);
          seg.setAttribute('stroke-width', width.toFixed(2));
          seg.setAttribute('opacity', op.toFixed(2));
          prev = nextPt;
        }

        o.halo.setAttribute('cx', p.x.toFixed(1));
        o.halo.setAttribute('cy', p.y.toFixed(1));
        o.halo.setAttribute('r', (7.5 + (1 - frontFactor) * 4.5).toFixed(1));
        o.halo.setAttribute('opacity', (0.26 + (1 - frontFactor) * 0.24).toFixed(2));
        o.dot.setAttribute('cx', p.x.toFixed(1));
        o.dot.setAttribute('cy', p.y.toFixed(1));
        o.dot.setAttribute('r', (3.6 + frontFactor * 1.8).toFixed(1));
        o.dot.setAttribute('opacity', (0.38 + frontFactor * 0.62).toFixed(2));
        for (const nd of nodeEls) {
          const d = Math.hypot(p.x - nd.cx, p.y - nd.cy);
          if (d < 15) nd.energy = Math.max(nd.energy, 1 - d / 15);
        }
      }
      for (const nd of nodeEls) {
        if (nd.ring && nd.glow) {
          nd.glow.setAttribute('opacity', (nd.energy * 0.78).toFixed(2));
          nd.ring.setAttribute('opacity', (nd.energy * 0.85).toFixed(2));
          nd.ring.setAttribute('r', (8.5 + (1 - nd.energy) * 7.5).toFixed(1));
        }
      }
      meshSplashRaf = requestAnimationFrame(tick);
    };
    meshSplashRaf = requestAnimationFrame(tick);
  }

  const wmWrap = $('#mesh-wordmark-wrap');
  const phraseEl = $('#mesh-splash-phrase');
  const cnEl = $('#mesh-splash-cn');
  const subWrap = $('#mesh-splash-sub-wrap');
  if (!phraseEl) return;

  wmWrap?.classList.remove('in');
  phraseEl.classList.remove('expanded');
  cnEl?.classList.remove('in');
  subWrap?.classList.remove('in');

  const inits = Array.from(phraseEl.querySelectorAll('.mesh-init'));
  if (!inits.length) return;
  inits.forEach(el => { el.style.transition = 'none'; el.style.transform = ''; });

  requestAnimationFrame(() => {
    const phraseRect = phraseEl.getBoundingClientRect();
    const centerX = phraseRect.left + phraseRect.width / 2;
    const widths = inits.map(el => el.getBoundingClientRect().width);
    const letterGap = 11;
    const totalClusterW = widths.reduce((a, b) => a + b, 0) + letterGap * (widths.length - 1);
    let cursor = centerX - totalClusterW / 2;
    inits.forEach((el, idx) => {
      const rect = el.getBoundingClientRect();
      const dx = cursor - rect.left;
      el.style.transform = `translate3d(${dx.toFixed(2)}px, 0, 0)`;
      el.style.opacity = '0';
      cursor += widths[idx] + letterGap;
    });
    void phraseEl.offsetWidth;
    inits.forEach(el => { el.style.transition = ''; });

    meshSplashFlipTimers.push(setTimeout(() => {
      wmWrap?.classList.add('in');
      inits.forEach(el => { el.style.opacity = '1'; });
    }, 40));

    meshSplashFlipTimers.push(setTimeout(() => {
      phraseEl.classList.add('expanded');
      cnEl?.classList.add('in');
      subWrap?.classList.add('in');
    }, 400));
  });
}

function showMeshSplash(message = t('app.splashLoading')) {
  const el = $('#mesh-splash');
  if (!el) return;
  meshSplashOpenedAt = Date.now();
  if (meshSplashTimer) { clearTimeout(meshSplashTimer); meshSplashTimer = null; }
  const sub = $('#mesh-splash-sub');
  if (sub && message) sub.textContent = message;
  el.hidden = false;
  requestAnimationFrame(() => {
    el.classList.remove('is-leaving');
    startMeshSplashMotion();
  });
}

function hideMeshSplash(immediate = false) {
  const el = $('#mesh-splash');
  if (!el || el.hidden) return;
  const elapsed = Date.now() - meshSplashOpenedAt;
  const wait = immediate ? 0 : Math.max(0, 1650 - elapsed);
  if (meshSplashTimer) clearTimeout(meshSplashTimer);
  meshSplashTimer = setTimeout(() => {
    el.classList.add('is-leaving');
    meshSplashTimer = setTimeout(() => {
      el.hidden = true;
      stopMeshSplashMotion();
      meshSplashTimer = null;
    }, 420);
  }, wait);
}

/* ==================== 5-KIND BLOCKER ATTENTION POPUP + CROSS-END SYNC ==================== */

const BLOCKER_KINDS = new Set(['approval', 'error', 'quota_exhausted', 'budget_exceeded', 'stalled']);
const STALLED_THRESHOLD_MS = 5 * 60_000;

const attentionState = {
  seeded: false,
  bootTimeMs: Date.now(),
  seenKeys: new Set(),
  seenApprovals: new Set(),
  seenErrors: new Set(),
  resolvedKeys: new Set(),
  notifications: new Map(),
  queue: [],
  active: null,
  pendingKeys: new Set(),
  get busy() { return this.pendingKeys.has(this.active?.key); },
  permissionAsked: false,
  audioUnlocked: false,
  sse: null,
};

function normalizeBlockerKind(rawKind) {
  const k = String(rawKind || '').trim().toLowerCase();
  if (k === 'budget' || k === 'budget_exceeded') return 'budget_exceeded';
  if (k === 'quota' || k === 'quota_exhausted') return 'quota_exhausted';
  if (k === 'stall' || k === 'stalled') return 'stalled';
  if (k === 'approval') return 'approval';
  if (BLOCKER_KINDS.has(k)) return k;
  return 'error';
}

function defaultActionsForBlocker(kind) {
  if (kind === 'approval') return ['approve', 'reject', 'stop'];
  if (kind === 'budget_exceeded') return ['add_budget', 'stop'];
  if (kind === 'quota_exhausted') return ['switch_resume', 'stop'];
  if (kind === 'stalled') return ['switch_resume', 'stop'];
  return ['switch_resume', 'stop'];
}

function classifyIssueKind(reason, run, proj) {
  const text = String(reason || '');
  const pauseKind = String(run?.pauseKind || '').toUpperCase();
  if (pauseKind === 'BUDGET' || /TOKEN_BUDGET_EXCEEDED|超过预算上限|预算上限|token budget|budget exceeded/i.test(text)) {
    return 'budget_exceeded';
  }
  if (run && !run.budgetUnlimited && Number(run.budgetHardLimit) > 0 && Number(run.budgetSpentTokens) >= Number(run.budgetHardLimit)) {
    return 'budget_exceeded';
  }
  if (pauseKind === 'QUOTA' || /QUOTA_EXHAUSTED|quota_exhausted|额度不足|额度已耗尽|额度用尽|rate limit|429|usage limit/i.test(text)) {
    return 'quota_exhausted';
  }
  if (pauseKind === 'STALLED' || /STALLED|RUN_STALLED|运行卡住|心跳超时|长时间无进展|watchdog|stalled/i.test(text)) {
    return 'stalled';
  }
  if (proj && (proj.members || []).some(m => {
    const acc = m.accountId ? adapter.getAccount(m.accountId) : null;
    return acc?.status === 'quota_exhausted';
  }) && /额度|quota|limit/i.test(text)) {
    return 'quota_exhausted';
  }
  return 'error';
}

function normalizeBlockerItem(raw, fallbackProject = null) {
  const kind = normalizeBlockerKind(raw?.kind);
  const projectId = String(raw?.projectId || fallbackProject?.id || '');
  const proj = fallbackProject || (projectId ? adapter.getProject(projectId) : null);
  const projectName = String(raw?.projectName || proj?.name || projectId || '');
  const runId = raw?.runId ? String(raw.runId) : (proj?.runs?.[0]?.id || null);
  const id = String(raw?.id || raw?.key || `${kind}:${projectId}:${runId || 'none'}`);
  const detail = String(raw?.detail ?? raw?.reason ?? '');
  const actions = Array.isArray(raw?.actions) && raw.actions.length
    ? raw.actions.map(a => String(a))
    : defaultActionsForBlocker(kind);
  return {
    id,
    key: String(raw?.key || id),
    kind,
    projectId,
    projectName,
    runId,
    title: typeof raw?.title === 'string' && raw.title.trim() ? raw.title.trim() : '',
    detail,
    reason: detail,
    actions,
    createdAt: raw?.createdAt || raw?.time || null,
    resolvedAt: raw?.resolvedAt || null,
    approvalId: raw?.approvalId || raw?.meta?.approvalId || null,
    approvalSubKind: raw?.approvalSubKind || (raw?.meta?.approvalType === 'operation' ? 'tool' : raw?.meta?.approvalType) || (kind === 'approval' ? 'tool' : null),
    memberName: String(raw?.memberName || raw?.meta?.memberName || ''),
    target: String(raw?.target || ''),
    scope: String(raw?.scope || ''),
    hasPayg: typeof raw?.hasPayg === 'boolean' ? raw.hasPayg : projectHasPaygAccount(proj),
    _preview: Boolean(raw?._preview),
    _fromBackend: Boolean(raw?._fromBackend),
  };
}

function requestDesktopNotificationPermission() {
  if (attentionState.permissionAsked) return;
  attentionState.permissionAsked = true;
  try {
    if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
      void Notification.requestPermission().catch(() => {});
    }
  } catch {}
}

function unlockAttentionAudio() {
  if (attentionState.audioUnlocked) return;
  attentionState.audioUnlocked = true;
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    if (ctx.state === 'suspended') void ctx.resume().catch(() => {});
    setTimeout(() => { try { void ctx.close(); } catch {} }, 120);
  } catch {}
}

function playAttentionChime(kind) {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    if (ctx.state === 'suspended') void ctx.resume().catch(() => {});
    const now = ctx.currentTime;
    const canonical = normalizeBlockerKind(kind);
    const freqs = canonical === 'approval'
      ? [660, 880]
      : canonical === 'quota_exhausted'
        ? [587, 440, 587]
        : canonical === 'stalled'
          ? [480, 480, 620]
          : canonical === 'budget_exceeded'
            ? [540, 420]
            : [520, 390];
    freqs.forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + idx * 0.12);
      gain.gain.setValueAtTime(0.0001, now + idx * 0.12);
      gain.gain.exponentialRampToValueAtTime(0.08, now + idx * 0.12 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + idx * 0.12 + 0.16);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + idx * 0.12);
      osc.stop(now + idx * 0.12 + 0.18);
    });
    setTimeout(() => { try { void ctx.close(); } catch {} }, 750);
  } catch {}
}

function closeDesktopNotification(key) {
  if (!key) return;
  const existing = attentionState.notifications.get(key);
  if (existing) {
    try { existing.close(); } catch {}
    attentionState.notifications.delete(key);
  }
}

function attentionPrefixForKind(kind) {
  const canonical = normalizeBlockerKind(kind);
  return t(`attention.prefix.${canonical}`);
}

function attentionTitleForItem(item) {
  if (item.title) return item.title;
  const canonical = normalizeBlockerKind(item.kind);
  if (canonical === 'approval') return t('attention.approvalTitle');
  if (canonical === 'budget_exceeded') return t('attention.budgetTitle');
  if (canonical === 'quota_exhausted') return t('attention.quotaTitle');
  if (canonical === 'stalled') return t('attention.stalledTitle');
  return t('attention.errorTitle');
}

function fireDesktopNotification(item) {
  try {
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    closeDesktopNotification(item.key);
    const title = `${attentionPrefixForKind(item.kind)}${item.projectName || attentionTitleForItem(item)}`;
    const body = item.kind === 'approval'
      ? `${item.memberName ? item.memberName + '：' : ''}${String(item.target || item.detail || item.reason || attentionTitleForItem(item)).slice(0, 140)}`
      : `${item.memberName ? item.memberName + '：' : ''}${String(item.detail || item.reason || attentionTitleForItem(item)).slice(0, 150)}`;
    const n = new Notification(title, { body, tag: item.key, requireInteraction: true });
    attentionState.notifications.set(item.key, n);
    n.onclose = () => {
      if (attentionState.notifications.get(item.key) === n) attentionState.notifications.delete(item.key);
    };
    n.onclick = () => {
      try { window.focus(); } catch {}
      if (item.projectId) {
        const proj = adapter.getProject(item.projectId);
        const run = proj?.runs.find(r => r.id === item.runId) || proj?.runs[0] || null;
        if (proj) {
          if (item.kind !== 'approval' && run) jumpToRunIssue(proj, run);
          else openProject(proj.id, { runId: run?.id });
        }
      }
      closeDesktopNotification(item.key);
    };
  } catch {}
}

function updateAttentionTitle() {
  if (!attentionState.active) {
    document.title = BASE_DOCUMENT_TITLE;
    return;
  }
  const prefix = attentionPrefixForKind(attentionState.active.kind);
  document.title = `${prefix}${attentionState.active.projectName} - ${BASE_DOCUMENT_TITLE}`;
}

function ensureAttentionDialog() {
  let dlg = $('#attention-dialog');
  if (!dlg) {
    dlg = document.createElement('dialog');
    dlg.id = 'attention-dialog';
    dlg.className = 'modal attention-modal';
    dlg.addEventListener('cancel', ev => {
      ev.preventDefault();
      if (!attentionState.busy) dismissAttentionPopup();
    });
    dlg.addEventListener('click', ev => {
      const btn = ev.target.closest?.('button[data-attention-action]');
      if (!btn || attentionState.busy) return;
      void handleAttentionAction(btn.dataset.attentionAction);
    });
    document.body.appendChild(dlg);
  }
  return dlg;
}

function renderAttentionActions(item) {
  const actions = Array.isArray(item.actions) && item.actions.length
    ? item.actions
    : defaultActionsForBlocker(item.kind);
  const disabled = attentionState.busy ? ' disabled' : '';
  const buttons = [
    `<button type="button" class="btn ghost sm" data-attention-action="later"${disabled}>${esc(t('attention.later'))}</button>`,
  ];
  if (item.kind !== 'approval' && item.projectId) {
    buttons.push(`<button type="button" class="btn sm" data-attention-action="locate"${disabled}>${esc(t('attention.locateIssue'))}</button>`);
  }
  if (actions.includes('stop') && item.runId) {
    buttons.push(`<button type="button" class="btn danger sm" data-attention-action="stop"${disabled}>${esc(t('attention.stopRun'))}</button>`);
  }
  if (actions.includes('reject')) {
    buttons.push(`<button type="button" class="btn danger sm" data-attention-action="reject"${disabled}>${esc(t('attention.deny'))}</button>`);
  }
  if (actions.includes('add_budget')) {
    buttons.push(`<button type="button" class="btn primary sm" data-attention-action="add_budget"${disabled}>${esc(attentionState.busy ? t('attention.processing') : t('attention.addBudgetResume'))}</button>`);
  }
  if (actions.includes('switch_resume') && item.runId) {
    buttons.push(`<button type="button" class="btn primary sm" data-attention-action="switch_resume"${disabled}>${esc(attentionState.busy ? t('attention.processing') : t('attention.switchResume'))}</button>`);
  }
  if (actions.includes('approve')) {
    buttons.push(`<button type="button" class="btn primary sm" data-attention-action="approve"${disabled}>${esc(attentionState.busy ? t('attention.processing') : t('attention.approve'))}</button>`);
  }
  return buttons.join('\n');
}

function renderAttentionDialog() {
  const item = attentionState.active;
  const dlg = $('#attention-dialog');
  if (!item) {
    if (dlg?.open) dlg.close();
    updateAttentionTitle();
    return;
  }
  const host = ensureAttentionDialog();
  const kind = normalizeBlockerKind(item.kind);
  host.dataset.kind = kind;
  host.dataset.blockerId = item.id || item.key;
  const icon = kind === 'approval' ? '⚑' : kind === 'stalled' ? '⏳' : '⚠';
  const titleText = `${icon} ${attentionTitleForItem(item)}`;
  const kindLabel = t(`attention.kind.${kind}`);
  const queueNote = attentionState.queue.length
    ? `<span class="attention-queue-note">${esc(t('attention.queueBadge', { count: attentionState.queue.length }))}</span>`
    : '<span></span>';
  const extraHint = kind === 'quota_exhausted'
    ? t('attention.quotaHint')
    : kind === 'stalled'
      ? t('attention.stalledHint')
      : kind === 'approval' && item.approvalSubKind === 'plan'
        ? t('attention.planApprovalHint')
        : kind === 'approval' && item.approvalSubKind === 'staffing'
          ? t('attention.staffingApprovalHint')
          : '';
  const detailText = item.detail || item.reason || '';
  host.innerHTML = `
    <header class="attention-head">
      <div class="attention-head-main">
        <h2>${esc(titleText)}</h2>
        <span class="attention-kind-pill">${esc(kindLabel)}</span>
      </div>
      <button type="button" class="btn ghost xs" data-attention-action="later" aria-label="${esc(t('btn.close'))}"${attentionState.busy ? ' disabled' : ''}>✕</button>
    </header>
    <div class="attention-body">
      <div class="attention-meta-grid">
        <span class="attention-meta-label">${esc(t('attention.project'))}</span>
        <strong>${esc(item.projectName)}</strong>
        ${item.memberName ? `<span class="attention-meta-label">${esc(t('attention.member'))}</span><span>${esc(item.memberName)}</span>` : ''}
        ${item.scope ? `<span class="attention-meta-label">${esc(t('attention.scope'))}</span><span>${esc(item.scope)}</span>` : ''}
        ${item.createdAt ? `<span class="attention-meta-label">${esc(t('attention.createdAt'))}</span><span>${esc(formatClock(item.createdAt))}</span>` : ''}
      </div>
      ${item.target ? `<div><div class="attention-meta-label" style="margin-bottom:4px">${esc(t('attention.target'))}</div><pre class="attention-code-box">${esc(item.target)}</pre></div>` : ''}
      ${detailText ? `<div><div class="attention-meta-label" style="margin-bottom:4px">${esc(t('attention.reason'))}</div><div class="attention-reason-box">${esc(formatRunIssueReason(detailText))}</div></div>` : ''}
      ${extraHint ? `<div class="attention-hint-box">${esc(extraHint)}</div>` : ''}
      ${kind === 'budget_exceeded' && item.hasPayg ? `<div class="attention-reason-box" style="font-weight:600">${esc(t('attention.paygWarning'))}</div>` : ''}
    </div>
    <footer class="attention-foot">
      ${queueNote}
      <div class="attention-foot-actions">${renderAttentionActions(item)}</div>
    </footer>
  `;
  if (!host.open) host.showModal();
  updateAttentionTitle();
}

function dismissAttentionItem(key) {
  if (key) closeDesktopNotification(key);
  if (key && attentionState.active?.key === key) {
    attentionState.active = attentionState.queue.shift() || null;
    renderAttentionDialog();
    return;
  }
  if (key) {
    const before = attentionState.queue.length;
    attentionState.queue = attentionState.queue.filter(q => q.key !== key);
    if (attentionState.queue.length !== before) renderAttentionDialog();
    return;
  }
  if (attentionState.active?.key) closeDesktopNotification(attentionState.active.key);
  attentionState.active = attentionState.queue.shift() || null;
  renderAttentionDialog();
}

function dismissAttentionPopup() {
  dismissAttentionItem(attentionState.active?.key);
}

async function resumeWithSwitchFallback(projectId, runId, runStatus) {
  if (runStatus === 'running') {
    try { await adapter.pauseRun(projectId, runId); } catch {}
  }
  try {
    await adapter.resumeRun(projectId, runId);
    return;
  } catch (err) {
    if (adapter.demo) throw err;
  }
  const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/resume`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ force: true }),
  });
  const payload = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(payload?.error || `HTTP ${res.status}`);
}

async function handleAttentionAction(rawAction) {
  const item = attentionState.active;
  if (!item) return;
  const action = rawAction === 'deny'
    ? 'reject'
    : rawAction === 'add-budget'
      ? 'add_budget'
      : String(rawAction || '');
  const itemKey = item.key;
  if (action === 'later') {
    dismissAttentionItem(itemKey);
    return;
  }
  if (action === 'locate') {
    const proj = adapter.getProject(item.projectId);
    const run = proj?.runs.find(r => r.id === item.runId) || proj?.runs[0] || null;
    dismissAttentionItem(itemKey);
    if (proj && run) jumpToRunIssue(proj, run);
    else if (proj) openProject(proj.id);
    return;
  }
  if (attentionState.pendingKeys.has(itemKey)) return;
  attentionState.pendingKeys.add(itemKey);
  renderAttentionDialog();
  try {
    let handledByBackend = false;
    if (!adapter.demo && !item._preview && item._fromBackend && item.id) {
      const res = await fetch(`/api/blockers/${encodeURIComponent(item.id)}/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action,
          ...(action === 'add_budget' ? { extraTokens: 500_000 } : {}),
        }),
      });
      if (res.ok) {
        handledByBackend = true;
      } else if (res.status !== 404) {
        const payload = await res.json().catch(() => ({}));
        throw new Error(payload?.error || `HTTP ${res.status}`);
      }
    }
    if (handledByBackend) {
      attentionState.resolvedKeys.add(itemKey);
      const msgKey = action === 'approve'
        ? 'attention.resolvedApproved'
        : action === 'reject'
          ? 'attention.resolvedDenied'
          : action === 'add_budget'
            ? 'attention.resumedBudget'
            : action === 'switch_resume'
              ? 'attention.resumedSwitch'
              : 'attention.stoppedRun';
      notify(t(msgKey));
      dismissAttentionItem(itemKey);
    } else if (action === 'approve') {
      if (item.approvalSubKind === 'plan' && item.runId) {
        await adapter.approvePlan(item.projectId, item.runId);
      } else if (item.approvalSubKind === 'staffing' && item.runId) {
        await adapter.decideStaffing(item.projectId, item.runId, true);
      } else if (item.approvalId) {
        await adapter.resolveApproval(item.projectId, item.approvalId, 'APPROVED_ONCE');
      } else if (item.runId) {
        await adapter.resumeRun(item.projectId, item.runId);
      }
      attentionState.resolvedKeys.add(itemKey);
      notify(t('attention.resolvedApproved'));
      dismissAttentionItem(itemKey);
    } else if (action === 'reject') {
      if (item.approvalSubKind === 'staffing' && item.runId) {
        await adapter.decideStaffing(item.projectId, item.runId, false);
      } else if (item.approvalSubKind === 'plan' && item.runId) {
        await adapter.stopRun(item.projectId, item.runId);
      } else if (item.approvalId) {
        await adapter.resolveApproval(item.projectId, item.approvalId, 'DENIED');
      } else if (item.runId) {
        await adapter.stopRun(item.projectId, item.runId);
      }
      attentionState.resolvedKeys.add(itemKey);
      notify(t('attention.resolvedDenied'));
      dismissAttentionItem(itemKey);
    } else if (action === 'add_budget' && item.runId) {
      await adapter.resumeRun(item.projectId, item.runId, 500_000);
      attentionState.resolvedKeys.add(itemKey);
      notify(t('attention.resumedBudget'));
      dismissAttentionItem(itemKey);
    } else if (action === 'switch_resume' && item.runId) {
      const proj = adapter.getProject(item.projectId);
      const run = proj?.runs.find(r => r.id === item.runId) || null;
      await resumeWithSwitchFallback(item.projectId, item.runId, run?.status);
      attentionState.resolvedKeys.add(itemKey);
      notify(t('attention.resumedSwitch'));
      dismissAttentionItem(itemKey);
    } else if (action === 'stop' && item.runId) {
      await adapter.stopRun(item.projectId, item.runId);
      attentionState.resolvedKeys.add(itemKey);
      notify(t('attention.stoppedRun'));
      dismissAttentionItem(itemKey);
    }
  } catch (err) {
    notify(err?.message || String(err));
  } finally {
    attentionState.pendingKeys.delete(itemKey);
    if (attentionState.active) renderAttentionDialog();
  }
}

function enqueueAttentionPopup(rawItem) {
  const item = normalizeBlockerItem(rawItem);
  if (item.resolvedAt) return;
  if (attentionState.active?.key === item.key) return;
  if (attentionState.queue.some(q => q.key === item.key)) return;
  const sameRunKind = existing => item.kind !== 'approval' && item.runId
    && existing && !existing._preview
    && existing.projectId === item.projectId && existing.runId === item.runId && existing.kind === item.kind;
  if (sameRunKind(attentionState.active) || attentionState.queue.some(sameRunKind)) return;
  if (!attentionState.active) {
    attentionState.active = item;
    renderAttentionDialog();
  } else {
    attentionState.queue.push(item);
    renderAttentionDialog();
  }
  fireDesktopNotification(item);
  playAttentionChime(item.kind);
}

function projectHasPaygAccount(proj) {
  if (!proj) return false;
  return (proj.members || []).some(m => {
    const acc = m.accountId ? adapter.getAccount(m.accountId) : null;
    return billingTypeOf(acc) === 'payg';
  });
}

function latestRunActivityMs(run) {
  let latest = Date.parse(run?.startedAt || '');
  if (!Number.isFinite(latest)) latest = 0;
  for (const row of run?.modelProgress || []) {
    latest = Math.max(latest, row.finishedAt ?? row.lastActivityAt ?? row.startedAt ?? 0);
  }
  for (const logs of Object.values(run?.memberLogs || {})) {
    if (!Array.isArray(logs)) continue;
    for (const entry of logs) {
      const ts = Date.parse(entry?.time || entry?.createdAt || '');
      if (Number.isFinite(ts) && ts > latest) latest = ts;
    }
  }
  return latest;
}

function collectCurrentBlockerItems(st, projects) {
  const blockers = [];
  const coveredRunKinds = new Set();
  const seenKeys = new Set();

  const pushBlocker = raw => {
    const item = normalizeBlockerItem(raw);
    if (item.resolvedAt) return;
    if (seenKeys.has(item.key)) return;
    const runKindKey = item.runId ? `${item.projectId}:${item.runId}:${item.kind}` : '';
    if (item.kind !== 'approval' && runKindKey && coveredRunKinds.has(runKindKey)) return;
    seenKeys.add(item.key);
    if (runKindKey) coveredRunKinds.add(runKindKey);
    blockers.push(item);
  };

  // 0. Server-pushed canonical blockers (st.blockers / project.blockers / run.blockers)
  for (const raw of st.blockers || []) {
    if (raw && !raw.resolvedAt) pushBlocker({ ...raw, _fromBackend: true });
  }
  for (const proj of projects) {
    for (const raw of proj.blockers || []) {
      if (raw && !raw.resolvedAt) pushBlocker({ ...raw, _fromBackend: true, projectId: raw.projectId || proj.id, projectName: raw.projectName || proj.name });
    }
    for (const run of proj.runs || []) {
      for (const raw of run.blockers || []) {
        if (raw && !raw.resolvedAt) {
          pushBlocker({ ...raw, _fromBackend: true, projectId: raw.projectId || proj.id, projectName: raw.projectName || proj.name, runId: raw.runId || run.id });
        }
      }
    }
  }

  // 1. Live pending approvals (tool/command, plan, staffing)
  for (const proj of projects) {
    const activeRunIds = new Set((proj.runs || []).filter(r => r.status === 'running' || r.status === 'paused').map(r => r.id));
    for (const appr of proj.approvals || []) {
      if (appr.status !== 'PENDING') continue;
      if (appr.run_id && activeRunIds.size && !activeRunIds.has(appr.run_id)) continue;
      pushBlocker({
        id: 'approval:op:' + appr.id,
        key: 'approval:op:' + appr.id,
        kind: 'approval',
        approvalId: appr.id,
        approvalSubKind: 'tool',
        projectId: proj.id,
        projectName: proj.name,
        runId: appr.run_id || proj.runs?.[0]?.id || null,
        memberName: appr.member_name || '',
        target: appr.target || appr.action || '',
        scope: appr.scope_description || '',
        detail: appr.reason || '',
        actions: ['approve', 'reject', 'stop'],
        createdAt: appr.created_at || appr.createdAt || null,
      });
    }
    const latest = proj.runs?.[0];
    if (latest?.status === 'paused' && latest.awaitingPlanApproval) {
      pushBlocker({
        id: `approval:plan:${latest.id}`,
        key: `approval:plan:${latest.id}`,
        kind: 'approval',
        approvalSubKind: 'plan',
        projectId: proj.id,
        projectName: proj.name,
        runId: latest.id,
        detail: latest.planPreview || t('attention.planApprovalHint'),
        actions: ['approve', 'reject', 'stop'],
        createdAt: latest.startedAt || null,
      });
    }
    if (latest?.status === 'paused' && latest.awaitingStaffingApproval) {
      pushBlocker({
        id: `approval:staffing:${latest.id}`,
        key: `approval:staffing:${latest.id}`,
        kind: 'approval',
        approvalSubKind: 'staffing',
        projectId: proj.id,
        projectName: proj.name,
        runId: latest.id,
        detail: t('attention.staffingApprovalHint'),
        actions: ['approve', 'reject', 'stop'],
        createdAt: latest.startedAt || null,
      });
    }
  }

  // 2. Alerts from global alert stream (budget_exceeded / quota_exhausted / stalled / error)
  for (const alert of st.alerts || []) {
    const proj = adapter.getProject(alert.projectId);
    if (!proj) continue;
    const run = proj.runs.find(r => r.id === alert.runId) || proj.runs[0];
    if (!run || !['paused', 'error'].includes(run.status)) continue;
    if (run.pauseKind === 'DEADLINE' || run.awaitingPlanApproval || run.awaitingStaffingApproval) continue;
    const reason = String(alert.reason || '');
    const kind = classifyIssueKind(reason, run, proj);
    const member = proj.members.find(m => m.id === alert.targetId);
    const key = alert.id
      ? `blocker:alert:${alert.projectId}:${alert.id}`
      : `blocker:${kind}:${alert.projectId}:${run.id}:${alert.time || ''}:${reason.slice(0, 80)}`;
    pushBlocker({
      id: key,
      key,
      kind,
      projectId: proj.id,
      projectName: proj.name,
      runId: run.id,
      memberName: member?.displayName || '',
      hasPayg: projectHasPaygAccount(proj),
      detail: reason,
      actions: defaultActionsForBlocker(kind),
      createdAt: alert.time || null,
    });
  }

  // 3. Per-project latest run issues & stalled watchdog detection
  const nowMs = Date.now();
  for (const proj of projects) {
    const latest = proj.runs?.[0];
    if (!latest) continue;
    if (['paused', 'error'].includes(latest.status)) {
      if (latest.pauseKind === 'DEADLINE' || latest.awaitingPlanApproval || latest.awaitingStaffingApproval) continue;
      const issue = getRunIssue(proj, latest);
      const reason = issue?.reason || '';
      if (!reason && !['BUDGET', 'QUOTA', 'STALLED'].includes(String(latest.pauseKind || '').toUpperCase())) continue;
      const kind = classifyIssueKind(reason, latest, proj);
      const member = issue?.targetId ? proj.members.find(m => m.id === issue.targetId) : null;
      const key = `blocker:issue:${proj.id}:${latest.id}:${kind}:${reason.slice(0, 80)}`;
      pushBlocker({
        id: key,
        key,
        kind,
        projectId: proj.id,
        projectName: proj.name,
        runId: latest.id,
        memberName: member?.displayName || issue?.label || '',
        hasPayg: projectHasPaygAccount(proj),
        detail: reason || attentionTitleForItem({ kind }),
        actions: defaultActionsForBlocker(kind),
        createdAt: latest.startedAt || null,
      });
    } else if (latest.status === 'running') {
      const hasPendingApproval = (proj.approvals || []).some(a => a.status === 'PENDING' && (!a.run_id || a.run_id === latest.id));
      if (hasPendingApproval) continue;
      const lastMs = latestRunActivityMs(latest);
      if (lastMs > 0 && nowMs - lastMs >= STALLED_THRESHOLD_MS) {
        const key = `blocker:stalled:${proj.id}:${latest.id}`;
        pushBlocker({
          id: key,
          key,
          kind: 'stalled',
          projectId: proj.id,
          projectName: proj.name,
          runId: latest.id,
          detail: t('attention.stalledHint'),
          actions: ['switch_resume', 'stop'],
          createdAt: new Date(lastMs).toISOString(),
        });
      }
    }
  }

  return blockers;
}

function markAttentionSeeded() {
  if (attentionState.seeded || adapter.demo) return;
  const st = adapter.getState();
  const currentBlockers = collectCurrentBlockerItems(st, st.projects || []);
  for (const item of currentBlockers) {
    if (item.kind === 'approval') continue;
    attentionState.seenKeys.add(item.key);
    attentionState.seenErrors.add(item.key);
  }
  attentionState.seeded = true;
}

function syncAttentionPopups() {
  if (adapter.demo) return;
  const st = adapter.getState();
  const projects = st.projects || [];
  const currentBlockers = collectCurrentBlockerItems(st, projects);
  const activeByKey = new Map(currentBlockers.map(item => [item.key, item]));

  // Clean up resolvedKeys once backend snapshot confirms they are gone
  for (const key of [...attentionState.resolvedKeys]) {
    if (!activeByKey.has(key)) attentionState.resolvedKeys.delete(key);
  }

  // Purge stale non-backend blockers from queue & active slot (SSE blocker_resolved/sync is authoritative for _fromBackend items)
  const prevQueueLen = attentionState.queue.length;
  attentionState.queue = attentionState.queue.filter(q => {
    if (q._preview || q._fromBackend) return true;
    const stillActive = activeByKey.has(q.key);
    if (!stillActive) closeDesktopNotification(q.key);
    return stillActive;
  });

  if (attentionState.active && !attentionState.active._preview) {
    const fresh = activeByKey.get(attentionState.active.key);
    if (!fresh) {
      if (!attentionState.active._fromBackend) {
        const wasExternallyResolved = !attentionState.busy && !attentionState.resolvedKeys.has(attentionState.active.key);
        dismissAttentionItem(attentionState.active.key);
        if (wasExternallyResolved) notify(t('attention.syncedResolved'));
      }
    } else {
      const changed = fresh.detail !== attentionState.active.detail
        || fresh.title !== attentionState.active.title
        || fresh.actions.join(',') !== (attentionState.active.actions || []).join(',');
      if (changed) {
        attentionState.active = { ...attentionState.active, ...fresh };
        renderAttentionDialog();
      } else if (attentionState.queue.length !== prevQueueLen) {
        renderAttentionDialog();
      }
    }
  } else if (attentionState.queue.length !== prevQueueLen && attentionState.active) {
    renderAttentionDialog();
  }

  // Enqueue newly observed active blockers (approvals always trigger immediately; non-approval blockers wait for markAttentionSeeded after adapter.init)
  for (const item of currentBlockers) {
    if (attentionState.resolvedKeys.has(item.key)) continue;
    if (item.kind === 'approval') {
      const dedupeKey = item.approvalId || item.key;
      if (attentionState.seenApprovals.has(dedupeKey)) continue;
      attentionState.seenApprovals.add(dedupeKey);
      attentionState.seenKeys.add(item.key);
      enqueueAttentionPopup(item);
    } else if (attentionState.seeded) {
      if (attentionState.seenKeys.has(item.key)) continue;
      attentionState.seenKeys.add(item.key);
      attentionState.seenErrors.add(item.key);
      const createdMs = item.createdAt ? Date.parse(item.createdAt) : NaN;
      if (item.kind !== 'stalled' && Number.isFinite(createdMs) && createdMs < attentionState.bootTimeMs - 5_000) continue;
      enqueueAttentionPopup(item);
    }
  }
}

document.addEventListener('pointerdown', () => {
  requestDesktopNotificationPermission();
  unlockAttentionAudio();
}, { once: true, passive: true });
document.addEventListener('keydown', () => {
  requestDesktopNotificationPermission();
  unlockAttentionAudio();
}, { once: true, passive: true });
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) syncAttentionPopups();
});
window.addEventListener('focus', () => {
  syncAttentionPopups();
});
window.__meshAttention = {
  state: () => ({
    seeded: attentionState.seeded,
    active: attentionState.active,
    queueLength: attentionState.queue.length,
    seenApprovals: attentionState.seenApprovals.size,
    seenErrors: attentionState.seenErrors.size,
    seenKeys: attentionState.seenKeys.size,
  }),
  triggerPreview: item => enqueueAttentionPopup({ ...(item || {}), _preview: true }),
  dismiss: key => dismissAttentionItem(key || attentionState.active?.key),
  normalizeBlocker: raw => normalizeBlockerItem(raw),
  collectBlockers: () => collectCurrentBlockerItems(adapter.getState(), adapter.getState().projects || []),
  syncNow: () => syncAttentionPopups(),
};

startMeshSplashMotion();
$('#mesh-splash')?.addEventListener('click', () => hideMeshSplash(true));
window.__meshSplash = { show: showMeshSplash, hide: hideMeshSplash };
window.__meshOpenWizard = () => { openWizard(); };
window.__meshGoHome = () => { openHome(); };

function startDesktopBlockerStream() {
  if (adapter.demo || typeof window.EventSource !== 'function') return;
  if (attentionState.sse) {
    try { attentionState.sse.close(); } catch {}
    attentionState.sse = null;
  }
  try {
    const es = new EventSource('/api/events/stream');
    attentionState.sse = es;

    const handleIncomingBlocker = raw => {
      if (!raw || raw.resolvedAt) return;
      const item = normalizeBlockerItem({ ...raw, _fromBackend: true });
      if (attentionState.resolvedKeys.has(item.key)) return;
      if (item.kind === 'approval') {
        const dedupeKey = item.approvalId || item.key;
        if (attentionState.seenApprovals.has(dedupeKey)) return;
        attentionState.seenApprovals.add(dedupeKey);
        attentionState.seenKeys.add(item.key);
        enqueueAttentionPopup(item);
      } else if (attentionState.seeded) {
        if (attentionState.seenKeys.has(item.key)) return;
        attentionState.seenKeys.add(item.key);
        attentionState.seenErrors.add(item.key);
        const createdMs = item.createdAt ? Date.parse(item.createdAt) : NaN;
        if (item.kind !== 'stalled' && Number.isFinite(createdMs) && createdMs < attentionState.bootTimeMs - 5_000) return;
        enqueueAttentionPopup(item);
      }
    };

    const handleResolvedBlocker = raw => {
      const id = raw?.id ? String(raw.id) : (raw?.key ? String(raw.key) : '');
      if (!id) return;
      closeDesktopNotification(id);
      const wasActive = attentionState.active?.key === id || attentionState.active?.id === id;
      const wasQueued = attentionState.queue.some(q => q.key === id || q.id === id);
      if (wasActive || wasQueued) {
        const external = !attentionState.pendingKeys.has(id) && !attentionState.resolvedKeys.has(id);
        dismissAttentionItem(id);
        if (wasActive && external) notify(t('attention.syncedResolved'));
      }
    };

    let initialSyncSeeded = false;
    es.addEventListener('sync', ev => {
      let data = null;
      try { data = JSON.parse(ev.data); } catch { return; }
      for (const r of data?.resolved || []) handleResolvedBlocker(r);
      if (!initialSyncSeeded) {
        initialSyncSeeded = true;
        for (const raw of data?.blockers || []) {
          if (!raw || raw.resolvedAt) continue;
          const item = normalizeBlockerItem({ ...raw, _fromBackend: true });
          if (item.kind === 'approval') {
            handleIncomingBlocker(raw);
          } else {
            attentionState.seenKeys.add(item.key);
            attentionState.seenErrors.add(item.key);
          }
        }
        return;
      }
      for (const b of data?.blockers || []) handleIncomingBlocker(b);
    });

    es.addEventListener('blocker', ev => {
      let data = null;
      try { data = JSON.parse(ev.data); } catch { return; }
      handleIncomingBlocker(data?.blocker || data);
    });

    es.addEventListener('blocker_resolved', ev => {
      let data = null;
      try { data = JSON.parse(ev.data); } catch { return; }
      handleResolvedBlocker(data?.blocker || data);
    });

    es.addEventListener('state_changed', () => {
      syncAttentionPopups();
    });

    window.addEventListener('beforeunload', () => {
      try { es.close(); } catch {}
    }, { once: true });
  } catch {
    // Graceful fallback to existing polling
  }
}

render();
void faultReports?.checkStartup();
if (!adapter.demo && updateState.watchedId) void refreshSelfUpdate();
void adapter.init().then(async () => {
  markAttentionSeeded();
  startDesktopBlockerStream();
  if (!adapter.demo) {
    const refreshGmailUnread = async () => {
      try {
        const response = await fetch('/api/gmail-inbox/unread');
        if (!response.ok) return;
        gmailUnread = Number((await response.json()).unread) || 0;
        const badge = document.getElementById('homeGmailUnread');
        if (badge) {
          badge.hidden = !gmailUnread;
          badge.textContent = gmailUnread ? String(gmailUnread) : '';
        }
      } catch {}
    };
    void refreshGmailUnread();
    setInterval(refreshGmailUnread, 15_000);
    void refreshReminders();
    setInterval(refreshReminders, 15_000);
    try {
      const healthRes = await fetch('/api/health');
      if (healthRes.ok) {
        const health = await healthRes.json();
        if (typeof health?.version === 'string' && health.version.trim()) {
          RELEASE_VERSION = health.version.trim();
          render();
        }
      }
    } catch {}
  }
  const params = new URLSearchParams(location.search);
  if (params.get('view') === 'project' && ui.view === 'home') {
    const project = adapter.getProject(params.get('project'));
    if (project) openProject(project.id);
    return;
  }
  if (params.get('view') !== 'issue' || ui.view !== 'home') return;
  const project = adapter.getProject(params.get('project'));
  const run = project?.runs.find(item => item.id === params.get('run'));
  if (project && run) {
    if (getRunIssue(project, run)) jumpToRunIssue(project, run);
    else openProject(project.id, { runId: run.id, tab: 'output' });
  }
}).catch(error => notify(error.message)).finally(() => {
  hideMeshSplash(false);
});

document.addEventListener('click', event => {
  const image = event.target.closest?.('#mesh-browser-image');
  if (!image || $('#mesh-browser-panel')?.dataset.mode !== 'manual') return;
  const rect = image.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const x = (event.clientX - rect.left) * Number(image.dataset.width) / rect.width;
  const y = (event.clientY - rect.top) * Number(image.dataset.height) / rect.height;
  void browserControl({ action: 'input', type: 'click', x, y }).catch(error => notify(error.message));
});

setInterval(updateDeadlineCountdowns, 1000);
setInterval(updateReminderCountdowns, 1000);
