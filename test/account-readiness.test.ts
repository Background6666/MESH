import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { accountReadiness } from '../src/account-readiness.ts';
import type { AccountReadiness, AccountReadinessOptions } from '../src/account-readiness.ts';
import type { Account } from '../src/accounts.ts';
import { Studio } from '../src/studio.ts';
import { StudioError, externalProviders } from '../src/types.ts';
import type { Provider } from '../src/types.ts';
import { Workflow } from '../src/workflow.ts';

const email = 'private@example.invalid';
const pool = (provider: Provider) => provider + ':' + createHash('sha256').update(email).digest('hex').slice(0, 24);
const sensitive = 'DO_NOT_RETURN';
const fields = ['accountId','detail','latestProviderSuccess','latestSuccess','login','native','provider','sessionCount','sessionScope'];
function safe(value: AccountReadiness) {
  assert.deepEqual(Object.keys(value).sort(), fields);
  assert.doesNotMatch(JSON.stringify(value), /DO_NOT_RETURN|example\.invalid|@|auth\.json|session_meta|\.jsonl/);
}

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'mesh-readiness-'));
  const homes: string[] = [];
  const studio = new Studio(':memory:', {}, { root, services: { codexLocalHomes: () => homes } });
  t.after(() => { studio.close(); rmSync(root, { recursive: true, force: true }); });
  const db = studio.store.db;
  const add = (provider: Provider, patch: Partial<Account> = {}, credential: string | null = null) => {
    const a: Account = {
      id: randomUUID(), alias: sensitive, ownerName: sensitive, providerId: provider, maskedEmail: 'p***@example.invalid',
      status: 'connected', billingType: provider.endsWith('-api') ? 'payg' : 'subscription', googleAvatarUrl: null,
      quotaPoolId: pool(provider), models: [{ id: 'fixture', name: sensitive }], unavailableModels: [], authNote: sensitive, ...patch,
    };
    db.prepare('INSERT INTO account_connections(id,details,credential) VALUES (?,?,?)').run(a.id, JSON.stringify(a), credential);
    return a;
  };
  const changes = () => db.prepare('SELECT total_changes() n').get()?.n;
  return { studio, root, homes, db, add, changes };
}

function auth(dir: string, address = email, subject = 'fixture-user', id = 'fixture-account') {
  mkdirSync(dir, { recursive: true });
  const data = Buffer.from(JSON.stringify({ sub: subject, email: address })).toString('base64url');
  writeFileSync(join(dir, 'auth.json'), JSON.stringify({ tokens: {
    account_id: id, id_token: 'fixture.' + data + '.fixture', access_token: sensitive,
  } }));
}

test('passive checks never invoke discovery, login, native listings or the harness', async t => {
  const { studio, add, changes } = fixture(t);
  let probes = 0;
  const forbidden = async () => { probes++; throw Error(sensitive); };
  const options = { status: forbidden, sessions: forbidden, harness: forbidden };
  for (const provider of [...externalProviders, 'ollama'] as const) {
    const a = add(provider);
    const before = changes();
    const result = await accountReadiness(studio, a.id, options);
    safe(result);
    assert.equal(result.provider, provider);
    assert.equal(result.login, provider.endsWith('-api') ? 'missing' : 'configured');
    assert.equal(result.native, ['codex','claude-code','antigravity'].includes(provider));
    assert.equal(result.sessionCount, null);
    assert.equal(changes(), before);
  }
  const mock = await accountReadiness(studio, 'builtin-mock', { ...options, probe: true });
  assert.equal(mock.login, 'unknown');
  assert.equal(mock.latestSuccess, null);
  for (const status of ['disconnected','reauth_needed'] as const) {
    const a = add('claude-code', { status });
    const result = await accountReadiness(studio, a.id, { ...options, probe: true });
    assert.equal(result.login, 'missing');
    assert.equal(result.sessionCount, null);
  }
  assert.equal(probes, 0);
  await assert.rejects(accountReadiness(studio, 'absent'), { code: 'ACCOUNT_NOT_FOUND' });
});

