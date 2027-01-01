const $ = selector => document.querySelector(selector);
const roleLabel = { viewer: '查看者', contributor: '协作者', reviewer: '审阅者', owner: '创建者' };
const statusLabel = { proposed: '待审阅', accepted: '提案已接受', closed: '提案已关闭' };
const taskLabel = { queued: '等待授权电脑', claimed: '正在准备副本', running: '执行中', approval: '等待审批',
  manual: '等待创建者本机验收', paused: '已暂停', stopped: '已停止', succeeded: '验收通过', failed: '失败' };
const reminderLabel = { approval_required: '等待你审批删除', creator_action: '等待你本机验收', completed: '任务已验收通过',
  failed: '任务失败', paused: '任务已暂停', resumed: '任务已恢复执行', stopped: '任务已停止' };
const turnLabel = { queued: '等待执行电脑', claimed: '执行电脑回答中', answered: '已回答', failed: '未完成', cancelled: '已取消' };
const shareLabel = { message: '小组发言', proposal: '任务提案', boss: 'AI Boss 需求' };
const itemLabel = { open: '待协调', planned: '已纳入计划', withdrawn: '已撤回' };
const roundLabel = { queued: '处理中', ready: '计划待创建者确认', failed: '未完成', confirmed: '已确认并排队', discarded: '已放弃', cancelled: '已取消' };
const adviceLabel = { single: '建议单 AI 完成', single_check: '建议单 AI 执行后检查', team: '建议多 AI 分工' };
let account = null;
let csrf;
let selected;
let aiSession = null;
let renderedAiSession = null;
let sharedFormKey = null;
let aiKey;
let shareTurn = null;
let reminders = [];
let disconnected = false;
let selectionEpoch = 0;
let projectListKey;
let detailKey;
let loading = 0;
// Discussion connectors belong to one login session and one project. selectionEpoch moves on every poll, so it cannot
// tell a late response apart; the scope key below changes only when the session or the selected project changes.
// The scope key can come back to an earlier value (project A, then B, then A again), so asynchronous connector work is
// judged by connectorGeneration instead: it only ever increases, once each time the panel's scope is invalidated.
let sessionGeneration = 0;
let connectorGeneration = 0;
let connectorScope = null;
let connectorSecret = null;
let connectorCreating = null;
let connectorLoads = 0;
let loggingOut = false;
const projectPath = () => '/team-api/projects/' + encodeURIComponent(selected);
const connectorScopeKey = () => (account && selected && !loggingOut ? sessionGeneration + '|' + selected : null);
const feedback = text => { $('#feedback').textContent = text; };

async function api(path, input) {
  const response = await fetch(path, input === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Mesh-Team-CSRF': csrf || '' },
    body: JSON.stringify(input),
  });
  const result = await response.json();
  if (!response.ok) {
    const error = new Error(result.error || '请求失败。');
    error.status = response.status;
    throw error;
  }
  return result;
}

function button(label, action) {
  const element = document.createElement('button');
  element.type = 'button';
  element.textContent = label;
  element.addEventListener('click', () => action().catch(error => feedback(error.message)));
  return element;
}

function list(selector, rows, makeRow) {
  const children = rows.map(row => {
    const li = document.createElement('li');
    makeRow(li, row);
    return li;
  });
  $(selector).replaceChildren(...children);
}

async function reload() {
  const epoch = ++selectionEpoch;
  loading = epoch;
  try {
    await refreshProjects(epoch);
  } finally {
    if (loading === epoch) loading = 0;
  }
}

