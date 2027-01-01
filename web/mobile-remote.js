import { createLinkCipher, decodeLinkInvite, encodeLinkInvite, relaySocketUrl } from './mobile-link-crypto.js';

const storageKey = 'mesh-mobile-link-v1';
const noticeKey = 'mesh-link-revoked';
const expiryMessage = '配对码已过期，请在电脑端重新生成。';
const revokedMessage = '电脑已撤销这台设备。如需继续使用，请重新扫码配对。';
const connectionError = '无法连接远程中继。请检查网络和配对码。';
const storageError = '无法访问浏览器的配对存储。请用普通浏览窗口并允许网站保存数据。';
const secure = window.isSecureContext && Boolean(globalThis.crypto?.subtle);
const events = new EventTarget();
const find = selector => document.querySelector(selector);
const screen = find('#pair-screen');
const form = find('#pair-form');
const code = find('#pair-code');
const submit = find('#pair-submit');
const notice = find('#pair-notice');
const scan = document.createElement('button');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let link;
let savedIdentity;
let pairing = false;
let started = false;
let online = false;
let heartbeat;
let beating = false;
let retryTimer;
let camera;

function show(text) {
  notice.textContent = text;
  notice.hidden = !text;
}

function updateControls() {
  submit.disabled = !secure || pairing || Boolean(camera) || !code.value.trim();
  scan.disabled = !secure || pairing;
}

function announce(connected, progress = false) {
  if (online === connected && !progress) return;
  online = connected;
  events.dispatchEvent(new Event('change'));
}

async function storage(action, value) {
  const db = await new Promise((resolve, reject) => {
    const open = indexedDB.open('mesh-mobile', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('kv');
    open.onsuccess = () => resolve(open.result);
    open.onerror = open.onblocked = () => reject(new Error(storageError));
  });
  try {
    return await new Promise((resolve, reject) => {
      const read = action === 'get';
      const tx = db.transaction('kv', read ? 'readonly' : 'readwrite');
      const store = tx.objectStore('kv');
      const request = read ? store.get(storageKey)
        : action === 'set' ? store.put(value, storageKey) : store.delete(storageKey);
      // A successful request does not guarantee the write transaction was committed.
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = tx.onerror = () => reject(new Error(storageError));
    });
  } finally {
    db.close();
  }
}

function disconnect(current) {
  if (link !== current) return;
  link = undefined;
  current.socket?.close();
  for (const waiting of current.pending.values()) waiting.reject(new Error(connectionError));
  clearInterval(heartbeat);
  announce(false);
}

async function forgetPairing(current, text) {
  if (link !== current) return;
  // A revoked room can never recover. Discard it before a pending request can retry.
  savedIdentity = undefined;
  current.invalid = text;
  clearTimeout(retryTimer);
  disconnect(current);
  try {
    await storage('remove');
    if (started) {
      try { sessionStorage.setItem(noticeKey, text); } catch { /* IndexedDB is already clear. */ }
      location.reload();
    } else show(text);
    return true;
  } catch {
    screen.hidden = false;
    find('#app-shell').hidden = true;
    show(text + ' 浏览器未能清除旧配对，请清除此站点的数据。');
    return false;
  }
}

function openSocket(current) {
  if (link !== current) throw new Error(current.invalid || connectionError);
  if (!navigator.onLine) throw new Error('手机已断网。');
  if (current.socket?.readyState === WebSocket.OPEN) return Promise.resolve(current.socket);
  if (current.opening) return current.opening;
  const connection = new WebSocket(relaySocketUrl(current.identity), ['mesh-mobile-v1', current.identity.token]);
  current.socket = connection;
  current.opening = new Promise((resolve, reject) => {
    const fail = error => {
      clearTimeout(timer);
      reject(error);
    };
    const timer = setTimeout(() => {
      fail(new Error(connectionError));
      connection.close();
    }, 7000);
    connection.addEventListener('open', () => {
      clearTimeout(timer);
      resolve(connection);
    }, { once: true });
    // Browsers expose a failed HTTP upgrade only as a connection failure.
    connection.addEventListener('error', () => fail(new Error(connectionError)), { once: true });
    connection.addEventListener('close', event => {
      if (link === current && current.socket === connection) {
        current.socket = undefined;
        if (event.code === 4002 || event.code === 4003) {
          const text = event.code === 4002 ? '远程配对已过期，请在电脑端重新生成。' : revokedMessage;
          void forgetPairing(current, text);
        } else announce(false);
      }
      const error = new Error(current.invalid || connectionError);
      fail(error);
      for (const waiting of current.pending.values()) {
        if (waiting.connection === connection) waiting.reject(error);
      }
    }, { once: true });
    connection.addEventListener('message', event => {
      void current.cipher.open(event.data).then(message => {
        if (link !== current || current.socket !== connection) return;
        if (message.type === 'reply') current.pending.get(message.id)?.resolve(message);
        if (started && navigator.onLine && message.type === 'progress') announce(true, true);
      }).catch(() => {});
    });
  }).finally(() => { current.opening = undefined; });
  return current.opening;
}

async function exchange(current, fields) {
  const id = crypto.randomUUID();
  // Retransmit the same id so a lost reply cannot create a second task.
  const frame = await current.cipher.seal({ id, at: Date.now(), deviceId: current.identity.deviceId, ...fields });
  for (let attempt = 0; attempt < 2; attempt++) {
    let timer;
    let connection;
    try {
      connection = await openSocket(current);
      if (link !== current || current.socket !== connection) throw new Error(current.invalid || connectionError);
      const reply = await new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('电脑暂未响应。')), 6500);
        current.pending.set(id, { connection, resolve, reject });
        connection.send(frame);
      });
      announce(navigator.onLine);
      return reply;
    } catch (error) {
      if (link !== current) throw new Error(current.invalid || connectionError);
      // A suspended network can look OPEN after the phone wakes up. Retry over a fresh socket.
      if (connection && current.socket === connection) {
        current.socket = undefined;
        connection.close();
      }
      announce(false);
      if (attempt === 1) throw error;
    } finally {
      clearTimeout(timer);
      current.pending.delete(id);
    }
  }
}

