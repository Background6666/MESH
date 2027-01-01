import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';

const temp = realpathSync(tmpdir());
const sandbox = mkdtempSync(join(temp, 'mesh-dirty-smoke-'));
const stateDir = join(sandbox, 'state');
const wsDir = join(sandbox, 'workspace');
mkdirSync(stateDir, { recursive: true });
mkdirSync(wsDir, { recursive: true });
const browserErrors = new Set();
let desktop, browser, socket, origin;

async function reservePort() {
  const srv = createServer();
  const port = await new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => resolve(srv.address().port));
  });
  await new Promise((resolve, reject) => srv.close(err => err ? reject(err) : resolve()));
  return port;
}

async function until(label, check, timeout = 12_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const val = await check();
    if (val) return val;
    await delay(120);
  }
  throw new Error('Timed out waiting for: ' + label);
}

function chromiumPath() {
  const local = process.env.LOCALAPPDATA || '';
  const programs = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], local].filter(Boolean);
  return [
    process.env.AI_STUDIO_TEST_CHROMIUM,
    ...programs.flatMap(dir => [
      join(dir, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(dir, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    ]),
    '/usr/bin/chromium',
    '/usr/bin/google-chrome',
  ].filter(Boolean).find(p => existsSync(p));
}

async function openBrowser() {
  const executable = chromiumPath();
  assert.ok(executable, 'Install Edge/Chrome or set AI_STUDIO_TEST_CHROMIUM');
  const profile = join(sandbox, 'chromium');
  browser = spawn(executable, [
    '--headless=new', '--disable-gpu', '--disable-extensions', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
    '--user-data-dir=' + profile, 'about:blank',
  ], { windowsHide: true, stdio: 'ignore' });
  const marker = join(profile, 'DevToolsActivePort');
  const port = await until('Chromium DevTools port', () => {
    if (browser.exitCode !== null) throw new Error('Chromium exited early: ' + browser.exitCode);
    return existsSync(marker) && readFileSync(marker, 'utf8').split(/\r?\n/)[0];
  }, 15_000);
  const targets = await fetch('http://127.0.0.1:' + port + '/json/list').then(r => r.json());
  const target = targets.find(item => item.type === 'page');
  assert.ok(target?.webSocketDebuggerUrl);
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  const pending = new Map();
  let seq = 0;
  socket.addEventListener('message', event => {
    const data = JSON.parse(String(event.data));
    const p = data.params ?? {};
    if (data.id) {
      pending.get(data.id)?.(data);
    } else if (data.method === 'Runtime.exceptionThrown') {
      browserErrors.add('pageerror ' + (p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text));
    } else if (data.method === 'Runtime.consoleAPICalled' && p.type === 'error') {
      browserErrors.add('console.error ' + p.args.map(a => String(a.value ?? a.description)).join(' '));
    } else if (data.method === 'Network.responseReceived' && p.response.url.startsWith(origin + '/') && p.response.status >= 400) {
      browserErrors.add('HTTP ' + p.response.status + ' ' + new URL(p.response.url).pathname);
    }
  });
  async function cdp(method, params = {}) {
    const id = ++seq;
    const res = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(method + ' timed out')); }, 8_000);
      pending.set(id, msg => { clearTimeout(timer); pending.delete(id); resolve(msg); });
      socket.send(JSON.stringify({ id, method, params }));
    });
    assert.ok(!res.error, JSON.stringify(res.error));
    return res.result;
  }
  for (const domain of ['Page', 'Runtime', 'Network']) await cdp(domain + '.enable');
  const evaluate = async expression => {
    const res = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    return res.exceptionDetails ? null : res.result.value;
  };
  const wait = (sel, timeout = 10_000) => until(sel, () => evaluate(`Boolean(document.querySelector(${JSON.stringify(sel)}))`), timeout);
  const click = async sel => {
    await wait(sel);
    await evaluate(`document.querySelector(${JSON.stringify(sel)}).click()`);
  };
  const go = path => cdp('Page.navigate', { url: origin + path });
  return { cdp, evaluate, wait, click, go };
}

