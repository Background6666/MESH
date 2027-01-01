import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { compressConversation, openConversationImport, parseConversationImport } from '../web/conversation-import.js';

const parse = (data: unknown) => parseConversationImport(JSON.stringify(data), { locale: 'en' });
const turn = (role: string, content: unknown) => ({ role, content });
const chat = {
  title: 'Plan',
  current_node: 'final',
  mapping: {
    final: { parent: 'hidden', message: { author: { role: 'assistant' }, content: { content_type: 'text', parts: ['chosen'] } } },
    old: { parent: 'question', message: turn('assistant', 'different branch') },
    hidden: { parent: 'question', message: { ...turn('assistant', 'private'), metadata: { is_visually_hidden_from_conversation: true } } },
    question: { parent: 'root', message: { author: { role: 'user' }, content: { content_type: 'multimodal_text', parts: [
      'question', { content_type: 'image_asset_pointer', text: 'image metadata' },
    ] } } },
    root: { parent: null, message: null },
  },
};

test('ChatGPT follows only the active parent chain in chronological order and isolates conversations', () => {
  const choices = parse([chat, { title: 'Other', messages: [turn('user', 'second only')] }]);
  assert.deepEqual(choices.map((item: { title: string }) => item.title), ['Plan', 'Other']);
  assert.deepEqual(choices[0].read(), { text: 'User: question\n\nAssistant: chosen', kept: 2, skipped: 1, offBranch: 1 });
  assert.equal(choices[1].read().text, 'User: second only');
});

test('ChatGPT offers separate leaves without a current node and rejects malformed or cyclic paths', () => {
  const branches = parse({ mapping: chat.mapping });
  assert.equal(branches.length, 2);
  assert.equal(branches[0].read().text, 'User: question\n\nAssistant: chosen');
  assert.equal(branches[1].read().text, 'User: question\n\nAssistant: different branch');
  for (const current_node of ['missing', '__proto__', 'constructor']) {
    assert.throws(() => parse({ ...chat, current_node })[0].read(), /branch/);
  }
  const choices = parse([{ mapping: { a: { parent: 'b' }, b: { parent: 'a' } } }, chat]);
  assert.throws(() => choices[0].read(), /cyclic/);
  assert.equal(choices[1].title, 'Plan');
});

test('Claude export reads visible blocks once, never the flattened fallback for private blocks', () => {
  const [item] = parse([{ name: 'Notebook', chat_messages: [
    { sender: 'human', text: 'hello', attachments: [{ text: 'secret' }] },
    { sender: 'assistant', text: 'secret flattened', content: [
      { type: 'thinking', text: 'secret' }, { type: 'text', text: 'reply' },
      { type: 'tool_use', input: 'secret' }, { type: 'redacted_thinking', text: 'secret' },
    ] },
    { sender: 'human', text: 'secret', content: [{ type: 'tool_result', text: 'secret' }] },
  ] }]);
  assert.equal(item.title, 'Notebook');
  assert.equal(item.read().text, 'User: hello\n\nAssistant: reply');
});

test('generic messages allow only visible text and ignore system, tool, analysis and metadata channels', () => {
  const messages = [
    ...['system', 'developer', 'function', 'tool', 'unknown'].map(role => turn(role, 'secret')),
    ...[{ channel: 'analysis' }, { recipient: 'browser' }, { hidden: true }, { metadata: { is_hidden: true } },
      { type: 'reasoning' }, { content_type: 'thoughts' }].map(data => ({ ...turn('assistant', 'secret'), ...data })),
    turn('user', [{ type: 'input_text', text: 'help' }]),
    { role: 'model', parts: [{ thought: true, text: 'secret' }, { text: 'visible' }] },
    { ...turn('assistant', [
      { type: 'output_text', text: 'ok' }, { type: 'reasoning', text: 'secret' }, { role: 'tool', text: 'secret' },
    ]), reasoning_content: 'secret', tool_calls: [{ text: 'secret' }] },
    turn('assistant', '<think>secret<analysis>secret</analysis></think>answer<tool_calls>secret</tool_calls><think>secret'),
  ];
  for (const data of [messages, { messages }, { conversations: [{ messages }] }]) {
    assert.equal(parse(data)[0].read().text, 'User: help\n\nAssistant: visible\n\nAssistant: ok\n\nAssistant: answer');
  }
});

test('JSONL accepts nested messages, skips tool events and separates session identifiers', () => {
  const source = [
    { sessionId: 'A', type: 'user', message: turn('user', 'one') },
    { sessionId: 'B', type: 'response_item', payload: turn('user', 'two') },
    { sessionId: 'A', type: 'assistant', message: turn('assistant', [{ type: 'text', text: 'three' }]) },
    { sessionId: 'A', type: 'tool_result', message: turn('user', 'private') },
  ].map(item => JSON.stringify(item)).join('\r\n');
  for (const fileName of ['', 'example.JSONL']) {
    const items = parseConversationImport('\uFEFF' + source, { fileName });
    assert.deepEqual(items.map((item: { read(): { text: string } }) => item.read().text), ['用户：one\n\n助手：three', '用户：two']);
  }
});

