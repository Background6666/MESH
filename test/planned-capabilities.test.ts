import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { acpLoadsSessions, sessionConnectors, sessionRoute } from '../src/planned-connectors.ts';
import { confirmedForSending, durableNotifications, maxAttempts, newDeliveries, stepDelivery } from '../src/planned-notifications.ts';
import { chooseRoute, directTransport, phoneVoice, receiveMessage, stepSpeech, voiceInput } from '../src/planned-phone.ts';
import { drainMs, healthMs, runsToResume, selfUpdate, stageProblems, stepUpdate, updateProgress } from '../src/planned-self-update.ts';
import type { Delivery } from '../src/planned-notifications.ts';
import type { UpdatePhase, UpdateRecord } from '../src/planned-self-update.ts';

test('planned capabilities are disabled, explained and not imported by running code', () => {
  for (const capability of [durableNotifications, selfUpdate, phoneVoice, directTransport, sessionConnectors]) {
    assert.equal(capability.state, 'planned');
    assert.equal(capability.enabled, false);
    assert.ok(capability.reason);
  }
  const src = new URL('../src/', import.meta.url);
  for (const file of readdirSync(src).filter(name => name.endsWith('.ts') && !name.startsWith('planned-'))) {
    assert.doesNotMatch(readFileSync(new URL(file, src), 'utf8'), /planned-(?:notifications|self-update|phone|connectors)\.ts/, file);
  }
});

// ----- Durable notifications -----
const queued: Delivery = { key: 'p:1:u:apns', state: 'queued', attempts: 0, nextAt: 0 };
const sending: Delivery = { ...queued, state: 'sending', attempts: 1 };

test('notifications: replaying team events never queues the same reminder twice', () => {
  const page = {
    project: 'p', recipient: 'u', channel: 'apns',
    events: [{ id: 1, reminder: 'completed' as const }, { id: 2, reminder: null }],
  };
  const first = newDeliveries(page, new Set(), 50);
  assert.deepEqual(first, [{ key: 'p:1:u:apns', state: 'queued', attempts: 0, nextAt: 50 }]);
  const stored = new Set(first.map(delivery => delivery.key));
  assert.deepEqual(newDeliveries(page, stored, 60), []);
  assert.equal(newDeliveries({ ...page, events: [page.events[0], page.events[0]] }, new Set(), 60).length, 1);
  assert.equal(newDeliveries({ ...page, channel: 'gmail' }, stored, 60).length, 1);
  assert.equal(newDeliveries({ ...page, recipient: 'v' }, stored, 60).length, 1);
});

test('notifications: a refused delivery is retried a limited number of times and never early', () => {
  let delivery = queued;
  let now = 0;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    delivery = stepDelivery(delivery, { type: 'send' }, now)!;
    assert.equal(delivery.state, 'sending');
    delivery = stepDelivery(delivery, { type: 'rejected', retryable: true }, now)!;
    if (attempt === maxAttempts) break;
    assert.equal(delivery.state, 'queued');
    assert.equal(stepDelivery(delivery, { type: 'send' }, now), null);
    now = delivery.nextAt;
  }
  assert.equal(delivery.state, 'failed');
  assert.equal(stepDelivery(sending, { type: 'rejected', retryable: false }, 0)!.state, 'failed');
});

test('notifications: a send cut off by a restart is repeated only where a repeat is harmless', () => {
  assert.equal(stepDelivery(sending, { type: 'restarted', repeatSafe: true }, 0)!.state, 'queued');
  assert.equal(stepDelivery({ ...sending, attempts: maxAttempts }, { type: 'restarted', repeatSafe: true }, 0)!.state, 'uncertain');
  const uncertain = stepDelivery(sending, { type: 'restarted', repeatSafe: false }, 0)!;
  assert.equal(uncertain.state, 'uncertain');
  assert.equal(stepDelivery(uncertain, { type: 'send' }, 1), null);
  assert.equal(stepDelivery(uncertain, { type: 'decided', resend: true }, 1)!.state, 'queued');
  assert.equal(stepDelivery(uncertain, { type: 'decided', resend: false }, 1)!.state, 'cancelled');
});

test('notifications: accepted is not seen, and a late answer cannot revive a settled delivery', () => {
  const accepted = stepDelivery(sending, { type: 'accepted' }, 0)!;
  assert.equal(accepted.state, 'accepted');
  assert.equal(stepDelivery(accepted, { type: 'seen' }, 0)!.state, 'seen');
  const settled = [stepDelivery(sending, { type: 'access_lost' }, 0)!, stepDelivery(queued, { type: 'seen' }, 0)!];
  assert.deepEqual(settled.map(delivery => delivery.state), ['cancelled', 'seen']);
  for (const delivery of settled) {
    assert.equal(stepDelivery(delivery, { type: 'send' }, 0), null);
    assert.equal(stepDelivery(delivery, { type: 'accepted' }, 0), null);
    assert.equal(stepDelivery(delivery, { type: 'rejected', retryable: true }, 0), null);
  }
});