async function remoteFetch(path, options = {}) {
  const method = options.method || 'GET';
  const current = link;
  if (current && method === 'POST' && path === '/api/mobile/logout') {
    const cleared = await forgetPairing(current, '已清除本浏览器的配对。重新配对前，请先在电脑端撤销旧设备。');
    return cleared ? Response.json({ ok: true }) : Response.json({ error: storageError }, { status: 503 });
  }
  if (method === 'POST' && /^\/api\/mobile\/blockers\/[^/]+\/resolve$/.test(path)) {
    // The shared UI uses the scoped run and approval endpoints when this LAN-only endpoint is absent.
    return Response.json({ error: '请使用本轮任务的审批入口。' }, { status: 404 });
  }
  let body;
  try { body = options.body ? JSON.parse(options.body) : undefined; }
  catch { return Response.json({ error: '请求内容格式无效。' }, { status: 400 }); }
  try {
    if (!current) throw new Error(connectionError);
    let reply = await exchange(current, { type: 'request', method, path, body });
    if (reply.status === 413 && method === 'GET' && /^\/api\/projects\/[a-f0-9-]+$/.test(path)) {
      reply = await exchange(current, { type: 'request', method, path: path + '?afterEventId=0' });
    }
    return [204, 205, 304].includes(reply.status)
      ? new Response(null, { status: reply.status })
      : Response.json(reply.data ?? null, { status: reply.status });
  } catch {
    // An interrupted transport is temporarily unavailable. A write may already have reached the desktop.
    const error = method === 'POST'
      ? '电脑未确认此操作，请先查看任务的最新状态。'
      : '暂时连不上电脑，正在重连。';
    return Response.json({ error }, { status: 503 });
  }
}

async function connect(identity) {
  const cipher = await createLinkCipher(identity.secret, identity.room, 'phone');
  const current = { identity, cipher, pending: new Map() };
  link = current;
  return current;
}

async function heartbeatTick() {
  // Background Safari can suspend timers. Resume from the visible tab instead of polling a sleeping device.
  if (!started || !link || beating || document.visibilityState !== 'visible' || !navigator.onLine) return;
  beating = true;
  try { await exchange(link, { type: 'hello' }); }
  catch { /* The next visible heartbeat retries the connection. */ }
  finally { beating = false; }
}

async function enter(current) {
  await storage('set', JSON.stringify(current.identity));
  if (link !== current) return;
  window.meshMobileLink = {
    fetch: remoteFetch,
    online: () => online,
    subscribe: (type, listener) => events.addEventListener(type, listener),
  };
  find('#tab-bar [data-tab="schedules"]')?.remove();
  code.value = '';
  started = true;
  heartbeat = setInterval(heartbeatTick, 10_000);
  try { await import('./mobile.js'); } catch (error) {
    started = false;
    throw error;
  }
  // Web Push will need a VAPID subscription and a new desktop delivery path.
}

async function waitForApproval(text) {
  if (pairing || started || !secure) return;
  let current;
  try {
    const identity = { ...decodeLinkInvite(text.trim()), deviceId: crypto.randomUUID() };
    if (Date.now() >= identity.expires) throw new Error(expiryMessage);
    clearTimeout(retryTimer);
    savedIdentity = undefined;
    pairing = true;
    updateControls();
    current = await connect(identity);
    show('请在电脑上确认这台设备。');
    while (link === current && Date.now() < identity.expires) {
      const reply = await exchange(current, { type: 'hello', name: '手机浏览器 · MESH' });
      if (reply.status === 200) {
        await enter(current);
        return;
      }
      if (reply.status !== 202) throw new Error(reply.data?.error || connectionError);
      await sleep(1500);
    }
    if (link === current) show(expiryMessage);
  } catch (error) {
    if (!current?.invalid) show(error.message || connectionError);
  } finally {
    if (current && !started) disconnect(current);
    pairing = false;
    updateControls();
  }
}

