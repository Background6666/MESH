import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { AgentChecks, localAgentGate } from '../src/agent-check.ts';
import type { AgentCheckDeps } from '../src/agent-check.ts';
import { diagnoseClaudeRuntime } from '../src/agent-diagnostics.ts';
import { agentSandboxDistro } from '../src/agent-sandbox-config.ts';

const host = {
  locate: async () => 'C:/fixture/claude.exe',
  version: async () => '2.1.334 (Claude Code)',
  hash: async () => 'a'.repeat(64),
};

test('普通检测、缓存、列表和调用拒绝只报告未实测，不推断隔离运行时缺失', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    let calls = 0;
    const checks = new AgentChecks(db, { ...host, sandbox: async () => { calls++; return null; } });
    const first = await checks.check('claude-code');
    const cached = await checks.check('claude-code', { probe: true });
    assert.equal(cached.cached, true);
    const disabled = await checks.check('claude-code', { probe: false, spendQuota: true, force: true });
    for (const check of [first, cached, disabled, ...checks.list(['claude-code'])]) {
      assert.equal(check.level, 'refused');
      assert.equal(check.basis, 'none');
      assert.match(check.reasons[0], /未实测/);
      assert.match(check.isolation.reason ?? '', /未实测/);
      assert.doesNotMatch(JSON.stringify(check), /没有已配置|没有经验证的隔离|本机没有/);
      assert.equal(check.probes.length, 7);
      assert.ok(check.probes.every(p => p.outcome === 'unverified'));
    }
    await assert.rejects(localAgentGate(checks)('claude-code', 'execute'), /未实测/);
    assert.equal(calls, 0);
    const attempted = await checks.check('claude-code', { spendQuota: true });
    assert.equal(calls, 1);
    assert.equal(attempted.cached, true);
    assert.match(attempted.isolation.reason ?? '', /没有已配置并经验证的隔离运行时/);
    assert.match((await checks.check('claude-code')).reasons[0], /未实测/);
    assert.equal(checks.probeEvidence('claude-code'), null);
  } finally { db.close(); }
});

test('已有失败实测仍约束普通检测且不会再次运行', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    let probes = 0;
    const sandbox: AgentCheckDeps['sandbox'] = async () => ({
      info: { driver: 'fake', version: '1', image: null, agent: { platform: 'linux', version: '2.1.334', hash: 'fake' } },
      async run() { probes++; return { completed: false, controlOk: false, error: 'timeout' }; },
    });
    const checks = new AgentChecks(db, { ...host, sandbox });
    const failed = await checks.check('claude-code', { spendQuota: true });
    const cached = await checks.check('claude-code', { force: true });
    assert.equal(cached.id, failed.id);
    assert.equal(cached.basis, 'probe');
    assert.equal(cached.level, 'refused');
    assert.deepEqual(cached.reasons, failed.reasons);
    assert.equal(probes, 1);
  } finally { db.close(); }
});

const secret = 'PRIVATE_FIXTURE';
const runnerHash = 'f'.repeat(64);
const build = { path: '/fake/' + secret, rootOwned: true, platform: 'linux', sha256: 'c'.repeat(64), version: 'Claude Code 2.1.334' };
const agents = { 'claude-code': build };
const valid = { ok: true, fingerprint: 'd'.repeat(64), runner: runnerHash, agents, signedInBy: { 'claude-code': true } };

function fixture(report: Record<string, unknown> = valid) {
  const jobs: unknown[] = [];
  const distros: string[] = [];
  const deps = {
    ...host, platform: 'win32' as const, env: {},
    transport(distro: string) {
      distros.push(distro);
      return { runnerHash, async call(job: Record<string, unknown>) {
        jobs.push(job);
        return report;
      } };
    },
  };
  return { jobs, distros, deps };
}

test('关闭、配置错误和不支持的平台不启动预检或查找客户端', async () => {
  const { deps, distros } = fixture();
  let located = 0;
  for (const [platform, value, expected] of [
    ['win32', 'off', 'disabled'], ['win32', '', 'disabled'], ['linux', undefined, 'unsupported'],
    ['win32', 'wsl:bad/' + secret, 'invalid_config'],
  ] as const) {
    const env = { MESH_AGENT_SANDBOX: value };
    assert.equal(agentSandboxDistro(env, platform), null);
    const result = await diagnoseClaudeRuntime({ ...deps, env, platform, locate: async () => { located++; return null; } });
    assert.equal(result.state, expected);
    assert.ok(!JSON.stringify(result).includes(secret));
  }
  assert.deepEqual(distros, []);
  assert.equal(located, 0);
});

