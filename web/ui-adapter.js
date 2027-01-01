import {
  ADD_ACCOUNT_PRESETS,
  BASE_ROLE_META,
  BUDGET_OPTIONS,
  createInitialDemoState,
  defaultEffortFor,
  EFFORT_LABELS,
} from './demo-data.js';
import { t as translate } from './i18n.js';
import { localDemoVoiceCorrect } from './voice-input.js';

const STORAGE_KEY = 'ai_studio_ui_preview_v3_accounts';

function uid(prefix = 'id') {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function normalizeScheduleRecord(raw) {
  if (!raw || typeof raw !== 'object') return null;
  let weekdays = raw.weekdays;
  if (!Array.isArray(weekdays)) {
    const rawJson = raw.weekdays_json ?? raw.weekdaysJson;
    if (typeof rawJson === 'string' && rawJson.trim()) {
      try {
        const parsed = JSON.parse(rawJson);
        weekdays = Array.isArray(parsed) ? parsed : [];
      } catch {
        weekdays = [];
      }
    } else {
      weekdays = [];
    }
  }
  let options = raw.options;
  if (!options || typeof options !== 'object') {
    const rawOpt = raw.options_json ?? raw.optionsJson;
    if (typeof rawOpt === 'string' && rawOpt.trim()) {
      try {
        const parsed = JSON.parse(rawOpt);
        options = parsed && typeof parsed === 'object' ? parsed : {};
      } catch {
        options = {};
      }
    } else {
      options = {};
    }
  }
  return {
    id: String(raw.id || ''),
    projectId: String(raw.projectId ?? raw.project_id ?? ''),
    name: String(raw.name || ''),
    action: raw.action === 'stop' ? 'stop' : 'start',
    scheduleType: raw.scheduleType ?? raw.schedule_type ?? 'daily',
    timeHhmm: String(raw.timeHhmm ?? raw.time_hhmm ?? '09:00'),
    weekdays: weekdays.map(Number).filter(n => Number.isInteger(n) && n >= 0 && n <= 6),
    onceAt: raw.onceAt ?? raw.once_at ?? null,
    timezone: String(raw.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'),
    prompt: String(raw.prompt || ''),
    options,
    enabled: raw.enabled === undefined ? true : Boolean(raw.enabled),
    lastFiredKey: raw.lastFiredKey ?? raw.last_fired_key ?? null,
    lastFiredAt: raw.lastFiredAt ?? raw.last_fired_at ?? null,
    nextFireAt: raw.nextFireAt ?? raw.next_fire_at ?? null,
    createdAt: raw.createdAt ?? raw.created_at ?? null,
    updatedAt: raw.updatedAt ?? raw.updated_at ?? null,
  };
}

function normalizeScheduleList(data) {
  const arr = Array.isArray(data) ? data : (Array.isArray(data?.schedules) ? data.schedules : []);
  return arr.map(normalizeScheduleRecord).filter(Boolean);
}

function parseDeadlineAlarmEvent(event) {
  if (!event) return null;
  try {
    const parsed = JSON.parse(event.text);
    if (parsed && typeof parsed === 'object') {
      return {
        id: String(event.id ?? ''),
        time: event.time || new Date().toISOString(),
        deadlineAt: parsed.deadlineAt ?? null,
        message: parsed.message || parsed.reason || '已到达设定的截止时间，本轮即将安全暂停并保存检查点。',
      };
    }
  } catch {}
  return {
    id: String(event.id ?? ''),
    time: event.time || new Date().toISOString(),
    deadlineAt: null,
    message: String(event.text || '已到达设定的截止时间，本轮即将安全暂停并保存检查点。'),
  };
}

/**
 * StudioAdapter — 前端与后端之间的唯一契约边界层（独立演示原型）。
 * 所有带 TODO(Codex) 注释的方法均对应后端真实接口，Codex 接手时只需在此文件内逐项替换。
 */
function createDemoAdapter(onChange) {
  let state = loadState();
  const activeTimers = new Set();

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && Array.isArray(parsed.projects) && Array.isArray(parsed.accounts)) {
          return parsed;
        }
      }
    } catch {}
    return createInitialDemoState();
  }

  function save(notify = true) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {}
    if (notify && typeof onChange === 'function') onChange();
  }

  const getState = () => state;
  const getProject = id => state.projects.find(p => p.id === id) || null;
  const getProvider = id => state.providers.find(p => p.id === id) || null;
  const getModel = (provId, modelId) => getProvider(provId)?.models.find(m => m.id === modelId) || null;
  const getAccount = accId => state.accounts.find(a => a.id === accId) || null;
  const getConnectedAccounts = (provId = null) =>
    state.accounts.filter(a => a.status !== 'disconnected' && (!provId || a.providerId === provId));

  function getActiveConfig(member) {
    const list = member.backups?.length ? member.backups : (member.backup ? [member.backup] : []);
    const activeBackup = member.activeBackupBinding
      || list.find(b => b.accountId === member.activeBackupAccountId)
      || list[0]
      || null;
    const useBackup = member.activeSlot === 'backup' && activeBackup?.accountId;
    const slot = useBackup ? 'backup' : 'primary';
    const providerId = useBackup ? activeBackup.providerId : member.providerId;
    const accountId = useBackup ? activeBackup.accountId : member.accountId;
    const modelId = useBackup ? activeBackup.modelId : member.modelId;
    const effort = useBackup ? activeBackup.effort : member.effort;
    const model = getModel(providerId, modelId)
      || (useBackup && modelId ? { id: modelId, name: activeBackup.modelName || modelId } : null);
    return {
      slot,
      providerId,
      accountId,
      modelId,
      effort,
      provider: getProvider(providerId),
      account: getAccount(accountId),
      model,
    };
  }

  function resetDemo() {
    for (const t of activeTimers) clearTimeout(t);
    activeTimers.clear();
    state = createInitialDemoState();
    save();
  }

  // ==================== 账号连接管理（首页直连） ====================

  // TODO(Codex): 对接 POST /api/accounts/connect（支持 Google OAuth 照片头像 + 供应商授权绑定）
  function addAccount({ providerId, alias, ownerName, maskedEmail, userNote, useGooglePhoto }) {
    const prov = getProvider(providerId);
    if (!prov) return null;
    const preset = ADD_ACCOUNT_PRESETS[providerId] || ADD_ACCOUNT_PRESETS.codex;
    const existingCount = state.accounts.filter(a => a.providerId === providerId).length;
    const acc = {
      id: uid('acc'),
      providerId,
      alias: (alias || `${preset.alias}${existingCount > 0 ? ' #' + (existingCount + 1) : ''}`).trim().slice(0, 32),
      ownerName: (ownerName || preset.ownerName).trim().slice(0, 32),
      maskedEmail: (maskedEmail || preset.maskedEmail).trim().slice(0, 48),
      userNote: String(userNote || '').trim().slice(0, 120) || undefined,
      googleAvatarUrl: useGooglePhoto ? (preset.googleAvatarUrl || null) : null,
      avatarIsDemo: true,
      status: 'connected',
      billingType: prov.billingType,
      quotaPoolId: uid('pool'),
      quota: preset.quota ? structuredClone(preset.quota) : null,
      authNote: useGooglePhoto
        ? `Google 个人照片用于识别账号（演示数据）；执行走 ${prov.name} 授权`
        : `未获取到 Google 个人照片，已显示姓名首字；执行走 ${prov.name} 授权（演示）`,
    };
    state.accounts.push(acc);
    save();
    return acc;
  }

  function updateAccountProfile(accountId, { alias, ownerName, maskedEmail, userNote }) {
    const acc = getAccount(accountId);
    if (!acc) return null;
    if (typeof alias === 'string' && alias.trim()) acc.alias = alias.trim().slice(0, 40);
    if (typeof ownerName === 'string') acc.ownerName = ownerName.trim().slice(0, 40);
    if (typeof maskedEmail === 'string') acc.maskedEmail = maskedEmail.trim().slice(0, 120);
    if (typeof userNote === 'string') acc.userNote = userNote.trim().slice(0, 120) || undefined;
    save();
    return acc;
  }

  // TODO(Codex): 对接 POST /api/accounts/:id/reauth
  function reauthAccount(accountId) {
    const acc = getAccount(accountId);
    if (!acc) return null;
    acc.status = 'connected';
    if (acc.quota) {
      acc.quota.shortRemainPct = Math.max(85, acc.quota.shortRemainPct || 85);
      acc.quota.weeklyRemainPct = Math.max(76, acc.quota.weeklyRemainPct || 76);
    }
    save();
    return acc;
  }

  // TODO(Codex): 对接 POST /api/accounts/:id/disconnect
  function disconnectAccount(accountId) {
    const acc = getAccount(accountId);
    if (!acc) return null;
    acc.status = 'disconnected';
    save();
    return acc;
  }

  function reconnectAccount(accountId) {
    return reauthAccount(accountId);
  }

  // ==================== 用户设置与项目组织 ====================

  function updateUserAndSettings({ name, roleTitle, showCompletionPopup, showUnreadBadges, onboardingDone }) {
    if (typeof name === 'string' && name.trim()) {
      state.user.name = name.trim().slice(0, 32);
      state.user.initials = state.user.name.slice(0, 2).toUpperCase();
    }
    if (typeof roleTitle === 'string') state.user.roleTitle = roleTitle.trim().slice(0, 40);
    if (typeof showCompletionPopup === 'boolean') state.settings.showCompletionPopup = showCompletionPopup;
    if (typeof showUnreadBadges === 'boolean') state.settings.showUnreadBadges = showUnreadBadges;
    if (typeof onboardingDone === 'boolean') state.settings.onboardingDone = onboardingDone;
    save();
  }

  function togglePinProject(projectId) {
    const proj = getProject(projectId);
    if (!proj) return;
    proj.pinned = !proj.pinned;
    if (proj.pinned) proj.archived = false;
    save();
  }

  function toggleArchiveProject(projectId) {
    const proj = getProject(projectId);
    if (!proj) return;
    proj.archived = !proj.archived;
    if (proj.archived) proj.pinned = false;
    save();
  }

  function deleteProject(projectId) {
    state.projects = state.projects.filter(p => p.id !== projectId);
    state.alerts = state.alerts.filter(a => a.projectId !== projectId);
    save();
    return { deleted: true, id: projectId };
  }

  function renameProject(projectId, nextName) {
    const proj = getProject(projectId);
    if (!proj || !nextName.trim()) return;
    proj.name = nextName.trim().slice(0, 60);
    save();
  }

  function moveProjectToGroup(projectId, groupId) {
    const proj = getProject(projectId);
    if (!proj) return;
    proj.groupId = groupId || null;
    save();
  }

  function createGroup(name) {
    const cleaned = String(name || '').trim().slice(0, 30);
    if (!cleaned) return null;
    const g = { id: uid('grp'), name: cleaned, collapsed: false };
    state.groups.push(g);
    save();
    return g;
  }

  function toggleGroupCollapse(groupId) {
    const g = state.groups.find(item => item.id === groupId);
    if (!g) return;
    g.collapsed = !g.collapsed;
    save();
  }

  function sendCrossProjectMessage(fromProjectId, toProjectId, content) {
    const fromProj = getProject(fromProjectId);
    const toProj = getProject(toProjectId);
    if (!fromProj || !toProj || fromProj.archived || toProj.archived || !content.trim()) return null;
    const msg = {
      id: uid('xmsg'),
      fromProjectId: fromProj.id,
      fromProjectName: fromProj.name,
      toProjectId: toProj.id,
      toProjectName: toProj.name,
      content: content.trim(),
      sentAt: new Date().toISOString(),
      time: new Date().toISOString(),
      isDemo: true,
      unread: true,
    };
    toProj.crossProjectInbox = [msg, ...(toProj.crossProjectInbox || [])];
    fromProj.crossProjectOutbox = [{ ...msg, unread: false }, ...(fromProj.crossProjectOutbox || [])];
    toProj.unreadCount = (toProj.unreadCount || 0) + 1;
    save();
    return msg;
  }

  // ==================== 项目与成员（含主备账号） ====================

  function defaultPositionFor(role, idx, total) {
    if (role === 'REVIEWER') return { x: 560 + idx * 180, y: 92 };
    const y = role === 'LEADER' ? 246 : 390;
    const width = 680;
    const x = total <= 1 ? 390 : Math.round(140 + (idx / Math.max(1, total - 1)) * (width - 280));
    return { x, y };
  }

  function sanitizeBackup(raw) {
    if (!raw || raw.enabled === false || !raw.accountId || !raw.providerId || !raw.modelId) return null;
    const prov = getProvider(raw.providerId);
    const mod = getModel(raw.providerId, raw.modelId);
    const isPayg = prov?.billingType === 'payg';
    const parsedCap = Number(raw.costLimitUsd);
    return {
      providerId: raw.providerId,
      accountId: raw.accountId,
      modelId: raw.modelId,
      effort: raw.effort || defaultEffortFor(mod),
      autoSwitchOnQuota: raw.autoSwitchOnQuota !== false,
      costLimitUsd: isPayg && Number.isFinite(parsedCap) && parsedCap > 0 ? Number(parsedCap.toFixed(2)) : (isPayg ? 5.0 : null),
    };
  }

  function sanitizeBackups(rawBackups, rawSingle) {
    const src = Array.isArray(rawBackups) ? rawBackups : (rawSingle ? [rawSingle] : []);
    const seen = new Set();
    const out = [];
    for (const item of src) {
      const clean = sanitizeBackup(item);
      if (!clean || seen.has(clean.accountId)) continue;
      seen.add(clean.accountId);
      out.push(clean);
    }
    return out;
  }

  // TODO(Codex): 对接 POST /api/projects（支持仅总负责人创建、每角色绑定 primaryAccountId + backups 队列）
  function createProjectFromWizard(draft) {
    const glMod = getModel(draft.general.providerId, draft.general.modelId);
    const glId = uid('m');
    const glBackups = sanitizeBackups(draft.general.backups, draft.general.backup);
    const members = [{
      id: glId,
      baseRole: 'GENERAL_LEADER',
      displayName: (draft.general.displayName || BASE_ROLE_META.GENERAL_LEADER.label).trim(),
      responsibility: (draft.general.responsibility || BASE_ROLE_META.GENERAL_LEADER.desc).trim(),
      providerId: draft.general.providerId,
      accountId: draft.general.accountId,
      modelId: draft.general.modelId,
      effort: draft.general.effort || defaultEffortFor(glMod),
      backup: glBackups[0] || null,
      backups: glBackups,
      activeSlot: 'primary',
      leaderId: null,
      status: 'idle',
      taskSummary: '总负责人已就位，发送任务即可开始执行。',
      longTermInstructions: [],
      directMessages: [],
      logs: [],
      pos: { x: 380, y: 140 },
    }];

    const roleOrder = ['REVIEWER', 'LEADER', 'PARTICIPANT'];
    const leaderIds = [];
    for (const role of roleOrder) {
      const list = (draft.members || []).filter(m => m.baseRole === role);
      for (const [idx, item] of list.entries()) {
        const mId = item.tempId || uid('m');
        if (role === 'LEADER') leaderIds.push(mId);
        const mod = getModel(item.providerId, item.modelId);
        const itemBackups = sanitizeBackups(item.backups, item.backup);
        members.push({
          id: mId,
          baseRole: role,
          displayName: (item.displayName || BASE_ROLE_META[role].label).trim(),
          responsibility: (item.responsibility || BASE_ROLE_META[role].desc).trim(),
          providerId: item.providerId,
          accountId: item.accountId,
          modelId: item.modelId,
          effort: item.effort || defaultEffortFor(mod),
          backup: itemBackups[0] || null,
          backups: itemBackups,
          activeSlot: 'primary',
          leaderId: role === 'LEADER' ? glId : role === 'PARTICIPANT' ? (item.leaderId || leaderIds[0] || glId) : null,
          status: 'idle',
          taskSummary: '已加入项目团队，等待任务分配。',
          longTermInstructions: [],
          directMessages: [],
          logs: [],
          pos: defaultPositionFor(role, idx, list.length),
        });
      }
    }

    if (members.length > 1) {
      const gl = members.find(m => m.baseRole === 'GENERAL_LEADER');
      const rev = members.find(m => m.baseRole === 'REVIEWER');
      if (gl && rev) { gl.pos = { x: 220, y: 92 }; rev.pos = { x: 560, y: 92 }; }
      else if (gl) { gl.pos = { x: 390, y: 92 }; }
    }

    const project = {
      id: uid('proj'),
      name: (draft.projectName || '未命名项目').trim().slice(0, 60),
      goal: (draft.projectGoal || '').trim().slice(0, 240),
      groupId: draft.groupId || null,
      pinned: false,
      unreadCount: 0,
      defaultTab: 'output',
      crossProjectInbox: [],
      members,
      runs: [],
    };
    state.projects.unshift(project);
    save();
    return project;
  }

  function addMemberToProject(projectId, item) {
    const proj = getProject(projectId);
    if (!proj) return null;
    const gl = proj.members.find(m => m.baseRole === 'GENERAL_LEADER');
    const existingSame = proj.members.filter(m => m.baseRole === item.baseRole);
    // Same rule as the server: any number of leaders/executors, but a single independent reviewer and general leader.
    if (!['LEADER', 'PARTICIPANT', 'REVIEWER'].includes(item.baseRole)) throw new Error('此职位不可重复添加。');
    if (item.baseRole === 'REVIEWER' && existingSame.length) throw new Error('此项目已有独立审查员。');
    const mod = getModel(item.providerId, item.modelId);
    const member = {
      id: uid('m'),
      baseRole: item.baseRole,
      displayName: (item.displayName || BASE_ROLE_META[item.baseRole].label).trim(),
      responsibility: (item.responsibility || BASE_ROLE_META[item.baseRole].desc).trim(),
      providerId: item.providerId,
      accountId: item.accountId,
      modelId: item.modelId,
      effort: item.effort || defaultEffortFor(mod),
      backup: sanitizeBackups(item.backups, item.backup)[0] || null,
      backups: sanitizeBackups(item.backups, item.backup),
      activeSlot: 'primary',
      leaderId: item.baseRole === 'LEADER' ? gl?.id || null : item.baseRole === 'PARTICIPANT' ? (item.leaderId || gl?.id || null) : null,
      status: 'idle',
      taskSummary: '新加入项目，将在下一轮任务中参与协作。',
      longTermInstructions: [],
      directMessages: [],
      logs: [{ time: new Date().toISOString(), text: '已加入项目团队（演示）' }],
      pos: defaultPositionFor(item.baseRole, existingSame.length, existingSame.length + 1),
    };
    proj.members.push(member);
    if (gl && member.baseRole === 'REVIEWER' && gl.pos.x > 300) gl.pos = { x: 220, y: 92 };
    save();
    return member;
  }

  function updateMemberProfile(projectId, memberId, patch) {
    const proj = getProject(projectId);
    const member = proj?.members.find(m => m.id === memberId);
    if (!member) return null;
    if (typeof patch.displayName === 'string' && patch.displayName.trim()) {
      member.displayName = patch.displayName.trim().slice(0, 40);
    }
    if (typeof patch.responsibility === 'string') {
      member.responsibility = patch.responsibility.trim().slice(0, 160);
    }
    if (patch.primary) {
      member.providerId = patch.primary.providerId;
      member.accountId = patch.primary.accountId;
      member.modelId = patch.primary.modelId;
      member.effort = patch.primary.effort || defaultEffortFor(getModel(patch.primary.providerId, patch.primary.modelId));
      member.activeSlot = 'primary';
      const acc = getAccount(member.accountId);
      const mod = getModel(member.providerId, member.modelId);
      member.logs.unshift({
        time: new Date().toISOString(),
        text: `更新主账号为「${acc?.alias || member.accountId}」（${getProvider(member.providerId)?.name} · ${mod?.name} · ${EFFORT_LABELS[member.effort] || member.effort}）（演示）`,
      });
    }
    if (patch.backups !== undefined || patch.backup !== undefined) {
      const nextBackups = sanitizeBackups(patch.backups, patch.backup);
      member.backups = nextBackups;
      member.backup = nextBackups[0] || null;
      if (!member.backups.length && member.activeSlot === 'backup') {
        member.activeSlot = 'primary';
        member.activeBackupAccountId = null;
      }
      member.logs.unshift({
        time: new Date().toISOString(),
        text: member.backups.length
          ? `配置 ${member.backups.length} 个备用账号：${member.backups.map((b, i) => `备${i + 1}「${getAccount(b.accountId)?.alias || b.accountId}」`).join(' → ')}（演示）`
          : '已移除全部备用账号（演示）',
      });
    }
    if (patch.pos) member.pos = patch.pos;
    save();
    return member;
  }

  function sendMemberDirectMessage(projectId, memberId, text, scope = 'run', runId) {
    const proj = getProject(projectId);
    const member = proj?.members.find(m => m.id === memberId);
    if (!member || !text.trim()) return null;
    const entry = { id: uid('dm'), text: text.trim(), scope, run_id: runId, time: new Date().toISOString(), isDemo: true };
    member.directMessages = [entry, ...(member.directMessages || [])];
    if (scope === 'long_term') member.longTermInstructions = [...(member.longTermInstructions || []), entry.text];
    member.logs = [{ time: entry.time, text: `收到单独交代（${scope === 'long_term' ? '已存为长期说明' : '仅本次任务'} · 演示）：${entry.text}` }, ...(member.logs || [])];
    save();
    return entry;
  }

  function stopMemberTask(projectId, memberId) {
    const proj = getProject(projectId);
    const member = proj?.members.find(m => m.id === memberId);
    if (!proj || !member) return;
    member.status = 'paused';
    member.logs.unshift({ time: new Date().toISOString(), text: '用户手动停止了该成员当前任务（演示）' });
    const latestRun = proj.runs[0];
    if (latestRun && latestRun.status === 'running' && (member.baseRole === 'GENERAL_LEADER' || member.baseRole === 'REVIEWER')) {
      latestRun.status = 'paused';
      addFaultAlert({
        projectId: proj.id,
        projectName: proj.name,
        runId: latestRun.id,
        round: latestRun.round,
        targetType: 'node',
        targetId: member.id,
        who: `${member.displayName}（${BASE_ROLE_META[member.baseRole].label}）`,
        step: '关键角色手动停止',
        reason: `${member.displayName} 已停止执行，项目已暂停（演示）。`,
        projectPaused: true,
      });
    }
    save();
  }

  function addFaultAlert(alert) {
    const item = { id: uid('alert'), createdAt: new Date().toISOString(), ...alert };
    state.alerts = [item, ...state.alerts.filter(a => !(a.projectId === item.projectId && a.targetId === item.targetId))];
    return item;
  }

  function dismissAlert(alertId) {
    state.alerts = state.alerts.filter(a => a.id !== alertId);
    save();
  }

  function markRunRead(projectId, runId) {
    const proj = getProject(projectId);
    if (!proj) return;
    let changed = false;
    for (const r of proj.runs) {
      if (!runId || r.id === runId) { if (r.unread) { r.unread = false; changed = true; } }
    }
    for (const xm of (proj.crossProjectInbox || [])) {
      if (xm.unread) { xm.unread = false; changed = true; }
    }
    const nextUnread = proj.runs.filter(r => r.unread).length;
    if (proj.unreadCount !== nextUnread) { proj.unreadCount = nextUnread; changed = true; }
    if (changed) save();
  }

  function buildEdgesForProject(proj) {
    const gl = proj.members.find(m => m.baseRole === 'GENERAL_LEADER');
    const rev = proj.members.find(m => m.baseRole === 'REVIEWER');
    const leaders = proj.members.filter(m => m.baseRole === 'LEADER');
    const workers = proj.members.filter(m => m.baseRole === 'PARTICIPANT');
    const edges = [];
    for (const l of leaders) {
      if (gl) edges.push({ id: `e-${gl.id}-${l.id}`, from: gl.id, to: l.id, kind: 'hierarchy', status: 'running', label: '任务分派' });
    }
    for (const w of workers) {
      const parent = w.leaderId || leaders[0]?.id || gl?.id;
      if (parent) edges.push({ id: `e-${parent}-${w.id}`, from: parent, to: w.id, kind: 'hierarchy', status: 'running', label: '分工执行' });
    }
    if (rev) {
      const submitter = workers[0] || leaders[0] || gl;
      if (submitter) edges.push({ id: `e-${submitter.id}-${rev.id}`, from: submitter.id, to: rev.id, kind: 'handoff', status: 'waiting_reply', label: '交接审查' });
    }
    return edges;
  }

  // ==================== 运行、主备切换、安全切回与备用失效暂停演示 ====================

  function startDemoRun(projectId, { prompt, attachments, budgetId, permissionId }, callbacks = {}) {
    const proj = getProject(projectId);
    if (!proj || !prompt.trim()) return null;

    const round = (proj.runs[0]?.round || 0) + 1;
    const hasReviewer = proj.members.some(m => m.baseRole === 'REVIEWER');
    const isSolo = proj.members.length === 1;
    const edges = buildEdgesForProject(proj);

    for (const m of proj.members) {
      const cfg = getActiveConfig(m);
      m.status = m.baseRole === 'REVIEWER' ? 'waiting_reply' : 'running';
      m.taskSummary = `「${cfg.account?.alias || '主账号'}」正在执行第 ${round} 轮任务（演示）…`;
      m.logs = [{ time: new Date().toISOString(), text: `「${cfg.account?.alias || '主账号'}」（${cfg.provider?.name} · ${cfg.model?.name}）开始第 ${round} 轮任务（演示）` }, ...(m.logs || [])];
    }

    const run = {
      id: uid('run'),
      round,
      prompt: prompt.trim(),
      attachments: (attachments || []).map(a => ({ ...a })),
      budgetId: budgetId || 'standard',
      permissionId: permissionId || 'read_only',
      budgetSpentTokens: 2800,
      status: 'running',
      reviewStatus: hasReviewer ? 'pending' : 'unreviewed',
      estimatedSeconds: isSolo ? 4 : 6,
      elapsedLabel: '预计约剩 4 秒',
      startedAt: new Date().toISOString(),
      finishedAt: null,
      unread: false,
      edges,
      handoffHistory: [],
      deliverable: null,
      isDemo: true,
    };
    proj.runs.unshift(run);
    save();

    const timer = setTimeout(() => {
      activeTimers.delete(timer);
      const targetProj = getProject(projectId);
      const targetRun = targetProj?.runs.find(r => r.id === run.id);
      if (!targetProj || !targetRun || targetRun.status !== 'running') return;

      for (const m of targetProj.members) {
        const cfg = getActiveConfig(m);
        m.status = 'completed';
        m.taskSummary = `「${cfg.account?.alias}」已完成第 ${round} 轮任务（演示）。`;
        m.logs = [{ time: new Date().toISOString(), text: `「${cfg.account?.alias}」完成第 ${round} 轮任务并保存检查点（演示）` }, ...(m.logs || [])];
      }
      for (const e of targetRun.edges) e.status = 'completed';

      targetRun.status = 'completed';
      targetRun.reviewStatus = hasReviewer ? 'approved' : 'unreviewed';
      targetRun.budgetSpentTokens = isSolo ? 12400 : 39600;
      targetRun.estimatedSeconds = 0;
      targetRun.elapsedLabel = isSolo ? '耗时 4 秒（演示）' : '耗时 6 秒（演示）';
      targetRun.finishedAt = new Date().toISOString();
      targetRun.unread = true;

      const attNames = targetRun.attachments.map(a => a.name);
      targetRun.deliverable = {
        title: `${targetProj.name} · 第 ${round} 轮交付简报（演示）`,
        summary: isSolo
          ? `总负责人独自完成${attNames.length ? ` ${attNames.length} 份资料` : ''}整理（未独立审查 · 演示）。`
          : '团队协作完成并由独立审查员核验通过（演示）。',
        markdown: [
          '## 执行简报（演示生成）',
          '',
          '> 本成果由独立预览原型生成，用于验收多账号执行与交付卡体验，未调用真实外部模型或修改本地文件。',
          '',
          `- **用户指令**：${targetRun.prompt}`,
          attNames.length ? `- **输入附件**：${attNames.map(n => `\`${n}\``).join('、')}` : '- **输入附件**：无',
          '',
          '### 核心摘要',
          '1. 所有角色均已绑定清晰的 Google 个人识别头像与独立 AI 品牌图标。',
          '2. 你可以在「思维导图」上方点击「模拟：主账号额度用尽 → 备用接手」实时观察头像切换与接力记录。',
        ].join('\n'),
        files: [
          { name: `${targetProj.name}-简报-R${round}.md`, tag: '演示生成', size: '3.6 KB' },
          ...targetRun.attachments.map(a => ({ name: a.name, tag: '输入附件', size: a.size })),
        ],
        reviewNotes: hasReviewer
          ? '独立审查员（演示）：交付内容完整，已核验通过。'
          : '当前项目仅由总负责人执行，尚未经过独立审查。',
      };

      targetProj.unreadCount = targetProj.runs.filter(r => r.unread).length;
      save();
      if (typeof callbacks.onCompleted === 'function') callbacks.onCompleted({ project: targetProj, run: targetRun });
    }, 1300);

    activeTimers.add(timer);
    return run;
  }

  /**
   * 演示流程 1：模拟主账号额度用尽 → 自动切换备用账号（切换节点 Google 头像 + 详细交接记录 + 从已保存进度继续完成）。
   * 若未配置备用或备用已断开/耗尽，自动走「备用也不可用 → 项目暂停与红警报」分支！
   */
  function triggerDemoPrimaryExhaustedHandoff(projectId, memberId, callbacks = {}) {
    const proj = getProject(projectId);
    if (!proj) return null;
    const member = proj.members.find(m => m.id === memberId) || proj.members.find(m => m.baseRole === 'GENERAL_LEADER');
    if (!member) return null;

    const primaryAcc = getAccount(member.accountId);
    const primaryProv = getProvider(member.providerId);
    const primaryMod = getModel(member.providerId, member.modelId);
    const backupList = member.backups?.length ? member.backups : (member.backup ? [member.backup] : []);

    // 1. Mark primary account quota exhausted (demo)
    if (primaryAcc) {
      primaryAcc.status = 'quota_exhausted';
      if (primaryAcc.quota) {
        primaryAcc.quota.shortRemainPct = 0;
        primaryAcc.quota.resetHint = '短周期已用尽，约 1.5 小时后重置（演示）';
      }
    }

    const backup = backupList.find(b => {
      if (!b?.autoSwitchOnQuota) return false;
      const acc = getAccount(b.accountId);
      return Boolean(acc && acc.status === 'connected' && (!acc.quota || acc.quota.shortRemainPct > 0));
    }) || null;
    const backupAcc = backup ? getAccount(backup.accountId) : null;
    const backupProv = backup ? getProvider(backup.providerId) : null;
    const backupMod = backup ? getModel(backup.providerId, backup.modelId) : null;
    const canUseBackup = Boolean(backup && backupAcc);

    if (!canUseBackup) {
      const firstConfigured = backupList[0] || null;
      const firstAcc = firstConfigured ? getAccount(firstConfigured.accountId) : null;
      return triggerDemoBothUnavailablePause(projectId, member.id, {
        reasonDetail: !backupList.length
          ? `${member.displayName} 未配置备用账号，主账号「${primaryAcc?.alias}」额度耗尽后无可用接替账号。`
          : !backupList.some(b => b.autoSwitchOnQuota)
            ? `${member.displayName} 已关闭「额度用完时自动切换」，主账号「${primaryAcc?.alias}」额度耗尽后已暂停等待确认。`
            : `主账号「${primaryAcc?.alias}」额度用尽，且已配置的 ${backupList.length} 个备用账号（含「${firstAcc?.alias || '未知'}」）当前均不可用，无法继续。`,
      });
    }

    // 2. Switch member to first available backup account LIVE!
    const round = (proj.runs[0]?.round || 0) + 1;
    const stepName = '步骤 2 · 资料提炼与简报撰写（检查点 45%）';
    member.activeSlot = 'backup';
    member.activeBackupAccountId = backup.accountId;
    member.status = 'rerouted';

    const handoffMsg = `主账号「${primaryAcc?.alias}（${primaryAcc?.maskedEmail} · ${primaryProv?.name}）」因「短周期额度已用尽（0%）」将「${stepName}」交给备用账号「${backupAcc.alias}（${backupAcc.maskedEmail} · ${backupProv?.name} · ${backupMod?.name}${backup.costLimitUsd ? ` · 费用上限 $${backup.costLimitUsd}` : ''}）」，已从已保存进度继续执行（演示）。`;

    member.taskSummary = `已自动切换为备用账号「${backupAcc.alias}」（${backupProv?.name} · ${backupMod?.name}），正从已保存检查点（45%）继续完成任务（演示）。`;
    member.logs = [
      { time: new Date().toISOString(), text: handoffMsg, isHandoff: true },
      { time: new Date(Date.now() - 8000).toISOString(), text: `「${primaryAcc?.alias}」已完成步骤 1 并保存检查点（进度 45%），随后触发额度用尽（演示）` },
      ...(member.logs || []),
    ];

    const edges = buildEdgesForProject(proj);
    const run = {
      id: uid('run'),
      round,
      prompt: '汇总 3 份项目资料并生成一页决策简报（主账号耗尽自动切换备用演示）',
      attachments: [{ id: 'att-ho', name: 'Q4业务复盘纪要.md', size: '18 KB', kind: 'doc' }],
      budgetId: 'standard',
      permissionId: 'read_only',
      budgetSpentTokens: 16400,
      status: 'running',
      reviewStatus: proj.members.some(m => m.baseRole === 'REVIEWER') ? 'pending' : 'unreviewed',
      estimatedSeconds: 3,
      elapsedLabel: `备用「${backupAcc.alias}」接手中 · 约剩 3 秒`,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      unread: false,
      edges,
      handoffHistory: [{
        fromAlias: primaryAcc?.alias || '主账号',
        fromEmail: primaryAcc?.maskedEmail || '',
        toAlias: backupAcc.alias,
        toEmail: backupAcc.maskedEmail,
        toProvider: backupProv?.name || '',
        toModel: backupMod?.name || '',
        reason: '主账号短周期额度用尽（0%）',
        step: stepName,
        time: new Date().toISOString(),
      }],
      deliverable: null,
      isDemo: true,
    };
    proj.runs.unshift(run);
    state.alerts = state.alerts.filter(a => !(a.projectId === proj.id && a.targetId === member.id));
    save();

    const finishTimer = setTimeout(() => {
      activeTimers.delete(finishTimer);
      const p = getProject(projectId);
      const r = p?.runs.find(x => x.id === run.id);
      const m = p?.members.find(x => x.id === member.id);
      if (!p || !r || !m || r.status !== 'running') return;
      m.status = 'completed';
      m.taskSummary = `备用账号「${backupAcc.alias}」已从检查点（45%）接续完成本轮任务；主账号恢复后可在安全任务节点切回（演示）。`;
      m.logs = [
        { time: new Date().toISOString(), text: `备用账号「${backupAcc.alias}」已接续完成剩余步骤并生成交付卡，未重复执行已完成步骤（演示）`, isHandoff: true },
        ...(m.logs || []),
      ];
      for (const e of r.edges) e.status = 'completed';
      r.status = 'completed';
      r.reviewStatus = p.members.some(x => x.baseRole === 'REVIEWER') ? 'approved' : 'unreviewed';
      r.budgetSpentTokens = 24800;
      r.elapsedLabel = `备用「${backupAcc.alias}」接续完成（演示）`;
      r.finishedAt = new Date().toISOString();
      r.unread = true;
      r.deliverable = {
        title: `第 ${round} 轮交付简报 · 备用账号接续完成（演示）`,
        summary: `主账号「${primaryAcc?.alias}」在进度 45% 处额度耗尽，已自动切换由备用账号「${backupAcc.alias}（${backupProv?.name} · ${backupMod?.name}）」从检查点无缝接手并完成交付。`,
        markdown: [
          '## 额度接力与交付结果（演示）',
          '',
          `> **交接记录**：${handoffMsg}`,
          '',
          '### 检查点续跑核对',
          `- **主账号已完成**：步骤 1（资料读取与要点抽取，进度 45%，未重跑）`,
          `- **备用账号接续**：${stepName} → 生成最终一页简报`,
          backup.costLimitUsd ? `- **按量费用控制**：备用按量费用上限 \`$${backup.costLimitUsd.toFixed(2)}\`，本次演示预估消耗 \`$0.04\`` : `- **备用额度池**：使用「${backupAcc.alias}」独立订阅额度`,
          '',
          '### 下一步提示',
          '切换到「思维导图」可看到节点已切换为备用账号的 Google 个人头像，还可点击「模拟：主账号恢复并安全切回」体验在安全任务节点切回主账号。',
        ].join('\n'),
        files: [{ name: `接力交付简报-R${round}.md`, tag: '备用接续 · 演示', size: '4.1 KB' }],
        reviewNotes: p.members.some(x => x.baseRole === 'REVIEWER')
          ? '独立审查员（演示）：已核验检查点交接记录与最终交付内容，审查通过。'
          : '单总负责人模式完成（中途自动切换备用账号接续），尚未经过独立审查。',
      };
      p.unreadCount = p.runs.filter(x => x.unread).length;
      save();
      if (typeof callbacks.onCompleted === 'function') callbacks.onCompleted({ project: p, run: r });
    }, 1500);

    activeTimers.add(finishTimer);
    return { mode: 'handoff', run, member, backupAcc };
  }

  /**
   * 演示：主账号额度恢复 → 在安全任务节点切回主账号并更新节点头像
   */
  function triggerDemoPrimaryRecoverySwitchback(projectId, memberId) {
    const proj = getProject(projectId);
    const member = proj?.members.find(m => m.id === memberId) || proj?.members.find(m => m.baseRole === 'GENERAL_LEADER');
    if (!proj || !member) return null;
    const primaryAcc = getAccount(member.accountId);
    const backupAcc = member.backup ? getAccount(member.backup.accountId) : null;
    if (primaryAcc) {
      primaryAcc.status = 'connected';
      if (primaryAcc.quota) {
        primaryAcc.quota.shortRemainPct = 88;
        primaryAcc.quota.resetHint = '已恢复，约 4.5 小时后重置（演示）';
      }
    }
    member.activeSlot = 'primary';
    member.status = 'completed';
    const note = `主账号「${primaryAcc?.alias}（${primaryAcc?.maskedEmail}）」额度已恢复至 88%，系统在当前安全任务节点从备用账号「${backupAcc?.alias || '备用号'}」平稳切回主账号（演示）。`;
    member.taskSummary = note;
    member.logs = [{ time: new Date().toISOString(), text: note, isHandoff: true }, ...(member.logs || [])];
    state.alerts = state.alerts.filter(a => !(a.projectId === proj.id && a.targetId === member.id));
    save();
    return { member, primaryAcc };
  }

  /**
   * 演示流程 2：主账号耗尽且备用账号也不可用 → 总负责人/审查员标红、项目暂停、顶部弹出红色警报（点击直接跳到故障节点与记录）
   */
  function triggerDemoBothUnavailablePause(projectId, memberId, opts = {}) {
    const proj = getProject(projectId);
    if (!proj) return null;
    const member = proj.members.find(m => m.id === memberId) || proj.members.find(m => m.baseRole === 'GENERAL_LEADER');
    if (!member) return null;

    const primaryAcc = getAccount(member.accountId);
    const backupAcc = member.backup ? getAccount(member.backup.accountId) : null;
    if (primaryAcc) {
      primaryAcc.status = 'quota_exhausted';
      if (primaryAcc.quota) primaryAcc.quota.shortRemainPct = 0;
    }
    if (backupAcc) {
      backupAcc.status = 'quota_exhausted';
      if (backupAcc.quota) backupAcc.quota.shortRemainPct = 0;
    }

    const round = (proj.runs[0]?.round || 0) + 1;
    const isCritical = member.baseRole === 'GENERAL_LEADER' || member.baseRole === 'REVIEWER';
    const stepName = '步骤 2 · 核心任务推理与交付汇总';
    const reasonText = opts.reasonDetail || (backupAcc
      ? `主账号「${primaryAcc?.alias}（${primaryAcc?.maskedEmail}）」短周期额度用尽（0%），尝试切换备用账号「${backupAcc.alias}（${backupAcc.maskedEmail}）」时发现备用账号同样额度耗尽/不可用（演示）。`
      : `主账号「${primaryAcc?.alias}（${primaryAcc?.maskedEmail}）」短周期额度用尽（0%），且该角色未配置可用备用账号（演示）。`);

    member.activeSlot = 'primary';
    member.status = 'error';
    member.taskSummary = `${reasonText} 已保留检查点（45%），等待更换账号、补充备用或恢复额度。`;
    member.logs = [
      { time: new Date().toISOString(), text: `【异常暂停】${reasonText}`, isError: true },
      { time: new Date(Date.now() - 4000).toISOString(), text: '已保存当前检查点进度（45%），恢复后可接着执行不重复扣费（演示）' },
      ...(member.logs || []),
    ];

    const run = {
      id: uid('run'),
      round,
      prompt: '整理多份附件并生成最终交付（主备均不可用暂停演示）',
      attachments: [{ id: 'att-pause', name: 'Q4业务复盘纪要.md', size: '18 KB', kind: 'doc' }],
      budgetId: 'standard',
      permissionId: 'read_only',
      budgetSpentTokens: 15200,
      status: isCritical ? 'paused' : 'error',
      reviewStatus: 'failed',
      estimatedSeconds: 0,
      elapsedLabel: isCritical ? '项目已暂停 · 无可用备用账号' : '成员异常 · 无可用备用',
      startedAt: new Date().toISOString(),
      finishedAt: null,
      unread: false,
      edges: buildEdgesForProject(proj).map(e => ({ ...e, status: e.from === member.id || e.to === member.id ? 'waiting_approval' : 'completed' })),
      deliverable: {
        title: `第 ${round} 轮已暂停 · 主备账号均不可用（演示）`,
        summary: reasonText,
        markdown: [
          '## 项目已暂停（主备账号均不可用 · 演示）',
          '',
          `- **受阻角色**：${member.displayName}（底层：${BASE_ROLE_META[member.baseRole].label}）`,
          `- **受阻步骤**：${stepName}`,
          `- **详细原因**：${reasonText}`,
          '- **保护状态**：已保存检查点（45%），可点击顶部红色警报定位故障节点，为其重新授权或绑定新备用账号后继续。',
        ].join('\n'),
        files: [],
        reviewNotes: '项目因关键角色缺少可用执行账号自动暂停，未写入不完整成果（演示）。',
      },
      isDemo: true,
    };

    proj.runs.unshift(run);
    const alert = addFaultAlert({
      projectId: proj.id,
      projectName: proj.name,
      runId: run.id,
      round: run.round,
      targetType: 'node',
      targetId: member.id,
      who: `${member.displayName}（主：${primaryAcc?.alias || '主号'}${backupAcc ? ` / 备：${backupAcc.alias}` : ' / 未设备用'}）`,
      step: stepName,
      reason: '主备账号均不可用，已保存检查点并暂停项目（演示）',
      projectPaused: isCritical,
    });
    save();
    return { mode: 'paused', run, member, alert };
  }

  function triggerDemoHandoffFailure(projectId) {
    const proj = getProject(projectId);
    if (!proj) return null;
    const gl = proj.members.find(m => m.baseRole === 'GENERAL_LEADER');
    const rev = proj.members.find(m => m.baseRole === 'REVIEWER');
    const lead = proj.members.find(m => m.baseRole === 'LEADER');
    const worker = proj.members.find(m => m.baseRole === 'PARTICIPANT') || lead || gl;
    if (!rev || !worker) return null;

    const round = (proj.runs[0]?.round || 0) + 1;
    rev.status = 'paused';
    rev.logs = [{ time: new Date().toISOString(), text: `交接失败：未收到「${worker.displayName}」的完整校验包（演示）`, isError: true }, ...(rev.logs || [])];
    worker.logs = [{ time: new Date().toISOString(), text: `向「${rev.displayName}」交接交付包失败（HANDOFF_PAYLOAD_INTERRUPTED · 演示）`, isError: true }, ...(worker.logs || [])];

    const failEdgeId = `e-${worker.id}-${rev.id}-fail`;
    const edges = [];
    if (gl && lead) edges.push({ id: `e-${gl.id}-${lead.id}`, from: gl.id, to: lead.id, kind: 'hierarchy', status: 'completed', label: '任务分派' });
    if (lead && worker && lead.id !== worker.id) edges.push({ id: `e-${lead.id}-${worker.id}`, from: lead.id, to: worker.id, kind: 'hierarchy', status: 'completed', label: '分工实现' });
    edges.push({
      id: failEdgeId,
      from: worker.id,
      to: rev.id,
      kind: 'handoff',
      status: 'error',
      label: '交接失败',
      stepName: '步骤 4 · 执行员向独立审查员交接候选交付包',
      errorCode: 'HANDOFF_PAYLOAD_INTERRUPTED',
      detail: `${worker.displayName} 向 ${rev.displayName} 交接交付包与 Diff 索引时连接中断，审查员无法核验完整证据并停止（演示）。`,
      suggestion: '可点击「重新交接（演示）」重试传输。',
      failedAt: new Date().toISOString(),
    });

    const run = {
      id: uid('run'),
      round,
      prompt: '汇总交付包并交接给独立审查员（交流失败红线演示）',
      attachments: [],
      budgetId: 'standard',
      permissionId: 'workspace',
      budgetSpentTokens: 31200,
      status: 'paused',
      reviewStatus: 'failed',
      estimatedSeconds: 0,
      elapsedLabel: '已暂停 · 交接异常',
      startedAt: new Date().toISOString(),
      finishedAt: null,
      unread: false,
      edges,
      deliverable: {
        title: `第 ${round} 轮已暂停 · 交接至审查员失败（演示）`,
        summary: `「${worker.displayName} → ${rev.displayName}」交接失败，项目已暂停。`,
        markdown: `## 项目已暂停（连线故障演示）\n\n- **出错连线**：\`${worker.displayName} → ${rev.displayName}\`\n- **错误码**：\`HANDOFF_PAYLOAD_INTERRUPTED\``,
        files: [],
        reviewNotes: '独立审查员已停止：等待重新交接（演示）。',
      },
      isDemo: true,
    };
    proj.runs.unshift(run);
    const alert = addFaultAlert({
      projectId: proj.id,
      projectName: proj.name,
      runId: run.id,
      round: run.round,
      targetType: 'edge',
      targetId: failEdgeId,
      who: `${worker.displayName} → ${rev.displayName}`,
      step: '步骤 4 · 向审查员交接交付包',
      reason: '交接传输中断导致审查员停止，项目已暂停（演示）',
      projectPaused: true,
    });
    save();
    return { run, alert, failEdgeId };
  }

  function retryDemoEdgeHandoff(projectId, runId, edgeId) {
    const proj = getProject(projectId);
    const run = proj?.runs.find(r => r.id === runId);
    const edge = run?.edges.find(e => e.id === edgeId);
    if (!proj || !run || !edge) return;
    edge.status = 'completed';
    edge.label = '交接已恢复（演示）';
    run.status = 'completed';
    run.reviewStatus = 'approved';
    run.elapsedLabel = '已恢复完成（演示）';
    for (const m of proj.members) m.status = 'completed';
    state.alerts = state.alerts.filter(a => !(a.projectId === projectId && a.targetId === edgeId));
    save();
  }

  function formatBudgetLabel(budgetId) {
    return BUDGET_OPTIONS.find(b => b.id === budgetId)?.label || '标准 240K';
  }

  return {
    demo: true,
    init: async () => {},
    getState,
    getProject,
    getProvider,
    getModel,
    getModels: providerId => getProvider(providerId)?.models ?? [],
    getAccount,
    getConnectedAccounts,
    getActiveConfig,
    resetDemo,
    addAccount,
    updateAccountProfile,
    async autoDetectAccounts() {
      return { detected: [], accounts: state.accounts };
    },
    async startAccountLogin(input) {
      const prov = getProvider(input.providerId);
      const acct = addAccount({
        providerId: input.providerId,
        alias: (prov?.name || input.providerId) + ' 新账号',
        ownerName: state.user?.name || '演示用户',
        maskedEmail: input.providerId === 'ollama' ? `127.0.0.1:${input.port || 11434}` : 'u***r@example.com',
      });
      return { sessionId: uid('login'), providerId: input.providerId, status: 'completed', authUrl: null, message: '演示登录已完成', account: acct };
    },
    async pollAccountLogin() {
      return { status: 'completed' };
    },
    async cancelAccountLogin() {
      return { status: 'cancelled' };
    },
    async submitAccountLoginCode() {
      return { status: 'completed' };
    },
    async openAccountLoginUrl() {
      return { opened: true };
    },
    async openOfficialUrl() {
      return { opened: true };
    },
    deleteAccount(id) {
      state.accounts = state.accounts.filter(a => a.id !== id);
      save();
      return { deleted: true, id };
    },
    reauthAccount,
    disconnectAccount,
    reconnectAccount,
    updateUserAndSettings,
    togglePinProject,
    toggleArchiveProject,
    deleteProject,
    renameProject,
    pickWorkspaceFolder: async () => ({ path: null }),
    browseWorkspaceFolders: async () => ({ currentPath: null, parentPath: null, entries: [], shortcuts: [] }),
    createWorkspaceFolder: async () => ({ path: '', name: '' }),
    updateProjectWorkspace(projectId, workspaceDir) {
      const proj = getProject(projectId);
      if (!proj) return null;
      proj.workspaceDir = workspaceDir?.trim() || null;
      proj.workMode = proj.workspaceDir ? 'work' : 'chat';
      save();
      return proj;
    },
    setStaffingPool(projectId, pool) {
      const proj = getProject(projectId);
      if (!proj) throw new Error('未找到项目。');
      proj.staffingPool = {
        mode: pool?.mode === 'pool' ? 'pool' : 'auto',
        ...(pool?.mode === 'pool' && pool?.fillAll === true ? { fillAll: true } : {}),
        candidates: (pool?.candidates || []).map(item => ({
          providerId: item.providerId, accountId: item.accountId, modelId: item.modelId, effort: item.effort,
        })),
      };
      save();
      return proj;
    },
    moveProjectToGroup,
    createGroup,
    toggleGroupCollapse,
    sendCrossProjectMessage,
    createProjectFromWizard,
    addMemberToProject,
    updateMemberProfile,
    sendMemberDirectMessage,
    stopMemberTask,
    dismissAlert,
    markRunRead,
    startDemoRun,
    startRun: startDemoRun,
    reworkRun: async () => null,
    updateRunBudget: async () => null,
    getRunEvidence: () => ({ items: [], stats: { total: 0, cacheHits: 0, estimatedSavedChars: 0 }, nextOffset: null }),
    fetchRunEvidence: async () => ({ items: [], stats: { total: 0, cacheHits: 0, estimatedSavedChars: 0 }, nextOffset: null }),
    getRunCheckpoint: () => null,
    fetchRunCheckpoint: async () => null,
    getRunSnapshots: () => ({ snapshots: [], revertibleCount: 0 }),
    fetchRunSnapshots: async () => ({ snapshots: [], revertibleCount: 0 }),
    revertStep: async () => ({ reverted: false }),
    addProjectRule: async (projectId, text) => {
      const proj = getProject(projectId);
      if (!proj) return null;
      proj.projectRules = [...(proj.projectRules || []), { id: uid('rule'), text: String(text || '').trim(), created_at: new Date().toISOString() }];
      save();
      return proj.projectRules.at(-1);
    },
    deleteProjectRule: async (projectId, ruleId) => {
      const proj = getProject(projectId);
      if (!proj) return { deleted: false };
      proj.projectRules = (proj.projectRules || []).filter(r => r.id !== ruleId);
      save();
      return { deleted: true };
    },
    getProjectSchedules: projectId => normalizeScheduleList(getProject(projectId)?.schedules || []),
    fetchProjectSchedules: async projectId => normalizeScheduleList(getProject(projectId)?.schedules || []),
    createSchedule: async (projectId, input) => {
      const proj = getProject(projectId);
      if (!proj) return null;
      const now = new Date().toISOString();
      const item = normalizeScheduleRecord({
        ...input,
        id: uid('sched'),
        projectId,
        enabled: input.enabled !== false,
        createdAt: now,
        updatedAt: now,
      });
      proj.schedules = [item, ...(proj.schedules || [])];
      save();
      return item;
    },
    updateSchedule: async (projectId, scheduleId, patch) => {
      const proj = getProject(projectId);
      if (!proj) return null;
      const list = proj.schedules || [];
      const idx = list.findIndex(s => s.id === scheduleId);
      if (idx === -1) return null;
      list[idx] = normalizeScheduleRecord({ ...list[idx], ...patch, id: scheduleId, projectId, updatedAt: new Date().toISOString() });
      proj.schedules = list;
      save();
      return list[idx];
    },
    deleteSchedule: async (projectId, scheduleId) => {
      const proj = getProject(projectId);
      if (!proj) return { deleted: false };
      proj.schedules = (proj.schedules || []).filter(s => s.id !== scheduleId);
      save();
      return { deleted: true, id: scheduleId };
    },
    triggerSchedule: async (projectId, scheduleId) => {
      const proj = getProject(projectId);
      const item = (proj?.schedules || []).find(s => s.id === scheduleId);
      if (!proj || !item) return { triggered: false };
      item.lastFiredAt = new Date().toISOString();
      if (item.action === 'start' && item.prompt) {
        const run = startDemoRun(projectId, {
          prompt: item.prompt,
          budgetId: item.options?.budgetTier || 'standard',
          permissionId: item.options?.permissionLevel || 'read_only',
        });
        save();
        return { triggered: true, action: 'start', runId: run?.id || null };
      }
      save();
      return { triggered: true, action: item.action };
    },
    draftBrief: async (_projectId, prompt) => ({ brief: `### 任务目标\n${prompt}\n\n### 验收标准\n1. 清晰完成需求并核验边界。`, openQuestions: [], usedModel: false }),
    getVoiceCorrectionService: async () => localDemoVoiceCorrect('').service,
    correctVoiceTranscript: async (_projectId, transcript) => localDemoVoiceCorrect(transcript),
    getMcpConfig: async () => null,
    getProjectHandoff: async () => null,
    approvePlan: async () => ({ approved: true }),
    decideStaffing: async (_projectId, runId, approved) => ({ approved: Boolean(approved), runId }),
    async listMemories(query = '') {
      const list = Array.isArray(state.memories) ? state.memories : [];
      const q = String(query || '').trim().toLowerCase();
      return list
        .filter(item => !q || String(item.content || '').toLowerCase().includes(q))
        .slice()
        .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')) || String(b.id || '').localeCompare(String(a.id || '')));
    },
    async createMemory(input = {}) {
      const content = String(input.content || '').trim();
      if (!content || content.length > 2000) throw new Error('记忆内容须为 1 至 2000 个字符。');
      const scope = input.scope === 'project' ? 'project' : 'global';
      const projectId = scope === 'project' ? String(input.projectId || '').trim() : null;
      if (scope === 'project' && (!projectId || !getProject(projectId))) {
        throw new Error('请选择有效的项目范围。');
      }
      const entry = {
        id: uid('mem'),
        content,
        source: 'settings',
        scope,
        projectId,
        enabled: input.enabled !== false,
        updatedAt: new Date().toISOString(),
      };
      state.memories = [entry, ...(Array.isArray(state.memories) ? state.memories : [])];
      save();
      return entry;
    },
    async updateMemory(id, patch = {}) {
      const list = Array.isArray(state.memories) ? state.memories : [];
      const target = list.find(item => item.id === id);
      if (!target) throw new Error('未找到该记忆。');
      if (patch.content !== undefined) {
        const content = String(patch.content || '').trim();
        if (!content || content.length > 2000) throw new Error('记忆内容须为 1 至 2000 个字符。');
        target.content = content;
      }
      if (patch.enabled !== undefined) target.enabled = Boolean(patch.enabled);
      if (patch.scope !== undefined) {
        const scope = patch.scope === 'project' ? 'project' : 'global';
        const projectId = scope === 'project' ? String(patch.projectId || '').trim() : null;
        if (scope === 'project' && (!projectId || !getProject(projectId))) {
          throw new Error('请选择有效的项目范围。');
        }
        target.scope = scope;
        target.projectId = projectId;
      }
      target.updatedAt = new Date().toISOString();
      save();
      return { ...target };
    },
    async deleteMemory(id) {
      const list = Array.isArray(state.memories) ? state.memories : [];
      const before = list.length;
      state.memories = list.filter(item => item.id !== id);
      if (state.memories.length === before) throw new Error('未找到该记忆。');
      save();
      return { deleted: true };
    },
    triggerDemoPrimaryExhaustedHandoff,
    triggerDemoPrimaryRecoverySwitchback,
    triggerDemoBothUnavailablePause,
    triggerDemoHandoffFailure,
    retryDemoEdgeHandoff,
    formatBudgetLabel,
  };
}