async function refreshProjects(epoch) {
  const next = await api('/team-api/projects');
  if (epoch !== selectionEpoch) return;
  if (!next.some(item => item.id === selected)) {
    selected = next[0]?.id;
    $('#invitation').textContent = '';
    resetConnectors();
  }
  const nextProjectListKey = JSON.stringify({ selected, next });
  if (nextProjectListKey !== projectListKey) {
    projectListKey = nextProjectListKey;
    list('#projects', next, (li, item) => {
      const open = button(item.title, async () => {
        selected = item.id;
        reminders = [];
        aiSession = null;
        renderedAiSession = null;
        sharedFormKey = null;
        aiKey = null;
        closeShare();
        resetConnectors();
        $('#invitation').textContent = '';
        $('#runner-setup').textContent = '';
        $('#project').hidden = true;
        detailKey = null;
        await reload();
      });
      open.setAttribute('aria-current', String(item.id === selected));
      li.append(open);
    });
  }
  $('#project').hidden = !selected;
  if (!selected) {
    syncConnectors(false, false);
    return;
  }
  let data;
  let execution;
  let fresh;
  let ai;
  let thread = null;
  try {
    [data, { execution, fresh }, ai] = await Promise.all([api(projectPath()), loadExecution(selected), api(projectPath() + '/ai')]);
    if (aiSession && ai.sessions.some(session => session.id === aiSession)) {
      thread = await api(projectPath() + '/ai/' + encodeURIComponent(aiSession));
    } else aiSession = null;
  } catch (error) {
    if (error.status === 404 && epoch === selectionEpoch) {
      selected = null;
      resetConnectors();
      $('#project').hidden = true;
    }
    throw error;
  }
  if (epoch !== selectionEpoch) return;
  renderReminders(execution, fresh);
  const nextAiKey = JSON.stringify([ai, thread, aiSession, data.proposals.length]);
  if (nextAiKey !== aiKey) {
    aiKey = nextAiKey;
    renderAi(ai, thread, data);
    renderBoss(ai.boss, data.project.role);
  }
  const nextDetailKey = JSON.stringify([data, { ...execution, events: null, cursor: null, more: null, reset: null,
    binding: execution.binding && { ...execution.binding, last_seen: null } }]);
  // The audit log is part of the detail, so a connector created or revoked in another tab refreshes this list too.
  syncConnectors(data.project.role === 'owner', detailKey !== nextDetailKey);
  if (detailKey === nextDetailKey) return;
  detailKey = nextDetailKey;
  const { project, owner, members, messages, proposals, audit } = data;
  const canManage = project.role === 'owner';
  const canReview = canManage || project.role === 'reviewer';
  renderExecution(execution, canManage, proposals);
  $('#project-title').textContent = project.title;
  $('#manage').hidden = !canManage;
  $('#audit').hidden = !canManage;
  $('#message').hidden = project.role === 'viewer';
  $('#propose').hidden = !canManage && project.role !== 'contributor';
  list('#messages', messages, (li, item) => {
    li.textContent = item.username + ' · ' + new Date(item.createdAt).toLocaleString() + (item.fromAi ? ' · 分享自 AI 私聊' : '') + '\n' + item.message;
  });
  list('#members', [{ ...owner, role: 'owner' }, ...members], (li, member) => {
    li.textContent = member.username + ' · ' + roleLabel[member.role];
    if (!canManage || member.role === 'owner') return;
    const path = projectPath() + '/members/' + member.id;
    const select = document.createElement('select');
    select.setAttribute('aria-label', member.username + ' 的角色');
    for (const role of ['viewer', 'contributor', 'reviewer']) {
      select.add(new Option(roleLabel[role], role, false, role === member.role));
    }
    li.append(select, button('保存角色', async () => {
      await api(path, { role: select.value });
      await reload();
    }), button('移除成员', async () => {
      if (!confirm('移除 ' + member.username + ' 的项目权限？')) return;
      await api(path, { role: null });
      await reload();
    }));
    if (execution.binding && member.role === 'contributor') {
      const grantPath = projectPath() + '/grants/' + member.id;
      const granted = execution.grants.includes(member.id);
      li.append(button(granted ? '撤销启动权限' : '授权启动任务', async () => {
        await api(grantPath, { enabled: !granted });
        await reload();
      }));
    }
  });
  list('#proposals', proposals, (li, item) => {
    li.textContent = item.username + ' · ' + statusLabel[item.status] + (item.fromAi ? ' · 分享自 AI 私聊' : '') + '\n' + item.title;
    if (item.decisionNote) li.append('\n' + item.decidedBy + ' · ' + item.decisionNote);
    if (canReview && item.status === 'proposed') {
      const path = projectPath() + '/proposals/' + item.id;
      function decision(label, status) {
        return button(label, async () => {
          const note = prompt('请记录提案决定的依据。');
          if (!note?.trim()) return;
          await api(path, { status, note });
          await reload();
        });
      }
      li.append(decision('接受提案', 'accepted'), decision('关闭提案', 'closed'));
    }
  });
  list('#audit ul', audit, (li, entry) => {
    li.textContent = new Date(entry.occurredAt).toLocaleString() + ' · ' + entry.username + ' · ' + entry.action + ' · ' + entry.target;
  });
}

// Discussion connectors. A connector token can only read and post this project's group discussion. The one-time
// credential lives in connectorSecret and the page only: never in storage, the URL, feedback text or the console.
function clearConnectorSecret() {
  connectorSecret = null;
  $('#connector-token').textContent = '';
  $('#connector-secret-info').textContent = '';
  $('#connector-secret').hidden = true;
}

function resetConnectors() {
  connectorGeneration++;
  connectorScope = null;
  connectorLoads++;
  clearConnectorSecret();
  $('#connectors').replaceChildren();
  $('#connectors-empty').hidden = true;
}

function syncConnectors(owner, changed) {
  const scope = owner ? connectorScopeKey() : null;
  if (scope !== connectorScope) {
    resetConnectors();
    connectorScope = scope;
  } else if (!changed) return;
  const generation = connectorGeneration;
  if (scope) loadConnectors().catch(error => { if (generation === connectorGeneration) feedback(error.message); });
}

async function loadConnectors() {
  const scope = connectorScope;
  if (!scope || scope !== connectorScopeKey()) return;
  const generation = connectorGeneration;
  const path = projectPath() + '/discussion-connectors';
  const load = ++connectorLoads;
  const items = await api(path);
  if (generation !== connectorGeneration || load !== connectorLoads) return;
  renderConnectors(items, generation, path);
}

