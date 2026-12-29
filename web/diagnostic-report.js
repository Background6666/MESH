const english = () => document.documentElement.lang?.toLowerCase().startsWith('en');
const label = (zh, en) => english() ? en : zh;

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function button(text, onClick, primary = false) {
  const node = element('button', text, primary ? 'btn primary sm' : 'btn sm');
  node.type = 'button';
  node.addEventListener('click', onClick);
  return node;
}

function dialog(title, description, className = 'diagnostic-dialog') {
  const box = element('dialog', '', 'mesh-session-dialog ' + className);
  box.setAttribute('aria-label', title);
  const header = element('div', '', 'mesh-session-row');
  const close = button(label('关闭', 'Close'), () => box.close());
  header.append(element('h2', title), close);
  const body = element('div', '', 'mesh-session-body');
  body.append(element('p', description, 'field-hint'));
  const error = element('div', '', 'mesh-session-error');
  error.setAttribute('role', 'alert');
  box.append(header, body, error);
  box.addEventListener('close', () => box.remove(), { once: true });
  document.body.append(box);
  box.showModal();
  return { box, body, error, close };
}

function downloadFile(text, filename, type) {
  const link = element('a');
  const url = URL.createObjectURL(new Blob([text], { type: type + ';charset=utf-8' }));
  try {
    link.href = url;
    link.download = filename;
    link.hidden = true;
    document.body.append(link);
    link.click();
  } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

export function showDiagnostics(adapter, project) {
  const { box, body, error } = dialog(label('导出诊断日志', 'Export diagnostic logs'),
    label('日志在本机脱敏，不会自动发送。请先检查预览内容，再决定是否下载或分享。',
      'Logs are redacted locally and never sent automatically. Review the preview before downloading or sharing.'));
  const scope = element('label', label('导出范围', 'Select runs'), 'diagnostic-scope');
  const select = element('select', '', 'select-input');
  select.add(new Option(label('最近 5 轮', 'Last 5 runs'), ''));
  for (const run of project.runs) {
    select.add(new Option(label(`第 ${run.round} 轮`, `Run ${run.round}`), run.id));
  }
  scope.append(select);
  const status = element('p', '', 'field-hint');
  status.setAttribute('role', 'status');
  const preview = element('pre', '', 'diagnostic-preview');
  preview.tabIndex = 0;
  preview.setAttribute('aria-label', label('脱敏预览', 'Redacted preview'));
  const actions = element('div', '', 'mesh-session-row');
  const generate = button(label('生成预览', 'Generate preview'), async () => {
    reset();
    generate.disabled = select.disabled = true;
    status.textContent = label('正在生成脱敏预览…', 'Generating redacted preview…');
    try {
      const report = await adapter.diagnostics(project.id, select.value);
      if (!box.open) return;
      if (!report || typeof report !== 'object' || Array.isArray(report)) throw Error();
      preview.textContent = JSON.stringify(report, null, 2);
      preview.hidden = download.disabled = false;
      status.textContent = label('脱敏预览', 'Redacted preview');
    } catch {
      status.textContent = '';
      error.textContent = label('未能生成预览，请重试。', 'Could not generate the preview. Please try again.');
    } finally {
      generate.disabled = select.disabled = false;
    }
  });
  const download = button(label('下载 JSON', 'Download JSON'), () => {
    if (!preview.hidden) downloadFile(preview.textContent, 'mesh-diagnostics.json', 'application/json');
  }, true);
  function reset() {
    status.textContent = error.textContent = preview.textContent = '';
    preview.hidden = download.disabled = true;
  }
  select.addEventListener('change', reset);
  reset();
  actions.append(generate, download);
  body.append(scope, actions, status, preview);
}

function faultTime(at) {
  return new Date(at).toLocaleString(english() ? 'en-US' : 'zh-CN', { dateStyle: 'medium', timeStyle: 'medium' });
}

const ackError = () => label('未能标记为已读，请重试。', 'Could not mark the report as read. Please try again.');

export function createFaultReports(api, copyText) {
  if (!api) return null;
  let notice;
  const acknowledged = new Set();

  async function acknowledge(id) {
    if (acknowledged.has(id)) return;
    if (!(await api.ack(id))?.ok) throw Error();
    acknowledged.add(id);
    if (notice?.report.id === id) {
      notice.card.remove();
      notice = null;
    }
  }

  function localizeNotice() {
    if (!notice) return;
    const { title, detail, view, dismiss, report } = notice;
    title.textContent = label('MESH 曾意外退出', 'MESH quit unexpectedly');
    detail.textContent = faultTime(report.at) + label(' · 有未读的崩溃报告', ' · Unread crash report');
    view.textContent = label('查看报告', 'View report');
    dismiss.textContent = label('关闭', 'Dismiss');
  }

  // Called only at desktop startup. Background checks never fetch report contents.
  async function checkStartup() {
    let data;
    try { data = await api.list(); } catch { return; }
    if (!data?.available || !Array.isArray(data.reports)) return;
    const report = data.reports.find(item => item?.kind === 'crash' && item.unread && !acknowledged.has(item.id));
    if (!report || notice) return;
    const card = element('aside', '', 'fault-report-notice');
    card.setAttribute('role', 'status');
    const title = element('strong');
    const detail = element('p');
    const actions = element('div', '', 'notif-actions');
    const view = button('', () => show(report.id), true);
    view.dataset.faultView = '1';
    view.setAttribute('aria-haspopup', 'dialog');
    const dismiss = button('', async () => {
      dismiss.disabled = view.disabled = true;
      try { await acknowledge(report.id); }
      catch {
        dismiss.disabled = view.disabled = false;
        detail.textContent = ackError();
      }
    });
    dismiss.dataset.faultDismiss = '1';
    actions.append(dismiss, view);
    card.append(title, detail, actions);
    notice = { card, title, detail, view, dismiss, report };
    localizeNotice();
    document.body.insertBefore(card, document.getElementById('app-shell'));
  }

  function show(id) {
    return showFaultReports(api, copyText, acknowledge, id);
  }
  return { show, checkStartup, localizeNotice };
}

async function showFaultReports(api, copyText, acknowledge, requestedId) {
  if (document.querySelector('.fault-report-dialog[open]')) return;
  const { box, body, error, close } = dialog(label('故障报告', 'Fault reports'),
    label('报告在本机脱敏，不会发送给 AI。复制或分享前请检查内容。',
      'Reports are redacted locally and never sent to AI. Review the contents before copying or sharing.'),
    'fault-report-dialog');
  close.dataset.faultClose = '1';
  const kinds = {
    crash: label('程序崩溃', 'App crash'), task: label('任务错误', 'Task error'),
    server: label('服务错误', 'Server error'), browser: label('网页脚本异常', 'Browser script error'),
  };
  const status = element('p', label('正在读取报告列表…', 'Loading reports…'), 'field-hint fault-report-status');
  status.setAttribute('role', 'status');
  const workspace = element('div', '', 'fault-report-workspace');
  const list = element('div', '', 'fault-report-list');
  list.setAttribute('role', 'group');
  list.setAttribute('aria-label', label('报告历史', 'Report history'));
  const preview = element('pre', '', 'diagnostic-preview fault-report-preview');
  preview.tabIndex = 0;
  preview.setAttribute('aria-label', label('报告正文 TXT', 'Report text (TXT)'));
  workspace.append(list, preview);
  const actions = element('div', '', 'fault-report-actions');
  let selected;
  let filename;
  const open = button(label('打开目录', 'Open folder'), async () => {
    open.disabled = true;
    error.textContent = '';
    try {
      if (!(await api.open())?.ok) throw Error();
    } catch {
      error.textContent = label('无法打开本机报告目录，请重试。', 'Could not open the local reports folder. Please try again.');
    } finally { open.disabled = false; }
  });
  open.dataset.faultOpen = '1';
  const copy = button(label('复制', 'Copy'), async () => {
    const current = selected;
    error.textContent = '';
    try {
      if (!await copyText(preview.textContent)) throw Error();
      if (selected === current) status.textContent = label('已复制报告正文。', 'Report copied.');
    } catch {
      if (selected === current) error.textContent = label('复制失败，请选中正文手动复制。', 'Could not copy. Select the text and copy it manually.');
    }
  });
  copy.dataset.faultCopy = '1';
  const download = button(label('导出 TXT', 'Export TXT'), () => {
    try { downloadFile(preview.textContent, filename, 'text/plain'); }
    catch { error.textContent = label('导出失败，请重试。', 'Export failed. Please try again.'); }
  }, true);
  download.dataset.faultExport = '1';
  workspace.hidden = open.disabled = copy.disabled = download.disabled = true;
  actions.append(open, copy, download);
  body.append(status, workspace, actions);

  async function select(report, row, unread) {
    if (row.hasAttribute('aria-busy')) return;
    selected?.setAttribute('aria-pressed', 'false');
    selected = row;
    row.setAttribute('aria-pressed', 'true');
    copy.disabled = download.disabled = true;
    preview.textContent = error.textContent = '';
    status.textContent = label('正在读取报告…', 'Loading report…');
    row.setAttribute('aria-busy', 'true');
    try {
      const result = await api.read(report.id);
      if (!box.open || selected !== row) return;
      if (typeof result?.text !== 'string') throw Error();
      filename = /^[^\\/:*?"<>|\x00-\x1f]+\.txt$/i.test(result.filename) ? result.filename : 'mesh-fault-report.txt';
      preview.textContent = result.text;
      preview.scrollTop = 0;
      status.textContent = filename;
      copy.disabled = download.disabled = false;
      if (!unread.hidden) {
        try {
          await acknowledge(report.id);
          unread.hidden = true;
        } catch {
          if (selected === row) error.textContent = ackError();
        }
      }
    } catch {
      if (selected !== row) return;
      status.textContent = '';
      error.textContent = label('无法读取这份报告，请重新选择或打开目录查看。', 'Could not read this report. Select it again or open the folder.');
    } finally { row.removeAttribute('aria-busy'); }
  }

  try {
    const data = await api.list();
    if (!box.open) return;
    if (!data?.available || !Array.isArray(data.reports)) throw Error();
    open.disabled = false;
    if (!data.reports.length) {
      status.textContent = label('本机暂无故障报告。', 'No fault reports on this computer.');
      return;
    }
    status.textContent = label('选择一份报告查看正文。', 'Select a report to view its contents.');
    workspace.hidden = false;
    for (const report of data.reports) {
      const unread = element('span', label('未读', 'Unread'), 'fault-report-unread');
      unread.hidden = !report.unread;
      const row = button('', () => select(report, row, unread));
      row.className = 'fault-report-item';
      row.dataset.faultId = report.id;
      row.dataset.faultKind = report.kind;
      row.setAttribute('aria-pressed', 'false');
      row.append(element('strong', kinds[report.kind]), unread, element('time', faultTime(report.at)), element('code', report.code));
      list.append(row);
      if (report.id === requestedId) {
        row.scrollIntoView({ block: 'nearest' });
        void select(report, row, unread);
      }
    }
  } catch {
    status.textContent = '';
    error.textContent = label('本机故障报告暂不可用，请稍后重新打开。', 'Local fault reports are unavailable. Try opening them again later.');
  }
}

// The runtime returns fixed Chinese guidance for these states.
const runtimeEnglish = {
  disabled: ['Isolation checks are disabled.', 'Enable MESH_AGENT_SANDBOX and try again.'],
  unsupported: ['This system does not support the MESH WSL driver.', 'Use Windows with WSL 2 support.'],
  invalid_config: ['The isolation configuration is invalid.', 'Check the WSL distribution in MESH_AGENT_SANDBOX.'],
  unavailable: ['MESH-Probe could not complete its preliminary check.', 'Check WSL 2, the isolated distribution and the runner.'],
  runner_mismatch: ['The WSL runner does not match this MESH version.', 'Update the isolated runner and check again.'],
  hardening_failed: ['The isolation safeguards failed verification.', 'Check mounts, user permissions, network policy and proxies.'],
  invalid_preflight: ['The preliminary results are incomplete or invalid.', 'Verify the isolated runner and build integrity.'],
  not_installed: ['Claude Code was not found in the isolated WSL environment.', 'Install the same version as on the host.'],
  unsafe_build: ['Claude Code failed the WSL file permission check.', 'Check root ownership and write permissions in WSL.'],
  not_signed_in: ['No Claude Code sign-in credentials were detected in WSL.', 'Sign in with the official client there.'],
  login_unknown: ['Claude Code sign-in status in WSL is unknown.', 'Check the isolated runner and official client sign-in.'],
  host_missing: ['Claude Code was not found on the host.', 'Check that it is installed and visible to MESH.'],
  version_unknown: ['The host and WSL versions could not be verified.', 'Check whether both versions can be read.'],
  version_mismatch: ['The host and WSL versions differ. An isolated test would not apply to the host.', 'Match both versions and check again.'],
  ready_to_probe: ['Preliminary checks passed. Sign-in remains unverified and no execution rights were granted.',
    'A separate live test requires confirmation and uses subscription quota for seven probes. A cross-platform pass allows read-only access at most.'],
};

export async function showClaudeRuntimeCheck(adapter) {
  const { box, body, error } = dialog(label('Claude Code 隔离环境检查', 'Claude Code isolation check'),
    label('只读检查本机环境，不发起实测，不调用模型，不消耗额度。',
      'Read-only local check. No live test, model calls or quota usage.'));
  const result = element('div', label('正在检查…', 'Checking…'), 'diagnostic-result');
  result.setAttribute('role', 'status');
  body.append(result);
  try {
    const { state, detail, action } = await adapter.claudeRuntimeCheck();
    if (!box.open) return;
    if (![state, detail, action].every(value => typeof value === 'string') || !state.trim()) throw Error();
    const [message, next] = english() && Object.hasOwn(runtimeEnglish, state) && /[\u4e00-\u9fff]/.test(detail)
      ? runtimeEnglish[state] : [detail, action];
    result.replaceChildren(element('strong', label('状态 · ', 'Status · ') + state), element('p', message));
    if (next) result.append(element('p', label('建议 · ', 'Next step · ') + next));
  } catch {
    result.replaceChildren();
    error.textContent = label('无法读取隔离环境状态，请稍后重试。', 'Could not read isolation status. Please try again later.');
  }
}
