const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function base64url(bytes) {
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64url(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('配对数据无效。');
  return Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0));
}

export const newLinkSecret = (bytes = 32) => base64url(crypto.getRandomValues(new Uint8Array(bytes)));

export function relayOrigin(input, localPreview = false) {
  const url = new URL(input);
  const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost';
  if (url.username || url.password || (url.protocol !== 'https:' && !(localPreview && loopback && url.protocol === 'http:'))) {
    throw new Error('远程中继必须使用 HTTPS。');
  }
  return url.origin;
}

export function relaySocketUrl(invite) {
  const url = new URL(`/v1/mobile-link/${invite.room}`, relayOrigin(invite.relay, true));
  url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:';
  return url.href;
}

export function encodeLinkInvite(invite) {
  return 'mesh-link-1.' + base64url(encoder.encode(JSON.stringify(invite)));
}

export function decodeLinkInvite(text) {
  const prefix = 'mesh-link-1.';
  if (typeof text !== 'string' || text.length > 1200 || !text.startsWith(prefix)) throw new Error('请扫描或粘贴桌面端的 MESH 配对码。');
  const value = JSON.parse(decoder.decode(fromBase64url(text.slice(prefix.length))));
  if (!value || !/^[A-Za-z0-9_-]{32}$/.test(value.room) || !/^[A-Za-z0-9_-]{43}$/.test(value.token)
    || !/^[A-Za-z0-9_-]{43}$/.test(value.secret) || !Number.isSafeInteger(value.expires)) {
    throw new Error('MESH 配对码格式有误。');
  }
  return { relay: relayOrigin(value.relay, true), room: value.room, token: value.token, secret: value.secret, expires: value.expires };
}

// WebCrypto derives different authentication domains for each direction.
// The relay receives only role tokens and ciphertext. The QR secret stays on the paired devices.
export async function createLinkCipher(secret, room, role) {
  const bytes = fromBase64url(secret);
  if (bytes.length !== 32 || !['desktop', 'phone'].includes(role)) throw new Error('远程连接密钥无效。');
  const material = await crypto.subtle.importKey('raw', bytes, 'HKDF', false, ['deriveKey']);
  const other = role === 'desktop' ? 'phone' : 'desktop';
  const context = sender => encoder.encode(`mesh-link-v1/${room}/${sender}`);
  const keyFor = (sender, uses) => crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: encoder.encode(room), info: context(sender) }, material,
    { name: 'AES-GCM', length: 256 }, false, uses,
  );
  const [outgoing, incoming] = await Promise.all([keyFor(role, ['encrypt']), keyFor(other, ['decrypt'])]);
  return {
    async seal(value) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: context(role) }, outgoing, encoder.encode(JSON.stringify(value)));
      return JSON.stringify({ v: 1, iv: base64url(iv), data: base64url(new Uint8Array(encrypted)) });
    },
    async open(frame) {
      if (typeof frame !== 'string' || frame.length > 512 * 1024) throw new Error('远程消息过大。');
      const { v, iv, data } = JSON.parse(frame);
      if (v !== 1 || typeof iv !== 'string' || iv.length !== 16) throw new Error('远程消息版本无效。');
      const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64url(iv), additionalData: context(other) }, incoming, fromBase64url(data));
      return JSON.parse(decoder.decode(plain));
    },
  };
}