function renderConnectors(items, generation, path) {
  const now = Date.now();
  $('#connectors-empty').hidden = items.length > 0;
  list('#connectors', items, (li, item) => {
    const expired = item.expiresAt <= now;
    li.textContent = item.label + ' · ' + (item.revokedAt ? '已撤销 · ' + new Date(item.revokedAt).toLocaleString()
      : expired ? '已过期 · ' + new Date(item.expiresAt).toLocaleString() : '有效 · 到期 ' + new Date(item.expiresAt).toLocaleString());
    if (item.revokedAt || expired) return;
    const revoke = button('撤销', async () => {
      if (!confirm('撤销连接“' + item.label + '”？使用该凭证的 AI 将无法再读取或发布本项目讨论。')) return;
      if (generation !== connectorGeneration) return;
      revoke.disabled = true;
      try {
        await api(path + '/' + encodeURIComponent(item.id), {});
      } catch (error) {
        if (generation !== connectorGeneration) return;
        revoke.disabled = false;
        // Show what the server holds now, for example when another tab already revoked it.
        await loadConnectors().catch(() => {});
        throw error;
      }
      if (generation !== connectorGeneration) return;
      if (connectorSecret?.id === item.id) clearConnectorSecret();
      feedback('已撤销连接“' + item.label + '”。');
      await loadConnectors();
    });
    li.append(revoke);
  });
}

// The panel's scope was invalidated before the create response arrived (another project, even if the page has since
// come back to the same one, or a logout or account change). The credential was never shown and is dropped. Within the
// same login the connector is revoked through the project path captured at request time, and only a confirmed revoke
// is reported as such. Once a logout has started, or after an account change, nothing is sent: the connector stays
// listed as active in its own project, where its creator can revoke it. The note concerns the original project, so it
// is shown wherever the same login is now, and the list is refreshed if that project is open again.
function dropLateConnector(created, path, login) {
  created.token = null;
  if (login !== sessionGeneration || !account || loggingOut) return;
  const note = '切换项目前创建的连接“' + created.label + '”凭证未显示，';
  api(path + '/' + encodeURIComponent(created.id), {}).then(() => {
    if (login !== sessionGeneration) return;
    feedback(note + '已在服务器上撤销。');
    if (connectorScope && connectorScope === connectorScopeKey() && projectPath() + '/discussion-connectors' === path) {
      loadConnectors().catch(() => {});
    }
  }, () => {
    if (login === sessionGeneration) feedback(note + '自动撤销未得到服务器确认，请回到原项目检查并撤销。');
  });
}

onSubmit('#connector-create', async input => {
  const scope = connectorScope;
  if (!scope || scope !== connectorScopeKey() || connectorCreating === connectorGeneration) return;
  const generation = connectorGeneration;
  const login = sessionGeneration;
  const path = projectPath() + '/discussion-connectors';
  connectorCreating = generation;
  let created;
  try {
    created = await api(path, { label: input.label.trim() });
  } catch (error) {
    if (generation !== connectorGeneration) return;
    throw error;
  } finally {
    if (connectorCreating === generation) connectorCreating = null;
  }
  if (generation !== connectorGeneration) {
    dropLateConnector(created, path, login);
    return;
  }
  clearConnectorSecret();
  connectorSecret = { id: created.id, token: created.token };
  $('#connector-secret-info').textContent = '连接“' + created.label + '”已创建，有效期至 ' + new Date(created.expiresAt).toLocaleString()
    + '。凭证只在这里显示一次，请立即复制到受信任的 AI 客户端；清除、刷新或离开本页后无法再次查看。';
  $('#connector-token').textContent = created.token;
  $('#connector-secret').hidden = false;
  await loadConnectors();
});
$('#connector-copy').addEventListener('click', () => {
  const secret = connectorSecret;
  if (!secret) return;
  if (!navigator.clipboard?.writeText) {
    feedback('浏览器不允许自动复制，请手动选中凭证复制。');
    return;
  }
  navigator.clipboard.writeText(secret.token).then(() => {
    if (connectorSecret === secret) feedback('凭证已复制。请只粘贴到受信任的 AI 客户端。');
  }, () => feedback('浏览器不允许自动复制，请手动选中凭证复制。'));
});
$('#connector-clear').addEventListener('click', clearConnectorSecret);
window.addEventListener('pagehide', clearConnectorSecret);

// The event cursor is kept per project for the browser session, so after a dropped connection, a sleeping laptop or a
// page reload the next poll fetches every task event since the last one seen. A first visit starts from the latest
// events and raises no reminders for history.
async function loadExecution(project) {
  const key = 'mesh-team-cursor:' + project;
  const stored = sessionStorage.getItem(key);
  const known = stored !== null && /^\d{1,15}$/.test(stored);
  let cursor = known ? Number(stored) : null;
  let execution;
  const fresh = [];
  for (let page = 0; page < 5; page++) {
    execution = await api('/team-api/projects/' + encodeURIComponent(project) + '/tasks' + (cursor === null ? '' : '?cursor=' + cursor));
    if (known && !execution.reset) fresh.push(...execution.events.filter(event => event.reminder));
    cursor = execution.cursor;
    if (!execution.more) break;
  }
  sessionStorage.setItem(key, String(cursor));
  return { execution, fresh };
}