const liveProviders = [
    { id: 'codex', name: 'Codex', billingType: 'subscription' },
    { id: 'antigravity', name: 'Antigravity', billingType: 'subscription' },
    { id: 'claude-code', name: 'Claude Code', billingType: 'subscription' },
    { id: 'grok-build', name: 'Grok Build', billingType: 'subscription' },
    { id: 'openai-api', name: 'OpenAI API', billingType: 'payg' },
    { id: 'anthropic-api', name: 'Claude API', billingType: 'payg' },
    { id: 'gemini-api', name: 'Gemini API', billingType: 'payg' },
    { id: 'deepseek-api', name: 'DeepSeek API', billingType: 'payg' },
    { id: 'compatible-api', name: 'OpenAI-compatible API', billingType: 'payg' },
    // ACP transport and the provider's billing policy are independent.
    { id: 'deepseek-harness', name: 'DeepSeek Harness', billingType: 'payg' },
    { id: 'minimax-code', name: 'MiniMax Code', billingType: 'subscription' },
    { id: 'ollama', name: '本地 Ollama', billingType: 'local' },
    { id: 'mock', name: '内置模拟', billingType: 'local' },
];

async function request(path, body, options = {}) {
  const response = await fetch(path, body === undefined ? options : {
    ...options, method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || data === null) {
    const error = new Error(data?.error || '\u9884\u89c8\u540e\u7aef\u6682\u65f6\u65e0\u6cd5\u8fde\u63a5\u3002');
    error.code = data?.code;
    error.worktree = data?.worktree;
    error.recoveryHint = data?.recoveryHint;
    throw error;
  }
  return data;
}

export async function probeAccountAcp(accountId, send = request) {
  const data = await send('/api/accounts/' + encodeURIComponent(accountId) + '/probe-acp', {});
  if (data?.passed !== true) throw new Error(typeof data?.error === 'string' ? data.error : '');
  return data;
}

export function createStudioAdapter(onChange) {
  return new URLSearchParams(location.search).get('demo') === '1' ? createDemoAdapter(onChange) : createLiveAdapter(onChange);
}

function localFaultReports() {
  if (!['http:', 'https:'].includes(location.protocol)
      || !['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname)) return null;
  const options = { mode: 'same-origin', redirect: 'error', cache: 'no-store' };
  return {
    list: () => request('/api/fault-reports', undefined, options),
    read: id => request('/api/fault-reports/read', { id }, options),
    ack: id => request('/api/fault-reports/ack', { id }, options),
    open: () => request('/api/fault-reports/open', {}, options),
  };
}

function createLiveAdapter(onChange) {
  const state = {
    providers: liveProviders.map(p => ({ ...p, models: [] })), accounts: [], projects: [], groups: [], alerts: [],
    user: { name: '本地用户', initials: '本', isDefaultName: true, roleTitle: '', email: '', googleAvatarUrl: null },
    settings: { showCompletionPopup: true, showUnreadBadges: true, rightRailOpenOnHome: true },
  };
  const snapshots = new Map();
  const callbacks = new Map();
  const localPositions = new Map();
  const evidenceCache = new Map();
  const checkpointCache = new Map();
  const snapshotsCache = new Map();
  const schedulesCache = new Map();
  let queue = Promise.resolve();
  let accountsFetchedAt = 0;
  let cacheSignature = '';
  let legacyModels = [];
  const getProvider = id => state.providers.find(provider => provider.id === id);
  const getAccount = id => state.accounts.find(account => account.id === id) || null;
  const getProject = id => state.projects.find(project => project.id === id) || null;
  const getConnectedAccounts = providerId => state.accounts.filter(account =>
    ['connected', 'quota_exhausted'].includes(account.status) && (!providerId || account.providerId === providerId));
  const getModels = (providerId, accountId) =>
    (accountId ? getAccount(accountId) : getConnectedAccounts(providerId)[0])?.models ?? [];
  const getModel = (providerId, modelId, accountId) => getModels(providerId, accountId).find(model => model.id === modelId) || null;
  const endpoint = id => '/api/projects/' + encodeURIComponent(id);
  const prefs = (key, value) => post('/api/ui/' + key, value);
  const terminal = new Set(['COMPLETED', 'APPROVED', 'REJECTED']);

  const EVENT_KIND_LABELS = {
    WORKING: '正在执行',
    TASK_DONE: '步骤完成',
    TASK_BLOCKED: '执行受阻',
    PREFLIGHT_OK: '开工体检',
    PREFLIGHT_FAILED: '体检阻塞',
    ASSIGN: '下发分工',
    REPORT: '回传成果',
    SUBMIT: '提交审查',
    REVISION_REQUEST: '审查返工',
    APPROVED: '审查通过',
    REJECTED: '审查驳回',
    PEER_MESSAGE: '成员交流',
    PEER_REPLY: '成员回复',
    AUTO_FAILOVER: '自动接管',
    QUOTA_HANDOFF: '额度交接',
    REROUTE: '自动改派',
    ACCOUNT_HANDOFF: '主备切换',
    MEMBER_RESTED: '本轮暂休',
    STAFFING_ADDED: '临时增援',
    STAFFING_POOL_UNAVAILABLE: '候选池不可用',
    TASK_SKIPPED: '跳过步骤',
    SELF_VERIFY_RESULT: '送审门禁',
    OP_RECONCILED: '断线核对跳过',
    OP_UNCERTAIN: '外部操作待确认',
    SESSION_RESUMED: '会话续接',
    PLAN: '执行方案',
    PLAN_APPROVAL_REQUIRED: '方案待批',
    USER_STEER: '用户纠偏',
    USER_STEER_APPLIED: '纠偏已送达',
    FINAL_REPLY: '最终交付',
    FILE_CHANGED: '修改文件',
    FILE_READ: '读取检索',
    FILE_LIST: '浏览目录',
    COMMAND_RAN: '执行命令',
    WEB_SEARCH: '联网搜索',
    WEB_FETCH: '抓取网页',
    BROWSER_ACTION: '浏览器操作',
    EVIDENCE_ADDED: '归档资料',
    EVIDENCE_CACHE_HIT: '命中缓存',
    STEP_SNAPSHOT: '步骤快照',
    RETRY: '异常重试',
    MODEL_FAILED: '调用失败',
    SCOPE_WARNING: '范围提示',
    POLICY_DENIED: '权限拦截',
    APPROVAL_REQUIRED: '等待审批',
    DEADLINE_ALARM: '闹钟提醒',
    MEMBER_RUN_NOTE: '本轮私聊',
    RUN_RESUMED: '续跑恢复',
  };

  function formatStudioEventText(e) {
    if (!e) return '';
    if (e.kind === 'ACCOUNT_HANDOFF') {
      try { const h = JSON.parse(e.text); return `${h.from} → ${h.to} · ${h.step} · ${h.reason}`; }
      catch { return e.text; }
    }
    if (e.kind === 'PEER_MESSAGE' || e.kind === 'PEER_REPLY') {
      try {
        const p = JSON.parse(e.text);
        if (p && typeof p.summary === 'string') {
          const act = { supplement: '补充证据', challenge: '提出质疑', confirm: '确认一致' }[p.action] || '成员互通';
          const refs = Array.isArray(p.evidenceRefs) && p.evidenceRefs.length ? `\n引用资料：${p.evidenceRefs.join('、')}` : '';
          return `【${act}】${p.summary}${refs}`;
        }
      } catch {}
    }
    if (e.kind === 'EVIDENCE_ADDED' || e.kind === 'EVIDENCE_CACHE_HIT') {
      try {
        const ev = JSON.parse(e.text);
        if (ev?.code) return e.kind === 'EVIDENCE_CACHE_HIT' ? `命中共享资料缓存 ${ev.code}` : `归档共享资料 ${ev.code}`;
      } catch {}
    }
    if (e.kind === 'AUTO_FAILOVER') {
      try {
        const f = JSON.parse(e.text);
        return `负责人自动接管：${f.task ? `任务「${f.task}」· ` : ''}${f.reason || '原成员异常，已改派空闲成员继续'}`;
      } catch {}
    }
    if (e.kind === 'SMART_ROUTING') return '智能工作 · ' + e.text;
    if (e.kind === 'DIFFICULTY_ASSESSED') {
      try {
        const a = JSON.parse(e.text);
        return `难度评估：${a.level || '常规'}${a.reason ? ` · ${a.reason}` : ''}`;
      } catch {}
    }
    if (e.kind === 'STAFFING_APPROVAL_REQUIRED') {
      try {
        const reqs = JSON.parse(e.text);
        if (Array.isArray(reqs)) return `申请本轮临时增员 ${reqs.length} 人：${reqs.map(r => r.name || r.role || '成员').join('、')}`;
      } catch {}
    }
    if (e.kind === 'CONTEXT_READY') {
      try {
        const info = JSON.parse(e.text);
        if (Number.isSafeInteger(info.contextMs) && Number.isSafeInteger(info.skillsMs)) {
          return `上下文准备 ${info.contextMs} ms，其中技能匹配 ${info.skillsMs} ms`;
        }
      } catch {}
      return '上下文已准备';
    }
    if (e.kind === 'DEADLINE_ALARM') {
      const alarm = parseDeadlineAlarmEvent(e);
      return `⏰ 闹钟到点：${alarm?.message || e.text}`;
    }
    if (e.kind === 'RUN_ALERT') {
      try {
        const al = JSON.parse(e.text);
        return al.reason || e.text;
      } catch {}
    }
    return String(e.text || '');
  }

  function sortEventsNewestFirst(list) {
    return list
      .map((item, idx) => ({ item, idx }))
      .sort((a, b) => {
        const aid = Number(a.item?.id);
        const bid = Number(b.item?.id);
        if (Number.isFinite(aid) && Number.isFinite(bid) && aid !== bid) return bid - aid;
        const at = String(a.item?.time || '');
        const bt = String(b.item?.time || '');
        if (at !== bt) return bt.localeCompare(at);
        return b.idx - a.idx;
      })
      .map(entry => entry.item);
  }

  function buildMemberLogsForRun(memberId, runEvents, runStatus, memberStatus, taskSummary) {
    const relevant = runEvents.filter(e =>
      (e.from_id === memberId || e.to_id === memberId)
      && e.kind !== 'USER'
      && e.kind !== 'RUN_ALERT'
    );
    const ordered = sortEventsNewestFirst(relevant);
    const logs = ordered.map(e => {
      const isActive = runStatus === 'running' && e.kind === 'WORKING'
        && !relevant.some(other =>
          Number(other.id) > Number(e.id)
          && ['TASK_DONE', 'REPORT', 'FINAL_REPLY', 'MODEL_FAILED', 'APPROVED', 'REJECTED'].includes(other.kind)
          && (other.from_id === memberId || other.to_id === memberId)
        );
      return {
        id: e.id,
        time: e.time,
        kind: e.kind,
        kindLabel: EVENT_KIND_LABELS[e.kind] || e.kind,
        text: formatStudioEventText(e),
        isActive,
        isDone: ['TASK_DONE', 'REPORT', 'FINAL_REPLY', 'APPROVED'].includes(e.kind),
        isHandoff: ['ACCOUNT_HANDOFF', 'EVIDENCE_CACHE_HIT', 'STEP_SNAPSHOT', 'AUTO_FAILOVER', 'QUOTA_HANDOFF', 'REROUTE', 'ASSIGN', 'SUBMIT', 'PEER_MESSAGE', 'PEER_REPLY'].includes(e.kind),
        isError: ['SCOPE_WARNING', 'MODEL_FAILED', 'DEADLINE_ALARM', 'POLICY_DENIED', 'REJECTED', 'FILE_ERROR', 'TASK_BLOCKED', 'PREFLIGHT_FAILED'].includes(e.kind),
      };
    });
    // 如果当前正在运行且还没有置顶的 isActive 条目，将正在做的工作置顶到索引 0
    if (runStatus === 'running' && ['running', 'rerouted', 'waiting_approval'].includes(memberStatus) && !logs.some(item => item.isActive)) {
      logs.unshift({
        id: `live-${memberId}`,
        time: new Date().toISOString(),
        kind: 'WORKING',
        kindLabel: memberStatus === 'waiting_approval' ? '等待审批' : '正在执行',
        text: taskSummary || '正在处理当前指派的工作…',
        isActive: true,
        isDone: false,
        isHandoff: false,
        isError: false,
      });
    }
    return logs;
  }

  function mapProject(project, data, meta, allProjects = []) {
    const events = data.events || [];
    const dataMembership = data.members || [];
    const latest = data.runs[0];
    const alerts = events.filter(e => e.kind === 'RUN_ALERT').flatMap(e => {
      try { return [{ ...JSON.parse(e.text), id: String(e.id), time: e.time }]; } catch { return []; }
    });
    const latestMeta = latest ? data.runMeta?.[latest.id] : null;
    const latestChk = latest
      ? (Array.isArray(data.checkpoints) ? data.checkpoints.find(c => c.runId === latest.id) : data.checkpoints?.[latest.id])
      : null;
    const latestAwaitingApproval = Boolean(
      latest && latest.state === 'PAUSED' && (
        latestMeta?.awaitingPlanApproval
        || latestMeta?.staffingDecision === 'pending'
        || latestChk?.pauseKind === 'APPROVAL'
      ),
    );
    const activeAlerts = latestAwaitingApproval
      ? []
      : alerts.filter(alert => !meta.dismissed.includes(Number(alert.id)) && (!latest || alert.runId === latest.id));
    if (activeAlerts.length && latest && (latest.state === 'PAUSED' || latest.state === 'FAILED' || latest.state === 'INTERRUPTED')) {
      state.alerts.push(activeAlerts.at(-1));
    }
    const latestEvents = events.filter(e => e.run_id === latest?.id);
    const latestStatus = { COMPLETED: 'completed', APPROVED: 'completed', REJECTED: 'error', RUNNING: 'running',
      PAUSED: 'paused', INTERRUPTED: 'paused', STOPPED: 'stopped', FAILED: 'error' }[latest?.state] ?? 'idle';
    const members = dataMembership.map((member, index) => {
      const legacy = legacyModels.find(model => model.id === member.modelId);
      const binding = member.primary ?? { providerId: legacy?.provider ?? 'mock',
        accountId: legacy?.provider === 'mock' ? 'builtin-mock' : '', modelId: legacy?.model ?? '', effort: member.effort ?? 'default' };
      const lastSignal = latestEvents.findLast(e => e.to_id === member.id || e.from_id === member.id);
      const handoff = latestEvents.filter(e => e.kind === 'ACCOUNT_HANDOFF' && e.to_id === member.id).map(e => {
        try { return { ...JSON.parse(e.text), time: e.time }; } catch { return null; }
      }).filter(Boolean).at(-1);
      const rolePeers = dataMembership.filter(item => item.role === member.role);
      const offset = rolePeers.indexOf(member);
      const savedPos = localPositions.get(member.id) || meta.positions.find(item => item.memberId === member.id);
      const isPaused = latest?.state === 'PAUSED' && alerts.some(a => a.runId === latest.id && a.targetId === member.id);
      const waiting = latest?.state === 'RUNNING' && data.approvals?.some(a => a.run_id === latest?.id && a.member_id === member.id && a.status === 'PENDING');
      const model = getModel(binding.providerId, binding.modelId, binding.accountId);
      const activeSlot = handoff?.activeSlot ?? 'primary';
      const status = latest?.state === 'STOPPED' ? 'idle'
        : isPaused ? 'paused' : waiting ? 'waiting_approval'
        : latest?.state === 'RUNNING' && activeSlot === 'backup' ? 'rerouted'
        : lastSignal?.kind === 'MODEL_FAILED' ? 'error' : latest?.state === 'RUNNING' && lastSignal?.kind === 'WORKING' ? 'running'
        : latest && terminal.has(latest.state) ? 'completed' : 'idle';
      const notes = (data.memberNotes?.[member.id] ?? []).map(note => ({ ...note, scope: 'long_term' }));
      const runNotes = data.runNotes.filter(note => note.member_id === member.id).map(note => ({ ...note, scope: 'run' }));
      const taskSummary = model ? (isPaused ? alerts.findLast(a => a.targetId === member.id)?.reason : lastSignal?.kind === 'WORKING' ? lastSignal.text : '')
        : '当前账号或模型不可用，请更换。';
      const logs = buildMemberLogsForRun(member.id, latestEvents, latestStatus, status, taskSummary);
      const memberBackups = Array.isArray(member.backups) && member.backups.length
        ? member.backups
        : (member.backup ? [member.backup] : []);
      const activeBackupBinding = activeSlot === 'backup' && handoff?.toAccountId
        ? (memberBackups.find(b => b.accountId === handoff.toAccountId && (!handoff.toModelId || b.modelId === handoff.toModelId))
          || (handoff.toProviderId && handoff.toModelId ? {
            accountId: handoff.toAccountId,
            providerId: handoff.toProviderId,
            modelId: handoff.toModelId,
            modelName: handoff.toModelName || handoff.toModelId,
            effort: handoff.toEffort || 'default',
          } : null))
        : null;
      return { ...binding, id: member.id, baseRole: member.role, displayName: member.name, responsibility: member.function,
        backup: memberBackups[0] || null, backups: memberBackups,
        activeBackupAccountId: activeSlot === 'backup' ? (handoff?.toAccountId || memberBackups[0]?.accountId || null) : null,
        activeBackupBinding,
        leaderId: member.leaderId, activeSlot, status,
        taskSummary,
        logs, directMessages: [...notes, ...runNotes], longTermInstructions: notes,
        pos: savedPos || { x: member.role === 'GENERAL_LEADER' ? 235 : member.role === 'REVIEWER' ? 570
          : Math.round(100 + (offset / Math.max(1, rolePeers.length - 1)) * 590),
          y: member.role === 'GENERAL_LEADER' || member.role === 'REVIEWER' ? 100 : member.role === 'LEADER' ? 248 : 393 + Math.floor(index / 8) * 110 },
      };
    });
    const projectNameMap = new Map((allProjects || []).map(p => [p.id, p.name]));
    const archivedProjectIds = new Set((meta.projects || []).filter(row => Boolean(row?.archived)).map(row => row.projectId));
    const activeProjectIds = new Set((allProjects || []).map(p => p.id).filter(id => !archivedProjectIds.has(id)));
    const isSelfArchived = archivedProjectIds.has(project.id);
    const crossProjectInbox = isSelfArchived
      ? []
      : meta.messages.filter(msg => msg.toProjectId === project.id && activeProjectIds.has(msg.fromProjectId));
    const crossProjectRelated = isSelfArchived
      ? []
      : meta.messages.filter(msg => msg.toProjectId === project.id || msg.fromProjectId === project.id);
    const crossLinkMap = new Map();
    for (const msg of crossProjectRelated) {
      const isOut = msg.fromProjectId === project.id;
      const peerProjectId = isOut ? msg.toProjectId : msg.fromProjectId;
      if (!peerProjectId || peerProjectId === project.id || !activeProjectIds.has(peerProjectId)) continue;
      const peerProjectName = projectNameMap.get(peerProjectId) || (!isOut && msg.fromProjectName) || '合作项目';
      if (!crossLinkMap.has(peerProjectId)) {
        crossLinkMap.set(peerProjectId, {
          id: `xproj-${peerProjectId}`,
          peerProjectId,
          peerProjectName,
          unreadCount: 0,
          latestTime: msg.time || '',
          messages: [],
        });
      }
      const bucket = crossLinkMap.get(peerProjectId);
      if (!isOut && msg.unread) bucket.unreadCount += 1;
      if ((msg.time || '') > (bucket.latestTime || '')) bucket.latestTime = msg.time || '';
      bucket.messages.push({
        id: msg.id,
        direction: isOut ? 'out' : 'in',
        fromProjectId: msg.fromProjectId,
        fromProjectName: msg.fromProjectName || projectNameMap.get(msg.fromProjectId) || project.name,
        toProjectId: msg.toProjectId,
        toProjectName: projectNameMap.get(msg.toProjectId) || peerProjectName,
        content: msg.content,
        time: msg.time || '',
        unread: Boolean(!isOut && msg.unread),
      });
    }
    const crossProjectLinks = [...crossLinkMap.values()]
      .map(link => ({
        ...link,
        messages: [...link.messages].sort((a, b) => String(b.time || '').localeCompare(String(a.time || ''))),
      }))
      .sort((a, b) => String(b.latestTime || '').localeCompare(String(a.latestTime || '')));
    const glMember = members.find(m => m.baseRole === 'GENERAL_LEADER') || null;
    const reviewerMembers = members.filter(m => m.baseRole === 'REVIEWER');
    const formatDurationCn = (sec, approx = false) => {
      const s = Math.max(0, Math.round(Number(sec) || 0));
      if (s < 60) return `${approx ? '约 ' : ''}${Math.max(1, s)} 秒`;
      const mins = Math.floor(s / 60);
      const remS = s % 60;
      if (mins < 60) {
        if (approx && mins >= 5) return `约 ${Math.round(s / 60)} 分钟`;
        if (approx && mins >= 2) {
          const roundedSec = Math.round(remS / 10) * 10;
          return roundedSec === 60 ? `约 ${mins + 1} 分钟` : roundedSec > 0 ? `约 ${mins} 分 ${roundedSec} 秒` : `约 ${mins} 分钟`;
        }
        return remS > 0 ? `${approx ? '约 ' : ''}${mins} 分 ${remS} 秒` : `${approx ? '约 ' : ''}${mins} 分钟`;
      }
      const hrs = Math.floor(mins / 60);
      const remM = mins % 60;
      return remM > 0 ? `${approx ? '约 ' : ''}${hrs} 小时 ${remM} 分` : `${approx ? '约 ' : ''}${hrs} 小时`;
    };
    const histDurations = [];
    const histStepSecs = [];
    for (const r of data.runs) {
      if (!terminal.has(r.state)) continue;
      const rEvs = events.filter(e => e.run_id === r.id);
      const startMs = Date.parse(r.started || rEvs[0]?.time || '');
      const endMs = Date.parse(rEvs.at(-1)?.time || '');
      if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
        const dur = Math.round((endMs - startMs) / 1000);
        if (dur >= 5 && dur <= 7200) {
          histDurations.push(dur);
          const doneCnt = rEvs.filter(e => ['PLAN', 'TASK_DONE', 'APPROVED', 'REJECTED'].includes(e.kind)).length;
          if (doneCnt > 0) histStepSecs.push(Math.max(12, Math.min(360, dur / doneCnt)));
        }
      }
    }
    const histRunAvgSec = histDurations.length
      ? Math.round(histDurations.slice(0, 5).reduce((a, b) => a + b, 0) / Math.min(5, histDurations.length))
      : null;
    const histStepAvgSec = histStepSecs.length
      ? Math.round(histStepSecs.slice(0, 5).reduce((a, b) => a + b, 0) / Math.min(5, histStepSecs.length))
      : null;
    const runs = data.runs.map((row, index) => {
      const runEvents = events.filter(e => e.run_id === row.id);
      const chk = data.checkpoints[row.id];
      const runMeta = data.runMeta?.[row.id];
      const stateStatus = { COMPLETED: 'completed', APPROVED: 'completed', REJECTED: 'error', RUNNING: 'running',
        PAUSED: 'paused', INTERRUPTED: 'paused', STOPPED: 'stopped', FAILED: 'error' }[row.state] ?? 'idle';
      const result = runEvents.findLast(e => e.kind === 'FINAL_REPLY');
      const steerEvents = runEvents.filter(e => e.kind === 'USER_STEER' || e.kind === 'USER_STEER_APPLIED');
      const memberLogs = Object.fromEntries(members.map(m => [
        m.id,
        buildMemberLogsForRun(
          m.id,
          runEvents,
          stateStatus,
          row.id === latest?.id ? m.status : (stateStatus === 'completed' ? 'completed' : 'idle'),
          row.id === latest?.id ? m.taskSummary : '',
        ),
      ]));

      const collectPairTransfers = (fromId, toId, includeReviewExtras = false) => {
        const matched = runEvents.filter(e => {
          if (e.kind === 'RUN_ALERT' || e.kind === 'USER') return false;
          const direct = (e.from_id === fromId && e.to_id === toId) || (e.from_id === toId && e.to_id === fromId);
          if (direct) return true;
          if (includeReviewExtras && e.kind === 'SELF_VERIFY_RESULT' && (e.to_id === toId || e.to_id === fromId)) return true;
          return false;
        });
        const sorted = sortEventsNewestFirst(matched);
        const list = sorted.map(e => ({
          id: e.id,
          time: e.time,
          kind: e.kind,
          kindLabel: EVENT_KIND_LABELS[e.kind] || e.kind,
          fromId: e.from_id || fromId,
          toId: e.to_id || toId,
          direction: e.from_id === toId ? 'reverse' : 'forward',
          text: formatStudioEventText(e),
          isError: ['MODEL_FAILED', 'REJECTED', 'SCOPE_WARNING', 'POLICY_DENIED', 'RETRY'].includes(e.kind),
          isActive: false,
        }));
        // 如果正在运行且目标/源节点正在处理这条连线上的工作，置顶「正在传输/处理」动态条目
        if (stateStatus === 'running') {
          const toMember = members.find(m => m.id === toId);
          const fromMember = members.find(m => m.id === fromId);
          const toWorking = runEvents.findLast(e => e.to_id === toId && e.kind === 'WORKING');
          const toDoneAfter = toWorking && runEvents.some(e =>
            Number(e.id) > Number(toWorking.id)
            && (e.from_id === toId || e.to_id === toId)
            && ['TASK_DONE', 'REPORT', 'MODEL_FAILED', 'APPROVED', 'REJECTED'].includes(e.kind)
          );
          if (toWorking && !toDoneAfter && (list.some(t => t.kind === 'ASSIGN' || t.kind === 'SUBMIT') || fromMember?.baseRole === 'GENERAL_LEADER' || toMember?.leaderId === fromId)) {
            list.unshift({
              id: `live-${fromId}-${toId}`,
              time: toWorking.time,
              kind: 'WORKING',
              kindLabel: '正在传输 / 处理中',
              fromId,
              toId,
              direction: 'forward',
              text: `${toMember?.displayName || '接收方'} 正在执行当前任务：${formatStudioEventText(toWorking)}`,
              isError: false,
              isActive: true,
            });
          } else if (list[0]?.kind === 'PEER_MESSAGE') {
            list[0].isActive = true;
          }
        }
        return list;
      };

      const edges = [];
      const addHierarchyEdge = (fromId, toId, label, isReviewEdge = false) => {
        if (!fromId || !toId || fromId === toId) return;
        const transfers = collectPairTransfers(fromId, toId, isReviewEdge);
        const hasLive = transfers.some(t => t.isActive);
        const latestTx = transfers[0];
        const edgeStatus = hasLive
          ? 'running'
          : (latestTx?.kind === 'REJECTED' || latestTx?.kind === 'MODEL_FAILED') ? 'error'
          : transfers.length > 0 ? 'completed'
          : stateStatus === 'running' ? 'idle' : stateStatus === 'completed' ? 'completed' : 'idle';
        edges.push({
          id: `e-${fromId}-${toId}`,
          from: fromId,
          to: toId,
          kind: 'hierarchy',
          status: edgeStatus,
          label,
          stepName: isReviewEdge ? '交付物审查与返工通道' : '任务分派与成果回传通道',
          detail: latestTx ? `【${latestTx.kindLabel}】${latestTx.text}` : '',
          transfers,
          isTransferring: hasLive,
        });
      };
      if (glMember) {
        for (const rv of reviewerMembers) addHierarchyEdge(glMember.id, rv.id, '提交审查', true);
      }
      for (const m of members) {
        if (m.baseRole === 'LEADER' && glMember) addHierarchyEdge(glMember.id, m.id, '分派', false);
        else if (m.baseRole === 'PARTICIPANT') {
          const parentId = m.leaderId || glMember?.id;
          if (parentId) addHierarchyEdge(parentId, m.id, '协作', false);
        }
      }

      for (const event of runEvents.filter(e => ['SUBMIT', 'PEER_MESSAGE', 'PEER_REPLY', 'AUTO_FAILOVER', 'QUOTA_HANDOFF', 'REROUTE'].includes(e.kind) && e.from_id && e.to_id)) {
        const pairMatch = edges.find(edge =>
          (edge.from === event.from_id && edge.to === event.to_id)
          || (edge.from === event.to_id && edge.to === event.from_id && edge.kind === 'hierarchy')
        );
        if (pairMatch && event.kind === 'SUBMIT') {
          // 审查链路已纳入总负责 -> 审查员的主连线，无需重复建线
          continue;
        }
        const isPeer = event.kind === 'PEER_MESSAGE' || event.kind === 'PEER_REPLY';
        const sortedPair = [event.from_id, event.to_id].sort().join('-');
        const id = event.kind === 'AUTO_FAILOVER'
          ? `failover-${event.from_id}-${event.to_id}`
          : isPeer
            ? `peer-${sortedPair}`
            : `e-${event.from_id}-${event.to_id}`;
        const detailText = formatStudioEventText(event);
        const edgeLabel = event.kind === 'SUBMIT' ? '交接审查'
          : event.kind === 'AUTO_FAILOVER' ? '自动接管'
          : event.kind === 'QUOTA_HANDOFF' ? '额度交接'
          : event.kind === 'REROUTE' ? '自动改派'
          : '成员交流';
        const existingEdge = edges.find(edge => edge.id === id);
        if (!existingEdge) {
          const transfers = collectPairTransfers(event.from_id, event.to_id, false);
          const latestKind = transfers[0]?.kind;
          const peerWaiting = isPeer && stateStatus === 'running' && latestKind === 'PEER_MESSAGE';
          edges.push({
            id,
            from: event.from_id,
            to: event.to_id,
            kind: 'handoff',
            status: event.kind === 'AUTO_FAILOVER' || event.kind === 'QUOTA_HANDOFF' || event.kind === 'REROUTE'
              ? (stateStatus === 'running' ? 'running' : 'completed')
              : peerWaiting ? 'waiting_reply' : 'completed',
            label: edgeLabel,
            stepName: edgeLabel === '成员交流' ? '成员间双向互通' : '任务交接与接管',
            detail: detailText,
            transfers,
            isTransferring: transfers.some(t => t.isActive),
          });
        } else {
          existingEdge.detail = detailText;
          existingEdge.transfers = collectPairTransfers(existingEdge.from, existingEdge.to, false);
          existingEdge.isTransferring = existingEdge.transfers.some(t => t.isActive);
          if (isPeer) {
            const latestKind = existingEdge.transfers[0]?.kind;
            existingEdge.status = stateStatus === 'running' && latestKind === 'PEER_MESSAGE' ? 'waiting_reply' : 'completed';
          }
        }
      }
      const isAwaitingApproval = row.state === 'PAUSED' && Boolean(
        runMeta?.awaitingPlanApproval
        || runMeta?.staffingDecision === 'pending'
        || chk?.pauseKind === 'APPROVAL',
      );
      const isTerminalStoppedOrOk = row.state === 'STOPPED' || row.state === 'APPROVED' || row.state === 'COMPLETED';
      const suppressFault = isTerminalStoppedOrOk || isAwaitingApproval;
      const runAlerts = suppressFault
        ? []
        : alerts.filter(alert => alert.runId === row.id && !meta.dismissed.includes(Number(alert.id)));
      const latestAlert = runAlerts.findLast(alert => alert.projectPaused) || runAlerts.at(-1);
      const rawIssue = suppressFault ? null : runMeta?.issue;
      const issueDismissed = Boolean(rawIssue && alerts.some(
        a => a.runId === row.id && a.targetId === rawIssue.targetId && meta.dismissed.includes(Number(a.id)),
      ));
      const issue = (issueDismissed ? null : rawIssue) ?? (latestAlert ? {
        kind: latestAlert.targetType,
        label: latestAlert.targetType === 'edge' ? '成员交流异常' : '成员执行异常',
        reason: latestAlert.reason,
        targetId: latestAlert.targetId,
        fromMemberId: latestAlert.fromMemberId,
        toMemberId: latestAlert.toMemberId,
        alertId: latestAlert.id,
      } : null);
      const issueEdge = issue?.kind === 'edge' && issue.fromMemberId && issue.toMemberId ? {
        targetId: issue.targetId, fromMemberId: issue.fromMemberId, toMemberId: issue.toMemberId, reason: issue.reason,
      } : null;
      const edgeAlerts = runAlerts.filter(alert => alert.targetType === 'edge');
      if (issueEdge && !edgeAlerts.some(alert => alert.targetId === issueEdge.targetId)) edgeAlerts.push(issueEdge);
      for (const alert of edgeAlerts) {
        const edge = edges.find(value => value.id === alert.targetId);
        if (edge) { edge.status = 'error'; edge.detail = alert.reason; }
        else edges.push({ id: alert.targetId, from: alert.fromMemberId, to: alert.toMemberId, kind: 'handoff', status: 'error', label: '交流失败', detail: alert.reason });
      }
      // Older versions could overwrite the checkpoint with USER when a controller
      // stopped a paused run. Only use the latest uninterrupted deadline here.
      const lastDeadlineOrResume = runEvents.findLast(e => ['DEADLINE_ALARM','RUN_RESUMED','AUTO_RESUMED'].includes(e.kind));
      const stoppedAtDeadline = stateStatus === 'stopped' && (lastDeadlineOrResume?.kind === 'DEADLINE_ALARM'
        || (!lastDeadlineOrResume && chk?.pauseKind === 'DEADLINE'));
      const deadlineAlarmEvent = (chk?.pauseKind === 'DEADLINE' || stoppedAtDeadline)
        && lastDeadlineOrResume?.kind === 'DEADLINE_ALARM' ? lastDeadlineOrResume : null;
      const deadlineAlarm = deadlineAlarmEvent ? parseDeadlineAlarmEvent(deadlineAlarmEvent) : null;
      if (stoppedAtDeadline && deadlineAlarm) deadlineAlarm.message = '运行已到截止时间，本轮已停止。';
      const deadlineAt = chk?.deadlineAt ?? runMeta?.deadlineAt ?? deadlineAlarm?.deadlineAt ?? null;
      const deadlineMinutes = runMeta?.deadlineMinutes ?? null;
      return {
        id: row.id, round: data.runs.length - index, prompt: row.prompt, startedAt: row.started, status: stateStatus,
        textOnly: !!runMeta?.textOnly,
        modelProgress: runMeta?.modelProgress ?? [],
        restartTarget: runMeta?.restartTarget ?? null,
        hasDirectEvent: runEvents.some(e => e.kind === 'SESSION_DIRECT'),
        reviewStatus: row.state === 'APPROVED' ? 'approved' : row.state === 'REJECTED' ? 'rejected' : 'unreviewed',
        issue,
        unread: terminal.has(row.state) && !meta.readRuns.includes(row.id), budgetId: runMeta?.budgetTier ?? 'standard',
        usage: runMeta?.usage ?? null,
        budgetSpentTokens: runMeta?.tokenBudget?.effectiveSpentTotal ?? runMeta?.tokenBudget?.spentTotal ?? 0,
        budgetRawTokens: runMeta?.tokenBudget?.spentTotal ?? 0,
        budgetCachedTokens: runMeta?.tokenBudget?.spentCached ?? 0,
        budgetHardLimit: runMeta?.tokenBudget?.hardLimit ?? null,
        budgetUnlimited: Boolean(runMeta?.tokenBudget?.unlimited),
        pauseKind: stoppedAtDeadline ? 'DEADLINE' : chk?.pauseKind ?? null,
        deadlineAt,
        deadlineMinutes,
        worktree: runMeta?.worktree ?? null,
        deliverableRevision: runMeta?.deliverableRevision ?? 0,
        deadlineAlarm,
        permissionId: runMeta?.permissionLevel,
        customPolicy: runMeta?.customPolicy,
        toolMode: runMeta?.toolMode ?? 'platform',
        allowNativeSubagents: Boolean(runMeta?.allowNativeSubagents),
        allowHostWide: Boolean(runMeta?.allowHostWide),
        requirePlanApproval: Boolean(runMeta?.requirePlanApproval),
        checkMethod: runMeta?.checkMethod ?? null,
        awaitingPlanApproval: Boolean(runMeta?.awaitingPlanApproval),
        planPreview: runMeta?.planPreview || runEvents.findLast(e => e.kind === 'PLAN')?.text || null,
        taskPlan: runMeta?.taskPlan ?? null,
        difficultyAssessment: runMeta?.difficultyAssessment ?? null,
        staffingDecision: runMeta?.staffingDecision ?? null,
        staffingPoolIssue: typeof runMeta?.staffingPoolIssue === 'string' ? runMeta.staffingPoolIssue : null,
        addedMemberIds: Array.isArray(runMeta?.addedMemberIds) ? runMeta.addedMemberIds : [],
        awaitingStaffingApproval: runMeta?.staffingDecision === 'pending',
        snapshotWarnings: runEvents.filter(event => event.kind === 'SNAPSHOT_WARNING').map(event => event.text).slice(-5),
        stepSnapshotsCount: runMeta?.stepSnapshotsCount ?? 0,
        revertibleStepsCount: runMeta?.revertibleStepsCount ?? 0,
        maxReworkRounds: runMeta?.maxReworkRounds === undefined ? 2 : runMeta.maxReworkRounds,
        reworkRound: runMeta?.reworkRound ?? 0,
        canRework: Boolean(runMeta?.canRework),
        modelToolModes: runMeta?.modelToolModes ?? {},
        hasCheckpoint: Boolean(chk),
        checkpointSteps: chk ? { completed: chk.completedSteps ?? 0, total: chk.totalSteps ?? 0 } : null,
        evidenceCount: evidenceCache.get(`${project.id}:${row.id}`)?.stats?.total
          ?? runEvents.filter(e => e.kind === 'EVIDENCE_ADDED').length,
        elapsedLabel: (() => {
          const startMs = Date.parse(row.started || runEvents[0]?.time || '');
          const endMs = Date.parse(runEvents.at(-1)?.time || '');
          const elapsedSec = Number.isFinite(startMs) ? Math.max(0, Math.floor((Date.now() - startMs) / 1000)) : 0;
          if (stateStatus === 'running') {
            const totalSteps = Number(chk?.totalSteps) || 0;
            const completedSteps = Number(chk?.completedSteps) || 0;
            const stepPrefix = totalSteps ? `步骤 ${completedSteps}/${totalSteps} · ` : '';
            const elapsedText = `已用 ${formatDurationCn(elapsedSec)}`;
            const metaReworkRound = Number(runMeta?.reworkRound) || 0;
            const revReqCount = runEvents.filter(e => e.kind === 'REVISION_REQUEST').length;
            const latestReworkMatch = runEvents.findLast(e => e.kind === 'WORKING' && /第\s*(\d+)\s*轮返工/.test(e.text || ''))?.text?.match(/第\s*(\d+)\s*轮返工/);
            const reworkRound = Math.max(metaReworkRound, revReqCount, latestReworkMatch ? Number(latestReworkMatch[1]) : 0);
            const planEv = runEvents.find(e => e.kind === 'PLAN');
            const lastSubmit = runEvents.findLast(e => e.kind === 'SUBMIT');
            const lastVerdict = runEvents.findLast(e => e.kind === 'APPROVED' || e.kind === 'REJECTED' || e.kind === 'REVISION_REQUEST');
            const inReview = Boolean(lastSubmit && (!lastVerdict || Number(lastSubmit.id) > Number(lastVerdict.id)));
            const lastLockWait = runEvents.findLast(e => e.kind === 'LOCK_WAIT');
            const lastLockReleased = runEvents.findLast(e => e.kind === 'LOCK_ACQUIRED' || e.kind === 'STEP_SNAPSHOT' || e.kind === 'TASK_DONE' || e.kind === 'REPORT');
            const waitingLock = Boolean(lastLockWait && (!lastLockReleased || Number(lastLockWait.id) > Number(lastLockReleased.id)));
            const phaseLabel = waitingLock
              ? '排队等待写入锁'
              : inReview
                ? '独立审查中'
                : reworkRound > 0
                  ? `第 ${reworkRound} 轮返工中`
                  : !planEv
                    ? '规划分工中'
                    : (totalSteps > 0 && completedSteps >= totalSteps)
                      ? '收尾汇总中'
                      : '成员执行中';

            // 全阶段始终给出诚实、动态推进的剩余时间或当前步实耗（超时不再冻结在固定分钟数）
            let etaRange = '';
            const planMs = planEv ? Date.parse(planEv.time || '') : NaN;
            const hasReviewer = reviewerMembers.length > 0;
            const clampRange = (lowSec, highSec) => {
              const lowM = Math.max(1, Math.floor(lowSec / 60));
              const highM = Math.max(lowM + 1, Math.ceil(highSec / 60));
              return `约剩 ${lowM}~${highM} 分钟`;
            };
            // The alarm countdown is rendered separately (data-deadline-countdown, ticking every second);
            // a value computed here would only refresh with the 1.8 s sync and drift.
            if (waitingLock) {
              const waitMs = Date.parse(lastLockWait?.time || '');
              const waitSec = Number.isFinite(waitMs) ? Math.max(0, Math.floor((Date.now() - waitMs) / 1000)) : 0;
              etaRange = waitSec >= 60 ? `已排队 ${formatDurationCn(waitSec)}` : '排队中';
            } else if (inReview || (totalSteps > 0 && completedSteps >= totalSteps)) {
              etaRange = '约剩 1~2 分钟';
            } else if (totalSteps > 0 && completedSteps > 0 && completedSteps < totalSteps) {
              const remainSteps = Math.max(1, totalSteps - completedSteps);
              const doneExecEvents = runEvents.filter(e =>
                (e.kind === 'REPORT' || e.kind === 'TASK_DONE')
                && (!Number.isFinite(planMs) || Date.parse(e.time || '') > planMs + 5000)
              );
              const lastActivityEv = runEvents.findLast(e => ['TASK_DONE', 'REPORT', 'WORKING', 'LOCK_ACQUIRED', 'PLAN'].includes(e.kind));
              const lastStepMs = Date.parse((doneExecEvents.at(-1)?.time || lastActivityEv?.time || planEv?.time || row.started || ''));
              const currentStepElapsedSec = Number.isFinite(lastStepMs)
                ? Math.max(0, Math.floor((Date.now() - lastStepMs) / 1000))
                : 0;
              let stepBase;
              if (reworkRound > 0) {
                stepBase = Math.max(90, Math.min(360, elapsedSec / Math.max(1, completedSteps)));
              } else if (doneExecEvents.length >= 1 && Number.isFinite(planMs) && Number.isFinite(lastStepMs) && lastStepMs > planMs) {
                const doneSpanSec = Math.max(60, Math.floor((lastStepMs - planMs) / 1000));
                const realExecStepSec = Math.max(75, Math.min(360, doneSpanSec / doneExecEvents.length));
                stepBase = histStepAvgSec
                  ? Math.round(realExecStepSec * 0.7 + Math.min(300, histStepAvgSec) * 0.3)
                  : realExecStepSec;
              } else {
                stepBase = Math.max(120, Math.min(270, histStepAvgSec || 180));
              }
              if (currentStepElapsedSec > stepBase * 1.1) {
                const tailSteps = Math.max(0, remainSteps - 1);
                etaRange = tailSteps > 0
                  ? `当前步已用 ${formatDurationCn(currentStepElapsedSec)} · 后续剩 ${tailSteps} 步`
                  : `当前步已用 ${formatDurationCn(currentStepElapsedSec)} · 处理中`;
              } else {
                const activeStepRemain = Math.max(30, stepBase - currentStepElapsedSec);
                const queuedStepsRemain = Math.max(0, remainSteps - 1) * stepBase;
                const reviewPad = hasReviewer && reworkRound === 0 ? 75 : 30;
                const baseRemain = activeStepRemain + queuedStepsRemain + reviewPad;
                etaRange = clampRange(baseRemain * 0.78, baseRemain * 1.38);
              }
            } else if (histRunAvgSec && histRunAvgSec > elapsedSec + 30) {
              const rem = histRunAvgSec - elapsedSec;
              etaRange = clampRange(rem * 0.8, rem * 1.45);
            } else {
              const estSteps = totalSteps || Math.max(3, members.length + 1);
              const baseTotal = Math.max(180, estSteps * Math.max(90, histStepAvgSec || 110));
              const rem = Math.max(90, baseTotal - elapsedSec);
              etaRange = clampRange(rem * 0.8, rem * 1.5);
            }
            return `${stepPrefix}${elapsedText} · ${phaseLabel}${etaRange ? ` · ${etaRange}` : ''}`;
          }
          if (stateStatus === 'paused') {
            return runMeta?.awaitingPlanApproval ? '等待确认执行方案'
              : runMeta?.staffingDecision === 'pending' ? '等待确认本轮增员'
              : chk?.pauseKind === 'DEADLINE' ? '⏰ 闹钟到点 · 检查点已保存' : '检查点已保存';
          }
          if (stateStatus === 'stopped') return stoppedAtDeadline ? '已到截止时间' : '已停止';
          if (stateStatus === 'completed') {
            if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
              return `已完成 · 用时 ${formatDurationCn((endMs - startMs) / 1000)}`;
            }
            return '已完成';
          }
          return '需要处理';
        })(),
        edges, memberLogs, steerEvents, isDemo: members.some(m => m.providerId === 'mock'),
        nodeAlerts: Object.fromEntries(runAlerts.filter(a => a.targetType === 'node').map(a => [a.targetId, a])),
        deliverable: { title: row.prompt, markdown: result?.text ?? row.artifact ?? '', summary: '',
          reviewNotes: issue?.kind === 'review' ? issue.reason
            : runEvents.findLast(e => e.kind === 'APPROVED' || e.kind === 'REJECTED')?.text
              ?? latestAlert?.reason ?? '本轮未独立审查。', files: [] },
      };
    });
    if (Array.isArray(data.schedules)) {
      schedulesCache.set(project.id, normalizeScheduleList(data.schedules));
    }
    const schedules = schedulesCache.get(project.id) ?? [];
    const props = meta.projects.find(row => row.projectId === project.id);
    return { ...project, members, runs, crossProjectInbox, crossProjectLinks, pinned: Boolean(props?.pinned), archived: Boolean(props?.archived), groupId: props?.groupId,
      sessionMembers: data.sessionMembers ?? [],
      defaultTab: 'output', unreadCount: runs.filter(run => run.unread).length + crossProjectInbox.filter(msg => msg.unread).length,
      projectProfile: data.projectProfile ?? null, projectRules: data.projectRules ?? [], schedules,
      approvals: data.approvals ?? [], fileChanges: data.fileChanges ?? [], stepSnapshots: data.stepSnapshots ?? [] };
  }

  async function refresh(forceAccounts = false) {
    const readAccounts = forceAccounts || Date.now() - accountsFetchedAt > 15000;
    const [manifest, meta, accounts] = await Promise.all([request('/api/state'), request('/api/ui'),
      readAccounts ? request('/api/accounts?quota=1') : Promise.resolve(state.accounts)]);
    state.accounts = accounts;
    state.compatiblePresets = manifest.compatiblePresets ?? {};
    legacyModels = manifest.models;
    if (readAccounts) accountsFetchedAt = Date.now();
    for (const provider of state.providers) provider.models = getModels(provider.id);
    state.groups = meta.groups.map(group => ({ ...group, collapsed: Boolean(group.collapsed) }));
    state.settings = { ...state.settings, ...meta.prefs };
    state.user.name = meta.prefs.name || '本地用户';
    state.user.initials = state.user.name.slice(0, 2);
    state.user.isDefaultName = !meta.prefs.name;
    state.user.roleTitle = meta.prefs.roleTitle || '';
    state.alerts = [];
    const current = await Promise.all(manifest.projects.map(async project => {
      const old = snapshots.get(project.id);
      const cursor = old?.events.at(-1)?.id;
      const data = await request(endpoint(project.id) + (cursor == null ? '' : '?afterEventId=' + cursor));
      data.events = [...(old?.events ?? []), ...data.events].slice(-2400);
      snapshots.set(project.id, data);
      return data;
    }));
    state.projects = manifest.projects.map((project, index) => mapProject(project, current[index], meta, manifest.projects));
    for (const project of state.projects) {
      for (const run of project.runs) {
        const callback = callbacks.get(run.id);
        if (!callback || run.status === 'running') continue;
        callbacks.delete(run.id);
        if (run.status === 'completed') callback.onCompleted?.({ project, run });
      }
    }
    const signature = JSON.stringify(state);
    if (signature !== cacheSignature) {
      cacheSignature = signature;
      onChange?.();
    }
  }

  function sync(forceAccounts = false) {
    const work = queue.catch(() => {}).then(() => refresh(forceAccounts));
    queue = work.catch(() => {});
    return work;
  }
  async function post(path, body, accounts = false) {
    const result = await request(path, body);
    await sync(accounts);
    return result;
  }
  // Only direct actions use this prompt. Never persist consent or retry a rejected call.
  function authorizeDsh(id, payload, leaderOnly = false) {
    const needsConsent = getProject(id)?.members?.some(member =>
      (!leaderOnly || member.baseRole === 'GENERAL_LEADER') && member.providerId === 'deepseek-harness');
    if (!needsConsent || payload.disallowPayg === true || typeof payload.allowPayg === 'boolean') return payload;
    if (!window.confirm(translate('billing.actionConfirm'))) throw new Error(translate('billing.actionCancel'));
    return { ...payload, allowPayg: true };
  }
  const binding = raw => ({ providerId: raw.providerId, accountId: raw.accountId, modelId: raw.modelId, effort: raw.effort });
  const backupBinding = raw => raw && raw.enabled !== false && raw.accountId && raw.modelId
    ? { ...binding(raw), autoSwitchOnQuota: raw.autoSwitchOnQuota !== false, costLimitUsd: raw.costLimitUsd }
    : null;
  const backupListBinding = (list, single) => {
    const src = Array.isArray(list) ? list : (single ? [single] : []);
    return src.map(backupBinding).filter(Boolean);
  };
  const seat = (item, role) => {
    const backups = backupListBinding(item.backups, item.backup);
    return {
      baseRole: role ?? item.baseRole,
      displayName: item.displayName?.trim() || BASE_ROLE_META[role ?? item.baseRole].label,
      responsibility: item.responsibility?.trim() || BASE_ROLE_META[role ?? item.baseRole].desc,
      primary: binding(item),
      backup: backups[0] ?? null,
      backups,
    };
  };
  const accountsRoute = (id, action) => '/api/accounts/' + encodeURIComponent(id) + '/' + action;
  const memberRoute = (id, member) => endpoint(id) + '/members/' + encodeURIComponent(member);

  return {
    demo: false, getState: () => state, getProject, getProvider, getAccount, getConnectedAccounts, getModel, getModels,
    async init() {
      setInterval(() => { sync().catch(() => {}); }, 1800);
      await sync(true);
    },
    getActiveConfig(member) {
      const list = member.backups?.length ? member.backups : (member.backup ? [member.backup] : []);
      const activeBackup = member.activeBackupBinding
        || list.find(b => b.accountId === member.activeBackupAccountId)
        || list[0]
        || null;
      const slot = member.activeSlot === 'backup' && activeBackup ? 'backup' : 'primary';
      const item = slot === 'backup' ? activeBackup : member;
      const model = getModel(item.providerId, item.modelId, item.accountId)
        || (item.modelId ? { id: item.modelId, name: item.modelName || item.modelId } : null);
      return { ...item, slot, provider: getProvider(item.providerId), account: getAccount(item.accountId), model };
    },
    async prepareApiPresets() {
      if (!state.compatiblePresets) state.compatiblePresets = (await request('/api/state')).compatiblePresets ?? {};
      return state.compatiblePresets;
    },
    getMeshCore: () => request('/api/mesh-core'),
    saveMeshCore: input => request('/api/mesh-core', input),
    routeMeshCore: input => request('/api/mesh-core/route', input),
    getBrowser: (projectId, frame) => request(endpoint(projectId) + '/browser' + (frame ? '?frame=1' : '')),
    useBrowser: (projectId, action) => request(endpoint(projectId) + '/browser', action),
    getAutomations: projectId => request(endpoint(projectId) + '/automations'),
    mutateAutomations: (projectId, resource, input) => request(endpoint(projectId) + '/automations/' + resource, input),
    grokBuildAvailability: () => request('/api/accounts/grok-build'),
    probeAccountAcp,
    listAgentChecks: () => request('/api/agent-checks'),
    listReminders: () => request('/api/reminders'),
    createReminder: async input => {
      await request('/api/reminders', input);
      return request('/api/reminders');
    },
    reminderAction: (id, action, input = {}) => request('/api/reminders/' + encodeURIComponent(id) + '/' + action, input),
    localDirectorModels: (port, signal) => request('/api/local-director/models?port=' + encodeURIComponent(port), undefined, { signal, redirect: 'error' }),
    localDirectorChat: (input, signal) => request('/api/local-director/chat', input, { signal, redirect: 'error' }),
    selfUpdateInfo: () => request('/api/self-update'),
    checkSelfUpdate: source => request('/api/self-update/check', { source }),
    startSelfUpdate: source => request('/api/self-update/start', { source }),
    startSelfIteration: ({ prompt, developer, reviewer, authorize }) =>
      request('/api/self-update/iterate', { prompt, developer, reviewer, authorize }),
    cancelSelfIteration: id => request('/api/self-update/cancel-iteration', { id }),
    listAgentAdapters: () => request('/api/agent-adapters'),
    runAgentCheck: (provider, force, spendQuota = false, allowMeteredProbe = false) => request('/api/agent-checks/run', {
      provider, force: Boolean(force), spendQuota: spendQuota === true,
      ...(provider === 'deepseek-harness' && spendQuota === true && allowMeteredProbe === true ? {allowMeteredProbe:true} : {}),
    }),
    listSkills: projectId => request('/api/skills' + (projectId ? '?projectId=' + encodeURIComponent(projectId) : '')),
    getSkill: (name, projectId) => request('/api/skills/' + encodeURIComponent(name) + (projectId ? '?projectId=' + encodeURIComponent(projectId) : '')),
    saveSkill: input => request('/api/skills', input),
    addAccount: input => post('/api/accounts/connect', input, true),
    autoDetectAccounts: (includeDisconnected = false) => post('/api/accounts/auto-detect', { includeDisconnected }, true),
    async startAccountLogin(input) {
      const result = await request('/api/accounts/login/start', input);
      if (result?.status === 'completed') await sync(true);
      return result;
    },
    async pollAccountLogin(sessionId) {
      const result = await request('/api/accounts/login/' + encodeURIComponent(sessionId));
      if (result?.status === 'completed') await sync(true);
      return result;
    },
    cancelAccountLogin: sessionId => request('/api/accounts/login/' + encodeURIComponent(sessionId) + '/cancel', {}),
    submitAccountLoginCode: (sessionId, code) => request('/api/accounts/login/' + encodeURIComponent(sessionId) + '/code', { code }),
    openAccountLoginUrl: sessionId => request('/api/accounts/login/' + encodeURIComponent(sessionId) + '/open', {}),
    openOfficialUrl: (url, browser) => request('/api/accounts/open-url', browser ? { url, browser } : { url }),
    deleteAccount: id => post(accountsRoute(id, 'delete'), {}, true),
    updateAccountProfile: (id, patch) => post(accountsRoute(id, 'update'), patch, true),
    refreshAccount: id => post(accountsRoute(id, 'refresh-models'), {}, true),
    googleAvatar: id => request(accountsRoute(id, 'google-avatar'), {}),
    async googleAvatarStatus(attemptId) {
      const status = await request('/api/google-avatar/status?attempt=' + encodeURIComponent(attemptId));
      if (status.status === 'connected') await sync(true);
      return status;
    },
    reauthAccount: (id, key) => post(accountsRoute(id, 'reauth'), { key }, true),
    disconnectAccount: id => post(accountsRoute(id, 'disconnect'), {}, true),
    updateUserAndSettings: input => prefs('preferences', input),
    togglePinProject: projectId => prefs('project', { projectId, pinned: !getProject(projectId)?.pinned }),
    toggleArchiveProject: projectId => prefs('project', { projectId, archived: !getProject(projectId)?.archived }),
    async deleteProject(projectId) {
      const result = await post(endpoint(projectId) + '/delete', {});
      snapshots.delete(projectId);
      return result;
    },
    renameProject: (id, name) => post(endpoint(id) + '/update', { name }),
    async pickWorkspaceFolder(initialDir) {
      if (typeof window !== 'undefined' && window.__meshNativeFolderBridge && window.chrome?.webview?.postMessage) {
        const requestId = 'fp-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
        return new Promise((resolvePromise, rejectPromise) => {
          const timer = setTimeout(() => {
            window.chrome.webview.removeEventListener('message', onMsg);
            rejectPromise(new Error('系统文件夹选择窗口超时未响应。'));
          }, 120_000);
          function onMsg(event) {
            const msg = typeof event?.data === 'string' ? (() => { try { return JSON.parse(event.data); } catch { return null; } })() : event?.data;
            if (!msg || msg.type !== 'pickFolderResult' || msg.requestId !== requestId) return;
            clearTimeout(timer);
            window.chrome.webview.removeEventListener('message', onMsg);
            if (msg.error) rejectPromise(new Error(msg.error));
            else resolvePromise({ path: msg.path || null, cancelled: Boolean(msg.cancelled || !msg.path) });
          }
          window.chrome.webview.addEventListener('message', onMsg);
          try {
            window.chrome.webview.postMessage(JSON.stringify({ type: 'pickFolder', requestId, initialDir: initialDir || '' }));
          } catch (err) {
            clearTimeout(timer);
            window.chrome.webview.removeEventListener('message', onMsg);
            rejectPromise(err);
          }
        });
      }
      return request('/api/workspace/pick', initialDir ? { initialDir } : {});
    },
    browseWorkspaceFolders: dir => request('/api/workspace/browse', dir ? { dir } : {}),
    createWorkspaceFolder: (parentDir, name) => request('/api/workspace/mkdir', { parentDir, name }),
    updateProjectWorkspace: (id, workspaceDir) => post(endpoint(id) + '/workspace/update', {
      workspaceDir: workspaceDir?.trim() || null,
      workMode: workspaceDir?.trim() ? 'work' : 'chat',
    }),
    setStaffingPool: (id, pool) => post(endpoint(id) + '/staffing-pool', {
      mode: pool?.mode === 'pool' ? 'pool' : 'auto',
      fillAll: pool?.mode === 'pool' && pool?.fillAll === true,
      candidates: (pool?.candidates || []).map(binding),
    }),
    moveProjectToGroup: (projectId, groupId) => prefs('project', { projectId, groupId }),
    createGroup: name => prefs('groups', { name }),
    toggleGroupCollapse: id => prefs('groups', { id, collapsed: !state.groups.find(group => group.id === id)?.collapsed }),
    sendCrossProjectMessage: (projectId, toProjectId, content) => prefs('message', { projectId, toProjectId, content }),
    async createProjectFromWizard(draft) {
      const seats = [seat(draft.general, 'GENERAL_LEADER'), ...draft.members.map(item => {
        const index = draft.members.findIndex(other => other.tempId === item.leaderId && other.baseRole === 'LEADER');
        return { ...seat(item), ...(index === -1 ? {} : { leaderIndex: index + 1 }),
          ...(draft.nativeSession && item.nativeSession ? { nativeSession: {
            provider: item.nativeSession.provider, accountId: item.nativeSession.accountId, sessionId: item.nativeSession.sessionId,
            takeoverConfirmed: draft.nativeSession.takeoverConfirmed === true,
          } } : {}),
        };
      })];
      const name = draft.projectName.trim();
      const workspaceDir = draft.workspaceDir?.trim() || null;
      const project = await post('/api/projects', {
        name,
        goal: draft.projectGoal?.trim() || name,
        workspaceDir,
        workMode: workspaceDir && (!draft.nativeSession || !draft.members.length) ? 'work' : 'chat',
        seats,
        ...(draft.importedNote ? { importedNote: {title:draft.importedNote.title,text:draft.importedNote.text,confirm:true} } : {}),
        ...(draft.nativeSession ? { nativeSession: { provider: draft.nativeSession.provider, accountId: draft.nativeSession.accountId, sessionId: draft.nativeSession.sessionId, takeoverConfirmed: draft.nativeSession.takeoverConfirmed === true } } : {}),
      });
      if (draft.groupId) await prefs('project', { projectId: project.id, groupId: draft.groupId });
      return getProject(project.id);
    },
    sessionHub: (id,input) => request(endpoint(id) + '/session-hub',input),
    faultReports: localFaultReports(),
    diagnostics: (id, runId) => request(endpoint(id) + '/diagnostics', runId ? { runId } : {}),
    claudeRuntimeCheck: () => request('/api/claude-runtime-check', {}),
    accountReadiness: accountId => request('/api/account-readiness',{accountId}),
    browseNativeSessions: (provider, accountId) => request('/api/provider-sessions?provider=' + encodeURIComponent(provider) + '&accountId=' + encodeURIComponent(accountId)),
    addMemberToProject: (id, item) => post(endpoint(id) + '/members', { ...seat(item), leaderId: item.leaderId || undefined }),
    async updateMemberProfile(id, member, patch) {
      if (patch.pos) {
        localPositions.set(member, patch.pos);
        return prefs('position', { projectId: id, memberId: member, ...patch.pos });
      }
      const nextBackups = patch.backups !== undefined || patch.backup !== undefined
        ? backupListBinding(patch.backups, patch.backup)
        : undefined;
      return post(memberRoute(id, member) + '/update', {
        ...patch,
        ...(nextBackups !== undefined ? { backup: nextBackups[0] ?? null, backups: nextBackups } : {}),
      });
    },
    removeMember: (id, member) => post(memberRoute(id, member) + '/delete', {}),
    getSupervision: (id, runId) =>
      request(endpoint(id) + '/runs/' + encodeURIComponent(runId) + '/supervision'),
    controlMember: (id, runId, memberId, payload) =>
      request(endpoint(id) + '/runs/' + encodeURIComponent(runId) + '/members/' + encodeURIComponent(memberId) + '/control', payload),
    sendMemberDirectMessage: (id, member, text, scope, runId) => post(memberRoute(id, member) + '/notes', { text, scope, runId }),
    markRunRead(id, runId) {
      const run = getProject(id)?.runs.find(item => item.id === runId);
      if (run?.unread) void prefs('read', { projectId: id, runId }).catch(() => {});
      if (getProject(id)?.crossProjectInbox.some(msg => msg.unread)) void prefs('read', { projectId: id }).catch(() => {});
    },
    dismissAlert: id => prefs('dismiss', { id: Number(id) }),
    async startRun(id, input, listeners = {}) {
      if (input.attachments?.length) throw new Error('附件入口仍为演示，请移除演示附件后发送。');
      const run = await request(endpoint(id) + '/runs', {
        prompt: input.prompt, budgetTier: input.budgetId === 'unlimited' ? undefined : input.budgetId,
        permissionLevel: input.permissionLevel, customPolicy: input.customPolicy,
        ...(input.sessionTargetMemberId ? { sessionTargetMemberId: input.sessionTargetMemberId } : {}),
        ...(typeof input.allowPayg === 'boolean' ? { allowPayg: input.allowPayg } : {}),
        ...(input.disallowPayg === true ? { disallowPayg:true } : {}),
        ...(input.textOnly === true ? {textOnly:true,textModelId:input.textModelId,textAccountId:input.textAccountId} : {}),
        ...(input.toolMode ? { toolMode: input.toolMode } : {}),
        ...(input.allowNativeSubagents !== undefined ? { allowNativeSubagents: Boolean(input.allowNativeSubagents) } : {}),
        ...(input.allowHostWide === true ? { allowHostWide: true } : {}),
        ...(typeof input.autoWorktree === 'boolean' ? { autoWorktree: input.autoWorktree } : {}),
        ...(input.executionMode === 'fast_direct' || input.executionMode === 'team' || input.executionMode === 'auto' || input.executionMode === 'smart' ? { executionMode: input.executionMode } : {}),
        ...(input.checkMode === 'project' || input.checkMode === 'self' || input.checkMode === 'independent' ? { checkMode: input.checkMode } : {}),
        ...(input.requirePlanApproval === true ? { requirePlanApproval: true } : {}),
        ...(input.maxReworkRounds !== undefined ? { maxReworkRounds: input.maxReworkRounds } : {}),
        ...(input.deadlineMinutes != null && Number.isFinite(Number(input.deadlineMinutes)) && Number(input.deadlineMinutes) > 0
          ? { deadlineMinutes: Math.trunc(Number(input.deadlineMinutes)) } : {}),
        ...(typeof input.deadlineAt === 'string' && input.deadlineAt.trim()
          ? { deadlineAt: input.deadlineAt.trim() } : {}),
        ...(input.customTokenBudget !== undefined
          ? { customTokenBudget: input.customTokenBudget === null ? 0 : input.customTokenBudget }
          : (input.budgetId === 'unlimited' ? { customTokenBudget: 0 } : {})),
      });
      callbacks.set(run.id, listeners);
      await sync();
      return run;
    },
    async changeRunWorktree(id, runId, action, options = {}) {
      let result;
      try {
        result = await request(endpoint(id) + '/runs/' + encodeURIComponent(runId) + '/worktree/' + action,
          action === 'discard' && options.force === true ? { force: true } : {});
      } catch (error) {
        if (error?.worktree) await sync();
        throw error;
      }
      await sync();
      return result;
    },
    fetchRunDeliverables(id, runId, versionNo) {
      const base = endpoint(id) + '/runs/' + encodeURIComponent(runId) + '/deliverables';
      return request(versionNo === undefined ? base : base + '/' + encodeURIComponent(versionNo));
    },
    fetchRunOperations(id, runId) {
      return request(endpoint(id) + '/runs/' + encodeURIComponent(runId) + '/operations');
    },
    pauseRun: (id, runId) => post(endpoint(id) + '/runs/' + runId + '/pause', {}),
    stopRun: (id, runId) => post(endpoint(id) + '/runs/' + runId + '/stop', {}),
    resumeRun: (id, runId, extraTokens) => post(endpoint(id) + '/runs/' + runId + '/resume', authorizeDsh(id, extraTokens ? { extraTokens } : {})),
    steerRun: (id, runId, text) => post(endpoint(id) + '/runs/' + runId + '/steer', { text }),
    reworkRun: (id, runId, extraRounds = 1, feedback) => post(endpoint(id) + '/runs/' + runId + '/rework', authorizeDsh(id, {
      extraRounds,
      ...(feedback ? { feedback } : {}),
    })),
    approvePlan: (id, runId, feedback) => post(endpoint(id) + '/runs/' + runId + '/approve-plan', authorizeDsh(id, feedback ? { feedback } : {})),
    decideStaffing: (id, runId, approved) => post(endpoint(id) + '/runs/' + runId + '/staffing-approval', authorizeDsh(id, { approved: Boolean(approved) })),
    draftBrief: (id, prompt) => request(endpoint(id) + '/draft-brief', authorizeDsh(id, { prompt }, true)),
    getVoiceCorrectionService: id => request(endpoint(id) + '/voice-correct/service'),
    correctVoiceTranscript: (id, transcript, existingDraft) => request(endpoint(id) + '/voice-correct', {
      transcript,
      ...(existingDraft ? { existingDraft } : {}),
    }),
    getMcpConfig: () => request('/api/mcp/config'),
    getProjectHandoff: id => request(endpoint(id) + '/handoff'),
    addProjectRule: (id, text) => post(endpoint(id) + '/rules', { text }),
    deleteProjectRule: (id, ruleId) => post(endpoint(id) + '/rules/' + encodeURIComponent(ruleId) + '/delete', {}),
    getProjectSchedules: id => schedulesCache.get(id) ?? getProject(id)?.schedules ?? [],
    async fetchProjectSchedules(id) {
      const data = await request(endpoint(id) + '/schedules');
      const list = normalizeScheduleList(data);
      schedulesCache.set(id, list);
      const proj = getProject(id);
      if (proj) proj.schedules = list;
      cacheSignature = '';
      onChange?.();
      return list;
    },
    async createSchedule(id, input) {
      const res = await request(endpoint(id) + '/schedules', input);
      await this.fetchProjectSchedules(id).catch(() => {});
      await sync();
      return normalizeScheduleRecord(res?.schedule ?? res) ?? res;
    },
    async updateSchedule(id, scheduleId, patch) {
      const res = await request(endpoint(id) + '/schedules/' + encodeURIComponent(scheduleId) + '/update', patch);
      await this.fetchProjectSchedules(id).catch(() => {});
      await sync();
      return normalizeScheduleRecord(res?.schedule ?? res) ?? res;
    },
    async deleteSchedule(id, scheduleId) {
      const res = await request(endpoint(id) + '/schedules/' + encodeURIComponent(scheduleId) + '/delete', {});
      await this.fetchProjectSchedules(id).catch(() => {});
      await sync();
      return res;
    },
    async triggerSchedule(id, scheduleId) {
      const res = await request(endpoint(id) + '/schedules/' + encodeURIComponent(scheduleId) + '/trigger', {});
      await this.fetchProjectSchedules(id).catch(() => {});
      await sync();
      return res;
    },
    getRunEvidence: (id, runId) => evidenceCache.get(`${id}:${runId}`) || null,
    async fetchRunEvidence(id, runId, opts = {}) {
      const qs = new URLSearchParams();
      if (opts.limit) qs.set('limit', String(opts.limit));
      if (opts.offset) qs.set('offset', String(opts.offset));
      const q = qs.toString();
      const data = await request(endpoint(id) + '/runs/' + encodeURIComponent(runId) + '/evidence' + (q ? '?' + q : ''));
      evidenceCache.set(`${id}:${runId}`, data);
      onChange?.();
      return data;
    },
    getRunCheckpoint: (id, runId) => checkpointCache.get(`${id}:${runId}`) || null,
    async fetchRunCheckpoint(id, runId) {
      const data = await request(endpoint(id) + '/runs/' + encodeURIComponent(runId) + '/checkpoint');
      checkpointCache.set(`${id}:${runId}`, data);
      onChange?.();
      return data;
    },
    getRunSnapshots: (id, runId) => snapshotsCache.get(`${id}:${runId}`) || null,
    async fetchRunSnapshots(id, runId) {
      const data = await request(endpoint(id) + '/runs/' + encodeURIComponent(runId) + '/snapshots');
      snapshotsCache.set(`${id}:${runId}`, data);
      onChange?.();
      return data;
    },
    revertStep: (id, runId, snapshotId) => post(endpoint(id) + '/runs/' + encodeURIComponent(runId) + '/revert-step', snapshotId ? { snapshotId } : {}),
    updateRunPermission: (id, runId, policy) => post(endpoint(id) + '/runs/' + runId + '/permission', policy),
    updateRunBudget: (id, runId, hardLimit) => post(endpoint(id) + '/runs/' + runId + '/budget', { hardLimit }),
    resolveApproval: (id, approvalId, decision) => post(endpoint(id) + '/approvals/' + approvalId + '/resolve', { decision }),
    revertRun: (id, runId) => post(endpoint(id) + '/runs/' + runId + '/revert', {}),
    async listMemories(query = '') {
      const q = String(query || '').trim();
      const url = q ? '/api/memories?q=' + encodeURIComponent(q) : '/api/memories';
      const list = await request(url);
      return Array.isArray(list) ? list : [];
    },
    async createMemory(input = {}) {
      const scope = input.scope === 'project' ? 'project' : 'global';
      const payload = {
        content: String(input.content ?? ''),
        scope,
        projectId: scope === 'project' ? (input.projectId || null) : null,
      };
      if (typeof input.enabled === 'boolean') payload.enabled = input.enabled;
      return request('/api/memories', payload);
    },
    async updateMemory(id, patch = {}) {
      const payload = {};
      if (patch.content !== undefined) payload.content = String(patch.content ?? '');
      if (patch.enabled !== undefined) payload.enabled = Boolean(patch.enabled);
      if (patch.scope !== undefined) {
        const scope = patch.scope === 'project' ? 'project' : 'global';
        payload.scope = scope;
        payload.projectId = scope === 'project' ? (patch.projectId || null) : null;
      }
      return request('/api/memories/' + encodeURIComponent(id) + '/update', payload);
    },
    async deleteMemory(id) {
      return request('/api/memories/' + encodeURIComponent(id) + '/delete', {});
    },
    formatBudgetLabel: id => BUDGET_OPTIONS.find(b => b.id === id)?.label || '标准 500K',
  };
}
