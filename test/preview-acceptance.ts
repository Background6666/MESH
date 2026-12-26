import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { startDesktop } from '../src/desktop.ts';
import { StudioError } from '../src/types.ts';
import type { ModelAdapter } from '../src/models.ts';
import { BUDGET_OPTIONS } from '../web/demo-data.js';

const port = Number(process.env.AI_STUDIO_PORT);
const home = process.env.AI_STUDIO_HOME;
const chromium = process.env.AI_STUDIO_TEST_CHROMIUM;
assert.ok(home && /[\\/]preview-data(?:-v0\.(?:7\.1|8\.[23]))?[\\/]?$/.test(home) && [41845, 41847, 41848, 41849].includes(port) && chromium,
  'Acceptance requires an isolated preview directory, a preview port, and a Chromium executable.');
const origin = `http://127.0.0.1:${port}`;
const suffix = randomUUID().slice(0, 8);
const calls: string[] = [];
const primary: ModelAdapter = { async check() {}, async complete() {
  calls.push('primary');
  throw new StudioError('MODEL_QUOTA', '验收模拟：主账号额度耗尽。');
} };
const backup: ModelAdapter = { async check() {}, async complete(_model, { prompt }) {
  calls.push('backup');
  await delay(600);
  if (prompt.includes('双边耗尽')) throw new StudioError('MODEL_QUOTA', '验收模拟：备用额度也耗尽。');
  return { answer: '验收模拟供应商 · 备用已完成交付。', input: 18, output: 15 };
} };
const permissions: ModelAdapter = { async check() {}, async complete(_model, { prompt }) {
  if (prompt.includes('逐步回滚冲突验收')) {
    return { answer: '<<<STUDIO_WRITE path="runtime.txt">>>\npreview test\n<<<END_STUDIO_WRITE>>>', input: 18, output: 15 };
  }
  if (prompt.includes('公开网页读取不能访问本机') || prompt.includes('公开网页读取仅允许授权')) {
    return { answer: '验收：已拦截本机页面', input: 18, output: 15 };
  }
  if (prompt.includes('调研权限验收')) {
    return { answer: '<<<STUDIO_WEB_FETCH url="http://127.0.0.1/">>>', input: 18, output: 15 };
  }
  const name = prompt.includes('自定义文件权限') ? 'custom.txt' : 'runtime.txt';
  return { answer: '<<<STUDIO_WRITE path="' + name + '">>>\npreview test\n<<<END_STUDIO_WRITE>>>', input: 18, output: 15 };
} };
const { server, studio } = await startDesktop({
  databaseName: 'acceptance-' + suffix + '.sqlite',
  adapters: { codex: primary, 'deepseek-api': backup, 'openai-api': permissions },
  accountServices: {
    async openLogin() {},
    async discover(provider) {
      if (provider === 'openai-api') return { method: '验收模拟供应商', models: [
        { id: 'fixture-mini', name: '验收 GPT Mini', efforts: ['default', 'low'] },
        { id: 'fixture-astra', name: '验收 GPT Astra', efforts: ['default', 'medium', 'high'] },
      ] };
      return { method: '验收模拟供应商', models: [{ id: provider === 'codex' ? 'test-sol' : 'test-backup', name: '验收模型' }] };
    },
    async quota(provider) {
      return { provider, source: 'unavailable', available: null, checkedAt: new Date().toISOString(), resetAt: null, windows: [] };
    },
  },
});
const browser = spawn(chromium, ['--headless=new', '--disable-gpu', '--disable-extensions', '--no-first-run',
  '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
  '--user-data-dir=' + join(home, 'browser-acceptance-' + suffix), 'about:blank'],
  { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
browser.stderr.setEncoding('utf8');

async function post(path: string, payload: object = {}) {
  const response = await fetch(origin + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
  const body = await response.json();
  assert.ok(response.ok, JSON.stringify(body));
  return body;
}

const pending = new Map<number, (response: any) => void>();
const consoleErrors: string[] = [];
let socket: WebSocket | null = null;
let seq = 0;
async function cdp(method: string, params: object = {}) {
  const id = ++seq;
  const response = new Promise<any>((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(method + ' timed out')); }, 6000);
    pending.set(id, value => { clearTimeout(timer); resolve(value); });
  });
  socket!.send(JSON.stringify({ id, method, params }));
  const wire = await response;
  if (wire.error) throw new Error(JSON.stringify(wire.error));
  return wire.result;
}
async function value(expression: string) {
  const remote = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (remote.exceptionDetails) throw new Error(remote.exceptionDetails.exception?.description || remote.exceptionDetails.text);
  return remote.result.value;
}
async function waitFor(expression: string) {
  let lastError: unknown;
  for (let attempt = 0; attempt < 90; attempt++) {
    try {
      const result = await value(expression);
      if (result) return result;
    } catch (error) { lastError = error; }
    await delay(100);
  }
  throw new Error(`Timed out: ${expression} ${lastError ? String(lastError) : ''}`);
}
async function click(selector: string) {
  const q = JSON.stringify(selector);
  await waitFor(`Boolean(document.querySelector(${q}))`);
  await value(`document.querySelector(${q}).click(); true`);
}
async function enterTask(text: string) {
  await waitFor("Boolean(document.querySelector('#composerInput'))");
  await value(`(() => { const input = document.querySelector('#composerInput'); input.value = ${JSON.stringify(text)};
    input.dispatchEvent(new Event('input', { bubbles:true })); document.querySelector('#project-composer-form').requestSubmit(); return true; })()`);
}
async function change(selector: string, next: string) {
  await value(`(() => { const el = document.querySelector(${JSON.stringify(selector)});
    el.value = ${JSON.stringify(next)}; el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
}
async function enterNote(text: string) {
  await value(`(() => { const input = document.querySelector('#memberDmInput'); input.value = ${JSON.stringify(text)};
    input.dispatchEvent(new Event('input', { bubbles:true })); document.querySelector('#member-dm-form').requestSubmit(); return true; })()`);
}

try {
  const portFromBrowser = await new Promise<string>((resolve, reject) => {
    let stderr = '';
    const timer = setTimeout(() => reject(new Error(stderr || 'Chromium debugging failed to start')), 12000);
    browser.stderr.on('data', data => {
      stderr += data;
      const port = stderr.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/)?.[1];
      if (port) { clearTimeout(timer); resolve(port); }
    });
    browser.once('error', reject);
  });
  const targets = await fetch(`http://127.0.0.1:${portFromBrowser}/json/list`).then(response => response.json());
  socket = new WebSocket(targets.find((target: { type: string }) => target.type === 'page').webSocketDebuggerUrl);
  socket.addEventListener('message', event => {
    const message = JSON.parse(String(event.data));
    if (message.id) {
      pending.get(message.id)?.(message);
      pending.delete(message.id);
    } else if (message.method === 'Runtime.exceptionThrown') {
      consoleErrors.push(message.params.exceptionDetails.exception?.description || message.params.exceptionDetails.text);
    } else if (message.method === 'Log.entryAdded' && message.params.entry.level === 'error') {
      consoleErrors.push([message.params.entry.text, message.params.entry.url].filter(Boolean).join(' · '));
    } else if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
      consoleErrors.push(JSON.stringify(message.params.args));
    } else if (message.method === 'Page.javascriptDialogOpening' && message.params.type === 'confirm') {
      void cdp('Page.handleJavaScriptDialog', { accept: true });
    }
  });
  await once(socket, 'open');
  await cdp('Page.enable');
  await cdp('Runtime.enable');
  await cdp('Log.enable');

  const p = await post('/api/accounts/connect', { providerId: 'codex', alias: '验收主账号 ' + suffix });
  const pLive = await post(`/api/accounts/${p.id}/refresh-models`);
  const b = await post('/api/accounts/connect', { providerId: 'deepseek-api', alias: '验收备用 ' + suffix, key: 'acceptance-fixture-key' });
  const project = await post('/api/projects', { name: '主备验收 ' + suffix, goal: '验证授权主备及警报定位', seats: [{
    baseRole: 'GENERAL_LEADER', displayName: '验收总负责', responsibility: '验收本轮流程',
    primary: { providerId: pLive.providerId, accountId: pLive.id, modelId: 'test-sol', effort: 'default' },
    backup: { providerId: b.providerId, accountId: b.id, modelId: 'test-backup', effort: 'default', autoSwitchOnQuota: true, costLimitUsd: 5 },
  }] });
  await cdp('Page.navigate', { url: origin });
  const selector = await waitFor(`Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes(${JSON.stringify(project.name)}))?.outerHTML`);
  assert.ok(selector);
  await value(`Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes(${JSON.stringify(project.name)})).click(); true`);
  await enterTask('跨厂商接力');
  await waitFor("document.querySelector('#main')?.textContent.includes('备用已完成交付')");
  await click('[data-switch-tab="mindmap"]');
  await waitFor(`Boolean([...document.querySelectorAll('.mm-node .acct-avatar-wrap')].find(avatar => avatar.title.includes(${JSON.stringify(b.alias)})))`);
  assert.deepEqual(calls.slice(0, 2), ['primary', 'backup']);
  console.log('PASS 41845: HTTP quota handoff, backup output, and account avatar on the mind map');

  await enterTask('双边耗尽');
  const targetAlert = `[...document.querySelectorAll('[data-jump-alert]')].find(alert => alert.textContent.includes(${JSON.stringify(project.name)}))`;
  await waitFor(`Boolean(${targetAlert})`);
  await value(`(${targetAlert}).click(); true`);
  await waitFor("document.querySelector('.drawer-error-box')?.textContent.includes('备用额度也耗尽')");
  assert.deepEqual(calls.slice(-2), ['primary', 'backup']);
  await click('[data-open-wizard]');
  await click('[data-open-account-picker="general:primary"]');
  await click('[data-connect-tab="mock"]');
  const mock = (await fetch(origin + '/api/accounts').then(res => res.json())).find(account => account.providerId === 'mock');
  const pickMock = `[data-pick-account="${mock.id}"]`;
  if (await value(`Boolean(document.querySelector(${JSON.stringify(pickMock)}))`)) await click(pickMock);
  else await click('[data-close-modal]');
  await click('[data-wizard-next]');
  await waitFor("Boolean(document.querySelector('#wizProjectName'))");
  await value(`(() => {
    const input = document.querySelector('#wizProjectName'); input.value = '界面单人验收 ${suffix}';
    input.dispatchEvent(new Event('input', { bubbles: true })); return true;
  })()`);
  await click('[data-wizard-create]');
  await waitFor(`document.querySelector('.project-topbar h1')?.textContent.includes('界面单人验收 ${suffix}')`);
  await click('[data-switch-tab="output"]');
  await enterTask('仅总负责人执行');
  await waitFor("document.querySelector('#main')?.textContent.includes('执行完成 · 未独立审查')");
  const work = join(home, 'permission-acceptance-' + suffix);
  mkdirSync(work);
  const quotaAccount = await post('/api/accounts/connect', {
    providerId: 'openai-api', alias: '验收配置账号 ' + suffix, key: 'acceptance-fixture-key',
  });
  const permissionProject = await post('/api/projects', { name: '权限私聊验收 ' + suffix, goal: '验收三项 UI 修复', workspaceDir: work, workMode: 'work', seats: [{
    baseRole: 'GENERAL_LEADER', displayName: '权限私聊负责人', responsibility: '验收工作',
    primary: { providerId: quotaAccount.providerId, accountId: quotaAccount.id, modelId: 'fixture-astra', effort: 'medium' },
  }] });
  await cdp('Page.navigate', { url: origin });
  await click('[data-open-wizard]');
  const generalRec = `[data-wiz-pick-rec="GENERAL_LEADER"][data-rec-account="${quotaAccount.id}"]`;
  await waitFor(`document.querySelector(${JSON.stringify(generalRec)})?.dataset.recModel === 'fixture-mini'`);
  assert.ok(await value(`document.querySelector(${JSON.stringify(generalRec)})?.closest('.rec-card').textContent.includes('低')`));
  await click('[data-coordinator-mode="solo"]');
  await waitFor(`document.querySelector(${JSON.stringify(generalRec)})?.dataset.recModel === 'fixture-astra'`);
  await click(generalRec);
  await click('[data-coordinator-mode="team"]');
  await waitFor(`document.querySelector(${JSON.stringify(generalRec)})?.dataset.recModel === 'fixture-mini'`);
  await waitFor("document.querySelector('[data-acct-bind=general][data-slot=primary][data-field=modelId]')?.value === 'fixture-astra'");
  await click('[data-coordinator-mode="solo"]');
  await waitFor(`document.querySelector(${JSON.stringify(generalRec)})?.dataset.recModel === 'fixture-astra'`);
  await click(generalRec);
  await click('[data-wizard-next]');
  await waitFor(`document.querySelector('[data-wiz-pick-rec="PARTICIPANT"][data-rec-account="${quotaAccount.id}"]')?.dataset.recModel === 'fixture-mini'`);
  await click('[data-wizard-cancel]');
  await waitFor(`Array.from(document.querySelectorAll('[data-open-project]')).some(b => b.dataset.openProject === '${permissionProject.id}')`);
  await click(`[data-open-project="${permissionProject.id}"]`);
  await enterTask('当前任务改权限');
  await click('[data-open-run-approval]');
  await waitFor("Boolean(document.querySelector('[data-resolve-approval]'))");
  await click('[data-switch-tab="chat"]');
  await waitFor("Boolean(document.querySelector('#memberDmInput')) && !document.querySelector('#composerInput')");
  await enterNote('只在本轮生效的私聊');
  await waitFor("document.querySelector('.member-chat-messages')?.textContent.includes('只在本轮生效的私聊')");
  await click('[data-switch-tab="output"]');
  await change('#composerPermission', 'workspace');
  await click('[data-apply-run-permission]');
  await waitFor("!document.querySelector('[data-resolve-approval]') && document.querySelector('#main')?.textContent.includes('执行完成 · 未独立审查')");
  assert.equal(readFileSync(join(work, 'runtime.txt'), 'utf8').trim(), 'preview test');

  await change('#composerPermission', 'custom');
  await waitFor("Boolean(document.querySelector('#custom-permission-form [name=file_write]'))");
  await change('#custom-permission-form [name=file_write]', 'allow');
  await click('#custom-permission-form button[type=submit]');
  await enterTask('自定义文件权限');
  await waitFor("document.querySelector('#main')?.textContent.includes('custom.txt')");
  assert.equal(readFileSync(join(work, 'custom.txt'), 'utf8').trim(), 'preview test');

  await change('#composerPermission', 'research');
  await enterTask('调研权限验收');
  await waitFor("document.querySelector('#main')?.textContent.includes('验收：已拦截本机页面')");
  await click('[data-switch-tab="chat"]');
  assert.ok(await value("!document.querySelector('.member-chat-messages').textContent.includes('只在本轮生效的私聊')"));
  await enterNote('跨轮保留的长期说明');
  await waitFor("document.querySelector('.member-chat-messages')?.textContent.includes('跨轮保留的长期说明')");
  await change('#projectRunSelect', (await fetch(origin + '/api/projects/' + permissionProject.id).then(res => res.json())).runs.at(-1).id);
  await waitFor("document.querySelector('.member-chat-messages')?.textContent.includes('只在本轮生效的私聊') && document.querySelector('.member-chat-messages')?.textContent.includes('跨轮保留的长期说明')");
  await enterNote('长记录\n'.repeat(85) + '已滚动到最新消息');
  await waitFor("document.querySelector('.member-chat-messages')?.textContent.includes('已滚动到最新消息')");
  const chatLayout = await value(`(() => {
    const messages = document.querySelector('.member-chat-messages');
    const form = document.querySelector('#member-dm-form');
    return { height: messages.clientHeight, scrollHeight: messages.scrollHeight, scrollTop: messages.scrollTop,
      formBottom: form.getBoundingClientRect().bottom, viewport: innerHeight };
  })()`);
  assert.ok(chatLayout.height > 0 && chatLayout.scrollHeight > chatLayout.height
    && chatLayout.scrollHeight - chatLayout.height - chatLayout.scrollTop < 4
    && chatLayout.formBottom <= chatLayout.viewport + 1, JSON.stringify(chatLayout));
  await click('[data-switch-tab="output"]');
  await change('#composerPermission', 'full_access');
  assert.equal(await value("document.querySelector('#composerHostWide').checked"), false);
  await change('#composerBudget', 'lean');
  const leanBudgetLabel = BUDGET_OPTIONS.find(budget => budget.id === 'lean')!.tokens.toLocaleString('zh-CN');
  await waitFor(`document.querySelector('.composer-budget-preview')?.textContent.includes(${JSON.stringify(leanBudgetLabel)})`);
  await change('#composerPermission', 'workspace');
  writeFileSync(join(work, 'runtime.txt'), 'before rollback acceptance\n');
  await enterTask('逐步回滚冲突验收');
  await waitFor("Boolean(document.querySelector('[data-revert-step]'))");
  const stepWritten = readFileSync(join(work, 'runtime.txt'));
  writeFileSync(join(work, 'runtime.txt'), 'manual edit after AI\n');
  await click('[data-revert-step]');
  await waitFor("document.querySelector('#dialog-title')?.textContent.includes('回滚已停止')");
  assert.ok(await value("document.querySelector('#dialog-body').textContent.includes('runtime.txt')"));
  assert.equal(readFileSync(join(work, 'runtime.txt'), 'utf8'), 'manual edit after AI\n');
  await click('#dialog [data-close-modal]');
  writeFileSync(join(work, 'runtime.txt'), stepWritten);
  await click('[data-revert-step]');
  await waitFor("document.querySelector('#toast')?.textContent.includes('已回滚步骤')");
  assert.equal(readFileSync(join(work, 'runtime.txt'), 'utf8'), 'before rollback acceptance\n');
  console.log('PASS: rollback conflict preserves manual edit in the browser and succeeds after resolution.');
  const binding = { providerId: quotaAccount.providerId, accountId: quotaAccount.id, modelId: 'fixture-astra', effort: 'medium' };
  const audited = await post('/api/projects', { name: '审查异常定位 ' + suffix, goal: '定位被截断历史中的复审结论', seats: [
    { baseRole: 'GENERAL_LEADER', displayName: '总负责人', responsibility: '提交', primary: binding },
    { baseRole: 'REVIEWER', displayName: '验收审查员', responsibility: '核对来源', primary: binding },
  ] });
  const oldRunId = randomUUID();
  const auditedReviewer = studio.members(audited.id).find(member => member.role === 'REVIEWER')!;
  studio.store.atomic(() => {
    const db = studio.store.db;
    const now = new Date().toISOString();
    db.prepare("INSERT INTO studio_runs VALUES (?,?,?,'REJECTED',?,?)").run(oldRunId, audited.id, '简报', '已生成简报', now);
    const add = db.prepare('INSERT INTO studio_events(run_id,from_id,to_id,kind,text,time) VALUES (?,?,NULL,?,?,?)');
    add.run(oldRunId, auditedReviewer.id, 'REJECTED', '复审结论：参考来源被截断。1）补全来源表。2）修复失效链接。', now);
    for (let index = 0; index < 505; index++) add.run(oldRunId, null, 'EVIDENCE_CACHE_HIT', '验收历史填充', now);
  });
  const direct = `/?project=${audited.id}&run=${oldRunId}&view=issue`;
  await cdp('Page.navigate', { url: origin + direct });
  await waitFor("document.querySelector('#run-issue-detail')?.textContent.includes('参考来源被截断')");
  await click('[data-switch-tab="mindmap"]');
  await waitFor(`document.querySelector('[data-select-node="${auditedReviewer.id}"].state-error')?.textContent.includes('独立审查未通过')`);
  await click('.tab-issue-jump');
  await waitFor("document.querySelector('#run-issue-detail')?.textContent.includes('修复失效链接')");
  await click('[data-switch-tab="mindmap"]');
  await click('.run-issue-trigger');
  await waitFor("document.activeElement?.id === 'run-issue-detail'");
  console.log('PASS: reviewer status, deep link and both issue buttons open the durable review reason.');
  console.log('PASS 41845: account-specific model picks, scoped member chat, live approval update, saved custom rules, and public web boundary');
  assert.deepEqual(consoleErrors.filter(entry =>
    !(entry.includes('/revert-step') && /(?:400|409)/.test(entry))), []);
  console.log('PASS 41845: both accounts exhausted, project paused, alert opened the failed node');
  console.log('PASS 41845: wizard created a solo project and delivered an unreviewed result; zero console errors');
} finally {
  socket?.close();
  browser.kill();
  await new Promise<void>(resolve => server.close(() => resolve()));
  studio.close();
}