function renderReminders(execution, fresh) {
  reminders = [...fresh.reverse(), ...reminders].slice(0, 30);
  const prompts = new Map(execution.tasks.map(task => [task.id, task.prompt]));
  list('#reminder-list', reminders, (li, event) => {
    const prompt = prompts.get(event.task_id);
    li.textContent = new Date(event.created_at).toLocaleString() + ' · ' + reminderLabel[event.reminder]
      + (prompt ? ' · ' + prompt.slice(0, 80) : '') + (event.detail ? '\n' + event.detail : '');
  });
  // Pending items come from the tasks' current state, so they stay right even if a reminder was missed or cleared.
  const count = kind => execution.pending.filter(item => item.kind === kind).length;
  const parts = [];
  if (count('approval')) parts.push('待审批删除 ' + count('approval'));
  if (count('acceptance')) parts.push('待本机验收 ' + count('acceptance'));
  if (count('awaiting_runner')) {
    parts.push('已提交、等待执行电脑确认 ' + count('awaiting_runner') + (execution.binding?.online ? '' : '（执行电脑离线，上线后处理）'));
  }
  $('#pending-summary').textContent = parts.length ? '待处理：' + parts.join(' · ') : '';
  $('#reminders').hidden = !reminders.length && !parts.length;
  $('#reminders-clear').hidden = !reminders.length;
  const attention = reminders.length + count('approval') + count('acceptance');
  document.title = attention ? '(' + attention + ') MESH 小组' : 'MESH 小组';
}

$('#reminders-clear').addEventListener('click', () => {
  reminders = [];
  $('#reminder-list').replaceChildren();
  $('#reminders-clear').hidden = true;
  $('#reminders').hidden = !$('#pending-summary').textContent;
  document.title = 'MESH 小组';
});

function renderExecution(execution, owner, proposals) {
  const { binding, canStart, tasks } = execution;
  const base = projectPath();
  $('#runner-status').textContent = binding
    ? binding.label + (binding.online ? ' · 在线' : ' · 离线，排队任务会保留')
    : '还没有授权执行电脑。';
  $('#runner-bind').hidden = !owner || Boolean(binding);
  $('#queue-task').hidden = !canStart;
  $('#runner-controls').replaceChildren();
  if (owner && binding) {
    $('#runner-controls').append(button('撤销执行电脑', async () => {
      if (!confirm('撤销后将停止该电脑未完成的项目任务。')) return;
      await api(base + '/devices/' + binding.id, {});
      $('#runner-setup').textContent = '';
      await reload();
    }));
  }
  const selector = $('#task-proposal');
  const chosen = selector.value;
  selector.replaceChildren(new Option('新任务', ''), ...proposals.filter(p => p.status === 'accepted')
    .map(p => new Option(p.title.slice(0, 100), p.id)));
  if ([...selector.options].some(option => option.value === chosen)) selector.value = chosen;
  list('#execution-tasks', tasks, (li, task) => {
    const proposal = proposals.find(p => p.id === task.proposal_id);
    li.textContent = taskLabel[task.state] + ' · ' + task.username + ' · ' + task.label
      + '\n任务编号 ' + task.id + (proposal ? '\n提案 ' + proposal.title : '\n' + task.prompt) + '\n' + task.detail;
    if (task.origin) {
      const origin = JSON.parse(task.origin);
      li.append('\n来自 AI Boss 计划 ' + origin.key + ' · 创建者确认 · 需求来源：' + origin.sources.map(source => source.author).join('、')
        + (origin.assignee ? ' · 负责人 ' + origin.assignee : ''));
    }
    if (task.scope) li.append('\n允许修改：' + JSON.parse(task.scope).join('、'));
    if (task.depends_on) {
      li.append('\n前置任务：' + JSON.parse(task.depends_on).map(id => {
        const before = tasks.find(other => other.id === id);
        return id.slice(0, 8) + (before ? '（' + taskLabel[before.state] + '）' : '');
      }).join('、'));
    }
    if (task.command) li.append('\n等待执行电脑处理创建者操作。');
    if (task.receipt) {
      const receipt = JSON.parse(task.receipt);
      li.append('\n创建者报告：' + (receipt.outcome === 'passed' ? '通过' : '未通过') + ' · ' + receipt.note);
    }
    if (!owner || task.command) return;
    const control = async (action, data = {}) => {
      await api(base + '/tasks/' + task.id, { action, version: task.version, ...data });
      await reload();
    };
    if (['queued', 'claimed', 'running', 'approval', 'paused', 'manual'].includes(task.state)) {
      li.append(button('停止任务', () => control('stop')));
    }
    if (['running', 'approval'].includes(task.state)) li.append(button('暂停', () => control('pause')));
    if (task.state === 'paused') li.append(button('恢复', () => control('resume')));
    if (task.state === 'approval' && task.approval && !task.decision) {
      const approval = JSON.parse(task.approval);
      li.append('\n' + approval.member + ' 请求 ' + approval.target,
        button('仅批准本次删除', async () => {
          if (confirm('仅批准这一次文件删除？\n' + approval.target)) {
            await control('approve', { digest: approval.digest, decision: 'APPROVED_ONCE' });
          }
        }),
        button('拒绝', () => control('approve', { digest: approval.digest, decision: 'DENIED' })));
    }
    if (task.state === 'manual' && task.snapshot) {
      li.append('\n责任人：项目创建者。请在授权电脑打开该任务工作树，验证快照 ' + task.snapshot.slice(0, 12) + ' 后提交结果。');
      for (const [label, outcome] of [['记录本机验收通过', 'passed'], ['记录本机验收失败', 'failed']]) {
        li.append(button(label, async () => {
          const note = prompt('请输入运行过的命令、结果和允许分享给项目成员的交付摘要。');
          if (note?.trim()) await control('receipt', { snapshot: task.snapshot, outcome, note });
        }));
      }
    }
  });
}