test('预检只请求 preflight，区分运行器、加固、安装、权限、登录及异常回报', async () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ['runner_mismatch', { runner: secret }],
    ['hardening_failed', { ok: false, reasons: [secret] }],
    ['invalid_preflight', { fingerprint: secret }],
    ['invalid_preflight', { agents: null }],
    ['not_installed', { agents: {} }],
    ['unsafe_build', { agents: { 'claude-code': { ...build, rootOwned: false } } }],
    ['invalid_preflight', { agents: { 'claude-code': { ...build, sha256: null } } }],
    ['not_signed_in', { signedInBy: { 'claude-code': false, codex: true }, signedIn: true }],
    ['login_unknown', { signedInBy: { codex: true } }],
    ['not_signed_in', { signedInBy: undefined, signedIn: false }],
    ['version_unknown', { agents: { 'claude-code': { ...build, version: secret } } }],
  ];
  let located = 0;
  for (const [state, change] of cases) {
    const { deps, jobs } = fixture({ ...valid, ...change });
    const result = await diagnoseClaudeRuntime({ ...deps, locate: async () => { located++; return null; } });
    assert.equal(result.state, state);
    assert.deepEqual(Object.keys(result).sort(), ['action', 'detail', 'state']);
    assert.ok(result.detail && result.action && !JSON.stringify(result).includes(secret));
    assert.deepEqual(jobs, [{ action: 'preflight' }]);
  }
  assert.equal(located, 0);
});

test('宿主缺失、版本未知和不同分别报告，异常与原始输出均不外泄', async () => {
  const { deps } = fixture();
  const fail = () => { throw new Error('C:/fixture/' + secret); };
  const missing = (path: string) => { throw Object.assign(new Error(secret), { code: 'ENOENT', path }); };
  for (const [state, changes] of [
    ['runner_missing', { transport: () => missing(secret) }],
    ['wsl_missing', { transport: () => ({ runnerHash, call: async () => missing('wsl.exe') }) }],
    ['unavailable', { transport: () => ({ runnerHash, call: async () => missing(secret) }) }],
    ['unavailable', { transport: fail }],
    ['unavailable', { transport: () => ({ runnerHash, call: async () => fail() }) }],
    ['host_missing', { locate: async () => null }],
    ['version_unknown', { version: fail }],
    ['version_unknown', { version: async () => null }],
    ['version_mismatch', { version: async () => '2.1.334-beta ' + secret }],
  ] as const) {
    const result = await diagnoseClaudeRuntime({ ...deps, ...changes });
    assert.equal(result.state, state);
    assert.doesNotMatch(JSON.stringify(result), /fixture|PRIVATE_FIXTURE/);
  }
});

test('可实测只说明预检通过，兼容旧登录字段，不授予权限或写入证据', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const checks = new AgentChecks(db, { ...host, sandbox: async () => null });
    const before = await checks.check('claude-code');
    const rows = () => db.prepare('SELECT * FROM studio_agent_checks').all();
    const original = rows();
    for (const legacy of [false, true]) {
      const { deps, jobs, distros } = fixture(legacy ? { ...valid, signedInBy: undefined, signedIn: true } : valid);
      const env = legacy ? { MESH_AGENT_SANDBOX: 'wsl:' + secret } : {};
      const result = await diagnoseClaudeRuntime({ ...deps, env });
      assert.deepEqual(distros, [legacy ? secret : 'MESH-Probe']);
      assert.deepEqual(jobs, [{ action: 'preflight' }]);
      assert.equal(result.state, 'ready_to_probe');
      assert.match(result.detail, /可申请边界实测/);
      assert.match(result.action, /消耗订阅额度.*最多授予只读/);
      assert.doesNotMatch(JSON.stringify(result), /fixture|PRIVATE_FIXTURE/);
    }
    assert.deepEqual(rows(), original);
    assert.equal(checks.probeEvidence('claude-code'), null);
    assert.equal((await checks.check('claude-code')).id, before.id);
    await assert.rejects(checks.require(['claude-code'], 'execute'), /未实测/);
  } finally { db.close(); }
});
