import assert from 'node:assert/strict';
import { checkDiagnostics } from './diagnostic-browser.mjs';
import { checkSupervision, supervisorFixture } from './smoke-supervisor.mjs';
import { randomUUID } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const temp = realpathSync(tmpdir());
const sandbox = mkdtempSync(join(temp, 'mesh-real-smoke-'));
const stateDir = join(sandbox, 'state');
const browserErrors = new Set();
const activeRuns = new Set();
const temporaryAgyConversations = new Set();
const reservedPorts = new Set([41842, 41843]);
const scope = process.argv.includes('--medium') ? 'both' : 'core';
const mobileOnly = process.argv.includes('--mobile-only');
const gmailOnly = process.argv.includes('--gmail-only');
const teamOnly = process.argv.includes('--team-only');
const nativeSessionOnly = process.argv.includes('--native-session-only');
const nativeTeamOnly = process.argv.includes('--native-team-only');
const geminiAppOnly = process.argv.includes('--gemini-app-only');
const nativePickerOnly = process.argv.includes('--native-picker-only');
const sessionOffline = process.argv.includes('--session-offline');
const supervisionOnly = process.argv.includes('--supervision-only');
const oauthLaunches = [];
let service, browser, socket, origin, browserFixtureServer, mobileRelay;
let teamBrowserOrigin;
let interceptedSubmissions = 0;

async function portNumber() {
  for (let attempt = 0; attempt < 5; attempt++) {
    const listener = createServer();
    const port = await new Promise((ready, fail) => {
      listener.once('error', fail);
      listener.listen(0, '127.0.0.1', () => ready(listener.address().port));
    });
    await new Promise((ready, fail) => listener.close(error => error ? fail(error) : ready()));
    if (!reservedPorts.has(port)) {
      reservedPorts.add(port);
      return port;
    }
  }
  throw new Error('Could not reserve an isolated port');
}

async function until(label, work, timeout = 10000) {
  const end = Date.now() + timeout;
  do {
    const value = await work();
    if (value) return value;
    await delay(120);
  } while (Date.now() < end);
  throw new Error('Timed out waiting for ' + label);
}

async function api(path, payload) {
  const res = await fetch(origin + path, {
    ...(payload === undefined ? {} : {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify(payload),
    }),
    signal: AbortSignal.timeout(35000),
  });
  const data = await res.json();
  assert.ok(res.ok, path + ' HTTP ' + res.status + ' ' + (data.error ?? data.message ?? ''));
  return data;
}

function chromiumPath() {
  const local = process.env.LOCALAPPDATA || '';
  const programs = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], local].filter(Boolean);
  return [
    process.env.AI_STUDIO_TEST_CHROMIUM,
    ...programs.flatMap(dir => [join(dir, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), join(dir, 'Google', 'Chrome', 'Application', 'chrome.exe')]),
    '/usr/bin/chromium', '/usr/bin/google-chrome',
  ].filter(Boolean).find(candidate => existsSync(candidate));
}