// A retry after a dropped connection reuses the same request ID, so the server returns the first result instead of
// creating a second message, share, request or round.
async function submitOnce(key, payload, send) {
  const signature = JSON.stringify(payload);
  let saved;
  try { saved = JSON.parse(sessionStorage.getItem(key)); } catch {}
  const requestId = saved?.signature === signature ? saved.requestId : crypto.randomUUID();
  sessionStorage.setItem(key, JSON.stringify({ signature, requestId }));
  const result = await send({ ...payload, requestId });
  sessionStorage.removeItem(key);
  return result;
}

function closeShare() {
  shareTurn = null;
  $('#ai-share').hidden = true;
  $('#ai-share').reset();
}

function renderAi(ai, thread, data) {
  $('#ai-chat').hidden = !ai.canChat && !ai.sessions.length && !ai.others.length;
  $('#ai-new').hidden = !ai.canChat;
  $('#ai-new-shared').hidden = !ai.canCreateShared;
  const people = $('#ai-new-shared [name=people]');
  const agents = $('#ai-new-shared [name=agents]');
  const formKey = JSON.stringify([selected, (data?.members ?? []).map(member => member.id), (ai.agents ?? []).map(agent => agent.id)]);
  const keepSelection = formKey === sharedFormKey;
  const selectedPeople = new Set(keepSelection ? [...people.selectedOptions].map(option => option.value) : []);
  const selectedAgents = new Set(keepSelection ? [...agents.selectedOptions].map(option => option.value) : []);
  sharedFormKey = formKey;
  people.replaceChildren(...(data?.members ?? []).map(member => new Option(member.username + ' · ' + roleLabel[member.role], member.id,
    false, selectedPeople.has(member.id))));
  agents.replaceChildren(...(ai.agents ?? []).map(agent => new Option(
    agent.name + ' · ' + agent.provider + ':' + agent.model, agent.id, false, selectedAgents.has(agent.id))));
  list('#ai-sessions', ai.sessions, (li, session) => {
    const open = button((session.mode === 'shared' ? '共享 · ' : '') + session.title + ' · ' + session.turns + ' 条' + (session.pending ? ' · 等待回答' : '')
      + (session.writable ? '' : ' · 只读（执行电脑已更换）'), async () => {
      aiSession = session.id;
      renderedAiSession = null;
      $('#ai-thread').hidden = true;
      closeShare();
      await reload();
    });
    open.setAttribute('aria-current', String(session.id === aiSession));
    li.append(open);
  });
  $('#ai-others').hidden = !ai.others.length;
  list('#ai-others ul', ai.others, (li, other) => {
    li.textContent = other.username + ' · ' + other.turns + ' 条消息' + (other.pending ? ' · 有消息等待回答' : '')
      + (other.last_at ? ' · 最近 ' + new Date(other.last_at).toLocaleString() : '');
  });
  $('#ai-thread').hidden = !thread;
  renderedAiSession = thread?.session.id ?? null;
  $('#ai-share [name=kind] option[value=boss]').disabled = !ai.boss.canSubmit;
  if (!thread) return;
  $('#ai-thread-title').textContent = thread.session.title + (thread.session.mode === 'shared'
    ? ' · 共享：' + thread.people.map(person => person.username).join('、') + ' · AI：' + thread.agents.map(agent => agent.name).join('、') : '');
  $('#ai-send').hidden = !thread.session.writable || !ai.canChat;
  $('#ai-share').hidden = thread.session.mode === 'shared';
  if (thread.session.mode === 'shared') {
    const rounds = new Map();
    for (const turn of thread.turns) {
      const key = turn.round_id || turn.id;
      if (!rounds.has(key)) rounds.set(key, { actor: turn.actor_name, prompt: turn.prompt, at: turn.updated_at, answers: [] });
      rounds.get(key).answers.push(turn);
    }
    list('#ai-turns', [...rounds.values()], (li, round) => {
      li.textContent = round.actor + '：' + round.prompt;
      for (const answer of round.answers) li.append('\n\n' + (answer.ai_identity || thread.agents.find(agent => agent.id === answer.agent_id)?.name || 'AI')
        + ' · ' + turnLabel[answer.state] + (answer.reply ? '\n' + answer.reply : '') + (answer.detail ? '\n' + answer.detail : ''));
    });
    $('#ai-share').hidden = true;
    return;
  }
  list('#ai-turns', thread.turns, (li, turn) => {
    li.textContent = '你：' + turn.prompt + '\n' + turnLabel[turn.state] + ' · ' + new Date(turn.updated_at).toLocaleString()
      + (turn.reply ? '\nAI（' + (turn.ai_identity || '执行电脑') + '）：' + turn.reply : '') + (turn.detail ? '\n' + turn.detail : '');
    for (const share of thread.shares.filter(item => item.turn_id === turn.id)) li.append('\n已分享为' + shareLabel[share.kind]);
    if (turn.state === 'answered') li.append(button('分享…', async () => {
      shareTurn = turn.id;
      $('#ai-share [name=text]').value = turn.reply;
      $('#ai-share').hidden = false;
      $('#ai-share [name=text]').focus();
    }));
  });
}

