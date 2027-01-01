import { CapacitorBarcodeScanner } from '@capacitor/barcode-scanner';
import { App } from '@capacitor/app';
import { PushNotifications } from '@capacitor/push-notifications';
import { SecureStoragePlugin } from 'capacitor-secure-storage-plugin';
import { createLinkCipher, decodeLinkInvite, relaySocketUrl } from '../web/mobile-link-crypto.js';

const keychainKey = 'mesh-mobile-link-v1';
const linkEvents = new EventTarget();
const pending = new Map();
let identity;
let cipher;
let socket;
let connecting;
let heartbeat;
let connected = false;
let forgotten = false;
let notificationsRegistered = false;

// The relay closes with 4002/4003 once the desktop revokes or the pairing window ends.
// Remove the saved credentials so this phone cannot keep retrying with them.
async function forgetPairing() {
  if (forgotten) return;
  forgotten = true;
  try { await SecureStoragePlugin.remove({ key: keychainKey }); } catch { /* Nothing was stored. */ }
  const wasStarted = started;
  disconnect();
  if (wasStarted) {
    sessionStorage.setItem('mesh-link-revoked', '1');
    location.reload();
  }
}

function announceConnection(online) {
  if (connected === online) return;
  connected = online;
  linkEvents.dispatchEvent(new Event('change'));
}

function openSocket() {
  if (socket?.readyState === WebSocket.OPEN) return Promise.resolve(socket);
  if (connecting) return connecting;
  const link = identity;
  const connection = new WebSocket(relaySocketUrl(link), ['mesh-mobile-v1', link.token]);
  socket = connection;
  connecting = new Promise((resolve, reject) => {
    const refuse = code => reject(new Error(code === 4002 || code === 4003
      ? '配对已失效，请在电脑端重新生成配对码。' : '无法连接远程中继。'));
    const timeout = setTimeout(() => { connection.close(); refuse(); }, 7000);
    connection.addEventListener('open', () => { clearTimeout(timeout); resolve(connection); }, { once: true });
    connection.addEventListener('error', () => { clearTimeout(timeout); refuse(); }, { once: true });
    connection.addEventListener('close', event => {
      clearTimeout(timeout);
      refuse(event.code);
      if (event.code === 4002 || event.code === 4003) void forgetPairing();
      if (socket === connection) {
        socket = undefined;
        announceConnection(false);
      }
    });
    connection.addEventListener('message', event => {
      if (socket !== connection || identity !== link) return;
      void cipher.open(event.data).then(message => {
        if (message.type === 'reply') pending.get(message.id)?.(message);
        if (message.type === 'progress') {
          announceConnection(true);
          linkEvents.dispatchEvent(new Event('change'));
        }
      }).catch(() => {});
    });
  }).finally(() => { connecting = undefined; });
  return connecting;
}

async function exchange(fields) {
  if (!identity) throw new Error('请先配对电脑。');
  const id = crypto.randomUUID();
  const frame = await cipher.seal({ id, at: Date.now(), deviceId: identity.deviceId, ...fields });
  for (let attempt = 0; attempt < 2; attempt++) {
    let timer;
    let reply;
    try {
      const connection = await openSocket();
      reply = await new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('电脑暂未响应。')), 6500);
        pending.set(id, resolve);
        connection.send(frame);
      });
    } catch (error) {
      announceConnection(false);
      if (attempt === 1) throw error;
      continue;
    } finally {
      pending.delete(id);
      clearTimeout(timer);
    }
    announceConnection(true);
    return reply;
  }
}

const remoteFetch = async (path, options = {}) => {
  const method = options.method || 'GET';
  if (method === 'POST' && path === '/api/mobile/logout') {
    await SecureStoragePlugin.remove({ key: keychainKey });
    disconnect();
    location.reload();
    return Response.json({ ok: true });
  }
  try {
    const reply = await exchange({ type: 'request', method, path, body: options.body ? JSON.parse(options.body) : undefined });
    if (reply.status === 413 && method === 'GET' && /^\/api\/projects\/[a-f0-9-]+$/.test(path)) {
      const minimal = await exchange({ type: 'request', method, path: path + '?afterEventId=0' });
      return Response.json(minimal.data, { status: minimal.status });
    }
    return Response.json(reply.data, { status: reply.status });
  } catch {
    return Response.json({ error: '暂时连不上电脑，正在重连。' }, { status: 503 });
  }
};

function disconnect() {
  const current = socket;
  identity = undefined;
  socket = undefined;
  current?.close();
  clearInterval(heartbeat);
  announceConnection(false);
}

async function pair(link) {
  forgotten = false;
  identity = link;
  cipher = await createLinkCipher(link.secret, link.room, 'phone');
  const result = await exchange({ type: 'hello', name: 'iPhone · MESH' });
  return result.status;
}

