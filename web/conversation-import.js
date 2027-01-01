// The module has no startup side effects. Only openConversationImport touches the DOM.
const LIMIT = 12000;
const TITLE_LIMIT = 160;
const translator = locale => /^en(?:[-_]|$)/i.test(locale) ? (_, en) => en : zh => zh;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const normal = text => text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();

function roleOf(role) {
  if (typeof role !== 'string') return '';
  if (/^(user|human|you|用户|用户提问|你|我)$/i.test(role)) return 'user';
  if (/^(assistant|ai|bot|model|claude|gemini|grok|chatgpt|助手|回答)$/i.test(role)) return 'assistant';
  return '';
}

function privatePart(item) {
  const role = item.role ?? item.author?.role ?? item.sender;
  if ([role, item.type].some(v => typeof v === 'string' && /^(system|developer|function|analysis|thinking|reasoning|tool(?:_.*)?)$/i.test(v))) return true;
  return item.hidden || item.is_hidden || item.isHidden || item.is_visually_hidden_from_conversation
    || item.visible === false || item.thought === true || item.is_thought || item.thinking === true || item.isThinking
    || item.isReasoning || item.isVisuallyHiddenFromConversation || item.is_meta || item.isMeta
    || item.is_thinking || item.is_reasoning || (item.channel && item.channel !== 'final')
    || (item.recipient && item.recipient !== 'all');
}

function excluded(item) {
  return privatePart(item) || (record(item.metadata) && privatePart(item.metadata));
}

// Strip marked hidden spans, including nested or unfinished blocks. Do not
// render Markdown or HTML. Unlabelled free text still needs human review.
function visibleText(value) {
  const tags = /<(\/?)(think(?:ing)?|redacted_thinking|analysis|reasoning|thoughts?|system|developer|tool(?:_use|_calls?|_results?|_output|_response)?|function(?:_call)?)\b[^<>]*>/gi;
  let text = '', offset = 0;
  const stack = [];
  for (const hit of value.matchAll(tags)) {
    const name = hit[2].toLowerCase();
    if (!stack.length) text += value.slice(offset, hit.index);
    if (hit[1]) {
      if (stack.at(-1) === name) stack.pop();
    } else if (!hit[0].endsWith('/>')) stack.push(name);
    offset = hit.index + hit[0].length;
  }
  if (!stack.length) text += value.slice(offset);
  return normal(text);
}