function renderBoss(boss, role) {
  $('#boss').hidden = !boss.enabled && !boss.canConfigure;
  const waiting = boss.rounds.filter(round => round.kind === 'plan' && round.state === 'ready').length;
  $('#boss-status').textContent = boss.enabled
    ? 'AI Boss 已开启。它只读取成员明确提交的需求和补充说明，不读取私聊；计划须由创建者确认后才进入执行队列。'
      + (waiting && role === 'owner' ? ' 有 ' + waiting + ' 个计划等待你确认。' : '')
    : 'AI Boss 未开启。开启后，成员可以把需求交给它去重、拆分并建议分工。';
  $('#boss-toggle').hidden = !boss.canConfigure;
  $('#boss-toggle').textContent = boss.enabled ? '关闭 AI Boss' : '开启 AI Boss';
  $('#boss-submit').hidden = !boss.canSubmit;
  $('#boss-plan').hidden = !boss.canRequest || !boss.items.some(item => item.state === 'open');
  const items = new Map(boss.items.map(item => [item.id, item]));
  const describe = id => {
    const item = items.get(id);
    return item ? item.author + '：' + item.body.slice(0, 60) : '已撤下的需求';
  };
  list('#boss-items', boss.items, (li, item) => {
    li.textContent = item.author + ' · ' + itemLabel[item.state] + (item.source === 'chat' ? ' · 分享自 AI 私聊' : '')
      + '\n' + item.body + (item.clarification ? '\n补充说明：' + item.clarification : '');
    if (item.state !== 'open') return;
    const path = projectPath() + '/boss-items/' + item.id;
    if (item.mine) {
      li.append(button('补充说明', async () => {
        const text = prompt('补充说明（会提供给下一次 AI Boss 协调）：', item.clarification || '');
        if (!text?.trim()) return;
        await api(path, { action: 'clarify', text });
        await reload();
      }));
    }
    if (item.mine || role === 'owner') {
      li.append(button('撤回', async () => {
        await api(path, { action: 'withdraw' });
        await reload();
      }));
    }
  });
  $('#boss-rounds').replaceChildren(...boss.rounds.map(round => {
    const box = document.createElement('article');
    box.className = 'boss-round';
    const lines = [(round.kind === 'plan' ? 'AI Boss 计划' : 'AI Boss 结果汇总') + ' · ' + roundLabel[round.state] + ' · '
      + round.requested_by + ' 请求 · ' + new Date(round.created_at).toLocaleString() + (round.ai_identity ? ' · ' + round.ai_identity : '')];
    const result = round.result;
    if (round.detail && round.state !== 'ready' && round.state !== 'confirmed') lines.push(round.detail);
    if (result && round.kind === 'plan') {
      lines.push(adviceLabel[result.recommendation] + (result.reason ? '：' + result.reason : ''));
      if (result.summary) lines.push(result.summary);
      for (const group of result.duplicates) lines.push('重复：' + group.items.map(describe).join(' / ') + (group.note ? ' · ' + group.note : ''));
      for (const group of result.conflicts) lines.push('冲突：' + [...group.items.map(describe), ...group.tasks].join(' / ') + ' · ' + group.note);
      for (const entry of result.coordinations || []) {
        const owners = Object.entries(entry.owners).map(([path, owner]) => path + ' → ' + owner).join('，');
        lines.push('协调约定 ' + entry.tasks.join(' ↔ ') + (entry.parallel ? '（文件已分开，可并行）' : '（先后执行）') + '：' + entry.contract + ' · 文件归属：' + owners);
      }
      for (const question of result.questions) lines.push('需要 ' + question.to + ' 澄清（' + describe(question.item) + '）：' + question.question);
      for (const warning of result.warnings) lines.push('注意：' + warning);
    }
    if (result && round.kind === 'summary') {
      lines.push('AI 汇总：' + result.summary);
      for (const entry of result.disagreements) lines.push('分歧：' + entry);
      for (const entry of result.open) lines.push('未解决：' + entry);
    }
    if (round.evidence) {
      lines.push('服务器记录的证据：');
      for (const task of round.evidence) {
        lines.push('[' + task.key + '] ' + task.title + ' · ' + (taskLabel[task.state] || task.state)
          + (task.receipt ? ' · 创建者验收' + (task.receipt.outcome === 'passed' ? '通过' : '未通过') + '：' + task.receipt.note : ' · 未记录验收'));
      }
    }
    const summary = document.createElement('p');
    summary.textContent = lines.join('\n');
    box.append(summary);
    if (result && round.kind === 'plan') {
      const rows = document.createElement('ul');
      const picks = [];
      for (const task of result.tasks) {
        const li = document.createElement('li');
        const label = document.createElement('label');
        label.textContent = '[' + task.key + '] ' + task.title + (task.assignee ? ' · 负责人 ' + task.assignee : '')
          + '\n目标：' + (task.goal || '未填写') + '\n交付物：' + (task.deliverable || '未填写')
          + '\n允许修改：' + (task.paths.length ? task.paths.join('、') : '全部授权文件')
          + (task.dependsOn.length ? '\n先完成：' + task.dependsOn.join('、') : '')
          + '\n来源：' + task.sources.map(describe).join(' / ')
          + '\n方式：' + (task.mode === 'team' ? '多 AI 分工' : '单 AI') + ' · 检查 ' + ({ project: '项目默认', self: '同一 AI 自检', independent: '独立复核' })[task.checkMode]
          + (round.tasks?.[task.key] ? '\n已排队任务 ' + round.tasks[task.key].slice(0, 8) : '');
        if (round.state === 'ready' && role === 'owner') {
          const pick = document.createElement('input');
          pick.type = 'checkbox';
          pick.checked = true;
          pick.value = task.key;
          picks.push(pick);
          label.prepend(pick);
        }
        li.append(label);
        rows.append(li);
      }
      box.append(rows);
      const path = projectPath() + '/boss-rounds/' + round.id;
      if (round.state === 'ready' && role === 'owner') {
        box.append(button('确认所选任务并排队', async () => {
          const keys = picks.filter(pick => pick.checked).map(pick => pick.value);
          if (!confirm('以你的名义把所选 ' + keys.length + ' 个任务提交到执行队列？')) return;
          await api(path, { action: 'confirm', keys });
          await reload();
        }), button('放弃计划', async () => {
          await api(path, { action: 'discard' });
          await reload();
        }));
      }
      if (round.state === 'failed' && role === 'owner') box.append(button('放弃计划', async () => {
        await api(path, { action: 'discard' });
        await reload();
      }));
      if (round.state === 'confirmed' && boss.canRequest) {
        box.append(button('请 AI Boss 汇总结果', async () => {
          await submitOnce(projectPath() + ':boss-summary', { kind: 'summary', planRound: round.id },
            body => api(projectPath() + '/boss-rounds', body));
          feedback('已请求 AI Boss 汇总，执行电脑在线时处理。');
          await reload();
        }));
      }
    }
    return box;
  }));
}

