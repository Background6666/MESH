// Planned, not wired: rules for delivering each reminder once, even across a restart. Nothing here sends, stores or
// schedules anything, and no running code imports it. See MESH-PLANNED-INTEGRATIONS.md.
//
// Today src/team-tasks.ts derives reminders from team_run_events while a page polls, and src/notifications.ts keeps
// Gmail and WeCom drafts that are never sent. What is missing is a stored record per event, person and channel.
import type { TeamTasks } from './team-tasks.ts';

export const durableNotifications = {
  state: 'planned', enabled: false,
  reason: '规划中：还没有按事件、成员和通道保存的投递记录。Gmail 和企业微信通知仍是草稿，确认后不会发送。',
} as const;

// The reminders the team server already produces, read from its own return type so the two cannot drift apart.
export type TeamReminder = NonNullable<ReturnType<TeamTasks['overview']>['events'][number]['reminder']>;

// accepted:  the channel took the message. It does not mean anyone saw it.
// uncertain: MESH stopped while sending and cannot tell whether the message left, so a person decides.
// cancelled: no further attempt will be made. A request already in flight cannot be recalled.
export type DeliveryState = 'queued' | 'sending' | 'accepted' | 'seen' | 'uncertain' | 'failed' | 'cancelled';
export type Delivery = { key: string; state: DeliveryState; attempts: number; nextAt: number };
export type DeliveryEvent =
  // Save the new state before calling the channel, so a crash while sending leaves a trace.
  | { type: 'send' }
  | { type: 'accepted' }
  | { type: 'rejected'; retryable: boolean }
  // MESH restarted. repeatSafe: this channel merges repeats of the same key, so sending again cannot notify twice.
  | { type: 'restarted'; repeatSafe: boolean }
  // A person's answer for an uncertain delivery.
  | { type: 'decided'; resend: boolean }
  | { type: 'seen' }
  // The person can no longer see the project.
  | { type: 'access_lost' };

export const maxAttempts = 5;
const retryDelay = (attempts: number) => Math.min(3_600_000, 30_000 * 2 ** (attempts - 1));

// The deliveries to add for one person's page of team events. Replaying the same events adds nothing, because the key
// is made only from the event, the person and the channel.
export function newDeliveries(page: {
  project: string; recipient: string; channel: string; events: Array<{ id: number; reminder: TeamReminder | null }>;
}, stored: ReadonlySet<string>, now: number): Delivery[] {
  const seen = new Set(stored);
  const result: Delivery[] = [];
  for (const event of page.events) {
    if (event.reminder === null) continue;
    const key = [page.project, event.id, page.recipient, page.channel].join(':');
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ key, state: 'queued', attempts: 0, nextAt: now });
  }
  return result;
}

// Returns null when the event does not apply in this state; the stored record then stays as it is. That includes a
// channel answering late for a delivery that was already seen or cancelled.
export function stepDelivery(delivery: Delivery, event: DeliveryEvent, now: number): Delivery | null {
  const { state, attempts } = delivery;
  const move = (next: DeliveryState, nextAt = delivery.nextAt): Delivery => ({ ...delivery, state: next, nextAt });
  const retry = () => move('queued', now + retryDelay(attempts));
  switch (event.type) {
    case 'send':
      return state === 'queued' && now >= delivery.nextAt ? { ...move('sending'), attempts: attempts + 1 } : null;
    case 'accepted':
      return state === 'sending' ? move('accepted') : null;
    case 'rejected':
      if (state !== 'sending') return null;
      return event.retryable && attempts < maxAttempts ? retry() : move('failed');
    case 'restarted':
      if (state !== 'sending') return null;
      return event.repeatSafe && attempts < maxAttempts ? retry() : move('uncertain');
    case 'decided':
      if (state !== 'uncertain') return null;
      return event.resend ? move('queued', now) : move('cancelled');
    case 'seen':
      return ['queued', 'sending', 'accepted', 'uncertain'].includes(state) ? move('seen') : null;
    case 'access_lost':
      return ['queued', 'sending', 'uncertain'].includes(state) ? move('cancelled') : null;
  }
}

// src/notifications.ts records a confirmation while stating that nothing is sent. That is not consent to send it later,
// so a draft counts only if it was confirmed after sending was switched on for its channel.
export function confirmedForSending(draft: { status: string; decidedAt: string | null }, sendingSince: number | null): boolean {
  return sendingSince !== null && draft.status === 'confirmed' && draft.decidedAt !== null
    && Date.parse(draft.decidedAt) >= sendingSince;
}