function transcript(value) {
  const lines = [];
  let skip = false;
  // A labelled private turn ends at the next visible speaker, never at a blank line.
  const speaker = /^\s*(?:[>#*_-]+\s*)?\[?([a-z\u4e00-\u9fff][a-z _\u4e00-\u9fff-]{0,40}?)\*{0,2}\s*(?:[:：\]]|$)/i;
  const privateLabel = /^(system(?: (?:prompt|message|instructions?))?|developer|tool(?:[ _-]?(?:use|calls?|results?|output|response))?|function(?:[ _-]call)?|analysis|think(?:ing)?|reasoning|thoughts?|系统(?:提示词?|消息|指令)?|开发者(?:指令)?|工具(?:调用|结果|输出|响应)?|隐藏思考|思考(?:过程)?|推理(?:过程)?)$/i;
  for (const line of visibleText(value).split('\n')) {
    const name = speaker.exec(line)?.[1].trim().replace(/(?: said|回复|说)$/i, '');
    if (name && roleOf(name)) skip = false;
    else if (name && privateLabel.test(name)) skip = true;
    if (!skip) lines.push(line);
  }
  return lines.join('\n').trim();
}

function textBlock(block) {
  if (typeof block === 'string') return block;
  if (!record(block) || excluded(block) || (block.role && !roleOf(block.role))) return '';
  const types = [block.type, block.content_type].filter(type => type != null);
  if (types.some(type => !['text', 'input_text', 'output_text', 'multimodal_text'].includes(type))) return '';
  if (Array.isArray(block.parts)) {
    return block.parts.map(part => Array.isArray(part?.parts) ? '' : textBlock(part)).filter(Boolean).join('\n');
  }
  return typeof block.text === 'string' ? block.text : '';
}

function visibleMessage(row) {
  if (!record(row) || excluded(row)) return null;
  // JSONL can wrap messages in Claude events or response_item payloads.
  const msg = row.type === 'response_item' ? row.payload : record(row.message) ? row.message : row;
  if (!record(msg) || (row !== msg && excluded(msg))) return null;
  const roles = [];
  for (const part of row === msg ? [row] : [row, msg]) {
    const typeRole = roleOf(part.type);
    if (part.type && !['message', 'response_item', 'text', 'input_text', 'output_text'].includes(part.type) && !typeRole) return null;
    if (part.content_type && !['text', 'multimodal_text'].includes(part.content_type)) return null;
    const author = typeof part.author === 'string' ? part.author : part.author?.role;
    for (const role of [part.role, author, part.sender]) {
      if (role != null) roles.push(roleOf(role));
    }
    if (typeRole) roles.push(typeRole);
  }
  const role = roles[0];
  if (!role || roles.some(other => other !== role)) return null;
  const content = msg.content ?? msg.parts;
  // Never fall back to a flattened field when a structured export contains
  // only tool results, hidden thinking, attachments or unknown block types.
  let raw;
  if (Array.isArray(content) && content.length) raw = content.map(textBlock).filter(Boolean).join('\n');
  else if (content == null || Array.isArray(content)) raw = [msg.text, msg.message].find(value => typeof value === 'string') || '';
  else raw = textBlock(content);
  const text = visibleText(raw);
  return text ? { role, text } : null;
}

function renderMessages(messages, tr, offBranch = 0) {
  const turns = [];
  for (const message of messages) {
    const turn = visibleMessage(message);
    if (!turn) continue;
    const label = turn.role === 'user' ? tr('用户', 'User') : tr('助手', 'Assistant');
    turns.push(label + tr('：', ': ') + turn.text);
  }
  if (!turns.length) throw new Error(tr('没有找到可导入的用户或助手正文。', 'No visible user or assistant text was found.'));
  return { text: turns.join('\n\n'), kept: turns.length, skipped: messages.length - turns.length, offBranch };
}

function chatBranches(chat, title, tr) {
  const mapping = chat.mapping;
  const ids = Object.keys(mapping);
  const invalid = () => new Error(tr('对话分支不完整或存在循环，请重新导出。', 'The conversation branch is incomplete or cyclic. Export it again.'));
  let leaves = [chat.current_node];
  if (chat.current_node == null) {
    const parents = new Set(ids.map(id => mapping[id]?.parent));
    leaves = ids.filter(id => !parents.has(id));
    if (!leaves.length) return [{ title, read() { throw invalid(); } }];
  }
  return leaves.map((leaf, index) => ({
    title: leaves.length === 1 ? title : title + tr(' · 分支 ', ' · Branch ') + (index + 1),
    read() {
      const path = [], visited = new Set();
      let id = leaf;
      while (id != null) {
        if (typeof id !== 'string' || !Object.hasOwn(mapping, id) || visited.has(id) || !record(mapping[id])) throw invalid();
        visited.add(id);
        const node = mapping[id];
        if (node.message) path.push(excluded(node) ? null : node.message);
        id = node.parent;
      }
      return renderMessages(path.reverse(), tr, ids.length - visited.size);
    },
  }));
}

function conversations(data, tr) {
  const entries = data?.conversations ?? data?.chats ?? data;
  const rows = Array.isArray(entries) ? entries : [entries];
  const result = [];
  const groups = new Map();
  const fallback = () => tr('导入的对话 ', 'Imported conversation ') + (result.length + 1);
  for (const row of rows) {
    if (!record(row)) continue;
    const messages = row.chat_messages ?? row.messages;
    if ((record(row.mapping) || Array.isArray(messages)) && excluded(row)) continue;
    if (record(row.mapping) || Array.isArray(messages)) {
      const name = [row.title, row.name].find(value => typeof value === 'string' && value.trim());
      const title = (name && visibleText(name).replace(/\s+/g, ' ')) || fallback();
      if (record(row.mapping)) {
        for (const branch of chatBranches(row, title, tr)) result.push(branch);
      } else {
        result.push({ title, read: () => renderMessages(messages, tr) });
      }
    } else if (row.role || row.sender || row.author || record(row.message) || row.type === 'response_item' || roleOf(row.type)) {
      const id = row.conversation_id ?? row.conversationId ?? row.sessionId ?? row.session_id ?? row.chat_id ?? '';
      if (!groups.has(id)) {
        const group = [];
        groups.set(id, group);
        result.push({ title: fallback(), read: () => renderMessages(group, tr) });
      }
      groups.get(id).push(row);
    }
  }
  if (!result.length) throw new Error(tr('无法识别对话结构，请选择对话导出文件或粘贴可见正文。', 'Unknown chat format. Choose a conversation export or paste visible text.'));
  return result;
}

function parseLines(text, tr) {
  const rows = [];
  for (const [i, line] of text.split('\n').entries()) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); }
    catch { throw new Error(tr('无效的 JSONL，行号 ', 'Invalid JSONL at line ') + (i + 1)); }
  }
  return rows;
}

