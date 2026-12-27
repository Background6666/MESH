export const MOBILE_VERSION = 'v1.6.10';

const LIVE_BUDGET_STOPS = [
  { value: 50_000, label: '50K' },
  { value: 100_000, label: '100K' },
  { value: 200_000, label: '200K' },
  { value: 350_000, label: '350K' },
  { value: 500_000, label: '500K' },
  { value: 1_000_000, label: '1M' },
  { value: 2_000_000, label: '2M' },
  { value: 5_000_000, label: '5M' },
  { value: null, label: '无上限 ∞' },
];

const DISPATCH_BUDGET_STOPS = [
  { tier: undefined, customTokenBudget: 0, label: '不限总量' },
  { tier: 'lean', customTokenBudget: 150_000, label: '精简 · 150K' },
  { tier: 'standard', customTokenBudget: 500_000, label: '标准 · 500K' },
  { tier: 'deep', customTokenBudget: 1_500_000, label: '深度 · 1.5M' },
  { tier: 'deep', customTokenBudget: 3_000_000, label: '深度 · 3M' },
  { tier: 'deep', customTokenBudget: 5_000_000, label: '深度 · 5M' },
];

const PERMISSION_LABELS = {
  read_only: '只读',
  research: '调研',
  workspace: '工作区',
  full_access: '完全权限',
  custom: '自定义',
};

const PERMISSION_DESCRIPTIONS = {
  read_only: '只读分析与规划，禁止改写文件或执行写命令',
  research: '只读 + 公开资料检索，不改动本地工作区',
  workspace: '允许在项目隔离工作区读写文件并运行测试',
  full_access: '完全工作区权限（含必要构建/联网与原生工具）',
  custom: '按桌面端自定义安全策略执行',
};

const ROLE_LABELS = {
  GENERAL_LEADER: '总负责人',
  LEADER: '负责人',
  PARTICIPANT: '执行成员',
  REVIEWER: '审查人',
};

const BLOCKER_KIND_META = {
  approval: { badge: '需审批', pillCls: 'pill-amber', defaultActions: ['approve', 'reject', 'stop'] },
  error: { badge: '任务报错', pillCls: 'pill-red', defaultActions: ['switch_resume', 'stop'] },
  quota_exhausted: { badge: '额度不足', pillCls: 'pill-red', defaultActions: ['switch_resume', 'stop'] },
  budget_exceeded: { badge: '预算超限', pillCls: 'pill-amber', defaultActions: ['add_budget', 'stop'] },
  stalled: { badge: '运行卡住', pillCls: 'pill-blue', defaultActions: ['switch_resume', 'stop'] },
};

const BLOCKER_ACTION_META = {
  approve: { label: '批准并继续', cls: 'btn-primary' },
  reject: { label: '拒绝该操作', cls: 'btn-danger' },
  add_budget: { label: '加预算并续跑', cls: 'btn-primary' },
  switch_resume: { label: '切换 / 重试续跑', cls: 'btn-primary' },
  stop: { label: '停止当前任务', cls: 'btn-danger' },
};

const STALL_THRESHOLD_MS = 5 * 60 * 1000;

const RUN_STATE_META = {
  RUNNING: { label: '运行中', cls: 'pill-blue' },
  PAUSED: { label: '已暂停', cls: 'pill-amber' },
  COMPLETED: { label: '已完成', cls: 'pill-green' },
  APPROVED: { label: '已通过', cls: 'pill-green' },
  REJECTED: { label: '审查未通过', cls: 'pill-red' },
  STOPPED: { label: '已停止', cls: 'pill-muted' },
  INTERRUPTED: { label: '已中断', cls: 'pill-amber' },
  FAILED: { label: '运行失败', cls: 'pill-red' },
};

const STAGE_LABELS = {
  plan: '规划',
  decompose: '拆解',
  execute: '执行',
  exchange: '协作',
  summary: '汇总',
  review: '审查',
};

const STAGE_STATE_LABELS = {
  completed: '已完成',
  running: '进行中',
  pending: '待执行',
  skipped: '已跳过',
};

const WEEKDAY_LABELS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

const PROVIDER_LABELS = {
  codex: 'Codex',
  'claude-code': 'Claude Code',
  antigravity: 'Antigravity',
  'openai-api': 'OpenAI API',
  'anthropic-api': 'Anthropic API',
  'gemini-api': 'Gemini API',
  'deepseek-api': 'DeepSeek API',
  ollama: 'Ollama 本地',
  mock: '内置模拟',
};

const BILLING_LABELS = {
  subscription: '订阅额度',
  payg: '按量 API',
  local: '本地',
};

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const state = {
  steerDrafts: new Map(),
  sendingSteers: new Set(),
  auth: 'boot', // 'boot' | 'unauthenticated' | 'authenticated'
  version: MOBILE_VERSION,
  local: false,
  session: null,
  csrfToken: null,
  sse: null,
  activeTab: 'projects',
  projects: [],
  activeProjectId: loadStringPref('mesh_mobile_active_project', null),
  snapshots: new Map(), // projectId -> snapshot
  checkpoints: new Map(), // runId -> checkpoint
  schedules: new Map(), // projectId -> ScheduleRecord[]
  reminders: [], // shared with the desktop: { id, title, dueAt, due }
  reminderOffset: 0, // server clock minus this phone's clock
  accounts: [],
  accountsLoaded: false,
  refreshing: false,
  pendingTabRender: false,
  bgPollIndex: 0,
  budgetSliderDraft: null, // { runId, stopIndex }
  reworkFeedback: '',
  planFeedback: '',
  dispatch: {
    prompt: '',
    rawPrompt: '',
    briefConverted: false,
    briefQuestions: [],
    draftingBrief: false,
    draftBriefSeq: 0,
    budgetStopIndex: 0,
    permissionLevel: 'workspace',
    maxReworkRounds: '2',
    deadlineMinutes: '',
    requirePlanApproval: false,
    submitting: false,
  },
  alerts: {
    soundEnabled: loadBoolPref('mesh_mobile_sound', true),
    vibrateEnabled: loadBoolPref('mesh_mobile_vibrate', true),
    userInteracted: false,
    audioUnlocked: false,
    audioCtx: null,
    active: new Map(), // blockerId -> Blocker
    dismissed: new Set(), // blockerId dismissed via "稍后处理"
    resolved: new Map(), // blockerId -> resolvedAt ISO
    alerted: new Set(), // blockerId already sounded/vibrated/notified
    currentModalId: null,
    busy: false,
  },
  pollTick: 0,
  pollTimer: null,
  toastTimer: null,
};

function loadBoolPref(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (raw === '0' || raw === 'false') return false;
    if (raw === '1' || raw === 'true') return true;
  } catch {
    // Ignore storage quota/privacy mode errors
  }
  return fallback;
}

function saveBoolPref(key, value) {
  try {
    localStorage.setItem(key, value ? '1' : '0');
  } catch {
    // Ignore storage errors
  }
}

function loadStringPref(key, fallback = null) {
  try {
    const raw = localStorage.getItem(key);
    if (raw && raw.trim()) return raw.trim();
  } catch {
    // Ignore storage errors
  }
  return fallback;
}

function saveStringPref(key, value) {
  try {
    if (value) localStorage.setItem(key, String(value));
    else localStorage.removeItem(key);
  } catch {
    // Ignore storage errors
  }
}

function setActiveProjectId(projectId, syncRemote = false) {
  const nextId = projectId || null;
  const changed = nextId !== state.activeProjectId;
  state.activeProjectId = nextId;
  saveStringPref('mesh_mobile_active_project', state.activeProjectId);
  if (changed) {
    state.dispatch.draftBriefSeq += 1;
    state.dispatch.draftingBrief = false;
    if (state.dispatch.briefConverted) {
      state.dispatch.prompt = state.dispatch.rawPrompt || '';
    }
    state.dispatch.briefConverted = false;
    state.dispatch.briefQuestions = [];
  }
  if (!window.meshMobileLink && syncRemote && nextId && changed && state.auth === 'authenticated') {
    void apiFetch(`/api/mobile/projects/${encodeURIComponent(nextId)}/select`, {
      method: 'POST',
      body: {},
    }).catch(() => {});
  }
}

function isEditingInTab() {
  const container = $('#tab-content');
  const active = document.activeElement;
  if (!container || !active || !container.contains(active)) return false;
  const tag = active.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

async function hydrateVersion() {
  try {
    const health = await apiFetch('/api/health', { allow401: true });
    if (typeof health?.version === 'string' && health.version.trim()) {
      state.version = health.version.trim();
      const pairVer = $('#pair-version');
      if (pairVer) pairVer.textContent = state.version;
    }
  } catch {
    // Fallback to MOBILE_VERSION
  }
}

function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function detectDeviceName() {
  const ua = navigator.userAgent || '';
  if (/iPhone/i.test(ua)) return 'iPhone Safari';
  if (/iPad/i.test(ua)) return 'iPad Safari';
  if (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1) return 'iPad Safari';
  if (/Android/i.test(ua)) return 'Android 手机';
  return '移动浏览器';
}

function isStandaloneMode() {
  return window.navigator.standalone === true
    || window.matchMedia?.('(display-mode: standalone)')?.matches === true;
}

function formatTime(iso) {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso);
  const pad = n => String(n).padStart(2, '0');
  const now = new Date();
  const sameDay = date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate();
  const hm = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  return sameDay ? `今天 ${hm}` : `${date.getMonth() + 1}/${date.getDate()} ${hm}`;
}

function formatClockCountdown(diffMs) {
  const seconds = Math.max(0, Math.ceil(diffMs / 1000));
  const pad = n => String(n).padStart(2, '0');
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return hours ? `${hours}:${pad(minutes)}:${pad(seconds % 60)}` : `${pad(minutes)}:${pad(seconds % 60)}`;
}

function deadlineCountdownText(time, targetMs, nowMs) {
  return targetMs > nowMs
    ? `闹钟截止：${time}（剩余 ${formatClockCountdown(targetMs - nowMs)}）`
    : `闹钟截止：${time}（已到截止时间）`;
}

// Running runs get a second-level countdown that ticks every second (targetMs set). Paused or finished runs only
// show the deadline itself: nothing is counting down while the run is not executing.
function describeRunDeadline(iso, runState, nowMs = Date.now()) {
  if (!iso) return null;
  const targetMs = new Date(iso).getTime();
  if (!Number.isFinite(targetMs)) return null;
  const time = formatTime(iso);
  if (runState !== 'RUNNING') return { text: `闹钟截止：${time}`, targetMs: null, time };
  return { text: deadlineCountdownText(time, targetMs, nowMs), targetMs: targetMs > nowMs ? targetMs : null, time };
}

function tickDeadlineCountdowns(nowMs = Date.now()) {
  for (const el of document.querySelectorAll('[data-deadline-countdown]')) {
    const targetMs = Number(el.dataset.deadlineCountdown);
    if (Number.isFinite(targetMs)) el.textContent = deadlineCountdownText(el.dataset.deadlineTime || '', targetMs, nowMs);
  }
}

function formatTokens(n) {
  if (n == null || !Number.isFinite(Number(n))) return '无上限 ∞';
  const v = Number(n);
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(v % 1_000_000 === 0 ? 0 : 1)}M`;
  if (v >= 1_000) return `${Math.round(v / 1_000)}K`;
  return String(v);
}

function showToast(message, isError = false) {
  const el = $('#toast');
  if (!el) return;
  clearTimeout(state.toastTimer);
  el.textContent = message;
  el.classList.toggle('error', Boolean(isError));
  el.hidden = false;
  state.toastTimer = setTimeout(() => {
    el.hidden = true;
  }, 2600);
}

function openSheet(title, bodyHtml, onBind) {
  const backdrop = $('#sheet-backdrop');
  $('#sheet-title').textContent = title;
  const body = $('#sheet-body');
  body.innerHTML = bodyHtml;
  backdrop.hidden = false;
  if (typeof onBind === 'function') onBind(body);
}

function closeSheet() {
  const backdrop = $('#sheet-backdrop');
  if (backdrop) backdrop.hidden = true;
  const body = $('#sheet-body');
  if (body) body.innerHTML = '';
}

function openConfirmSheet({ title, message, confirmLabel = '确认', danger = false, onConfirm }) {
  openSheet(
    title,
    `
      <p class="card-body-text">${esc(message)}</p>
      <div class="btn-grid-2">
        <button id="confirm-cancel-btn" class="btn-ghost" type="button">取消</button>
        <button id="confirm-ok-btn" class="${danger ? 'btn-danger' : 'btn-primary'}" type="button">${esc(confirmLabel)}</button>
      </div>
    `,
    root => {
      $('#confirm-cancel-btn', root)?.addEventListener('click', closeSheet);
      $('#confirm-ok-btn', root)?.addEventListener('click', async () => {
        const btn = $('#confirm-ok-btn', root);
        if (btn) btn.disabled = true;
        closeSheet();
        await onConfirm();
      });
    },
  );
}

function clearDeviceState() {
  stopPolling();
  stopBlockerStream();
  closeSheet();
  closeBlockerModal();
  state.local = false;
  state.session = null;
  state.csrfToken = null;
  state.projects = [];
  state.activeProjectId = null;
  state.snapshots.clear();
  state.checkpoints.clear();
  state.schedules.clear();
  state.accounts = [];
  state.accountsLoaded = false;
  state.budgetSliderDraft = null;
  state.reworkFeedback = '';
  state.planFeedback = '';
  state.dispatch.prompt = '';
  state.dispatch.rawPrompt = '';
  state.dispatch.briefConverted = false;
  state.dispatch.briefQuestions = [];
  state.dispatch.draftingBrief = false;
  state.dispatch.draftBriefSeq += 1;
  state.alerts.active.clear();
  state.alerts.dismissed.clear();
  state.alerts.resolved.clear();
  state.alerts.alerted.clear();
  state.alerts.currentModalId = null;
  state.alerts.busy = false;
  state.pendingTabRender = false;
  updateAlertBellUi();
}

function showPairScreen(notice = '', isInfo = false) {
  state.auth = 'unauthenticated';
  $('#boot-screen').hidden = true;
  $('#app-shell').hidden = true;
  $('#pair-screen').hidden = false;
  $('#pair-version').textContent = state.version || MOBILE_VERSION;

  const noticeEl = $('#pair-notice');
  if (notice) {
    noticeEl.textContent = notice;
    noticeEl.classList.toggle('info', isInfo);
    noticeEl.hidden = false;
  } else {
    noticeEl.hidden = true;
    noticeEl.textContent = '';
  }

  const tipEl = $('#pair-pwa-tip');
  if (tipEl) tipEl.hidden = isStandaloneMode();

  const deviceInput = $('#pair-device');
  if (deviceInput && !deviceInput.value) {
    deviceInput.value = detectDeviceName();
  }
  const codeInput = $('#pair-code');
  if (codeInput) {
    codeInput.value = '';
    $('#pair-submit').disabled = true;
  }
}

function handleUnauthorized(reason) {
  if (state.auth === 'unauthenticated') return;
  clearDeviceState();
  showPairScreen(reason || '设备会话已失效、被撤销或局域网共享已关闭，请重新配对。');
}

async function apiFetch(path, options = {}) {
  const { method = 'GET', body, allow401 = false } = options;
  const headers = {};
  const upperMethod = String(method || 'GET').toUpperCase();
  if (state.csrfToken && !['GET', 'HEAD', 'OPTIONS'].includes(upperMethod)) {
    headers['X-Mesh-CSRF'] = state.csrfToken;
  }
  let payload;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const transport = window.meshMobileLink?.fetch ?? fetch;
  const res = await transport(path, {
    method,
    headers,
    body: payload,
    credentials: 'same-origin',
    cache: 'no-store',
  });

  let data = null;
  const contentType = res.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    try {
      data = await res.json();
    } catch {
      data = null;
    }
  }

  if (res.status === 401) {
    if (!allow401) {
      handleUnauthorized(data?.error || '连接已失效，请重新输入 6 位配对码。');
    }
    const err = new Error(data?.error || '未认证或会话已失效。');
    err.status = 401;
    err.code = data?.code || 'UNAUTHORIZED';
    throw err;
  }

  if (!res.ok) {
    const err = new Error(data?.error || `请求失败（HTTP ${res.status}）`);
    err.status = res.status;
    err.code = data?.code || 'HTTP_ERROR';
    throw err;
  }

  return data;
}

function normalizeMeResponse(data) {
  if (!data || typeof data !== 'object') {
    return { authenticated: false, local: false, session: null, csrfToken: null, selectedProjectId: null };
  }
  const authenticated = data.authenticated !== false && data.ok !== false;
  const local = Boolean(data.local ?? data.isLocal ?? data.loopback);
  const rawSession = data.session && typeof data.session === 'object' ? data.session : data;
  const sessionId = rawSession.id ?? rawSession.sessionId ?? null;
  const csrfToken = typeof data.csrfToken === 'string' && data.csrfToken.trim()
    ? data.csrfToken.trim()
    : (typeof rawSession.csrfToken === 'string' && rawSession.csrfToken.trim() ? rawSession.csrfToken.trim() : null);
  const selectedProjectId = typeof data.selectedProjectId === 'string' && data.selectedProjectId.trim()
    ? data.selectedProjectId.trim()
    : (typeof rawSession.selectedProjectId === 'string' && rawSession.selectedProjectId.trim() ? rawSession.selectedProjectId.trim() : null);
  const session = sessionId || rawSession.deviceName
    ? {
      id: sessionId,
      deviceName: rawSession.deviceName || (local ? '本机桌面预览' : detectDeviceName()),
      createdAt: rawSession.createdAt ?? rawSession.created_at ?? null,
      lastSeenAt: rawSession.lastSeenAt ?? rawSession.last_seen_at ?? null,
    }
    : null;
  return { authenticated, local, session, csrfToken, selectedProjectId };
}

async function checkSession() {
  try {
    const raw = await apiFetch('/api/mobile/me', { allow401: true });
    const me = normalizeMeResponse(raw);
    if (!me.authenticated) {
      clearDeviceState();
      showPairScreen();
      return false;
    }
    state.local = me.local;
    state.session = me.session;
    if (me.csrfToken) state.csrfToken = me.csrfToken;
    if (me.selectedProjectId) setActiveProjectId(me.selectedProjectId, false);
    return true;
  } catch (err) {
    if (err.status === 401) {
      clearDeviceState();
      showPairScreen();
      return false;
    }
    // If desktop hasn't mounted /api/mobile/me yet on localhost, gracefully surface error
    clearDeviceState();
    showPairScreen(err.message || '无法连接电脑端 MESH · 脉思，请确认服务已启动。');
    return false;
  }
}

async function loadProjects() {
  const data = await apiFetch('/api/state');
  state.projects = Array.isArray(data?.projects) ? data.projects : [];
  if (!state.activeProjectId || !state.projects.some(p => p.id === state.activeProjectId)) {
    const saved = loadStringPref('mesh_mobile_active_project', null);
    const matched = saved && state.projects.some(p => p.id === saved) ? saved : (state.projects[0]?.id ?? null);
    setActiveProjectId(matched);
  }
  updateTopBar();
}

async function loadProjectSnapshot(projectId) {
  if (!projectId) return null;
  const previous = state.snapshots.get(projectId);
  const seen = window.meshMobileLink ? previous?.events?.at(-1)?.id : undefined;
  const query = seen ? '?afterEventId=' + seen : '';
  const endpoint = `/api/projects/${encodeURIComponent(projectId)}`;
  let snap = await apiFetch(endpoint + query);
  if (seen && Array.isArray(snap?.events)) {
    let events = [...previous.events, ...snap.events];
    for (let page = 0; page < 3 && snap.hasMoreEvents; page++) {
      const cursor = snap.events.at(-1)?.id;
      if (!cursor) break;
      snap = await apiFetch(endpoint + '?afterEventId=' + cursor);
      events.push(...snap.events);
    }
    snap.events = events.slice(-300);
  }
  state.snapshots.set(projectId, snap);
  if (Array.isArray(snap?.schedules)) {
    state.schedules.set(projectId, snap.schedules);
  }
  const latestRun = snap?.runs?.[0];
  if (latestRun?.id) {
    try {
      const cp = await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(latestRun.id)}/checkpoint`);
      state.checkpoints.set(latestRun.id, cp);
      if (state.checkpoints.size > 20) {
        const oldestKey = state.checkpoints.keys().next().value;
        if (oldestKey !== undefined) state.checkpoints.delete(oldestKey);
      }
    } catch {
      // Checkpoint may not exist yet for very old runs
    }
  }
  syncBlockersForProject(projectId, snap);
  updateProgressBadge();
  return snap;
}