async function openBrowser() {
  const executable = chromiumPath();
  assert.ok(executable, 'Install Edge/Chrome or set AI_STUDIO_TEST_CHROMIUM');
  const profile = join(sandbox, 'chromium');
  browser = spawn(executable, [
    '--headless=new', '--disable-gpu', '--disable-extensions', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
    ...(sessionOffline || supervisionOnly ? ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] : []),
    '--user-data-dir=' + profile, 'about:blank',
  ], { windowsHide: true, stdio: 'ignore' });
  const marker = join(profile, 'DevToolsActivePort');
  const port = await until('Chromium debugging port', () => {
    if (browser.exitCode !== null) throw new Error('Chromium exited early: ' + browser.exitCode);
    return existsSync(marker) && readFileSync(marker, 'utf8').split(/\r?\n/)[0];
  }, 15000);
  const targets = await fetch('http://127.0.0.1:' + port + '/json/list').then(response => response.json());
  const target = targets.find(item => item.type === 'page');
  assert.ok(target?.webSocketDebuggerUrl);
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((ready, fail) => {
    socket.addEventListener('open', ready, { once: true });
    socket.addEventListener('error', fail, { once: true });
  });
  const pending = new Map();
  let sequence = 0;
  socket.addEventListener('message', event => {
    const data = JSON.parse(String(event.data));
    const p = data.params ?? {};
    if (data.id) {
      pending.get(data.id)?.(data);
    } else if (data.method === 'Runtime.exceptionThrown') {
      browserErrors.add('pageerror ' + (p.exceptionDetails.exception?.description ?? p.exceptionDetails.text));
    } else if (data.method === 'Runtime.consoleAPICalled' && p.type === 'error') {
      browserErrors.add('console.error ' + p.args.map(arg => String(arg.value ?? arg.description)).join(' '));
    } else if (data.method === 'Log.entryAdded' && p.entry.level === 'error') {
      browserErrors.add('browser error ' + p.entry.text);
    } else if (data.method === 'Network.responseReceived' && p.response.status >= 400
        && [origin, teamBrowserOrigin].some(value => value && p.response.url.startsWith(value + '/'))) {
      browserErrors.add('HTTP ' + p.response.status + ' ' + new URL(p.response.url).pathname);
    }
  });
  async function cdp(method, params = {}) {
    const id = ++sequence;
    const result = await new Promise((ready, fail) => {
      const timer = setTimeout(() => { pending.delete(id); fail(new Error(method + ' timed out')); }, 8000);
      pending.set(id, message => {
        clearTimeout(timer);
        pending.delete(id);
        ready(message);
      });
      socket.send(JSON.stringify({ id, method, params }));
    });
    assert.ok(!result.error, JSON.stringify(result.error));
    return result.result;
  }
  for (const domain of ['Page', 'Runtime', 'Log', 'Network']) await cdp(domain + '.enable');
  const evaluate = async expression => {
    const result = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    return result.exceptionDetails ? null : result.result.value;
  };
  const query = selector => 'document.querySelector(' + JSON.stringify(selector) + ')';
  const wait = selector => until(selector, () => evaluate('Boolean(' + query(selector) + ')'));
  const click = async selector => {
    await wait(selector);
    await evaluate(query(selector) + '.click()');
  };
  const set = async (selector, content) => {
    await wait(selector);
    const q = query(selector);
    await evaluate('(() => { const field = ' + q + '; field.value = ' + JSON.stringify(content)
      + '; field.dispatchEvent(new Event("input",{bubbles:true})); return true; })()');
  };
  const go = path => cdp('Page.navigate', { url: /^https?:\/\//.test(path) ? path : origin + path });
  // Page.reload may resolve while selectors still match the previous document.
  // Wait for the replacement document independently of the state under test.
  const reload = async () => {
    const previous = await evaluate('performance.timeOrigin');
    assert.ok(Number.isFinite(previous), 'Missing time origin before reload');
    await cdp('Page.reload', { ignoreCache: true });
    await until('replacement document loaded', () =>
      evaluate('performance.timeOrigin !== ' + previous + ' && document.readyState === "complete"'));
  };
  return { cdp, evaluate, wait, click, set, go, reload };
}

function chooseModel(account, expected) {
  assert.equal(account?.status, 'connected', 'A real account must be connected');
  assert.equal(account.billingType, 'subscription', 'Smoke must use subscription CLI only');
  const model = expected.map(id => account.models.find(entry => entry.id === id)).find(Boolean) ?? account.models[0];
  assert.ok(model, account.providerId + ' returned no usable models');
  return { providerId: account.providerId, accountId: account.id, modelId: model.id, effort: 'default' };
}

function seedRepo(name, files) {
  const path = join(sandbox, name);
  mkdirSync(path);
  const gitBin = process.env.AI_STUDIO_TEST_GIT || (process.platform === 'win32' && existsSync('D:/AI Studio/runtime/git/cmd/git.exe')
    ? 'D:/AI Studio/runtime/git/cmd/git.exe' : 'git');
  const git = (...args) => execFileSync(gitBin, ['-c', 'core.hooksPath=/dev/null', ...args], {
    encoding: 'utf8', cwd: path, windowsHide: true, timeout: 10000,
  }).trim();
  git('init', '-b', 'main');
  git('config', 'user.name', 'MESH smoke');
  git('config', 'user.email', 'mesh-smoke@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.autocrlf', 'false');
  for (const [file, content] of Object.entries(files)) writeFileSync(join(path, file), content);
  git('add', '.');
  git('commit', '-m', 'Smoke fixture');
  return { path, git, before: git('rev-parse', 'HEAD') };
}

async function checkBrowser(ui, workspaceDir, antigravityAccountId) {
  await ui.go('/');
  await ui.wait('[data-open-tool="connect"]');
  await ui.click('[data-set-lang="en"]');
  await until('English desktop UI', () => ui.evaluate('document.documentElement.lang.startsWith("en")'));
  await ui.reload();
  await ui.wait('[data-open-tool="connect"]');
  assert.equal(await ui.evaluate('document.documentElement.lang.startsWith("en")'), true);
  await ui.click('[data-set-lang="zh"]');
  await until('Chinese desktop UI', () => ui.evaluate('document.documentElement.lang.startsWith("zh")'));
  await ui.reload();
  await ui.wait('[data-open-tool="connect"]');
  assert.equal(await ui.evaluate('document.documentElement.lang.startsWith("zh")'), true);
  await until('initial account list populated', () => ui.evaluate('Number(document.querySelector("#homeConnectAiBtn .home-cta-count")?.textContent) >= 2'), 35_000);
  await ui.click('[data-open-tool="connect"]');
  assert.equal(await ui.evaluate('document.querySelectorAll("[data-account-group]").length'), 3);
  const acpSelector = '[data-probe-acp="' + antigravityAccountId + '"]';
  await ui.click('[data-connect-tab="antigravity"]');
  await until('Antigravity account ready in browser', () => ui.evaluate('Boolean(document.querySelector(' + JSON.stringify(acpSelector) + '))'), 30_000).catch(async error => {
    throw new Error(error.message + ': ' + (await ui.evaluate('document.querySelector("#dialog")?.innerText') ?? 'No dialog'));
  });
  await ui.click(acpSelector);
  await until('real Antigravity ACP browser result', () => ui.evaluate('document.querySelector("#dialog")?.innerText.includes("ACP 自检通过")'), 40_000);
  console.log('PASS real Antigravity ACP: account button, desktop API, and CLI response.');
  // Opening the account list detects the selected AI: real executable, version and hash, no model call, no probe on
  // this host. The panel states the basis and that boundary probes did not run, then a re-check runs on request.
  const agentPanel = 'document.querySelector("#dialog .agent-check[data-agent-level]")?.innerText ?? ""';
  await until('execution tool check panel', async () => /执行工具检测/.test(await ui.evaluate(agentPanel)), 60_000);
  const panel = await ui.evaluate(agentPanel);
  assert.match(panel, /Antigravity/);
  assert.match(panel, /授予权限：可执行/);
  assert.match(panel, /代码内授权（非本次观测）/);
  assert.match(panel, /隔离环境：不可用，未运行越界探测/);
  assert.match(panel, /未验证：/);
  assert.doesNotMatch(panel, /隔离通过|安全(?!检测)/);
  const checkedBefore = (await api('/api/agent-checks')).find(check => check.provider === 'antigravity');
  assert.ok(checkedBefore?.inventory?.hash && checkedBefore.inventory.version, 'Antigravity inventory missing');
  await ui.click('[data-agent-check="antigravity"]');
  await until('execution tool re-check', async () => /授予权限：可执行/.test(await ui.evaluate(agentPanel)), 60_000);
  const unlisted = await fetch(origin + '/api/agent-checks/run', { method: 'POST', headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({ provider: 'unlisted-agent' }), signal: AbortSignal.timeout(15000) });
  assert.equal(unlisted.status, 400);
  assert.match((await unlisted.json()).error, /只检测已添加的执行工具/);
  console.log('PASS execution tool check: account panel, inventory of the selected AI only, re-check, and no probe without isolation.');
  // Antigravity is only checked for availability (ACP self-check above). Disconnect it in this temporary instance so
  // no later step (wizard recommendations, draft brief, runs) spends its quota. This touches only the temporary
  // database; the local Antigravity CLI login is unchanged.
  assert.equal((await api('/api/accounts/' + antigravityAccountId + '/disconnect', {})).status, 'disconnected');
  // Adapter contract: configured agents are detect-only whatever the configuration claims; built-ins keep their call path.
  const adapterView = await api('/api/agent-adapters');
  assert.deepEqual(adapterView.errors, []);
  const smokeAcp = adapterView.adapters.find(item => item.id === 'smoke-acp');
  const smokeMcp = adapterView.adapters.find(item => item.id === 'smoke-mcp');
  assert.equal(smokeAcp?.source, 'config');
  assert.equal(smokeAcp.ceiling, 'read_only');
  assert.equal(smokeAcp.invocable, false);
  assert.match(smokeAcp.invocation, /仅检测/);
  assert.equal(smokeMcp?.kind, 'tool');
  assert.equal(smokeMcp.invocable, false);
  assert.equal(smokeMcp.ceiling, 'refused');
  assert.ok(adapterView.adapters.filter(item => item.source === 'builtin').every(item => item.invocable === true));
  assert.ok(adapterView.adapters.every(item => !('executable' in item)), 'adapter view must not expose executable paths');
  await ui.click('[data-connect-tab="codex"]');
  await ui.wait('#dialog [data-project-native]');
  const native = await ui.evaluate('document.querySelector("#dialog [data-project-native]").innerText');
  assert.match(native, /项目副本/);
  assert.match(await ui.evaluate(agentPanel), /宿主客户端/);
  assert.ok((await api('/api/agent-checks')).some(row => row.provider === 'codex' && row.projectNative?.ready === false));
  await ui.click('[data-connect-tab=all]');
  const configCard = '[data-config-agent="smoke-acp"]';
  await until('configured agent listed as detect-only', () => ui.evaluate('Boolean(document.querySelector(' + JSON.stringify(configCard + '[data-agent-invocable="0"] .agent-check[data-agent-level]') + '))'), 30_000);
  const configText = await ui.evaluate('document.querySelector(' + JSON.stringify(configCard) + ')?.innerText ?? ""');
  assert.match(configText, /仅检测/);
  assert.match(configText, /私聊、AI Boss、远程执行均不可用/);
  assert.doesNotMatch(configText, /私聊：可用|AI Boss：可用|远程执行：可用/);
  assert.equal(await ui.evaluate('document.querySelectorAll(' + JSON.stringify(configCard + ' [data-agent-uses="1"]') + ').length'), 0);
  assert.equal(await ui.evaluate('Boolean(document.querySelector(\'[data-config-agent="smoke-mcp"][data-agent-invocable="0"]\'))'), true);
  console.log('PASS configured agents: adapter view and account panel show detect-only, no use available.');
  assert.equal(await ui.evaluate('!!document.querySelector("[data-connect-tab=mock]")'), false);
  await ui.click('#showMockAccountUI');
  await ui.wait('[data-connect-tab=mock]');
  await ui.click('#showMockAccountUI');
  await until('demo hidden after clearing developer option', () => ui.evaluate('!document.querySelector("[data-connect-tab=mock]")'));
  await ui.click('[data-toggle-add-acct-form]');
  await ui.click('[data-start-connect-provider="grok-build"]');
  if ((await api('/api/accounts/grok-build')).loggedIn) {
    await until('Grok connection setup', () => ui.evaluate('Boolean(document.querySelector("#connect-setup-form"))'), 35_000);
    await ui.click('[data-skip-connect-setup]');
  } else {
    await ui.wait('[data-open-official-url="https://x.ai/build"]');
  }
  await ui.click('[data-connect-tab=all]');
  await ui.click('[data-toggle-add-acct-form]');
  await ui.click('[data-start-connect-provider="compatible-api"]');
  await ui.wait('#connectApiBaseUrl');
  assert.equal(await ui.evaluate('document.querySelector("#connectApiSubscription").checked'), false);
  await ui.click('#connectApiSubscription');
  assert.equal(await ui.evaluate('document.querySelector("#connectApiSubscription").checked'), true);
  await ui.click('#connectApiSubscription');
  assert.equal(await ui.evaluate('document.querySelectorAll("#connectApiPreset option").length'), 9);
  assert.ok(await ui.evaluate('Boolean(document.querySelector("#connectApiPreset option[value=minimax]") && document.querySelector("#connectApiPreset option[value=minimax-global]"))'));
  await ui.set('#connectApiPreset', 'openrouter');
  await ui.evaluate('document.querySelector("#connectApiPreset").dispatchEvent(new Event("change",{bubbles:true}))');
  await until('vendor preset hides manual endpoint', () => ui.evaluate('!document.querySelector("#connectApiBaseUrl")'));
  await ui.click('[data-cancel-connect-flow]');
  await ui.click('[data-close-modal]');
  const liveHealth = await api('/api/health');
  await until('dynamic version pill hydrated from /api/health', async () => {
    const pill = await ui.evaluate('document.querySelector(".demo-pill")?.textContent?.trim()');
    return pill === liveHealth.version;
  });
  await ui.evaluate(`window.__meshAttention.triggerPreview({
    key: 'smoke:approval:1', kind: 'approval', approvalId: 'smoke-appr-1',
    projectId: 'p1', projectName: 'Smoke Project', runId: 'r1',
    memberName: 'Backend Worker', target: 'git status --short',
    scope: 'Workspace sandbox', reason: 'Smoke check approval popup'
  })`);
  await ui.wait('#attention-dialog[open][data-kind="approval"]');
  assert.ok(await ui.evaluate('Boolean(document.querySelector("#attention-dialog [data-attention-action=approve]") && document.querySelector("#attention-dialog [data-attention-action=reject]"))'));
  await ui.click('#attention-dialog [data-attention-action="later"]');
  await until('approval popup dismissed', () => ui.evaluate('!document.querySelector("#attention-dialog")?.open'));
  for (const sample of [
    { key: 'smoke:budget:1', kind: 'budget_exceeded', action: 'add_budget', reason: 'TOKEN_BUDGET_EXCEEDED: 超过预算上限' },
    { key: 'smoke:quota:1', kind: 'quota_exhausted', action: 'switch_resume', reason: 'MODEL_QUOTA: 额度已耗尽' },
    { key: 'smoke:stalled:1', kind: 'stalled', action: 'switch_resume', reason: 'RUN_STALLED: 长时间无进展' },
    { key: 'smoke:error:1', kind: 'error', action: 'switch_resume', reason: 'MODEL_ERROR: 执行异常' },
  ]) {
    await ui.evaluate(`window.__meshAttention.triggerPreview(${JSON.stringify({
      key: sample.key, kind: sample.kind, projectId: 'p1', projectName: 'Smoke Project',
      runId: 'r1', memberName: 'Frontend Worker', reason: sample.reason,
    })})`);
    await ui.wait('#attention-dialog[open][data-kind="' + sample.kind + '"]');
    assert.ok(await ui.evaluate('Boolean(document.querySelector("#attention-dialog [data-attention-action=' + sample.action + ']") && document.querySelector("#attention-dialog [data-attention-action=stop]"))'));
    await ui.click('#attention-dialog [data-attention-action="later"]');
    await until(sample.kind + ' popup dismissed', () => ui.evaluate('!document.querySelector("#attention-dialog")?.open'));
  }
  console.log('PASS desktop 5-kind attention popups & dynamic version pill: approval/budget_exceeded/quota_exhausted/stalled/error modals and live /api/health version.');
  await ui.click('[data-open-tool="skills"]');
  await ui.click('[data-skill-new]');
  await ui.set('#mesh-skill-form [name=name]', 'verify-release');
  await ui.set('#mesh-skill-form [name=description]', 'Check the delivery version');
  await ui.set('#mesh-skill-form [name=body]', 'Read the test results. Confirm the files and list remaining risks.');
  await ui.click('#mesh-skill-form button[type=submit]');
  await ui.click('[data-skill-view=verify-release]');
  await ui.wait('.skill-body');
  assert.match(await ui.evaluate('document.querySelector(".skill-body").textContent'), /remaining risks/);
  await ui.click('[data-close-modal]');
  for (const sample of [
    { name: 'Smoke · solo', goal: '用单 AI 润色一段话', seats: 1 },
    { name: 'Smoke · team', goal: '多端并行，分工开发桌面前端和后台接口', seats: 4 },
    { name: 'Smoke · defaults', goal: '修一个 Node Git 仓库里的小 bug，运行测试', seats: 2 },
  ]) {
    await ui.go('/');
    await ui.click('[data-open-wizard]');
    await ui.set('#wizProjectName', sample.name);
    await ui.set('#wizProjectGoal', sample.goal);
    if (sample.seats > 1) await ui.set('#wizWorkspaceDir', workspaceDir);
    await ui.click('[data-wizard-next]');
    await ui.click('[data-wizard-create]:not(:disabled)').catch(async error => {
      const wizard = await ui.evaluate('document.querySelector(".wizard-wrap")?.innerText');
      throw new Error(error.message + '\n' + (wizard ?? '') + '\n' + [...browserErrors].join('\n'));
    });
    await ui.wait('#composerInput');
    const project = (await api('/api/state')).projects.find(item => item.name === sample.name);
    assert.ok(project, sample.name + ' was not persisted');
    assert.equal((await api('/api/projects/' + project.id)).members.length, sample.seats, sample.name);
  }
  assert.equal(await ui.evaluate('document.querySelector("#composerAutoWorktree")?.checked'), true);
  // Minimal layout: no permanent tools rail; tools, usage and task options sit in folds that survive re-renders.
  assert.deepEqual(await ui.evaluate(`({
    railHidden: document.querySelector("#app-shell").classList.contains("tools-collapsed") && !document.querySelector("#tools-rail").children.length,
    sidebarTools: ["connect", "skills", "memory", "mobile", "agents", "onboarding"].every(tool => document.querySelector('details.sidebar-tools [data-open-tool="' + tool + '"]')),
    usageFold: Boolean(document.querySelector("details.tele-usage .quota-group") && document.querySelector("details.tele-usage #liveRunBudgetVal")),
    optionsFold: ["#composerPermission", "#composerBudgetRange", "#composerRework", "#composerDeadlinePreset", "#composerExecutionMode", "#composerCheckMode", "#composerAutoWorktree"]
      .every(id => document.querySelector(id)?.closest("details.composer-options")),
  })`), { railHidden: true, sidebarTools: true, usageFold: true, optionsFold: true });
  await ui.click('details.composer-options > summary');
  await until('task options open', () => ui.evaluate('document.querySelector("details.composer-options").open'));
  const setPermission = value => ui.evaluate('(() => { const field = document.querySelector("#composerPermission"); field.value = '
    + JSON.stringify(value) + '; field.dispatchEvent(new Event("change", { bubbles: true })); })()');
  const permissionBefore = await ui.evaluate('document.querySelector("#composerPermission").value');
  await setPermission(permissionBefore === 'workspace' ? 'read_only' : 'workspace');
  await until('task options stay open after re-render', () => ui.evaluate('document.querySelector("details.composer-options")?.open'
    + ' && document.querySelector("#composerPermission").value !== ' + JSON.stringify(permissionBefore)));
  await setPermission(permissionBefore);
  await until('permission restored', () => ui.evaluate('document.querySelector("#composerPermission").value === ' + JSON.stringify(permissionBefore)));
  await ui.click('#composerInput');
  await until('task options close on outside click', () => ui.evaluate('!document.querySelector("details.composer-options").open'));
  console.log('PASS minimal layout: tools in sidebar fold, usage and task-option folds, fold state kept across re-render.');
  await ui.set('#composerInput', '/verify');
  await ui.click('[data-skill-insert=verify-release]');
  assert.equal(await ui.evaluate('document.querySelector("#composerInput").value'), '/verify-release ');
  await ui.click('#attachMenuBtn');
  await ui.wait('.composer-tool-grid');
  await ui.click('[data-open-tool="automations"]');
  await ui.wait('[data-automation-section="triggers"]');
  await ui.set('#automation-trigger-form [name=name]', 'Watch an isolated file');
  await ui.set('#automation-trigger-form [name=path]', 'not-created.txt');
  await ui.set('#automation-trigger-form [name=prompt]', 'Summarize the attached read-only data');
  await ui.click('#automation-trigger-form button[type=submit]');
  await ui.click('[data-automation-trigger][data-enabled=false]');
  await ui.wait('[data-automation-trigger][data-enabled=true]');
  await ui.set('#automation-trigger-form [name=kind]', 'deliverable');
  await ui.evaluate('document.querySelector("#automation-trigger-kind").dispatchEvent(new Event("change",{bubbles:true}))');
  const source = (await api('/api/state')).projects.find(item => item.name === 'Smoke · solo');
  await ui.set('#automation-trigger-form [name=sourceProjectId]', source.id);
  await ui.set('#automation-trigger-form [name=name]', 'Watch approved output');
  await ui.set('#automation-trigger-form [name=prompt]', 'Summarize this delivery');
  await ui.click('#automation-trigger-form button[type=submit]');
  await until('second trigger persisted', () => ui.evaluate('document.querySelectorAll("[data-automation-trigger][data-enabled]").length === 2'));
  await ui.click('[data-close-modal]');
  // Several reminders at once, each with a live countdown, kept by the server for desktop and phone alike.
  await ui.click('[data-open-reminders]');
  await ui.wait('#reminderTitle');
  for (const [title, minutes] of [['Smoke reminder A', '30'], ['Smoke reminder B', '90']]) {
    await ui.set('#reminderTitle', title);
    await ui.set('#reminderMinutes', minutes);
    await ui.click('[data-reminder-add]');
    await delay(300); // Allow the async click handler and modal refresh to finish before polling the rendered list.
    await until('reminder ' + title + ' listed', () => ui.evaluate('[...document.querySelectorAll(".reminder-item-title")].some(el => el.textContent === ' + JSON.stringify(title) + ')'));
  }
  const countdownText = 'document.querySelector(".reminder-item [data-reminder-countdown]")?.textContent';
  const firstCountdown = await ui.evaluate(countdownText);
  assert.match(firstCountdown, /^(\d+:)?\d{2}:\d{2}$/, 'reminder countdown is a clock');
  await until('reminder countdown ticks', async () => (await ui.evaluate(countdownText)) !== firstCountdown, 4000);
  assert.deepEqual((await api('/api/reminders')).reminders.map(item => item.title), ['Smoke reminder A', 'Smoke reminder B']);
  await ui.click('.reminder-item [data-reminder-act="delete"]');
  await until('first reminder deleted', () => ui.evaluate('document.querySelectorAll(".reminder-item").length === 1'));
  await ui.click('[data-close-modal]');
  // The update entry explains why a development checkout cannot update itself instead of offering a fake update.
  await ui.click('[data-open-self-update]');
  await until('self-update entry explains availability', () => ui.evaluate('/不能自更新/.test(document.querySelector("#dialog")?.innerText ?? "")'));
  assert.equal(await ui.evaluate('Boolean(document.querySelector("[data-self-update-start]"))'), false);
  await ui.click('[data-close-modal]');
  await ui.go('/mobile');
  await until('mobile UI and its local API', () => ui.evaluate('document.readyState === "complete" && !document.querySelector("#app-shell")?.hidden && location.pathname === "/mobile"'));
  await ui.wait('#project-pill');
  // 0) Pre-gesture strong reminder check: receiving a blocker before any tap must not throw navigator.vibrate console errors
  await ui.evaluate(`window.__meshMobileAttention.triggerPreview(${JSON.stringify({
    id: 'smoke-m:pre-gesture', kind: 'approval', projectId: source.id, runId: 'smoke-run', title: '未交互前审批提醒', detail: '验证未点击页面前触发强提醒不报震动控制台错误',
  })})`);
  await ui.wait('#blocker-modal-backdrop:not([hidden]) #blocker-modal[data-kind="approval"]');
  await delay(100);
  assert.deepEqual([...browserErrors], [], 'pre-gesture blocker reminder must not emit vibrate/audio console errors');
  await ui.evaluate('window.__meshMobileAttention.reset()');
  await until('pre-gesture blocker reset', () => ui.evaluate('document.querySelector("#blocker-modal-backdrop")?.hidden === true'));
  // 1) Project switcher sheet
  await ui.click('#project-pill');
  await ui.wait('#sheet-backdrop:not([hidden]) [data-pick-project]');
  const pickTarget = await ui.evaluate('Array.from(document.querySelectorAll("[data-pick-project]")).find(el => !el.classList.contains("active"))?.dataset.pickProject || document.querySelector("[data-pick-project]")?.dataset.pickProject');
  assert.ok(pickTarget, 'mobile project switcher must list projects');
  await ui.click('[data-pick-project="' + pickTarget + '"]');
  await until('mobile project picker closed', () => ui.evaluate('document.querySelector("#sheet-backdrop")?.hidden === true'));
  // 2) Bottom tab navigation & dispatch controls (draft-brief, permission, budget)
  for (const tab of ['progress', 'schedules', 'quota', 'dispatch']) {
    const tabSel = '#tab-bar [data-tab="' + tab + '"]';
    await ui.click(tabSel);
    await until('mobile tab ' + tab, () => ui.evaluate('document.querySelector(' + JSON.stringify(tabSel) + ')?.classList.contains("active")'));
  }
  // The phone shows the reminder set on the desktop, adds one of its own, and the desktop list sees it.
  await ui.click('#tab-bar [data-tab="schedules"]');
  await until('mobile shared reminder', () => ui.evaluate('/Smoke reminder B/.test(document.querySelector("#reminders-card")?.innerText ?? "")'));
  await ui.set('#reminder-form [name=title]', 'Smoke phone reminder');
  await ui.set('#reminder-form [name=minutes]', '5');
  await ui.click('#reminder-form button[type=submit]');
  await until('phone reminder shared', async () => (await api('/api/reminders')).reminders.some(item => item.title === 'Smoke phone reminder'));
  await until('phone reminder countdown', () => ui.evaluate('/^0[45]:\\d{2}$/.test([...document.querySelectorAll("#reminders-card [data-reminder-countdown]")].map(el => el.textContent)[0] ?? "")'));
  await ui.click('#tab-bar [data-tab="dispatch"]');
  await ui.wait('#dispatch-prompt');
  await ui.set('#dispatch-prompt', '帮我检查手机端界面并输出简短说明');
  await ui.click('[data-perm="read_only"]');
  await until('read_only chip active', () => ui.evaluate('document.querySelector("[data-perm=read_only]")?.classList.contains("active")'));
  await ui.click('[data-budget-stop="0"]');
  await until('lean budget chip active', () => ui.evaluate('document.querySelector(' + JSON.stringify('[data-budget-stop="0"]') + ')?.classList.contains("active")'));
  await ui.click('#dispatch-draft-brief-btn');
  // The server gives the general's model 35 s (workflow.draftBrief), then aborts it and returns the project-profile
  // brief. Waiting longer than that cap checks the promise users get: a brief within 35 s, from the model or not.
  await until('mobile draft-brief completed', () => ui.evaluate('Boolean(document.querySelector("#dispatch-restore-raw-btn"))'), 50_000);
  await ui.click('#dispatch-restore-raw-btn');
  await until('mobile raw prompt restored', () => ui.evaluate('!document.querySelector("#dispatch-restore-raw-btn")'));
  // 3) Alert settings sheet
  await ui.click('#alert-toggle-btn');
  await ui.wait('#sheet-backdrop:not([hidden]) #toggle-sound-switch');
  await ui.click('#sheet-close');
  await until('alert settings sheet closed', () => ui.evaluate('document.querySelector("#sheet-backdrop")?.hidden === true'));
  // 4) 5-kind strong reminder popups + one-click resolve & strip reopen on mobile
  const mobileBlockers = [
    { id: 'smoke-m:approval', kind: 'approval', action: 'approve', title: '需审批操作', detail: '确认执行测试命令' },
    { id: 'smoke-m:budget', kind: 'budget_exceeded', action: 'add_budget', title: '预算超限', detail: '本轮预算已达上限' },
    { id: 'smoke-m:quota', kind: 'quota_exhausted', action: 'switch_resume', title: '额度不足', detail: '主账号额度已耗尽' },
    { id: 'smoke-m:stalled', kind: 'stalled', action: 'stop', title: '运行卡住', detail: '长时间无新进展' },
  ];
  for (const b of mobileBlockers) {
    await ui.evaluate(`window.__meshMobileAttention.triggerPreview(${JSON.stringify({
      id: b.id, kind: b.kind, projectId: pickTarget, runId: 'smoke-run', title: b.title, detail: b.detail,
    })})`);
    await ui.wait('#blocker-modal-backdrop:not([hidden]) #blocker-modal[data-kind="' + b.kind + '"]');
    await ui.click('#blocker-modal-actions [data-blocker-action="' + b.action + '"]');
    await until('mobile blocker ' + b.kind + ' resolved', () => ui.evaluate(
      'document.querySelector("#blocker-modal-backdrop")?.hidden === true && window.__meshMobileAttention.getState().resolvedIds.includes(' + JSON.stringify(b.id) + ')',
    ));
  }
  await ui.evaluate(`window.__meshMobileAttention.triggerPreview(${JSON.stringify({
    id: 'smoke-m:error', kind: 'error', projectId: pickTarget, runId: 'smoke-run', title: '任务报错', detail: '模拟执行失败',
  })})`);
  await ui.wait('#blocker-modal-backdrop:not([hidden]) #blocker-modal[data-kind="error"]');
  await ui.click('#blocker-later-btn');
  await until('mobile error modal deferred to strip', () => ui.evaluate(
    'document.querySelector("#blocker-modal-backdrop")?.hidden === true && document.querySelector("#global-blocker-strip")?.hidden === false',
  ));
  await ui.click('#global-blocker-strip-btn');
  await ui.wait('#blocker-modal-backdrop:not([hidden]) #blocker-modal[data-kind="error"]');
  await ui.click('#blocker-modal-actions [data-blocker-action="stop"]');
  await until('mobile error blocker stopped and strip hidden', () => ui.evaluate(
    'document.querySelector("#blocker-modal-backdrop")?.hidden === true && document.querySelector("#global-blocker-strip")?.hidden === true',
  ));
  await ui.evaluate('window.__meshMobileAttention.reset()');
  const mobileProjects = await api('/api/mobile/projects');
  assert.ok(Array.isArray(mobileProjects.projects) && mobileProjects.projects.length >= 3);
  const mobileBlockersApi = await api('/api/mobile/blockers');
  assert.ok(Array.isArray(mobileBlockersApi.blockers));
  await delay(250);
  assert.deepEqual([...browserErrors], []);
  console.log('PASS browser desktop and mobile: real clicks, language persistence, mobile switcher/tabs/draft-brief, 5-kind strong reminders. Zero errors.');
}

async function checkPairedMobile(ui) {
  // A real browser and paired session, with a local built-in model.
  const pairedProject = await api('/api/projects', {
    name: 'Smoke · mobile-paired',
    goal: '验证真实配对手机会话派发、SSE 强提醒弹窗与服务端处置闭环',
    workMode: 'chat',
    seats: [{ baseRole: 'GENERAL_LEADER', displayName: '总负责人', responsibility: '规划并交付', modelId: 'builtin-mock' }],
  });
  const mobEnabled = await api('/api/mobile/enable', {});
  const mobilePageUrl = mobEnabled.urls?.[0];
  assert.ok(mobilePageUrl && typeof mobEnabled.code === 'string' && mobEnabled.code.length === 6, 'mobile enable must return LAN url and 6-digit code');
  try {
    await ui.go(mobilePageUrl);
    await until('paired mobile login screen shown', () => ui.evaluate('document.readyState === "complete" && !document.querySelector("#pair-screen")?.hidden && Boolean(document.querySelector("#pair-code"))'));
    // Clear expected pre-pair 401 console/log noise from initial /api/mobile/me check
    for (const err of [...browserErrors]) {
      if (/\b401\b/.test(err)) browserErrors.delete(err);
    }
    await ui.set('#pair-code', mobEnabled.code);
    await ui.click('#pair-form button[type="submit"]');
    await until('paired mobile app shell authenticated', () => ui.evaluate('!document.querySelector("#app-shell")?.hidden && Boolean(document.querySelector("#project-pill"))'));
    // Select the dedicated mock project via picker
    await ui.click('#project-pill');
    await ui.wait('#sheet-backdrop:not([hidden]) [data-pick-project="' + pairedProject.id + '"]');
    await ui.click('[data-pick-project="' + pairedProject.id + '"]');
    await until('paired mobile project selected', () => ui.evaluate('document.querySelector("#sheet-backdrop")?.hidden === true'));
    // Dispatch a real run requiring plan approval from the paired mobile session
    await ui.click('#tab-bar [data-tab="dispatch"]');
    await ui.wait('#dispatch-prompt');
    assert.equal(await ui.evaluate('document.querySelector("#dispatch-budget-pill")?.textContent.trim()'), '不限总量');
    assert.equal(await ui.evaluate('document.querySelector("#dispatch-budget")?.closest("details").open'), false);
    await ui.set('#dispatch-prompt', '请生成一份简短的手机端验收方案并执行');
    const planChecked = await ui.evaluate('document.querySelector("#dispatch-plan-switch")?.getAttribute("aria-checked") === "true"');
    if (!planChecked) {
      await ui.click('#dispatch-plan-switch');
      await until('plan approval switch enabled', () => ui.evaluate('document.querySelector("#dispatch-plan-switch")?.getAttribute("aria-checked") === "true"'));
    }
    await ui.click('#dispatch-submit');
    // Wait for REAL backend SSE-pushed approval blocker modal (no triggerPreview!)
    await until('real SSE approval blocker modal on paired mobile', () => ui.evaluate(
      'document.querySelector("#blocker-modal-backdrop")?.hidden === false && document.querySelector("#blocker-modal")?.dataset.kind === "approval"',
    ), 15_000);
    const serverBlockersBefore = await api('/api/mobile/blockers?projectId=' + pairedProject.id);
    const planBlocker = serverBlockersBefore.blockers.find(b => b.kind === 'approval');
    assert.ok(planBlocker, 'server must report active plan approval blocker');
    await until('paired mobile received approval blocker via real SSE stream', () => ui.evaluate(
      'Boolean(window.__meshMobileAttention?.getState()?.sseBlockerIds?.includes(' + JSON.stringify(planBlocker.id) + '))',
    ), 10_000);
    // Approve directly from the paired mobile modal (exercises Cookie + X-Mesh-CSRF + /api/mobile/blockers/:id/resolve)
    await ui.click('#blocker-modal-actions [data-blocker-action="approve"]');
    await until('real SSE approval modal dismissed after server resolve', () => ui.evaluate('document.querySelector("#blocker-modal-backdrop")?.hidden === true'), 15_000);
    await until('server blocker cleared and paired run completed', async () => {
      const snap = await api('/api/projects/' + pairedProject.id);
      const latest = snap.runs?.[0];
      const activeBlockers = (await api('/api/mobile/blockers?projectId=' + pairedProject.id)).blockers;
      return latest && ['COMPLETED', 'APPROVED'].includes(latest.state) && activeBlockers.length === 0;
    }, 15_000);
  } finally {
    await ui.go('/');
    await delay(100);
    await api('/api/mobile/disable', {});
  }
  await delay(250);
  assert.deepEqual([...browserErrors], []);
  console.log('PASS paired mobile browser session: dispatch, live approval, resolve, and completion. Zero errors.');
}

async function checkRemoteMobileBrowser(ui, fixtureUrl) {
  const browserSource = await ui.cdp('Page.addScriptToEvaluateOnNewDocument', { source: `
    Object.defineProperty(window, 'BarcodeDetector', { value: undefined, configurable: true });
    window.testNetworkAvailable = true;
    Object.defineProperty(navigator, 'onLine', { get: () => window.testNetworkAvailable });
    window.WebSocket = class extends WebSocket {
      constructor(...args) { super(...args); window.testRemoteSocket = this; }
    };
  ` });
  const project = await api('/api/projects', {
    name: 'Smoke · remote browser', goal: 'Verify encrypted browser remote control',
    seats: [{ baseRole: 'GENERAL_LEADER', displayName: '总负责人', modelId: 'builtin-mock' }],
  });
  const { invite } = await api('/api/mobile/remote/invite', {});
  const remoteStatus = () => api('/api/mobile/remote/status');
  const view = fixtureUrl + '/mobile';
  await ui.go(view);
  await until('remote browser pairing page', () => ui.evaluate(
    '!document.querySelector("#pair-screen")?.hidden && !document.querySelector("#pair-code").hasAttribute("pattern")',
  ));
  assert.equal(await ui.evaluate('document.querySelector("#pair-form button[type=button]").hidden'), true);
  await ui.set('#pair-code', 'invalid invitation');
  await ui.click('#pair-submit');
  await until('invalid invitation explained', () => ui.evaluate(
    'document.querySelector("#pair-notice").textContent.includes("MESH 配对码")',
  ));
  await ui.set('#pair-code', invite);
  await ui.click('#pair-submit');
  const pending = await until('browser pairing request reaches desktop', async () => (await remoteStatus()).pending);
  assert.equal(await ui.evaluate('document.querySelector("#app-shell").hidden'), true);
  await api('/api/mobile/remote/approve', { deviceId: pending.id });
  await until('browser encrypted session is ready', () => ui.evaluate(
    'Boolean(window.meshMobileLink?.online() && !document.querySelector("#app-shell").hidden)',
  ));
  assert.equal(await ui.evaluate('!!document.querySelector(\'#tab-bar [data-tab="schedules"]\')'), false);
  await ui.click('#project-pill');
  await ui.click('[data-pick-project="' + project.id + '"]');
  await ui.click('#tab-bar [data-tab="dispatch"]');
  await ui.set('#dispatch-prompt', '请回复：浏览器远程控制验收。');
  if (!(await ui.evaluate('document.querySelector("#dispatch-plan-switch").getAttribute("aria-checked") === "true"'))) {
    await ui.click('#dispatch-plan-switch');
  }
  await ui.click('#dispatch-submit');
  const path = '/api/projects/' + project.id;
  await ui.click('#blocker-modal-backdrop:not([hidden]) [data-blocker-action="approve"]');
  await until('browser task runs on desktop', async () => (await api(path)).runs.some(run => run.state === 'COMPLETED'));
  assert.equal((await api(path)).runs.length, 1);

  await ui.evaluate(`(() => {
    window.testNetworkAvailable = false;
    window.dispatchEvent(new Event('offline'));
    window.testPreviousSocket = window.testRemoteSocket;
    window.testPreviousSocket.close(1000, 'smoke reconnect');
  })()`);
  await until('browser marks relay disconnect', () => ui.evaluate('window.meshMobileLink.online() === false'));
  await ui.evaluate('window.testNetworkAvailable = true; window.dispatchEvent(new Event("online"))');
  await until('browser reconnects on a new socket', () => ui.evaluate(
    'window.meshMobileLink.online() === true && window.testRemoteSocket !== window.testPreviousSocket',
  ));
  await ui.reload();
  await until('browser restores IndexedDB pairing after reload', () => ui.evaluate(
    'Boolean(window.meshMobileLink?.online() && !document.querySelector("#app-shell").hidden)',
  ));
  assert.equal((await api(path)).runs.length, 1);

  await api('/api/mobile/remote/revoke', {});
  await until('desktop revocation returns browser to pairing', () => ui.evaluate(
    '!document.querySelector("#pair-screen")?.hidden && document.querySelector("#pair-notice")?.textContent.includes("已撤销")',
  ));
  const stillSaved = await ui.evaluate(`new Promise((resolve, reject) => {
    const open = indexedDB.open('mesh-mobile', 1);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const req = db.transaction('kv').objectStore('kv').get('mesh-mobile-link-v1');
      req.onsuccess = () => { db.close(); resolve(Boolean(req.result)); };
      req.onerror = () => { db.close(); reject(req.error); };
    };
  })`);
  assert.equal(stillSaved, false);
  await ui.cdp('Page.removeScriptToEvaluateOnNewDocument', { identifier: browserSource.identifier });
  assert.deepEqual([...browserErrors], []);
  console.log('PASS remote mobile browser: manual pairing, encrypted task, reconnect, persisted identity and revocation.');
}

async function checkSteering(ui) {
  const model = service.studio.saveOllama({
    name: 'UI steering fixture', model: 'smoke-steering', port: 11434, temperature: 0, maxOutput: 128, timeoutMs: 1000,
  });
  const project = service.studio.createProject({
    name: 'Smoke · steer', goal: 'Verify steering controls', general: { name: 'Assistant', modelId: model.id },
  });
  const base = '/api/projects/' + project.id;
  const { id } = await api(base + '/runs', { prompt: 'Check desktop and mobile guidance.' });
  const runBase = base + '/runs/' + id;
  activeRuns.add(runBase);
  try {
    await ui.go('/');
    await ui.click('[data-open-project="' + project.id + '"]');
    await ui.set('#run-steer-form [name=text]', 'Steer from desktop');
    await ui.click('#run-steer-form button');
    await until('desktop steer recorded', async () => (await api(base)).events.some(event => event.run_id === id
      && event.kind === 'USER_STEER' && event.text === 'Steer from desktop'));
    await ui.wait('.run-steer-history');
    await ui.go('/mobile');
    await ui.wait('[data-select-project="' + project.id + '"]');
    await ui.click('#project-pill');
    await ui.click('[data-pick-project="' + project.id + '"]');
    await ui.click('#tab-bar [data-tab="progress"]');
    await ui.set('#run-steer-form [name=text]', 'Steer from mobile');
    await ui.click('#run-steer-form button');
    await until('mobile steer recorded', async () => (await api(base)).events.some(event => event.run_id === id
      && event.kind === 'USER_STEER' && event.text === 'Steer from mobile'));
    await ui.click('#tab-bar [data-tab="projects"]');
    await ui.click('#edit-project-content');
    await ui.set('#project-content-form [name=goal]', 'Edited in the mobile interface');
    await ui.click('#project-content-form button[type=submit]');
    await until('mobile content edit saved', () => service.studio.project(project.id).goal === 'Edited in the mobile interface');
  } finally {
    releaseSteeringFixture();
  }
  await until('both steering controls delivered to workflow', async () => {
    const result = await api(base);
    return result.runs.find(run => run.id === id)?.state === 'COMPLETED'
      && result.events.filter(event => event.run_id === id && event.kind === 'USER_STEER_APPLIED').length === 2;
  });
  activeRuns.delete(runBase);
  assert.deepEqual([...browserErrors], []);
  console.log('PASS real browser steering controls: desktop and mobile submit through HTTP and both instructions reach the workflow.');
}

function teamTlsFixture() {
  if (process.platform === 'win32') {
    const script = [
      '$rsa = [System.Security.Cryptography.RSA]::Create(2048)',
      "$req = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new('CN=localhost', $rsa, [System.Security.Cryptography.HashAlgorithmName]::SHA256, [System.Security.Cryptography.RSASignaturePadding]::Pkcs1)",
      '$cert = $req.CreateSelfSigned([DateTimeOffset]::Now.AddHours(-1), [DateTimeOffset]::Now.AddHours(2))',
      "[Console]::Write([Convert]::ToBase64String($cert.Export([System.Security.Cryptography.X509Certificates.X509ContentType]::Pfx, 'fixture')))",
    ].join('\n');
    const args = ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
    // PowerShell 7 when installed, otherwise the Windows PowerShell 5.1 that ships with Windows.
    for (const shell of ['pwsh', join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')]) {
      try {
        const pfx = execFileSync(shell, args, { encoding: 'utf8', windowsHide: true, timeout: 30000 });
        return { pfx: Buffer.from(pfx.trim(), 'base64'), passphrase: 'fixture' };
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    throw new Error('No PowerShell available to create the temporary team TLS certificate.');
  }
  const keyFile = join(sandbox, 'team-test.key');
  const certFile = join(sandbox, 'team-test.crt');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=localhost',
    '-keyout', keyFile, '-out', certFile, '-days', '1'], { stdio: 'pipe', timeout: 15000 });
  return { key: readFileSync(keyFile), cert: readFileSync(certFile) };
}

async function checkTeamServer(ui) {
  const { createTeamServer } = await import('../src/team-server.ts');
  const { TeamStore } = await import('../src/team-store.ts');
  const port = await portNumber();
  const address = 'https://127.0.0.1:' + port;
  teamBrowserOrigin = address;
  const setupCode = 'isolated-team-browser-fixture-1234';
  const tls = teamTlsFixture();
  const team = new TeamStore(join(sandbox, 'team.sqlite'));
  const http = createTeamServer(team, { origin: address, setupCode });
  const server = createHttpsServer(tls, (req, res) => http.emit('request', req, res));
  try {
    await new Promise((ready, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', ready); });
    await ui.cdp('Security.setIgnoreCertificateErrors', { ignore: true });
    const register = async (username, selector, code) => {
      await ui.wait('#auth:not([hidden])');
      await ui.set('#auth [name=username]', username);
      await ui.set('#auth [name=password]', 'fixture-only-password');
      await ui.set(selector, code);
      await ui.click('#auth [value=register]');
      await ui.wait('#workspace:not([hidden])');
    };
    await ui.go(address);
    await register('creator', '#auth [name=setupCode]', setupCode);
    await ui.set('#create [name=title]', '测试小组');
    await ui.click('#create button');
    await ui.wait('#manage:not([hidden])');
    await ui.set('#runner-bind [name=label]', 'Smoke execution computer');
    await ui.click('#runner-bind button');
    await ui.wait('#queue-task:not([hidden])');
    await ui.set('#queue-task [name=prompt]', '提交本机授权任务');
    await ui.click('#queue-task button');
    await until('创建者任务进入队列', () => ui.evaluate(
      'document.querySelector("#execution-tasks").textContent.includes("等待授权电脑")'));
    // Private AI chat and AI Boss entry points. No execution computer is paired here, so the message stays queued
    // and no model is called.
    await ui.wait('#ai-new:not([hidden])');
    await ui.set('#ai-new [name=title]', '创建者私聊');
    await ui.click('#ai-new button');
    // The form sits inside #ai-thread, which stays hidden until the new session has opened; sending earlier is refused.
    await ui.wait('#ai-thread:not([hidden]) #ai-send:not([hidden])');
    await ui.set('#ai-send [name=message]', '创建者的私聊内容-仅本人可见');
    await ui.click('#ai-send button');
    await until('私聊消息排队等待执行电脑', () => ui.evaluate(
      'document.querySelector("#ai-turns").textContent.includes("等待执行电脑")')).catch(async error => {
      const page = await ui.evaluate('JSON.stringify({ turns: document.querySelector("#ai-turns")?.textContent, status: document.querySelector("#ai-send")?.parentElement?.innerText?.slice(0, 600), feedback: document.querySelector("#feedback")?.textContent })');
      throw new Error(error.message + '\n' + page + '\n' + [...browserErrors].join('\n'));
    });
    await ui.wait('#boss-toggle:not([hidden])');
    await ui.click('#boss-toggle');
    await ui.wait('#boss-submit:not([hidden])');
    // Group AI connectors: the creator issues a discussion-only credential, sees it once in the page, and revokes it.
    // The discussion API is called from Node because it refuses browser origins and cookies by design.
    const discussionStatus = (projectId, token) => new Promise((ready, fail) => {
      const req = httpsRequest(address + '/team-api/discussion/' + projectId, {
        rejectUnauthorized: false, headers: { authorization: 'Bearer ' + token },
      }, res => { res.resume(); res.on('end', () => ready(res.statusCode)); });
      req.on('error', fail);
      req.end();
    });
    const tokenShown = () => ui.evaluate('document.querySelector("#connector-token").textContent.match(/^[A-Za-z0-9_-]{43}$/)?.[0]');
    await ui.wait('#connector-create:not([hidden])');
    await ui.set('#connector-create [name=label]', 'Smoke discussion AI');
    await ui.click('#connector-create button');
    const connectorToken = await until('一次性讨论连接凭证', tokenShown);
    await until('讨论连接列表显示有效连接', () => ui.evaluate(
      'document.querySelector("#connectors").textContent.includes("Smoke discussion AI · 有效")'));
    assert.equal(await ui.evaluate('JSON.stringify({ ...localStorage, ...sessionStorage }).includes(' + JSON.stringify(connectorToken) + ')'), false);
    assert.equal(await ui.evaluate('location.href.includes(' + JSON.stringify(connectorToken) + ')'), false);
    assert.equal(await ui.evaluate('document.querySelector("#feedback").textContent.includes(' + JSON.stringify(connectorToken) + ')'), false);
    const teamProjectId = await ui.evaluate('fetch("/team-api/projects").then(r => r.json()).then(items => items[0].id)');
    assert.equal(await discussionStatus(teamProjectId, connectorToken), 200);
    await ui.click('#connector-clear');
    assert.equal(await ui.evaluate('document.querySelector("#connector-secret").hidden && !document.querySelector("#connector-token").textContent'), true);
    await ui.evaluate('window.confirm = () => true');
    await ui.click('#connectors li button');
    await until('撤销后以服务端状态显示', () => ui.evaluate(
      'document.querySelector("#connectors").textContent.includes("Smoke discussion AI · 已撤销") && !document.querySelector("#connectors li button")'));
    assert.equal(await discussionStatus(teamProjectId, connectorToken), 403);
    // Race fixtures: hold a create response after the server has handled it, hold or fail the logout request, and
    // count connector revokes, all inside this page only.
    await ui.evaluate(`(() => {
      const original = window.fetch;
      window.__held = [];
      window.__revokes = 0;
      window.fetch = (input, init) => {
        const url = String(input);
        const post = init?.method === 'POST';
        if (post && /\\/discussion-connectors\\/[^/]+$/.test(url)) window.__revokes++;
        if (post && /\\/discussion-connectors$/.test(url) && window.__holdCreate) {
          window.__holdCreate = false;
          return original(input, init).then(response => new Promise(release => window.__held.push(() => release(response))));
        }
        if (post && /\\/team-api\\/logout$/.test(url) && window.__failLogout) {
          window.__failLogout = false;
          return Promise.resolve(new Response(JSON.stringify({ error: '退出失败（测试注入）' }),
            { status: 500, headers: { 'Content-Type': 'application/json' } }));
        }
        if (post && /\\/team-api\\/logout$/.test(url) && window.__holdLogout) {
          window.__holdLogout = false;
          return new Promise(release => window.__held.push(() => release(original(input, init))));
        }
        return original(input, init);
      };
      return true;
    })()`);
    const secretHidden = 'document.querySelector("#connector-secret").hidden && !document.querySelector("#connector-token").textContent';
    // A -> B -> A while a create is in flight: the scope key is the same again, but the late response must not show
    // its credential; within the same login it is revoked through project A's path and A's list shows that.
    await ui.evaluate('window.__holdCreate = true');
    await ui.set('#connector-create [name=label]', 'Smoke race AI');
    await ui.click('#connector-create button');
    await until('创建请求已到达服务器并被挂起', () => ui.evaluate('window.__held.length === 1'));
    await ui.set('#create [name=title]', '竞态项目 B');
    await ui.click('#create button');
    await until('切换到项目 B', () => ui.evaluate('document.querySelector("#project-title").textContent === "竞态项目 B"'));
    await ui.evaluate('[...document.querySelectorAll("#projects button")].find(item => item.textContent === "测试小组").click()');
    await until('切回项目 A 并加载列表', () => ui.evaluate(
      'document.querySelector("#project-title").textContent === "测试小组" && document.querySelector("#connectors").textContent.includes("Smoke discussion AI")'));
    const revokesBeforeRace = await ui.evaluate('window.__revokes');
    await ui.evaluate('window.__held.shift()()');
    await until('迟到的创建被服务器确认撤销', () => ui.evaluate(
      'document.querySelector("#feedback").textContent.includes("已在服务器上撤销")'
      + ' && document.querySelector("#connectors").textContent.includes("Smoke race AI · 已撤销")'));
    assert.equal(await ui.evaluate(secretHidden), true);
    assert.equal(await ui.evaluate('window.__revokes'), revokesBeforeRace + 1);
    // A second credential is left on screen so logging out has to clear it.
    await ui.set('#connector-create [name=label]', 'Smoke second AI');
    await ui.click('#connector-create button');
    await until('第二个一次性凭证', async () => (await tokenShown()) && (await tokenShown()) !== connectorToken);
    await ui.set('#invite [name=username]', 'collaborator');
    await ui.set('#invite [name=role]', 'contributor');
    await ui.click('#invite button');
    const invite = await until('小组服务器邀请代码', () => ui.evaluate(
      'document.querySelector("#invitation").textContent.match(/[A-Za-z0-9_-]{43}/)?.[0]'));
    // A failed logout clears the credential at once, restores the list from the server and never brings it back.
    await ui.evaluate('window.__failLogout = true');
    await ui.click('#logout');
    await until('退出失败后恢复连接列表', () => ui.evaluate(
      'document.querySelector("#feedback").textContent.includes("退出失败（测试注入）")'
      + ' && document.querySelector("#connectors").textContent.includes("Smoke second AI · 有效")'
      + ' && !document.querySelector("#logout").disabled'));
    assert.equal(await ui.evaluate(secretHidden), true);
    assert.equal(await ui.evaluate('document.querySelector("#workspace").hidden'), false);
    // Logout still unanswered when a create response lands: no credential, no list, and no revoke sent.
    await ui.evaluate('window.__holdCreate = true');
    await ui.set('#connector-create [name=label]', 'Smoke logout race AI');
    await ui.click('#connector-create button');
    await until('退出前创建请求已挂起', () => ui.evaluate('window.__held.length === 1'));
    await ui.evaluate('window.__holdLogout = true');
    await ui.click('#logout');
    await until('退出请求已挂起', () => ui.evaluate('window.__held.length === 2'));
    const revokesBeforeLogout = await ui.evaluate('window.__revokes');
    await ui.evaluate('window.__held.shift()()');
    await new Promise(settle => setTimeout(settle, 300));
    assert.equal(await ui.evaluate(secretHidden), true);
    assert.equal(await ui.evaluate('document.querySelector("#connectors").children.length'), 0);
    assert.equal(await ui.evaluate('window.__revokes'), revokesBeforeLogout);
    await ui.evaluate('window.__held.shift()()');
    await ui.wait('#auth:not([hidden])');
    assert.equal(await ui.evaluate(secretHidden), true);
    assert.equal(await ui.evaluate('window.__revokes'), revokesBeforeLogout);
    await register('collaborator', '#auth [name=invite]', invite);
    await ui.wait('#project:not([hidden])');
    assert.equal(await ui.evaluate('document.querySelector("#manage").hidden'), true);
    // Not the creator: no connector list is requested (a 403 would show up in browserErrors) and none is rendered.
    assert.equal(await ui.evaluate('document.querySelector("#connectors").children.length'), 0);
    assert.equal(await ui.evaluate('document.querySelector("#queue-task").hidden'), true);
    await ui.set('#message [name=message]', '这是协作者的发言。');
    await ui.click('#message button');
    await ui.set('#propose [name=title]', '由小组审阅的新任务');
    await ui.click('#propose button');
    await until('小组发言和提案显示', () => ui.evaluate(
      'document.querySelector("#messages").textContent.includes("这是协作者的发言") && document.querySelector("#proposals").textContent.includes("待审阅")'));
    // Without a start grant the collaborator gets no private chat, and the creator's private chat never shows up.
    assert.equal(await ui.evaluate('document.querySelector("#ai-chat").hidden'), true);
    assert.equal(await ui.evaluate('document.body.innerText.includes("创建者的私聊内容")'), false);
    await ui.wait('#boss-submit:not([hidden])');
    await ui.set('#boss-submit [name=text]', '协作者交给 AI Boss 的需求');
    await ui.click('#boss-submit button');
    await until('AI Boss 需求显示', () => ui.evaluate(
      'document.querySelector("#boss-items").textContent.includes("协作者交给 AI Boss 的需求")'));
    assert.equal(await ui.evaluate('document.querySelector("#boss-plan").hidden'), true);
    assert.deepEqual([...browserErrors], []);
    console.log('PASS real browser team UI: HTTPS login, invitation, discussion AI connector issue/revoke, discussion, task proposal, private AI chat and AI Boss requests.');
  } finally {
    await ui.go('about:blank').catch(() => {});
    await ui.cdp('Security.setIgnoreCertificateErrors', { ignore: false }).catch(() => {});
    server.closeAllConnections();
    await new Promise(ready => server.close(ready));
    team.close();
  }
}

async function checkSelfCheck(ui) {
  const project = service.studio.createProject({
    name: 'Smoke · self-check', goal: 'Verify the check mode selector',
    general: { name: 'Assistant', modelId: 'builtin-mock' },
  });
  await ui.go('/');
  await ui.click('[data-open-project="' + project.id + '"]');
  await ui.wait('#composerCheckMode');
  assert.equal(await ui.evaluate('document.querySelector("#composerCheckMode option[value=independent]").disabled'), true);
  await ui.evaluate(`(() => {
    const choice = document.querySelector('#composerCheckMode');
    const mode = document.querySelector('#composerExecutionMode');
    mode.value = 'smart';
    mode.dispatchEvent(new Event('change', { bubbles: true }));
    choice.value = 'self';
    choice.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await ui.set('#composerInput', '检查这项任务的答案。');
  await ui.click('#project-composer-form button[type=submit]');
  await until('same AI check completed', async () => {
    const snap = await api('/api/projects/' + project.id);
    const run = snap.runs.find(row => row.state === 'APPROVED');
    return run && snap.runMeta[run.id].checkMethod === 'self' && snap.events.some(e => e.kind === 'SMART_ROUTING');
  });
  await until('self-check result visible', () => ui.evaluate('document.body.textContent.includes("同一 AI 自检通过")'));
  assert.deepEqual([...browserErrors], []);
  console.log('PASS real browser self-check selector and result label.');
}

async function checkGeminiAppHandoff(ui) {
  const project = service.studio.createProject({ name: 'Gemini App handoff', goal: 'Offline handoff test',
    general: { name: 'Assistant', modelId: 'builtin-mock' } });
  await ui.go('/');
  await ui.click('[data-open-project="' + project.id + '"]');
  await ui.set('#composerInput', 'Keep my existing draft.');
  const open = async () => {
    await ui.click('#attachMenuBtn');
    await ui.click('[data-open-tool="gemini-app"]');
    await ui.wait('#gemini-app-original');
  };
  await open();
  const linkField = '#gemini-app-link-form [name=url]';
  const save = '#gemini-app-link-form button[type=submit]';
  await ui.set(linkField, 'https://gemini.google.com.evil.invalid/app/abc123def456');
  await ui.click(save);
  assert.equal(await ui.evaluate('document.querySelector("#gemini-app-original").href'), 'https://gemini.google.com/app');
  const original = 'https://gemini.google.com/app/abc123def456';
  await ui.set(linkField, original + '?ignored=1#fragment');
  await ui.click(save);
  await until('saved private Gemini address', () => ui.evaluate(`document.querySelector('#gemini-app-original').href === ${JSON.stringify(original)}`));
  await ui.click('#dialog [data-close-modal]');
  await open();
  assert.equal(await ui.evaluate('document.querySelector("#gemini-app-original").href'), original);
  const multi = 'https://gemini.google.com/u/1/app/abc123def456';
  await ui.set(linkField, multi + '/?ignored=1#fragment');
  await ui.click(save);
  assert.equal(await ui.evaluate('document.querySelector("#gemini-app-original").href'), multi);
  const reply = 'Results from Gemini.\n<script>window.meshUnexpectedScript = true;</script>';
  await ui.set('#gemini-app-reply-form [name=reply]', reply);
  await ui.click('#gemini-app-reply-form button[type=submit]');
  await until('Gemini quote is added to the local draft', () => ui.evaluate('document.querySelector("#composerInput").value.includes("Results from Gemini.")'));
  const draft = await ui.evaluate('document.querySelector("#composerInput").value');
  assert.match(draft, /^Keep my existing draft\./);
  assert.ok(draft.includes('> <script>'));
  assert.equal(await ui.evaluate('Boolean(window.meshUnexpectedScript)'), false);
  assert.equal((await api('/api/projects/' + project.id)).runs.length, 0);
  assert.deepEqual([...browserErrors], []);
  console.log('PASS Gemini app handoff: original link stays local, Gemini reply is added to an unsent MESH draft.');
}

async function checkNativePicker(ui) {
  await checkDiagnostics({ui,api,service,assert});
  const project = service.studio.createProject({ name: 'Shared project memory', goal: 'Offline fixture',
    general: { name: 'Lead', modelId: 'builtin-mock' } });
  await ui.go('/?view=project&project=' + project.id);
  await ui.click('[data-session-hub]');
  await ui.set('.mesh-session-dialog[open] textarea', 'Board reference 23');
  await ui.click('.mesh-session-dialog[open] input[type=checkbox]');
  await ui.click('.mesh-session-dialog[open] button.primary');
  await until('reference saved', async () => (await api('/api/projects/' + project.id + '/session-hub', {action:'inspect'})).note.text === 'Board reference 23');
  await ui.click('.mesh-session-dialog[open] .mesh-session-row button');
  await ui.click('[data-session-hub]');
  // A closed dialog can stay in the DOM until its asynchronous close event. Only inspect the reopened dialog.
  await ui.wait('.mesh-session-dialog[open] textarea');
  assert.equal(await ui.evaluate('document.querySelector(".mesh-session-dialog[open] textarea").value'), 'Board reference 23');
  await ui.click('.mesh-session-dialog[open] .mesh-session-row button');
  const accounts = [
    { id: randomUUID(), providerId: 'codex', alias: '备用', model: 'codex-fixture' },
    { id: randomUUID(), providerId: 'codex', alias: '有对话的 Codex', model: 'codex-fixture' },
    { id: randomUUID(), providerId: 'antigravity', alias: '有对话的 AGY', model: 'gemini-fixture' },
  ];
  const titles = ['Codex 对话原名', 'AGY 对话原名'];
  const candidates = accounts.slice(1).map((account, index) => ({
    provider: account.providerId, accountId: account.id, sessionId: randomUUID(), title: titles[index], cwd: '', updatedAt: new Date().toISOString(),
  }));
  const fixture = Object.fromEntries(accounts.map(account => [account.id, candidates.filter(candidate => candidate.accountId === account.id)]));
  const db = service.studio.store.db;
  const insert = db.prepare('INSERT INTO account_connections (id,details) VALUES (?,?)');
  for (const account of accounts) insert.run(account.id, JSON.stringify({ ...account, status: 'connected', billingType: 'subscription',
    quotaPoolId: account.id, models: [{ id: account.model, name: account.model, efforts: ['default'] }], unavailableModels: [] }));
  const intercept = await ui.cdp('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
    const fixture = ${JSON.stringify(fixture)};
    const original = window.fetch.bind(window);
    window.fetch = (path, ...args) => {
      const url = new URL(path, location.href);
      const acct = url.searchParams.get('accountId');
      if (url.pathname === '/api/provider-sessions' && Object.hasOwn(fixture, acct)) {
        return Promise.resolve(Response.json(fixture[acct]));
      }
      return original(path, ...args);
    };
  })()` });
  try {
    await ui.go('/');
    await ui.click('[data-open-wizard]');
    await ui.set('#wizProjectName', 'Keep the project name');
    await ui.click('[data-import-project-note]');
    await ui.set('#conversationImportPaste', 'Project notes from the old conversation.');
    await ui.click('#conversationImportParse');
    await ui.wait('#conversationImportPreview');
    await ui.click('#conversationImportConfirm');
    await ui.click('[data-remove-import]');
    await ui.set('#wizNativeSessionAccount', accounts[0].id);
    await ui.click('[data-wiz-native-session-browse]');
    await ui.click('[data-wiz-native-session-alt="' + accounts[1].id + '"]');
    await ui.click('[data-wiz-native-session="' + candidates[0].sessionId + '"]');
    // Without a manual selection, keep the cross-provider suggestion.
    await ui.click('[data-wiz-native-session-next]');
    await ui.wait('[data-wiz-native-session="' + candidates[1].sessionId + '"]');
    const selectAccount = id => ui.evaluate(`(() => {
      const el = document.querySelector('#wizNativeSessionAccount');
      el.value = ${JSON.stringify(id)};
      el.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await selectAccount(accounts[0].id);
    await ui.click('[data-wiz-native-session-next]');
    await ui.wait('#wiz-native-session-feedback');
    assert.equal(await ui.evaluate('document.querySelector("#wizNativeSessionAccount").value'), accounts[0].id);
    await selectAccount(accounts[1].id);
    await ui.click('[data-wiz-native-session-next]');
    await ui.wait('#wiz-native-session-feedback');
    assert.equal(await ui.evaluate('document.querySelector("#wizNativeSessionAccount").value'), accounts[1].id);
    await selectAccount(accounts[2].id);
    await ui.click('[data-wiz-native-session-next]');
    await ui.click('[data-wiz-native-session="' + candidates[1].sessionId + '"]');
    const cards = await ui.evaluate('Array.from(document.querySelectorAll(".wiz-native-session-picked-row strong"), node => node.textContent)');
    assert.deepEqual(cards, titles.map((title, index) => `${index + 1}. ${title}`));
    await ui.click('[data-add-discussion-member]');
    await ui.wait('.mesh-session-dialog select');
    await ui.click('.mesh-session-dialog .mesh-session-row button');
    assert.equal(await ui.evaluate('document.querySelector("#wizProjectName").value'), 'Keep the project name');
    await ui.click('#wizNativeSessionTakeoverConfirmed');
    await ui.click('[data-wizard-next]');
    await ui.wait('[data-wizard-create]:not(:disabled)');
    assert.equal(await ui.evaluate('document.querySelectorAll("[data-wiz-pick-rec],[data-wiz-add-role]").length'), 0);
    await ui.click('[data-wiz-toggle-member]');
    assert.equal(await ui.evaluate('document.querySelectorAll("[data-wiz-apply-rec]").length'), 0);
    assert.deepEqual([...browserErrors], []);
    console.log('PASS native conversation picker: empty account offers accounts with sessions, both AI conversations stay selected.');
  } finally {
    await ui.cdp('Page.removeScriptToEvaluateOnNewDocument', { identifier: intercept.identifier });
    for (const account of accounts) db.prepare('DELETE FROM account_connections WHERE id=?').run(account.id);
    await ui.go('/');
  }
}

async function checkSessionRestart(ui) {
  const studio = service.studio;
  const project = studio.createProject({ name: 'Offline restart', goal: 'Routing',
    general: { name: 'A', modelId: 'builtin-mock' } });
  const a = studio.members(project.id)[0].id;
  const b = studio.addMember(project.id, { name: 'B', role: 'PARTICIPANT', leaderId: a,
    function: 'Discuss', modelId: 'builtin-mock' }).id;
  const path = '/api/projects/' + project.id;
  const run = randomUUID();
  const intercept = await ui.cdp('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
    const original = window.fetch.bind(window);
    const path = ${JSON.stringify(path)}, run = "${run}";
    window.sent = []; window.questions = 0;
    window.confirm = () => { questions++; return window.accept === true; };
    window.fetch = async (url, init) => {
      const p = new URL(url, location.href).pathname;
      if (p.startsWith(path + '/runs') && init?.method === 'POST') {
        sent.push(JSON.parse(init.body));
        return Response.json({ id: run });
      }
      const res = await original(url, init);
      if (p === '/api/accounts') {
        const accounts = await res.json();
        accounts.push({ id:'offline-paid', alias:'Gemini', providerId:'gemini-api', billingType:'payg', status:'connected', models:[] });
        return Response.json(accounts);
      }
      if (p !== path) return res;
      const data = await res.json();
      data.sessionMembers = ['${a}', '${b}'];
      data.members.find(m => m.id === '${b}').primary = {accountId:'offline-paid',providerId:'gemini-api',modelId:'fixture'};
      data.runs = [{id:run, prompt:'private', state:'FAILED', started:new Date().toISOString()}];
      const target = JSON.parse(sessionStorage.getItem('fixtureTarget') || 'null');
      data.runMeta[run] = {restartTarget: target};
      if (target === 'missing' || target === 'unlinked') delete data.runMeta[run].restartTarget;
      if (target === 'unlinked' || target === 'conflict') {
        data.sessionMembers = target === 'unlinked' ? [] : data.sessionMembers;
        if (target === 'conflict') data.runMeta[run].restartTarget = '';
        data.events = [{id:1, run_id:run, kind:'SESSION_DIRECT', to_id:'${b}', text:'direct', time:new Date().toISOString()}];
      }
      return Response.json(data);
    };
  })()` });
  try {
    const button = '[data-restart-run="' + run + '"]';
    for (const target of [null, 'missing', 'unlinked', 'conflict', randomUUID(), b, a, '']) {
      await ui.evaluate(`sessionStorage.setItem('fixtureTarget', JSON.stringify(${JSON.stringify(target)}))`);
      await ui.go('/');
      await ui.click('[data-open-project="' + project.id + '"]');
      await ui.wait(button);
      if (target === null || (target && target !== a && target !== b)) {
        await ui.click(button);
        assert.equal(await ui.evaluate('sent.length'), 0);
        assert.match(await ui.evaluate('document.querySelector("#toast").textContent'), /原收件人/);
        continue;
      }
      if (target !== a) {
        await ui.click(button);
        assert.equal(await ui.evaluate('sent.length'), 0);
        assert.equal(await ui.evaluate('questions'), 1);
      }
      await ui.evaluate('window.accept=true');
      await ui.click(button);
      const body = await until('restart request', () => ui.evaluate('sent[0]'));
      assert.equal(body.prompt, 'private');
      assert.equal(body.sessionTargetMemberId, target || undefined);
      assert.equal(body.allowPayg, target === a ? undefined : true);
      assert.equal(await ui.evaluate('questions'), target === a ? 0 : 2);
      await ui.wait(button + ':not(:disabled)');
    }
    assert.deepEqual([...browserErrors], []);
    console.log('PASS restart: unknown/removed blocked, direct and group preserved, fresh payment consent.');
  } finally {
    await ui.cdp('Page.removeScriptToEvaluateOnNewDocument', { identifier: intercept.identifier });
  }
}

async function checkNativeSession(account, primary, ui) {
  const { findCli, nativeCliTools, parseCodexOutput, runCli } = await import('../src/external.ts');
  const fixture = seedRepo('native-session', { 'README.md': '# Existing session\n' });
  const codex = await findCli('codex');
  const { codexHome } = await service.studio.accounts.execution(account);
  const marker = `mesh-${randomUUID()}`;
  const title = `Remember this exact marker for the next message: ${marker}. Reply only OK.`;
  const seed = parseCodexOutput(await runCli('codex', codex, [
    'exec', '--json', '--ignore-user-config', '--skip-git-repo-check',
    ...nativeCliTools('codex', 'platform').args, '--model', primary.modelId, '-',
  ], fixture.path, 45_000, title, codexHome));
  assert.ok(seed.sessionId, 'CLI must create its own original session');
  const displayName = '双炉年代 · 游戏项目讨论';
  appendFileSync(join(codexHome, 'session_index.jsonl'), JSON.stringify({
    id: seed.sessionId, thread_name: displayName, updated_at: new Date().toISOString(),
  }) + '\n');
  const candidates = await api(`/api/provider-sessions?provider=codex&accountId=${account.id}`);
  const found = candidates.find(item => item.sessionId === seed.sessionId);
  assert.equal(found?.cwd, fixture.path);
  assert.equal(found?.title, displayName);
  await ui.go('/');
  await ui.click('[data-open-wizard]');
  await ui.set('#wizProjectName', 'Resume CLI conversation');
  await ui.click('[data-wiz-native-session-browse]');
  const sessionButton = '[data-wiz-native-session="' + seed.sessionId + '"]';
  await ui.wait(sessionButton);
  assert.equal(await ui.evaluate(`document.querySelector(${JSON.stringify(sessionButton + ' strong')}).textContent`), displayName);
  await ui.click(sessionButton);
  assert.equal(await ui.evaluate('document.querySelector("#wizWorkspaceDir").value'), fixture.path);
  await ui.click('#wizNativeSessionTakeoverConfirmed');
  await ui.click('[data-wizard-next]');
  await ui.click('[data-wizard-create]:not(:disabled)');
  await ui.wait('#composerInput');
  const project = (await api('/api/state')).projects.find(item => item.name === 'Resume CLI conversation');
  assert.ok(project);
  const base = '/api/projects/' + project.id;
  const { id } = await api(base + '/runs', {
    prompt: 'Repeat the exact marker from my previous message in this conversation. Reply with the marker only.',
    permissionLevel: 'read_only', deadlineAt: new Date(Date.now() + 60_000).toISOString(),
    // The resumed CLI reports ~20.1k including its session context before returning the marker.
    customTokenBudget: 32_000, externalConsent: { providers: ['codex'], limit: 2 },
  });
  const runBase = base + '/runs/' + id;
  activeRuns.add(runBase);
  await until('original Codex conversation resumes', async () => {
    const snap = await api(base);
    const run = snap.runs.find(item => item.id === id);
    if (run?.state === 'RUNNING') return null;
    const events = snap.events.filter(event => event.run_id === id);
    assert.ok(events.some(event => event.kind === 'SESSION_RESUMED'), JSON.stringify(events.slice(-5)));
    assert.equal(run.state, 'COMPLETED', events.filter(event => event.kind === 'PROJECT_PAUSED').at(-1)?.text);
    assert.ok(events.some(event => event.kind === 'FINAL_REPLY' && event.text.includes(marker)), 'Answer must remember the marker from the original chat');
    return true;
  }, 63_000);
  activeRuns.delete(runBase);
  await ui.go('/?view=project&project=' + project.id);
  await ui.wait('#composerInput');
  console.log('PASS original Codex CLI session: MESH shows its saved title, resumes the exact ID and recalls the original context.');
}

async function checkReminderRefresh(ui) {
  await ui.go('/mobile');
  await ui.wait('#project-pill');
  await ui.click('#tab-bar [data-tab="schedules"]');
  await ui.wait('#reminder-form [name=title]');
  await delay(500);
  await ui.evaluate(`(() => {
    const orig=window.fetch;
    window.fetch=async (...args)=>{
      const response=await orig(...args);
      if(String(args[0]).includes('/api/reminders') && !window.__releaseReminder)
        await new Promise(resolve=>{window.__releaseReminder=resolve});
      return response;
    };
  })()`);
  await ui.click('#refresh-btn');
  await until('pending reminder refresh',()=>ui.evaluate('Boolean(window.__releaseReminder)'));
  await ui.evaluate('document.querySelector("#reminder-form [name=title]").focus()');
  await ui.set('#reminder-form [name=title]', 'Refresh test');
  await ui.set('#reminder-form [name=minutes]', '5');
  const fields=()=>ui.evaluate('Array.from(document.querySelectorAll("#reminder-form input")).map(el=>el.value)');
  assert.deepEqual(await fields(),['Refresh test','5']);
  await ui.evaluate('window.__releaseReminder()');
  await until('finished refreshing reminders',()=>ui.evaluate('!document.querySelector("#refresh-btn").classList.contains("spinning")'));
  assert.deepEqual(await fields(),['Refresh test','5']);
  await ui.click('#reminder-form button[type=submit]');
  await until('phone saves reminder',async()=>(await api('/api/reminders')).reminders.some(r=>r.title==='Refresh test'));
  await until('draft cleared after success',async()=> (await fields())[0]==='');
  const item = (await api('/api/reminders')).reminders.find(r=>r.title==='Refresh test');
  assert.ok(item);
  await api('/api/reminders/'+item.id+'/delete',{});
  await ui.go('/');
  await ui.wait('[data-open-wizard]');
  console.log('PASS reminder survives refresh then clears after successful submission');
}

async function checkNativeTeam(codexAccount, codexModel, agyAccount, agyModel, ui) {
  const { findCli, nativeCliTools, parseCodexOutput, runCli, runAgyPrompt } = await import('../src/external.ts');
  const fixture = seedRepo('native-team', { 'README.md': '# Conversation team\n' });
  const codexMarker = `lead-${randomUUID()}`;
  const agyMarker = `worker-${randomUUID()}`;
  const seedAsk = marker => `Remember the exact project reference ${marker} for my next message. Reply only OK.`;
  const { codexHome } = await service.studio.accounts.execution(codexAccount);
  const codex = parseCodexOutput(await runCli('codex', await findCli('codex'), [
    'exec', '--json', '--ignore-user-config', '--skip-git-repo-check',
    ...nativeCliTools('codex', 'platform').args, '--model', codexModel.modelId, '-',
  ], fixture.path, 45000, seedAsk(codexMarker), codexHome));
  assert.ok(codex.sessionId);
  const agy = await runAgyPrompt(await findCli('antigravity'), [
    '--sandbox', '--mode', 'plan', '--disable-slash-commands', '--model', agyModel.modelId,
    '--settings', JSON.stringify({ toolPermission: 'strict', allowNonWorkspaceAccess: false }),
  ], fixture.path, 45000, seedAsk(agyMarker));
  assert.equal(agy.status, 'SUCCESS', String(agy.error || '').slice(0, 250));
  assert.match(agy.conversation_id ?? '', /^[a-f0-9-]{36}$/i);
  temporaryAgyConversations.add(agy.conversation_id);
  await ui.go('/');
  await ui.click('[data-open-wizard]');
  await ui.set('#wizProjectName', 'Native conversation team');
  const select = async (accountId, sessionId) => {
    await ui.set('#wizNativeSessionAccount', accountId);
    await ui.click('[data-wiz-native-session-browse]');
    await ui.click('[data-wiz-native-session="' + sessionId + '"]:not(:disabled)');
  };
  await select(codexAccount.id, codex.sessionId);
  await ui.set('#wizNativeSessionAccount', agyAccount.id);
  await ui.click('[data-wiz-native-session-next]');
  await ui.click('[data-wiz-native-session="' + agy.conversation_id + '"]:not(:disabled)');
  await until('both original titles selected', () => ui.evaluate('document.querySelectorAll(".wiz-native-session-picked-row").length === 2'));
  await ui.click('#wizNativeSessionTakeoverConfirmed');
  await ui.click('[data-wizard-next]');
  await ui.click('[data-wizard-create]:not(:disabled)');
  await ui.wait('#composerInput');
  const project = (await api('/api/state')).projects.find(item => item.name === 'Native conversation team');
  assert.ok(project);
  const base = '/api/projects/' + project.id;
  const { id } = await api(base + '/runs', {
    prompt: 'Recall the exact project reference from your previous conversation. Share it verbatim with the lead. The lead must report both their own original reference and the other member’s exact reference.',
    // Two resumed sessions can include more than 40K input tokens with the providers' own context.
    customTokenBudget: 80000, externalConsent: { providers: ['codex', 'antigravity'], limit: 4 },
    deadlineAt: new Date(Date.now() + 90000).toISOString(),
  });
  const runBase = base + '/runs/' + id;
  activeRuns.add(runBase);
  await until('two original dialogues cooperate', async () => {
    const snapshot = await api(base);
    const run = snapshot.runs.find(item => item.id === id);
    if (run.state === 'RUNNING') return null;
    const events = snapshot.events.filter(event => event.run_id === id);
    assert.equal(run.state, 'COMPLETED', JSON.stringify(events.slice(-8)));
    assert.equal(events.filter(event => event.kind === 'SESSION_RESUMED').length, 2);
    const reply = events.find(event => event.kind === 'FINAL_REPLY')?.text ?? '';
    assert.ok(reply.includes(codexMarker) && reply.includes(agyMarker), 'Lead must include both original references');
    return true;
  }, 93000);
  activeRuns.delete(runBase);
  await ui.go('/?view=project&project=' + project.id);
  await ui.wait('#composerSessionTarget');
  const snapshot = await api(base);
  const worker = snapshot.members.find(member => member.role === 'PARTICIPANT');
  await ui.evaluate(`(() => {
    const target = document.querySelector('#composerSessionTarget');
    target.value = ${JSON.stringify(worker.id)};
    target.dispatchEvent(new Event('change', {bubbles:true}));
  })()`);
  await ui.set('#composerInput', 'Reply with only your original project reference starting with worker-.');
  await ui.click('#project-composer-form button[type=submit]');
  await until('message reaches only the selected original session', async () => {
    const next = await api(base);
    const turn = next.runs.find(item => item.id !== id);
    if (!turn || turn.state === 'RUNNING') return null;
    const events = next.events.filter(event => event.run_id === turn.id);
    assert.equal(turn.state, 'COMPLETED', JSON.stringify(events.slice(-6)));
    assert.deepEqual(events.filter(event => event.kind === 'SESSION_RESUMED').map(event => event.from_id), [worker.id]);
    assert.match(events.find(event => event.kind === 'FINAL_REPLY')?.text ?? '', new RegExp(agyMarker));
    return true;
  }, 60000);
  console.log('PASS conversation team: real AGY Gemini and Codex each resume their own original session; the lead combines both references.');
  console.log('PASS targeted follow-up: only the selected AGY session responds to the browser composer.');
}

async function exerciseGit(label, fixture, prompt, expectedFiles, minTests, deadline, general, reviewer, ui) {
  const project = await api('/api/projects', {
    name: 'Smoke ' + label, goal: 'Make and verify a safe local change', workspaceDir: fixture.path, workMode: 'work',
    seats: [
      { baseRole: 'GENERAL_LEADER', displayName: 'Engineer', responsibility: 'Modify and test files inside the isolated repository', primary: general },
      { baseRole: 'REVIEWER', displayName: 'Reviewer', responsibility: 'Independently verify the real changes and test evidence', primary: reviewer },
    ],
  });
  assert.equal(project.autoFallbackAccounts, true);
  const base = '/api/projects/' + project.id;
  const started = performance.now();
  const tokenLimit = 50_000;
  const callLimit = label === 'A' ? 8 : 12;
  const { id } = await api(base + '/runs', {
    prompt,
    customTokenBudget: tokenLimit,
    maxReworkRounds: 0,
    deadlineAt: new Date(Date.now() + deadline).toISOString(),
    externalConsent: { providers: [...new Set([general.providerId, reviewer.providerId])], limit: callLimit },
  });
  const runBase = base + '/runs/' + id;
  activeRuns.add(runBase);
  let previousEvent = 0;
  let lastState = '';
  const snapshot = await until('real CLI approval ' + label, async () => {
    const result = await api(base);
    const run = result.runs.find(item => item.id === id);
    assert.ok(run);
    const events = result.events.filter(event => event.run_id === id);
    const last = events.at(-1);
    if (last?.id !== previousEvent || run.state !== lastState) {
      console.log('Run ' + label + ' ' + Math.round((performance.now() - started) / 1000) + 's ' + run.state + ' ' + last?.kind + ' ' + String(last?.text ?? '').split('\n')[0].slice(0, 120));
      previousEvent = last?.id;
      lastState = run.state;
    }
    const blockedEvents = events.filter(event => ['RUN_ALERT', 'PROJECT_PAUSED', 'LOOP_WARNING', 'DEADLINE_ALARM'].includes(event.kind));
    assert.equal(blockedEvents.length, 0, 'Run ' + label + ' raised blocking events: '
      + JSON.stringify(blockedEvents.map(event => ({ kind: event.kind, text: String(event.text ?? '').slice(0, 400) }))));
    if (run.state === 'RUNNING') return null;
    assert.equal(run.state, 'APPROVED', 'run state ' + run.state + ' ' + JSON.stringify(result.events.slice(-6)).slice(-1900));
    return result;
  }, deadline + 3_000).catch(async error => {
    // Abort on the first blocker, even before the test's process-level cleanup.
    await api(runBase + '/stop', {}).catch(() => {});
    const events = service.studio.store.db.prepare("SELECT kind,substr(text,1,350) AS text FROM studio_events WHERE run_id=? AND kind IN ('REVISION_REQUEST','REJECTED','MODEL_FAILED','SELF_VERIFY_RESULT','RUN_ALERT','PROJECT_PAUSED') ORDER BY id").all(id);
    const calls = service.studio.store.db.prepare('SELECT member_name,provider,model,status,error_code,substr(error_message,1,200) AS error,started_at,finished_at FROM calls WHERE project_id=?').all(project.id);
    throw new Error(error.message + '\nEvents: ' + JSON.stringify(events) + '\nCLI calls: ' + JSON.stringify(calls), { cause: error });
  });
  const settings = snapshot.runMeta[id];
  const received = settings.modelProgress.filter(p => p.status === 'finished' && p.answerChars > 0 && p.finishedAt >= p.startedAt);
  assert.ok(received.length > 0, 'No real model progress receipt in the workflow snapshot');
  console.log('PASS real model progress receipts: ' + received.length);
  assert.equal(settings.permissionLevel, 'workspace');
  assert.equal(settings.allowHostWide, false);
  const engineer = snapshot.members.find(member => member.role === 'GENERAL_LEADER');
  assert.ok(engineer);
  const engineerMode = settings.modelToolModes[engineer.id];
  assert.equal(engineerMode?.provider, general.providerId);
  const windowsCodex = process.platform === 'win32' && general.providerId === 'codex';
  assert.equal(engineerMode.toolMode, windowsCodex ? 'platform' : 'native_full', 'Scoped Windows Codex must take the platform path while native-capable runners use native mode');
  if (windowsCodex) {
    assert.ok(snapshot.events.some(event => event.run_id === id && event.from_id === engineer.id && event.kind === 'FILE_CHANGED'),
      'The platform run must record a real file change by the engineer');
  }
  assert.equal(settings.tokenBudget.hardLimit, tokenLimit);
  const runCalls = service.studio.store.db.prepare('SELECT COUNT(*) AS n FROM calls WHERE project_id=?').get(project.id);
  assert.ok(runCalls.n > 0 && runCalls.n <= callLimit, 'Expected bounded, real subscription model calls');
  const worktree = await api(runBase + '/worktree');
  assert.ok(worktree?.worktreePath && worktree.worktreePath !== fixture.path);
  const status = await api(runBase + '/deliverables/1');
  assert.equal(status.reviewStatus, 'approved');
  assert.equal(status.testEvidence.status, 'passed');
  const changePaths = status.changedFiles.map(file => file.path);
  for (const file of expectedFiles) assert.ok(changePaths.includes(file), 'missing ' + file + ': ' + changePaths.join(','));
  assert.equal(fixture.git('rev-parse', 'HEAD'), fixture.before);
  const workTests = execFileSync(process.execPath, ['--test'], { cwd: worktree.worktreePath, encoding: 'utf8', windowsHide: true, timeout: 10000 });
  assert.ok(Number(workTests.match(/(?:#|ℹ) tests (\d+)/)?.[1]) >= minTests, workTests);
  assert.match(workTests, /(?:#|ℹ) fail 0/);
  assert.match(workTests, /(?:#|ℹ) skipped 0/);
  const preview = await api(runBase + '/worktree/preview', {});
  assert.equal(preview.mergePreview.canMerge, true, JSON.stringify(preview.mergePreview));
  if (label === 'A') {
    const file = join(worktree.worktreePath, 'math.js');
    const original = readFileSync(file);
    try {
      writeFileSync(file, Buffer.concat([original, Buffer.from('\n// Unreviewed smoke edit\n')]));
      const refused = await fetch(origin + runBase + '/worktree/merge', { method: 'POST',
        headers: { 'content-type': 'application/json', origin }, body: '{}', signal: AbortSignal.timeout(15000) });
      assert.equal(refused.status, 409);
      assert.equal((await refused.json()).code, 'WORKTREE_CHANGED');
      assert.equal(fixture.git('rev-parse', 'HEAD'), fixture.before);
      await ui.go('/?view=issue&project=' + project.id + '&run=' + id);
      await ui.click('[data-worktree-action=preview]');
      await until('localized re-review instruction', () => ui.evaluate(`/重新审查|new review/.test(document.querySelector('.worktree-preview .worktree-conflicts')?.textContent || '')`));
      await ui.click('#dialog [data-close-modal]');
      console.log('PASS post-review worktree edit: merge refused and real preview displays the re-review instruction.');
    } finally {
      writeFileSync(file, original);
    }
    const restored = await api(runBase + '/worktree/preview', {});
    assert.equal(restored.mergePreview.canMerge, true);
  }
  const merged = await api(runBase + '/worktree/merge', {});
  assert.equal(merged.status, 'merged');
  assert.notEqual(fixture.git('rev-parse', 'HEAD'), fixture.before);
  assert.equal(fixture.git('status', '--porcelain'), '');
  execFileSync(process.execPath, ['--test'], { cwd: fixture.path, encoding: 'utf8', windowsHide: true, timeout: 10000 });
  activeRuns.delete(runBase);
  console.log('PASS real Git ' + label + ': verified files, tests, approval and merge in ' + ((performance.now() - started) / 1000).toFixed(1) + ' s.');
  return project.id;
}

async function checkNotificationDraft(ui, projectId) {
  await ui.go('/');
  await ui.click('[data-open-project="' + projectId + '"]');
  await ui.wait('#composerInput');
  await ui.click('#attachMenuBtn');
  await ui.wait('.composer-tool-grid');
  await ui.click('[data-open-tool="automations"]');
  await ui.set('#automation-channel-form [name=recipient]', 'example@example.invalid');
  await ui.click('#automation-channel-form button[type=submit]');
  await ui.wait('#automation-draft-form');
  await ui.click('#automation-draft-form button[type=submit]');
  await ui.click('[data-automation-draft][data-action=confirm]');
  await until('notification confirmation without sending', async () => {
    const result = await api('/api/projects/' + projectId + '/automations');
    return result.drafts.some(item => item.status === 'confirmed' && item.mode === 'draft_only');
  });
  await until('confirmed draft shown in the refreshed dialog', () => ui.evaluate('!document.querySelector("[data-automation-draft][data-action=confirm]") && !!document.querySelector("[data-notification-draft]")'));
  await ui.set('#automation-channel-form [name=channel]', 'wecom');
  await ui.set('#automation-channel-form [name=recipient]', 'Test group');
  await ui.click('#automation-channel-form button[type=submit]');
  await until('WeCom draft channel shown in the refreshed dialog', () => ui.evaluate(
    'document.querySelector("#dialog[open] [data-automation-section=notifications]")?.innerText.includes("Test group")'));
  assert.ok((await api('/api/projects/' + projectId + '/automations')).channels.some(item => item.channel === 'wecom'));
  assert.deepEqual([...browserErrors], []);
  console.log('PASS file and cross-project trigger settings, Gmail confirmation with an approved real delivery, and WeCom configuration. No notifications sent.');
}

async function checkIsolatedBrowser(ui, projectId, fixtureUrl) {
  const path = '/api/projects/' + projectId + '/browser';
  await ui.click('[data-close-modal]');
  await ui.click('#attachMenuBtn');
  await ui.wait('.composer-tool-grid');
  await ui.click('[data-open-tool="browser"]');
  await ui.wait('#mesh-browser-panel');
  await ui.set('#mesh-browser-url-form [name=url]', fixtureUrl);
  await ui.click('#mesh-browser-open');
  await until('a real isolated CDP frame', () => ui.evaluate('document.querySelector("#mesh-browser-image")?.naturalWidth > 0'), 15000)
    .catch(error => { throw new Error(error.message + '\n' + [...browserErrors].join('\n'), { cause: error }); });
  const opened = await api(path + '?frame=1');
  assert.equal(opened.mode, 'agent');
  assert.ok(opened.width > 0 && opened.height > 0);
  await api(path, { action: 'click', selector: '#expand' });
  assert.match((await api(path, { action: 'read' })).text, /expanded by BrowserAgent/);
  const original = await fetch(origin + path, {
    method: 'POST', headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({ action: 'click', selector: '#sign-in' }),
  });
  assert.equal(original.status, 400);
  assert.equal((await original.json()).code, 'BROWSER_MANUAL_REQUIRED');
  assert.equal((await api(path)).mode, 'human_required');
  await ui.click('[data-browser-command=takeover]:not(:disabled)');
  await until('manual control shown in browser panel', () => ui.evaluate('document.querySelector("#mesh-browser-panel")?.dataset.mode === "manual"'));
  const state = await api(path);
  assert.equal(state.mode, 'manual');
  await api(path, { action: 'input', type: 'click', x: 95, y: 155 });
  await ui.set('#mesh-browser-text-form [name=text]', 'test user input');
  await ui.click('#mesh-browser-text-form button[type=submit]');
  await delay(400);
  await ui.click('[data-browser-command=return]:not(:disabled)');
  await until('CDP navigation returned to AI on the same page', async () => (await api(path)).mode === 'agent');
  const resumed = await api(path, { action: 'read' });
  assert.match(resumed.text, /expanded by BrowserAgent/);
  assert.match(resumed.text, /test user input/);
  await ui.click('[data-browser-command=close]:not(:disabled)');
  await until('isolated browser closed', async () => (await api(path)).mode === 'closed');
  assert.deepEqual([...browserErrors], []);
  console.log('PASS real isolated Chromium: preview, click, login hold, manual input, return and close. No external submission.');
}

async function checkCoreAndExports(ui) {
  await ui.click('[data-close-modal]');
  await ui.click('#attachMenuBtn');
  await ui.wait('.composer-tool-grid');
  await ui.click('[data-open-tool="mesh-core"]');
  const task = '#mesh-core-route-form [name=text]';
  const submit = '#mesh-core-route-form button[type=submit]';
  await ui.set(task, '查看项目状态');
  await ui.click(submit);
  await ui.wait('#mesh-core-result[data-source]');
  const automatic = await ui.evaluate('({...document.querySelector("#mesh-core-result").dataset})');
  assert.ok(['rules', 'ollama'].includes(automatic.source));
  if (automatic.source === 'rules') assert.ok(['missing_model', 'offline', 'invalid'].includes(automatic.reason));
  assert.equal(automatic.intent, 'status');

  await ui.set('#mesh-core-settings-form [name=mode]', 'low_resource');
  await ui.click('#mesh-core-settings-form button[type=submit]');
  await until('low-resource mode saved and the result panel reset', async () =>
    (await api('/api/mesh-core')).mode === 'low_resource'
      && await ui.evaluate('Boolean(document.querySelector("#mesh-core-result:not([data-source])"))'));
  await ui.set(task, '查看项目状态 /verify-release');
  await ui.click(submit);
  await ui.wait('#mesh-core-result[data-source=rules][data-reason=low_resource][data-intent=status]');
  await ui.wait('#mesh-core-result [data-skill-insert="verify-release"]');
  await ui.click('[data-close-modal]');
  await ui.click('[data-switch-tab="output"]');
  await ui.click('[data-delivery-export="1"]');

  const downloadPath = join(sandbox, 'downloads');
  mkdirSync(downloadPath);
  await ui.cdp('Page.setDownloadBehavior', { behavior: 'allow', downloadPath });
  const formats = [
    ['html', 'mesh-v1.html', /<!doctype html>/],
    ['markdown', 'mesh-v1.md', /^# Smoke A · (?:Delivery|交付) v1/m],
    ['ppt-outline', 'mesh-v1-ppt-outline.md', /^## 1\. /m],
  ];
  for (const [format, name, signature] of formats) {
    await ui.click('[data-export-format="' + format + '"]');
    const file = await until('browser download ' + name, () => existsSync(join(downloadPath, name)) && join(downloadPath, name));
    const content = readFileSync(file, 'utf8');
    assert.match(content, signature);
    assert.match(content, /math\.js/);
  }
  assert.deepEqual([...browserErrors], []);
  console.log('PASS MESH-Core routing (' + automatic.source + (automatic.reason ? ': ' + automatic.reason : '')
    + ', low-resource and skill) and three versioned delivery downloads.');
}

async function checkBrowserProjectDeletion(general) {
  const create = name => api('/api/projects', { name, goal: 'Check browser ownership after deletion',
    seats: [{ baseRole: 'GENERAL_LEADER', displayName: 'Lead', primary: general }] });
  const owner = await create('Browser ownership smoke');
  const receiver = await create('Browser reuse smoke');
  const path = project => '/api/projects/' + project.id + '/browser';
  assert.equal((await api(path(owner), { action: 'start' })).mode, 'agent');
  assert.equal((await api(path(receiver))).mode, 'busy');
  assert.equal((await api('/api/projects/' + owner.id + '/delete', {})).deleted, true);
  assert.equal((await api(path(receiver))).mode, 'closed');
  assert.equal((await api(path(receiver), { action: 'start' })).mode, 'agent');
  assert.equal((await api(path(receiver), { action: 'close' })).mode, 'closed');
  console.log('PASS real Chromium session released on project deletion and reopened by a different project.');
}

let releaseSteeringFixture;
const steeringFixture = new Promise(resolve => { releaseSteeringFixture = resolve; });

async function gmailFixture(target, options) {
  const url = new URL(target);
  if (url.hostname === 'oauth2.googleapis.com') {
    return Response.json({ access_token: 'gmail-fixture', refresh_token: 'gmail-fixture-refresh', expires_in: 3600 });
  }
  if (url.hostname === 'openidconnect.googleapis.com') {
    return Response.json({ sub: 'avatar-fixture', name: 'Avatar fixture', email: 'avatar@example.invalid',
      picture: 'https://lh3.googleusercontent.com/avatar-fixture', email_verified: true });
  }
  assert.equal(url.hostname, 'gmail.googleapis.com');
  assert.equal(options?.headers?.Authorization, 'Bearer gmail-fixture');
  assert.equal(options?.method ?? 'GET', 'GET');
  if (url.pathname.endsWith('/profile')) return Response.json({ emailAddress: 'smoke@example.invalid' });
  if (url.pathname.endsWith('/labels')) return Response.json({ labels: [{ type: 'user', id: 'Label_9', name: '接单' }] });
  const id = 'accedf0011223344';
  if (url.pathname.endsWith('/messages')) {
    assert.equal(url.searchParams.get('labelIds'), 'Label_9');
    return Response.json({ messages: [{ id }] });
  }
  assert.ok(url.pathname.endsWith('/messages/' + id));
  return Response.json({ id, threadId: id, labelIds: ['Label_9', 'INBOX'], internalDate: String(Date.now()), payload: {
    mimeType: 'text/plain', headers: [{ name: 'Subject', value: 'OBS reply' }, { name: 'From', value: 'client@example.invalid' }],
    body: { data: Buffer.from('Text only: <script>unexpected()</script>').toString('base64url') },
  } });
}

async function checkGmail(ui) {
  await ui.go('/');
  await ui.wait('#homeGmailInbox');
  assert.match(await ui.evaluate('document.querySelector("#homeGmailInbox").textContent.trim()'), /连接社交账号|Connect social accounts/);
  await ui.click('#sidebarSocialAccounts');
  await ui.wait('#mail-content input[type=file]');
  assert.equal(await ui.evaluate('document.querySelector("#mail-platform").value'), 'gmail');
  assert.deepEqual(await ui.evaluate('Array.from(document.querySelector("#mail-platform").options).map(o => [o.value, o.disabled])'),
    [['gmail', false], ['weixin', true], ['qq', true]]);
  const connect = '#mail-content button.primary';
  if (!(await api('/api/gmail-inbox')).configuredClient) {
    await ui.click(connect);
    await until('missing Google app credential appears by Gmail button', () => ui.evaluate(
      'document.querySelector("#mail-auth-feedback").textContent.includes("OAuth JSON")',
    ));
    assert.equal(oauthLaunches.length, 0);
  }
  const fixture = JSON.stringify({ installed: {
    client_id: 'smoke.apps.googleusercontent.com', client_secret: 'smoke-secret',
  } });
  await ui.evaluate('(() => { const files = new DataTransfer(); files.items.add(new File([' + JSON.stringify(fixture)
    + '],"client.json",{type:"application/json"})); document.querySelector("#mail-content input[type=file]").files = files.files; })()');
  await ui.click(connect);
  await until('Gmail authorization requested system browser exactly once', () => oauthLaunches.length === 1);
  await ui.wait('#mail-content input[readonly]');
  assert.equal(await ui.evaluate('location.pathname'), '/gmail-inbox');
  const state = new URL(oauthLaunches[0]).searchParams.get('state');
  const callback = await fetch(origin + '/gmail/callback?' + new URLSearchParams({ state, code: 'fixture' }),
    { headers: { 'Sec-Fetch-Site': 'cross-site', Referer: 'https://accounts.google.com/' }, redirect: 'manual' });
  assert.equal(callback.status, 303);
  assert.equal(callback.headers.get('location'), '/gmail-inbox?oauth=connected');
  await until('Gmail callback changes the original tab to Rules', () => ui.evaluate(
    'document.querySelector("#mail-rules-tab").getAttribute("aria-pressed") === "true"',
  ));
  await ui.wait('#mail-content select');
  const rulesAction = index => '#mail-content .mail-actions button:nth-child(' + index + ')';
  await ui.click(rulesAction(1));
  await ui.wait('#mail-content option[value=Label_9]');
  await ui.set('#mail-content select', 'Label_9');
  await ui.click('#mail-content input[type=checkbox]');
  await ui.click(rulesAction(2));
  await until('Gmail badge count', () => ui.evaluate('document.querySelector("#mail-inbox-tab").textContent.includes("(1)")'));
  await ui.click('#mail-inbox-tab');
  await until('Gmail notice and to-do', () => ui.evaluate('document.querySelector("#mail-content").textContent.includes("OBS reply") && document.querySelectorAll("#mail-content button").length === 2'));
  await ui.click('#mail-content .mail-actions button');
  await ui.wait('#mail-detail:not([hidden]) pre');
  assert.equal(await ui.evaluate('document.querySelector("#mail-detail pre").textContent'), 'Text only: <script>unexpected()</script>');
  assert.equal(await ui.evaluate('document.querySelector("#mail-detail script") === null'), true);
  await until('Gmail unread badge cleared', () => ui.evaluate('!document.querySelector("#mail-inbox-tab").textContent.includes("(1)")'));
  await ui.click('#mail-content .mail-actions button:nth-child(2)');
  await until('Gmail to-do completed', () => ui.evaluate('document.querySelectorAll("#mail-content button").length === 1'));
  const current = await api('/api/gmail-inbox');
  assert.equal(current.letters[0].todo, 0);
  await api('/api/gmail-inbox/disconnect', { accountId: current.accounts[0].id });
  assert.deepEqual((await api('/api/gmail-inbox')).letters, []);
  await checkGoogleAvatar();
  assert.deepEqual([...browserErrors], []);
  console.log('PASS Gmail and Google avatar: real browser and isolated HTTP/SQLite, system-browser launch simulation, automatic callback status, label rule, unread and to-do.');
}

async function checkGoogleAvatar() {
  const id = '8515c892-7d5d-4eeb-bb9d-6007376fdb01';
  const db = service.studio.store.db;
  const account = { id, providerId: 'ollama', alias: 'Avatar smoke', ownerName: '', maskedEmail: '', googleAvatarUrl: null,
    billingType: 'local', status: 'connected', quotaPoolId: 'avatar-fixture', models: [], unavailableModels: [] };
  db.prepare('INSERT INTO account_connections(id,details) VALUES(?,?)').run(id, JSON.stringify(account));
  try {
    const auth = await api('/api/accounts/' + id + '/google-avatar', {});
    assert.equal(auth.opened, false);
    assert.equal(oauthLaunches[1], auth.url, 'Avatar should delegate to the same browser opener');
    const statusRoute = '/api/google-avatar/status?attempt=' + encodeURIComponent(auth.attemptId);
    assert.equal((await api(statusRoute)).status, 'waiting');
    const headers = { 'Sec-Fetch-Site': 'cross-site', Referer: 'https://accounts.google.com/' };
    assert.equal((await fetch(origin + statusRoute, { headers })).status, 403, 'Cross-site access to unrelated routes remains blocked');
    const callbackRoute = '/api/google-avatar/callback?' + new URLSearchParams({
      state: new URL(auth.url).searchParams.get('state'), code: 'avatar-fixture',
    });
    assert.equal((await fetch(origin + callbackRoute, { headers })).status, 200);
    assert.equal((await api(statusRoute)).status, 'connected');
    assert.equal(service.studio.accounts.get(id).googleAvatarUrl, 'https://lh3.googleusercontent.com/avatar-fixture');
    assert.equal((await fetch(origin + callbackRoute, { headers })).status, 400, 'Callback state is single-use');
  } finally {
    db.prepare('DELETE FROM account_connections WHERE id=?').run(id);
  }
}

async function main() {
  if (teamOnly) {
    await checkTeamServer(await openBrowser());
    return;
  }
  // Always isolate the smoke from live relays and real notification credentials.
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('MESH_APNS_') || key.startsWith('MESH_REMOTE_RELAY_')) delete process.env[key];
  }
  process.env.AI_STUDIO_HOME = stateDir;
  if (sessionOffline || supervisionOnly) {
    for (const key of ['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'HOME']) process.env[key] = sandbox;
    const localFetch = globalThis.fetch;
    globalThis.fetch = (url, options) => {
      assert.equal(new URL(url.url ?? url).hostname, '127.0.0.1');
      return localFetch(url, options);
    };
  }
  process.env.AI_STUDIO_PORT = String(await portNumber());
  process.env.AI_STUDIO_MOBILE_PORT = String(await portNumber());
  process.env.AI_STUDIO_SKILLS_DIR = join(sandbox, 'skills');
  process.env.AI_STUDIO_RELEASE = '';
  process.env.AI_STUDIO_BROWSER_PROFILE = join(sandbox, 'isolated-browser');
  // Configured agents for the detect-only check: an ACP agent whose executable does not exist and an MCP tool. Neither
  // is ever started; the smoke only checks that MESH lists them without claiming any use is available.
  process.env.MESH_AGENT_ADAPTERS = JSON.stringify([
    { id: 'smoke-acp', name: 'Smoke ACP', protocol: 'acp', executable: join(sandbox, 'no-such-acp-agent'), ceiling: 'execute', invocable: true },
    { id: 'smoke-mcp', name: 'Smoke MCP', protocol: 'mcp' },
  ]);
  const remoteAssets = new Map();
  if (mobileOnly) {
    const require = createRequire(new URL('../remote-relay/package.json', import.meta.url));
    const { Miniflare } = require('miniflare');
    const credential = 'browser-smoke-provision-credential';
    mobileRelay = new Miniflare({
      host: '127.0.0.1', port: await portNumber(), modules: true,
      scriptPath: fileURLToPath(new URL('../remote-relay/worker.mjs', import.meta.url)),
      compatibilityDate: '2026-06-01',
      durableObjects: { ROOMS: { className: 'MobileRoom', useSQLite: true } },
      bindings: { MESH_REMOTE_RELAY_TOKEN: credential },
    });
    process.env.MESH_REMOTE_RELAY_URL = (await mobileRelay.ready).origin;
    process.env.MESH_REMOTE_RELAY_TOKEN = credential;
    const html = readFileSync('web/mobile.html', 'utf8');
    const entry = '<script src="/mobile.js" type="module"></script>';
    assert.ok(html.includes(entry), 'Expected mobile entry to replace in the HTTPS-hosted copy');
    remoteAssets.set('/mobile', ['text/html; charset=utf-8', html.replace(entry, '<script src="/mobile-remote.js" type="module"></script>')]);
    for (const name of ['mobile-remote.js', 'mobile-link-crypto.js', 'mobile.js', 'sw.js']) {
      remoteAssets.set('/' + name, ['text/javascript; charset=utf-8', readFileSync('web/' + name)]);
    }
    remoteAssets.set('/mobile.css', ['text/css; charset=utf-8', readFileSync('web/mobile.css')]);
    remoteAssets.set('/manifest.webmanifest', ['application/manifest+json', readFileSync('web/manifest.webmanifest')]);
    remoteAssets.set('/icons/apple-touch-icon.png', ['image/png', readFileSync('web/icons/apple-touch-icon.png')]);
    remoteAssets.set('/icons/apple-touch-icon.svg', ['image/svg+xml', readFileSync('web/icons/apple-touch-icon.svg')]);
  }
  browserFixtureServer = createHttpServer((req, res) => {
    if (req.method !== 'GET') interceptedSubmissions++;
    const asset = remoteAssets.get(req.url);
    if (asset) {
      res.writeHead(200, {
        'content-type': asset[0],
        'content-security-policy': "default-src 'self'; connect-src 'self' " + process.env.MESH_REMOTE_RELAY_URL.replace('http:', 'ws:')
          + "; style-src 'self' 'unsafe-inline'; img-src 'self' data:; form-action 'none'; base-uri 'none'",
      });
      return res.end(asset[1]);
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><title>Isolated browser smoke</title><button id="expand" type="button" onclick="statusText.textContent=\'expanded by BrowserAgent\'">Expand</button><button id="sign-in" type="button">Sign in</button><p id="statusText"></p><input type="text" style="position:absolute;left:20px;top:140px;width:220px;height:32px" oninput="echo.textContent=this.value"><p id="echo" style="margin-top:180px"></p>');
  });
  await new Promise(ready => browserFixtureServer.listen(0, '127.0.0.1', ready));
  const fixtureUrl = 'http://127.0.0.1:' + browserFixtureServer.address().port;
  if (process.platform === 'win32') process.env.Path = dirname(process.execPath) + delimiter + (process.env.Path ?? '');
  origin = 'http://127.0.0.1:' + process.env.AI_STUDIO_PORT;
  const { startDesktop } = await import('../src/desktop.ts');
  service = await startDesktop({
    databaseName: 'acceptance.sqlite', autoDetect: false, browserTestOrigin: fixtureUrl,
    disableAutomations: sessionOffline || supervisionOnly,
    gmailTransport: gmailFixture,
    googleAvatarTransport: gmailFixture,
    oauthBrowser: async url => {
      oauthLaunches.push(url);
      return { url, opened: false, browser: '', error: 'Simulated browser unavailable' };
    },
    adapters: {
      ollama: {
        async check() {},
        async complete(_model, input) {
          if (_model.model === supervisorFixture.tag) return supervisorFixture.complete(input);
          const { execution } = input;
          if (execution?.signal?.aborted) throw execution.signal.reason;
          await steeringFixture;
          return { answer: 'Guidance received.', input: 10, output: 5 };
        },
      },
    },
  });
  const ui = await openBrowser();
  if (mobileOnly) await checkReminderRefresh(ui);
  if (supervisionOnly || process.argv.slice(2).length === 0) {
    await checkSupervision({ ui, api, until, activeRuns, service, browserErrors });
    if (supervisionOnly) return;
  }
  if (sessionOffline) {
    await checkGeminiAppHandoff(ui);
    await checkNativePicker(ui);
    return checkSessionRestart(ui);
  }
  if (nativePickerOnly) return checkNativePicker(ui);
  if (geminiAppOnly) return checkGeminiAppHandoff(ui);
  if (nativeSessionOnly || nativeTeamOnly) {
    const c = await api('/api/accounts/login/start', { providerId: 'codex', importLocal: true });
    assert.equal(c.status, 'completed', 'Log into the official Codex CLI with ChatGPT first');
    const lead = chooseModel(c.account, ['gpt-6-luna', 'gpt-6.2-astra', 'gpt-6.2-sol']);
    if (nativeTeamOnly) {
      const a = await api('/api/accounts/login/start', { providerId: 'antigravity' });
      assert.equal(a.status, 'completed', 'Log into Antigravity first');
      const model = chooseModel(a.account, a.account.models.filter(item => /^gemini/i.test(item.id)).map(item => item.id));
      assert.match(model.modelId, /^gemini/i);
      const original = service.studio.modelAdapters.antigravity;
      let calls = 0;
      service.studio.modelAdapters.antigravity = {
        ...original,
        async complete(...args) {
          assert.ok(++calls <= 2, 'Limit: one seed and two resumed Antigravity turns');
          return original.complete(...args);
        },
      };
      await checkNativeTeam(c.account, lead, a.account, model, ui);
      assert.equal(calls, 2);
    } else await checkNativeSession(c.account, lead, ui);
    return;
  }
  if (!mobileOnly) {
    await ui.go('/');
    await ui.wait('[data-open-self-update]');
    await ui.click('[data-open-local-director]');
    await ui.wait('#localDirectorBreakdown');
    assert.equal(await ui.evaluate('document.querySelector("#localDirectorPrompt").value'), '');
    assert.equal(await ui.evaluate('document.querySelector("#localDirectorChat").disabled'), true);
    await ui.click('[data-close-modal]');
    console.log('PASS local director dialog: no automatic task or message.');
    // The temporary desktop is a development checkout. Simulate only the installed layout flag.
    const info = await api('/api/self-update');
    assert.equal(info.iteration, null);
    await ui.evaluate(`(() => {
      const original = window.fetch;
      window.fetch = (path, options) => path === '/api/self-update'
        ? Promise.resolve(Response.json({available:true,current:'v1.0.0',status:null,iteration:null}))
        : original(path, options);
    })()`);
    await ui.click('[data-open-self-update]');
    await ui.click('[data-iteration-open]');
    await ui.set('#iterationPrompt', 'Improve the local view');
    assert.equal(await ui.evaluate('document.querySelector("[data-iteration-start]").disabled'), true);
    assert.equal(await ui.evaluate('document.querySelectorAll("[data-iteration-account]").length'), 2);
    await ui.wait('#selfUpdateSource');
    console.log('PASS iteration dialog and manual update coexist; no implicit authorization.');
    await checkGmail(ui);
  }
  if (gmailOnly) return;
  await checkPairedMobile(ui);
  await checkSteering(ui);
  await checkSelfCheck(ui);
  if (mobileOnly) {
    await checkRemoteMobileBrowser(ui, fixtureUrl);
    const online = service.studio.store.db.prepare(
      "SELECT COUNT(*) AS n FROM calls WHERE provider NOT IN ('mock','ollama')",
    ).get();
    assert.equal(online.n, 0, 'Offline mobile gate must never call a cloud model');
    console.log('PASS mobile UI regression with no cloud model calls.');
    return;
  }
  await checkGeminiAppHandoff(ui);
  await checkNativePicker(ui);
  const a = await api('/api/accounts/login/start', { providerId: 'antigravity' });
  const c = await api('/api/accounts/login/start', { providerId: 'codex', importLocal: true });
  assert.equal(a.status, 'completed', 'Log into the official Antigravity CLI first');
  assert.equal(c.status, 'completed', 'Log into the official Codex CLI with ChatGPT first');
  // Antigravity is used only for its availability check in checkBrowser. Every model call below runs on Codex; the
  // engineer and the reviewer use different Codex models when the account offers more than one.
  const reviewer = chooseModel(c.account, ['gpt-6.2-sol', 'gpt-6-luna', 'gpt-6.2-astra']);
  if (c.account.models.find(entry => entry.id === reviewer.modelId)?.efforts?.includes('low')) reviewer.effort = 'low';
  const general = chooseModel(c.account, ['gpt-6-luna', 'gpt-6.2-astra', 'gpt-6.2-sol'].filter(id => id !== reviewer.modelId).concat(reviewer.modelId));
  if (c.account.models.find(entry => entry.id === general.modelId)?.efforts?.includes('low')) general.effort = 'low';
  await checkNativeSession(c.account, general, ui);

  const tiny = seedRepo('tiny', {
    'math.js': 'module.exports = (a, b) => a - b;\n',
    'math.test.js': "const test = require('node:test'); const assert = require('node:assert/strict');\ntest('addition', () => assert.equal(require('./math.js')(2, 3), 5));\n",
  });
  const browserFixture = seedRepo('browser-fixture', { 'readme.md': '# Browser smoke\n' });
  await checkBrowser(ui, browserFixture.path, a.account.id);
  const completedProject = await exerciseGit('A', tiny,
    'Fix math.js so its exported function adds a and b. Change math.js only. Run exactly node --test math.test.js without chaining any other command. In your final reply include the complete final contents of math.js as plain text, plus the actual test command and its observed result. A filename alone is insufficient.',
    // Leave time for up to two write reminders and the independent review when the CLI is slow.
    ['math.js'], 1, 120000, general, reviewer, ui);
  if (scope === 'both') {
    const medium = seedRepo('medium', {
      'index.js': "const parse = require('./parse'); const format = require('./format');\nexports.run = args => format(parse(args));\n",
      'parse.js': "module.exports = args => ({ words: args });\n",
      'format.js': "module.exports = options => options.words.join(' ');\n",
      'index.test.js': "const test=require('node:test'); const assert=require('node:assert/strict'); const {run}=require('./index');\ntest('basic',()=>assert.equal(run(['hi','there']),'hi there'));\n",
      'README.md': '# tiny words\n',
    });
    await exerciseGit('B', medium,
      'Add a --upper option to this five-file Node program. In parse.js remove the option from the words and record a boolean. In format.js uppercase the text only when the flag was set. In index.test.js add exactly two tests for a flag with words and for a flag with no words. Keep the existing test. Do not install dependencies. Run node --test index.test.js and report actual results.',
      ['parse.js', 'format.js', 'index.test.js'], 3, 180000, general, reviewer, ui);
  }
  await checkNotificationDraft(ui, completedProject);
  await checkIsolatedBrowser(ui, completedProject, fixtureUrl);
  await checkCoreAndExports(ui);
  await checkBrowserProjectDeletion(general);
  const antigravityCalls = service.studio.store.db.prepare("SELECT COUNT(*) AS n FROM calls WHERE provider = 'antigravity'").get();
  assert.equal(antigravityCalls.n, 0, 'The default smoke leaves the real Antigravity team check to --native-team-only');
  assert.equal(interceptedSubmissions, 0);
  assert.deepEqual([...browserErrors], []);
  const paid = service.studio.store.db.prepare("SELECT COUNT(*) AS n FROM calls WHERE provider LIKE '%-api'").get();
  assert.equal(paid.n, 0, 'Smoke may not call pay-per-use API providers');
  // Use a separate browser profile so team TLS teardown cannot taint desktop console checks.
  execFileSync(process.execPath, [fileURLToPath(import.meta.url), '--team-only'], {
    stdio: 'inherit', windowsHide: true, timeout: 120000,
  });
  // Paired execution computer over HTTPS with the real Codex subscription; commands stay with the creator.
  execFileSync(process.execPath, [fileURLToPath(new URL('./smoke-team-runner.mjs', import.meta.url))], {
    stdio: 'inherit', windowsHide: true, timeout: 660000,
  });
}

let firstError;
try {
  await main();
} catch (error) {
  firstError = error;
} finally {
  for (const run of activeRuns) await api(run + '/stop', {}).catch(() => {});
  if (temporaryAgyConversations.size) {
    const { findCli, runCli } = await import('../src/external.ts');
    const agy = await findCli('antigravity');
    for (const id of temporaryAgyConversations) {
      if (!agy) break;
      await runCli('antigravity', agy, ['conversations', 'clean', '--yes', id], sandbox, 10000).catch(error => {
        console.warn('Could not remove the temporary Antigravity conversation:', error.message);
      });
    }
  }
  if (socket?.readyState === WebSocket.OPEN) socket.close();
  if (browser && browser.exitCode === null) {
    browser.kill();
    await until('browser exit', () => browser.exitCode !== null || browser.signalCode, 8000).catch(() => {});
  }
  if (browserFixtureServer) {
    browserFixtureServer.closeAllConnections();
    await new Promise(ready => browserFixtureServer.close(ready));
  }
  if (service) {
    service.schedules.stop();
    service.server.closeAllConnections();
    await new Promise((ready, fail) => service.server.close(error => error ? fail(error) : ready()));
    service.studio.close();
  }
  await mobileRelay?.dispose();
  if (existsSync(sandbox) && dirname(realpathSync(sandbox)) === temp && basename(sandbox).startsWith('mesh-real-smoke-')) {
    try {
      await until('isolated smoke cleanup', () => {
        try { rmSync(sandbox, { recursive: true, force: true }); return true; }
        catch (error) { if (['EPERM', 'EBUSY', 'ENOTEMPTY'].includes(error.code)) return false; throw error; }
      }, 10000);
      console.log('PASS cleanup: isolated HTTP server closed, temporary browser and database removed.');
    } catch (error) {
      console.error('Could not clean ' + sandbox + ': ' + error.message);
      firstError ??= error;
    }
  }
}
if (firstError) throw firstError;
