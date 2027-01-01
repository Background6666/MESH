import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { externalFile, externalInvocation, pluginContext, quickTests, toolSettings } from '../src/project-tools.ts';

function fixture(t: import('node:test').TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'mesh-tools-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace');
  const tools = join(root, 'engine tools');
  const other = join(root, 'engine tools-other');
  for (const dir of [workspace, tools, other]) mkdirSync(dir);
  const engine = join(tools, 'godot.exe');
  writeFileSync(engine, 'fixture only');
  writeFileSync(join(other, 'other.exe'), 'not granted');
  return { workspace, tools, other, engine };
}

test('external grants match exact files and descendants, not siblings or traversal', t => {
  const { tools, engine, other } = fixture(t);
  assert.equal(externalFile(engine), null);
  assert.equal(externalFile(engine, [engine]), realpathSync.native(engine));
  assert.equal(externalFile(engine, [tools]), realpathSync.native(engine));
  assert.equal(externalFile(join(other, 'other.exe'), [tools]), null);
  assert.equal(externalFile(tools + '/../engine tools-other/other.exe', [tools]), null);
  assert.equal(externalFile(tools, [tools]), null);
  symlinkSync(other, join(tools, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(externalFile(join(tools, 'escape', 'other.exe'), [tools]), null);
});

test('external command preserves quoted executable and rejects shell syntax and foreign arguments', t => {
  const { tools, engine } = fixture(t);
  const cmd = `"${engine}" --headless --path . --quit`;
  assert.deepEqual(externalInvocation(cmd, [tools]), { file: realpathSync.native(engine), args: ['--headless', '--path', '.', '--quit'] });
  assert.throws(() => externalInvocation(cmd, []));
  for (const suffix of [' ; echo bad', ' | more', ' ../outside', ' --path=/outside', ' > log']) {
    assert.throws(() => externalInvocation(cmd + suffix, [tools]));
  }
  assert.equal(externalInvocation('node --version', [tools]), null);
});

test('plugin.json loads enabled CLI and MCP metadata without granting declared paths', t => {
  const { workspace, tools, other, engine } = fixture(t);
  const manifest = join(tools, 'plugin.json');
  writeFileSync(manifest, JSON.stringify({ name: 'Engine', description: 'engine tools', allowedPaths: [other], tools: [{ name: 'check', command: engine }, { name: 'hidden', enabled: false, command: 'disabled' }], mcp: { command: 'engine-mcp' } }));
  const settings = { pluginManifests: [manifest], allowedExternalPaths: [tools] };
  assert.equal(pluginContext({ pluginManifests: [manifest] }, workspace), '');
  const summary = pluginContext(settings, workspace);
  assert.match(summary, /Engine/);
  assert.match(summary, /engine-mcp/);
  assert.match(summary, /godot\.exe/);
  assert.doesNotMatch(summary, /hidden/);
  assert.equal(externalFile(join(other, 'other.exe'), settings.allowedExternalPaths), null);
  writeFileSync(manifest, JSON.stringify({ name: 'off', enabled: false, command: 'off' }));
  assert.equal(pluginContext(settings, workspace), '');
  writeFileSync(manifest, '{');
  assert.equal(pluginContext(settings, workspace), '');
  writeFileSync(join(workspace, 'plugin.json'), JSON.stringify({ name: 'local', command: 'local-tool' }));
  assert.match(pluginContext({ ...settings, pluginManifests: [manifest, 'plugin.json'] }, workspace), /local-tool/);
});

test('settings retain explicit false and reject invalid grants', () => {
  assert.deepEqual(toolSettings({ enableReview: false, enableSummary: true, pluginManifests: ['plugin.json', 'plugin.json'], allowedExternalPaths: [] }), { enableReview: false, enableSummary: true, pluginManifests: ['plugin.json'], allowedExternalPaths: [] });
  assert.throws(() => toolSettings({ allowedExternalPaths: ['../shared'] }));
  assert.throws(() => toolSettings({ enableReview: 'false' }));
});

test('quick gate prefers changed module tests and preserves standalone suites', () => {
  const mono = 'test/studio.test.ts';
  const fast = 'test/project-tools.test.ts';
  assert.deepEqual(quickTests([mono, fast, 'test/other.test.ts'], ['src/project-tools.ts']), [fast]);
  assert.deepEqual(quickTests([mono], []), [mono]);
  assert.deepEqual(quickTests([fast], []), [fast]);
});