test('only a confirmed selected Codex profile sees same-user, same-account sessions, deduplicated', async t => {
  const { studio, add, root, homes, changes } = fixture(t);
  const a = add('codex');
  const selected = join(root, 'accounts', a.id, 'codex');
  homes.push(join(root, 'same'), join(root, 'other-user'), join(root, 'other-account'));
  auth(selected);
  auth(homes[0]);
  auth(homes[1], email, 'another-user');
  auth(homes[2], email, 'fixture-user', 'another-account');
  for (const [n, home] of [selected, ...homes].entries()) {
    mkdirSync(join(home, 'sessions'));
    for (const key of ['session-shared', 'session-' + n]) {
      writeFileSync(join(home, 'sessions', key + '.jsonl'), JSON.stringify({
        type: 'session_meta', payload: { id: key, title: sensitive, cwd: root },
      }));
    }
  }
  const before = changes();
  const file = join(selected, 'auth.json');
  const contents = readFileSync(file, 'utf8');
  const args: unknown[] = [];
  const result = await accountReadiness(studio, a.id, { probe: true, status: async (...request) => {
    args.push(request);
    return 'Logged in using ChatGPT\n';
  } });
  assert.deepEqual(args, [['codex', ['login','status','-c','cli_auth_credentials_store="file"'], selected]]);
  assert.equal(result.login, 'verified');
  assert.equal(result.sessionCount, 3);
  assert.equal(result.sessionScope, 'account');
  assert.equal(result.latestSuccess, null);
  assert.equal(changes(), before);
  assert.equal(readFileSync(file, 'utf8'), contents);
  safe(result);
});

test('missing, corrupt, switched and signed-out Codex profiles never fall through to local history', async t => {
  const { studio, add, root, homes } = fixture(t);
  const a = add('codex');
  const selected = join(root, 'accounts', a.id, 'codex');
  homes.push(join(root, 'other'));
  auth(homes[0]);
  let scans = 0;
  const check = async (expected: string, output = 'Logged in using ChatGPT') => {
    const result = await accountReadiness(studio, a.id, { probe: true, status: async () => output,
      sessions: async () => { scans++; return []; } });
    safe(result);
    assert.equal(result.login, expected);
    assert.equal(result.sessionCount, null);
  };
  await check('missing');
  mkdirSync(selected, { recursive: true });
  writeFileSync(join(selected, 'auth.json'), '{' + sensitive);
  await check('unknown');
  auth(selected, 'person2@example.invalid'); // same mask, different identity
  await check('mismatch');
  auth(selected);
  await check('missing', 'Not logged in using ChatGPT');
  await check('mismatch', 'Logged in using an API key');
  await check('unknown', sensitive);
  assert.equal(scans, 0);
});

test('shared clients distinguish a changed login, weak identity, no login, and confirmed login', async t => {
  const { studio, add } = fixture(t);
  const claude = add('claude-code');
  const unpinned = add('claude-code', { quotaPoolId: 'claude-code:windows-user' });
  let scans = 0;
  const check = async (a: Account, output: string, expected: string, count: number | null) => {
    const commands: string[][] = [];
    const result = await accountReadiness(studio, a.id, { probe: true,
      status: async (_, args) => { commands.push(args); return output; },
      sessions: async () => { scans++; return []; } });
    assert.deepEqual(commands, [a.providerId === 'claude-code' ? ['auth','status','--json']
      : a.providerId === 'antigravity' ? ['usage','--json'] : ['whoami']]);
    assert.equal(result.login, expected);
    assert.equal(result.sessionCount, count);
    assert.equal(result.sessionScope, count === null ? null : 'shared');
    safe(result);
  };
  const signedIn = JSON.stringify({ loggedIn: true, email });
  await check(claude, signedIn, 'verified', 0);
  await check(claude, '{"loggedIn":false}', 'missing', null);
  await check(claude, '{"loggedIn":true,"email":"person2@example.invalid"}', 'mismatch', null);
  await check(unpinned, signedIn, 'configured', 0);
  await check(unpinned, '{"loggedIn":true,"email":"other@example.invalid"}', 'mismatch', null);
  const agy = add('antigravity');
  const usage = (mail?: string) => JSON.stringify({ command: { data: { email: mail, groups: [{ buckets: [{ remaining_fraction: 0 }] }] } } });
  await check(agy, usage(), 'configured', 0);
  await check(agy, usage('other@example.invalid'), 'mismatch', null);
  await check(agy, '{}', 'unknown', null);
  const grok = add('grok-build');
  await check(grok, 'Not logged in', 'missing', null);
  await check(grok, JSON.stringify({ loggedIn: false, email }), 'missing', null);
  await check(grok, JSON.stringify({ error: sensitive, email }), 'unknown', null);
  await check(grok, 'user: ' + email, 'verified', null);
  await check(grok, 'user: other@example.invalid', 'mismatch', null);
  await check(grok, 'Unsupported command', 'unknown', null);
  assert.equal(scans, 3);
});

