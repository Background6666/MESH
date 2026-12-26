import { spawn } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { mkdir, readFile, stat } from 'node:fs/promises';
import { isIP } from 'node:net';
import { basename, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { detectLocalBrowser, validateWebUrl } from './harness-tools.ts';
import { StudioError, requiredText } from './types.ts';

type CdpResult = Record<string, any>;
type BrowserMode = 'agent' | 'human_required' | 'manual';
type BrowserAction = 'open' | 'read' | 'screenshot' | 'click' | 'type' | 'scroll';

export type BrowserOperation = {
  action: BrowserAction;
  url?: string;
  selector?: string;
  text?: string;
  delta?: number;
};

type Driver = {
  call: (method: string, params?: object, timeout?: number) => Promise<CdpResult>;
  close: () => Promise<void>;
};

type Session = {
  projectId: string;
  mode: BrowserMode;
  reason: string | null;
  url: string;
  driver: Driver;
  queue: Promise<unknown>;
};

type BrowserOptions = {
  profile?: string;
  executable?: string;
  allowedTestOrigin?: string;
  projectExists?: (projectId: string) => boolean;
  launch?: (profile: string, sessionMode: () => BrowserMode, validTarget: (url: string) => Promise<string>) => Promise<Driver>;
};

const sensitive = /(?:sign[\s-]?in|log[\s-]?in|password|passcode|captcha|one-time|verification code|checkout|payment|pay now|purchase|place order|send email|submit|登录|密码|验证码|人机验证|结账|支付|付款|下单|发送|提交)/i;

export function browserNeedsHuman(info: string, type = '', submits = false) {
  return submits || /^(password|file|hidden)$/i.test(type) || sensitive.test(info);
}

function isLocalAddress(address: string) {
  if (isIP(address) === 6) return !/^[23]/i.test(address) || address.toLowerCase().startsWith('2001:db8:');
  if (isIP(address) !== 4) return true;
  const [a, b] = address.split('.').map(Number);
  return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b < 128)
    || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
    || (a === 198 && (b === 18 || b === 19));
}