onSubmit('#ai-new', async input => {
  const result = await submitOnce(projectPath() + ':ai-new', { title: input.title.trim() }, body => api(projectPath() + '/ai', body));
  aiSession = result.id;
  await reload();
});
$('#ai-new-shared').addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const submit = event.submitter;
  if (submit) submit.disabled = true;
  try {
    const values = new FormData(form);
    const payload = { title: String(values.get('title') ?? '').trim(), mode: 'shared',
      people: values.getAll('people').map(String), agents: values.getAll('agents').map(String) };
    const result = await submitOnce(projectPath() + ':ai-shared-new', payload, body => api(projectPath() + '/ai', body));
    aiSession = result.id;
    renderedAiSession = null;
    $('#ai-thread').hidden = true;
    await reload();
  } catch (error) {
    feedback(error.message);
  } finally {
    if (submit) submit.disabled = false;
  }
});
onSubmit('#ai-send', async input => {
  const sessionId = renderedAiSession;
  if (!sessionId || sessionId !== aiSession) throw new Error('会话正在切换，请等它打开后再发送。');
  const path = projectPath() + '/ai/' + encodeURIComponent(sessionId);
  await submitOnce(path + ':send', { message: input.message }, body => api(path, body));
  await reload();
});
onSubmit('#ai-share', async input => {
  if (!shareTurn) return;
  const result = await submitOnce(projectPath() + ':share', { turnId: shareTurn, kind: input.kind, text: input.text },
    body => api(projectPath() + '/shares', body));
  closeShare();
  feedback('已分享为' + shareLabel[result.kind] + '。原私聊仍只有你可见。');
  await reload();
});
$('#ai-share-cancel').addEventListener('click', closeShare);
onSubmit('#boss-submit', async input => {
  await submitOnce(projectPath() + ':boss-item', { text: input.text }, body => api(projectPath() + '/boss-items', body));
  await reload();
});
$('#boss-toggle').addEventListener('click', () => {
  const enable = $('#boss-toggle').textContent.startsWith('开启');
  api(projectPath() + '/boss', { enabled: enable }).then(reload).catch(error => feedback(error.message));
});
$('#boss-plan').addEventListener('click', () => {
  submitOnce(projectPath() + ':boss-plan', { kind: 'plan' }, body => api(projectPath() + '/boss-rounds', body))
    .then(() => { feedback('已请求 AI Boss 协调，执行电脑在线时处理。'); return reload(); })
    .catch(error => feedback(error.message));
});