test('disconnect while checking or listing never returns a stale login or session count', async t => {
  const { studio, add } = fixture(t);
  for (const phase of ['status', 'sessions']) {
    const a = add('claude-code');
    let scans = 0;
    const result = await accountReadiness(studio, a.id, { probe: true,
      status: async () => {
        if (phase === 'status') studio.accounts.disconnect(a.id);
        return JSON.stringify({ loggedIn: true, email });
      },
      sessions: async () => {
        scans++;
        studio.accounts.disconnect(a.id);
        return [];
      },
    });
    assert.equal(result.login, 'missing');
    assert.equal(result.sessionCount, null);
    assert.equal(scans, phase === 'status' ? 0 : 1);
    safe(result);
  }
});

test('a Codex profile switch during a session scan discards the old account count', async t => {
  const { studio, root, add } = fixture(t);
  const a = add('codex');
  const dir = join(root, 'accounts', a.id, 'codex');
  auth(dir);
  const result = await accountReadiness(studio, a.id, { probe: true,
    status: async () => 'Logged in using ChatGPT',
    sessions: async () => {
      auth(dir, 'person2@example.invalid');
      return [];
    },
  });
  assert.equal(result.login, 'mismatch');
  assert.equal(result.sessionCount, null);
  assert.equal(result.sessionScope, null);
  safe(result);
});

test('session counts are capped like the picker, with no titles, ids or paths returned', async t => {
  const { studio, add } = fixture(t);
  const a = add('claude-code');
  const result = await accountReadiness(studio, a.id, { probe: true,
    status: async () => JSON.stringify({ loggedIn: true, email }),
    sessions: async () => Array.from({ length: 110 }, (_, i) => ({
      provider: 'claude-code' as const, accountId: a.id, sessionId: sensitive + i, title: sensitive,
      cwd: sensitive, updatedAt: new Date().toISOString(),
    })),
  });
  assert.equal(result.sessionCount, 100);
  assert.equal(result.sessionScope, 'shared');
  safe(result);
});

test('session errors preserve the login classification and status diagnostics stay private', async t => {
  const { studio, add } = fixture(t);
  const a = add('claude-code');
  const options: AccountReadinessOptions = { probe: true, sessions: async () => { throw Error(sensitive); },
    status: async () => JSON.stringify({ loggedIn: true, email }) };
  const result = await accountReadiness(studio, a.id, options);
  assert.equal(result.sessionCount, null);
  assert.equal(result.login, 'verified');
  safe(result);
  for (const code of ['MODEL_AUTH','MODEL_OFFLINE','MODEL_TIMEOUT']) {
    const failure = await accountReadiness(studio, a.id, { ...options, status: async () => {
      throw new StudioError(code, email + sensitive, { detail: sensitive });
    } });
    assert.equal(failure.login, code === 'MODEL_AUTH' ? 'missing' : 'unknown');
    safe(failure);
  }
});

test('API readiness checks storage only and Harness preflight never certifies inference', async t => {
  const { studio, add } = fixture(t);
  let reads = 0;
  studio.accounts.execution = async () => { reads++; throw Error(sensitive); };
  const status = async () => { reads++; throw Error(sensitive); };
  for (const provider of externalProviders.filter(id => id.endsWith('-api'))) {
    const a = add(provider, {}, sensitive);
    const result = await accountReadiness(studio, a.id, { probe: true, status });
    assert.equal(result.login, 'configured');
    assert.equal(result.native, false);
    assert.equal(result.sessionCount, null);
    safe(result);
  }
  for (const provider of ['deepseek-harness','minimax-code'] as const) {
    const a = add(provider);
    for (const state of ['ready','not_signed_in','needs_probe','sandbox','unavailable'] as const) {
      const result = await accountReadiness(studio, a.id, { probe: true, status,
        harness: async () => ({ state, level: 'refused', reason: sensitive }) });
      assert.equal(result.login, state === 'ready' || state === 'needs_probe' ? 'configured'
        : state === 'not_signed_in' ? 'missing' : 'unknown');
      assert.equal(result.native, false);
      safe(result);
    }
  }
  assert.equal(reads, 0);
});

