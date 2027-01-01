#!/usr/bin/env node
// MESH 0-Token 静态质量门禁。纯 Node 24，无第三方依赖，不调用任何模型或网络。
// 用法：node test/static-audit.mjs [--root <dir>] [--only id1,id2]
// 每条违规输出一行：" - <id> <相对路径>:<行号> <说明>"；任一检查失败退出码为 1。
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SKIP_DIRS = new Set(['node_modules', '.git', '.mesh-worktrees', 'releases', 'coverage']);

// ---------- 通用工具 ----------

export function hasUtf8Bom(buf) {
  return Boolean(buf) && buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
}

export function assertUtf8NoBom(path) {
  const buf = readFileSync(path);
  if (hasUtf8Bom(buf)) {
    const error = new Error(`${path} 以 UTF-8 BOM (EF BB BF) 开头`);
    error.code = 'UTF8_BOM';
    throw error;
  }
  return true;
}

function rel(root, file) {
  return relative(root, file).split(sep).join('/') || '.';
}

function walk(dir, exts, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(join(dir, entry.name), exts, out);
    } else if (entry.isFile() && (!exts || exts.includes(extname(entry.name).toLowerCase()))) {
      out.push(join(dir, entry.name));
    }
  }
  return out;
}

function readText(file) {
  const buf = readFileSync(file);
  return (hasUtf8Bom(buf) ? buf.subarray(3) : buf).toString('utf8');
}

function lineIndex(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  return pos => {
    let lo = 0, hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= pos) lo = mid; else hi = mid - 1;
    }
    return lo + 1;
  };
}

function isDir(path) {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

const REGEX_KEYWORDS = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await']);

// 轻量 JS/TS 词法：state[i] 0=代码 1=字符串/模板/正则 2=注释。保留换行便于定位行号。
export function lexJs(src) {
  const n = src.length;
  const state = new Uint8Array(n);
  const stack = [];
  let lastSig = '';
  let lastWord = '';
  let i = 0;
  while (i < n) {
    const top = stack[stack.length - 1];
    const c = src[i];
    if (top && top.t === 'tpl') {
      if (c === '\\') { state[i] = 1; if (i + 1 < n) state[i + 1] = 1; i += 2; continue; }
      if (c === '`') { state[i] = 1; stack.pop(); i++; lastSig = ')'; lastWord = ''; continue; }
      if (c === '$' && src[i + 1] === '{') { state[i] = 1; state[i + 1] = 1; i += 2; stack.push({ t: 'expr', depth: 0 }); lastSig = '{'; lastWord = ''; continue; }
      state[i] = 1; i++; continue;
    }
    const d = src[i + 1];
    if (c === '/' && d === '/') { while (i < n && src[i] !== '\n') state[i++] = 2; continue; }
    if (c === '/' && d === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end < 0 ? n : end + 2;
      for (; i < stop; i++) state[i] = 2;
      continue;
    }
    if (c === '"' || c === "'") {
      state[i++] = 1;
      while (i < n && src[i] !== c && src[i] !== '\n') {
        if (src[i] === '\\') state[i++] = 1;
        if (i < n) state[i++] = 1;
      }
      if (i < n && src[i] === c) state[i++] = 1;
      lastSig = ')'; lastWord = '';
      continue;
    }
    if (c === '`') { state[i++] = 1; stack.push({ t: 'tpl' }); continue; }
    if (c === '/') {
      const regexAllowed = !/[\w$)\]]/.test(lastSig) || REGEX_KEYWORDS.has(lastWord);
      if (regexAllowed) {
        let j = i + 1, inClass = false, ok = false;
        for (; j < n && src[j] !== '\n'; j++) {
          const ch = src[j];
          if (ch === '\\') { j++; continue; }
          if (ch === '[') inClass = true;
          else if (ch === ']') inClass = false;
          else if (ch === '/' && !inClass) { ok = true; break; }
        }
        if (ok) {
          j++;
          while (j < n && /[a-z]/i.test(src[j])) j++;
          for (let k = i; k < j; k++) state[k] = 1;
          i = j; lastSig = ')'; lastWord = '';
          continue;
        }
      }
    }
    if (top && top.t === 'expr') {
      if (c === '{') top.depth++;
      else if (c === '}') {
        if (top.depth === 0) { state[i++] = 1; stack.pop(); continue; }
        top.depth--;
      }
    }
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') { i++; continue; }
    if (/[\w$]/.test(c)) {
      let j = i;
      while (j < n && /[\w$]/.test(src[j])) j++;
      lastWord = src.slice(i, j); lastSig = src[j - 1]; i = j;
      continue;
    }
    lastSig = c; lastWord = ''; i++;
  }
  const mask = keep => {
    let out = '';
    let from = 0;
    for (let k = 0; k <= n; k++) {
      if (k === n || !keep(state[k])) {
        out += src.slice(from, k);
        if (k < n) { const ch = src[k]; out += ch === '\n' || ch === '\r' ? ch : ' '; }
        from = k + 1;
      }
    }
    return out;
  };
  return { state, code: mask(s => s === 0), noComments: mask(s => s !== 2) };
}

function violation(file, line, message) {
  return { file, line, message };
}

function missingDir(root, name) {
  return violation(`${name}/`, 0, `缺少 ${name}/ 目录（${rel(process.cwd(), join(root, name))}），检查无法执行，按失败处理`);
}

// ---------- 检查 1：Node 24 TS 铁律 ----------

const IDENT = '[A-Za-z_$][\\w$]*';