test('text and Markdown retain Gemini and Grok dialogue without marked system/tool/thinking sections', () => {
  const content = '### System\nskip\n\n**User:** abc\r\nGemini: <think>hidden</think>hello\n[Tool] skip\nskip\nGrok：yes\n系统指令：skip\n思考过程：skip\n用户：继续';
  for (const fileName of ['', 'test.md', 'test.txt']) {
    assert.equal(parseConversationImport(content, { fileName })[0].read().text, '**User:** abc\nGemini: hello\nGrok：yes\n用户：继续');
  }
  assert.equal(parseConversationImport('没有标签的普通正文')[0].read().text, '没有标签的普通正文');
});

test('corrupt or unsupported structured data is never imported as raw text', () => {
  for (const [source, fileName] of [
    ['{"system":"secret"', 'chat.json'], ['{"system":"secret"}', ''], ['{"role":"user"}\ninvalid', 'bad.jsonl'],
    ['\0\0', 'notes.txt'], ['one', 'other.html'], ['   ', 'a.md'], ['[{}]', 'a.json'],
  ]) assert.throws(() => parseConversationImport(source, { fileName }));
  assert.throws(() => parse([turn('system', 'secret')])[0].read(), /No visible/);
  assert.throws(() => parseConversationImport('[Tool] private')[0].read());
});

test('long single messages stay intact until an explicit excerpt with exact coverage and valid Unicode', () => {
  const raw = 'HEAD ' + '🧭'.repeat(10501) + ' END';
  const { text } = parse([turn('assistant', raw)])[0].read();
  assert.equal(text, 'Assistant: ' + raw);
  assert.equal(compressConversation('x'.repeat(12000), 'edges').omitted, 0);
  for (const mode of ['recent', 'edges']) {
    for (const value of [text, 'a'.repeat(12001), 'line one\n'.repeat(10000)]) {
      const out = compressConversation(value, mode, 'en-US');
      assert.ok(out.text.length <= 12000 && out.text.isWellFormed());
      assert.equal(out.head + out.tail + out.omitted, value.length);
      assert.ok(out.omitted > 0 && out.text.includes(out.omitted + ' characters omitted'));
      assert.equal(out.head === 0, mode === 'recent');
      assert.ok(out.text.endsWith(value.slice(-out.tail)));
      assert.ok(out.text.startsWith(value.slice(0, out.head)));
    }
  }
  assert.throws(() => compressConversation(raw, 'auto'));
});

// Exercise real dialog handlers with synthetic controls only. No browser,
// user files, local storage, providers or running MESH service are needed.
type Draft = { title: string; text: string };
function openFake(t: TestContext, onConfirm: (payload: Draft) => Promise<void>, locale = 'zh') {
  const nodes = new Map<string, any>();
  function element(tag: string): any {
    const node = {
      tag, id: '', value: '', textContent: '', hidden: false, disabled: false, open: false, removed: false,
      children: [] as any[], files: [] as File[], onclose: () => {},
      append(child: any) { nodes.set(child.id, child); this.children.push(child); },
      replaceChildren() { this.children = []; },
      addEventListener() {}, setAttribute() {}, focus() {},
      showModal() { this.open = true; },
      close() { this.open = false; this.onclose(); },
      remove() { this.removed = true; },
    };
    Object.defineProperty(node, 'innerHTML', { set: () => assert.fail('Untrusted HTML sink') });
    return node;
  }
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { body: element('body'), createElement: element } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'document', previous);
    else Reflect.deleteProperty(globalThis, 'document');
  });
  const dialog = openConversationImport({ onConfirm, locale });
  const get = (suffix: string) => nodes.get('conversationImport' + suffix);
  const paste = (source: string) => { get('Paste').value = source; get('Paste').oninput(); get('Parse').onclick(); };
  const choose = (index: number) => { get('Select').value = String(index); get('Select').onchange(); };
  return { dialog, get, paste, choose };
}

test('dialog requires a selection, renders markup as inert text, and confirms only edited preview on explicit action', async t => {
  const calls: Draft[] = [];
  const { dialog, get, paste, choose } = openFake(t, async payload => { calls.push(payload); }, 'en');
  const unsafe = '<img src="https://example.invalid/a"><script>throw 42</script>';
  paste(JSON.stringify([chat, { title: unsafe, messages: [turn('user', unsafe)] }]));
  assert.match(get('Share').textContent, /shared with all project members/);
  assert.equal(get('Select').children.length, 3);
  assert.equal(get('Select').value, '');
  assert.equal(get('Preview').value, '');
  assert.equal(get('Confirm').disabled, true);
  await get('Confirm').onclick();
  choose(1);
  assert.equal(get('Title').value, unsafe);
  assert.equal(get('Preview').value, 'User: ' + unsafe);
  choose(0);
  assert.match(get('Info').textContent, /outside the selected branch/);
  assert.equal(get('Preview').value.includes(unsafe), false);
  get('Title').value = 'Edited';
  get('Preview').value = 'Reviewed text';
  get('Preview').oninput();
  assert.equal(calls.length, 0);
  await get('Confirm').onclick();
  assert.deepEqual(calls, [{ title: 'Edited', text: 'Reviewed text' }]);
  assert.equal(dialog.open, false);
});

