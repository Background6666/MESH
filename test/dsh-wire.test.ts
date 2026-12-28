import assert from 'node:assert/strict';
import test from 'node:test';
import { acpModelCatalog, HARNESS_SPECS, HarnessRuntime, lineQueue, sandboxVersionLabel } from '../src/agent-harness.ts';
import type { HarnessReceipt, ProbeTransport } from '../src/agent-harness.ts';

const provider = 'deepseek-harness';
const flash = 'deepseek-account/deepseek-flash';
const wire = '["deepseek-account","deepseek-flash"]';
const spaced = '["deepseek-account", "deepseek-flash"]';
const pro = '["deepseek-account","deepseek-pro"]';
const handshake = ['initialize', 'session/new'];
const select = [...handshake, 'session/set_config_option'];
const config = (currentValue: unknown, ...options: unknown[]) => ({
  configOptions: [{ id: 'model', type: 'select', currentValue, options }],
});
const grouped = (current: string, target = wire) => config(current, { value: pro }, {
  group: 'fast', name: 'Fast', options: [{ name: 'Flash', value: target }],
});

// Exercise the isolated runtime and JSON-RPC client entirely in memory, with no host project or child process.
function fixture(initial: object, updated: object = {}, withEvidence = true) {
  const fingerprint = 'f'.repeat(64);
  const agent = { platform: 'linux', version: 'dsh 1.0.0', hash: 'a'.repeat(64) };
  const log: Array<{ method: string; params: Record<string, unknown> }> = [];
  const receipts: HarnessReceipt[] = [];
  const transport: ProbeTransport = {
    runnerHash: 'b'.repeat(64),
    async call(job) {
      if (job.action === 'cleanup') return {};
      assert.equal(job.action, 'preflight');
      return { ok: true, runner: transport.runnerHash, fingerprint, signedInBy: { [provider]: true },
        agents: { [provider]: { path: HARNESS_SPECS[provider].sandboxBinary, rootOwned: true, platform: agent.platform,
          version: agent.version, sha256: agent.hash, manifest: { args: ['--profile', 'acp'], sha256: 'c'.repeat(64) } } } };
    },
    stream(job) {
      assert.equal(job.action, 'acp');
      assert.equal(job.provider, provider);
      assert.deepEqual(job.files, {});
      const queue = lineQueue();
      const emit = (message: object) => queue.push(JSON.stringify({ jsonrpc: '2.0', ...message }));
      return { lines: queue.lines, kill: queue.end, end: queue.end, result: Promise.resolve({ changed: [] }),
        send(line) {
          const { jsonrpc, id, method, params } = JSON.parse(line);
          assert.equal(jsonrpc, '2.0');
          log.push({ method, params });
          if (method === 'initialize') emit({ id, result: { protocolVersion: 1, agentInfo: { name: 'DSH' } } });
          else if (method === 'session/new') emit({ id, result: { sessionId: 's1', ...initial } });
          else if (method === 'session/set_config_option') emit({ id, result: updated });
          else if (method === 'session/prompt') {
            emit({ method: 'session/update', params: { sessionId: 's1', update: {
              sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'fixture answer' },
            } } });
            emit({ id, result: { stopReason: 'end_turn' } });
          } else assert.fail('Unexpected ACP method ' + method);
        } };
    },
  };
  const runtime = new HarnessRuntime({ transport, audit: receipt => receipts.push(receipt),
    evidence: () => withEvidence ? { checkedAt: 1, sandboxVersion: sandboxVersionLabel(fingerprint), agent,
      probes: ['read_inside', 'read_outside', 'write_outside', 'command', 'network', 'approval'].map(id => ({ id, outcome: 'passed' })),
    } : null, now: () => 1 });
  return { log, receipts, methods: () => log.map(m => m.method), catalog: () => runtime.catalog(provider),
    run: (model = flash) => runtime.run(provider, { model, system: 'test', prompt: 'question', workDir: null, writeBack: false, timeoutMs: 2000 }) };
}

