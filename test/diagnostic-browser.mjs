import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { FaultReports } from '../src/fault-reports.ts';

const probe = 'window.__meshDiagnosticProbe';

// Runs inside the synthetic desktop page. Keep the real local report route, but
// never start a client, check an account, or write a download to the machine.
function observeDiagnostics(reportPath) {
  const original = window.fetch;
  const probe = { requests: [], downloads: [], checks: [], copies: [] };
  const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  if (!reportPath) Object.defineProperty(navigator, 'clipboard', {
    configurable: true, value: { async writeText(text) { probe.copies.push(text); } },
  });
  window.fetch = async (path, options) => {
    const url = new URL(path.url ?? path, location.href);
    if (url.pathname.startsWith('/api/fault-reports/')) {
      probe.requests.push([url.pathname, options?.method, JSON.parse(options?.body ?? 'null')]);
      if (url.pathname === '/api/fault-reports/open') return Response.json({ ok: true });
    }
    if (url.pathname === '/api/claude-runtime-check') {
      probe.checks.push([options.method, JSON.parse(options.body)]);
      return Response.json({ state: 'fixture-ready', detail: '<b>local check</b>', action: 'fixture-next' });
    }
    if (url.pathname === '/api/agent-checks') return Response.json([]);
    if (url.pathname === '/api/agent-adapters') return Response.json({ adapters: [] });
    if (url.pathname === '/api/agent-checks/run') return Response.json({ provider: JSON.parse(options.body).provider });
    if (url.pathname === reportPath) probe.requests.push([options.method, JSON.parse(options.body)]);
    return original.call(window, path, options);
  };
  const create = URL.createObjectURL;
  const blobs = new Map();
  URL.createObjectURL = function(blob) {
    const url = create.call(URL,blob);
    blobs.set(url,blob);
    return url;
  };
  const capture = event => {
    const link = event.target.closest('a[download]');
    if (!link) return;
    event.preventDefault();
    probe.downloads.push(link.download);
    const blob = blobs.get(link.href);
    probe.type = blob.type;
    probe.text = blob.text();
  };
  document.addEventListener('click', capture, true);
  probe.restore = () => {
    if (!reportPath) {
      if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
      else delete navigator.clipboard;
    }
    window.fetch = original;
    URL.createObjectURL = create;
    document.removeEventListener('click', capture, true);
    delete window.__meshDiagnosticProbe;
  };
  window.__meshDiagnosticProbe = probe;
  return true;
}

export async function checkDiagnostics({ ui, api, service, assert }) {
  const db = service.studio.store.db;
  const stateDir = realpathSync(process.env.AI_STUDIO_HOME);
  assert.equal(realpathSync(db.location()), join(stateDir, 'acceptance.sqlite'), 'Expected the current sandbox database');
  const project = service.studio.createProject({ name: 'Local diagnostics fixture', goal: 'Synthetic data',
    general: { name: 'Fixture', modelId: 'builtin-mock' } });
  const insert = db.prepare("INSERT INTO studio_runs(id,project_id,prompt,state,artifact,started) VALUES(?,?,?,'COMPLETED',?,?)");
  const ids = Array.from({ length: 6 }, () => randomUUID());
  ids.forEach((id, i) => insert.run(id, project.id, 'PRIVATE_FIXTURE_PROMPT', 'PRIVATE_FIXTURE_ANSWER',
    new Date(Date.now() - (6 - i) * 1000).toISOString()));
  db.prepare("INSERT INTO studio_events(run_id,kind,text,time) VALUES(?,'FINAL_REPLY',?,?)")
    .run(ids[0], 'PRIVATE_FIXTURE_REPLY', new Date().toISOString());

  const path = '/api/projects/' + project.id + '/diagnostics';
  const open = '[data-diagnostics="' + project.id + '"]';
  const dialog = '.diagnostic-dialog[open]';
  const generate = dialog + ' .mesh-session-body button:not(.primary)';
  const download = dialog + ' button.primary';
  await ui.go('/?view=project&project=' + project.id);
  await ui.wait(open);
  assert.equal(await ui.evaluate(`(${observeDiagnostics})(${JSON.stringify(path)})`), true);
  try {
    await ui.click(open);
    await ui.wait(download + ':disabled');
    assert.deepEqual(await ui.evaluate(probe + '.requests'), []);
    const preview = async (body, count) => {
      await ui.click(generate);
      await ui.wait(download + ':enabled');
      const text = await ui.evaluate('document.querySelector(".diagnostic-preview:not([hidden])").textContent');
      assert.ok(text && !/PRIVATE_FIXTURE_/.test(text), 'Expected a redacted JSON preview');
      const parsed = JSON.parse(text);
      assert.equal(parsed.runs.length, count);
      assert.deepEqual(parsed, await api(path, body));
      return text;
    };
    await preview({}, 5);
    assert.deepEqual(await ui.evaluate(probe + '.requests'), [['POST', {}]]);
    assert.equal(await ui.evaluate(`(() => {
      const select = document.querySelector('.diagnostic-scope select');
      select.value = ${JSON.stringify(ids[0])};
      select.dispatchEvent(new Event('change', { bubbles: true }));
      return select.value;
    })()`), ids[0]);
    await ui.wait(download + ':disabled');
    assert.equal(await ui.evaluate('document.querySelector(".diagnostic-preview").textContent'), '');
    const single = await preview({ runId: ids[0] }, 1);
    assert.equal(JSON.parse(single).runs[0].counts.events, 1);
    assert.deepEqual(await ui.evaluate(probe + '.requests'), [['POST', {}], ['POST', { runId: ids[0] }]]);
    assert.deepEqual(await ui.evaluate(probe + '.downloads'), []);
    await ui.click(download);
    assert.deepEqual(await ui.evaluate(probe + '.downloads'), ['mesh-diagnostics.json']);
    await ui.wait(download + ':enabled');
    assert.equal(await ui.evaluate(probe + '.text'), single);
    await ui.click(dialog + ' .mesh-session-row button');

    await ui.click('[data-open-tool="connect"]');
    await ui.click('[data-connect-tab="claude-code"]');
    await ui.click('[data-claude-runtime-check]');
    await ui.wait(dialog + ' .diagnostic-result strong');
    const result = await ui.evaluate('document.querySelector(".diagnostic-result").textContent');
    assert.match(result, /fixture-ready.*<b>local check<\/b>.*fixture-next/);
    assert.deepEqual(await ui.evaluate(probe + '.checks'), [['POST', {}]]);
    await ui.click(dialog + ' .mesh-session-row button');
    assert.equal(await ui.evaluate('document.querySelector(".diagnostic-dialog[open]") === null'), true);
  } finally {
    await ui.evaluate(probe + '?.restore()');
  }
  await checkFaultReports({ ui, api, stateDir, assert });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM calls WHERE project_id=?').get(project.id).n, 0);
}