test('a later success on the same provider or a new member binding cannot prove work for this account', async t => {
  const { studio, add, db } = fixture(t);
  const a = add('openai-api', {}, sensitive);
  const other = add('openai-api', {}, sensitive);
  const model = studio.saveExternal('openai-api', 'fixture', 'fixture');
  const p = studio.createProject({ name: 'fixture', goal: 'fixture', general: { name: 'owner', modelId: model.id } });
  const member = studio.members(p.id)[0];
  const call = (id: string, day: number, status: string) => {
    const callId = studio.store.startCall(member, model);
    db.prepare('UPDATE calls SET status=?,finished_at=? WHERE id=?').run(status, '2026-01-0' + day + 'T00:00:00.000Z', callId);
    if (id) db.prepare('INSERT INTO account_payg_calls VALUES (?,?,?,?,?)').run(callId, 'run', id, 2, 1);
  };
  call(a.id, 1, 'SUCCEEDED');
  call(other.id, 2, 'SUCCEEDED');
  call(a.id, 3, 'FAILED');
  call('', 4, 'SUCCEEDED');
  studio.accounts.bind(member.id, { accountId: a.id, providerId: a.providerId, modelId: 'fixture', effort: 'default' }, null);
  const result = await accountReadiness(studio, a.id);
  assert.equal(result.latestSuccess, '2026-01-01T00:00:00.000Z');
  assert.equal(result.latestProviderSuccess, '2026-01-04T00:00:00.000Z');
  assert.equal((await accountReadiness(studio, other.id)).latestSuccess, '2026-01-02T00:00:00.000Z');
  assert.equal((await accountReadiness(studio, add('openai-api').id)).latestSuccess, null);
  safe(result);
});

test('only a workflow call after the native account link establishes account history', async t => {
  const { studio, add, db, root } = fixture(t);
  const a = add('claude-code');
  const model = studio.saveExternal('claude-code', 'fixture', 'fixture');
  const p = studio.createProject({ name: 'fixture', goal: 'fixture', general: { name: 'owner', modelId: model.id } });
  const member = studio.members(p.id)[0];
  studio.accounts.bind(member.id, { accountId: a.id, providerId: a.providerId, modelId: 'fixture', effort: 'default' }, null);
  const workflow = new Workflow(studio);
  workflow.linkNativeSession(p.id, member.id, { accountId: a.id, provider: 'claude-code', title: sensitive,
    sessionId: 'fixture-session', cwd: root, updatedAt: new Date().toISOString() });
  const callId = studio.store.startCall(member, model);
  const now = new Date().toISOString();
  db.prepare("UPDATE calls SET status='SUCCEEDED', finished_at=? WHERE id=?").run(now, callId);
  assert.equal((await accountReadiness(studio, a.id)).latestSuccess, null);
  db.prepare("INSERT INTO studio_runs(id,project_id,prompt,state,started) VALUES ('run',?,'fixture','COMPLETED',?)").run(p.id, now);
  db.prepare(`INSERT INTO studio_tasks(id,project_id,run_id,task_code,task_key,to_member_id,label,status,created_at,updated_at)
    VALUES ('task',?,'run','T1','direct',?,'fixture','COMPLETED',?,?)`).run(p.id, member.id, now, now);
  db.prepare("INSERT INTO studio_task_calls VALUES (?,'task',0)").run(callId);
  assert.equal((await accountReadiness(studio, a.id)).latestSuccess, now);
  db.prepare("UPDATE studio_member_native_sessions SET linked_at='9999-01-01T00:00:00.000Z'").run();
  assert.equal((await accountReadiness(studio, a.id)).latestSuccess, null);
});