test('notifications: a draft confirmed on the promise that nothing is sent is never sent later', () => {
  const sendingSince = Date.parse('2026-06-01T00:00:00.000Z');
  const after = { status: 'confirmed', decidedAt: '2026-06-01T00:00:01.000Z' };
  assert.equal(confirmedForSending(after, sendingSince), true);
  assert.equal(confirmedForSending({ ...after, decidedAt: '2026-05-31T23:59:59.000Z' }, sendingSince), false);
  assert.equal(confirmedForSending({ ...after, decidedAt: 'not a date' }, sendingSince), false);
  assert.equal(confirmedForSending({ ...after, decidedAt: null }, sendingSince), false);
  assert.equal(confirmedForSending({ ...after, status: 'discarded' }, sendingSince), false);
  assert.equal(confirmedForSending(after, null), false);
});

// ----- Self-update -----
const staged: UpdateRecord = { phase: 'staged', from: '1.8.0', to: '1.9.0', deadline: 0, paused: [] };
const at = (phase: UpdatePhase): UpdateRecord => ({ ...staged, phase, deadline: 1000, paused: ['run-1'] });
const healthy = { version: true, database: true, entry: true, checkpoints: true };

test('update: a build is staged only with a passing full gate report for its exact contents', () => {
  const gate = { full: true, exitCode: 0, fingerprint: 'abc' };
  assert.deepEqual(stageProblems({ fingerprint: 'abc', gate }), []);
  for (const bad of [null, { ...gate, full: false }, { ...gate, exitCode: 1 }, { ...gate, fingerprint: 'old' }]) {
    assert.equal(stageProblems({ fingerprint: 'abc', gate: bad }).length, 1);
  }
  assert.equal(stageProblems({ fingerprint: '', gate: { ...gate, fingerprint: '' } }).length, 1);
});

test('update: running work is paused at the deadline and resumed once the new version is healthy', () => {
  const work = { type: 'work' as const, running: ['run-1'], unsettled: 0 };
  let record = stepUpdate(staged, { type: 'begin', now: 0 })!;
  record = stepUpdate(record, { ...work, now: drainMs - 1 })!;
  assert.equal(record.phase, 'draining');
  record = stepUpdate(record, { ...work, now: drainMs })!;
  assert.equal(record.phase, 'checkpointing');
  record = stepUpdate(record, { type: 'saved' })!;
  assert.equal(record.phase, 'switching');
  record = stepUpdate(record, { type: 'switched', now: drainMs })!;
  assert.equal(record.phase, 'verifying');
  assert.deepEqual(runsToResume(record), []);
  record = stepUpdate(record, { type: 'health', report: healthy, now: drainMs + 1 })!;
  assert.equal(record.phase, 'done');
  assert.deepEqual(runsToResume(record), ['run-1']);
});

test('update: an external operation with an unknown outcome prevents the switch', () => {
  const work = { type: 'work' as const, running: [], unsettled: 1 };
  assert.equal(stepUpdate(at('draining'), { ...work, now: 999 })!.phase, 'draining');
  assert.equal(stepUpdate(at('draining'), { ...work, now: 1000 })!.phase, 'cancelled');
});

test('update: a failing or silent version is rolled back, and a failed rollback waits for an operator', () => {
  const verifying = at('verifying');
  assert.equal(stepUpdate(verifying, { type: 'health', report: { version: true }, now: 999 })!.phase, 'verifying');
  assert.equal(stepUpdate(verifying, { type: 'health', report: { version: true }, now: 1000 })!.phase, 'rolling_back');
  const rollingBack = stepUpdate(verifying, { type: 'health', report: { ...healthy, database: false }, now: 500 })!;
  assert.equal(rollingBack.phase, 'rolling_back');
  const rolledBack = stepUpdate(rollingBack, { type: 'health', report: healthy, now: 600 })!;
  assert.equal(rolledBack.phase, 'rolled_back');
  assert.deepEqual(runsToResume(rolledBack), ['run-1']);
  const stuck = stepUpdate(rollingBack, { type: 'health', report: {}, now: 500 + healthMs })!;
  assert.equal(stuck.phase, 'operator_required');
  assert.deepEqual(runsToResume(stuck), []);
});

test('update: cancelling is possible only before the version is switched', () => {
  for (const phase of ['staged', 'draining', 'checkpointing'] as const) {
    assert.equal(stepUpdate(at(phase), { type: 'cancel' })!.phase, 'cancelled', phase);
  }
  for (const phase of ['switching', 'verifying', 'rolling_back', 'done'] as const) {
    assert.equal(stepUpdate(at(phase), { type: 'cancel' }), null, phase);
  }
});