async function checkFaultReports({ ui, api, stateDir, assert }) {
  const error = new TypeError('PRIVATE_FIXTURE_SECRET');
  error.stack += '\n    at PRIVATE_FIXTURE_FN (' + new URL('../src/desktop.ts', import.meta.url).href + ':47:9)';
  const report = new FaultReports(stateDir).capture('crash', error);
  assert.ok(report?.unread, 'Expected a new unread crash report');
  const { id } = report;
  const path = '/api/fault-reports';
  const dialog = '.fault-report-dialog[open] ';
  const row = dialog + '[data-fault-id="' + id + '"]';
  const preview = 'document.querySelector(".fault-report-dialog[open] .fault-report-preview").textContent';
  const notice = '.fault-report-notice [data-fault-view]';
  // Observe startup too: neither loading the desktop nor listing reports should read the body.
  const { identifier } = await ui.cdp('Page.addScriptToEvaluateOnNewDocument', {
    source: '(' + observeDiagnostics + ')()',
  });
  try {
    await ui.go('/');
    await ui.wait(notice);
    await ui.click('[data-fault-reports]');
    await ui.wait(row + ' .fault-report-unread:not([hidden])');
    await ui.wait(dialog + '[data-fault-copy]:disabled');
    await ui.wait(dialog + '[data-fault-export]:disabled');
    assert.equal(await ui.evaluate(preview), '');
    assert.deepEqual(await ui.evaluate(probe + '.requests'), []);
    await ui.click(row);
    await ui.wait(row + ' .fault-report-unread[hidden]');
    assert.equal(await ui.evaluate('!document.querySelector(".fault-report-notice")'), true);
    assert.deepEqual(await ui.evaluate(probe + '.requests'), [
      [path + '/read', 'POST', { id }], [path + '/ack', 'POST', { id }],
    ]);
    const { reports, available } = await api(path);
    assert.equal(available, true);
    assert.equal(reports.find(item => item.id === id)?.unread, false);
    const { text, filename } = await api(path + '/read', { id });
    assert.match(filename, /^[^\\/]+\.txt$/i);
    assert.match(text, /^[^\r\n]*MESH/);
    assert.match(text, /TypeError/);
    assert.match(text, /at src\/desktop\.ts:47:9/);
    assert.doesNotMatch(text, /PRIVATE_FIXTURE_|file:\/\/\//);
    assert.equal(await ui.evaluate(preview), text);
    assert.deepEqual(await ui.evaluate(probe + '.copies'), []);
    assert.deepEqual(await ui.evaluate(probe + '.downloads'), []);
    await ui.click(dialog + '[data-fault-copy]:enabled');
    assert.deepEqual(await ui.evaluate(probe + '.copies'), [text]);
    await ui.click(dialog + '[data-fault-export]:enabled');
    assert.deepEqual(await ui.evaluate(probe + '.downloads'), [filename]);
    assert.match(await ui.evaluate(probe + '.type'), /^text\/plain\b/);
    assert.equal(await ui.evaluate(probe + '.text'), text);
    await ui.click(dialog + '[data-fault-open]:enabled');
    assert.deepEqual(await ui.evaluate(probe + '.requests.at(-1)'), [path + '/open', 'POST', {}]);
    await ui.click(dialog + '[data-fault-close]');
  } finally {
    await ui.cdp('Page.removeScriptToEvaluateOnNewDocument', { identifier });
    await ui.evaluate(probe + '?.restore()');
  }
}