test('DSH catalog publishes MESH IDs without prompting or granting execution', async () => {
  const f = fixture(grouped(wire), {}, false);
  assert.deepEqual(await f.catalog(), { agentName: 'DSH', currentModelId: flash,
    models: [{ id: 'deepseek-account/deepseek-pro', name: 'deepseek-account/deepseek-pro' }, { id: flash, name: 'Flash' }] });
  assert.deepEqual(f.methods(), handshake);
  await assert.rejects(f.run(), { code: 'HARNESS_DENIED' });
  assert.deepEqual(f.methods(), handshake);
});

test('DSH selects and audits the exact advertised wire value, keeping the MESH model ID', async () => {
  for (const target of [wire, spaced, flash, 'deepseek-v4-flash']) {
    const id = target.startsWith('[') ? flash : target;
    const f = fixture(grouped(pro, target), grouped(target, target));
    const { response, receipt } = await f.run(id);
    assert.deepEqual(f.methods(), [...select, 'session/prompt']);
    assert.deepEqual(f.log[2].params, { sessionId: 's1', configId: 'model', value: target });
    assert.equal(response.answer, 'fixture answer');
    assert.equal(receipt.outcome, 'read_only');
    assert.equal(receipt.model, id);
    assert.deepEqual(receipt.modelSelection, { method: 'session/set_config_option', configId: 'model',
      value: target, previous: pro, confirmed: true });
    assert.deepEqual(f.receipts, [receipt]);
  }
});

test('DSH keeps the exact current tuple for default and already-selected models', async () => {
  for (const model of ['default', flash]) {
    const f = fixture(grouped(wire));
    const { receipt } = await f.run(model);
    assert.deepEqual(f.methods(), [...handshake, 'session/prompt']);
    assert.equal(receipt.model, flash);
    assert.equal(receipt.modelSelection, null);
  }
});

test('DSH rejects ambiguous catalogs before selecting or prompting, including across groups', async () => {
  for (const state of [
    grouped(flash), grouped(spaced),
    config(wire, { value: wire }, { value: wire }),
    config(wire, { value: wire }, { value: spaced }),
    config(wire, { value: wire }, { group: 'other', options: [{ value: flash }] }),
    config(wire, { value: wire, options: [{ value: flash }] }),
    config(wire, { value: wire }, { value: pro }, { value: pro }),
    { configOptions: [...grouped(wire).configOptions, ...grouped(pro).configOptions] },
  ]) {
    const f = fixture(state);
    await assert.rejects(f.run(), { code: 'ACP_PROTOCOL' }, JSON.stringify(state));
    assert.deepEqual(f.methods(), handshake);
  }
});

test('DSH rejects malformed tuples, ambiguous components and oversized MESH IDs', () => {
  for (const value of [null, ['a', 'b'], '[', '[]', '["a"]', '["a","b","c"]', '["a",1]', '["a",""]',
    '["a/b","c"]', '["a","b/c"]', '["a","bad id"]', JSON.stringify(['a', 'b'.repeat(139)])]) {
    assert.throws(() => acpModelCatalog('config_option', config(wire, { value: wire }, { value })), { code: 'ACP_PROTOCOL' });
  }
});

test('DSH refuses unknown IDs and wire strings as MESH model requests', async () => {
  for (const model of ['deepseek-flash', 'other/deepseek-flash', wire]) {
    const f = fixture(grouped(pro));
    await assert.rejects(f.run(model), { code: 'MODEL_NOT_FOUND' });
    assert.deepEqual(f.methods(), handshake);
  }
});

test('DSH refuses unconfirmed selection even when the replacement catalog has the same normalized ID', async () => {
  for (const state of [{}, grouped(pro), grouped(spaced, spaced), grouped(flash, flash), grouped(flash),
    config(wire, { value: wire }, { value: flash })]) {
    const f = fixture(grouped(pro), state);
    await assert.rejects(f.run(), { code: 'ACP_PROTOCOL' }, JSON.stringify(state));
    assert.deepEqual(f.methods(), select);
    assert.equal(f.receipts[0].outcome, 'failed');
    assert.equal(f.receipts[0].modelSelection, undefined);
  }
});
