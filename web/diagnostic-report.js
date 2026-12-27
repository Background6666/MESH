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

function dialog(title, description) {
  const box = element('dialog', '', 'mesh-session-dialog diagnostic-dialog');
  box.setAttribute('aria-label', title);
  const header = element('div', '', 'mesh-session-row');
  header.append(element('h2', title), button(label('关闭', 'Close'), () => box.close()));
  const body = element('div', '', 'mesh-session-body');
  body.append(element('p', description, 'field-hint'));
  const error = element('div', '', 'mesh-session-error');
  error.setAttribute('role', 'alert');
  box.append(header, body, error);
  box.addEventListener('close', () => box.remove(), { once: true });
  document.body.append(box);
  box.showModal();
  return { box, body, error };
}

function downloadJson(text) {
  const link = element('a');
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json;charset=utf-8' }));
  try {
    link.href = url;
    link.download = 'mesh-diagnostics.json';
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
    if (!preview.hidden) downloadJson(preview.textContent);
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