test('local file preview blocks oversized confirmation, exposes reversible excerpts and allows cancellation', async t => {
  const calls: Draft[] = [];
  const { dialog, get } = openFake(t, async payload => { calls.push(payload); });
  const raw = '🧭'.repeat(6200);
  get('File').files = [new File([raw], 'history.md')];
  await get('File').onchange();
  assert.equal(get('Preview').value, raw);
  assert.equal(get('Confirm').disabled, true);
  await get('Confirm').onclick();
  get('Edges').onclick();
  assert.ok(get('Preview').value.length <= 12000);
  assert.match(get('Coverage').textContent, /12400.*省略/);
  assert.equal(get('Confirm').disabled, false);
  get('Restore').onclick();
  assert.equal(get('Preview').value, raw);
  get('Recent').onclick();
  assert.match(get('Preview').value, /^〔本机摘录/);
  get('Preview').value = 'x'.repeat(12001);
  get('Preview').oninput();
  assert.equal(get('Confirm').disabled, true);
  get('Preview').value = 'x'.repeat(12000);
  get('Preview').oninput();
  assert.equal(get('Confirm').disabled, false);
  get('Cancel').onclick();
  assert.equal(calls.length, 0);
  assert.equal(dialog.open, false);
  assert.equal(get('Preview').value, '');
});

test('pending confirmation is awaited exactly once and failure preserves the preview for retry', async t => {
  const pending = Promise.withResolvers<void>();
  let attempts = 0;
  const { dialog, get, paste } = openFake(t, async () => {
    if (++attempts === 1) await pending.promise;
  });
  paste('Grok: hello');
  const first = get('Confirm').onclick();
  await get('Confirm').onclick();
  assert.equal(attempts, 1);
  assert.equal(dialog.open, true);
  pending.reject(new Error('synthetic rejection'));
  await first;
  assert.equal(get('Error').textContent, 'synthetic rejection');
  assert.equal(get('Preview').value, 'Grok: hello');
  assert.equal(dialog.open, true);
  await get('Confirm').onclick();
  assert.equal(attempts, 2);
  assert.equal(dialog.open, false);
});

test('malformed files and stale asynchronous reads cannot overwrite an explicitly chosen draft', async t => {
  const { get, paste } = openFake(t, async () => assert.fail('Unexpected confirmation'));
  const input = get('File');
  input.files = [new File([new Uint8Array([0xff])], 'bad.txt')];
  await input.onchange();
  assert.match(get('Error').textContent, /UTF-8/);
  const delayed = Promise.withResolvers<ArrayBuffer>();
  input.files = [{ name: 'stale.txt', arrayBuffer: () => delayed.promise }];
  const read = input.onchange();
  paste('new');
  delayed.resolve(new TextEncoder().encode('old').buffer);
  await read;
  assert.equal(get('Preview').value, 'new');
  get('Back').onclick();
  paste('{"broken":');
  assert.equal(get('Preview').value, '');
  assert.equal(get('Confirm').disabled, true);
  get('Cancel').onclick();
});

test('pasted and fenced exports filter private wrappers and conflicting roles even with leading null entries', () => {
  const records = [null, { role: 'system', messages: [turn('assistant', 'private')] },
    { role: 'assistant', message: turn('system', 'private') },
    { author: 'human', message: 'question' }, { sender: 'grok', message: 'answer' },
    { role: 'assistant', content: 'private', metadata: { isVisuallyHiddenFromConversation: true } },
  ];
  const json = JSON.stringify(records);
  for (const source of [json, ['```json', json, '```'].join('\n')]) {
    const choices = parseConversationImport(source, { locale: 'en-GB' });
    assert.equal(choices.length, 1);
    assert.equal(choices[0].read().text, 'User: question\n\nAssistant: answer');
  }
});

test('UTF-8 JSON picker shows an overlong title intact and requires correction before sharing', async t => {
  const calls: Draft[] = [];
  const { get } = openFake(t, async draft => { calls.push(draft); });
  const title = '长'.repeat(161);
  get('File').files = [new File([JSON.stringify([{ ...chat, title }])], 'conversations.json')];
  await get('File').onchange();
  assert.equal(get('Title').value, title);
  assert.match(get('Warning').textContent, /160/);
  await get('Confirm').onclick();
  get('Title').value = '短标题';
  get('Title').oninput();
  get('Preview').value = '含\u0000空字符';
  get('Preview').oninput();
  assert.equal(get('Confirm').disabled, true);
  assert.match(get('Warning').textContent, /空字符/);
  assert.equal(calls.length, 0);
  get('Preview').value = 'a'.repeat(12000);
  await get('Confirm').onclick();
  assert.deepEqual(calls, [{ title: '短标题', text: 'a'.repeat(12000) }]);
});
