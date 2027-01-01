import { createHash, randomUUID } from 'node:crypto';
import { StudioError, requiredText, intBetween } from './types.ts';
import type { Studio } from './studio.ts';

type Channel = 'gmail' | 'wecom';
type ChannelConfig = { channel: Channel; recipient: string; enabled: boolean };
type Draft = {
  id: string;
  projectId: string;
  runId: string;
  version: number;
  channel: Channel;
  recipient: string;
  subject: string;
  body: string;
  revision: string;
  status: 'pending' | 'confirmed' | 'discarded';
  createdAt: string;
};

function channelOf(value: unknown): Channel {
  if (value !== 'gmail' && value !== 'wecom') throw new StudioError('INVALID_INPUT', '请选择 Gmail 或企业微信。');
  return value;
}

export class Notifications {
  private readonly studio: Studio;

  constructor(studio: Studio) {
    this.studio = studio;
    studio.store.db.exec([
      'CREATE TABLE IF NOT EXISTS studio_notification_channels (',
      'project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, channel TEXT NOT NULL, config TEXT NOT NULL,',
      'PRIMARY KEY(project_id, channel)) STRICT;',
      'CREATE TABLE IF NOT EXISTS studio_notification_drafts (',
      'id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,',
      'status TEXT NOT NULL, payload TEXT NOT NULL, decided_at TEXT) STRICT;',
    ].join('\n'));
  }

  channels(projectId: string) {
    this.studio.project(projectId);
    return this.studio.store.db.prepare('SELECT config FROM studio_notification_channels WHERE project_id=? ORDER BY channel')
      .all(projectId).map(row => ({ ...(JSON.parse(String(row.config)) as ChannelConfig), mode: 'draft_only' }));
  }

  saveChannel(projectId: string, input: Record<string, unknown>) {
    this.studio.project(projectId);
    const channel = channelOf(input.channel);
    const recipient = requiredText(input.recipient as string, '收件人或群名称', 160);
    if ((channel === 'gmail' && !/^[^\s@<>,]+@[^\s@<>,]+\.[^\s@<>,]+$/.test(recipient)) || /[\r\n]/.test(recipient)) {
      throw new StudioError('INVALID_INPUT', '请输入一个有效的收件邮箱或群名称。');
    }
    const record = { channel, recipient, enabled: input.enabled !== false };
    this.studio.store.db.prepare('INSERT INTO studio_notification_channels VALUES(?,?,?) ON CONFLICT(project_id,channel) DO UPDATE SET config=excluded.config')
      .run(projectId, channel, JSON.stringify(record));
    return { ...record, mode: 'draft_only' };
  }

  drafts(projectId: string) {
    this.studio.project(projectId);
    return this.studio.store.db.prepare('SELECT status,payload FROM studio_notification_drafts WHERE project_id=? ORDER BY rowid DESC LIMIT 30')
      .all(projectId).map(row => ({ ...(JSON.parse(String(row.payload)) as Draft), status: row.status, mode: 'draft_only' }));
  }

  createDraft(projectId: string, input: Record<string, unknown>) {
    const project = this.studio.project(projectId);
    const channel = channelOf(input.channel);
    const runId = requiredText(input.runId as string, '轮次 ID', 64);
    const version = intBetween(Number(input.version), '交付版本', 1, 1000);
    const account = this.channels(projectId).find(item => item.channel === channel && item.enabled);
    if (!account) throw new StudioError('NOTIFICATION_CHANNEL_REQUIRED', '请先配置并启用通知通道。');
    const deliverable = this.studio.store.deliverable(projectId, runId, { versionNo: version });
    if (!deliverable || deliverable.reviewStatus !== 'approved' || deliverable.checkMethod === 'self') {
      throw new StudioError('NOTIFICATION_APPROVAL_REQUIRED', '请先选择通过独立审查的交付版本。');
    }
    const revision = createHash('sha256').update(JSON.stringify([deliverable.id, channel, account.recipient, deliverable.summary])).digest('hex');
    const existing = this.drafts(projectId).find(item => item.revision === revision && item.status !== 'discarded');
    if (existing) return existing;
    const draft: Draft = {
      id: randomUUID(), projectId, runId, version, channel, recipient: account.recipient,
      subject: project.name + ' · v' + version,
      body: deliverable.summary,
      revision, status: 'pending', createdAt: new Date().toISOString(),
    };
    this.studio.store.db.prepare("INSERT INTO studio_notification_drafts VALUES(?,?,'pending',?,NULL)")
      .run(draft.id, projectId, JSON.stringify(draft));
    return { ...draft, mode: 'draft_only' };
  }

  decide(projectId: string, id: string, input: Record<string, unknown>) {
    const db = this.studio.store.db;
    const row = db.prepare('SELECT status,payload FROM studio_notification_drafts WHERE id=? AND project_id=?').get(id, projectId);
    if (!row) throw new StudioError('NOTIFICATION_DRAFT_NOT_FOUND', '找不到此通知草稿。');
    const draft = JSON.parse(String(row.payload)) as Draft;
    if (input.revision !== draft.revision || (input.action !== 'confirm' && input.action !== 'discard')) {
      throw new StudioError('INVALID_INPUT', '请核对当前草稿内容后重新确认。');
    }
    const status = input.action === 'confirm' ? 'confirmed' : 'discarded';
    if (row.status !== 'pending' && row.status !== status) throw new StudioError('INVALID_STATE', '此草稿已处理。');
    if (row.status === 'pending') {
      if (status === 'confirmed') {
        const config = this.channels(projectId).find(item => item.channel === draft.channel);
        if (!config?.enabled || config.recipient !== draft.recipient) throw new StudioError('NOTIFICATION_CHANNEL_CHANGED', '收件人或通道已改变，请重新生成草稿。');
      }
      db.prepare("UPDATE studio_notification_drafts SET status=?,decided_at=? WHERE id=? AND project_id=? AND status='pending'")
        .run(status, new Date().toISOString(), id, projectId);
    }
    return { ...draft, status, mode: 'draft_only', sent: false };
  }
}