onSubmit('#runner-bind', async input => {
  const result = await api(projectPath() + '/devices', input);
  $('#runner-setup').textContent = '在授权电脑的执行端依次输入以下两行（十分钟内有效）：\n' + result.id + '\n' + result.code;
  await reload();
});
onSubmit('#queue-task', async input => {
  const path = projectPath() + '/tasks';
  const key = path + ':request';
  const signature = JSON.stringify(input);
  let saved;
  try { saved = JSON.parse(sessionStorage.getItem(key)); } catch {}
  const requestId = saved?.signature === signature ? saved.requestId : crypto.randomUUID();
  sessionStorage.setItem(key, JSON.stringify({ signature, requestId }));
  await api(path, { ...input, requestId });
  sessionStorage.removeItem(key);
  feedback('任务已排队。');
  await reload();
});

function onSubmit(selector, action) {
  $(selector).addEventListener('submit', async event => {
    event.preventDefault();
    const form = event.currentTarget;
    const submit = event.submitter;
    if (submit) submit.disabled = true;
    try {
      feedback('');
      await action(Object.fromEntries(new FormData(form)), submit?.value);
      form.reset();
    } catch (error) {
      feedback(error.message);
    } finally {
      if (submit) submit.disabled = false;
    }
  });
}

async function session() {
  // Login, account change, logout and an expired session all pass through here: anything a request started under the
  // previous session returns is ignored, and the connector list and credential are cleared.
  sessionGeneration++;
  resetConnectors();
  account = null;
  csrf = null;
  selected = null;
  reminders = [];
  aiSession = null;
  renderedAiSession = null;
  aiKey = null;
  detailKey = null;
  $('#workspace').hidden = true;
  $('#auth').hidden = false;
  $('#account').textContent = '';
  $('#reminders').hidden = true;
  $('#ai-thread').hidden = true;
  $('#ai-turns').replaceChildren();
  const info = await api('/team-api/session');
  account = info.account;
  csrf = info.csrf;
  $('#account').textContent = account?.username ?? '';
  $('#logout').hidden = !account;
  $('#auth').hidden = Boolean(account);
  $('#setup').hidden = !info.setupRequired;
  $('#invite-auth').hidden = info.setupRequired;
  $('#workspace').hidden = !account;
  if (account) await reload();
}

onSubmit('#auth', async (form, mode) => {
  await api(mode === 'register' ? '/team-api/register' : '/team-api/login', form);
  await session();
});
$('#logout').addEventListener('click', async () => {
  if (loggingOut) return;
  // Invalidate connector work before the logout request leaves: a create response that lands while logout is still
  // in flight must not show its credential, and nothing is revoked on behalf of a session that is being closed.
  loggingOut = true;
  $('#logout').disabled = true;
  sessionGeneration++;
  resetConnectors();
  try {
    await api('/team-api/logout', {});
  } catch (error) {
    loggingOut = false;
    $('#logout').disabled = false;
    feedback(error.message);
    // Still signed in (or the session already ended): rebuild the panel from the server. The cleared credential is
    // gone for good; the connector itself is still listed and can be revoked there.
    if (error.status === 401) session().catch(problem => feedback(problem.message));
    else reload().catch(problem => feedback(problem.message));
    return;
  }
  loggingOut = false;
  $('#logout').disabled = false;
  try {
    ++selectionEpoch;
    sessionGeneration++;
    resetConnectors();
    selected = null;
    reminders = [];
    document.title = 'MESH 小组';
    projectListKey = null;
    detailKey = null;
    aiSession = null;
    aiKey = null;
    closeShare();
    $('#ai-thread').hidden = true;
    $('#ai-turns').replaceChildren();
    $('#runner-setup').textContent = '';
    $('#project').hidden = true;
    $('#invitation').textContent = '';
    await session();
  } catch (error) { feedback(error.message); }
});
onSubmit('#create', async input => {
  selected = (await api('/team-api/projects', input)).id;
  resetConnectors();
  $('#invitation').textContent = '';
  await reload();
});
onSubmit('#redeem', async input => {
  selected = (await api('/team-api/invites/accept', input)).projectId;
  resetConnectors();
  $('#invitation').textContent = '';
  await reload();
});
onSubmit('#invite', async input => {
  const result = await api(projectPath() + '/invite', input);
  $('#invitation').textContent = '邀请码 ' + result.token + '，有效期 24 小时。请交给 ' + input.username + '。';
});
onSubmit('#message', async input => {
  await api(projectPath() + '/messages', input);
  await reload();
});
onSubmit('#propose', async input => {
  await api(projectPath() + '/proposals', input);
  await reload();
});

function poll() {
  if (!account || loading || loggingOut || document.hidden) return;
  reload().then(() => {
    if (disconnected) feedback('已重新连接，已补取离线期间的任务事件。');
    disconnected = false;
  }, error => {
    if (error.status === 401) void session().catch(problem => feedback(problem.message));
    else if (error.status === undefined) {
      disconnected = true;
      feedback('与小组服务器的连接中断。恢复后会补取期间的任务事件，并以服务器上的任务状态为准。');
    } else feedback(error.message);
  });
}

session().catch(error => feedback(error.message));
setInterval(poll, 5000);
// Catch up at once when the network or the tab comes back, instead of waiting for the next tick.
window.addEventListener('online', poll);
document.addEventListener('visibilitychange', poll);