try {
  // 100% isolated synthetic dirty database — never reads or copies production studio.sqlite,
  // and disables schedules/triggers so no real paths, credentials, or external automations can fire.
  const port = await reservePort();
  const mobilePort = await reservePort();
  origin = `http://127.0.0.1:${port}`;
  process.env.AI_STUDIO_HOME = stateDir;
  process.env.AI_STUDIO_PORT = String(port);
  process.env.AI_STUDIO_MOBILE_PORT = String(mobilePort);
  process.env.AI_STUDIO_NO_OPEN = '1';

  const { startDesktop } = await import('../src/desktop.ts');
  desktop = await startDesktop({ autoDetect: false, disableAutomations: true });

  const db = desktop.studio.store.db;
  const now = new Date().toISOString();
  const mockModelId = 'builtin-mock';

  // Seed historical dirty projects: 1 PAUSED with old RUN_ALERT + 1 REJECTED
  const histProj = desktop.studio.createProject({
    name: '历史暂停旧项目',
    goal: '验证打开软件时不弹出历史旧报错刷屏',
    workspaceDir: wsDir,
    workMode: 'work',
    general: { name: '旧总控', modelId: mockModelId },
  });
  const histGeneral = desktop.studio.members(histProj.id).find(m => m.role === 'GENERAL_LEADER');
  const histRunId = randomUUID();
  db.prepare('INSERT INTO studio_runs (id, project_id, prompt, state, artifact, started) VALUES (?, ?, ?, ?, ?, ?)')
    .run(histRunId, histProj.id, '历史旧任务', 'PAUSED', null, '2026-12-01T10:00:00.000Z');
  db.prepare('INSERT INTO studio_events (run_id, from_id, to_id, kind, text, time) VALUES (?, ?, ?, ?, ?, ?)')
    .run(histRunId, histGeneral.id, histGeneral.id, 'RUN_ALERT', JSON.stringify({
      projectId: histProj.id, runId: histRunId, targetType: 'node', targetId: histGeneral.id,
      reason: 'TOKEN_BUDGET_EXCEEDED: 历史旧任务超过预算上限（500,000 / 500,000）', projectPaused: true,
    }), '2026-12-01T10:05:00.000Z');

  const rejProj = desktop.studio.createProject({
    name: '历史驳回旧项目',
    goal: '验证历史驳回不弹启动报错窗',
    workspaceDir: wsDir,
    workMode: 'work',
    general: { name: '驳回总控', modelId: mockModelId },
  });
  const rejRunId = randomUUID();
  db.prepare('INSERT INTO studio_runs (id, project_id, prompt, state, artifact, started) VALUES (?, ?, ?, ?, ?, ?)')
    .run(rejRunId, rejProj.id, '旧驳回轮次', 'REJECTED', '历史草稿', '2026-12-02T10:00:00.000Z');

  // Seed synthetic accounts (zero real credentials) & active project with dynamic failover
  const primaryAccId = randomUUID();
  const staticBackupAccId = randomUUID();
  const borrowedAccId = randomUUID();
  const insertAcc = db.prepare('INSERT INTO account_connections (id, details, credential) VALUES (?, ?, NULL)');
  const saveFixtureAcc = (id, providerId, alias, quotaPoolId, models) => insertAcc.run(id, JSON.stringify({
    id, providerId, alias, ownerName: 'Fixture', maskedEmail: 'f***@example.test',
    googleAvatarUrl: null, status: 'connected', billingType: 'subscription',
    quotaPoolId, models, unavailableModels: [], authNote: 'fixture',
  }));
  saveFixtureAcc(primaryAccId, 'codex', '主力测试', 'codex:fixture-primary',
    [{ id: 'gpt-6.2-astra', name: 'GPT-6.2-Astra', efforts: ['high'] }]);
  saveFixtureAcc(staticBackupAccId, 'codex', '静态备用', 'codex:fixture-static-backup',
    [{ id: 'gpt-6-luna', name: 'GPT-6-Luna', efforts: ['medium'] }]);
  saveFixtureAcc(borrowedAccId, 'antigravity', '满血借调', 'antigravity:fixture-borrowed',
    [{ id: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Medium)', efforts: ['default'] }]);

  const liveProj = desktop.studio.createProject({
    name: '脏态衔接实时项目',
    goal: '验证双审批队列防跳项、拒绝、重复超预算弹窗与真实借调模型显示',
    workspaceDir: wsDir,
    workMode: 'work',
    general: { name: '总控', modelId: mockModelId },
  });
  const liveGeneral = desktop.studio.members(liveProj.id).find(m => m.role === 'GENERAL_LEADER');
  const liveWorker = desktop.studio.addMember(liveProj.id, {
    name: '前端动态接力席位',
    role: 'PARTICIPANT',
    function: '验证画布卡片显示真实动态借调模型',
    leaderId: liveGeneral.id,
    modelId: mockModelId,
  });
  desktop.studio.accounts.bind(
    liveWorker.id,
    { accountId: primaryAccId, providerId: 'codex', modelId: 'gpt-6.2-astra', effort: 'high' },
    { accountId: staticBackupAccId, providerId: 'codex', modelId: 'gpt-6-luna', effort: 'medium', autoSwitchOnQuota: true },
    [{ accountId: staticBackupAccId, providerId: 'codex', modelId: 'gpt-6-luna', effort: 'medium', autoSwitchOnQuota: true }],
  );

  const liveRunId = randomUUID();
  db.prepare('INSERT INTO studio_runs (id, project_id, prompt, state, artifact, started) VALUES (?, ?, ?, ?, ?, ?)')
    .run(liveRunId, liveProj.id, '并行前端与后端衔接验证', 'RUNNING', null, now);
  db.prepare('INSERT INTO studio_events (run_id, from_id, to_id, kind, text, time) VALUES (?, ?, ?, ?, ?, ?)')
    .run(liveRunId, liveWorker.id, liveWorker.id, 'ACCOUNT_HANDOFF', JSON.stringify({
      memberId: liveWorker.id,
      taskKey: 'worker:dirty:work',
      step: '动态借调测试',
      activeSlot: 'backup',
      reason: '主力额度不足，自动借调满血 Gemini',
      fromAccountId: primaryAccId,
      toAccountId: borrowedAccId,
      from: '主力测试',
      to: '满血借调',
      toProviderId: 'antigravity',
      toModelId: 'gemini-4-neon-medium',
      toModelName: 'Gemini 4 Neon (Medium)',
      toEffort: 'default',
    }), now);

  const ui = await openBrowser();
  await ui.go('/');
  await ui.wait('[data-open-tool="connect"]');
  await until('attention controller seeded on isolated synthetic dirty DB', () => ui.evaluate('window.__meshAttention?.state()?.seeded === true'), 12_000);
  await delay(2100);

  // Assertion 1: Historical PAUSED & REJECTED projects must NOT spam popups on startup
  const startupDlgOpen = await ui.evaluate('Boolean(document.querySelector("#attention-dialog")?.open)');
  const startupAttn = startupDlgOpen ? await ui.evaluate('JSON.stringify(window.__meshAttention?.state())') : '';
  assert.equal(startupDlgOpen, false,
    'Opening MESH with historical PAUSED/REJECTED projects must not ambush the user with stale error popups: ' + startupAttn);
  console.log('PASS synthetic dirty-db startup (automations disabled): historical paused/rejected runs seeded silently, zero startup popup spam.');

  // Assertion 2: Rapid cross-page race — trigger Grok connect check, immediately switch to Skills
  await ui.click('[data-open-tool="connect"]');
  await ui.wait('[data-toggle-add-acct-form]');
  await ui.click('[data-toggle-add-acct-form]');
  await ui.click('[data-start-connect-provider="grok-build"]');
  await ui.click('[data-close-modal]');
  await ui.click('[data-open-tool="skills"]');
  await ui.wait('[data-skill-new]');
  await delay(1500);
  assert.equal(await ui.evaluate('Boolean(document.querySelector("#mesh-skill-form") || document.querySelector("[data-skill-new]"))'), true,
    'Late async Grok response must not hijack user away from Skills modal');
  await ui.click('[data-close-modal]');
  console.log('PASS rapid cross-page race: late Grok check did not steal focus back from Skills.');

  // Assertion 3: Dual simultaneous approvals A & B — approving the first must advance to the second (NEVER skip!), and denying second persists DENIED
  const approvalA = randomUUID();
  const approvalB = randomUUID();
  const insertAppr = db.prepare(`INSERT INTO studio_approvals (id, project_id, run_id, member_id, member_name, action, target, scope_description, reason, status, created_at)
    VALUES (?, ?, ?, ?, ?, 'command_shell', ?, ?, ?, 'PENDING', ?)`);
  insertAppr.run(approvalA, liveProj.id, liveRunId, liveWorker.id, liveWorker.name, 'git status --short', '工作区命令确认', '审批 A', '2026-12-05T21:00:01.000Z');
  insertAppr.run(approvalB, liveProj.id, liveRunId, liveGeneral.id, liveGeneral.name, 'git diff --stat', '工作区命令确认', '审批 B', '2026-12-05T21:00:02.000Z');

  const firstPopupText = await until('first approval popup auto-opened on Home', async () => {
    const txt = await ui.evaluate('document.querySelector("#attention-dialog[open][data-kind=approval]")?.innerText || ""');
    return (txt.includes('git status --short') || txt.includes('git diff --stat')) ? txt : '';
  }, 10_000);
  const firstIsA = firstPopupText.includes('git status --short');
  const firstId = firstIsA ? approvalA : approvalB;
  const secondId = firstIsA ? approvalB : approvalA;
  const secondNeedle = firstIsA ? 'git diff --stat' : 'git status --short';
  const titleWhilePending = await ui.evaluate('document.title');
  assert.ok(titleWhilePending.startsWith('【待审批】'), 'Window title should alert pending approval: ' + titleWhilePending);

  // Approve first -> second MUST become active next (not skipped!)
  // The SSE resolution may arrive before fetch returns. Hold only the first real
  // response so a fast click on the next approval has a deterministic ordering.
  {
    await ui.evaluate(`(() => {
      const original = window.fetch;
      window.fetch = async (...args) => {
        const response = await original.apply(window, args);
        if (String(args[0]).includes('/resolve') && args[1]?.method === 'POST') {
          window.fetch = original;
          await new Promise(resolve => { window.releaseApproval = resolve; });
        }
        return response;
      };
    })()`);
  }
  await ui.click('#attention-dialog [data-attention-action="approve"]');
  await until('second approval shown immediately after approving first (zero skipping)', async () => {
    const txt = await ui.evaluate('document.querySelector("#attention-dialog[open][data-kind=approval]")?.innerText || ""');
    return txt.includes(secondNeedle);
  }, 10_000);
  assert.equal(db.prepare('SELECT status FROM studio_approvals WHERE id = ?').get(firstId)?.status, 'APPROVED_ONCE');

  // Deny second -> persists DENIED and closes cleanly
  {
    await until('first server response held', () => ui.evaluate('!!window.releaseApproval'));
    assert.equal(await ui.evaluate('document.querySelector("#attention-dialog [data-attention-action=reject]")?.disabled'), false, 'second approval must be actionable while the first response is held');
  }
  await ui.click('#attention-dialog [data-attention-action="reject"]');
  await ui.evaluate('window.releaseApproval?.()');
  await until('attention dialog closed after denying second', () =>
    ui.evaluate('!document.querySelector("#attention-dialog")?.open'), 8_000);
  assert.equal(db.prepare('SELECT status FROM studio_approvals WHERE id = ?').get(secondId)?.status, 'DENIED');
  console.log('PASS dual approval queue (A->B): approving first never skipped second; first persisted APPROVED_ONCE and second persisted DENIED.');

  // Assertion 4: Same-run repeated identical-text budget alert still pops up (deduped by event ID)
  // AND clicking "+ 追加 500K 预算并继续" actually raises hardLimit to 1,000,000 and resumes the run to COMPLETED!
  const budgetProj = desktop.studio.createProject({
    name: '预算弹窗真实续跑项目',
    goal: '验证预算弹窗点击追加500K后任务真实恢复并完成',
    workspaceDir: wsDir,
    workMode: 'chat',
    general: { name: '续跑总控', modelId: mockModelId },
  });
  const budgetGeneral = desktop.studio.members(budgetProj.id).find(m => m.role === 'GENERAL_LEADER');
  const budgetRunId = randomUUID();
  const budgetText = '本次模型调用的实际用量使本轮 Token 超过预算上限（506,000 / 500,000），已保留检查点，追加预算后可继续。';
  db.prepare('INSERT INTO studio_runs (id, project_id, prompt, state, artifact, started) VALUES (?, ?, ?, ?, ?, ?)')
    .run(budgetRunId, budgetProj.id, '预算续跑实测任务', 'PAUSED', null, new Date().toISOString());
  db.prepare(`INSERT INTO studio_checkpoints (run_id, project_id, phase, state_json, pause_kind, blocked_member_id, blocked_task, updated_at)
    VALUES (?, ?, 'SUMMARY', ?, 'ERROR', ?, '汇总并提交成果', ?)`)
    .run(budgetRunId, budgetProj.id, JSON.stringify({
      version: 1,
      combinedPrompt: '预算续跑实测任务',
      plan: null,
      areas: {},
      missing: [],
      candidate: null,
      revisedCandidate: null,
      review1: null,
      review2: null,
      usedOnlyMock: true,
      tokenBudget: {
        tier: 'standard',
        hardLimit: 500_000,
        unlimited: false,
        spentInput: 505_000,
        spentOutput: 1_000,
        spentCached: 0,
        spentTotal: 506_000,
        effectiveSpentTotal: 506_000,
        reservedTokens: 0,
        remainingTokens: 0,
        usagePercent: 100,
        warned: true,
        estimatedCalls: 1,
        costUsd: 0,
      },
    }), budgetGeneral.id, new Date().toISOString());
  db.prepare('INSERT INTO studio_events (run_id, from_id, to_id, kind, text, time) VALUES (?, ?, ?, ?, ?, ?)')
    .run(budgetRunId, budgetGeneral.id, budgetGeneral.id, 'RUN_ALERT', JSON.stringify({
      projectId: budgetProj.id, runId: budgetRunId, targetType: 'node', targetId: budgetGeneral.id,
      reason: budgetText, projectPaused: true,
    }), new Date().toISOString());

  await until('first budget pause popup', () =>
    ui.evaluate('Boolean(document.querySelector("#attention-dialog[open][data-kind=budget_exceeded]"))'), 10_000);
  const budgetBtnText = await ui.evaluate('document.querySelector("#attention-dialog [data-attention-action=add_budget]")?.textContent || ""');
  assert.ok(budgetBtnText.includes('500K'), 'Budget popup button should align with topbar +500K: ' + budgetBtnText);
  await ui.click('#attention-dialog [data-attention-action="later"]');
  await until('first budget popup dismissed', () =>
    ui.evaluate('!document.querySelector("#attention-dialog")?.open'), 6_000);

  // Emit second RUN_ALERT with IDENTICAL text on SAME run -> new event ID MUST re-trigger popup!
  db.prepare('INSERT INTO studio_events (run_id, from_id, to_id, kind, text, time) VALUES (?, ?, ?, ?, ?, ?)')
    .run(budgetRunId, budgetGeneral.id, budgetGeneral.id, 'RUN_ALERT', JSON.stringify({
      projectId: budgetProj.id, runId: budgetRunId, targetType: 'node', targetId: budgetGeneral.id,
      reason: budgetText, projectPaused: true,
    }), new Date().toISOString());

  await until('second identical-text budget pause popup re-triggered by new event ID', () =>
    ui.evaluate('Boolean(document.querySelector("#attention-dialog[open][data-kind=budget_exceeded]"))'), 10_000);

  // Click "+ 追加 500K 预算并继续" and verify the paused run ACTUALLY resumes & completes with hardLimit=1,000,000!
  await ui.click('#attention-dialog [data-attention-action="add_budget"]');
  await until('budget popup closed after clicking add-budget', () =>
    ui.evaluate('!document.querySelector("#attention-dialog")?.open'), 8_000);
  await until('paused run actually resumed and completed after +500K click', () =>
    db.prepare('SELECT state FROM studio_runs WHERE id = ?').get(budgetRunId)?.state === 'COMPLETED', 12_000);
  const updatedChk = JSON.parse(String(db.prepare('SELECT state_json FROM studio_checkpoints WHERE run_id = ?').get(budgetRunId)?.state_json || '{}'));
  assert.equal(updatedChk.tokenBudget?.hardLimit, 1_000_000, 'Clicking +500K must raise checkpoint hardLimit from 500,000 to 1,000,000');
  console.log('PASS repeated same-run budget alert & real +500K resume click: second identical alert re-triggered, click raised limit to 1,000,000 and resumed run to COMPLETED.');

  // Assertion 5: Mindmap canvas card renders REAL dynamically borrowed model (Gemini 4 Neon), NOT static backup (GPT-6-Luna)
  await ui.click(`[data-open-project="${liveProj.id}"]`);
  await ui.click('[data-switch-tab="mindmap"]');
  await ui.wait('#mindmap-stage');
  await until('borrowed model name rendered on worker card', async () => {
    const cardText = await ui.evaluate(`document.querySelector('[data-select-node="${liveWorker.id}"]')?.innerText || ""`);
    return cardText.includes('Gemini 4 Neon') && !cardText.includes('GPT-6-Luna');
  }, 10_000);
  console.log('PASS canvas dynamic failover card: displays real borrowed model (Gemini 4 Neon) instead of stale static backup.');

  assert.deepEqual([...browserErrors], [], 'Zero browser/console/HTTP errors expected');
  console.log('PASS smoke-dirty-flow: ALL 5 isolated dirty-state & cross-interaction assertions green.');
} finally {
  try { socket?.close(); } catch {}
  try { browser?.kill(); } catch {}
  try { await new Promise(r => desktop?.server?.close(r)); } catch {}
  try { desktop?.studio?.close(); } catch {}
  rmSync(sandbox, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 });
}