async function registerNotifications() {
  if (notificationsRegistered) return;
  notificationsRegistered = true;
  try {
    await PushNotifications.addListener('registration', token => {
      void exchange({ type: 'push-token', token: token.value }).catch(() => {});
    });
    await PushNotifications.addListener('pushNotificationActionPerformed', action => {
      const project = action.notification.data?.projectId;
      if (typeof project === 'string' && /^[a-f0-9-]{36}$/.test(project)) {
        const shell = document.querySelector('#app-shell');
        const showProject = () => linkEvents.dispatchEvent(new CustomEvent('project', { detail: project }));
        if (!shell?.hidden) showProject();
        else {
          const ready = new MutationObserver(() => {
            if (shell.hidden) return;
            ready.disconnect();
            showProject();
          });
          ready.observe(shell, { attributes: true, attributeFilter: ['hidden'] });
        }
      }
    });
    let permission = await PushNotifications.checkPermissions();
    if (permission.receive === 'prompt') permission = await PushNotifications.requestPermissions();
    if (permission.receive === 'granted') await PushNotifications.register();
  } catch {
    // The foreground connection remains usable on a build without push entitlement.
  }
}

let started = false;
async function enter() {
  const saved = await SecureStoragePlugin.set({ key: keychainKey, value: JSON.stringify(identity) });
  if (!saved.value) throw new Error('无法在钥匙串保存配对。请检查设备解锁状态。');
  started = true;
  window.meshMobileLink = {
    fetch: remoteFetch,
    online: () => connected,
    subscribe: (type, listener) => linkEvents.addEventListener(type, listener),
  };
  const heartbeatTick = () => {
    if (document.visibilityState === 'visible') void exchange({ type: 'hello' }).catch(() => {});
  };
  heartbeat = setInterval(heartbeatTick, 10_000);
  await App.addListener('resume', heartbeatTick);
  window.addEventListener('online', heartbeatTick);
  window.addEventListener('offline', () => announceConnection(false));
  document.querySelector('#tab-bar [data-tab="schedules"]')?.remove();
  await import('./mobile.js');
  void registerNotifications();
}

const screen = document.querySelector('#pair-screen');
const message = document.querySelector('#pair-notice');
const form = document.querySelector('#pair-form');
const code = document.querySelector('#pair-code');
const submit = document.querySelector('#pair-submit');
const scan = document.createElement('button');
scan.type = 'button';
scan.className = 'btn-secondary btn-block';
scan.textContent = '扫描电脑上的二维码';
form.prepend(scan);
screen.querySelector('.pair-subtitle').textContent = '在电脑版的手机端设置里开启远程连接。';
form.querySelector('label[for=pair-code]').textContent = '远程配对码';
code.removeAttribute('pattern');
code.removeAttribute('inputmode');
code.setAttribute('maxlength', '1200');
code.setAttribute('aria-label', '远程配对码');
code.placeholder = '也可粘贴电脑版提供的配对码';
code.className = 'text-input';
form.querySelector('label[for=pair-device]').hidden = true;
form.querySelector('#pair-device').hidden = true;
const status = text => { message.hidden = false; message.textContent = text; };
const lock = value => { submit.disabled = value || !code.value.trim(); scan.disabled = value; };
let pairing = false;

async function waitForApproval(link) {
  if (pairing) return;
  pairing = true;
  lock(true);
  try {
    status('请在电脑上确认这台 iPhone。');
    while (Date.now() < link.expires) {
      if (await pair(link) === 200) return await enter();
      await new Promise(resolve => setTimeout(resolve, 1500));
    }
    status('配对码已过期，请在电脑端重新生成。');
  } catch (error) {
    status(error.message || '连接失败。');
  } finally {
    pairing = false;
    if (!started) disconnect();
    lock(false);
  }
}

document.querySelector('#boot-screen').hidden = true;
screen.hidden = false;
if (sessionStorage.getItem('mesh-link-revoked')) {
  sessionStorage.removeItem('mesh-link-revoked');
  status('电脑已撤销这台 iPhone。如需继续使用，请重新扫码配对。');
}
code.addEventListener('input', () => lock(pairing));
form.addEventListener('submit', event => {
  event.preventDefault();
  try { void waitForApproval({ ...decodeLinkInvite(code.value.trim()), deviceId: crypto.randomUUID() }); }
  catch (error) { status(error.message); }
});
scan.addEventListener('click', async () => {
  try {
    const result = await CapacitorBarcodeScanner.scanBarcode({ hint: 0 });
    code.value = result.ScanResult;
    await waitForApproval({ ...decodeLinkInvite(code.value.trim()), deviceId: crypto.randomUUID() });
  } catch (error) {
    status(error.message || '扫码未完成。');
  }
});

try {
  const stored = await SecureStoragePlugin.get({ key: keychainKey });
  if (stored.value) {
    const link = JSON.parse(stored.value);
    lock(true);
    status('正在连接已绑定的电脑。');
    const reconnect = async () => {
      if (started || pairing || forgotten) return;
      pairing = true;
      try {
        if (await pair(link) === 200) await enter();
        else status('电脑尚未确认配对。');
      } catch (error) {
        status(forgotten ? '电脑已撤销这台 iPhone。如需继续使用，请重新扫码配对。' : '暂时连不上电脑。请确认电脑已开机联网，App 会自动重试。');
      } finally {
        pairing = false;
        lock(false);
      }
    };
    await reconnect();
    if (!started) {
      const retry = setInterval(() => {
        if (started) clearInterval(retry);
        else if (document.visibilityState === 'visible') void reconnect();
      }, 5000);
      await App.addListener('resume', reconnect);
    }
  }
} catch {
  lock(false);
}