test('update: every unfinished phase is resolved after the launcher restarts', () => {
  // Phase, then the next phase when the old version is active and when the new one is.
  const cases: Array<[UpdatePhase, UpdatePhase | null, UpdatePhase | null]> = [
    ['staged', 'cancelled', 'operator_required'],
    ['draining', 'cancelled', 'operator_required'],
    ['checkpointing', 'cancelled', 'operator_required'],
    ['switching', 'cancelled', 'verifying'],
    ['verifying', 'rolling_back', 'rolling_back'],
    ['rolling_back', 'rolling_back', 'rolling_back'],
    ['done', null, null],
  ];
  for (const [phase, onOld, onNew] of cases) {
    const after = (active: string) => stepUpdate(at(phase), { type: 'restarted', active, now: 0 })?.phase ?? null;
    assert.equal(after('1.8.0'), onOld, phase + ' on the old version');
    assert.equal(after('1.9.0'), onNew, phase + ' on the new version');
    assert.equal(after('1.7.0'), onOld ? 'operator_required' : null, phase + ' on some other version');
  }
});

test('update: progress counts steps and only on the normal path', () => {
  assert.deepEqual(updateProgress('staged'), { step: 1, of: 6 });
  assert.deepEqual(updateProgress('done'), { step: 6, of: 6 });
  assert.equal(updateProgress('rolling_back'), null);
});

// ----- Phone -----
test('voice: speech stays on the phone or falls back to typing', () => {
  assert.deepEqual(voiceInput({ permitted: true, onDevice: true }), { mode: 'on_device' });
  assert.equal(voiceInput({ permitted: true, onDevice: false }).mode, 'text');
  assert.equal(voiceInput({ permitted: false, onDevice: true }).mode, 'text');
});

test('voice: only text a person confirmed can be submitted', () => {
  const listening = { state: 'listening' as const, text: '' };
  assert.equal(stepSpeech(listening, { type: 'confirmed' }), null);
  const review = stepSpeech(listening, { type: 'finished', text: '修复登录' })!;
  assert.equal(review.state, 'review');
  const confirmed = stepSpeech(review, { type: 'confirmed' })!;
  assert.deepEqual(confirmed, { state: 'confirmed', text: '修复登录' });
  assert.equal(stepSpeech(confirmed, { type: 'heard', text: '删除项目' }), null);
  assert.equal(stepSpeech(confirmed, { type: 'edited', text: '修复登录页' })!.state, 'review');
  assert.equal(stepSpeech({ state: 'review', text: ' ' }, { type: 'confirmed' }), null);
});

test('transport: a path is used only once it proves the paired identity, and the relay is the fallback', () => {
  const pairing = { peer: 'key-a', revoked: false };
  const good = { up: true, encrypted: true, peer: 'key-a' };
  const down = { up: false, encrypted: false, peer: null };
  const route = (direct: typeof good | typeof down, relay: typeof good | typeof down) => chooseRoute(pairing, { direct, relay });
  assert.deepEqual(route(good, good), { via: 'direct', state: 'connected', rejected: [] });
  assert.deepEqual(chooseRoute(pairing, { direct: { ...good, peer: null }, relay: good }), { via: 'relay', state: 'connected', rejected: ['direct'] });
  assert.deepEqual(route(down, good), { via: 'relay', state: 'connected', rejected: [] });
  assert.deepEqual(route({ ...good, peer: 'key-b' }, good), { via: 'relay', state: 'connected', rejected: ['direct'] });
  assert.deepEqual(route(down, { ...good, encrypted: false }), { via: null, state: 'offline', rejected: ['relay'] });
  assert.deepEqual(route(down, down), { via: null, state: 'offline', rejected: [] });
  assert.deepEqual(chooseRoute({ ...pairing, revoked: true }, { direct: good, relay: good }), { via: null, state: 'revoked', rejected: [] });
});

test('transport: a message that arrives on both paths is applied once, and a gap is noticed', () => {
  assert.equal(receiveMessage(4, 5), 'apply');
  assert.equal(receiveMessage(5, 5), 'duplicate');
  assert.equal(receiveMessage(5, 7), 'gap');
});

// ----- Connectors -----
const agent = { name: 'Codex', refusal: null, invocable: true };

test('connectors: a chat open in another app is never attachable', () => {
  assert.equal(sessionRoute(agent, 'open_chat', true).route, 'none');
});

test('connectors: a new conversation is a MESH session, or a discussion connector when MESH cannot start the AI', () => {
  assert.deepEqual(sessionRoute(agent, 'start'), { route: 'mesh_session' });
  assert.equal(sessionRoute({ ...agent, invocable: false }, 'start').route, 'none');
  assert.deepEqual(sessionRoute({ ...agent, invocable: false }, 'start', false, true), { route: 'discussion' });
  assert.deepEqual(sessionRoute({ ...agent, refusal: '不能使用。' }, 'start'), { route: 'none', reason: '不能使用。' });
});

test('connectors: a provider session is resumed only if the provider says it can be', () => {
  assert.equal(sessionRoute(agent, 'resume').route, 'none');
  assert.deepEqual(sessionRoute(agent, 'resume', acpLoadsSessions({ agentCapabilities: { loadSession: true } })), { route: 'provider_session' });
  for (const answer of [undefined, null, {}, { agentCapabilities: { loadSession: 'true' } }]) assert.equal(acpLoadsSessions(answer), false);
});