function splitTopLevel(text) {
  const parts = [];
  let depth = 0, from = 0;
  for (let k = 0; k < text.length; k++) {
    const ch = text[k];
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth--;
    else if (ch === ',' && depth === 0) { parts.push([from, text.slice(from, k)]); from = k + 1; }
  }
  parts.push([from, text.slice(from)]);
  return parts;
}

function exportTable(code) {
  const typeOnly = new Set();
  const values = new Set();
  let opaque = /\bexport\s*\*/.test(code) || /\bexport\s+(?:const|let|var)\s*[{[]/.test(code);
  for (const m of code.matchAll(new RegExp(`\\bexport\\s+(?:declare\\s+)?(?:type|interface)\\s+(${IDENT})`, 'g'))) typeOnly.add(m[1]);
  for (const m of code.matchAll(new RegExp(`\\bexport\\s+(?:default\\s+)?(?:declare\\s+)?(?:async\\s+)?(?:abstract\\s+)?(?:function\\s*\\*?|class|const|let|var|enum)\\s*(${IDENT})`, 'g'))) values.add(m[1]);
  for (const m of code.matchAll(/\bexport\s+(type\s+)?\{([^}]*)\}/g)) {
    for (const item of m[2].split(',')) {
      const t = item.trim();
      if (!t) continue;
      const isType = Boolean(m[1]) || /^type\s/.test(t);
      const name = t.replace(/^type\s+/, '').split(/\s+as\s+/).pop().trim();
      (isType ? typeOnly : values).add(name);
    }
  }
  if (/\bexport\s+default\b/.test(code)) values.add('default');
  return { typeOnly, values, opaque };
}

export function checkTsRules(root) {
  const srcDir = join(root, 'src');
  if (!isDir(srcDir)) return [missingDir(root, 'src')];
  const files = walk(srcDir, ['.ts', '.mts', '.cts']);
  const out = [];
  const lexed = new Map();
  const lex = file => {
    if (!lexed.has(file)) { const text = readText(file); lexed.set(file, { text, ...lexJs(text) }); }
    return lexed.get(file);
  };
  const exportsCache = new Map();
  const exportsOf = file => {
    if (!exportsCache.has(file)) exportsCache.set(file, exportTable(lex(file).code));
    return exportsCache.get(file);
  };
  for (const file of files) {
    const { text, code, noComments, state } = lex(file);
    const at = lineIndex(text);
    const r = rel(root, file);
    for (const m of code.matchAll(new RegExp(`\\b(?:export\\s+)?(?:declare\\s+)?(?:const\\s+)?enum\\s+(${IDENT})\\s*\\{`, 'g'))) {
      out.push(violation(r, at(m.index), `禁止 enum ${m[1]}：Node 24 类型剥离不支持，改用 as const 对象或联合类型`));
    }
    for (const m of code.matchAll(/(^|[^\w$.])constructor\s*\(/g)) {
      const open = m.index + m[0].length - 1;
      let depth = 0, close = -1;
      for (let k = open; k < code.length; k++) {
        if (code[k] === '(') depth++;
        else if (code[k] === ')' && --depth === 0) { close = k; break; }
      }
      if (close < 0) continue;
      const inner = code.slice(open + 1, close);
      for (const [offset, part] of splitTopLevel(inner)) {
        const lead = part.match(/^\s*(?:@[\w$.]+(?:\([^)]*\))?\s*)*/)[0];
        const mod = part.slice(lead.length).match(/^(public|private|protected|readonly|override)\s+(?=[\w$[{])/);
        if (mod) out.push(violation(r, at(open + 1 + offset + lead.length), `禁止构造函数参数属性 "${mod[1]}"：改为显式字段声明并在构造函数内赋值`));
      }
    }
    for (const m of code.matchAll(new RegExp(`(^|[^\\w$.])(namespace|module)\\s+(${IDENT}(?:\\.${IDENT})*)\\s*\\{`, 'g'))) {
      const before = code.slice(Math.max(0, m.index - 40), m.index + m[1].length);
      if (/\bdeclare\s*$/.test(before)) continue;
      out.push(violation(r, at(m.index + m[1].length), `禁止非 declare 的 ${m[2]} ${m[3]}：Node 24 类型剥离不支持`));
    }
    for (const m of code.matchAll(new RegExp(`\\bimport\\s+(?:type\\s+)?${IDENT}\\s*=\\s*require\\s*\\(`, 'g'))) {
      out.push(violation(r, at(m.index), '禁止 import x = require()：改用 ESM import'));
    }
    for (const m of code.matchAll(/\bexport\s*=(?![=>])/g)) {
      out.push(violation(r, at(m.index), '禁止 export =：改用 ESM export'));
    }
    // 纯类型导入必须使用 import type：相对导入的名字若在目标文件中只以 type/interface 导出，运行时会抛 SyntaxError。
    for (const m of noComments.matchAll(/\bimport\s+(?!type\b)([^;'"`]*?)\s*from\s*(['"])(\.{1,2}\/[^'"]+)\2/g)) {
      if (state[m.index] !== 0) continue;
      const braces = m[1].match(/\{([^}]*)\}/);
      if (!braces) continue;
      let target = resolve(dirname(file), m[3]);
      if (!existsSync(target) && existsSync(`${target}.ts`)) target = `${target}.ts`;
      if (!existsSync(target) || !/\.(m|c)?ts$/.test(target)) continue;
      const table = exportsOf(target);
      if (table.opaque) continue;
      const bracesStart = m.index + m[0].indexOf('{', m[0].indexOf(m[1]));
      let cursor = 0;
      for (const item of braces[1].split(',')) {
        const local = cursor;
        cursor += item.length + 1;
        const t = item.trim();
        if (!t || /^type\s/.test(t)) continue;
        const name = t.split(/\s+as\s+/)[0].trim();
        if (table.typeOnly.has(name) && !table.values.has(name)) {
          out.push(violation(r, at(bracesStart + 1 + local + item.indexOf(t)), `"${name}" 在 ${rel(root, target)} 中只以类型导出，必须使用 import type`));
        }
      }
    }
  }
  return out;
}

// ---------- 检查 2：desktop.ts 静态资源注册 ----------

const MIME_BY_EXT = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

export function checkDesktopAssets(root) {
  const out = [];
  const srcDir = join(root, 'src');
  const webDir = join(root, 'web');
  if (!isDir(srcDir)) out.push(missingDir(root, 'src'));
  if (!isDir(webDir)) out.push(missingDir(root, 'web'));
  if (out.length) return out;
  const desktop = join(srcDir, 'desktop.ts');
  if (!existsSync(desktop)) return [violation('src/desktop.ts', 0, '缺少 src/desktop.ts，无法核对静态资源注册')];
  const text = readText(desktop);
  const { noComments, state } = lexJs(text);
  const at = lineIndex(text);
  const routes = new Map();
  const files = new Set();
  const re = /\[\s*(['"])(\/[^'"]*)\1\s*,\s*\[\s*(['"])([^'"]+)\3\s*,\s*(['"])([^'"]+)\5\s*\]\s*\]/g;
  for (const m of noComments.matchAll(re)) {
    if (state[m.index] !== 0) continue;
    const [route, file, mime, line] = [m[2], m[4], m[6], at(m.index)];
    if (routes.has(route)) out.push(violation('src/desktop.ts', line, `资源路由 ${route} 重复注册（首次在第 ${routes.get(route)} 行）`));
    routes.set(route, line);
    files.add(file.replace(/\\/g, '/'));
    if (!existsSync(join(webDir, file))) out.push(violation('src/desktop.ts', line, `资源 ${route} 指向的 web/${file} 不存在`));
    const expected = MIME_BY_EXT[extname(file).toLowerCase()];
    if (expected && !mime.toLowerCase().startsWith(expected)) out.push(violation('src/desktop.ts', line, `资源 ${route} 的 Content-Type "${mime}" 与扩展名不符，应为 ${expected}`));
  }
  if (!routes.size) return [violation('src/desktop.ts', 1, '未解析到任何 [路由, [文件, MIME]] 资源注册，assets 表可能被改坏')];
  out.push(...checkReleaseJson(root));
  const reported = new Set();
  const isServed = path => routes.has(path) || path === '/favicon.ico' || path === '/health' || path.startsWith('/api/');
  for (const file of walk(webDir, ['.html', '.js', '.mjs'])) {
    const ftext = readText(file);
    const fat = lineIndex(ftext);
    const refs = [];
    if (file.endsWith('.html')) {
      for (const m of ftext.matchAll(/\b(?:src|href)\s*=\s*["'](\/(?!\/)[^"'?#\s]*)/g)) refs.push([m.index, m[1]]);
    } else {
      const { noComments: nc, state: st } = lexJs(ftext);
      for (const m of nc.matchAll(/\b(?:import|export)\s*\(?\s*(?:[^;'"`()]*?\sfrom\s*)?(['"])(\.{0,2}\/[^'"]+)\1/g)) {
        if (st[m.index] !== 0) continue;
        const target = '/' + rel(webDir, resolve(dirname(file), m[2].startsWith('/') ? join(webDir, m[2]) : m[2]));
        refs.push([m.index, target]);
      }
    }
    for (const [index, path] of refs) {
      // The HTTPS browser edition serves this module beside an opt-in copy of mobile.html.
      if (rel(webDir, file) === 'mobile-remote.js' && path === '/mobile-link-crypto.js') {
        if (!existsSync(join(webDir, 'mobile-link-crypto.js'))) {
          out.push(violation(rel(root, file), fat(index), '远程手机网页缺少 mobile-link-crypto.js'));
        }
        continue;
      }
      if (isServed(path) || reported.has(path)) continue;
      reported.add(path);
      out.push(violation(rel(root, file), fat(index), `引用的 ${path} 未在 src/desktop.ts 注册`));
    }
  }
  return out;
}

// ---------- 检查 3：i18n 中英文键对齐 ----------

function matchBrace(code, open) {
  let depth = 0;
  for (let k = open; k < code.length; k++) {
    if (code[k] === '{') depth++;
    else if (code[k] === '}' && --depth === 0) return k;
  }
  return -1;
}

function localeKeys(text, code, state, from, to, at) {
  const keys = new Map();
  const dups = [];
  let depth = 0;
  for (let k = from; k < to; k++) {
    const ch = code[k];
    if (ch === '{' || ch === '[' || ch === '(') { depth++; continue; }
    if (ch === '}' || ch === ']' || ch === ')') { depth--; continue; }
    if (depth !== 0) continue;
    if (state[k] === 1 && state[k - 1] === 1) continue;
    let back = k - 1;
    while (back >= from - 1 && /\s/.test(code[back])) back--;
    if (code[back] !== ',' && code[back] !== '{') continue;
    let key = null, end = k;
    if ((text[k] === '"' || text[k] === "'") && state[k] === 1) {
      end = k + 1;
      while (end < to && state[end] === 1) end++;
      key = text.slice(k + 1, end - 1);
    } else if (state[k] === 0 && /[A-Za-z_$]/.test(ch) && (k === from || !/[\w$.]/.test(code[k - 1]))) {
      const m = code.slice(k, k + 200).match(/^[A-Za-z_$][\w$]*/);
      key = m[0];
      end = k + key.length;
    }
    if (key === null) continue;
    const rest = code.slice(end, end + 50).match(/^\s*:/);
    if (!rest) { k = end - 1; continue; }
    const line = at(k);
    if (keys.has(key)) dups.push([key, line, keys.get(key)]);
    else keys.set(key, line);
    k = end - 1;
  }
  return { keys, dups };
}

export function checkI18nParity(root) {
  const webDir = join(root, 'web');
  if (!isDir(webDir)) return [missingDir(root, 'web')];
  const file = join(webDir, 'i18n.js');
  if (!existsSync(file)) return [violation('web/i18n.js', 0, '缺少 web/i18n.js，无法核对中英文键')];
  const text = readText(file);
  const { code, state } = lexJs(text);
  const at = lineIndex(text);
  const dict = code.match(/\bDICTIONARY\s*=\s*\{/);
  if (!dict) return [violation('web/i18n.js', 1, '未找到 DICTIONARY = { ... } 定义')];
  const open = dict.index + dict[0].length - 1;
  const close = matchBrace(code, open);
  if (close < 0) return [violation('web/i18n.js', at(open), 'DICTIONARY 花括号未闭合')];
  const locales = {};
  for (const m of code.slice(open, close).matchAll(/(?:^|[{,\s])(zh|en|['"](?:zh|en)['"])\s*:\s*\{/g)) {
    const name = m[1].replace(/['"]/g, '');
    const lopen = open + m.index + m[0].length - 1;
    const depthBefore = (() => { let d = 0; for (let k = open + 1; k < lopen; k++) { if (code[k] === '{') d++; else if (code[k] === '}') d--; } return d; })();
    if (depthBefore !== 0 || locales[name]) continue;
    const lclose = matchBrace(code, lopen);
    locales[name] = { line: at(lopen), ...localeKeys(text, code, state, lopen + 1, lclose, at) };
  }
  const out = [];
  for (const name of ['zh', 'en']) if (!locales[name]) out.push(violation('web/i18n.js', at(open), `DICTIONARY 缺少 ${name} 语言块`));
  if (out.length) return out;
  for (const [a, b] of [['zh', 'en'], ['en', 'zh']]) {
    for (const [key, line] of locales[a].keys) {
      if (!locales[b].keys.has(key)) out.push(violation('web/i18n.js', line, `${a} 键 "${key}" 在 ${b} 中缺失`));
    }
  }
  for (const name of ['zh', 'en']) {
    for (const [key, line, first] of locales[name].dups) out.push(violation('web/i18n.js', line, `${name} 键 "${key}" 重复定义（首次在第 ${first} 行），后者会静默覆盖前者`));
  }
  // data-i18n* 属性引用的键必须在字典白名单中（静态键；含 ${} 的动态键跳过）。
  for (const ref of walk(webDir, ['.html', '.js', '.mjs'])) {
    if (ref === file) continue;
    const rtext = readText(ref);
    if (!rtext.includes('data-i18n')) continue;
    const rat = lineIndex(rtext);
    for (const m of rtext.matchAll(/\bdata-i18n(?:-[a-z-]+)?\s*=\s*(?:\\?"([^"\\]*)\\?"|'([^'\\]*)')/g)) {
      const key = (m[1] ?? m[2] ?? '').trim();
      if (!key || /[${}]/.test(key) || key.includes(' + ')) continue;
      if (!locales.zh.keys.has(key)) out.push(violation(rel(root, ref), rat(m.index), `data-i18n 引用的键 "${key}" 不在 web/i18n.js 字典中`));
    }
  }
  return out;
}

// ---------- 前端交互按钮 data-* 契约（并入 asset-registry） ----------

const DATA_ATTR_ALLOW = new Set(['testid', 'test', 'tooltip']);
const DISPATCH_ATTRS = new Set(['action', 'act', 'cmd', 'command']);
const kebab = s => s.replace(/[A-Z]/g, c => `-${c.toLowerCase()}`);

export function checkUiDataAttrs(root) {
  const webDir = join(root, 'web');
  if (!isDir(webDir)) return [missingDir(root, 'web')];
  const consumed = new Set();
  const literals = new Set();
  const codeParts = [];
  const selectorText = [];
  let wildcard = false;
  const jsFiles = walk(webDir, ['.js', '.mjs']);
  const sources = [];
  for (const f of jsFiles) {
    const text = readText(f);
    const { state, code } = lexJs(text);
    sources.push([f, text]);
    codeParts.push(code);
    for (const m of text.matchAll(/\bdataset\s*\??\.\s*([A-Za-z_$][\w$]*)/g)) consumed.add(kebab(m[1]));
    for (const m of text.matchAll(/\bdataset\s*\[\s*['"`]([^'"`]+)['"`]\s*\]/g)) consumed.add(kebab(m[1]));
    for (const m of text.matchAll(/\{([^{}]*)\}\s*=\s*[\w$.?()\s]*?\.dataset\b/g)) {
      for (const part of m[1].split(',')) { const n = part.split(/[:=]/)[0].trim(); if (/^[A-Za-z_$][\w$]*$/.test(n)) consumed.add(kebab(n)); }
    }
    if (/Object\.(?:keys|entries|values|assign)\s*\(\s*[\w$.?]*dataset\b|\.\.\.\s*[\w$.?]*\.dataset\b|\bin\s+[\w$.?]*\.dataset\b/.test(text)) wildcard = true;
    for (const m of text.matchAll(/(?:get|has|set|remove|toggle)Attribute(?:NS)?\(\s*['"`]data-([a-z0-9-]+)/gi)) consumed.add(m[1].toLowerCase());
    for (const m of text.matchAll(/\[\s*data-([a-z0-9-]+)/gi)) consumed.add(m[1].toLowerCase());
    selectorText.push(text);
    for (let k = 0; k < text.length; k++) {
      if (state[k] !== 1 || (k > 0 && state[k - 1] === 1) || !`'"\``.includes(text[k])) continue;
      let end = k + 1;
      while (end < text.length && state[end] === 1) end++;
      const content = text.slice(k + 1, end - 1);
      if (!content.includes('${')) literals.add(content);
      k = end - 1;
    }
  }
  for (const f of [...walk(webDir, ['.css']), ...walk(webDir, ['.html'])]) {
    const text = readText(f);
    for (const m of text.matchAll(/\[\s*data-([a-z0-9-]+)/gi)) consumed.add(m[1].toLowerCase());
    selectorText.push(text);
  }
  const allCode = codeParts.join('\n');
  const allSelectors = selectorText.join('\n');
  const out = [];
  const seen = new Set();
  const markupFiles = [...walk(webDir, ['.html']).map(f => [f, readText(f)]), ...sources];
  for (const [file, text] of markupFiles) {
    const at = lineIndex(text);
    for (const m of text.matchAll(/<(button)\b([^<>]*)>|<([a-z][\w-]*)\b([^<>]*\brole\s*=\s*\\?["']button\\?["'][^<>]*)>/gi)) {
      const attrs = m[2] ?? m[4] ?? '';
      const base = m.index + m[0].indexOf(attrs);
      for (const a of attrs.matchAll(/(?:^|\s)data-([a-z0-9-]+)(?:\s*=\s*(?:\\?"([^"\\]*)\\?"|'([^'\\]*)'|([^\s"'<>`]+)))?/gi)) {
        const name = a[1].toLowerCase();
        const value = a[2] ?? a[3] ?? a[4];
        const line = at(base + a.index);
        const r = rel(root, file);
        if (!wildcard && !DATA_ATTR_ALLOW.has(name) && !name.startsWith('i18n') && !consumed.has(name)) {
          const key = `${r}|${name}`;
          if (!seen.has(key)) { seen.add(key); out.push(violation(r, line, `按钮属性 data-${name} 不在合法白名单：没有任何 JS/CSS 通过 dataset、[data-${name}] 或 getAttribute 读取，疑似拼写错误或死属性`)); }
        }
        if (DISPATCH_ATTRS.has(name) && value && !/[${}+\\]/.test(value)) {
          const handled = literals.has(value)
            || allSelectors.includes(`data-${name}="${value}"]`) || allSelectors.includes(`data-${name}='${value}']`) || allSelectors.includes(`data-${name}=${value}]`)
            || (/^[A-Za-z_$][\w$]*$/.test(value) && new RegExp(`(?:^|[^\\w$.])${value.replace(/\$/g, '\\$')}\\s*[:(]`).test(allCode));
          const key = `${r}|${name}=${value}`;
          if (!handled && !seen.has(key)) { seen.add(key); out.push(violation(r, line, `按钮 data-${name}="${value}" 不在任何处理分支白名单中（无 case/比较字面量、映射键或 [data-${name}="${value}"] 选择器），点击会无响应`)); }
        }
      }
    }
  }
  return out;
}

// ---------- 检查 4：前端 JS 语法 ----------

function syntaxCheck(source, inputType) {
  const result = spawnSync(process.execPath, ['--check', `--input-type=${inputType}`], { input: source, encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  const stderr = `${result.stderr || ''}${result.error ? String(result.error) : ''}`;
  const line = Number((stderr.match(/\[stdin\]:(\d+)/) || [])[1] || 1);
  const message = (stderr.split(/\r?\n/).find(l => /Error/.test(l)) || stderr.trim().split(/\r?\n/).pop() || '语法检查失败').trim();
  return { ok: result.status === 0, line, message };
}

export function checkWebSyntax(root) {
  const webDir = join(root, 'web');
  if (!isDir(webDir)) return [missingDir(root, 'web')];
  const out = [];
  // test/**/*.mjs 一并做 --check：门禁脚本自身（static-audit/verify-all/smoke-real）的语法错误同样会让发版失守。
  for (const file of [...walk(webDir, ['.js', '.mjs']), ...walk(join(root, 'test'), ['.mjs'])]) {
    const source = readText(file);
    const asModule = syntaxCheck(source, 'module');
    if (asModule.ok) continue;
    const looksModule = /^\s*(?:import\s*[\w{*'"]|export\s)/m.test(source) || file.endsWith('.mjs');
    if (!looksModule && syntaxCheck(source, 'commonjs').ok) continue;
    out.push(violation(rel(root, file), asModule.line, `语法错误：${asModule.message}`));
  }
  return out;
}

// ---------- release.json 与源码 UTF-8 BOM（并入 asset-registry / ts-node24 / js-syntax） ----------

export function checkReleaseJson(root) {
  const out = [];
  if (!isDir(root)) return [violation('.', 0, `根目录不存在：${root}`)];
  const releaseFiles = walk(root, ['.json']).filter(f => /(^|[\\/])release\.json$/i.test(f));
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for (const file of releaseFiles) {
    const buf = readFileSync(file);
    const r = rel(root, file);
    if (hasUtf8Bom(buf)) { out.push(violation(r, 1, 'release.json 以 UTF-8 BOM (EF BB BF) 开头，发布/升级读取会失败')); continue; }
    let text;
    try { text = decoder.decode(buf); } catch { out.push(violation(r, 1, 'release.json 不是合法 UTF-8')); continue; }
    if (!text.trim()) { out.push(violation(r, 1, 'release.json 为空文件')); continue; }
    try { JSON.parse(text); } catch (error) { out.push(violation(r, 1, `release.json 不是合法 JSON：${error.message}`)); }
  }
  return out;
}

export function checkSourceBom(root, files) {
  const out = [];
  for (const file of files) {
    if (existsSync(file) && hasUtf8Bom(readFileSync(file))) out.push(violation(rel(root, file), 1, '源文件以 UTF-8 BOM (EF BB BF) 开头，请另存为无 BOM 的 UTF-8'));
  }
  return out;
}

// ---------- 检查：前端 /api/ 调用必须有服务端路由 ----------

function regexSamples(source) {
  // 为服务端路由正则生成少量样例串（支持字面量、转义、分组、分支、?*+、字符类）。
  let pos = 0;
  const LIMIT = 64;
  const cross = (a, b) => { const out = []; for (const x of a) for (const y of b) { out.push(x + y); if (out.length >= LIMIT) return out; } return out; };
  const pickClass = cls => {
    let re;
    try { re = new RegExp(cls); } catch { return 'x'; }
    return ['a', '1', 'x', '0', '-', '_', 'A'].find(c => re.test(c)) ?? 'x';
  };
  function alternation() {
    const branches = [];
    let seq = [''];
    while (pos < source.length && source[pos] !== ')') {
      if (source[pos] === '|') { branches.push(...seq); seq = ['']; pos++; continue; }
      let atom;
      const c = source[pos];
      if (c === '^' || c === '$') { pos++; continue; }
      if (c === '\\') {
        const e = source[pos + 1];
        pos += 2;
        atom = [e === 'd' ? '1' : e === 'w' ? 'a' : e === 's' ? ' ' : /[A-Za-z]/.test(e) ? 'x' : e];
      } else if (c === '[') {
        let end = pos + 1;
        if (source[end] === '^') end++;
        if (source[end] === ']') end++;
        while (end < source.length && source[end] !== ']') end += source[end] === '\\' ? 2 : 1;
        atom = [pickClass(source.slice(pos, end + 1))];
        pos = end + 1;
      } else if (c === '(') {
        pos++;
        if (source[pos] === '?') { pos++; if (source[pos] === '<' && /[A-Za-z]/.test(source[pos + 1])) { pos = source.indexOf('>', pos) + 1; } else pos++; }
        atom = alternation();
        pos++;
      } else if (c === '.') { atom = ['x']; pos++; }
      else { atom = [c]; pos++; }
      const q = source[pos];
      if (q === '?' || q === '*') { atom = ['', ...atom]; pos++; }
      else if (q === '+') pos++;
      else if (q === '{') { const end = source.indexOf('}', pos); const min = Number(source.slice(pos + 1, end).split(',')[0]) || 0; atom = atom.map(a => a.repeat(Math.max(min, 1))); if (!min) atom.unshift(''); pos = end + 1; }
      if (source[pos] === '?') pos++;
      seq = cross(seq, atom);
    }
    branches.push(...seq);
    return branches.slice(0, LIMIT);
  }
  try { return alternation(); } catch { return []; }
}

function parseTemplate(text, start) {
  // start 指向反引号；返回 { parts: [字面量或 null(占位)], end }
  const parts = [];
  let lit = '';
  let i = start + 1;
  while (i < text.length) {
    const c = text[i];
    if (c === '\\') { lit += text[i + 1] ?? ''; i += 2; continue; }
    if (c === '`') { parts.push(lit); return { parts, end: i + 1 }; }
    if (c === '$' && text[i + 1] === '{') {
      parts.push(lit, null); lit = '';
      let depth = 1; i += 2;
      while (i < text.length && depth) {
        const ch = text[i];
        if (ch === '`') { i = parseTemplate(text, i).end; continue; }
        if (ch === '"' || ch === "'") { const q = ch; i++; while (i < text.length && text[i] !== q && text[i] !== '\n') i += text[i] === '\\' ? 2 : 1; i++; continue; }
        if (ch === '{') depth++;
        else if (ch === '}') depth--;
        i++;
      }
      continue;
    }
    lit += c; i++;
  }
  parts.push(lit);
  return { parts, end: i };
}

const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

export function checkApiRoutes(root) {
  const out = [];
  const srcDir = join(root, 'src');
  const webDir = join(root, 'web');
  if (!isDir(srcDir)) out.push(missingDir(root, 'src'));
  if (!isDir(webDir)) out.push(missingDir(root, 'web'));
  if (out.length) return out;
  const exact = new Set();
  const prefixes = new Set();
  const samples = new Set();
  for (const file of walk(srcDir, ['.ts', '.mts', '.js', '.mjs'])) {
    const text = readText(file);
    if (!text.includes('/api')) continue;
    const { state, noComments } = lexJs(text);
    for (const m of noComments.matchAll(/(['"`])(\/api\/[^'"`$\s]*)\1/g)) if (state[m.index] === 1) exact.add(m[2]);
    // 只接受至少包含一个具体段的前缀（如 /api/skills/）；'/api/' 这类全局分流前缀会让任何调用都“命中”，造成漏报。
    for (const m of noComments.matchAll(/startsWith\(\s*(['"])(\/api\/[^'"]*)\1/g)) if (/^\/api\/[^/]+/.test(m[2])) prefixes.add(m[2]);
    for (const m of text.matchAll(/\/\^\\\/api\\\//g)) {
      if (state[m.index] !== 1 || (m.index > 0 && state[m.index - 1] === 1)) continue;
      let end = m.index + 1;
      while (end < text.length && state[end] === 1) end++;
      const literal = text.slice(m.index, end);
      const slash = literal.lastIndexOf('/');
      if (slash <= 0) continue;
      let re;
      try { re = new RegExp(literal.slice(1, slash), literal.slice(slash + 1)); } catch { continue; }
      for (const s of regexSamples(literal.slice(1, slash))) if (re.test(s)) samples.add(s);
    }
  }
  for (const p of exact) samples.add(p);
  if (!samples.size && !prefixes.size) return [violation('src/desktop.ts', 1, '未在 src/ 中解析到任何 /api/ 路由')];
  const served = (parts, open) => {
    let pattern = '';
    let probe = '';
    for (const part of parts) {
      if (part === null) { pattern += '.+'; probe += 'x'; continue; }
      const q = part.search(/[?#]/);
      if (q >= 0) { pattern += escapeRe(part.slice(0, q)); probe += part.slice(0, q); open = false; break; }
      pattern += escapeRe(part); probe += part;
    }
    if (probe.endsWith('/')) open = true;
    if (open) pattern += '.*';
    const re = new RegExp(`^${pattern}$`);
    for (const s of samples) if (re.test(s)) return true;
    for (const p of prefixes) if (probe.startsWith(p) || (open && p.startsWith(probe))) return true;
    return false;
  };
  for (const file of walk(webDir, ['.js', '.mjs', '.html'])) {
    const text = readText(file);
    if (!text.includes('/api/')) continue;
    const { state, code } = file.endsWith('.html') ? { state: new Uint8Array(text.length).fill(1), code: '' } : lexJs(text);
    const at = lineIndex(text);
    const seen = new Set();
    for (const m of text.matchAll(/(['"`])\/api\//g)) {
      const k = m.index;
      if (state[k] !== 1 || (k > 0 && state[k - 1] === 1 && !file.endsWith('.html'))) continue;
      let parts, end;
      if (m[1] === '`') ({ parts, end } = parseTemplate(text, k));
      else {
        end = text.indexOf(m[1], k + 1);
        if (end < 0) continue;
        parts = [text.slice(k + 1, end)];
        end++;
      }
      const concatenated = !file.endsWith('.html') && /^\s*\+/.test(code.slice(end, end + 20));
      const shown = parts.map(p => p === null ? '${…}' : p).join('');
      if (served(parts, concatenated)) continue;
      const key = `${shown}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(violation(rel(root, file), at(k), `前端调用 ${shown} 在 src/ 中找不到对应路由（精确串、startsWith 前缀或 /^\/api\// 正则）`));
    }
  }
  return out;
}

// ---------- 检查 6：SQLite 仅追加升级 ----------

const ALLOW_DB = /audit-allow:\s*db-append-only/;
const TEMP_TABLE = /(_next|_new|_tmp|_temp|_old|_backup)$/i;

export function checkDbAppendOnly(root) {
  const srcDir = join(root, 'src');
  if (!isDir(srcDir)) return [missingDir(root, 'src')];
  const out = [];
  for (const file of walk(srcDir, ['.ts', '.mts', '.cts', '.js', '.mjs'])) {
    const text = readText(file);
    if (!/\b(DROP|ALTER|RENAME|ADD|TRUNCATE)\b/i.test(text)) continue;
    const { noComments } = lexJs(text);
    const at = lineIndex(text);
    const lines = text.split('\n');
    const r = rel(root, file);
    const allowed = line => ALLOW_DB.test(lines[line - 1] || '') || ALLOW_DB.test(lines[line - 2] || '');
    const flag = (index, message) => { const line = at(index); if (!allowed(line)) out.push(violation(r, line, message)); };
    for (const m of noComments.matchAll(/\bDROP\s+COLUMN\b/gi)) flag(m.index, '破坏性迁移：禁止 DROP COLUMN（只允许新增表或新增可空/带默认值的列）');
    for (const m of noComments.matchAll(/\bRENAME\s+COLUMN\b/gi)) flag(m.index, '破坏性迁移：禁止 RENAME COLUMN，旧版本读取会失败');
    for (const m of noComments.matchAll(/\bALTER\s+COLUMN\b/gi)) flag(m.index, '破坏性迁移：禁止 ALTER COLUMN');
    for (const m of noComments.matchAll(/\bTRUNCATE\s+TABLE\b/gi)) flag(m.index, '破坏性迁移：禁止 TRUNCATE TABLE');
    for (const m of noComments.matchAll(/\bDROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?["`[]?([\w$]+)/gi)) {
      const name = m[1];
      if (TEMP_TABLE.test(name)) continue;
      const window = noComments.slice(Math.max(0, m.index - 1500), m.index + 1500);
      if (new RegExp(`\\bRENAME\\s+TO\\s+["\`[]?${name}\\b`, 'i').test(window)) continue;
      flag(m.index, `破坏性迁移：DROP TABLE ${name} 不属于“建新表-拷贝-改名”重建模式，会丢数据`);
    }
    for (const m of noComments.matchAll(/\bADD\s+(?:COLUMN\s+)?(?!CONSTRAINT\b)["`[]?[\w$]+["`\]]?[^;'"`]*/gi)) {
      if (!/^ADD\s+COLUMN/i.test(m[0]) && !/\bALTER\s+TABLE\s+["`[]?[\w$]+["`\]]?\s*$/i.test(noComments.slice(Math.max(0, m.index - 120), m.index))) continue;
      const clause = m[0];
      if (/\bNOT\s+NULL\b/i.test(clause) && !/\bDEFAULT\b/i.test(clause)) flag(m.index, '破坏性迁移：新增列为 NOT NULL 却没有 DEFAULT，旧数据升级会失败');
      if (/\bPRIMARY\s+KEY\b|\bUNIQUE\b/i.test(clause)) flag(m.index, '破坏性迁移：SQLite 不允许 ADD COLUMN 带 PRIMARY KEY/UNIQUE');
    }
  }
  return out;
}

// ---------- 调度 ----------

export const CHECKS = [
  { id: 'ts-node24', title: 'Node 24 TS 铁律（enum/参数属性/namespace/import type）+ src/test 无 BOM', run: root => {
    const v = checkTsRules(root);
    return isDir(join(root, 'src')) ? [...v, ...checkSourceBom(root, [...walk(join(root, 'src'), ['.ts', '.mts', '.cts', '.js', '.mjs', '.json']), ...walk(join(root, 'test'), ['.ts', '.mjs', '.js']), join(root, 'package.json')])] : v;
  } },
  { id: 'js-syntax', title: 'web/**/*.js 语法（process.execPath --check）+ web 无 BOM', run: root => {
    const v = checkWebSyntax(root);
    return isDir(join(root, 'web')) ? [...v, ...checkSourceBom(root, walk(join(root, 'web'), ['.js', '.mjs', '.css', '.html', '.webmanifest', '.json', '.svg']))] : v;
  } },
  { id: 'asset-registry', title: 'web 引用资源已在 src/desktop.ts 注册且文件存在、MIME 正确 + 按钮 data-* 契约 + release.json 无 BOM', run: root => {
    const v = checkDesktopAssets(root);
    return isDir(join(root, 'web')) && isDir(join(root, 'src')) ? [...v, ...checkUiDataAttrs(root)] : v;
  } },
  { id: 'api-routes', title: '前端 /api/ 调用均有服务端路由', run: checkApiRoutes },
  { id: 'i18n-keys', title: 'web/i18n.js zh/en 键一一对应且无重复', run: checkI18nParity },
  { id: 'db-append-only', title: 'SQLite 迁移只追加（禁 DROP/RENAME COLUMN 等）', run: checkDbAppendOnly },
];

export function runAudit({ root = DEFAULT_ROOT, only = null } = {}) {
  const absRoot = resolve(root);
  const selected = only?.length ? CHECKS.filter(c => only.includes(c.id)) : CHECKS;
  const results = [];
  for (const check of selected) {
    const started = performance.now();
    let violations;
    try {
      violations = check.run(absRoot);
    } catch (error) {
      violations = [violation('.', 0, `检查自身异常：${error?.stack || error}`)];
    }
    results.push({ id: check.id, title: check.title, violations, ms: Math.round(performance.now() - started) });
  }
  return { root: absRoot, results, ok: results.every(r => r.violations.length === 0) };
}

export function formatReport(report, totalMs) {
  const lines = [`MESH static-audit · root=${report.root.split(sep).join('/')}`];
  for (const r of report.results) {
    const pass = r.violations.length === 0;
    lines.push(pass ? `[PASS] ${r.id} (${r.ms}ms)` : `[FAIL] ${r.id} (${r.ms}ms) ${r.violations.length} 处违规 · ${r.title}`);
    for (const v of r.violations) lines.push(` - ${r.id} ${v.file}:${v.line} ${v.message.replace(/\r?\n/g, ' ')}`);
  }
  const failed = report.results.filter(r => r.violations.length).length;
  lines.push(`static-audit ${report.ok ? 'PASS' : 'FAIL'} · ${report.results.length - failed} 通过 / ${failed} 失败 · 总耗时 ${totalMs}ms`);
  return lines.join('\n');
}

export function parseArgs(argv) {
  const opts = { root: DEFAULT_ROOT, only: null, help: false };
  for (let k = 0; k < argv.length; k++) {
    const a = argv[k];
    const value = name => {
      if (a.startsWith(`${name}=`)) return a.slice(name.length + 1);
      const v = argv[++k];
      if (v === undefined || v.startsWith('--')) throw new Error(`${name} 需要参数值`);
      return v;
    };
    if (a === '--root' || a.startsWith('--root=')) opts.root = resolve(value('--root'));
    else if (a === '--only' || a.startsWith('--only=')) opts.only = value('--only').split(',').map(s => s.trim()).filter(Boolean);
    else if (a === '-h' || a === '--help') opts.help = true;
    else throw new Error(`未知参数：${a}`);
  }
  if (opts.only) {
    const unknown = opts.only.filter(id => !CHECKS.some(c => c.id === id));
    if (unknown.length) throw new Error(`未知检查项：${unknown.join(', ')}（可选：${CHECKS.map(c => c.id).join(', ')}）`);
  }
  return opts;
}

function isEntry() {
  if (typeof import.meta.main === 'boolean') return import.meta.main;
  if (!process.argv[1]) return false;
  try { return pathToFileURL(realpathSync(process.argv[1])).href === pathToFileURL(realpathSync(fileURLToPath(import.meta.url))).href; } catch { return false; }
}

if (isEntry()) {
  const started = performance.now();
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`static-audit 参数错误：${error.message}`);
    process.exit(2);
  }
  if (opts.help) {
    console.log(`用法：node test/static-audit.mjs [--root <dir>] [--only ${CHECKS.map(c => c.id).join(',')}]`);
    process.exit(0);
  }
  if (!isDir(opts.root)) {
    console.log(`MESH static-audit · root=${opts.root}`);
    for (const c of CHECKS) console.log(`[FAIL] ${c.id} (0ms) 1 处违规\n - ${c.id} .:0 根目录不存在`);
    console.log(`static-audit FAIL · 总耗时 ${Math.round(performance.now() - started)}ms`);
    process.exit(1);
  }
  const report = runAudit(opts);
  console.log(formatReport(report, Math.round(performance.now() - started)));
  process.exitCode = report.ok ? 0 : 1;
}