async function loadSchedules(projectId) {
  if (!projectId) return [];
  const list = await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/schedules`);
  const arr = Array.isArray(list) ? list : [];
  state.schedules.set(projectId, arr);
  return arr;
}

async function loadAccounts() {
  const list = await apiFetch('/api/accounts?quota=1');
  state.accounts = Array.isArray(list) ? list : [];
  state.accountsLoaded = true;
  return state.accounts;
}

let refreshInFlight = false;
async function refreshActiveTab(silent = false) {
  if (state.auth !== 'authenticated' || refreshInFlight) return;
  refreshInFlight = true;
  if (!silent) {
    state.refreshing = true;
    $('#refresh-btn')?.classList.add('spinning');
  }
  try {
    await loadProjects();
    // Due reminders pop up on whichever tab is open.
    if (state.activeTab !== 'schedules') await loadReminders().catch(() => {});
    const pid = state.activeProjectId;
    if (state.activeTab === 'projects' || state.activeTab === 'progress') {
      if (pid) await loadProjectSnapshot(pid);
      if (state.activeTab === 'projects' && state.projects.length > 1) {
        const others = state.projects.filter(p => p.id !== pid && !state.snapshots.has(p.id)).slice(0, 3);
        if (others.length) {
          await Promise.all(others.map(p => loadProjectSnapshot(p.id).catch(() => null)));
        }
      }
    } else if (state.activeTab === 'schedules') {
      await loadReminders();
      if (pid) await loadSchedules(pid);
    } else if (state.activeTab === 'quota') {
      const [meRaw] = await Promise.all([
        apiFetch('/api/mobile/me'),
        loadAccounts(),
      ]);
      const me = normalizeMeResponse(meRaw);
      state.local = me.local;
      state.session = me.session;
    } else if (state.activeTab === 'dispatch' && pid && !state.snapshots.has(pid)) {
      await loadProjectSnapshot(pid);
    }
    updateTopBar();
    renderCurrentTab();
  } catch (err) {
    if (err.status !== 401 && !silent) {
      showToast(err.message || '刷新失败，请稍后重试。', true);
    }
  } finally {
    refreshInFlight = false;
    if (!silent) {
      state.refreshing = false;
      $('#refresh-btn')?.classList.remove('spinning');
    }
  }
}

function startPolling() {
  stopPolling();
  state.pollTick = 0;
  state.pollTimer = setInterval(() => {
    if (state.auth !== 'authenticated' || document.visibilityState !== 'visible') return;
    state.pollTick += 1;
    const pid = state.activeProjectId;
    if (!pid) return;
    const snap = state.snapshots.get(pid);
    const latestState = snap?.runs?.[0]?.state;
    const hasPendingApproval = (snap?.approvals || []).some(a => a.status === 'PENDING');
    const hasActiveBlocker = state.alerts.active.size > 0;
    const shouldPoll = latestState === 'RUNNING'
      || latestState === 'PAUSED'
      || hasPendingApproval
      || hasActiveBlocker
      || (state.pollTick % 3 === 0);
    if (shouldPoll) {
      void loadProjectSnapshot(pid).then(() => {
        if (state.auth === 'authenticated' && (state.activeTab === 'progress' || state.activeTab === 'projects')) {
          if (isEditingInTab()) state.pendingTabRender = true;
          else renderCurrentTab();
        }
      }).catch(() => {});
    }
    if (state.pollTick % 3 === 0 && state.projects.length > 1) {
      const others = state.projects.filter(p => p.id !== pid);
      if (others.length) {
        const bgProject = others[state.bgPollIndex % others.length];
        state.bgPollIndex += 1;
        if (bgProject?.id) {
          void loadProjectSnapshot(bgProject.id).then(() => {
            if (state.auth === 'authenticated' && state.activeTab === 'projects' && !isEditingInTab()) {
              renderCurrentTab();
            }
          }).catch(() => {});
        }
      }
    }
  }, 3500);
}

function stopPolling() {
  if (state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
}

function stopBlockerStream() {
  if (state.sse) {
    try { state.sse.close(); } catch {}
    state.sse = null;
  }
}

function applyStreamBlocker(rawBlocker, notify = true) {
  const b = normalizeBlocker(rawBlocker, rawBlocker?.projectId ?? state.activeProjectId);
  if (!b) return;
  b.meta = { ...(b.meta || {}), _fromBackend: true };
  if (b.resolvedAt) {
    state.alerts.active.delete(b.id);
    state.alerts.dismissed.delete(b.id);
    state.alerts.resolved.set(b.id, b.resolvedAt);
    return;
  }
  if (state.alerts.resolved.has(b.id)) return;
  state.alerts.active.set(b.id, b);
  if (notify && !state.alerts.alerted.has(b.id) && !state.alerts.dismissed.has(b.id)) {
    state.alerts.alerted.add(b.id);
    playBlockerTone(b.kind);
    triggerBlockerVibration(b.kind);
    sendBrowserNotification(b);
  }
}

function startBlockerStream() {
  stopBlockerStream();
  if (state.auth !== 'authenticated' || window.meshMobileLink || typeof window.EventSource !== 'function') return;
  try {
    const es = new EventSource('/api/mobile/stream');
    state.sse = es;

    es.addEventListener('sync', ev => {
      let data = null;
      try { data = JSON.parse(ev.data); } catch { return; }
      const incoming = Array.isArray(data?.blockers) ? data.blockers : [];
      const resolved = Array.isArray(data?.resolved) ? data.resolved : [];
      const incomingIds = new Set();
      let closedCurrent = false;

      for (const r of resolved) {
        const id = r?.id ? String(r.id) : '';
        if (!id) continue;
        state.alerts.resolved.set(id, r.resolvedAt || new Date().toISOString());
        state.alerts.active.delete(id);
        if (state.alerts.currentModalId === id) closedCurrent = true;
      }
      for (const item of incoming) {
        const id = item?.id ? String(item.id) : '';
        if (id) incomingIds.add(id);
        applyStreamBlocker(item, true);
      }
      for (const [id, existing] of Array.from(state.alerts.active.entries())) {
        if (existing.meta?.preview || !existing.meta?._fromBackend) continue;
        if (!incomingIds.has(id)) {
          state.alerts.active.delete(id);
          state.alerts.resolved.set(id, new Date().toISOString());
          if (state.alerts.currentModalId === id) closedCurrent = true;
        }
      }
      updateAlertBellUi();
      refreshBlockerModal();
      if (closedCurrent) showToast('该卡点已在桌面端或服务端处理完成。');
    });

    es.addEventListener('blocker', ev => {
      let data = null;
      try { data = JSON.parse(ev.data); } catch { return; }
      const item = data?.blocker || data;
      if (item?.id) {
        state.alerts.sseBlockerIds ??= [];
        if (!state.alerts.sseBlockerIds.includes(String(item.id))) {
          state.alerts.sseBlockerIds.push(String(item.id));
        }
      }
      applyStreamBlocker(item, true);
      updateAlertBellUi();
      refreshBlockerModal();
    });

    es.addEventListener('blocker_resolved', ev => {
      let data = null;
      try { data = JSON.parse(ev.data); } catch { return; }
      const item = data?.blocker || data;
      const id = item?.id ? String(item.id) : '';
      if (!id) return;
      const wasCurrent = state.alerts.currentModalId === id;
      state.alerts.active.delete(id);
      state.alerts.dismissed.delete(id);
      state.alerts.resolved.set(id, item?.resolvedAt || new Date().toISOString());
      updateAlertBellUi();
      refreshBlockerModal();
      if (wasCurrent && !state.alerts.busy) {
        showToast('该卡点已在桌面端或服务端处理完成。');
      }
    });

    es.addEventListener('state_changed', ev => {
      let data = null;
      try { data = JSON.parse(ev.data); } catch { return; }
      const pid = data?.projectId || state.activeProjectId;
      if (pid && state.auth === 'authenticated' && (pid === state.activeProjectId || state.activeTab === 'projects')) {
        void loadProjectSnapshot(pid).then(() => {
          if (state.auth === 'authenticated' && (state.activeTab === 'progress' || state.activeTab === 'projects') && !isEditingInTab()) {
            renderCurrentTab();
          }
        }).catch(() => {});
      }
    });
  } catch {
    // Graceful fallback to existing polling
  }
}

async function enterApp() {
  state.auth = 'authenticated';
  if (window.meshMobileLink) {
    window.meshMobileLink.subscribe('change', () => {
      const badge = $('#conn-badge');
      if (badge && !window.meshMobileLink.online()) {
        badge.className = 'conn-badge';
        badge.textContent = '离线 · 重连中';
      }
      if (window.meshMobileLink.online() && document.visibilityState === 'visible' && !isEditingInTab()) {
        void refreshActiveTab(true);
      }
    });
    window.meshMobileLink.subscribe('project', event => {
      setActiveProjectId(event.detail, false);
      switchTab('progress');
    });
  }
  $('#boot-screen').hidden = true;
  $('#pair-screen').hidden = true;
  $('#app-shell').hidden = false;
  updateTopBar();
  await refreshActiveTab(false);
  startPolling();
  startBlockerStream();
}

function updateTopBar() {
  const current = state.projects.find(p => p.id === state.activeProjectId);
  const nameEl = $('#project-pill-name');
  if (nameEl) nameEl.textContent = current ? current.name : (state.projects.length ? '选择项目' : '暂无项目');

  const badge = $('#conn-badge');
  if (badge) {
    badge.textContent = window.meshMobileLink
      ? (window.meshMobileLink.online() ? '远程在线' : '离线 · 重连中')
      : (state.local ? '本机预览' : '已配对');
    badge.className = `conn-badge ${state.local ? 'local' : 'paired'}`;
  }
}

function updateProgressBadge() {
  const dot = $('#tab-progress-dot');
  const snap = state.activeProjectId ? state.snapshots.get(state.activeProjectId) : null;
  const latestRun = snap?.runs?.[0];
  const meta = latestRun ? snap?.runMeta?.[latestRun.id] : null;
  const hasBlocker = state.alerts.active.size > 0;
  const needsAttention = Boolean(
    hasBlocker
    || meta?.awaitingPlanApproval
    || (snap?.approvals || []).some(a => a.status === 'PENDING')
    || latestRun?.state === 'RUNNING',
  );
  if (dot) dot.hidden = !needsAttention;
  updateAlertBellUi();
}

// ---------- 5-Category Blocker Strong Alert System ----------

function hasUserGestureActivation() {
  try {
    if (typeof navigator !== 'undefined' && navigator.userActivation && typeof navigator.userActivation.hasBeenActive === 'boolean') {
      return navigator.userActivation.hasBeenActive;
    }
  } catch {
    // Ignore restricted navigator access
  }
  return Boolean(state.alerts.userInteracted);
}

function unlockAlertAudio() {
  if (state.alerts.audioUnlocked && state.alerts.audioCtx?.state === 'running') return true;
  const Ctor = window.AudioContext || window.webkitAudioContext;
  if (!Ctor) return false;
  try {
    if (!state.alerts.audioCtx) state.alerts.audioCtx = new Ctor();
    if (state.alerts.audioCtx.state === 'suspended') {
      void state.alerts.audioCtx.resume().then(() => {
        if (state.alerts.audioCtx?.state === 'running') {
          state.alerts.audioUnlocked = true;
          updateAlertBellUi();
        }
      }).catch(() => {});
    }
    if (state.alerts.audioCtx.state === 'running') {
      state.alerts.audioUnlocked = true;
    }
    return state.alerts.audioUnlocked;
  } catch {
    return false;
  }
}

function playBlockerTone(kind = 'approval', force = false) {
  if (!force && !state.alerts.soundEnabled) return false;
  if (!force && !state.alerts.audioUnlocked && !hasUserGestureActivation()) return false;
  const Ctor = window.AudioContext || window.webkitAudioContext;
  if (!Ctor) return false;
  try {
    if (!state.alerts.audioCtx) state.alerts.audioCtx = new Ctor();
    const ctx = state.alerts.audioCtx;
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => {});
      if (!force) return false;
    }
    const now = ctx.currentTime;
    const notes = kind === 'approval'
      ? [
        { freq: 659.25, offset: 0, dur: 0.14 },
        { freq: 880, offset: 0.17, dur: 0.22 },
      ]
      : [
        { freq: 523.25, offset: 0, dur: 0.12 },
        { freq: 659.25, offset: 0.15, dur: 0.12 },
        { freq: 523.25, offset: 0.30, dur: 0.20 },
      ];
    for (const n of notes) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = kind === 'approval' ? 'sine' : 'triangle';
      osc.frequency.setValueAtTime(n.freq, now + n.offset);
      gain.gain.setValueAtTime(0.0001, now + n.offset);
      gain.gain.exponentialRampToValueAtTime(0.18, now + n.offset + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + n.offset + n.dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + n.offset);
      osc.stop(now + n.offset + n.dur + 0.02);
    }
    state.alerts.audioUnlocked = true;
    return true;
  } catch {
    return false;
  }
}

function triggerBlockerVibration(kind = 'approval') {
  if (!state.alerts.vibrateEnabled) return false;
  if (!hasUserGestureActivation()) return false;
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      return Boolean(navigator.vibrate(kind === 'approval' ? [160, 80, 160] : [220, 80, 160, 80, 220]));
    }
  } catch {
    // Ignore unsupported vibration APIs (e.g. iOS Safari)
  }
  return false;
}

function getNotificationStatus() {
  if (typeof window.Notification === 'undefined') return 'unsupported';
  if (!window.isSecureContext && location.hostname !== '127.0.0.1' && location.hostname !== 'localhost') {
    return 'insecure';
  }
  return window.Notification.permission || 'default';
}

async function requestNotificationPermission() {
  unlockAlertAudio();
  const status = getNotificationStatus();
  if (status === 'unsupported') {
    showToast('当前浏览器不支持系统通知，已为你启用页内强提醒弹窗与提示音。');
    return status;
  }
  if (status === 'insecure') {
    showToast('局域网 HTTP 模式下系统通知受浏览器限制，页内弹窗与提示音仍正常工作。');
    return status;
  }
  if (status === 'granted') {
    showToast('系统通知已开启。');
    return 'granted';
  }
  if (status === 'denied') {
    showToast('系统通知已被浏览器拒绝，请在浏览器设置中允许通知。', true);
    return 'denied';
  }
  try {
    const result = await window.Notification.requestPermission();
    updateAlertBellUi();
    if (result === 'granted') showToast('已开启系统通知与提示音。');
    else showToast('未授予系统通知权限，将使用页内居中强提醒弹窗。');
    return result;
  } catch {
    return 'default';
  }
}

function sendBrowserNotification(blocker) {
  if (getNotificationStatus() !== 'granted') return;
  const kindMeta = BLOCKER_KIND_META[blocker.kind] || BLOCKER_KIND_META.error;
  const title = `MESH · ${kindMeta.badge}：${blocker.title}`;
  const options = {
    body: (blocker.detail || '').slice(0, 140),
    tag: `mesh-blocker-${blocker.id}`,
    renotify: false,
  };
  try {
    const n = new window.Notification(title, options);
    n.onclick = () => {
      try { window.focus(); } catch {}
      n.close();
    };
  } catch {
    // Mobile Chrome / Safari PWA requires ServiceWorkerRegistration.showNotification
    if ('serviceWorker' in navigator) {
      void navigator.serviceWorker.ready
        .then(reg => reg.showNotification?.(title, options))
        .catch(() => {});
    }
  }
}

function normalizeBlocker(raw, fallbackProjectId = null) {
  if (!raw || typeof raw !== 'object') return null;
  const rawKind = String(raw.kind || '').toLowerCase();
  const kindMap = {
    approval: 'approval',
    error: 'error',
    quota_exhausted: 'quota_exhausted',
    quota: 'quota_exhausted',
    budget_exceeded: 'budget_exceeded',
    budget: 'budget_exceeded',
    stalled: 'stalled',
    stall: 'stalled',
    loop: 'stalled',
  };
  const kind = kindMap[rawKind] || null;
  if (!kind || !BLOCKER_KIND_META[kind]) return null;
  const id = String(raw.id || raw.key || '').trim();
  if (!id) return null;
  const allowedActions = ['approve', 'reject', 'add_budget', 'switch_resume', 'stop'];
  const rawActions = Array.isArray(raw.actions) ? raw.actions.filter(a => allowedActions.includes(a)) : [];
  return {
    id,
    kind,
    projectId: raw.projectId ?? fallbackProjectId ?? state.activeProjectId ?? '',
    projectName: raw.projectName || state.projects.find(p => p.id === (raw.projectId ?? fallbackProjectId))?.name || '',
    runId: raw.runId ?? '',
    title: String(raw.title || BLOCKER_KIND_META[kind].badge),
    detail: String(raw.detail || raw.reason || ''),
    actions: rawActions.length ? rawActions : BLOCKER_KIND_META[kind].defaultActions,
    createdAt: raw.createdAt || new Date().toISOString(),
    resolvedAt: raw.resolvedAt || null,
    meta: raw.meta && typeof raw.meta === 'object' ? raw.meta : {},
  };
}

function deriveSnapshotBlockers(projectId, snap) {
  const activeList = [];
  const resolvedList = [];
  const coveredKinds = new Set();
  const coveredApprovals = new Set();
  const coveredApprovalTypes = new Set();

  // 1) Ingest canonical backend blockers if provided on snapshot or event stream
  const backendItems = [
    ...(Array.isArray(snap?.blockers) ? snap.blockers : []),
    ...(Array.isArray(snap?.activeBlockers) ? snap.activeBlockers : []),
    ...(Array.isArray(snap?.alerts) ? snap.alerts : []),
  ];
  if (Array.isArray(snap?.events)) {
    for (const ev of snap.events) {
      if (ev?.blocker && typeof ev.blocker === 'object') {
        backendItems.push(ev.blocker);
      } else if (ev?.kind === 'BLOCKER' || ev?.kind === 'BLOCKER_RESOLVED') {
        try {
          const parsed = typeof ev.text === 'string' && ev.text.trim().startsWith('{') ? JSON.parse(ev.text) : null;
          if (parsed && typeof parsed === 'object') backendItems.push(parsed);
        } catch {
          // Ignore non-JSON event text
        }
      }
    }
  }
  const seenBackendIds = new Set();
  for (const item of backendItems) {
    const b = normalizeBlocker(item, projectId);
    if (!b || seenBackendIds.has(b.id)) continue;
    b.meta = { ...(b.meta || {}), _fromBackend: true };
    seenBackendIds.add(b.id);
    if (b.resolvedAt) {
      resolvedList.push(b);
    } else {
      activeList.push(b);
      coveredKinds.add(`${b.runId}:${b.kind}`);
      if (b.meta?.approvalId) coveredApprovals.add(String(b.meta.approvalId));
      if (b.meta?.approvalType) coveredApprovalTypes.add(`${b.runId}:${b.meta.approvalType}`);
    }
  }

  const run = snap?.runs?.[0];
  if (!run) return { activeList, resolvedList };

  const meta = snap.runMeta?.[run.id] || {};
  const cp = snap.checkpoints?.[run.id] || null;
  const projectName = snap.project?.name || state.projects.find(p => p.id === projectId)?.name || '';

  // 2) Derive pending operation approvals -> approval
  const pendingApprovals = (snap.approvals || []).filter(a => a.status === 'PENDING' && (!a.run_id || a.run_id === run.id));
  for (const a of pendingApprovals) {
    if (coveredApprovals.has(String(a.id))) continue;
    activeList.push(normalizeBlocker({
      id: `approval:${a.id}`,
      kind: 'approval',
      projectId,
      projectName,
      runId: run.id,
      title: `操作审批 · ${a.member_name || '团队成员'}`,
      detail: `动作：${a.action || '敏感操作'}\n目标：${a.target || '—'}${a.reason ? `\n说明：${a.reason}` : ''}`,
      actions: ['approve', 'reject', 'stop'],
      createdAt: a.created_at || new Date().toISOString(),
      resolvedAt: null,
      meta: { approvalId: a.id, approvalType: 'operation' },
    }, projectId));
    coveredKinds.add(`${run.id}:approval`);
  }

  // 3) Derive pending plan approval -> approval
  if (meta.awaitingPlanApproval && !coveredApprovalTypes.has(`${run.id}:plan`)) {
    activeList.push(normalizeBlocker({
      id: `plan-approval:${run.id}`,
      kind: 'approval',
      projectId,
      projectName,
      runId: run.id,
      title: '等待审批执行方案',
      detail: meta.planPreview ? meta.planPreview.slice(0, 400) : '总负责人已提交执行方案，请确认是否继续执行。',
      actions: ['approve', 'stop'],
      createdAt: cp?.updatedAt || run.started,
      resolvedAt: null,
      meta: { approvalType: 'plan' },
    }, projectId));
    coveredApprovalTypes.add(`${run.id}:plan`);
    coveredKinds.add(`${run.id}:approval`);
  }

  // 4) Derive pending staffing approval -> approval
  if (meta.staffingDecision === 'pending' && !coveredApprovalTypes.has(`${run.id}:staffing`)) {
    const reqs = meta.difficultyAssessment?.staffingRequests || [];
    const reqText = reqs.map(r => `${r.memberName}（${r.memberFunction}）：${r.reason}`).join('\n');
    activeList.push(normalizeBlocker({
      id: `staffing-approval:${run.id}`,
      kind: 'approval',
      projectId,
      projectName,
      runId: run.id,
      title: '等待审批增员建议',
      detail: reqText || '总负责人建议临时增派成员协同完成本轮任务。',
      actions: ['approve', 'reject', 'stop'],
      createdAt: cp?.updatedAt || run.started,
      resolvedAt: null,
      meta: { approvalType: 'staffing' },
    }, projectId));
    coveredApprovalTypes.add(`${run.id}:staffing`);
    coveredKinds.add(`${run.id}:approval`);
  }

  // 5) Derive quota_exhausted / budget_exceeded / stalled / error from checkpoint & run state
  const pauseKind = cp?.pauseKind || null;
  const issueReason = meta.issue?.reason || cp?.blockedTask || '';
  const isQuota = pauseKind === 'QUOTA' || /MODEL_QUOTA|额度耗尽|额度不足|quota/i.test(issueReason);
  const isBudget = pauseKind === 'BUDGET' || Boolean(meta.tokenBudget?.exhausted) || /TOKEN_BUDGET_EXCEEDED|CLOUD_CALL_LIMIT|预算/i.test(issueReason);
  const isLoop = pauseKind === 'LOOP' || /LOOP_DETECTED|循环|卡住/i.test(issueReason);

  if (run.state === 'PAUSED' || run.state === 'FAILED' || run.state === 'INTERRUPTED' || run.state === 'REJECTED') {
    if (isQuota && !coveredKinds.has(`${run.id}:quota_exhausted`)) {
      activeList.push(normalizeBlocker({
        id: `quota:${run.id}:${cp?.updatedAt || run.state}`,
        kind: 'quota_exhausted',
        projectId,
        projectName,
        runId: run.id,
        title: `模型额度不足${cp?.blockedProvider ? `（${PROVIDER_LABELS[cp.blockedProvider] || cp.blockedProvider}）` : ''}`,
        detail: issueReason || '当前绑定账号额度已耗尽，可切换备用账号续跑或停止当前任务。',
        actions: ['switch_resume', 'stop'],
        createdAt: cp?.updatedAt || run.started,
        resolvedAt: null,
        meta: { pauseKind },
      }, projectId));
      coveredKinds.add(`${run.id}:quota_exhausted`);
    } else if (isBudget && !coveredKinds.has(`${run.id}:budget_exceeded`)) {
      activeList.push(normalizeBlocker({
        id: `budget:${run.id}:${cp?.updatedAt || run.state}`,
        kind: 'budget_exceeded',
        projectId,
        projectName,
        runId: run.id,
        title: '本轮 Token 预算已达上限',
        detail: issueReason || `当前已消耗 ${formatTokens(meta.tokenBudget?.spentTotal ?? 0)}，达到上限 ${formatTokens(meta.tokenBudget?.hardLimit)}，可一键加预算并继续。`,
        actions: ['add_budget', 'stop'],
        createdAt: cp?.updatedAt || run.started,
        resolvedAt: null,
        meta: { pauseKind, hardLimit: meta.tokenBudget?.hardLimit ?? null },
      }, projectId));
      coveredKinds.add(`${run.id}:budget_exceeded`);
    } else if (isLoop && !coveredKinds.has(`${run.id}:stalled`)) {
      activeList.push(normalizeBlocker({
        id: `stalled:${run.id}:${cp?.updatedAt || run.state}`,
        kind: 'stalled',
        projectId,
        projectName,
        runId: run.id,
        title: '任务检测到循环或运行卡住',
        detail: issueReason || '当前步骤疑似陷入重复循环，建议重试续跑或停止检查。',
        actions: ['switch_resume', 'stop'],
        createdAt: cp?.updatedAt || run.started,
        resolvedAt: null,
        meta: { pauseKind },
      }, projectId));
      coveredKinds.add(`${run.id}:stalled`);
    } else if ((run.state === 'FAILED' || run.state === 'INTERRUPTED' || run.state === 'REJECTED'
      || (run.state === 'PAUSED' && pauseKind && !['USER', 'DEADLINE', 'APPROVAL'].includes(pauseKind)))
      && !coveredKinds.has(`${run.id}:error`)) {
      const title = run.state === 'REJECTED'
        ? '独立审查未通过'
        : run.state === 'INTERRUPTED'
          ? '任务运行意外中断'
          : '任务执行报错';
      activeList.push(normalizeBlocker({
        id: `error:${run.id}:${meta.issue?.eventId || cp?.updatedAt || run.state}`,
        kind: 'error',
        projectId,
        projectName,
        runId: run.id,
        title,
        detail: issueReason || '执行过程发生异常，可尝试续跑/返工或停止任务。',
        actions: ['switch_resume', 'stop'],
        createdAt: cp?.updatedAt || run.started,
        resolvedAt: null,
        meta: { pauseKind, runState: run.state },
      }, projectId));
      coveredKinds.add(`${run.id}:error`);
    }
  } else if (run.state === 'RUNNING' && !coveredKinds.has(`${run.id}:stalled`) && !coveredKinds.has(`${run.id}:approval`)) {
    // Detect stalled RUNNING run: recent LOOP_WARNING or long inactivity
    const runEvents = (snap.events || []).filter(ev => ev.run_id === run.id);
    const loopWarn = [...runEvents].reverse().find(ev => ev.kind === 'LOOP_WARNING');
    const lastActivityIso = runEvents.at(-1)?.time || cp?.updatedAt || run.started;
    const lastMs = Date.parse(lastActivityIso);
    const idleMs = Number.isFinite(lastMs) ? Date.now() - lastMs : 0;
    if (loopWarn || idleMs >= STALL_THRESHOLD_MS) {
      activeList.push(normalizeBlocker({
        id: `stalled:${run.id}:${loopWarn?.id || 'idle'}`,
        kind: 'stalled',
        projectId,
        projectName,
        runId: run.id,
        title: loopWarn ? '运行疑似陷入循环' : '运行长时间无进展',
        detail: loopWarn
          ? String(loopWarn.text || '检测到重复操作警告，请检查或重启续跑。')
          : `已超过 ${Math.max(1, Math.floor(idleMs / 60000))} 分钟未收到新进展事件，可尝试续跑或停止当前任务。`,
        actions: ['switch_resume', 'stop'],
        createdAt: lastActivityIso || new Date().toISOString(),
        resolvedAt: null,
        meta: { stalledIdleMs: idleMs },
      }, projectId));
    }
  }

  return { activeList, resolvedList };
}

function syncBlockersForProject(projectId, snap) {
  const { activeList, resolvedList } = deriveSnapshotBlockers(projectId, snap);
  const incomingIds = new Set();
  let currentClosedBySync = false;

  for (const r of resolvedList) {
    state.alerts.resolved.set(r.id, r.resolvedAt || new Date().toISOString());
    state.alerts.active.delete(r.id);
    if (state.alerts.currentModalId === r.id) {
      currentClosedBySync = true;
    }
  }

  for (const b of activeList) {
    if (state.alerts.resolved.has(b.id)) continue;
    incomingIds.add(b.id);
    state.alerts.active.set(b.id, b);
    if (!state.alerts.alerted.has(b.id) && !state.alerts.dismissed.has(b.id)) {
      state.alerts.alerted.add(b.id);
      playBlockerTone(b.kind);
      triggerBlockerVibration(b.kind);
      sendBrowserNotification(b);
    }
  }

  // Auto-resolve blockers for this project that disappeared on server (e.g. handled on desktop!)
  for (const [id, existing] of Array.from(state.alerts.active.entries())) {
    if (existing.meta?.preview) continue;
    if (existing.projectId === projectId && !incomingIds.has(id)) {
      state.alerts.active.delete(id);
      state.alerts.resolved.set(id, new Date().toISOString());
      if (state.alerts.currentModalId === id) {
        currentClosedBySync = true;
      }
    }
  }

  if (state.alerts.resolved.size > 200) {
    const oldest = state.alerts.resolved.keys().next().value;
    if (oldest !== undefined) state.alerts.resolved.delete(oldest);
  }
  if (state.alerts.alerted.size > 200) {
    const oldest = state.alerts.alerted.values().next().value;
    if (oldest !== undefined) state.alerts.alerted.delete(oldest);
  }

  updateAlertBellUi();
  refreshBlockerModal();
  if (currentClosedBySync) {
    showToast('该卡点已在桌面端或服务端处理完成。');
  }
}

function updateGlobalBlockerStrip() {
  const strip = $('#global-blocker-strip');
  if (!strip) return;
  const activeList = Array.from(state.alerts.active.values())
    .filter(b => !b.resolvedAt && !state.alerts.resolved.has(b.id));
  if (!activeList.length) {
    strip.hidden = true;
    strip.removeAttribute('data-kind');
    return;
  }
  const first = activeList[0];
  const km = BLOCKER_KIND_META[first.kind] || BLOCKER_KIND_META.error;
  strip.dataset.kind = first.kind;
  const badgeEl = $('#global-blocker-strip-badge');
  if (badgeEl) {
    badgeEl.textContent = activeList.length > 1 ? `${km.badge} · ${activeList.length}` : km.badge;
    badgeEl.className = `pill ${km.pillCls}`;
  }
  const textEl = $('#global-blocker-strip-text');
  if (textEl) {
    const projPrefix = first.projectName ? `${first.projectName} · ` : '';
    textEl.textContent = `${projPrefix}${first.title}`;
  }
  strip.hidden = false;
}

function getPendingModalBlockers() {
  return Array.from(state.alerts.active.values())
    .filter(b => !b.resolvedAt && !state.alerts.resolved.has(b.id) && !state.alerts.dismissed.has(b.id));
}

function updateAlertBellUi() {
  const btn = $('#alert-toggle-btn');
  const dot = $('#alert-bell-dot');
  const count = state.alerts.active.size;
  if (btn) {
    btn.classList.toggle('has-alert', count > 0);
    btn.classList.toggle('muted', !state.alerts.soundEnabled && count === 0);
  }
  if (dot) {
    dot.hidden = count === 0;
    dot.textContent = count > 0 ? (count > 9 ? '9+' : String(count)) : '';
    dot.classList.toggle('has-count', count > 0);
  }
  updateGlobalBlockerStrip();
}

function closeBlockerModal() {
  const backdrop = $('#blocker-modal-backdrop');
  if (backdrop) backdrop.hidden = true;
  state.alerts.currentModalId = null;
}

function refreshBlockerModal(forceBlockerId = null) {
  const backdrop = $('#blocker-modal-backdrop');
  const modal = $('#blocker-modal');
  if (!backdrop || !modal) return;

  let target = null;
  let queue = getPendingModalBlockers();

  if (forceBlockerId && state.alerts.active.has(forceBlockerId)) {
    state.alerts.dismissed.delete(forceBlockerId);
    queue = getPendingModalBlockers();
    target = state.alerts.active.get(forceBlockerId);
  } else if (state.alerts.currentModalId && queue.some(b => b.id === state.alerts.currentModalId)) {
    target = queue.find(b => b.id === state.alerts.currentModalId);
  } else {
    target = queue[0] || null;
  }

  if (!target) {
    closeBlockerModal();
    return;
  }

  state.alerts.currentModalId = target.id;
  const kindMeta = BLOCKER_KIND_META[target.kind] || BLOCKER_KIND_META.error;
  modal.dataset.kind = target.kind;
  $('#blocker-modal-badge').textContent = kindMeta.badge;

  const queueEl = $('#blocker-modal-queue');
  if (queueEl) {
    if (queue.length > 1) {
      const idx = Math.max(1, queue.findIndex(b => b.id === target.id) + 1);
      queueEl.textContent = `${idx} / ${queue.length}`;
      queueEl.hidden = false;
    } else {
      queueEl.hidden = true;
    }
  }

  const metaParts = [
    target.projectName || state.projects.find(p => p.id === target.projectId)?.name || '',
    target.createdAt ? formatTime(target.createdAt) : '',
  ].filter(Boolean);
  $('#blocker-modal-meta').textContent = metaParts.join(' · ');
  $('#blocker-modal-title').textContent = target.title;
  $('#blocker-modal-detail').textContent = target.detail || '请立即查看并处理当前卡点。';

  const hintEl = $('#blocker-modal-hint');
  if (hintEl) {
    if (!state.alerts.audioUnlocked && state.alerts.soundEnabled) {
      hintEl.textContent = '提示：移动端首次交互后将自动解锁提醒音；点按下方按钮即可处置。';
      hintEl.hidden = false;
    } else {
      hintEl.hidden = true;
    }
  }

  const notifyBtn = $('#blocker-notify-enable-btn');
  if (notifyBtn) {
    notifyBtn.hidden = getNotificationStatus() !== 'default';
  }

  const actionsEl = $('#blocker-modal-actions');
  actionsEl.innerHTML = target.actions.map(act => {
    const am = BLOCKER_ACTION_META[act] || { label: act, cls: 'btn-secondary' };
    return `
      <button
        class="${am.cls} btn-block"
        type="button"
        data-blocker-action="${esc(act)}"
        ${state.alerts.busy ? 'disabled' : ''}
      >${esc(am.label)}</button>
    `;
  }).join('');

  for (const btn of $$('[data-blocker-action]', actionsEl)) {
    btn.addEventListener('click', () => {
      const act = btn.dataset.blockerAction;
      if (act) void executeBlockerAction(target, act);
    });
  }

  backdrop.hidden = false;
}

async function executeBlockerAction(blocker, action, extraOptions = {}) {
  if (!blocker || state.alerts.busy) return;
  unlockAlertAudio();
  if (action === 'later') {
    state.alerts.dismissed.add(blocker.id);
    refreshBlockerModal();
    return;
  }

  state.alerts.busy = true;
  refreshBlockerModal(blocker.id);

  try {
    if (blocker.meta?.preview) {
      state.alerts.active.delete(blocker.id);
      state.alerts.resolved.set(blocker.id, new Date().toISOString());
      showToast(`已执行「${BLOCKER_ACTION_META[action]?.label || action}」（预览模式）。`);
      return;
    }

    const pid = blocker.projectId || state.activeProjectId;
    const runId = blocker.runId || state.snapshots.get(pid)?.runs?.[0]?.id || '';
    if (!pid) throw new Error('未找到卡点对应的项目。');

    let handledByBackend = false;
    if (blocker.meta?._fromBackend && !(typeof blocker.meta?.resolveUrl === 'string' && blocker.meta.resolveUrl.startsWith('/api/'))) {
      try {
        await apiFetch(`/api/mobile/blockers/${encodeURIComponent(blocker.id)}/resolve`, {
          method: 'POST',
          body: {
            action,
            ...(action === 'add_budget' ? { extraTokens: 500_000 } : {}),
            ...extraOptions,
          },
        });
        handledByBackend = true;
      } catch (err) {
        if (err.status === 403 && err.code === 'PAYG_CONFIRM_REQUIRED' && !extraOptions.allowPayg) {
          state.alerts.busy = false;
          refreshBlockerModal(blocker.id);
          openConfirmSheet({
            title: '确认切换到按量付费模型？',
            message: err.message || '当前订阅额度不足，切换到按量付费 API 模型可能产生额外费用。确认继续切换并续跑吗？',
            confirmLabel: '确认切换并续跑',
            danger: false,
            onConfirm: () => executeBlockerAction(blocker, action, { ...extraOptions, allowPayg: true }),
          });
          return;
        }
        if (err.status !== 404) throw err;
      }
    }

    if (handledByBackend) {
      // Already resolved via unified backend blocker API
    } else if (typeof blocker.meta?.resolveUrl === 'string' && blocker.meta.resolveUrl.startsWith('/api/')) {
      await apiFetch(blocker.meta.resolveUrl, {
        method: 'POST',
        body: { action, blockerId: blocker.id },
      });
    } else if (action === 'approve') {
      if (blocker.meta?.approvalType === 'plan') {
        await apiFetch(`/api/projects/${encodeURIComponent(pid)}/runs/${encodeURIComponent(runId)}/approve-plan`, {
          method: 'POST',
          body: {},
        });
      } else if (blocker.meta?.approvalType === 'staffing') {
        await apiFetch(`/api/projects/${encodeURIComponent(pid)}/runs/${encodeURIComponent(runId)}/staffing-approval`, {
          method: 'POST',
          body: { approved: true },
        });
      } else if (blocker.meta?.approvalId) {
        await apiFetch(`/api/projects/${encodeURIComponent(pid)}/approvals/${encodeURIComponent(blocker.meta.approvalId)}/resolve`, {
          method: 'POST',
          body: { decision: 'APPROVED_ONCE' },
        });
      } else if (runId) {
        await apiFetch(`/api/projects/${encodeURIComponent(pid)}/runs/${encodeURIComponent(runId)}/resume`, {
          method: 'POST',
          body: {},
        });
      }
    } else if (action === 'reject') {
      if (blocker.meta?.approvalType === 'staffing') {
        await apiFetch(`/api/projects/${encodeURIComponent(pid)}/runs/${encodeURIComponent(runId)}/staffing-approval`, {
          method: 'POST',
          body: { approved: false },
        });
      } else if (blocker.meta?.approvalId) {
        await apiFetch(`/api/projects/${encodeURIComponent(pid)}/approvals/${encodeURIComponent(blocker.meta.approvalId)}/resolve`, {
          method: 'POST',
          body: { decision: 'DENIED' },
        });
      } else if (runId) {
        await apiFetch(`/api/projects/${encodeURIComponent(pid)}/runs/${encodeURIComponent(runId)}/stop`, {
          method: 'POST',
          body: {},
        });
      }
    } else if (action === 'add_budget') {
      if (!runId) throw new Error('未找到对应的运行轮次。');
      const snap = state.snapshots.get(pid);
      const curBudget = snap?.runMeta?.[runId]?.tokenBudget;
      const curLimit = curBudget?.unlimited ? null : (curBudget?.hardLimit ?? blocker.meta?.hardLimit ?? 500_000);
      const nextLimit = curLimit == null ? 'unlimited' : Math.min(20_000_000, Math.round(Number(curLimit) + 500_000));
      await apiFetch(`/api/projects/${encodeURIComponent(pid)}/runs/${encodeURIComponent(runId)}/budget`, {
        method: 'POST',
        body: { hardLimit: nextLimit },
      });
      const runState = snap?.runs?.find(r => r.id === runId)?.state;
      if (runState && ['PAUSED', 'INTERRUPTED', 'STOPPED'].includes(runState)) {
        await apiFetch(`/api/projects/${encodeURIComponent(pid)}/runs/${encodeURIComponent(runId)}/resume`, {
          method: 'POST',
          body: { extraTokens: 500_000 },
        });
      }
    } else if (action === 'switch_resume') {
      if (!runId) throw new Error('未找到对应的运行轮次。');
      const snap = state.snapshots.get(pid);
      const runState = snap?.runs?.find(r => r.id === runId)?.state || blocker.meta?.runState;
      if (runState === 'REJECTED') {
        await apiFetch(`/api/projects/${encodeURIComponent(pid)}/runs/${encodeURIComponent(runId)}/rework`, {
          method: 'POST',
          body: { extraRounds: 1 },
        });
      } else {
        if (runState === 'RUNNING') {
          try {
            await apiFetch(`/api/projects/${encodeURIComponent(pid)}/runs/${encodeURIComponent(runId)}/pause`, {
              method: 'POST',
              body: {},
            });
          } catch {
            // Proceed to resume even if already paused
          }
        }
        await apiFetch(`/api/projects/${encodeURIComponent(pid)}/runs/${encodeURIComponent(runId)}/resume`, {
          method: 'POST',
          body: { force: true },
        });
      }
    } else if (action === 'stop') {
      if (!runId) throw new Error('未找到对应的运行轮次。');
      await apiFetch(`/api/projects/${encodeURIComponent(pid)}/runs/${encodeURIComponent(runId)}/stop`, {
        method: 'POST',
        body: {},
      });
    }

    state.alerts.active.delete(blocker.id);
    state.alerts.dismissed.delete(blocker.id);
    state.alerts.resolved.set(blocker.id, new Date().toISOString());
    showToast(`已执行：${BLOCKER_ACTION_META[action]?.label || action}`);
    await loadProjectSnapshot(pid);
    renderCurrentTab();
  } catch (err) {
    if (err.status !== 401) {
      showToast(err.message || '处置操作失败，请稍后重试。', true);
    }
  } finally {
    state.alerts.busy = false;
    updateAlertBellUi();
    refreshBlockerModal();
  }
}

function openAlertSettingsSheet() {
  unlockAlertAudio();
  const notifStatus = getNotificationStatus();
  const notifLabel = {
    granted: '已授权（后台可推送系统通知）',
    default: '未授权（点击下方按钮开启）',
    denied: '已被浏览器拒绝（需在系统/浏览器设置中开启）',
    insecure: '局域网 HTTP 受限（页内弹窗与提示音仍可用）',
    unsupported: '当前浏览器不支持系统通知',
  }[notifStatus] || notifStatus;

  const activeList = Array.from(state.alerts.active.values());
  const blockersHtml = activeList.length
    ? `
      <div class="section-header" style="padding:0">
        <div class="section-title" style="font-size:14px">当前未处理卡点（${activeList.length}）</div>
      </div>
      ${activeList.map(b => {
        const km = BLOCKER_KIND_META[b.kind] || BLOCKER_KIND_META.error;
        return `
          <div class="card blocker-banner-card" data-kind="${esc(b.kind)}" style="padding:10px 12px">
            <div class="card-row">
              <div class="card-title" style="font-size:14px">${esc(b.title)}</div>
              <span class="pill ${km.pillCls}">${esc(km.badge)}</span>
            </div>
            <div class="card-meta">${esc((b.detail || '').slice(0, 90))}</div>
            <button class="btn-primary btn-sm" type="button" data-open-blocker="${esc(b.id)}">立即处理</button>
          </div>
        `;
      }).join('')}
    `
    : '<div class="card-meta">当前无待处理卡点，运行一切正常。</div>';

  openSheet('强提醒与声音设置', `
    <div class="card" style="padding:12px">
      <div class="card-row">
        <div>
          <div style="font-size:14px;font-weight:600">卡点提示音（Web Audio）</div>
          <div class="card-meta">遇到审批、报错、额度或预算卡点时播放提示音</div>
        </div>
        <button id="toggle-sound-switch" class="ios-switch" type="button" role="switch" aria-checked="${state.alerts.soundEnabled ? 'true' : 'false'}" aria-label="开启卡点提示音"></button>
      </div>
      <div class="card-row">
        <div>
          <div style="font-size:14px;font-weight:600">震动提醒</div>
          <div class="card-meta">支持震动的移动设备同步触发短震</div>
        </div>
        <button id="toggle-vibrate-switch" class="ios-switch" type="button" role="switch" aria-checked="${state.alerts.vibrateEnabled ? 'true' : 'false'}" aria-label="开启震动提醒"></button>
      </div>
      <div class="card-row">
        <div style="min-width:0">
          <div style="font-size:14px;font-weight:600">浏览器系统通知</div>
          <div class="card-meta">${esc(notifLabel)}</div>
        </div>
      </div>
      <div class="btn-grid-2">
        <button id="test-alert-tone-btn" class="btn-secondary btn-sm" type="button">试听提示音</button>
        <button id="req-notif-perm-btn" class="btn-primary btn-sm" type="button" ${notifStatus === 'granted' || notifStatus === 'unsupported' || notifStatus === 'insecure' ? 'disabled' : ''}>
          ${notifStatus === 'granted' ? '通知已开启' : '开启系统通知'}
        </button>
      </div>
    </div>
    ${blockersHtml}
  `, root => {
    $('#toggle-sound-switch', root)?.addEventListener('click', () => {
      state.alerts.soundEnabled = !state.alerts.soundEnabled;
      saveBoolPref('mesh_mobile_sound', state.alerts.soundEnabled);
      updateAlertBellUi();
      openAlertSettingsSheet();
    });
    $('#toggle-vibrate-switch', root)?.addEventListener('click', () => {
      state.alerts.vibrateEnabled = !state.alerts.vibrateEnabled;
      saveBoolPref('mesh_mobile_vibrate', state.alerts.vibrateEnabled);
      openAlertSettingsSheet();
    });
    $('#test-alert-tone-btn', root)?.addEventListener('click', () => {
      const ok = playBlockerTone('approval', true);
      triggerBlockerVibration('approval');
      showToast(ok ? '已播放提示音。' : '当前浏览器未启用音频输出。');
    });
    $('#req-notif-perm-btn', root)?.addEventListener('click', async () => {
      await requestNotificationPermission();
      openAlertSettingsSheet();
    });
    for (const btn of $$('[data-open-blocker]', root)) {
      btn.addEventListener('click', () => {
        const bid = btn.dataset.openBlocker;
        closeSheet();
        if (bid) refreshBlockerModal(bid);
      });
    }
  });
}

window.__meshMobileAttention = {
  triggerPreview(input) {
    const normalized = normalizeBlocker({
      ...input,
      id: input?.id || input?.key || `preview:${input?.kind || 'approval'}:${Date.now()}`,
      meta: { ...(input?.meta || {}), preview: true },
    }, input?.projectId || state.activeProjectId);
    if (!normalized) return null;
    state.alerts.resolved.delete(normalized.id);
    state.alerts.dismissed.delete(normalized.id);
    state.alerts.active.set(normalized.id, normalized);
    if (!state.alerts.alerted.has(normalized.id)) {
      state.alerts.alerted.add(normalized.id);
      playBlockerTone(normalized.kind);
      triggerBlockerVibration(normalized.kind);
      sendBrowserNotification(normalized);
    }
    updateAlertBellUi();
    refreshBlockerModal(normalized.id);
    return normalized;
  },
  resolve(blockerId) {
    if (!blockerId) return false;
    state.alerts.active.delete(blockerId);
    state.alerts.dismissed.delete(blockerId);
    state.alerts.resolved.set(blockerId, new Date().toISOString());
    updateAlertBellUi();
    refreshBlockerModal();
    return true;
  },
  getState() {
    return {
      activeIds: Array.from(state.alerts.active.keys()),
      dismissedIds: Array.from(state.alerts.dismissed),
      resolvedIds: Array.from(state.alerts.resolved.keys()),
      sseBlockerIds: Array.isArray(state.alerts.sseBlockerIds) ? [...state.alerts.sseBlockerIds] : [],
      currentModalId: state.alerts.currentModalId,
      soundEnabled: state.alerts.soundEnabled,
      vibrateEnabled: state.alerts.vibrateEnabled,
      userActivated: hasUserGestureActivation(),
      audioUnlocked: state.alerts.audioUnlocked,
      notificationStatus: getNotificationStatus(),
    };
  },
  reset() {
    state.alerts.active.clear();
    state.alerts.dismissed.clear();
    state.alerts.resolved.clear();
    state.alerts.alerted.clear();
    closeBlockerModal();
    updateAlertBellUi();
  },
};

function switchTab(tab) {
  if (state.activeTab === tab) return;
  state.activeTab = tab;
  for (const btn of $$('.tab-item', $('#tab-bar'))) {
    const active = btn.dataset.tab === tab;
    btn.classList.toggle('active', active);
    if (active) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  }
  renderCurrentTab();
  void refreshActiveTab(true);
}

function renderStatusPill(runState) {
  const meta = RUN_STATE_META[runState] || { label: runState || '空闲', cls: 'pill-muted' };
  return `<span class="pill ${meta.cls}">${esc(meta.label)}</span>`;
}

function openProjectPicker() {
  if (!state.projects.length) {
    showToast('当前电脑端还没有项目，请先在桌面端新建项目。');
    return;
  }
  const items = state.projects.map(project => {
    const active = project.id === state.activeProjectId;
    const snap = state.snapshots.get(project.id);
    const latest = snap?.runs?.[0];
    const hasBlocker = Array.from(state.alerts.active.values()).some(b => b.projectId === project.id && !b.resolvedAt);
    return `
      <button class="project-pick-item ${active ? 'active' : ''}" type="button" data-pick-project="${esc(project.id)}">
        <div style="min-width:0">
          <div class="card-title">${esc(project.name)}</div>
          <div class="card-meta">${project.workMode === 'work' ? '工作模式' : '对话模式'}</div>
        </div>
        ${hasBlocker ? '<span class="pill pill-red">需处理</span>' : (latest ? renderStatusPill(latest.state) : '<span class="pill pill-muted">空闲</span>')}
      </button>
    `;
  }).join('');

  openSheet('切换当前项目', items, root => {
    for (const btn of $$('[data-pick-project]', root)) {
      btn.addEventListener('click', async () => {
        const pid = btn.dataset.pickProject;
        closeSheet();
        if (pid && pid !== state.activeProjectId) {
          setActiveProjectId(pid, true);
          state.budgetSliderDraft = null;
          updateTopBar();
          await refreshActiveTab(false);
        }
      });
    }
  });
}

function openProjectContentEditor(project) {
  const expected = { name: project.name, goal: project.goal, instructions: project.instructions ?? null };
  openSheet('编辑项目资料', `
    <form id="project-content-form" class="mobile-edit-form">
      <label>项目名称<input class="text-input" name="name" required maxlength="100" value="${esc(expected.name)}"></label>
      <label>项目目标<textarea class="text-input" name="goal" required maxlength="6000" rows="3">${esc(expected.goal)}</textarea></label>
      <label>项目说明<textarea class="text-input" name="instructions" maxlength="4000" rows="4">${esc(expected.instructions || '')}</textarea></label>
      <p id="project-content-error" class="card-meta" role="status" hidden></p>
      <button type="submit" class="btn-primary">保存修改</button>
    </form>
  `, root => {
    const form = $('#project-content-form', root);
    form?.addEventListener('submit', async event => {
      event.preventDefault();
      const button = form.querySelector('button');
      const error = $('#project-content-error', root);
      const fields = Object.fromEntries(new FormData(form));
      button.disabled = true;
      error.hidden = true;
      try {
        const updated = await apiFetch(`/api/mobile/projects/${encodeURIComponent(project.id)}/content`, {
          method: 'POST', body: { ...fields, expected },
        });
        state.projects = state.projects.map(item => item.id === updated.id ? { ...item, ...updated } : item);
        if (form.isConnected) closeSheet();
        updateTopBar();
        renderCurrentTab();
        showToast('项目资料已保存。');
      } catch (err) {
        if (err.status === 409) await loadProjects().catch(() => {});
        error.textContent = err.message || '保存失败。';
        error.hidden = false;
      } finally {
        button.disabled = false;
      }
    });
  });
}

function renderProjectsTab(container) {
  if (!state.projects.length) {
    container.innerHTML = `
      <div class="empty-state">
        暂无项目。请先在电脑端 MESH · 脉思 创建项目，再回到手机端查看和管理。
      </div>
    `;
    return;
  }

  const activeProject = state.projects.find(p => p.id === state.activeProjectId) || state.projects[0];
  const activeSnap = activeProject ? state.snapshots.get(activeProject.id) : null;
  const latestRun = activeSnap?.runs?.[0] || null;
  const artifact = latestRun?.artifact || '';
  const activeBlockers = activeProject
    ? Array.from(state.alerts.active.values()).filter(b => b.projectId === activeProject.id && !b.resolvedAt && !state.alerts.resolved.has(b.id))
    : [];
  const quickCanPause = latestRun?.state === 'RUNNING';
  const quickCanResume = latestRun?.state === 'PAUSED' || latestRun?.state === 'INTERRUPTED';
  const quickCanStop = latestRun?.state === 'RUNNING' || latestRun?.state === 'PAUSED';

  const previewHtml = activeProject ? `
    <div class="section-header">
      <div class="section-title">当前项目与最新成果</div>
      <span class="section-sub">${activeProject.workMode === 'work' ? '工作模式' : '对话模式'}</span>
    </div>
    <article class="card selected">
      <div class="card-row">
        <div class="card-title">${esc(activeProject.name)}</div>
        ${activeBlockers.length ? '<span class="pill pill-red">需处理</span>' : (latestRun ? renderStatusPill(latestRun.state) : '<span class="pill pill-muted">尚无轮次</span>')}
      </div>
      ${activeProject.goal ? `<p class="card-body-text">${esc(activeProject.goal)}</p>` : ''}
      <div class="btn-row">
        <button id="edit-project-content" class="btn-secondary btn-sm" type="button">编辑项目资料</button>
      </div>
      ${activeBlockers.length ? `
        <div class="btn-row">
          <button class="btn-danger btn-sm" type="button" data-open-blocker="${esc(activeBlockers[0].id)}">立即处理卡点（${activeBlockers.length}）</button>
        </div>
      ` : ''}
      ${latestRun ? `
        <div class="card-meta">最近任务（${esc(formatTime(latestRun.started))}）：${esc(latestRun.prompt)}</div>
        ${(quickCanPause || quickCanResume || quickCanStop) ? `
          <div class="run-quick-bar">
            ${quickCanPause ? '<button id="quick-pause-btn" class="btn-secondary btn-sm" type="button">暂停</button>' : ''}
            ${quickCanResume ? '<button id="quick-resume-btn" class="btn-primary btn-sm" type="button">继续</button>' : ''}
            ${quickCanStop ? '<button id="quick-stop-btn" class="btn-danger btn-sm" type="button">停止</button>' : ''}
          </div>
        ` : ''}
        ${artifact ? `
          <div class="artifact-preview">${esc(artifact.slice(0, 600))}${artifact.length > 600 ? '…' : ''}</div>
          <div class="btn-row">
            <button id="view-full-artifact" class="btn-secondary btn-sm" type="button">查看完整成果</button>
            <button id="goto-progress-btn" class="btn-ghost btn-sm" type="button">查看进度</button>
            <button id="goto-dispatch-btn" class="btn-primary btn-sm" type="button">继续发任务</button>
          </div>
        ` : `
          <div class="card-meta">该轮次尚未生成最终成果。</div>
          <div class="btn-row">
            <button id="goto-progress-btn" class="btn-secondary btn-sm" type="button">查看进度</button>
            <button id="goto-dispatch-btn" class="btn-primary btn-sm" type="button">发新任务</button>
          </div>
        `}
      ` : `
        <div class="btn-row">
          <button id="goto-dispatch-btn" class="btn-primary btn-sm" type="button">发送第一条任务</button>
        </div>
      `}
    </article>
  ` : '';

  const listHtml = state.projects.map(project => {
    const selected = project.id === state.activeProjectId;
    const snap = state.snapshots.get(project.id);
    const run = snap?.runs?.[0];
    const hasBlocker = Array.from(state.alerts.active.values()).some(b => b.projectId === project.id && !b.resolvedAt && !state.alerts.resolved.has(b.id));
    return `
      <article class="card ${selected ? 'selected' : ''}" data-select-project="${esc(project.id)}" role="button" tabindex="0">
        <div class="card-row">
          <div class="card-title">${esc(project.name)}</div>
          ${hasBlocker ? '<span class="pill pill-red">需处理</span>' : (run ? renderStatusPill(run.state) : `<span class="pill pill-muted">${project.workMode === 'work' ? '工作' : '对话'}</span>`)}
        </div>
        ${project.goal ? `<div class="card-meta">${esc(project.goal.slice(0, 90))}${project.goal.length > 90 ? '…' : ''}</div>` : ''}
      </article>
    `;
  }).join('');

  container.innerHTML = `
    ${previewHtml}
    <div class="section-header">
      <div class="section-title">全部项目（${state.projects.length}）</div>
      <span class="section-sub">点按切换</span>
    </div>
    ${listHtml}
  `;

  for (const btn of $$('[data-open-blocker]', container)) {
    btn.addEventListener('click', () => {
      const bid = btn.dataset.openBlocker;
      if (bid) refreshBlockerModal(bid);
    });
  }
  $('#edit-project-content', container)?.addEventListener('click', () => openProjectContentEditor(activeProject));
  $('#quick-pause-btn', container)?.addEventListener('click', async () => {
    if (!activeProject || !latestRun) return;
    try {
      await apiFetch(`/api/projects/${encodeURIComponent(activeProject.id)}/runs/${encodeURIComponent(latestRun.id)}/pause`, { method: 'POST', body: {} });
      showToast('已发送暂停请求。');
      await loadProjectSnapshot(activeProject.id);
      renderCurrentTab();
    } catch (err) {
      if (err.status !== 401) showToast(err.message || '暂停失败。', true);
    }
  });
  $('#quick-resume-btn', container)?.addEventListener('click', async () => {
    if (!activeProject || !latestRun) return;
    try {
      await apiFetch(`/api/projects/${encodeURIComponent(activeProject.id)}/runs/${encodeURIComponent(latestRun.id)}/resume`, { method: 'POST', body: {} });
      showToast('已继续执行当前轮次。');
      await loadProjectSnapshot(activeProject.id);
      renderCurrentTab();
    } catch (err) {
      if (err.status !== 401) showToast(err.message || '继续执行失败。', true);
    }
  });
  $('#quick-stop-btn', container)?.addEventListener('click', () => {
    if (!activeProject || !latestRun) return;
    openConfirmSheet({
      title: '停止当前轮次？',
      message: '停止后会立即中止当前正在执行的步骤，已保存的检查点仍可后续恢复。',
      confirmLabel: '确认停止',
      danger: true,
      onConfirm: async () => {
        try {
          await apiFetch(`/api/projects/${encodeURIComponent(activeProject.id)}/runs/${encodeURIComponent(latestRun.id)}/stop`, { method: 'POST', body: {} });
          showToast('已停止当前轮次。');
          await loadProjectSnapshot(activeProject.id);
          renderCurrentTab();
        } catch (err) {
          if (err.status !== 401) showToast(err.message || '停止失败。', true);
        }
      },
    });
  });

  $('#view-full-artifact', container)?.addEventListener('click', () => {
    openSheet('最新成果详情', `<div class="artifact-full">${esc(artifact)}</div>`);
  });
  $('#goto-progress-btn', container)?.addEventListener('click', () => switchTab('progress'));
  $('#goto-dispatch-btn', container)?.addEventListener('click', () => switchTab('dispatch'));

  const selectProjectCard = async card => {
    const pid = card.dataset.selectProject;
    if (!pid) return;
    setActiveProjectId(pid, true);
    state.budgetSliderDraft = null;
    updateTopBar();
    await loadProjectSnapshot(pid);
    renderCurrentTab();
  };
  for (const card of $$('[data-select-project]', container)) {
    card.addEventListener('click', () => { void selectProjectCard(card); });
    card.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        void selectProjectCard(card);
      }
    });
  }
}

function closestLiveBudgetStopIndex(hardLimit) {
  if (hardLimit == null) return LIVE_BUDGET_STOPS.length - 1;
  let best = 0;
  let bestDiff = Infinity;
  LIVE_BUDGET_STOPS.forEach((stop, idx) => {
    if (stop.value == null) return;
    const diff = Math.abs(stop.value - hardLimit);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = idx;
    }
  });
  return best;
}

function computeMemberStatuses(snap, run) {
  const members = Array.isArray(snap?.members) ? snap.members : [];
  if (!members.length) return [];
  const runTasks = (snap?.tasks || []).filter(t => t.run_id === run?.id);
  const runEvents = (snap?.events || []).filter(ev => ev.run_id === run?.id);
  const cp = run ? snap?.checkpoints?.[run.id] : null;
  const failedMemberIds = new Set(
    (snap?.failedCalls || [])
      .filter(c => !run?.started || !c.started_at || Date.parse(c.started_at) >= Date.parse(run.started))
      .map(c => c.member_id),
  );
  const restedIds = new Set(snap?.runMeta?.[run?.id]?.difficultyAssessment?.restedMemberIds || []);

  return members.map(member => {
    const mTasks = runTasks.filter(t => t.member_id === member.id || t.assignee_id === member.id || String(t.task_key || '').includes(member.id));
    const runningTask = mTasks.find(t => ['RUNNING', 'IN_PROGRESS', 'ACTIVE'].includes(String(t.status || '').toUpperCase()));
    const failedTask = mTasks.find(t => ['FAILED', 'ERROR', 'BLOCKED'].includes(String(t.status || '').toUpperCase()));
    const completedTask = [...mTasks].reverse().find(t => ['COMPLETED', 'DONE', 'APPROVED'].includes(String(t.status || '').toUpperCase()));
    const mEvents = runEvents.filter(ev => ev.from_id === member.id || ev.to_id === member.id);
    const lastEv = mEvents.at(-1);
    const isBlocked = cp?.blockedMemberId === member.id
      || Boolean(failedTask)
      || (run?.state === 'FAILED' && failedMemberIds.has(member.id));

    let status = 'idle';
    let statusLabel = '待命';
    let taskText = member.function || '';

    if (restedIds.has(member.id)) {
      status = 'idle';
      statusLabel = '本轮轮休';
    } else if (isBlocked) {
      status = 'blocked';
      statusLabel = '卡点/异常';
      taskText = cp?.blockedTask || failedTask?.title || lastEv?.text?.slice(0, 60) || taskText;
    } else if (runningTask || (run?.state === 'RUNNING' && lastEv && ['ASSIGN', 'START', 'WORKING', 'CALL_START'].includes(lastEv.kind))) {
      status = 'working';
      statusLabel = '执行中';
      taskText = runningTask?.title || runningTask?.label || lastEv?.text?.slice(0, 60) || taskText;
    } else if (completedTask || (run && ['COMPLETED', 'APPROVED'].includes(run.state) && mEvents.length > 0)) {
      status = 'completed';
      statusLabel = '已完成';
      taskText = completedTask?.title || completedTask?.label || taskText;
    } else if (mEvents.length > 0 && run?.state === 'RUNNING') {
      status = 'working';
      statusLabel = '协作中';
      taskText = lastEv?.text?.slice(0, 60) || taskText;
    }

    const providerLabel = member.primary?.providerId
      ? (PROVIDER_LABELS[member.primary.providerId] || member.primary.providerId)
      : '';
    return {
      id: member.id,
      name: member.name || '未命名成员',
      roleLabel: ROLE_LABELS[member.role] || member.role || '成员',
      providerLabel,
      status,
      statusLabel,
      taskText,
    };
  });
}

function renderProgressTab(container) {
  const pid = state.activeProjectId;
  if (!pid) {
    container.innerHTML = '<div class="empty-state">请先在「项目」中选择一个项目。</div>';
    return;
  }
  const snap = state.snapshots.get(pid);
  if (!snap) {
    container.innerHTML = '<div class="empty-state">正在加载项目进度…</div>';
    return;
  }
  const run = snap.runs?.[0];
  if (!run) {
    container.innerHTML = `
      <div class="empty-state">
        当前项目还没有运行轮次。
        <div style="margin-top:12px">
          <button id="empty-goto-dispatch" class="btn-primary btn-sm" type="button">立即发任务</button>
        </div>
      </div>
    `;
    $('#empty-goto-dispatch', container)?.addEventListener('click', () => switchTab('dispatch'));
    return;
  }

  const meta = snap.runMeta?.[run.id] || {};
  const cpSummary = snap.checkpoints?.[run.id] || null;
  const cpDetail = state.checkpoints.get(run.id) || null;
  const tokenBudget = meta.tokenBudget || null;
  const pendingApprovals = (snap.approvals || []).filter(a => a.status === 'PENDING' && (!a.run_id || a.run_id === run.id));

  const completedSteps = cpSummary?.completedSteps ?? 0;
  const totalSteps = cpSummary?.totalSteps ?? 0;
  const stepPct = totalSteps > 0 ? Math.min(100, Math.round((completedSteps / totalSteps) * 100)) : (run.state === 'COMPLETED' || run.state === 'APPROVED' ? 100 : 0);

  const stages = Array.isArray(cpDetail?.stages) ? cpDetail.stages : [];
  const stagesHtml = stages.length
    ? `<div class="stage-list">${stages.map(s => `
        <div class="stage-chip ${esc(s.status)}">
          <span class="stage-name">${esc(STAGE_LABELS[s.key] || s.key)}</span>
          <span class="stage-state">${esc(STAGE_STATE_LABELS[s.status] || s.status)}</span>
        </div>
      `).join('')}</div>`
    : '';

  const currentLimit = tokenBudget?.unlimited ? null : (tokenBudget?.hardLimit ?? 500_000);
  const sliderIndex = state.budgetSliderDraft?.runId === run.id
    ? state.budgetSliderDraft.stopIndex
    : closestLiveBudgetStopIndex(currentLimit);
  const selectedStop = LIVE_BUDGET_STOPS[sliderIndex] || LIVE_BUDGET_STOPS[4];
  const canAdjustBudget = ['RUNNING', 'PAUSED', 'INTERRUPTED', 'STOPPED', 'REJECTED'].includes(run.state);

  const spentTotal = tokenBudget?.spentTotal ?? 0;
  const usagePct = tokenBudget?.usagePercent ?? (tokenBudget?.hardLimit ? Math.min(100, Math.round((spentTotal / tokenBudget.hardLimit) * 100)) : 0);
  const budgetBarCls = usagePct >= 90 ? 'danger' : usagePct >= 75 ? 'warn' : '';

  const canPause = run.state === 'RUNNING';
  const canResume = Boolean(cpDetail?.canResume) || run.state === 'PAUSED' || run.state === 'INTERRUPTED';
  const canStop = run.state === 'RUNNING' || run.state === 'PAUSED';
  const canRework = Boolean(meta.canRework) || run.state === 'REJECTED';

  const deadline = describeRunDeadline(meta.deadlineAt || cpSummary?.deadlineAt, run.state);

  const issueCardHtml = meta.issue ? `
    <article class="card ${meta.issue.kind === 'review' ? 'danger-card' : 'alert-card'}">
      <div class="card-row">
        <div class="card-title">${esc(meta.issue.label || '需要关注')}</div>
        <span class="pill pill-red">提醒</span>
      </div>
      <p class="card-body-text">${esc(meta.issue.reason || '')}</p>
    </article>
  ` : '';

  const planApprovalHtml = meta.awaitingPlanApproval ? `
    <article class="card alert-card">
      <div class="card-row">
        <div class="card-title">待审批执行方案</div>
        <span class="pill pill-amber">等待确认</span>
      </div>
      ${meta.planPreview ? `<div class="artifact-preview">${esc(meta.planPreview.slice(0, 600))}${meta.planPreview.length > 600 ? '…' : ''}</div>` : ''}
      <input id="plan-feedback-input" class="text-input" type="text" placeholder="补充修改意见（可选）" value="${esc(state.planFeedback)}">
      <div class="btn-row">
        <button id="approve-plan-btn" class="btn-primary btn-block" type="button">批准方案并继续执行</button>
      </div>
    </article>
  ` : '';

  const approvalsHtml = pendingApprovals.length ? pendingApprovals.map(item => `
    <article class="card alert-card">
      <div class="card-row">
        <div class="card-title">操作审批 · ${esc(item.member_name || '成员')}</div>
        <span class="pill pill-amber">待审批</span>
      </div>
      <div class="card-body-text">动作：${esc(item.action || '')}
目标：${esc(item.target || '—')}</div>
      <div class="btn-grid-2">
        <button class="btn-danger btn-sm" type="button" data-resolve-approval="${esc(item.id)}" data-decision="DENIED">拒绝</button>
        <button class="btn-primary btn-sm" type="button" data-resolve-approval="${esc(item.id)}" data-decision="APPROVED_ONCE">仅本次允许</button>
      </div>
    </article>
  `).join('') : '';

  const activeProjectBlockers = Array.from(state.alerts.active.values())
    .filter(b => b.projectId === pid && !b.resolvedAt && !state.alerts.resolved.has(b.id));

  const blockersBannerHtml = activeProjectBlockers.length ? activeProjectBlockers.map(b => {
    const km = BLOCKER_KIND_META[b.kind] || BLOCKER_KIND_META.error;
    return `
      <article class="card blocker-banner-card" data-kind="${esc(b.kind)}">
        <div class="card-row">
          <div class="card-title">${esc(b.title)}</div>
          <span class="pill ${km.pillCls}">${esc(km.badge)}</span>
        </div>
        <p class="card-body-text">${esc((b.detail || '').slice(0, 200))}</p>
        <div class="btn-row">
          <button class="btn-primary btn-sm" type="button" data-open-blocker="${esc(b.id)}">一键处理卡点</button>
        </div>
      </article>
    `;
  }).join('') : '';

  const memberStatuses = computeMemberStatuses(snap, run);
  const membersHtml = memberStatuses.length ? `
    <article class="card">
      <div class="card-row">
        <div class="card-title">团队成员状态（${memberStatuses.length}）</div>
        <span class="card-meta">${memberStatuses.filter(m => m.status === 'working').length} 执行中</span>
      </div>
      <div class="member-list">
        ${memberStatuses.map(m => `
          <div class="member-row status-${esc(m.status)}">
            <div class="member-main">
              <div class="member-head">
                <span class="member-dot ${esc(m.status)}" aria-hidden="true"></span>
                <span class="member-name">${esc(m.name)}</span>
                <span class="member-role">${esc(m.roleLabel)}${m.providerLabel ? ` · ${esc(m.providerLabel)}` : ''}</span>
              </div>
              ${m.taskText ? `<div class="member-task">${esc(m.taskText)}</div>` : ''}
            </div>
            <span class="pill ${m.status === 'working' ? 'pill-blue' : m.status === 'completed' ? 'pill-green' : m.status === 'blocked' ? 'pill-red' : 'pill-muted'}">${esc(m.statusLabel)}</span>
          </div>
        `).join('')}
      </div>
    </article>
  ` : '';

  const recentRunEvents = (snap.events || [])
    .filter(ev => ev.run_id === run.id && ev.text)
    .slice(-5)
    .reverse();
  const recentActivityHtml = recentRunEvents.length ? `
    <article class="card">
      <div class="card-row">
        <div class="card-title">最近动态</div>
        <span class="card-meta">最新 ${recentRunEvents.length} 条</span>
      </div>
      <div class="activity-list">
        ${recentRunEvents.map(ev => {
          const fromName = ev.kind === 'USER_STEER' ? '用户纠偏：'
            : ev.kind === 'USER_STEER_APPLIED' ? '纠偏已送达：'
            : ev.from_id && snap.memberNames?.[ev.from_id] ? `${snap.memberNames[ev.from_id]}：` : '';
          return `
            <div class="activity-item">
              <span class="activity-time">${esc(formatTime(ev.time).replace('今天 ', ''))}</span>
              <span class="activity-text">${esc(fromName)}${esc(String(ev.text || '').replace(/\s+/g, ' ').slice(0, 120))}</span>
            </div>
          `;
        }).join('')}
      </div>
    </article>
  ` : '';

  container.innerHTML = `
    <div class="section-header">
      <div class="section-title">当前轮次进度</div>
      <span class="section-sub">${esc(formatTime(run.started))}</span>
    </div>

    ${blockersBannerHtml}

    <article class="card">
      <div class="card-row">
        <div class="card-title">轮次状态</div>
        ${renderStatusPill(run.state)}
      </div>
      <p class="card-body-text">${esc(run.prompt)}</p>
      <div class="card-meta">
        权限：${esc(PERMISSION_LABELS[meta.permissionLevel] || meta.permissionLevel || '默认')}
        · 返工：第 ${Number(meta.reworkRound || 0)} 轮${meta.maxReworkRounds === null ? '（不限）' : ` / 最多 ${Number(meta.maxReworkRounds ?? 2)} 轮`}
      </div>
      ${deadline ? `<div class="card-meta"${deadline.targetMs ? ` data-deadline-countdown="${deadline.targetMs}" data-deadline-time="${esc(deadline.time)}"` : ''}>${esc(deadline.text)}</div>` : ''}
      <div class="quota-row">
        <div class="quota-row-head">
          <span>检查点进度${cpSummary?.phase ? ` · ${esc(cpSummary.phase)}` : ''}</span>
          <span>${totalSteps > 0 ? `${completedSteps} / ${totalSteps} 步` : `${stepPct}%`}</span>
        </div>
        <div class="progress-track">
          <div class="progress-fill" style="width:${stepPct}%"></div>
        </div>
      </div>
      ${stagesHtml}
      ${canPause ? `
        <form class="run-steer-form" id="run-steer-form">
          <input class="text-input" name="text" type="text" required maxlength="2000" aria-label="插话纠偏"
            placeholder="插话纠偏" value="${esc(state.steerDrafts.get(run.id) || '')}">
          <button type="submit" class="btn-secondary btn-sm" ${state.sendingSteers.has(run.id) ? 'disabled' : ''}>发送纠偏</button>
        </form>` : ''}
    </article>

    ${issueCardHtml}
    ${planApprovalHtml}
    ${approvalsHtml}
    ${membersHtml}

    <article class="card">
      <div class="card-row">
        <div class="card-title">实时 Token 预算</div>
        <span id="live-budget-pill" class="pill pill-green">${esc(selectedStop.label)}</span>
      </div>
      <div class="quota-row">
        <div class="quota-row-head">
          <span>已消耗 ${esc(formatTokens(spentTotal))}</span>
          <span>上限 ${esc(tokenBudget?.unlimited ? '无上限 ∞' : formatTokens(tokenBudget?.hardLimit))}</span>
        </div>
        <div class="progress-track">
          <div class="progress-fill ${budgetBarCls}" style="width:${tokenBudget?.unlimited ? 15 : Math.min(100, usagePct)}%"></div>
        </div>
      </div>
      ${canAdjustBudget ? `
        <div class="slider-wrap">
          <input
            id="live-budget-slider"
            class="range-input"
            type="range"
            min="0"
            max="${LIVE_BUDGET_STOPS.length - 1}"
            step="1"
            value="${sliderIndex}"
            aria-label="调整本轮 Token 预算"
          >
          <div class="card-row">
            <span class="card-meta">拖动调整本轮预算上限</span>
            <button id="apply-budget-btn" class="btn-secondary btn-sm" type="button">应用 ${esc(selectedStop.label)}</button>
          </div>
        </div>
      ` : '<div class="card-meta">该轮次已结束，无需调整预算。</div>'}
    </article>

    <article class="card">
      <div class="card-title">一键控制</div>
      <div class="btn-grid-2">
        <button id="run-pause-btn" class="btn-secondary" type="button" ${canPause ? '' : 'disabled'}>暂停</button>
        <button id="run-resume-btn" class="btn-primary" type="button" ${canResume ? '' : 'disabled'}>继续</button>
        <button id="run-stop-btn" class="btn-danger" type="button" ${canStop ? '' : 'disabled'}>停止</button>
        <button id="run-rework-btn" class="btn-secondary" type="button" ${canRework ? '' : 'disabled'}>再改 1 轮</button>
      </div>
      ${canRework ? `
        <input id="rework-feedback-input" class="text-input" type="text" placeholder="返工修改说明（可选，点「再改 1 轮」生效）" value="${esc(state.reworkFeedback)}">
      ` : ''}
    </article>

    ${recentActivityHtml}
  `;

  for (const btn of $$('[data-open-blocker]', container)) {
    btn.addEventListener('click', () => {
      const bid = btn.dataset.openBlocker;
      if (bid) refreshBlockerModal(bid);
    });
  }

  const steerForm = $('#run-steer-form', container);
  steerForm?.addEventListener('input', () => state.steerDrafts.set(run.id, steerForm.elements.text.value));
  steerForm?.addEventListener('submit', async event => {
    event.preventDefault();
    const text = steerForm.elements.text.value.trim();
    if (!text || state.sendingSteers.has(run.id)) return;
    state.sendingSteers.add(run.id);
    steerForm.querySelector('button').disabled = true;
    try {
      await apiFetch(`/api/projects/${encodeURIComponent(pid)}/runs/${encodeURIComponent(run.id)}/steer`, {
        method: 'POST', body: { text },
      });
      if (state.steerDrafts.get(run.id)?.trim() === text) state.steerDrafts.delete(run.id);
      showToast('纠偏已排队。');
      await loadProjectSnapshot(pid);
    } catch (err) {
      if (err.status !== 401) showToast(err.message || '发送纠偏失败。', true);
    } finally {
      state.sendingSteers.delete(run.id);
      if (state.activeProjectId === pid) renderCurrentTab();
    }
  });

  $('#plan-feedback-input', container)?.addEventListener('input', e => {
    state.planFeedback = e.target.value;
  });
  $('#rework-feedback-input', container)?.addEventListener('input', e => {
    state.reworkFeedback = e.target.value;
  });

  $('#approve-plan-btn', container)?.addEventListener('click', async () => {
    try {
      await apiFetch(`/api/projects/${encodeURIComponent(pid)}/runs/${encodeURIComponent(run.id)}/approve-plan`, {
        method: 'POST',
        body: { feedback: state.planFeedback.trim() || undefined },
      });
      state.planFeedback = '';
      showToast('已批准方案，任务继续执行。');
      await loadProjectSnapshot(pid);
      renderCurrentTab();
    } catch (err) {
      if (err.status !== 401) showToast(err.message || '批准方案失败。', true);
    }
  });

  for (const btn of $$('[data-resolve-approval]', container)) {
    btn.addEventListener('click', async () => {
      const approvalId = btn.dataset.resolveApproval;
      const decision = btn.dataset.decision;
      try {
        await apiFetch(`/api/projects/${encodeURIComponent(pid)}/approvals/${encodeURIComponent(approvalId)}/resolve`, {
          method: 'POST',
          body: { decision },
        });
        showToast(decision === 'APPROVED_ONCE' ? '已批准该操作。' : '已拒绝该操作。');
        await loadProjectSnapshot(pid);
        renderCurrentTab();
      } catch (err) {
        if (err.status !== 401) showToast(err.message || '审批提交失败。', true);
      }
    });
  }

  $('#live-budget-slider', container)?.addEventListener('input', e => {
    const idx = Number(e.target.value);
    state.budgetSliderDraft = { runId: run.id, stopIndex: idx };
    const nextStop = LIVE_BUDGET_STOPS[idx] || LIVE_BUDGET_STOPS[4];
    const pill = $('#live-budget-pill', container);
    if (pill) pill.textContent = nextStop.label;
    const applyBtn = $('#apply-budget-btn', container);
    if (applyBtn) applyBtn.textContent = `应用 ${nextStop.label}`;
  });

  $('#apply-budget-btn', container)?.addEventListener('click', async () => {
    const activeIdx = state.budgetSliderDraft?.runId === run.id ? state.budgetSliderDraft.stopIndex : sliderIndex;
    const stopToApply = LIVE_BUDGET_STOPS[activeIdx] || selectedStop;
    try {
      await apiFetch(`/api/projects/${encodeURIComponent(pid)}/runs/${encodeURIComponent(run.id)}/budget`, {
        method: 'POST',
        body: { hardLimit: stopToApply.value === null ? 'unlimited' : stopToApply.value },
      });
      state.budgetSliderDraft = null;
      showToast(`已调整预算为 ${stopToApply.label}`);
      await loadProjectSnapshot(pid);
      renderCurrentTab();
    } catch (err) {
      if (err.status !== 401) showToast(err.message || '调整预算失败。', true);
    }
  });

  $('#run-pause-btn', container)?.addEventListener('click', async () => {
    try {
      await apiFetch(`/api/projects/${encodeURIComponent(pid)}/runs/${encodeURIComponent(run.id)}/pause`, {
        method: 'POST',
        body: {},
      });
      showToast('已发送暂停请求。');
      await loadProjectSnapshot(pid);
      renderCurrentTab();
    } catch (err) {
      if (err.status !== 401) showToast(err.message || '暂停失败。', true);
    }
  });

  $('#run-resume-btn', container)?.addEventListener('click', async () => {
    try {
      await apiFetch(`/api/projects/${encodeURIComponent(pid)}/runs/${encodeURIComponent(run.id)}/resume`, {
        method: 'POST',
        body: {},
      });
      showToast('已继续执行当前轮次。');
      await loadProjectSnapshot(pid);
      renderCurrentTab();
    } catch (err) {
      if (err.status !== 401) showToast(err.message || '继续执行失败。', true);
    }
  });

  $('#run-stop-btn', container)?.addEventListener('click', () => {
    openConfirmSheet({
      title: '停止当前轮次？',
      message: '停止后会立即中止当前正在执行的步骤，已保存的检查点仍可后续恢复。',
      confirmLabel: '确认停止',
      danger: true,
      onConfirm: async () => {
        try {
          await apiFetch(`/api/projects/${encodeURIComponent(pid)}/runs/${encodeURIComponent(run.id)}/stop`, {
            method: 'POST',
            body: {},
          });
          showToast('已停止当前轮次。');
          await loadProjectSnapshot(pid);
          renderCurrentTab();
        } catch (err) {
          if (err.status !== 401) showToast(err.message || '停止失败。', true);
        }
      },
    });
  });

  $('#run-rework-btn', container)?.addEventListener('click', async () => {
    try {
      await apiFetch(`/api/projects/${encodeURIComponent(pid)}/runs/${encodeURIComponent(run.id)}/rework`, {
        method: 'POST',
        body: {
          extraRounds: 1,
          feedback: state.reworkFeedback.trim() || undefined,
        },
      });
      state.reworkFeedback = '';
      showToast('已发起再改 1 轮。');
      await loadProjectSnapshot(pid);
      renderCurrentTab();
    } catch (err) {
      if (err.status !== 401) showToast(err.message || '发起返工失败。', true);
    }
  });
}

function renderDispatchTab(container) {
  if (!state.projects.length) {
    container.innerHTML = '<div class="empty-state">请先在电脑端新建项目，再通过手机端发任务。</div>';
    return;
  }

  const d = state.dispatch;
  const targetProject = state.projects.find(p => p.id === state.activeProjectId) || state.projects[0];
  const budgetStop = DISPATCH_BUDGET_STOPS[d.budgetStopIndex] || DISPATCH_BUDGET_STOPS[0];
  const deadlinePresets = [
    { label: '不限时', value: '' },
    { label: '15 分钟', value: '15' },
    { label: '30 分钟', value: '30' },
    { label: '60 分钟', value: '60' },
    { label: '120 分钟', value: '120' },
  ];

  container.innerHTML = `
    <div class="section-header">
      <div class="section-title">发送新任务</div>
      <span class="section-sub">直连当前项目团队</span>
    </div>

    <form id="dispatch-form" class="card form-stack">
      <div class="form-field">
        <label class="field-label" for="dispatch-project">目标项目</label>
        <select id="dispatch-project" class="select-input">
          ${state.projects.map(p => `<option value="${esc(p.id)}" ${p.id === state.activeProjectId ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
        </select>
        ${targetProject ? `
          <div class="perm-desc">${targetProject.workMode === 'work' ? '工作模式 · 隔离副本安全写入与测试' : '对话模式 · 仅规划、分析与协作讨论'}</div>
        ` : ''}
      </div>

      <div class="form-field">
        <div class="brief-toolbar">
          <label class="field-label" for="dispatch-prompt" style="margin-top:0">大白话 / 任务单内容</label>
          <div class="btn-row">
            ${d.briefConverted && d.rawPrompt ? `
              <button id="dispatch-restore-raw-btn" class="btn-ghost btn-sm" type="button">还原大白话</button>
            ` : ''}
            <button id="dispatch-draft-brief-btn" class="btn-secondary btn-sm" type="button" ${d.draftingBrief || d.submitting ? 'disabled' : ''}>
              ${d.draftingBrief ? '正在整理任务单…' : '一键转任务单'}
            </button>
          </div>
        </div>
        <textarea id="dispatch-prompt" class="textarea-input" placeholder="直接说大白话就行，点右上角「一键转任务单」自动补齐上下文与验收标准，或直接发送…" required>${esc(d.prompt)}</textarea>
        ${d.briefQuestions.length ? `
          <div class="brief-questions">
            <div class="brief-questions-title">待确认补充（可选直接改在上方）：</div>
            <ul>${d.briefQuestions.map(q => `<li>${esc(q)}</li>`).join('')}</ul>
          </div>
        ` : ''}
      </div>

      <details class="form-field">
        <summary class="card-row">
          <span class="field-label">用量上限（可选）</span>
          <span id="dispatch-budget-pill" class="pill pill-green">${esc(budgetStop.label)}</span>
        </summary>
        <div class="chip-group">
          ${DISPATCH_BUDGET_STOPS.map((stop, idx) => `
            <button class="chip ${d.budgetStopIndex === idx ? 'active' : ''}" type="button" data-budget-stop="${idx}">
              ${esc(stop.label)}
            </button>
          `).join('')}
        </div>
        <input
          id="dispatch-budget"
          class="range-input"
          type="range"
          min="0"
          max="${DISPATCH_BUDGET_STOPS.length - 1}"
          step="1"
          value="${d.budgetStopIndex}" aria-label="用量上限"
        >
      </details>

      <div class="form-field">
        <span class="field-label">权限挡位</span>
        <div class="chip-group">
          ${['read_only', 'research', 'workspace', 'full_access'].map(level => `
            <button class="chip ${d.permissionLevel === level ? 'active' : ''}" type="button" data-perm="${level}">
              ${esc(PERMISSION_LABELS[level])}
            </button>
          `).join('')}
        </div>
        <div class="perm-desc">${esc(PERMISSION_DESCRIPTIONS[d.permissionLevel] || '')}</div>
      </div>

      <div class="form-row-2">
        <div class="form-field">
          <label class="field-label" for="dispatch-rework">返工轮次</label>
          <select id="dispatch-rework" class="select-input">
            <option value="0" ${d.maxReworkRounds === '0' ? 'selected' : ''}>0 轮（不自动返工）</option>
            <option value="1" ${d.maxReworkRounds === '1' ? 'selected' : ''}>最多 1 轮</option>
            <option value="2" ${d.maxReworkRounds === '2' ? 'selected' : ''}>最多 2 轮（默认）</option>
            <option value="3" ${d.maxReworkRounds === '3' ? 'selected' : ''}>最多 3 轮</option>
            <option value="5" ${d.maxReworkRounds === '5' ? 'selected' : ''}>最多 5 轮</option>
            <option value="unlimited" ${d.maxReworkRounds === 'unlimited' ? 'selected' : ''}>无上限</option>
          </select>
        </div>

        <div class="form-field">
          <label class="field-label" for="dispatch-deadline">闹钟时限（分钟）</label>
          <input
            id="dispatch-deadline"
            class="text-input"
            type="number"
            inputmode="numeric"
            min="1"
            max="1440"
            placeholder="留空不限时"
            value="${esc(d.deadlineMinutes)}"
          >
        </div>
      </div>

      <div class="chip-group">
        ${deadlinePresets.map(p => `
          <button class="chip ${String(d.deadlineMinutes) === p.value ? 'active' : ''}" type="button" data-deadline-preset="${p.value}">
            ${esc(p.label)}
          </button>
        `).join('')}
      </div>

      <div class="card-row">
        <div>
          <div style="font-size:14px;font-weight:600">执行前先审批方案</div>
          <div class="card-meta">总负责人出方案后暂停，等你手机确认</div>
        </div>
        <button
          id="dispatch-plan-switch"
          class="ios-switch"
          type="button"
          role="switch"
          aria-checked="${d.requirePlanApproval ? 'true' : 'false'}"
          aria-label="执行前先审批方案"
        ></button>
      </div>

      <button id="dispatch-submit" class="btn-primary btn-block" type="submit" ${d.submitting ? 'disabled' : ''}>
        ${d.submitting ? '正在发送…' : '一键发任务'}
      </button>
    </form>
  `;

  $('#dispatch-project', container)?.addEventListener('change', e => {
    setActiveProjectId(e.target.value, true);
    updateTopBar();
    void loadProjectSnapshot(e.target.value).then(() => renderCurrentTab()).catch(() => {});
  });
  $('#dispatch-prompt', container)?.addEventListener('input', e => {
    d.prompt = e.target.value;
  });
  $('#dispatch-restore-raw-btn', container)?.addEventListener('click', () => {
    if (!d.rawPrompt) return;
    d.prompt = d.rawPrompt;
    d.briefConverted = false;
    d.briefQuestions = [];
    renderCurrentTab();
    showToast('已还原大白话原文。');
  });
  $('#dispatch-draft-brief-btn', container)?.addEventListener('click', async () => {
    const pid = state.activeProjectId;
    const rawText = d.prompt.trim();
    if (!pid) return showToast('请先选择目标项目。', true);
    if (!rawText) return showToast('请先输入几句大白话需求。', true);
    if (!d.briefConverted) d.rawPrompt = rawText;
    const reqSeq = ++d.draftBriefSeq;
    d.draftingBrief = true;
    renderCurrentTab();
    try {
      const res = await apiFetch(`/api/projects/${encodeURIComponent(pid)}/draft-brief`, {
        method: 'POST',
        body: { prompt: rawText },
      });
      if (reqSeq !== d.draftBriefSeq || state.activeProjectId !== pid) return;
      if (typeof res?.brief === 'string' && res.brief.trim()) {
        d.prompt = res.brief.trim();
        d.briefConverted = true;
        d.briefQuestions = Array.isArray(res.openQuestions) ? res.openQuestions.filter(Boolean) : [];
        showToast(res.usedModel ? '已由总负责人转为结构化任务单。' : '已结合项目信息生成结构化任务单。');
      } else {
        showToast('未能生成任务单，请直接编辑后发送。', true);
      }
    } catch (err) {
      if (reqSeq !== d.draftBriefSeq || state.activeProjectId !== pid) return;
      if (err.status !== 401) showToast(err.message || '转任务单失败，请稍后重试。', true);
    } finally {
      if (reqSeq === d.draftBriefSeq) {
        d.draftingBrief = false;
        renderCurrentTab();
      }
    }
  });
  for (const btn of $$('[data-budget-stop]', container)) {
    btn.addEventListener('click', () => {
      d.budgetStopIndex = Number(btn.dataset.budgetStop);
      renderCurrentTab();
    });
  }
  $('#dispatch-budget', container)?.addEventListener('input', e => {
    d.budgetStopIndex = Number(e.target.value);
    const nextStop = DISPATCH_BUDGET_STOPS[d.budgetStopIndex] || DISPATCH_BUDGET_STOPS[0];
    const pill = $('#dispatch-budget-pill', container);
    if (pill) pill.textContent = nextStop.label;
    for (const chip of $$('[data-budget-stop]', container)) {
      chip.classList.toggle('active', Number(chip.dataset.budgetStop) === d.budgetStopIndex);
    }
  });
  for (const btn of $$('[data-perm]', container)) {
    btn.addEventListener('click', () => {
      d.permissionLevel = btn.dataset.perm;
      renderCurrentTab();
    });
  }
  $('#dispatch-rework', container)?.addEventListener('change', e => {
    d.maxReworkRounds = e.target.value;
  });
  $('#dispatch-deadline', container)?.addEventListener('input', e => {
    d.deadlineMinutes = e.target.value;
  });
  for (const btn of $$('[data-deadline-preset]', container)) {
    btn.addEventListener('click', () => {
      d.deadlineMinutes = btn.dataset.deadlinePreset;
      renderCurrentTab();
    });
  }
  $('#dispatch-plan-switch', container)?.addEventListener('click', () => {
    d.requirePlanApproval = !d.requirePlanApproval;
    renderCurrentTab();
  });

  $('#dispatch-form', container)?.addEventListener('submit', async e => {
    e.preventDefault();
    const pid = state.activeProjectId;
    const prompt = d.prompt.trim();
    if (!pid) return showToast('请先选择目标项目。', true);
    if (!prompt) return showToast('请先输入任务内容。', true);

    const stop = DISPATCH_BUDGET_STOPS[d.budgetStopIndex] || DISPATCH_BUDGET_STOPS[0];
    const deadlineNum = d.deadlineMinutes === '' ? null : Number(d.deadlineMinutes);
    if (deadlineNum !== null && (!Number.isFinite(deadlineNum) || deadlineNum < 1 || deadlineNum > 1440)) {
      return showToast('闹钟时限请输入 1 到 1440 之间的分钟数。', true);
    }

    const payload = {
      prompt,
      budgetTier: stop.tier,
      ...(stop.customTokenBudget != null ? { customTokenBudget: stop.customTokenBudget } : {}),
      permissionLevel: d.permissionLevel,
      maxReworkRounds: d.maxReworkRounds === 'unlimited' ? null : Number(d.maxReworkRounds),
      ...(d.requirePlanApproval ? { requirePlanApproval: true } : {}),
      ...(deadlineNum ? { deadlineMinutes: Math.round(deadlineNum) } : {}),
    };

    d.submitting = true;
    renderCurrentTab();
    try {
      await apiFetch(`/api/projects/${encodeURIComponent(pid)}/runs`, {
        method: 'POST',
        body: payload,
      });
      d.prompt = '';
      d.rawPrompt = '';
      d.briefConverted = false;
      d.briefQuestions = [];
      d.submitting = false;
      showToast('任务已发出，正在跳转到进度页。');
      await loadProjectSnapshot(pid);
      switchTab('progress');
    } catch (err) {
      d.submitting = false;
      renderCurrentTab();
      if (err.status !== 401) showToast(err.message || '发送任务失败。', true);
    }
  });
}

function scheduleFreqLabel(item) {
  if (item.scheduleType === 'once') {
    return `单次 · ${item.onceAt ? formatTime(item.onceAt) : item.timeHhmm}`;
  }
  if (item.scheduleType === 'weekly') {
    const days = (item.weekdays || []).map(w => WEEKDAY_LABELS[w] || w).join('、');
    return `每周 ${days} ${item.timeHhmm}`;
  }
  return `每天 ${item.timeHhmm}`;
}

function openCreateScheduleSheet(pid) {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
  const now = new Date();
  const pad = n => String(n).padStart(2, '0');
  const todayStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const draft = {
    action: 'start',
    scheduleType: 'daily',
    timeHhmm: '09:00',
    onceDate: todayStr,
    weekdays: [1, 2, 3, 4, 5],
    name: '',
    prompt: '',
    budgetTier: 'standard',
    permissionLevel: 'workspace',
    maxReworkRounds: '2',
    deadlineMinutes: '',
  };

  function renderForm(root) {
    root.innerHTML = `
      <form id="new-schedule-form" class="form-stack">
        <div class="form-row-2">
          <div class="form-field">
            <label class="field-label" for="sc-action">执行动作</label>
            <select id="sc-action" class="select-input">
              <option value="start" ${draft.action === 'start' ? 'selected' : ''}>定时开始任务</option>
              <option value="stop" ${draft.action === 'stop' ? 'selected' : ''}>闹钟定时停止</option>
            </select>
          </div>
          <div class="form-field">
            <label class="field-label" for="sc-type">触发频率</label>
            <select id="sc-type" class="select-input">
              <option value="once" ${draft.scheduleType === 'once' ? 'selected' : ''}>单次</option>
              <option value="daily" ${draft.scheduleType === 'daily' ? 'selected' : ''}>每天</option>
              <option value="weekly" ${draft.scheduleType === 'weekly' ? 'selected' : ''}>每周</option>
            </select>
          </div>
        </div>

        <div class="form-row-2">
          ${draft.scheduleType === 'once' ? `
            <div class="form-field">
              <label class="field-label" for="sc-date">日期</label>
              <input id="sc-date" class="text-input" type="date" value="${esc(draft.onceDate)}" required>
            </div>
          ` : ''}
          <div class="form-field">
            <label class="field-label" for="sc-time">时间（HH:MM）</label>
            <input id="sc-time" class="text-input" type="time" value="${esc(draft.timeHhmm)}" required>
          </div>
        </div>

        ${draft.scheduleType === 'weekly' ? `
          <div class="form-field">
            <span class="field-label">重复星期</span>
            <div class="chip-group">
              ${WEEKDAY_LABELS.map((label, idx) => `
                <button class="chip ${draft.weekdays.includes(idx) ? 'active' : ''}" type="button" data-wd="${idx}">
                  ${label}
                </button>
              `).join('')}
            </div>
          </div>
        ` : ''}

        <div class="form-field">
          <label class="field-label" for="sc-name">规则名称（可选）</label>
          <input id="sc-name" class="text-input" type="text" maxlength="80" placeholder="留空自动生成" value="${esc(draft.name)}">
        </div>

        ${draft.action === 'start' ? `
          <div class="form-field">
            <label class="field-label" for="sc-prompt">定时任务内容</label>
            <textarea id="sc-prompt" class="textarea-input" placeholder="到达时间后自动发送给团队的任务…" required>${esc(draft.prompt)}</textarea>
          </div>

          <div class="form-row-2">
            <div class="form-field">
              <label class="field-label" for="sc-budget">预算挡位</label>
              <select id="sc-budget" class="select-input">
                <option value="lean" ${draft.budgetTier === 'lean' ? 'selected' : ''}>精简</option>
                <option value="standard" ${draft.budgetTier === 'standard' ? 'selected' : ''}>标准</option>
                <option value="deep" ${draft.budgetTier === 'deep' ? 'selected' : ''}>深度</option>
              </select>
            </div>
            <div class="form-field">
              <label class="field-label" for="sc-perm">权限挡位</label>
              <select id="sc-perm" class="select-input">
                <option value="read_only" ${draft.permissionLevel === 'read_only' ? 'selected' : ''}>只读</option>
                <option value="research" ${draft.permissionLevel === 'research' ? 'selected' : ''}>调研</option>
                <option value="workspace" ${draft.permissionLevel === 'workspace' ? 'selected' : ''}>工作区</option>
                <option value="full_access" ${draft.permissionLevel === 'full_access' ? 'selected' : ''}>完全权限</option>
              </select>
            </div>
          </div>

          <div class="form-row-2">
            <div class="form-field">
              <label class="field-label" for="sc-rework">返工轮次</label>
              <select id="sc-rework" class="select-input">
                <option value="0" ${draft.maxReworkRounds === '0' ? 'selected' : ''}>0 轮</option>
                <option value="1" ${draft.maxReworkRounds === '1' ? 'selected' : ''}>最多 1 轮</option>
                <option value="2" ${draft.maxReworkRounds === '2' ? 'selected' : ''}>最多 2 轮</option>
                <option value="3" ${draft.maxReworkRounds === '3' ? 'selected' : ''}>最多 3 轮</option>
                <option value="unlimited" ${draft.maxReworkRounds === 'unlimited' ? 'selected' : ''}>无上限</option>
              </select>
            </div>
            <div class="form-field">
              <label class="field-label" for="sc-deadline">闹钟时限（分）</label>
              <input id="sc-deadline" class="text-input" type="number" inputmode="numeric" min="1" max="1440" placeholder="可选" value="${esc(draft.deadlineMinutes)}">
            </div>
          </div>
        ` : ''}

        <button id="sc-save-btn" class="btn-primary btn-block" type="submit">保存定时规则</button>
      </form>
    `;

    $('#sc-action', root)?.addEventListener('change', e => { draft.action = e.target.value; renderForm(root); });
    $('#sc-type', root)?.addEventListener('change', e => { draft.scheduleType = e.target.value; renderForm(root); });
    $('#sc-date', root)?.addEventListener('change', e => { draft.onceDate = e.target.value; });
    $('#sc-time', root)?.addEventListener('change', e => { draft.timeHhmm = e.target.value; });
    $('#sc-name', root)?.addEventListener('input', e => { draft.name = e.target.value; });
    $('#sc-prompt', root)?.addEventListener('input', e => { draft.prompt = e.target.value; });
    $('#sc-budget', root)?.addEventListener('change', e => { draft.budgetTier = e.target.value; });
    $('#sc-perm', root)?.addEventListener('change', e => { draft.permissionLevel = e.target.value; });
    $('#sc-rework', root)?.addEventListener('change', e => { draft.maxReworkRounds = e.target.value; });
    $('#sc-deadline', root)?.addEventListener('input', e => { draft.deadlineMinutes = e.target.value; });

    for (const btn of $$('[data-wd]', root)) {
      btn.addEventListener('click', () => {
        const w = Number(btn.dataset.wd);
        if (draft.weekdays.includes(w)) {
          draft.weekdays = draft.weekdays.filter(x => x !== w);
        } else {
          draft.weekdays = [...draft.weekdays, w].sort((a, b) => a - b);
        }
        renderForm(root);
      });
    }

    $('#new-schedule-form', root)?.addEventListener('submit', async e => {
      e.preventDefault();
      if (draft.scheduleType === 'weekly' && !draft.weekdays.length) {
        return showToast('每周定时请至少选择一天。', true);
      }
      if (draft.action === 'start' && !draft.prompt.trim()) {
        return showToast('请填写定时任务内容。', true);
      }
      const timeHhmm = (draft.timeHhmm || '').slice(0, 5);
      let onceAt = null;
      if (draft.scheduleType === 'once') {
        const dt = new Date(`${draft.onceDate}T${timeHhmm}:00`);
        if (Number.isNaN(dt.getTime())) return showToast('请选择有效的日期与时间。', true);
        onceAt = dt.toISOString();
      }
      const autoName = draft.name.trim()
        || `${draft.scheduleType === 'once' ? '单次' : draft.scheduleType === 'weekly' ? '每周' : '每天'} ${timeHhmm} ${draft.action === 'stop' ? '停止任务' : '开始任务'}`;
      const deadlineNum = draft.deadlineMinutes ? Number(draft.deadlineMinutes) : null;
      const payload = {
        name: autoName,
        action: draft.action,
        scheduleType: draft.scheduleType,
        timeHhmm,
        weekdays: draft.scheduleType === 'weekly' ? draft.weekdays : [],
        onceAt,
        timezone: tz,
        prompt: draft.action === 'start' ? draft.prompt.trim() : '',
        options: draft.action === 'start' ? {
          budgetTier: draft.budgetTier,
          permissionLevel: draft.permissionLevel,
          maxReworkRounds: draft.maxReworkRounds === 'unlimited' ? null : Number(draft.maxReworkRounds),
          ...(deadlineNum ? { deadlineMinutes: Math.round(deadlineNum) } : {}),
        } : {},
        enabled: true,
      };

      const saveBtn = $('#sc-save-btn', root);
      if (saveBtn) saveBtn.disabled = true;
      try {
        await apiFetch(`/api/projects/${encodeURIComponent(pid)}/schedules`, {
          method: 'POST',
          body: payload,
        });
        closeSheet();
        showToast(`已创建规则「${autoName}」。`);
        await loadSchedules(pid);
        renderCurrentTab();
      } catch (err) {
        if (saveBtn) saveBtn.disabled = false;
        if (err.status !== 401) showToast(err.message || '保存定时规则失败。', true);
      }
    });
  }

  openSheet('新建定时 / 闹钟规则', '', renderForm);
}

function renderSchedulesTab(container) {
  // Refreshes can finish between editing the title and tapping Add. Keep the existing form
  // (including its submit handler) and defer the redraw while a field has focus.
  const previousForm = $('#reminder-form', container);
  if (previousForm?.contains(document.activeElement) && isEditingInTab()) {
    state.pendingTabRender = true;
    return;
  }
  const pid = state.activeProjectId;
  if (!pid) {
    container.innerHTML = remindersCardHtml() + '<div class="empty-state">请先选择一个项目。</div>';
    bindReminderControls(container, previousForm);
    return;
  }
  const items = state.schedules.get(pid) || [];

  const listHtml = items.length ? items.map(item => `
    <article class="card">
      <div class="card-row">
        <div style="min-width:0">
          <div class="card-title">${esc(item.name)}</div>
          <div class="card-meta">${esc(scheduleFreqLabel(item))}</div>
        </div>
        <button
          class="ios-switch"
          type="button"
          role="switch"
          aria-checked="${item.enabled ? 'true' : 'false'}"
          aria-label="开关规则 ${esc(item.name)}"
          data-toggle-schedule="${esc(item.id)}"
        ></button>
      </div>
      <div class="card-row">
        <span class="pill ${item.action === 'stop' ? 'pill-amber' : 'pill-green'}">
          ${item.action === 'stop' ? '闹钟停止' : '定时开始'}
        </span>
        <span class="card-meta">下次：${item.enabled && item.nextFireAt ? esc(formatTime(item.nextFireAt)) : '未启用'}</span>
      </div>
      ${taskPromptHtml(item.prompt)}
      <div class="btn-row">
        <button class="btn-ghost btn-sm" type="button" data-trigger-schedule="${esc(item.id)}">立即触发</button>
        <button class="btn-danger btn-sm" type="button" data-delete-schedule="${esc(item.id)}">删除</button>
      </div>
    </article>
  `).join('') : `
    <div class="empty-state">
      当前项目还没有定时或闹钟规则。<br>点击上方「新建规则」即可添加。
    </div>
  `;

  container.innerHTML = `
    ${remindersCardHtml()}
    <div class="section-header">
      <div class="section-title">定时与闹钟（${items.length}）</div>
      <button id="create-schedule-btn" class="btn-primary btn-sm" type="button">+ 新建规则</button>
    </div>
    ${listHtml}
  `;
  bindReminderControls(container, previousForm);

  $('#create-schedule-btn', container)?.addEventListener('click', () => openCreateScheduleSheet(pid));

  for (const sw of $$('[data-toggle-schedule]', container)) {
    sw.addEventListener('click', async () => {
      const sid = sw.dataset.toggleSchedule;
      const target = items.find(x => x.id === sid);
      if (!target) return;
      try {
        await apiFetch(`/api/projects/${encodeURIComponent(pid)}/schedules/${encodeURIComponent(sid)}/update`, {
          method: 'POST',
          body: { enabled: !target.enabled },
        });
        showToast(!target.enabled ? '已开启定时规则。' : '已关闭定时规则。');
        await loadSchedules(pid);
        renderCurrentTab();
      } catch (err) {
        if (err.status !== 401) showToast(err.message || '切换开关失败。', true);
      }
    });
  }

  for (const btn of $$('[data-trigger-schedule]', container)) {
    btn.addEventListener('click', async () => {
      const sid = btn.dataset.triggerSchedule;
      try {
        const res = await apiFetch(`/api/projects/${encodeURIComponent(pid)}/schedules/${encodeURIComponent(sid)}/trigger`, {
          method: 'POST',
          body: {},
        });
        showToast(res?.message || '已手动触发规则。');
        await loadSchedules(pid);
        renderCurrentTab();
      } catch (err) {
        if (err.status !== 401) showToast(err.message || '触发规则失败。', true);
      }
    });
  }

  for (const btn of $$('[data-delete-schedule]', container)) {
    btn.addEventListener('click', () => {
      const sid = btn.dataset.deleteSchedule;
      const target = items.find(x => x.id === sid);
      openConfirmSheet({
        title: '删除定时规则？',
        message: `确定删除「${target?.name || '该规则'}」吗？删除后不会再自动触发。`,
        confirmLabel: '确认删除',
        danger: true,
        onConfirm: async () => {
          try {
            await apiFetch(`/api/projects/${encodeURIComponent(pid)}/schedules/${encodeURIComponent(sid)}/delete`, {
              method: 'POST',
              body: {},
            });
            showToast('已删除定时规则。');
            await loadSchedules(pid);
            renderCurrentTab();
          } catch (err) {
            if (err.status !== 401) showToast(err.message || '删除规则失败。', true);
          }
        },
      });
    });
  }
}

// Reminders shared with the computer: same list, same countdown (server clock), dismissed everywhere at once.
async function loadReminders() {
  try {
    const data = await apiFetch('/api/reminders');
    state.reminderOffset = Date.parse(data.now) - Date.now();
    state.reminders = data.reminders;
  } catch (err) {
    if (err.status === 401) throw err;
    state.reminders = state.reminders || [];
    return;
  }
  // Each reminder pops up once on this phone per due time.
  let seen;
  try { seen = new Set(JSON.parse(localStorage.getItem('mesh.remindersSeen') || '[]')); } catch { seen = new Set(); }
  for (const item of state.reminders) {
    const key = item.id + '@' + item.dueAt;
    if (reminderTarget(item) <= Date.now() && !seen.has(key)) {
      seen.add(key);
      showToast('⏰ 提醒：' + item.title);
    }
  }
  try {
    localStorage.setItem('mesh.remindersSeen', JSON.stringify([...seen].filter(key => state.reminders.some(item => key === item.id + '@' + item.dueAt))));
  } catch {}
}

function reminderTarget(item) {
  return Date.parse(item.dueAt) - (state.reminderOffset || 0);
}

function remindersCardHtml() {
  const list = state.reminders || [];
  const rows = list.map(item => {
    const target = reminderTarget(item);
    const due = target <= Date.now();
    return `<div class="reminder-row ${due ? 'is-due' : ''}">
      <div style="min-width:0">
        <div class="card-title">${esc(item.title)}</div>
        <div class="card-meta">${esc(formatTime(item.dueAt))} · <span ${due ? '' : `data-reminder-countdown="${target}"`}>${esc(due ? '已到时间' : formatClockCountdown(target - Date.now()))}</span></div>
      </div>
      <div class="btn-row">
        ${due ? `<button class="btn-ghost btn-sm" type="button" data-reminder-act="snooze" data-reminder-target="${esc(item.id)}">10 分钟后</button>` : ''}
        <button class="btn-ghost btn-sm" type="button" data-reminder-act="${due ? 'dismiss' : 'delete'}" data-reminder-target="${esc(item.id)}">${due ? '关掉' : '删除'}</button>
      </div>
    </div>`;
  }).join('');
  return `<article class="card" id="reminders-card">
    <div class="card-row"><div class="card-title">⏰ 提醒（${list.length} 个）</div><span class="card-meta">与电脑共用</span></div>
    ${rows || '<div class="card-meta">还没有提醒。</div>'}
    <form id="reminder-form" class="run-steer-form">
      <input class="text-input" name="title" type="text" required maxlength="120" placeholder="提醒内容" aria-label="提醒内容">
      <input class="text-input reminder-minutes" name="minutes" type="number" min="1" max="43200" value="30" aria-label="多少分钟后">
      <button type="submit" class="btn-secondary btn-sm">添加</button>
    </form>
  </article>`;
}

function bindReminderControls(container, previousForm) {
  const form = previousForm ? null : $('#reminder-form', container);
  if (previousForm) $('#reminder-form', container).replaceWith(previousForm);
  form?.addEventListener('submit', async event => {
    event.preventDefault();
    const button = form.querySelector('button[type=submit]');
    if (button.disabled) return;
    const data = new FormData(form);
    button.disabled = true;
    try {
      await apiFetch('/api/reminders', { method: 'POST', body: { title: String(data.get('title') || ''), minutes: Number(data.get('minutes')) } });
      const current = new FormData(form);
      if (current.get('title') === data.get('title') && current.get('minutes') === data.get('minutes')) form.reset();
      showToast('已添加提醒，电脑上也能看到。');
      await loadReminders();
      renderCurrentTab();
    } catch (err) {
      if (err.status !== 401) showToast(err.message || '添加提醒失败。', true);
    } finally { button.disabled = false; }
  });
  for (const btn of $$('[data-reminder-act]', container)) {
    btn.addEventListener('click', async () => {
      const action = btn.dataset.reminderAct;
      if (!['snooze', 'dismiss', 'delete'].includes(action)) return;
      try {
        await apiFetch(`/api/reminders/${encodeURIComponent(btn.dataset.reminderTarget)}/${action}`, { method: 'POST', body: action === 'snooze' ? { minutes: 10 } : {} });
        await loadReminders();
        renderCurrentTab();
      } catch (err) {
        if (err.status !== 401) showToast(err.message || '操作失败。', true);
      }
    });
  }
}

function tickReminderCountdowns(nowMs = Date.now()) {
  let crossed = false;
  for (const el of document.querySelectorAll('[data-reminder-countdown]')) {
    const target = Number(el.dataset.reminderCountdown);
    if (!Number.isFinite(target)) continue;
    if (target <= nowMs) crossed = true;
    el.textContent = formatClockCountdown(target - nowMs);
  }
  if (crossed && state.auth === 'authenticated') void loadReminders().then(() => { if (state.activeTab === 'schedules' && !isEditingInTab()) renderCurrentTab(); }).catch(() => {});
}

// A long task requirement is shortened on the card, and one tap shows all of it (native <details>, no hidden text).
function taskPromptHtml(prompt, limit = 140) {
  const text = String(prompt || '');
  if (!text.trim()) return '';
  if (text.length <= limit) return `<div class="card-body-text">${esc(text)}</div>`;
  return `<details class="task-prompt-details">
    <summary><span class="card-body-text task-prompt-short">${esc(text.slice(0, limit))}…</span> <span class="task-prompt-more">展开完整要求</span><span class="task-prompt-less">收起</span></summary>
    <div class="card-body-text">${esc(text)}</div>
  </details>`;
}

// Mirrors quotaState from /api/accounts?quota=1. "Unsupported" (provider has no live query) and "failed" (this
// reading failed) are different messages, and neither is ever shown as exhausted.
const MOBILE_QUOTA_STATE_TEXT = {
  unsupported: '供应商不支持实时额度查询（不代表额度耗尽）',
  failed: '实时额度查询暂时失败，稍后重试（不代表额度耗尽）',
  payg: '按量付费：没有订阅额度窗口',
  local: '本机运行：不消耗云端额度',
  offline: '账号未连接，暂无法读取额度',
  exhausted: '官方额度已用尽',
};

function mobileQuotaState(acc) {
  if (acc?.quotaState) return acc.quotaState;
  if (acc?.status === 'quota_exhausted') return 'exhausted';
  if (acc?.billingType === 'payg') return 'payg';
  if (acc?.billingType === 'local') return 'local';
  if (acc?.quota) return 'ok';
  return ['codex', 'antigravity'].includes(acc?.providerId) ? 'failed' : 'unsupported';
}

function mobileQuotaStateText(acc) {
  const state = mobileQuotaState(acc);
  const text = MOBILE_QUOTA_STATE_TEXT[state] || MOBILE_QUOTA_STATE_TEXT.unsupported;
  // The server's reason is complete (what happened and that it is not exhaustion); the table is for older servers.
  return state !== 'ok' && acc?.quotaNote ? acc.quotaNote : text;
}

function accountStatusPill(status) {
  if (status === 'connected') return '<span class="pill pill-green">已连接</span>';
  if (status === 'quota_exhausted') return '<span class="pill pill-red">额度耗尽</span>';
  if (status === 'reauth_needed') return '<span class="pill pill-amber">需重授权</span>';
  return '<span class="pill pill-muted">未连接</span>';
}

async function performSafeLogout() {
  let serverRevoked = state.local;
  if (!serverRevoked) {
    try {
      await apiFetch('/api/mobile/logout', { method: 'POST', body: {}, allow401: true });
      serverRevoked = true;
    } catch (err) {
      if (err.status === 401) {
        serverRevoked = true;
      } else if (err.status === 404) {
        try {
          await apiFetch('/api/mobile/revoke', {
            method: 'POST',
            body: state.session?.id ? { sessionId: state.session.id } : { self: true },
            allow401: true,
          });
          serverRevoked = true;
        } catch (err2) {
          if (err2.status === 401) serverRevoked = true;
          else {
            showToast(err2.message || '退出请求未能送达电脑端，请重试或在电脑端手动撤销设备。', true);
            return;
          }
        }
      } else {
        showToast(err.message || '退出请求未能送达电脑端，请重试或在电脑端手动撤销设备。', true);
        return;
      }
    }
  }
  clearDeviceState();
  showPairScreen('已安全退出当前设备。如需再次使用，请重新输入 6 位配对码。', true);
}

function renderQuotaTab(container) {
  const visibleAccounts = state.accounts.filter(a => a.status !== 'disconnected');

  const accountsHtml = !state.accountsLoaded
    ? '<div class="empty-state">正在读取各 AI 账号实时额度…</div>'
    : visibleAccounts.length
      ? visibleAccounts.map(acc => {
        const windows = Array.isArray(acc.quota?.windows) ? acc.quota.windows : [];
        const barsHtml = windows.length ? windows.map(w => {
          const pct = typeof w.remainingPercent === 'number' ? Math.max(0, Math.min(100, Math.round(w.remainingPercent))) : null;
          const barCls = pct !== null && pct <= 15 ? 'danger' : pct !== null && pct <= 35 ? 'warn' : '';
          return `
            <div class="quota-row">
              <div class="quota-row-head">
                <span>${esc(w.label || '窗口')}</span>
                <span>${pct !== null ? `剩余 ${pct}%` : (w.exhausted ? '已耗尽' : '剩余未知（官方没有给出百分比）')}</span>
              </div>
              ${pct !== null ? `
                <div class="progress-track">
                  <div class="progress-fill ${barCls}" style="width:${pct}%"></div>
                </div>
              ` : ''}
            </div>
          `;
        }).join('') : `<div class="card-meta">${esc(mobileQuotaStateText(acc))}</div>`;

        return `
          <article class="card">
            <div class="card-row">
              <div style="min-width:0">
                <div class="card-title">${esc(acc.alias || acc.ownerName || acc.id)}</div>
                <div class="card-meta">
                  ${esc(PROVIDER_LABELS[acc.providerId] || acc.providerId)}
                  · ${esc(BILLING_LABELS[acc.billingType] || acc.billingType || '')}
                  ${acc.maskedEmail ? ` · ${esc(acc.maskedEmail)}` : ''}
                </div>
              </div>
              ${accountStatusPill(acc.status)}
            </div>
            ${barsHtml}
            ${acc.quota?.resetHint ? `<div class="card-meta">预计重置：${esc(formatTime(acc.quota.resetHint))}</div>` : ''}
          </article>
        `;
      }).join('')
      : '<div class="empty-state">暂无已连接的 AI 账号。</div>';

  const deviceCardHtml = `
    <div class="section-header">
      <div class="section-title">当前设备与安全</div>
      <span class="section-sub">MESH · 脉思 ${esc(state.version || MOBILE_VERSION)}</span>
    </div>
    <article class="card">
      <div class="card-row">
        <div class="card-title">${esc(state.session?.deviceName || (state.local ? '本机桌面预览' : '已配对设备'))}</div>
        <span class="pill ${state.local ? 'pill-blue' : 'pill-green'}">${state.local ? '本机回环免配对' : '局域网安全会话'}</span>
      </div>
      ${state.session?.createdAt ? `<div class="card-meta">配对时间：${esc(formatTime(state.session.createdAt))}</div>` : ''}
      ${state.session?.lastSeenAt ? `<div class="card-meta">最近活跃：${esc(formatTime(state.session.lastSeenAt))}</div>` : ''}
      ${state.local ? `
        <div class="card-meta">当前通过本机 127.0.0.1 预览移动界面，无需配对码。</div>
      ` : `
        <button id="safe-logout-btn" class="btn-danger btn-block" type="button">安全退出当前设备</button>
      `}
    </article>
  `;

  container.innerHTML = `
    <div class="section-header">
      <div class="section-title">AI 账号剩余额度（${visibleAccounts.length}）</div>
      <button id="reload-quota-btn" class="btn-ghost btn-sm" type="button">刷新额度</button>
    </div>
    ${accountsHtml}
    ${deviceCardHtml}
  `;

  $('#reload-quota-btn', container)?.addEventListener('click', async () => {
    try {
      await loadAccounts();
      renderCurrentTab();
      showToast('已刷新账号额度。');
    } catch (err) {
      if (err.status !== 401) showToast(err.message || '刷新额度失败。', true);
    }
  });

  $('#safe-logout-btn', container)?.addEventListener('click', () => {
    openConfirmSheet({
      title: '安全退出当前设备？',
      message: '退出后会撤销当前 iPhone 的会话令牌，下次访问需重新在电脑端获取 6 位配对码。',
      confirmLabel: '确认退出',
      danger: true,
      onConfirm: performSafeLogout,
    });
  });
}

function renderCurrentTab() {
  const container = $('#tab-content');
  if (!container) return;
  if (state.activeTab === 'projects') return renderProjectsTab(container);
  if (state.activeTab === 'progress') return renderProgressTab(container);
  if (state.activeTab === 'dispatch') return renderDispatchTab(container);
  if (state.activeTab === 'schedules') return renderSchedulesTab(container);
  if (state.activeTab === 'quota') return renderQuotaTab(container);
}

function bindGlobalEvents() {
  const codeInput = $('#pair-code');
  const submitBtn = $('#pair-submit');
  codeInput?.addEventListener('input', () => {
    const digits = codeInput.value.replace(/\D/g, '').slice(0, 6);
    if (codeInput.value !== digits) codeInput.value = digits;
    submitBtn.disabled = digits.length !== 6;
  });

  $('#pair-form')?.addEventListener('submit', async e => {
    e.preventDefault();
    const code = (codeInput?.value || '').replace(/\D/g, '');
    if (code.length !== 6) return;
    const deviceName = ($('#pair-device')?.value || '').trim() || detectDeviceName();
    submitBtn.disabled = true;
    submitBtn.textContent = '正在配对…';
    $('#pair-notice').hidden = true;
    try {
      const pairData = await apiFetch('/api/mobile/pair', {
        method: 'POST',
        body: { code, deviceName },
        allow401: true,
      });
      if (typeof pairData?.csrfToken === 'string' && pairData.csrfToken.trim()) {
        state.csrfToken = pairData.csrfToken.trim();
      }
      const ok = await checkSession();
      if (ok) {
        showToast('配对成功，欢迎使用 MESH · 脉思。');
        await enterApp();
      } else {
        showPairScreen('配对已提交，但未能读取到会话 Cookie，请检查浏览器 Cookie 设置后重试。');
      }
    } catch (err) {
      showPairScreen(err.message || '配对码无效或已过期，请核对后重试。');
    } finally {
      submitBtn.textContent = '连接设备';
      submitBtn.disabled = (codeInput?.value || '').length !== 6;
    }
  });

  $('#project-pill')?.addEventListener('click', openProjectPicker);
  $('#alert-toggle-btn')?.addEventListener('click', openAlertSettingsSheet);
  $('#global-blocker-strip-btn')?.addEventListener('click', () => {
    const first = Array.from(state.alerts.active.values())
      .find(b => !b.resolvedAt && !state.alerts.resolved.has(b.id));
    if (first) refreshBlockerModal(first.id);
    else openAlertSettingsSheet();
  });
  $('#tab-content')?.addEventListener('focusout', () => {
    if (state.pendingTabRender) {
      setTimeout(() => {
        if (state.pendingTabRender && !isEditingInTab()) {
          state.pendingTabRender = false;
          renderCurrentTab();
        }
      }, 120);
    }
  });
  $('#refresh-btn')?.addEventListener('click', () => { void refreshActiveTab(false); });
  $('#sheet-close')?.addEventListener('click', closeSheet);
  $('#sheet-backdrop')?.addEventListener('click', e => {
    if (e.target === $('#sheet-backdrop')) closeSheet();
  });

  $('#blocker-later-btn')?.addEventListener('click', () => {
    const curId = state.alerts.currentModalId;
    if (curId) {
      state.alerts.dismissed.add(curId);
    }
    refreshBlockerModal();
  });
  $('#blocker-notify-enable-btn')?.addEventListener('click', async () => {
    await requestNotificationPermission();
    refreshBlockerModal(state.alerts.currentModalId);
  });

  const gestureUnlock = () => {
    state.alerts.userInteracted = true;
    if (unlockAlertAudio()) {
      window.removeEventListener('pointerdown', gestureUnlock);
      window.removeEventListener('keydown', gestureUnlock);
      window.removeEventListener('touchstart', gestureUnlock);
      window.removeEventListener('click', gestureUnlock);
    }
  };
  window.addEventListener('pointerdown', gestureUnlock, { passive: true });
  window.addEventListener('keydown', gestureUnlock, { passive: true });
  window.addEventListener('touchstart', gestureUnlock, { passive: true });
  window.addEventListener('click', gestureUnlock, { passive: true });

  for (const btn of $$('.tab-item', $('#tab-bar'))) {
    btn.addEventListener('click', () => {
      if (btn.dataset.tab) switchTab(btn.dataset.tab);
    });
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.auth === 'authenticated') {
      void refreshActiveTab(true);
    }
  });
}