async function launchChromium(
  executable: string, profile: string, sessionMode: () => BrowserMode, validate: (url: string) => Promise<string>,
): Promise<Driver> {
  await mkdir(profile, { recursive: true });
  const startedAt = Date.now();
  const child = spawn(executable, [
    // Edge can relaunch itself on Windows, leaving the tracked child exited while the browser still starts.
    ...(process.platform === 'win32' && basename(executable).toLowerCase() === 'msedge.exe' ? ['--edge-skip-compat-layer-relaunch'] : []),
    '--headless=new', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
    '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-sync',
    '--disable-background-networking', '--disable-gpu', '--window-size=1000,720',
    '--user-data-dir=' + profile, 'about:blank',
  ], { windowsHide: true, stdio: 'ignore' });
  let launchError: Error | undefined;
  child.once('error', error => { launchError = error; });
  let socket: WebSocket | undefined;
  try {
    const marker = join(profile, 'DevToolsActivePort');
    let port = 0;
    for (let i = 0; i < 100; i++) {
      if (launchError || child.exitCode !== null) throw launchError ?? new Error(`Browser exited before publishing its debugging port (${child.exitCode}).`);
      try {
        if ((await stat(marker)).mtimeMs >= startedAt - 100) {
          port = Number((await readFile(marker, 'utf8')).split(/\r?\n/)[0]);
          if (port > 1024 && port <= 65535) break;
        }
      } catch { /* The Chromium process has not published the socket yet. */ }
      await delay(100);
    }
    if (!Number.isInteger(port) || port <= 1024 || port > 65535) throw new Error('Missing CDP port.');
    const list = await fetch('http://127.0.0.1:' + port + '/json/list', { signal: AbortSignal.timeout(5000) }).then(r => r.json()) as CdpResult[];
    const target = new URL(list.find(item => item.type === 'page')?.webSocketDebuggerUrl ?? 'ws://invalid');
    if (target.protocol !== 'ws:' || target.hostname !== '127.0.0.1' || Number(target.port) !== port
      || !target.pathname.startsWith('/devtools/page/')) throw new Error('Unexpected CDP endpoint.');
    socket = new WebSocket(target);
    const ws = socket;
    await new Promise<void>((ready, fail) => {
      const timeout = setTimeout(() => fail(new Error('CDP connection timed out.')), 5000);
      ws.addEventListener('open', () => { clearTimeout(timeout); ready(); }, { once: true });
      ws.addEventListener('error', () => { clearTimeout(timeout); fail(new Error('Could not connect to CDP.')); }, { once: true });
    });
    let counter = 0;
    const jobs = new Map<number, { ready: (value: CdpResult) => void; fail: (error: Error) => void; timeout: ReturnType<typeof setTimeout> }>();
    const call: Driver['call'] = (method, params = {}, duration = 7000) => new Promise((ready, fail) => {
      if (ws.readyState !== WebSocket.OPEN) return fail(new Error('Browser is disconnected.'));
      const id = ++counter;
      const timeout = setTimeout(() => { jobs.delete(id); fail(new Error(method + ' timed out.')); }, duration);
      jobs.set(id, { ready, fail, timeout });
      ws.send(JSON.stringify({ id, method, params }));
    });
    ws.addEventListener('message', event => {
      const message = JSON.parse(String(event.data));
      const job = jobs.get(message.id);
      if (job) {
        jobs.delete(message.id);
        clearTimeout(job.timeout);
        if (message.error) job.fail(new Error(String(message.error.message ?? 'CDP operation failed.')));
        else job.ready(message.result ?? {});
      }
      if (message.method === 'Fetch.requestPaused') {
        const requestId = message.params.requestId;
        const request = message.params.request;
        const manual = sessionMode() === 'manual';
        const allowedMethod = /^GET$|^HEAD$|^OPTIONS$/i.test(String(request.method));
        const allowed = manual ? Promise.resolve(true) : allowedMethod
          ? validate(String(request.url)).then(() => true, () => false) : Promise.resolve(false);
        void allowed.then(ok => ok
          ? call('Fetch.continueRequest', { requestId })
          : call('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' })).catch(() => {});
      }
    });
    ws.addEventListener('close', () => {
      for (const job of jobs.values()) {
        clearTimeout(job.timeout);
        job.fail(new Error('Browser disconnected.'));
      }
      jobs.clear();
    });
    await call('Page.enable');
    await call('Fetch.enable', { patterns: ['Document', 'XHR', 'Fetch'].map(resourceType => ({ resourceType })) });
    return {
      call,
      async close() {
        await call('Browser.close', {}, 1000).catch(() => {});
        ws.close();
        for (let i = 0; i < 25 && child.exitCode === null; i++) await delay(80);
        if (child.exitCode === null) child.kill();
      },
    };
  } catch (error) {
    socket?.close();
    child.kill();
    throw new StudioError('BROWSER_START_FAILED', '无法启动独立浏览器。' + (error instanceof Error ? ' ' + error.message : ''));
  }
}

export class BrowserAgent {
  private readonly profile: string;
  private readonly options: BrowserOptions;
  private session?: Session;
  private opening?: Promise<Session>;
  private closing?: Promise<void>;

  constructor(options: BrowserOptions = {}) {
    this.options = options;
    this.profile = resolve(options.profile || process.env.AI_STUDIO_BROWSER_PROFILE || 'D:/AI Studio/browser-profile');
  }

  private async validTarget(raw: string) {
    const url = new URL(validateWebUrl(raw));
    if (url.username || url.password) throw new StudioError('BROWSER_TARGET', '网页地址不能包含登录凭据。');
    if (url.origin === this.options.allowedTestOrigin) return url.href;
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (host === 'localhost' || !host.includes('.') && !isIP(host)) throw new StudioError('BROWSER_TARGET', '浏览器代理只能访问公开站点。');
    const addresses = isIP(host) ? [{ address: host }] : await lookup(host, { all: true }).catch(() => []);
    if (!addresses.length || addresses.some(item => isLocalAddress(item.address))) {
      throw new StudioError('BROWSER_TARGET', '浏览器代理只能访问公开站点。');
    }
    return url.href;
  }

