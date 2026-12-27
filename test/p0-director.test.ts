import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { runInNewContext } from 'node:vm';
import { localDirectorChat, localDirectorModels } from '../src/local-director.ts';

const model = 'fixture:4b';
const weights = { name: model, model, size: 123 };
const details = { model_info: { 'general.architecture': 'fixture' }, capabilities: ['completion', 'tools', 'thinking'] };
const answer = { model, done: true, done_reason: 'stop', message: { role: 'assistant', content: '  草稿  ' } };

async function fixture(t: TestContext) {
  const calls: { path: string; method?: string; body: any }[] = [];
  const replies: Record<string, unknown> = {
    '/api/tags': { models: [weights] }, '/api/show': details, '/api/chat': answer,
  };
  const server = createServer(async (req, res) => {
    const path = req.url!;
    let raw = '';
    for await (const chunk of req) raw += chunk;
    calls.push({ path, method: req.method, body: raw && JSON.parse(raw) });
    if (replies[path] === 'redirect') return res.writeHead(307, { Location: '/unexpected' }).end();
    if (replies[path] === 'offline') return res.writeHead(503).end();
    res.end(JSON.stringify(replies[path]));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const port = address.port;
  const input = { model, mode: 'chat', prompt: '请说明', port };
  return { calls, replies, port, input };
}

test('director discovers downloaded local tags only and never pulls or runs a model on discovery', async t => {
  const { port, replies, calls } = await fixture(t);
  replies['/api/tags'] = { models: [
    weights, weights, null, { model: 'org/second:latest', size: 64 },
    { name: 'zero', size: 0 }, { name: 'blank' }, { name: 'bad', model: 'other', size: 1 },
    { name: 'remote', size: 1, remote_host: 'remote' }, { name: 'alias', size: 1, remote_model: 'remote' },
    { name: 'x:cloud', size: 1 }, { name: 'x:4b-cloud', size: 1 }, { name: '../invalid', size: 1 },
  ] };
  assert.deepEqual(await localDirectorModels(port), { port, models: [model, 'org/second:latest'] });
  replies['/api/tags'] = { models: [] };
  assert.deepEqual((await localDirectorModels(port)).models, []);
  assert.deepEqual(calls.map(c => [c.method, c.path]), [['GET', '/api/tags'], ['GET', '/api/tags']]);
});

test('director uses one selected model per turn, distinct planning instructions and plain text only', async t => {
  const { calls, input } = await fixture(t);
  const chat = await localDirectorChat(input);
  assert.deepEqual(chat, { mode: 'chat', model, text: '草稿' });
  const history = [{ role: 'user', content: input.prompt }, { role: 'assistant', content: chat.text }];
  const plan = await localDirectorChat({ ...input, mode: 'breakdown', history, prompt: '拆分' });
  assert.deepEqual(plan, { mode: 'breakdown', model, text: '草稿' });
  assert.deepEqual(calls.map(c => c.path), ['/api/tags', '/api/show', '/api/chat', '/api/tags', '/api/show', '/api/chat']);
  assert.deepEqual(calls[1].body, { model });
  const body = calls[5].body;
  assert.deepEqual(Object.keys(body).sort(), ['messages', 'model', 'options', 'stream']);
  assert.equal(body.model, model);
  assert.equal(body.stream, false);
  assert.equal(body.messages[0].role, 'system');
  assert.match(body.messages[0].content, /任务拆解/);
  assert.doesNotMatch(calls[2].body.messages[0].content, /任务拆解/);
  assert.deepEqual(body.messages.slice(1), [...history, { role: 'user', content: '拆分' }]);
});

test('director requests a direct Qwen3 reply even for a local alias', async t => {
  const { input, calls, replies } = await fixture(t);
  replies['/api/show'] = { ...details, model_info: { 'general.architecture': 'qwen3' } };
  await localDirectorChat(input);
  assert.equal(calls[2].body.think, false);
});

test('director rejects execution options, remote tags and injected or oversized dialogue before I/O', async t => {
  const { calls, input } = await fixture(t);
  for (const patch of [
    { mode: 'execute' }, { model: 'fixture:cloud' }, { model: 'host:1234/fixture' }, { port: 0 }, { port: 65536 },
    { port: '127.0.0.1' }, { host: 'other' }, { tools: [] }, { workspace: 'project' }, { fallback: true },
    { prompt: ' ' }, { prompt: 'x'.repeat(12001) }, { history: Array(10).fill({}) },
    { history: [{ role: 'system', content: 'other' }, answer.message] },
    { history: [{ role: 'user', content: 'ok' }, { ...answer.message, tool_calls: [{}] }] },
    { history: [{ role: 'user', content: 'x'.repeat(24000) }, answer.message] },
  ]) {
    await assert.rejects(localDirectorChat({ ...input, ...patch }), { code: /^INVALID_INPUT$|^MODEL_LOCAL_ONLY$/ });
  }
  assert.equal(calls.length, 0);
});

test('director rechecks installation and blocks remote aliases or incompatible weights before sending any prompt', async t => {
  const { input, calls, replies } = await fixture(t);
  assert.deepEqual((await localDirectorModels(input.port)).models, [model]);
  replies['/api/tags'] = { models: [{ ...weights, name: 'other', model: 'other' }] };
  await assert.rejects(localDirectorChat(input), { code: 'MODEL_NOT_INSTALLED' });
  replies['/api/tags'] = { models: [weights] };
  for (const info of [{ ...details, remote_model: 'alias' }, { ...details, remote_host: 'remote' }, { model_info: {} }]) {
    replies['/api/show'] = info;
    await assert.rejects(localDirectorChat(input), { code: 'MODEL_LOCAL_ONLY' });
  }
  for (const capabilities of [undefined, [], ['embedding']]) {
    replies['/api/show'] = { ...details, capabilities };
    await assert.rejects(localDirectorChat(input), { code: 'MODEL_INCOMPATIBLE' });
  }
  assert.ok(calls.every(c => c.path !== '/api/chat' && !c.body.prompt && !c.body.messages));
});

test('director fails closed on missing text, tool calls, truncation or a changed model without retry', async t => {
  const { input, calls, replies } = await fixture(t);
  const failures = [
    { model: 'other' }, { done: false }, { done_reason: 'length' }, { remote_host: 'remote' },
    { message: { ...answer.message, content: '  ', thinking: 'analysis' } },
    { message: { ...answer.message, tool_calls: [{ function: { name: 'write' } }] } },
    { message: { ...answer.message, content: '<<<STUDIO_CMD>>>' } },
  ];
  for (const patch of failures) {
    replies['/api/chat'] = { ...answer, ...patch };
    await assert.rejects(localDirectorChat(input), { code: 'MODEL_RESPONSE' });
  }
  assert.equal(calls.filter(c => c.path === '/api/chat').length, failures.length);
});

test('director never follows redirects or retries on failure or cancellation', async t => {
  const { input, calls, replies } = await fixture(t);
  replies['/api/chat'] = 'redirect';
  await assert.rejects(localDirectorChat(input), { code: 'MODEL_HTTP' });
  replies['/api/tags'] = 'offline';
  await assert.rejects(localDirectorChat(input), { code: 'MODEL_HTTP' });
  await assert.rejects(localDirectorChat(input, AbortSignal.abort()), { code: 'RUN_STOPPED' });
  assert.deepEqual(calls.map(c => c.path), ['/api/tags', '/api/show', '/api/chat', '/api/tags']);
});

test('desktop restricts both director endpoints to local requests before invoking any handler', async () => {
  const src = readFileSync(new URL('../src/desktop.ts', import.meta.url), 'utf8');
  const route = src.slice(src.indexOf("    if (path === '/api/local-director/models'"), src.indexOf("    if (path === '/api/self-update'"));
  const invoke = runInNewContext(`async path => { ${route} }`, {
    local: false, res: {}, json: (_: unknown, data: object, status: number) => ({ ...data, status }),
  });
  for (const path of ['/api/local-director/models', '/api/local-director/chat']) {
    const failure = await invoke(path);
    assert.equal(failure.status, 403);
    assert.equal(failure.code, 'DESKTOP_ONLY');
  }
});

// Execute the desktop modal handlers against lightweight controls, without
// booting a desktop service, loading a profile or connecting to real accounts.
async function modal(dm = false) {
  const src = readFileSync(new URL('../web/studio.js', import.meta.url), 'utf8');
  const section = src.slice(src.indexOf('function localDirectorButton('), src.indexOf('async function openMeshCore('));
  const esc = src.match(/^const esc = .+$/m)![0];
  const key = 'p/member/run';
  const ui = { view: 'project', projectId: 'p', chatDrafts: new Map([[key, { scope: 'run', text: '原文' }]]) };
  const composer = { text: '原文' };
  const target = {
    id: dm ? 'memberDmInput' : 'composerInput', value: '原文', maxLength: dm ? 2000 : -1,
    form: { dataset: { chatKey: dm ? key : undefined } }, focus() {},
  };
  const calls: any[] = [], copied: string[] = [];
  const dialog = new EventTarget();
  const controls: Record<string, any> = { dialog: Object.assign(dialog, { open: true }), [target.id]: target };
  const adapter = {
    localDirectorModels: async () => ({ models: [model] }),
    localDirectorChat: async (input: any, signal: AbortSignal) => {
      calls.push({ ...input, signal });
      return { model, mode: input.mode, text: input.mode === 'chat' ? '答复' : '<b>步骤</b>' };
    },
  };
  runInNewContext(esc + '\n' + section + '\nopenLocalDirector()', {
    $, ui, adapter, AbortController, getComposer: () => composer,
    t: (s: string) => s, localizedResponseMessage: (s: string) => s,
    copyTextToClipboard: async (s: string) => copied.push(s),
    Option: class { value: string; constructor(_: string, value: string) { this.value = value; } },
    closeModal: () => { controls.dialog.open = false; dialog.dispatchEvent(new Event('close')); },
    openModal: (_: string, html: string) => {
      for (const [, id] of html.matchAll(/id="(localDirector\w*)"/g)) {
        controls[id] = {
          value: '', valueAsNumber: 11434, isConnected: true, options: [] as string[],
          reportValidity: () => true, classList: { toggle() {} }, focus() {},
          add(option: { value: string }) { if (!this.options.length) this.value = option.value; this.options.push(option.value); },
          replaceChildren() { this.value = ''; this.options = []; },
          remove() { this.isConnected = false; },
        };
      }
    },
  });
  function $(selector: string) { return controls[selector.slice(1)]; }
  await new Promise(resolve => setImmediate(resolve));
  return { controls, ui, composer, target, key, calls, copied, adapter };
}

test('director preview is inert text and copy and append are independent explicit actions', async () => {
  const { controls, calls, copied, composer, target } = await modal();
  assert.equal(calls.length, 0);
  assert.equal(controls.localDirectorPrompt.value, '原文');
  await controls.localDirectorChat.onclick();
  controls.localDirectorPrompt.value = '进一步拆解';
  controls.localDirectorPrompt.oninput();
  await controls.localDirectorBreakdown.onclick();
  assert.deepEqual(calls.map(c => c.mode), ['chat', 'breakdown']);
  assert.equal(calls[1].history[1].content, '答复');
  assert.match(controls.localDirectorPreview.innerHTML, /&lt;b&gt;步骤&lt;\/b&gt;/);
  assert.deepEqual(copied, []);
  await controls.localDirectorCopy.onclick();
  assert.deepEqual(copied, ['<b>步骤</b>']);
  assert.equal(target.value, '原文');
  assert.equal(composer.text, '原文');
  controls.localDirectorInsert.onclick();
  assert.equal(composer.text, '原文\n\n<b>步骤</b>');
  assert.equal(target.value, composer.text);
  assert.equal(controls.dialog.open, false);
});

test('director protects private chat drafts across rerenders, changed recipients and length limits', async () => {
  const { controls, target, composer, ui, key } = await modal(true);
  await controls.localDirectorBreakdown.onclick();
  const refreshed = controls.memberDmInput = { ...target, form: { dataset: { chatKey: 'other' } } };
  controls.localDirectorInsert.onclick();
  assert.equal(controls.localDirectorStatus.textContent, 'director.stale');
  refreshed.form.dataset.chatKey = key;
  refreshed.value = 'a'.repeat(1999);
  controls.localDirectorInsert.onclick();
  assert.equal(controls.localDirectorStatus.textContent, 'director.tooLong');
  assert.equal(ui.chatDrafts.get(key)?.text, '原文');
  refreshed.value = '更新后';
  controls.localDirectorInsert.onclick();
  assert.equal(ui.chatDrafts.get(key)?.text, '更新后\n\n<b>步骤</b>');
  assert.equal(ui.chatDrafts.get(key)?.scope, 'run');
  assert.equal(composer.text, '原文');
});

test('director refresh never substitutes a missing selection or forwards the old conversation', async () => {
  const { controls, adapter, calls } = await modal();
  await controls.localDirectorChat.onclick();
  adapter.localDirectorModels = async () => ({ models: ['second:local'] });
  await controls.localDirectorRefresh.onclick();
  assert.equal(controls.localDirectorModel.value, '');
  assert.equal(controls.localDirectorPreview.hidden, true);
  controls.localDirectorPrompt.value = '继续';
  controls.localDirectorPrompt.oninput();
  assert.equal(controls.localDirectorChat.disabled, true);
  assert.equal(calls.length, 1);
  controls.localDirectorModel.value = 'second:local';
  controls.localDirectorModel.onchange();
  await controls.localDirectorChat.onclick();
  assert.equal(calls[1].model, 'second:local');
  assert.equal(calls[1].history.length, 0);
});

test('closing the director cancels the request and discards a late reply', async () => {
  const { controls, calls, target, copied } = await modal();
  const pending = controls.localDirectorBreakdown.onclick();
  controls.dialog.open = false;
  controls.dialog.dispatchEvent(new Event('close'));
  await pending;
  assert.equal(calls[0].signal.aborted, true);
  assert.equal(controls.localDirectorPreview.innerHTML, undefined);
  assert.equal(target.value, '原文');
  assert.deepEqual(copied, []);
});
