import { spawn } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { StudioError } from './types.ts';

export type WebSearchResult = {
  title: string;
  url: string;
  snippet: string;
};

export type WebFetchOutcome = {
  url: string;
  finalUrl: string;
  status: number;
  contentType: string;
  title: string;
  text: string;
  truncated: boolean;
};

export type BrowserOutcome = {
  action: 'open' | 'read' | 'screenshot';
  url: string;
  browserPath: string | null;
  title?: string;
  text?: string;
  screenshotPath?: string;
  note: string;
};

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36 Edg/134.0.0.0';

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, num) => {
      const code = Number(num);
      return Number.isFinite(code) && code > 0 && code < 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code < 0x10ffff ? String.fromCodePoint(code) : '';
    });
}

export function htmlToReadableText(html: string): { title: string; text: string } {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1].replace(/\s+/g, ' ').trim()) : '';

  let cleaned = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|canvas|template|iframe)\b[^>]*>[\s\S]*?<\/\1>/gi, '\n')
    .replace(/<(h[1-6])\b[^>]*>([\s\S]*?)<\/\1>/gi, (_, tag, inner) => `\n\n${'#'.repeat(Number(tag[1]) || 2)} ${inner}\n`)
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<(?:p|div|section|article|tr|br|hr|header|footer|main|aside|blockquote)\b[^>]*\/?>/gi, '\n')
    .replace(/<(?:td|th)\b[^>]*>/gi, ' | ')
    .replace(/<a\b[^>]*href=["'](https?:\/\/[^"'<>]+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href, label) => {
      const plainLabel = label.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
      return plainLabel ? `${plainLabel} (${href})` : href;
    })
    .replace(/<[^>]+>/g, '');

  cleaned = decodeHtmlEntities(cleaned)
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { title, text: cleaned };
}

export function extractUrlHost(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return '';
  }
}

export function validateWebUrl(rawUrl: string): string {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed || trimmed.length > 2000) {
    throw new StudioError('INVALID_URL', '网址格式无效。');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new StudioError('INVALID_URL', `无法解析网址：${trimmed}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new StudioError('INVALID_URL', `仅支持 http:// 或 https:// 网址：${trimmed}`);
  }
  return parsed.toString();
}