const supportedFile = name => /\.(txt|md|json|jsonl)$/i.test(name);
const fileHint = tr => tr('只支持 .txt、.md、.json 和 .jsonl。', 'Choose a .txt, .md, .json or .jsonl file.');

// A picker receives only titles. Resolve one transcript after the user chooses.
export function parseConversationImport(source, { fileName = '', locale } = {}) {
  const tr = translator(locale);
  let text = normal(source);
  const fence = /^```(?:jsonl?|ndjson)?[ \t]*\n([\s\S]*?)\n```$/i.exec(text);
  if (fence && /^\s*[\[{]/.test(fence[1])) text = normal(fence[1]);
  if (!text || text.includes('\0')) throw new Error(tr('请选择非空的 UTF-8 文本。', 'Choose non-empty UTF-8 text.'));
  const ext = fileName.split('.').at(-1).toLowerCase();
  if (fileName && !supportedFile(fileName)) throw new Error(fileHint(tr));
  if (ext === 'jsonl') return conversations(parseLines(text, tr), tr);
  if (ext === 'json' || /^(?:\{|\[\s*(?:[{"\[\]]|(?:null|true|false|-?\d+(?:\.\d+)?)\s*[,\]]|$))/.test(text)) {
    let parsed;
    try { parsed = JSON.parse(text); }
    catch {
      if (ext !== 'json' && text.includes('\n')) return conversations(parseLines(text, tr), tr);
      throw new Error(tr('JSON 无法解析，请检查导出文件。', 'Invalid JSON. Check the exported file.'));
    }
    return conversations(parsed, tr);
  }
  return [{
    title: tr('导入的对话', 'Imported conversation'),
    read() {
      const visible = transcript(text);
      if (!visible) throw new Error(tr('没有可供导入的可见文字。', 'No visible text to import.'));
      return { text: visible, kept: null, skipped: 0, offBranch: 0 };
    },
  }];
}

// This is an explicit extract, never a generated summary. The omission
// marker travels with the draft, even when the excerpt cuts through a turn.
export function compressConversation(text, mode, locale) {
  const tr = translator(locale);
  if (!['edges', 'recent'].includes(mode)) throw new RangeError('Unknown excerpt mode');
  if (text.length <= LIMIT) return { text, head: text.length, tail: 0, omitted: 0 };
  const marker = count => tr('〔本机摘录，省略 ' + count + ' 字〕', '[Local excerpt, ' + count + ' characters omitted]');
  const budget = LIMIT - marker(text.length).length - 2;
  let head = mode === 'edges' ? Math.floor(budget / 3) : 0;
  let start = text.length - (budget - head);
  // Prefer a nearby paragraph boundary without discarding a long message.
  const before = text.lastIndexOf('\n', head);
  if (head && before > head - 240) head = before;
  const after = text.indexOf('\n', start);
  if (after >= start && after < start + 240) start = after + 1;
  if (head && /[\uD800-\uDBFF]/.test(text[head - 1])) head--;
  if (/[\uDC00-\uDFFF]/.test(text[start])) start++;
  const first = text.slice(0, head).trimEnd();
  const last = text.slice(start).trimStart();
  const omitted = text.length - first.length - last.length;
  return { text: [first, marker(omitted), last].filter(Boolean).join('\n'), head: first.length, tail: last.length, omitted };
}

const styles = `
#conversationImport {
  width: min(680px, calc(100vw - 28px)); max-height: 90vh; padding: 0;
  color: #202b24; background: #fff; border: 1px solid #d4dbd5; border-radius: 14px;
  box-shadow: 0 20px 72px #15292133; font: 14px/1.5 system-ui, sans-serif;
}
#conversationImport::backdrop { background: #16251e59; }
#conversationImport [hidden] { display: none !important; }
#conversationImport :is(fieldset, section, label) { display: grid; gap: 10px; min-width: 0; }
#conversationImport fieldset { padding: 18px; margin: 0; border: 0; }
#conversationImport label { font-weight: 600; gap: 4px; }
#conversationImport h2 { margin: 0; font-size: 18px; }
#conversationImport p { margin: 0; color: #526056; font-size: 13px; overflow-wrap: anywhere; }
#conversationImport :is(input,textarea,select,button) {
  box-sizing: border-box; min-width: 0; padding: 8px 10px; font: inherit;
  color: inherit; background: white; border: 1px solid #bcc9c0; border-radius: 8px;
}
#conversationImport :is(input,textarea,select) { width: 100%; font-weight: 400; }
#conversationImport textarea { min-height: 110px; resize: vertical; white-space: pre-wrap; }
#conversationImport button { cursor: pointer; font-weight: 600; }
#conversationImport button:disabled { opacity: .5; cursor: default; }
#conversationImport :is(button,input,textarea,select):focus-visible { outline: 2px solid #207955; outline-offset: 2px; }
#conversationImport div { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
#conversationImport #conversationImportFooter { justify-content: flex-end; }
#conversationImport #conversationImportConfirm { background: #195b41; border-color: #195b41; color: white; }
#conversationImport #conversationImportShare { background: #fff6dc; color: #69490c; padding: 10px 12px; border-radius: 8px; }
#conversationImport #conversationImportError, #conversationImport [aria-invalid="true"] { color: #ab3123; }
#conversationImport #conversationImportError:empty { display: none; }
`;

export function openConversationImport({ onConfirm, locale } = {}) {
  if (typeof onConfirm !== 'function') throw new TypeError('onConfirm must be a function');
  const tr = translator(locale);
  const dialog = document.createElement('dialog');
  dialog.id = 'conversationImport';
  dialog.translate = false;
  dialog.lang = tr('zh-CN', 'en');
  dialog.setAttribute('aria-labelledby', 'conversationImportHeading');
  dialog.setAttribute('aria-describedby', 'conversationImportShare');

  function add(parent, tag, id, text) {
    const node = document.createElement(tag);
    if (id) node.id = 'conversationImport' + id;
    if (text) node.textContent = text;
    parent.append(node);
    return node;
  }
  function field(parent, tag, id, label) {
    const node = add(add(parent, 'label', '', label), tag, id);
    node.autocomplete = 'off';
    node.spellcheck = false;
    node.translate = false;
    return node;
  }
  function button(parent, id, label) {
    const node = add(parent, 'button', id, label);
    node.type = 'button';
    return node;
  }
  add(dialog, 'style', '', styles);
  const panel = add(dialog, 'fieldset');
  add(panel, 'h2', 'Heading', tr('导入对话历史', 'Import conversation history'));
  add(panel, 'p', 'Share', tr(
    '仅在本机解析，确认只带回草稿。保存到项目后，历史会在项目所有成员间共享，后续请求可能会把它发给成员使用的模型。历史只作参考，不能授权操作。请先删除隐私和密钥。',
    'Parsed on this device. Confirming returns a draft. Once saved, it is shared with all project members and may go to their models on future requests. History cannot authorize actions. Remove secrets and private information first.'));
  const source = add(panel, 'section');
  const file = field(source, 'input', 'File', tr('选择本机文件（UTF-8）', 'Choose a local file (UTF-8)'));
  file.type = 'file';
  file.accept = '.txt,.md,.json,.jsonl';
  add(source, 'p', '', tr('支持 ChatGPT conversations.json、Claude 导出、messages 数组、JSONL 和文本。请先解压压缩包。',
    'Supports ChatGPT conversations.json, Claude exports, messages arrays, JSONL and text. Unzip archives first.'));
  const paste = field(source, 'textarea', 'Paste', tr('或粘贴 Gemini、Grok 等对话正文或导出数据', 'Or paste chat text from Gemini, Grok or another service, or an export'));
  paste.rows = 6;
  const parse = button(source, 'Parse', tr('预览粘贴内容', 'Preview pasted text'));
  const picker = add(panel, 'section');
  const select = field(picker, 'select', 'Select', tr('选择一段对话（切换会重置编辑）', 'Select a conversation (switching resets edits)'));
  const editor = add(panel, 'section');
  const title = field(editor, 'input', 'Title', tr('历史标题（最多 160 字）', 'History title (up to 160 characters)'));
  const warning = add(editor, 'p', 'Warning');
  warning.setAttribute('role', 'alert');
  warning.setAttribute('aria-invalid', 'true');
  const info = add(editor, 'p', 'Info');
  const preview = field(editor, 'textarea', 'Preview', tr('共享内容预览，可编辑', 'Shared text, editable preview'));
  preview.rows = 8;
  const count = add(editor, 'p', 'Count');
  count.setAttribute('role', 'status');
  preview.setAttribute('aria-describedby', count.id);
  const options = add(editor, 'section');
  add(options, 'p', '', tr('超过 12,000 字。可手动精简或本机摘录。摘录只保留选中范围，可能切开单条消息；未保留的文字不会共享。',
    'Over 12,000 characters. Edit manually or extract locally. Excerpts may split a message. Omitted text will not be shared.'));
  const methods = add(options, 'div');
  const edges = button(methods, 'Edges', tr('保留首尾（约 1:2）', 'Keep start and end (about 1:2)'));
  const recent = button(methods, 'Recent', tr('只保留最近内容', 'Keep recent text only'));
  const coverage = add(editor, 'p', 'Coverage');
  const restore = button(editor, 'Restore', tr('还原摘录前版本（替换当前编辑）', 'Restore pre-excerpt text (replaces current edits)'));
  const error = add(panel, 'p', 'Error');
  error.setAttribute('role', 'alert');
  const footer = add(panel, 'div', 'Footer');
  const back = button(footer, 'Back', tr('重选来源', 'Change source'));
  const cancel = button(footer, 'Cancel', tr('取消', 'Cancel'));
  const confirm = button(footer, 'Confirm', tr('确认导入草稿', 'Use preview as draft'));
  picker.hidden = editor.hidden = back.hidden = restore.hidden = coverage.hidden = true;
  confirm.disabled = true;

  let choices = [], original = '', revision = 0, saving = false;
  function update() {
    const n = preview.value.length;
    count.textContent = n.toLocaleString('en-US') + tr(' / 12,000 字（含换行，按 UTF-16 计）', ' / 12,000 UTF-16 units including line breaks');
    count.setAttribute('aria-invalid', String(n > LIMIT));
    options.hidden = n <= LIMIT;
    const tooLong = title.value.length > TITLE_LIMIT;
    const invalidText = title.value.includes('\0') || preview.value.includes('\0');
    warning.textContent = tooLong ? tr('标题超过 160 字，请手动缩短。', 'The title exceeds 160 characters. Shorten it before importing.')
      : invalidText ? tr('标题或正文含有空字符，请清除后再导入。', 'Remove null characters from the title or text before importing.') : '';
    warning.hidden = !warning.textContent;
    confirm.disabled = saving || editor.hidden || tooLong || invalidText || n > LIMIT || !preview.value.trim();
  }
  function resetEditor() {
    editor.hidden = true;
    original = preview.value = title.value = error.textContent = '';
    coverage.hidden = restore.hidden = true;
    update();
  }
  function choose(index) {
    resetEditor();
    if (index === '') return;
    try {
      const choice = choices[Number(index)];
      const data = choice.read();
      title.value = choice.title;
      preview.value = data.text;
      info.textContent = data.kept == null
        ? tr('纯文本只能按标记识别隐藏内容，请逐项核对。', 'Plain text can only be filtered by explicit labels. Check the preview carefully.')
        : tr('可见消息 ' + data.kept + ' 条，跳过 ' + data.skipped + ' 条。仅保留用户和助手正文。',
          data.kept + ' visible messages, ' + data.skipped + ' skipped. Only user and assistant text is included.');
      if (data.offBranch) info.textContent += tr(' 另排除其他分支的 ' + data.offBranch + ' 个节点。', ' Excluded ' + data.offBranch + ' nodes outside the selected branch.');
      editor.hidden = false;
      update();
      preview.focus();
    } catch (err) { error.textContent = err.message; }
  }
  function load(raw, name) {
    error.textContent = '';
    try {
      choices = parseConversationImport(raw, { fileName: name, locale });
    } catch (err) {
      error.textContent = err.message;
      return;
    }
    source.hidden = true;
    back.hidden = false;
    picker.hidden = choices.length === 1;
    if (picker.hidden) return choose(0);
    select.replaceChildren();
    add(select, 'option', '', tr('请选择要预览的对话', 'Choose one conversation to preview')).value = '';
    choices.forEach((choice, i) => {
      add(select, 'option', '', (i + 1) + '. ' + choice.title).value = String(i);
    });
    select.value = '';
    select.focus();
  }
  function excerpt(mode) {
    original = preview.value;
    const result = compressConversation(original, mode, locale);
    preview.value = result.text;
    const { head, tail, omitted } = result;
    coverage.textContent = tr(
      '摘录时共 ' + original.length + ' 字，保留开头 ' + head + ' 字、末尾 ' + tail + ' 字，省略 ' + omitted + ' 字。省略标记计入上限。',
      'Original length ' + original.length + '. Kept ' + head + ' from the start and ' + tail + ' from the end. Omitted ' + omitted + '. The marker counts toward the limit.');
    coverage.hidden = restore.hidden = false;
    update();
    preview.focus();
  }
  edges.onclick = () => excerpt('edges');
  recent.onclick = () => excerpt('recent');
  restore.onclick = () => {
    preview.value = original;
    original = '';
    coverage.hidden = restore.hidden = true;
    update();
    preview.focus();
  };
  preview.oninput = title.oninput = () => { error.textContent = ''; update(); };
  select.onchange = () => choose(select.value);
  back.onclick = () => {
    revision++;
    choices = [];
    select.replaceChildren();
    resetEditor();
    back.hidden = picker.hidden = true;
    source.hidden = false;
    paste.focus();
  };
  paste.oninput = () => { revision++; error.textContent = ''; };
  parse.onclick = () => { revision++; load(paste.value, ''); };
  file.onchange = async () => {
    const selected = file.files[0];
    if (!selected) return;
    file.value = '';
    const ticket = ++revision;
    if (!supportedFile(selected.name)) { error.textContent = fileHint(tr); return; }
    error.textContent = tr('正在本机读取…', 'Reading locally…');
    try {
      const buffer = await selected.arrayBuffer();
      if (ticket !== revision || !dialog.open) return;
      const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
      load(text, selected.name);
    } catch {
      if (ticket === revision && dialog.open) error.textContent = tr('无法读取，请检查文件是否为 UTF-8 文本。', 'Cannot read this file. Check that it is UTF-8 text.');
    }
  };
  cancel.onclick = () => { if (!saving) dialog.close(); };
  dialog.oncancel = event => { if (saving) event.preventDefault(); };
  dialog.onclose = () => {
    revision++;
    choices = [];
    original = paste.value = preview.value = title.value = '';
    select.replaceChildren();
    dialog.remove();
  };
  confirm.onclick = async () => {
    update();
    if (!dialog.open || confirm.disabled) return;
    saving = panel.disabled = true;
    error.textContent = '';
    try {
      await onConfirm({ title: title.value.trim(), text: preview.value });
      dialog.close();
    } catch (err) {
      error.textContent = err?.message || tr('导入失败，请检查后重试。', 'Import failed. Check the draft and try again.');
    } finally {
      saving = panel.disabled = false;
      update();
    }
  };
  // Keep desktop composer shortcuts and delegated actions out of this dialog.
  for (const type of ['click', 'input', 'change', 'keydown']) dialog.addEventListener(type, event => event.stopPropagation());
  document.body.append(dialog);
  dialog.showModal();
  paste.focus();
  return dialog;
}
