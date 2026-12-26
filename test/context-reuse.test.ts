import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { RunWorkspaceReads, buildWorkspaceContext } from '../src/workspace.ts';
import { Workflow } from '../src/workflow.ts';
import { Studio } from '../src/studio.ts';

const text = 'a'.repeat(900) + 'PRIVATE_MIDDLE' + 'b'.repeat(900);

test('shared preloads retain relevant files, limit unrelated repeats, and respect each new filter', t => {
  const root = mkdtempSync(join(tmpdir(), 'mesh-preload-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'notes.txt'), text);
  writeFileSync(join(root, 'AGENTS.md'), text.replace('PRIVATE_MIDDLE', 'KEEP_INSTRUCTIONS'));
  const reads = new RunWorkspaceReads();
  const opts = { reads, canDefer: () => true };
  const first = buildWorkspaceContext(root, [], opts);
  assert.match(first, /PRIVATE_MIDDLE/);
  const second = buildWorkspaceContext(root, [], opts);
  assert.equal(reads.hits, 2);
  assert.match(second, /KEEP_INSTRUCTIONS/);
  assert.match(second, /STUDIO_READ/);
  assert.doesNotMatch(second, /PRIVATE_MIDDLE/);
  assert.ok(first.length - second.length > 1000);
  assert.match(buildWorkspaceContext(root, ['inspect notes.txt'], opts), /PRIVATE_MIDDLE/);
  assert.match(buildWorkspaceContext(root, [], { reads }), /PRIVATE_MIDDLE/);
  assert.match(buildWorkspaceContext(root, [], { ...opts, canDefer: path => path !== 'notes.txt' }), /PRIVATE_MIDDLE/);
  assert.doesNotMatch(buildWorkspaceContext(root, ['notes.txt'], { ...opts, allowedFile: p => p !== 'notes.txt' }), /PRIVATE_MIDDLE|notes.txt/);
  assert.equal(reads.read(root, 'notes.txt', 3000).content, text);
  assert.throws(() => reads.read(root, 'notes.txt', 5), /体积过大/);
});

test('same relative path in two worktrees, same-size overwrite and deletion invalidate shared state', t => {
  const a = mkdtempSync(join(tmpdir(), 'mesh-context-a-'));
  const b = mkdtempSync(join(tmpdir(), 'mesh-context-b-'));
  t.after(() => { for (const root of [a,b]) rmSync(root, { recursive: true, force: true }); });
  const reads = new RunWorkspaceReads();
  const read = (root: string) => reads.read(root, 'x.txt', 100);
  writeFileSync(join(a, 'x.txt'), 'first');
  writeFileSync(join(b, 'x.txt'), 'other');
  assert.equal(read(a).content, 'first');
  assert.equal(read(b).content, 'other');
  assert.equal(read(a).cached, true);
  writeFileSync(join(a, 'x.txt'), 'later');
  assert.equal(read(a).content, 'later');
  unlinkSync(join(a, 'x.txt'));
  assert.throws(() => read(a));
  assert.throws(() => reads.read(a, '../x.txt', 100));
});

test('follow-up sends one evidence summary, refuses stale IDs and serves the changed file', async t => {
  const root = mkdtempSync(join(tmpdir(), 'mesh-context-loop-'));
  const file = join(root, 'report.txt');
  writeFileSync(file, 'OLD_VERSION');
  const prompts: string[] = [];
  const studio = new Studio(':memory:', { 'openai-api': {
    async check() {},
    async complete(_model, { prompt }) {
      prompts.push(prompt);
      if (prompts.length === 2) writeFileSync(file, 'NEW_VERSION_UPDATED');
      const answer = ['<<<STUDIO_READ path="report.txt">>>', '<<<STUDIO_EVIDENCE_READ id="#E1">>>',
        '<<<STUDIO_READ path="report.txt">>>'][prompts.length - 1] ?? '核验完成。';
      return { answer, input: 20, output: 10 };
    },
  } });
  t.after(() => { studio.close(); rmSync(root, { recursive: true, force: true }); });
  const workflow = new Workflow(studio);
  const model = studio.saveExternal('openai-api', 'context-test', 'Fixture');
  const project = studio.createProject({ name: 'context', goal: 'inspect', workspaceDir: root, workMode: 'work',
    general: { name: 'A', modelId: model.id } });
  workflow.start(project.id, '检查文件内容', undefined, undefined, { permissionLevel: 'read_only' });
  for (let i = 0; i < 500 && workflow.snapshot(project.id).runs[0].state === 'RUNNING'; i++) await delay(10);
  assert.equal(workflow.snapshot(project.id).runs[0].state, 'COMPLETED');
  assert.equal(prompts[1].split('#E1 report.txt').length - 1, 1);
  assert.match(prompts[2], /EVIDENCE UNAVAILABLE/);
  assert.doesNotMatch(prompts[2], /OLD_VERSION/);
  assert.match(prompts[3], /NEW_VERSION_UPDATED/);
  assert.doesNotMatch(prompts[3], /OLD_VERSION/);
});