  private async ensure(projectId: string) {
    if (this.closing) await this.closing;
    if (this.session && this.options.projectExists?.(this.session.projectId) === false) {
      await this.close(this.session.projectId);
    }
    if (this.options.projectExists?.(projectId) === false) throw new StudioError('PROJECT_NOT_FOUND', '找不到这个项目。');
    if (!this.session && !this.opening) {
      const session: Session = { projectId, mode: 'agent', reason: null, url: 'about:blank', driver: undefined as unknown as Driver, queue: Promise.resolve() };
      const use = this.options.launch ?? (() => {
        const executable = this.options.executable || detectLocalBrowser();
        if (!executable) throw new StudioError('BROWSER_NOT_FOUND', '请先安装 Microsoft Edge 或 Google Chrome。');
        return launchChromium(executable, this.profile, () => session.mode, url => this.validTarget(url));
      });
      this.opening = Promise.resolve().then(() => use(this.profile, () => session.mode, url => this.validTarget(url))).then(driver => {
        session.driver = driver;
        this.session = session;
        return session;
      }).finally(() => { this.opening = undefined; });
    }
    const session = this.session ?? await this.opening!;
    if (this.options.projectExists?.(session.projectId) === false) {
      await this.close(session.projectId);
      return this.ensure(projectId);
    }
    if (session.projectId !== projectId) throw new StudioError('BROWSER_BUSY', '另一个项目占用独立浏览器，请先在该项目关闭。');
    return session;
  }

  status(projectId: string) {
    const session = this.session;
    if (!session) return { mode: 'closed' as const, url: null, reason: null };
    if (session.projectId !== projectId) return { mode: 'busy' as const, url: null, reason: null };
    return { mode: session.mode, url: session.url, reason: session.reason };
  }

  async start(projectId: string) {
    await this.ensure(projectId);
    return this.status(projectId);
  }

  private async withSession<T>(projectId: string, run: (session: Session) => Promise<T>) {
    const session = await this.ensure(projectId);
    const pending = session.queue.then(() => {
      if (this.session !== session) throw new StudioError('BROWSER_CLOSED', '独立浏览器已关闭。');
      return run(session);
    });
    session.queue = pending.catch(() => {});
    return pending;
  }

  private async evaluate(session: Session, expression: string) {
    const result = await session.driver.call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new StudioError('BROWSER_DOM_FAILED', '无法完成该网页操作。');
    return result.result?.value;
  }

  private requestHuman(session: Session, reason: string): never {
    session.mode = 'human_required';
    session.reason = reason;
    throw new StudioError('BROWSER_MANUAL_REQUIRED', reason);
  }

  async use(projectId: string, input: BrowserOperation) {
    return this.withSession(projectId, async session => {
      if (session.mode !== 'agent') throw new StudioError('BROWSER_MANUAL_REQUIRED', '请在浏览器面板处理后交回 AI。');
      if (input.url && (input.action === 'open' || session.url !== input.url)) {
        const url = await this.validTarget(input.url);
        const result = await session.driver.call('Page.navigate', { url });
        if (result.errorText) throw new StudioError('BROWSER_NAVIGATION', '独立浏览器无法打开该网页。');
        session.url = url;
      }
      for (let i = 0; i < 15; i++) {
        if (await this.evaluate(session, 'document.readyState !== "loading"').catch(() => false)) break;
        await delay(100);
      }
      const current = await this.evaluate(session, 'location.href') as string;
      if (current && current !== 'about:blank') session.url = await this.validTarget(current);
      if (input.action !== 'open' && browserNeedsHuman(new URL(session.url).pathname)) {
        this.requestHuman(session, '检测到登录、验证或支付页面，请接管浏览器。');
      }
      if (input.action === 'click' || input.action === 'type') {
        const selector = requiredText(input.selector, 'CSS 选择器', 200);
        const element = await this.evaluate(session, [
          '(() => {const el=document.querySelector(' + JSON.stringify(selector) + ');',
          'if(!el)return null;const target=el.closest("a,button,input,textarea,select,[role=button]")||el;',
          'return {type:target.type||"", info:[target.name,target.id,target.autocomplete,target.getAttribute("aria-label"),target.getAttribute("placeholder"),target.textContent?.slice(0,100),target.getAttribute("href")].filter(Boolean).join(" "), submits:Boolean((target.type==="submit")||target.formAction&&target.form),editable:target.matches("input:not([type]),input[type=text],input[type=search],textarea")};})()',
        ].join(' '));
        if (!element) throw new StudioError('BROWSER_ELEMENT', '找不到指定网页元素。');
        if (browserNeedsHuman(element.info, element.type, element.submits)) {
          this.requestHuman(session, '此控件涉及登录、文件、验证码、支付或外发操作，请人工接管。');
        }
        if (input.action === 'type' && !element.editable) throw new StudioError('BROWSER_ELEMENT', '只能输入到普通文本框。');
        if (input.action === 'type') {
          await this.evaluate(session, 'document.querySelector(' + JSON.stringify(selector) + ').focus()');
          await session.driver.call('Input.insertText', { text: requiredText(input.text, '网页输入文本', 1500) });
        } else {
          await this.evaluate(session, 'document.querySelector(' + JSON.stringify(selector) + ').click()');
        }
      } else if (input.action === 'scroll') {
        const delta = Math.max(-1400, Math.min(1400, Number(input.delta) || 420));
        await this.evaluate(session, 'scrollBy(0,' + delta + ')');
      }
      const view = input.action === 'read' ? await this.evaluate(session, '({title:document.title,text:document.body?.innerText.slice(0,10000)||""})') : {};
      return { ...view, note: input.action === 'screenshot' ? '请在独立浏览器旁观面板查看当前画面。' : '独立浏览器操作已执行。', url: session.url };
    });
  }