function registerServiceWorkerIfSecure() {
  if (!window.isSecureContext || !('serviceWorker' in navigator)) return;
  window.addEventListener('load', () => {
    void navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {});
  });
}

function startMobileBootMotion() {
  const bootEl = $('#boot-screen');
  if (!bootEl || bootEl.hidden) return;
  const orbLayer = $('#boot-splash-orbs');
  if (orbLayer) {
    const nodes = [
      { cx: 120.3, cy: 111.9 },
      { cx: 84.3, cy: 135.2 },
      { cx: 120.3, cy: 183.0 },
      { cx: 155.9, cy: 135.8 },
    ];
    const loop = [
      { x: 42.5, y: 176, z: 1.0 }, { x: 42.5, y: 112, z: 1.0 }, { x: 42.5, y: 92, z: 1.0 },
      { x: 42.5, y: 72, z: 0.36 }, { x: 45.0, y: 48, z: 0.42 }, { x: 58.0, y: 42, z: 1.0 },
      { x: 88.0, y: 76, z: 1.0 }, { x: 120.3, y: 111.9, z: 1.0 }, { x: 152.0, y: 76, z: 1.0 },
      { x: 184.0, y: 40, z: 1.0 }, { x: 196.0, y: 58, z: 0.38 }, { x: 198.5, y: 84, z: 0.42 },
      { x: 198.5, y: 106, z: 1.0 }, { x: 198.5, y: 148, z: 1.0 }, { x: 198.5, y: 178, z: 1.0 },
      { x: 188.0, y: 188, z: 1.0 }, { x: 171.0, y: 161, z: 1.0 }, { x: 155.9, y: 135.8, z: 1.0 },
      { x: 138.0, y: 159, z: 1.0 }, { x: 120.3, y: 183.0, z: 1.0 }, { x: 102.0, y: 159, z: 1.0 },
      { x: 84.3, y: 135.2, z: 1.0 }, { x: 64.0, y: 162, z: 1.0 }, { x: 46.5, y: 187, z: 1.0 },
    ];
    const segs = [];
    let total = 0;
    for (let i = 0; i < loop.length; i++) {
      const a = loop[i]; const b = loop[(i + 1) % loop.length];
      const len = Math.hypot(b.x - a.x, b.y - a.y);
      segs.push({ a, b, len, start: total });
      total += len;
    }
    const sample = t01 => {
      const dist = (((t01 % 1) + 1) % 1) * total;
      for (const s of segs) {
        if (dist <= s.start + s.len) {
          const u = s.len ? (dist - s.start) / s.len : 0;
          return { x: s.a.x + (s.b.x - s.a.x) * u, y: s.a.y + (s.b.y - s.a.y) * u, z: s.a.z + (s.b.z - s.a.z) * u };
        }
      }
      return loop[0];
    };
    orbLayer.innerHTML = '';
    const ns = 'http://www.w3.org/2000/svg';
    const TRAIL_SEGMENTS = 6;
    const orbs = [
      { offset: 0.00, color: '#0F6B46', trail: '#5de2ad', core: '#ffffff' },
      { offset: 0.33, color: '#299C76', trail: '#7ff0c6', core: '#e9fff5' },
      { offset: 0.66, color: '#2668CF', trail: '#7fb7ff', core: '#edf5ff' },
    ].map(d => {
      const g = document.createElementNS(ns, 'g');
      const trails = [];
      for (let s = 0; s < TRAIL_SEGMENTS; s++) {
        const seg = document.createElementNS(ns, 'path');
        seg.setAttribute('fill', 'none');
        seg.setAttribute('stroke', s < 2 ? d.core : d.trail);
        seg.setAttribute('stroke-linecap', 'round');
        seg.setAttribute('stroke-linejoin', 'round');
        if (s < 3) seg.setAttribute('filter', 'url(#mOrbSharp)');
        g.appendChild(seg);
        trails.push(seg);
      }
      const halo = document.createElementNS(ns, 'circle');
      halo.setAttribute('fill', d.color); halo.setAttribute('filter', 'url(#mOrbBack)');
      const dot = document.createElementNS(ns, 'circle');
      dot.setAttribute('fill', d.core); dot.setAttribute('stroke', d.color); dot.setAttribute('stroke-width', '2'); dot.setAttribute('filter', 'url(#mOrbSharp)');
      g.appendChild(halo); g.appendChild(dot); orbLayer.appendChild(g);
      return { ...d, trails, halo, dot };
    });
    const nodeEls = nodes.map((n, i) => ({
      ...n,
      ring: $(`#boot-splash-nodes g[data-node="${i}"] .boot-n-ring`),
      glow: $(`#boot-splash-nodes g[data-node="${i}"] .boot-n-glow`),
      energy: 0,
    }));
    const t0 = performance.now();
    const tick = now => {
      if (bootEl.hidden) return;
      const baseT = ((now - t0) % 5600) / 5600;
      for (const nd of nodeEls) nd.energy = Math.max(0, nd.energy - 0.025);
      for (const o of orbs) {
        const curT = baseT + o.offset;
        const p = sample(curT);
        const f = Math.max(0, Math.min(1, (p.z - 0.36) / 0.64));
        let prev = p;
        for (let s = 0; s < TRAIL_SEGMENTS; s++) {
          const midPt = sample(curT - (s + 0.5) * 0.014);
          const nextPt = sample(curT - (s + 1) * 0.014);
          const sf = Math.max(0, Math.min(1, (midPt.z - 0.36) / 0.64));
          const decay = 1 - s / TRAIL_SEGMENTS;
          const seg = o.trails[s];
          seg.setAttribute('d', `M ${prev.x.toFixed(1)} ${prev.y.toFixed(1)} Q ${midPt.x.toFixed(1)} ${midPt.y.toFixed(1)} ${nextPt.x.toFixed(1)} ${nextPt.y.toFixed(1)}`);
          seg.setAttribute('stroke-width', ((1.1 + decay * 2.9) * (0.68 + sf * 0.32)).toFixed(2));
          seg.setAttribute('opacity', ((0.08 + decay * decay * 0.78) * (0.34 + sf * 0.66)).toFixed(2));
          prev = nextPt;
        }
        o.halo.setAttribute('cx', p.x.toFixed(1)); o.halo.setAttribute('cy', p.y.toFixed(1));
        o.halo.setAttribute('r', (7.5 + (1 - f) * 4.5).toFixed(1)); o.halo.setAttribute('opacity', (0.26 + (1 - f) * 0.24).toFixed(2));
        o.dot.setAttribute('cx', p.x.toFixed(1)); o.dot.setAttribute('cy', p.y.toFixed(1));
        o.dot.setAttribute('r', (3.6 + f * 1.8).toFixed(1)); o.dot.setAttribute('opacity', (0.38 + f * 0.62).toFixed(2));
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
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }
  const wmWrap = $('#boot-wordmark-wrap');
  const phraseEl = $('#boot-splash-phrase');
  if (!phraseEl) return;
  const inits = Array.from(phraseEl.querySelectorAll('.boot-init'));
  if (!inits.length) return;
  inits.forEach(el => { el.style.transition = 'none'; });
  requestAnimationFrame(() => {
    const rect0 = phraseEl.getBoundingClientRect();
    const cx = rect0.left + rect0.width / 2;
    const ws = inits.map(el => el.getBoundingClientRect().width);
    const gap = 8;
    let cur = cx - (ws.reduce((a, b) => a + b, 0) + gap * (ws.length - 1)) / 2;
    inits.forEach((el, idx) => {
      const r = el.getBoundingClientRect();
      el.style.transform = `translate3d(${(cur - r.left).toFixed(2)}px, 0, 0)`;
      el.style.opacity = '0';
      cur += ws[idx] + gap;
    });
    void phraseEl.offsetWidth;
    inits.forEach(el => { el.style.transition = ''; });
    setTimeout(() => { wmWrap?.classList.add('in'); inits.forEach(el => { el.style.opacity = '1'; }); }, 40);
    setTimeout(() => { phraseEl.classList.add('expanded'); }, 360);
  });
}

async function boot() {
  startMobileBootMotion();
  bindGlobalEvents();
  setInterval(() => tickDeadlineCountdowns(), 1000);
setInterval(() => tickReminderCountdowns(), 1000);
  registerServiceWorkerIfSecure();
  void hydrateVersion();
  const ok = await checkSession();
  if (ok) {
    await enterApp();
  }
}

void boot();