function unwrapSearchRedirect(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    if (u.hostname.includes('duckduckgo.com')) {
      const uddg = u.searchParams.get('uddg');
      if (uddg && /^https?:\/\//i.test(uddg)) return uddg;
    }
    if (u.hostname.includes('bing.com') && u.pathname.startsWith('/ck/')) {
      const enc = u.searchParams.get('u');
      if (enc && enc.startsWith('a1')) {
        const b64 = enc.slice(2).replace(/-/g, '+').replace(/_/g, '/');
        const decoded = Buffer.from(b64, 'base64').toString('utf8');
        if (/^https?:\/\//i.test(decoded)) return decoded;
      }
    }
  } catch {}
  return rawUrl;
}

function parseDuckDuckGoResults(html: string, limit: number): WebSearchResult[] {
  const results: WebSearchResult[] = [];
  const blockRe = /<div[^>]*class="[^"]*result[^"]*"[^>]*>([\s\S]*?)<\/div>\s*<\/div>/gi;
  const linkRe = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i;
  const snippetRe = /<(?:a|div|span)[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|span)>/i;

  let m: RegExpExecArray | null;
  while ((m = blockRe.exec(html)) !== null && results.length < limit) {
    const chunk = m[1];
    const lm = linkRe.exec(chunk);
    if (!lm) continue;
    const rawHref = decodeHtmlEntities(lm[1]);
    const fullHref = rawHref.startsWith('//') ? 'https:' + rawHref : rawHref.startsWith('/') ? 'https://duckduckgo.com' + rawHref : rawHref;
    const url = unwrapSearchRedirect(fullHref);
    if (!/^https?:\/\//i.test(url)) continue;
    const title = decodeHtmlEntities(lm[2].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim());
    const sm = snippetRe.exec(chunk);
    const snippet = sm ? decodeHtmlEntities(sm[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()) : '';
    if (title) results.push({ title, url, snippet });
  }
  if (!results.length) {
    const fallbackRe = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
    while ((m = fallbackRe.exec(html)) !== null && results.length < limit) {
      const rawHref = decodeHtmlEntities(m[1]);
      const fullHref = rawHref.startsWith('//') ? 'https:' + rawHref : rawHref.startsWith('/') ? 'https://duckduckgo.com' + rawHref : rawHref;
      const url = unwrapSearchRedirect(fullHref);
      const title = decodeHtmlEntities(m[2].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim());
      if (/^https?:\/\//i.test(url) && title) results.push({ title, url, snippet: '' });
    }
  }
  return results;
}

function parseBingResults(html: string, limit: number): WebSearchResult[] {
  const results: WebSearchResult[] = [];
  const itemRe = /<li[^>]*class="[^"]*b_algo[^"]*"[^>]*>([\s\S]*?)<\/li>/gi;
  let m: RegExpExecArray | null;
  while ((m = itemRe.exec(html)) !== null && results.length < limit) {
    const block = m[1];
    const h2Link = /<h2[^>]*>[\s\S]*?<a[^>]*href="(https?:\/\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
    if (!h2Link) continue;
    const url = unwrapSearchRedirect(decodeHtmlEntities(h2Link[1]));
    const title = decodeHtmlEntities(h2Link[2].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim());
    const pMatch = /<p[^>]*>([\s\S]*?)<\/p>/i.exec(block) || /<div[^>]*class="[^"]*b_caption[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(block);
    const snippet = pMatch ? decodeHtmlEntities(pMatch[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()) : '';
    if (title && /^https?:\/\//i.test(url)) {
      results.push({ title, url, snippet });
    }
  }
  return results;
}

const nonPublic = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) nonPublic.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) {
  nonPublic.addSubnet(address, prefix, 'ipv6');
}
const globalIpv6 = new BlockList();
globalIpv6.addSubnet('2000::', 3, 'ipv6');

type WebResponse = { status: number; finalUrl: string; contentType: string; text: string };
type PublicWebOptions = { allowedHosts?: string[] };

async function fetchPublicText(
  rawUrl: string, signal: AbortSignal, maxBytes: number, options: PublicWebOptions, redirects = 0,
): Promise<WebResponse> {
  signal.throwIfAborted();
  const url = new URL(validateWebUrl(rawUrl));
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (url.username || url.password || url.port || !host.includes('.') || host.endsWith('.localhost') ||
      isIP(host) || (options.allowedHosts?.length &&
      !options.allowedHosts.some(allowed => host === allowed || host.endsWith('.' + allowed)))) {
    throw new StudioError('INVALID_INPUT', '公开网页读取仅允许授权的公开网站域名与标准端口。');
  }
  const addresses = await lookup(host, { all: true });
  signal.throwIfAborted();
  const address = addresses.find(({ address, family }) =>
    family === 4 ? !nonPublic.check(address, 'ipv4')
      : globalIpv6.check(address, 'ipv6') && !nonPublic.check(address, 'ipv6'));
  if (!address) throw new StudioError('INVALID_INPUT', '公开网页读取不能访问本机、内网或保留地址。');

  // Pin the checked address to the connection while keeping the original Host and TLS name.
  const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolveResponse, reject) => {
    const req = request(url, {
      signal,
      agent: false,
      family: address.family,
      autoSelectFamily: false,
      lookup: (_hostname, _lookupOptions, callback) => callback(null, address.address, address.family),
      headers: { 'User-Agent': USER_AGENT, Accept: 'text/html,application/xhtml+xml,text/plain,application/json' },
    }, res => {
      const status = res.statusCode ?? 0;
      res.on('error', reject);
      if (status >= 300 && status < 400 && res.headers.location) {
        res.destroy();
        if (redirects >= 5) {
          reject(new StudioError('INVALID_INPUT', '公开网页跳转次数过多。'));
          return;
        }
        Promise.resolve().then(() =>
          fetchPublicText(new URL(res.headers.location!, url).href, signal, maxBytes, options, redirects + 1),
        ).then(resolveResponse, reject);
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      const finish = () => resolveResponse({
        status, finalUrl: url.href, contentType: res.headers['content-type'] || 'text/plain',
        text: Buffer.concat(chunks, size).toString('utf8'),
      });
      res.on('data', (chunk: Buffer) => {
        const part = chunk.subarray(0, maxBytes - size);
        chunks.push(part);
        size += part.length;
        if (size === maxBytes) {
          finish();
          res.destroy();
        }
      });
      res.on('end', finish);
    });
    req.on('error', reject);
    req.end();
  });
}

async function fetchTextWithTimeout(url: string, timeoutMs = 12_000, maxBytes = 1_500_000): Promise<WebResponse> {
  const res = await fetch(url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      'User-Agent': USER_AGENT,
      'Accept': 'text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    },
  });
  const contentType = res.headers.get('content-type') || 'text/plain';
  const buf = Buffer.from(await res.arrayBuffer());
  const clipped = buf.length > maxBytes ? buf.subarray(0, maxBytes) : buf;
  return {
    status: res.status,
    finalUrl: res.url || url,
    contentType,
    text: clipped.toString('utf8'),
  };
}

export async function runWebSearch(query: string, limit = 6, publicWeb?: PublicWebOptions): Promise<{ engine: string; query: string; results: WebSearchResult[] }> {
  const q = typeof query === 'string' ? query.trim() : '';
  if (!q) throw new StudioError('INVALID_INPUT', '搜索关键词不能为空。');
  const maxItems = Math.max(1, Math.min(10, Math.round(limit) || 6));

  const engines: Array<{ name: string; url: string; parse: (html: string) => WebSearchResult[] }> = [
    {
      name: 'Bing',
      url: `https://www.bing.com/search?q=${encodeURIComponent(q)}&count=${maxItems + 2}`,
      parse: html => parseBingResults(html, maxItems),
    },
    {
      name: 'DuckDuckGo',
      url: `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`,
      parse: html => parseDuckDuckGoResults(html, maxItems),
    },
  ];

  const errors: string[] = [];
  for (const eng of engines) {
    try {
      const resp = publicWeb ? await fetchPublicText(eng.url, AbortSignal.timeout(10_000), 900_000, publicWeb)
        : await fetchTextWithTimeout(eng.url, 10_000, 900_000);
      if (resp.status >= 200 && resp.status < 400) {
        const parsed = eng.parse(resp.text);
        if (parsed.length > 0) {
          return { engine: eng.name, query: q, results: parsed };
        }
      }
      errors.push(`${eng.name}: HTTP ${resp.status} / 无结构化结果`);
    } catch (err) {
      errors.push(`${eng.name}: ${err instanceof Error ? err.message : '网络请求失败'}`);
    }
  }

  return { engine: errors.join('；') || 'none', query: q, results: [] };
}

export async function runWebFetch(rawUrl: string, maxChars = 12_000, publicWeb?: PublicWebOptions): Promise<WebFetchOutcome> {
  const url = validateWebUrl(rawUrl);
  const resp = publicWeb ? await fetchPublicText(url, AbortSignal.timeout(15_000), 1_500_000, publicWeb)
    : await fetchTextWithTimeout(url, 15_000, 1_500_000);
  const cap = Math.max(1000, Math.min(40_000, Math.round(maxChars) || 12_000));
  const isHtml = /html|xhtml/i.test(resp.contentType) || /<html[\s>]|<!doctype\s+html/i.test(resp.text.slice(0, 600));
  let title = '';
  let body = resp.text;
  if (isHtml) {
    const parsed = htmlToReadableText(resp.text);
    title = parsed.title;
    body = parsed.text;
  }
  const truncated = body.length > cap;
  return {
    url,
    finalUrl: resp.finalUrl,
    status: resp.status,
    contentType: resp.contentType,
    title,
    text: truncated ? body.slice(0, cap) + '\n...（内容已按长度截断）' : body,
    truncated,
  };
}

export function detectLocalBrowser(): string | null {
  const candidates: string[] = process.platform === 'win32'
    ? [
        join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
        join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
        join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      ]
    : process.platform === 'darwin'
      ? [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
        ]
      : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge'];

  for (const p of candidates) {
    if (p && existsSync(p)) return p;
  }
  return null;
}

export function runBrowserAction(
  action: 'open' | 'read' | 'screenshot',
  rawUrl: string,
  options?: { savePath?: string; maxChars?: number },
): Promise<BrowserOutcome> {
  const url = validateWebUrl(rawUrl);
  const browserPath = detectLocalBrowser();

  if (action === 'open') {
    if (process.platform === 'win32') {
      const child = spawn('explorer.exe', [url], { detached: true, stdio: 'ignore', windowsHide: true });
      child.unref();
    } else if (process.platform === 'darwin') {
      const child = spawn('open', [url], { detached: true, stdio: 'ignore' });
      child.unref();
    } else {
      const child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
      child.unref();
    }
    return Promise.resolve({
      action: 'open',
      url,
      browserPath,
      note: `已在桌面默认浏览器中打开：${url}`,
    });
  }

  if (!browserPath) {
    throw new StudioError('BROWSER_NOT_FOUND', '本机未检测到 Microsoft Edge 或 Google Chrome，无法执行无头浏览器渲染/截图。');
  }

  if (action === 'screenshot') {
    const outPath = options?.savePath
      ? resolve(options.savePath)
      : join(tmpdir(), `ai-studio-shot-${Date.now()}.png`);
    mkdirSync(dirname(outPath), { recursive: true });
    return new Promise((resolvePromise, rejectPromise) => {
      const args = [
        '--headless=new',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        '--window-size=1280,860',
        '--virtual-time-budget=6000',
        `--screenshot=${outPath}`,
        url,
      ];
      const child = spawn(browserPath, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let err = '';
      const timer = setTimeout(() => { child.kill(); }, 25_000);
      child.stderr.setEncoding('utf8').on('data', c => { if (err.length < 4000) err += c; });
      child.once('error', e => {
        clearTimeout(timer);
        rejectPromise(new StudioError('BROWSER_ERROR', `启动浏览器失败：${e.message}`));
      });
      child.once('close', () => {
        clearTimeout(timer);
        if (!existsSync(outPath) || statSync(outPath).size === 0) {
          rejectPromise(new StudioError('BROWSER_ERROR', `浏览器截图未生成：${err.slice(0, 400) || '页面加载超时'}`));
          return;
        }
        resolvePromise({
          action: 'screenshot',
          url,
          browserPath,
          screenshotPath: outPath,
          note: `已截取渲染后的页面并保存到：${outPath}`,
        });
      });
    });
  }

  // action === 'read' (JS-rendered DOM dump)
  return new Promise((resolvePromise, rejectPromise) => {
    const args = [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--virtual-time-budget=6000',
      '--dump-dom',
      url,
    ];
    const child = spawn(browserPath, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => { child.kill(); }, 25_000);
    child.stdout.setEncoding('utf8').on('data', c => { if (out.length < 1_500_000) out += c; });
    child.stderr.setEncoding('utf8').on('data', c => { if (err.length < 4000) err += c; });
    child.once('error', e => {
      clearTimeout(timer);
      rejectPromise(new StudioError('BROWSER_ERROR', `启动浏览器失败：${e.message}`));
    });
    child.once('close', () => {
      clearTimeout(timer);
      if (!out.trim()) {
        rejectPromise(new StudioError('BROWSER_ERROR', `浏览器未返回页面内容：${err.slice(0, 400) || '超时或页面被拒绝访问'}`));
        return;
      }
      const parsed = htmlToReadableText(out);
      const cap = Math.max(1000, Math.min(30_000, options?.maxChars ?? 12_000));
      const text = parsed.text.length > cap ? parsed.text.slice(0, cap) + '\n...（已截断）' : parsed.text;
      resolvePromise({
        action: 'read',
        url,
        browserPath,
        title: parsed.title,
        text,
        note: `已通过本地浏览器完成 JS 渲染读取（${parsed.title || url}）`,
      });
    });
  });
}

export function listHostDrives(): string[] {
  if (process.platform !== 'win32') return ['/'];
  const drives: string[] = [];
  for (let code = 67; code <= 90; code++) {
    const letter = String.fromCharCode(code) + ':\\';
    try {
      if (existsSync(letter)) drives.push(letter);
    } catch {}
  }
  return drives;
}

export function buildHostEnvironmentSummary(defaultDir: string | null, permissionLabel: string): string {
  const home = homedir();
  const desktop = join(home, 'Desktop');
  const docs = join(home, 'Documents');
  const downloads = join(home, 'Downloads');
  const browser = detectLocalBrowser();
  const drives = listHostDrives();
  return [
    '[全机 Harness 运行环境]',
    `操作系统：${process.platform}（默认基础目录：${defaultDir || home}）`,
    `用户目录：${home}（桌面：${existsSync(desktop) ? desktop : '无'}；文档：${existsSync(docs) ? docs : '无'}；下载：${existsSync(downloads) ? downloads : '无'}）`,
    `可用磁盘：${drives.join('、') || '默认根分区'}`,
    `本地浏览器：${browser ? `已就绪（${browser}）` : '未检测到 Edge/Chrome'}`,
    `当前权限等级：${permissionLabel}`,
  ].join('\n');
}