  async control(projectId: string, action: 'takeover' | 'return') {
    return this.withSession(projectId, async session => {
      if (action === 'return' && session.mode !== 'manual') throw new StudioError('BROWSER_STATE', '请先接管浏览器。');
      session.mode = action === 'takeover' ? 'manual' : 'agent';
      session.reason = null;
      return this.status(projectId);
    });
  }

  async humanInput(projectId: string, input: Record<string, unknown>) {
    return this.withSession(projectId, async session => {
      if (session.mode !== 'manual') throw new StudioError('BROWSER_STATE', '请先启用人工接管。');
      const x = Math.max(0, Math.min(4000, Number(input.x) || 0));
      const y = Math.max(0, Math.min(4000, Number(input.y) || 0));
      if (input.type === 'click') {
        await session.driver.call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
        await session.driver.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
      } else if (input.type === 'text') {
        await session.driver.call('Input.insertText', { text: requiredText(input.text as string, '输入文本', 1200) });
      } else if (input.type === 'wheel') {
        await session.driver.call('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0,
          deltaY: Math.max(-1400, Math.min(1400, Number(input.delta) || 420)) });
      } else if (input.type === 'key' && ['Enter', 'Tab', 'Escape', 'Backspace'].includes(String(input.key))) {
        await session.driver.call('Input.dispatchKeyEvent', { type: 'keyDown', key: input.key });
        await session.driver.call('Input.dispatchKeyEvent', { type: 'keyUp', key: input.key });
      } else if (input.type === 'navigate') {
        const url = validateWebUrl(String(input.url ?? ''));
        const destination = new URL(url);
        if (destination.username || destination.password) throw new StudioError('BROWSER_TARGET', '网页地址不能包含登录凭据。');
        await session.driver.call('Page.navigate', { url });
        session.url = url;
      } else throw new StudioError('INVALID_INPUT', '不支持此人工浏览器操作。');
      return this.status(projectId);
    });
  }

  async frame(projectId: string) {
    if (!this.session || this.session.projectId !== projectId) return this.status(projectId);
    return this.withSession(projectId, async session => {
      const image = await session.driver.call('Page.captureScreenshot', { format: 'jpeg', quality: 58 });
      const area = await session.driver.call('Page.getLayoutMetrics');
      const viewport = area.cssVisualViewport || area.visualViewport;
      return { ...this.status(projectId), image: image.data, width: viewport?.clientWidth, height: viewport?.clientHeight };
    });
  }

  async close(projectId?: string) {
    if (this.opening) await this.opening.catch(() => {});
    if (this.closing) await this.closing;
    const session = this.session;
    if (!session || (projectId && session.projectId !== projectId)) return;
    this.session = undefined;
    this.closing = session.queue.then(() => session.driver.close());
    try { await this.closing; } finally { this.closing = undefined; }
  }
}