async function restore() {
  if (!savedIdentity || pairing || started || camera || document.visibilityState !== 'visible' || !navigator.onLine) return;
  clearTimeout(retryTimer);
  pairing = true;
  updateControls();
  let current;
  try {
    current = await connect(savedIdentity);
    const reply = await exchange(current, { type: 'hello' });
    if (reply.status !== 200) throw new Error(connectionError);
    await enter(current);
  } catch (error) {
    if (!current?.invalid) {
      show(error.message === storageError ? storageError : '暂时连不上已配对的电脑。请确认电脑开机联网，网页会自动重试。');
      if (error.message === storageError) savedIdentity = undefined;
    }
  } finally {
    if (current && !started) disconnect(current);
    pairing = false;
    updateControls();
    if (savedIdentity && !started) retryTimer = setTimeout(restore, 5000);
  }
}

async function scanInvite() {
  if (camera) {
    camera.abort();
    return;
  }
  camera = new AbortController();
  const { signal } = camera;
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.style.width = '100%';
  scan.after(video);
  scan.textContent = '取消扫码';
  updateControls();
  let stream;
  let invitation;
  try {
    const detector = new BarcodeDetector({ formats: ['qr_code'] });
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } } });
    if (signal.aborted) return;
    video.srcObject = stream;
    await video.play();
    const deadline = Date.now() + 30_000;
    while (!signal.aborted && Date.now() < deadline) {
      const barcodes = await detector.detect(video);
      invitation = barcodes.find(item => item.rawValue.startsWith('mesh-link-1.'))?.rawValue;
      if (invitation) break;
      await sleep(180);
    }
    if (!signal.aborted && !invitation) show('扫码超时，可以重试或直接粘贴配对码。');
  } catch {
    if (!signal.aborted) show('无法读取摄像头或二维码，请直接粘贴配对码。');
  } finally {
    stream?.getTracks().forEach(track => track.stop());
    video.remove();
    camera = undefined;
    scan.textContent = '扫描电脑上的二维码';
    updateControls();
  }
  if (invitation && !signal.aborted) {
    code.value = invitation;
    await waitForApproval(invitation);
  }
}

async function init() {
  find('#boot-screen').hidden = true;
  screen.hidden = false;
  screen.querySelector('.pair-subtitle').textContent = '在电脑版的手机端设置里开启远程连接。';
  form.querySelector('label[for=pair-code]').textContent = '远程配对码';
  form.querySelector('label[for=pair-device]').hidden = true;
  find('#pair-device').hidden = true;
  code.removeAttribute('pattern');
  code.removeAttribute('inputmode');
  code.maxLength = 1200;
  code.autocomplete = 'off';
  code.setAttribute('aria-label', '远程配对码');
  code.placeholder = '也可粘贴电脑版提供的配对码';
  code.className = 'text-input';
  scan.type = 'button';
  scan.className = 'btn-secondary btn-block';
  scan.textContent = '扫描电脑上的二维码';
  scan.hidden = !secure || !navigator.mediaDevices?.getUserMedia || typeof BarcodeDetector !== 'function';
  form.prepend(scan);
  updateControls();
  if (!secure) return show('远程配对需要 HTTPS。请使用手机端的 HTTPS 访问地址。');
  code.addEventListener('input', updateControls);
  form.addEventListener('submit', event => {
    event.preventDefault();
    void waitForApproval(code.value);
  });
  scan.addEventListener('click', scanInvite);
  const reconnect = () => { if (started) void heartbeatTick(); else void restore(); };
  window.addEventListener('online', reconnect);
  window.addEventListener('offline', () => announce(false));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') camera?.abort();
    else reconnect();
  });
  try {
    const recentNotice = sessionStorage.getItem(noticeKey);
    if (recentNotice) {
      sessionStorage.removeItem(noticeKey);
      show(recentNotice);
    }
  } catch { /* Pairing itself depends only on IndexedDB storage. */ }
  try {
    const saved = await storage('get');
    if (!saved || pairing || started) return;
    const parsed = JSON.parse(saved);
    if (!/^[a-f0-9-]{36}$/.test(parsed.deviceId)) throw new Error('设备标识无效。');
    // Invitation expiry limits first approval only. The approved pairing survives reloads.
    savedIdentity = { ...decodeLinkInvite(encodeLinkInvite(parsed)), deviceId: parsed.deviceId };
    show('正在连接已配对的电脑。');
    await restore();
  } catch {
    show('无法读取已保存的配对。请允许网站保存数据，或粘贴新配对码。');
  }
}

await init();
