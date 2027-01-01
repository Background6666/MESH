import { createPrivateKey, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { connect } from 'node:http2';

type Notification = { deviceToken: string; projectId: string; runId: string; kind: string };

export function configuredApplePush(environment = process.env) {
  const { MESH_APNS_KEY_FILE: file, MESH_APNS_KEY_ID: kid, MESH_APNS_TEAM_ID: iss, MESH_APNS_TOPIC: topic } = environment;
  if (!file || !kid || !iss || !topic) return;
  const key = createPrivateKey(readFileSync(file));
  // MESH_APNS_ORIGIN exists only so tests can point at a loopback HTTP/2 stand-in; Apple hosts stay fixed otherwise.
  const override = environment.MESH_APNS_ORIGIN ? new URL(environment.MESH_APNS_ORIGIN) : undefined;
  const origin = override && override.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(override.hostname)
    ? override.origin
    : environment.MESH_APNS_PRODUCTION === '1' ? 'https://api.push.apple.com' : 'https://api.sandbox.push.apple.com';
  let token = '';
  let created = 0;
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

  return async (notification: Notification) => {
    const issued = Math.floor(Date.now() / 1000);
    if (!token || issued - created >= 45 * 60) {
      const payload = encode({ alg: 'ES256', kid }) + '.' + encode({ iss, iat: issued });
      token = payload + '.' + sign('sha256', Buffer.from(payload), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url');
      created = issued;
    }
    const message = notification.kind === 'FINAL_REPLY' ? '有一轮任务已结束。'
      : notification.kind === 'PROJECT_PAUSED' ? '有一轮任务已暂停。' : '有一轮任务等待你的确认。';
    await new Promise<void>((resolve, reject) => {
      let status = 0;
      let reply = '';
      const session = connect(origin);
      session.once('error', reject);
      session.setTimeout(10_000, () => {
        reject(new Error('APNs connection timed out'));
        session.destroy();
      });
      const request = session.request({
        ':method': 'POST', ':path': '/3/device/' + notification.deviceToken,
        authorization: 'bearer ' + token, 'apns-topic': topic, 'apns-push-type': 'alert', 'apns-priority': '10',
        'content-type': 'application/json',
      });
      request.once('response', headers => { status = Number(headers[':status']); });
      request.on('data', chunk => { if (reply.length < 512) reply += chunk; });
      request.once('error', error => { session.destroy(); reject(error); });
      request.once('end', () => {
        session.close();
        if (status === 200) resolve();
        else {
          const error = new Error('APNs returned HTTP ' + status) as Error & { unregistered?: boolean };
          // 410 and these 400 reasons mean the device token is permanently unusable.
          error.unregistered = status === 410 || (status === 400 && /BadDeviceToken|DeviceTokenNotForTopic|Unregistered/.test(reply));
          reject(error);
        }
      });
      request.end(JSON.stringify({
        aps: { alert: { title: 'MESH', body: message }, sound: 'default' },
        projectId: notification.projectId, runId: notification.runId,
      }));
    });
  };
}
