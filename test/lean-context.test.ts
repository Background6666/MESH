import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { buildWorkspaceContext, workspaceProtocolFor } from '../src/workspace.ts';
import { buildHandoffContext } from '../src/handoff-context.ts';
import { createMeshMcpHandler, MESH_MCP_TOOLS } from '../src/mcp-server.ts';

function compareBytes(label: string, before: string, after: string) {
  const a = Buffer.byteLength(before), b = Buffer.byteLength(after);
  console.log(`${label}: ${a} -> ${b} UTF-8 bytes (-${((1 - b / a) * 100).toFixed(1)}%)`);
  return b / a;
}

test('read-only directory sample keeps named files, guides and access checks; disabled tools keep all names', t => {
  const root = mkdtempSync(join(tmpdir(), 'mesh-lean-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ['archive', 'docs', 'src']) mkdirSync(join(root, dir));
  const archive = Array.from({ length: 195 }, (_, i) => `archive/report-part-${String(i).padStart(3, '0')}.txt`);
  for (const path of archive) writeFileSync(join(root, path), 'filler');
  for (const path of ['README.md', 'src/AGENTS.md', 'docs/CHECK.md', 'src/goal.ts', 'src/pinned.ts']) {
    writeFileSync(join(root, path), 'body of ' + path);
  }
  const hints = ['核对 goal.ts 和 docs\\CHECK.md'];
  const opts = { readOnly: true, extraPaths: ['src/pinned.ts'] };
  const original = buildWorkspaceContext(root, hints, { ...opts, canQueryFiles: false });
  const lean = buildWorkspaceContext(root, hints, { ...opts, canQueryFiles: true });
  assert.ok(compareBytes('directory (200 files)', original, lean) < 0.25);
  assert.ok(original.includes(archive.at(-1)!));
  assert.doesNotMatch(lean, /report-part-194/);
  assert.match(lean, /200 个，列出 16 个/);
  assert.match(lean, /STUDIO_LIST.*STUDIO_SEARCH.*STUDIO_READ/);
  for (const name of ['README.md', 'src/AGENTS.md', 'body of docs/CHECK.md', 'body of src/goal.ts', 'body of src/pinned.ts']) {
    assert.ok(lean.includes(name), name);
  }
  assert.equal(original.split('已预加载文件内容：')[1], lean.split('已预加载文件内容：')[1]);
  assert.ok(buildWorkspaceContext(root, hints, { canQueryFiles: true }).includes(archive.at(-1)!));
  const filtered = buildWorkspaceContext(root, hints, {
    ...opts, canQueryFiles: true, allowedFile: path => !/pinned|CHECK|AGENTS|report-part-000/.test(path),
  });
  assert.doesNotMatch(filtered, /pinned|CHECK|AGENTS|report-part-000|docs\//);
  assert.match(filtered, /196 个/);
  assert.match(filtered, /body of src\/goal.ts/);
  const mentioned = archive.slice(-18);
  const many = buildWorkspaceContext(root, mentioned, { readOnly: true, canQueryFiles: true, maxPreloadBytes: 0 });
  for (const name of mentioned) assert.ok(many.includes(name));
  assert.doesNotMatch(many, /=== FILE:/);
});

test('read-only protocol retains provider marker, scope and supported tools; write and research modes unchanged', () => {
  const opts = { defaultDir: 'D:/fixture' };
  const read = workspaceProtocolFor('read_only', opts);
  const work = workspaceProtocolFor('workspace', opts);
  const before = work.slice(0, work.lastIndexOf('\n') + 1) + read.split('\n')[0];
  assert.ok(compareBytes('read-only protocol', before, read) < 0.5);
  assert.match(read, /当前权限挡位：【只读（阅读）】/);
  assert.match(read, /D:\/fixture/);
  assert.deepEqual([...read.matchAll(/<<<STUDIO_(\w+)/g)].map(m => m[1]), ['LIST', 'SEARCH', 'READ', 'GIT', 'EVIDENCE_READ']);
  assert.match(work, /STUDIO_WRITE/);
  assert.match(workspaceProtocolFor('research', opts), /STUDIO_WEB_SEARCH/);
});

test('a read-only workflow can search and read a file omitted from its initial index', async t => {
  const { Studio } = await import('../src/studio.ts');
  const { Workflow } = await import('../src/workflow.ts');
  const root = mkdtempSync(join(tmpdir(), 'mesh-lean-workflow-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (let i = 0; i < 30; i++) writeFileSync(join(root, `file-${i}.txt`), 'unrelated');
  writeFileSync(join(root, 'z-end.txt'), 'NEEDLE_TEST\nsecond-line-result');
  const prompts: string[] = [];
  const studio = new Studio(':memory:', { 'openai-api': {
    async check() {},
    async complete(_model, { prompt }) {
      prompts.push(prompt);
      const answer = ['<<<STUDIO_SEARCH query="NEEDLE_TEST">>>', '<<<STUDIO_READ path="z-end.txt" startLine="2" endLine="2">>>'][prompts.length - 1] ?? '核验完成。';
      return { answer, input: 20, output: 10 };
    },
  } });
  t.after(() => studio.close());
  const workflow = new Workflow(studio);
  const model = studio.saveExternal('openai-api', 'lean-read-fixture', 'Fixture');
  const project = studio.createProject({ name: 'sample', goal: 'inspect', workspaceDir: root, workMode: 'work',
    general: { name: 'A', modelId: model.id } });
  workflow.start(project.id, '查找指定内容', undefined, undefined, { permissionLevel: 'read_only' });
  for (let i = 0; i < 500 && workflow.snapshot(project.id).runs[0].state === 'RUNNING'; i++) await delay(10);
  assert.equal(workflow.snapshot(project.id).runs[0].state, 'COMPLETED');
  assert.match(prompts[0], /31 个，列出 16 个/);
  assert.doesNotMatch(prompts[0], /z-end\.txt|<<<STUDIO_WRITE/);
  assert.match(prompts[1], /z-end\.txt:1: NEEDLE_TEST/);
  assert.match(prompts[2], /second-line-result/);
});

test('MCP provides one parseable handoff without losing checkpoint, approvals, tasks, steers or usage totals', async () => {
  const counts = { calls: 1, running: 0, failed: 0, retries: 0, unmeteredAttempts: 0, input: 10, output: 2, cached: 0, estimatedUsd: null };
  const tasks = Array.from({ length: 16 }, (_, i) => ({
    task_code: 'T' + i, task_key: 'fixture:' + i, to_member_id: 'A', label: '核验步骤 ' + i,
    status: ['IN_PROGRESS', 'FAILED', 'SENT'][i - 13] ?? 'COMPLETED', summary: '核验记录-' + i,
  }));
  const context = buildHandoffContext({
    project: { id: 'p', name: 'Demo', goal: '验证交接' },
    members: [], accounts: [], getBinding: () => null, getModel: () => null,
    latestRun: { id: 'r', state: 'PAUSED', prompt: '检查目标', started: 't' },
    recovery: { phase: 'review', pauseKind: 'QUOTA', blockedProvider: 'demo', blockedModel: 'fixture',
      blockedMemberId: 'A', blockedTask: 'T13', resetAt: null, canResume: true, mode: 'resume',
      reason: 'blocked', completedSteps: 13, totalSteps: 16 },
    tasks, steers: [{ kind: 'USER_STEER', text: '唯一纠偏说明', time: 't' }],
    fileChanges: [{ rel_path: 'src/a.ts', action: 'MODIFY', member_name: 'A' }],
    worktree: null, latestDeliverable: null,
    pendingApprovals: [{ id: 'approval', action: 'write', member_name: 'A', target: 'src/a.ts', reason: 'ask' }],
    usage: { total: counts, negotiation: counts, retry: counts, models: [],
      tasks: tasks.map(row => ({ ...counts, code: row.task_code, label: row.label, member: 'A' })) },
  });
  const calls: string[] = [];
  const handler = createMeshMcpHandler({
    meshUrl: 'http://127.0.0.1:1',
    fetchImpl: async url => {
      calls.push(String(url));
      return Response.json(String(url).includes('/api/handoff?') ? { matched: true, ...context } : context);
    },
  });
  const result = await handler.handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'mesh_handoff_context', arguments: { project: 'Demo', refreshQuota: true } } });
  const response = result?.result as { content: Array<{ text: string }> };
  assert.equal(response.content.length, 1);
  const text = response.content[0].text;
  const oldText = context.summaryMarkdown + '\n\n```json\n' + JSON.stringify({ matched: true, ...context }, null, 2) + '\n```';
  assert.ok(compareBytes('MCP handoff (16 tasks)', oldText, text) < 0.5);
  assert.match(calls[0], /project=Demo&refresh=1$/);
  assert.match(text, /MESH 跨工具接力现场包/);
  assert.equal(text.split('唯一纠偏说明').length, 2);
  const brief = JSON.parse(text);
  assert.equal(brief.matched, true);
  for (const key of ['project', 'latestRun', 'progress', 'steers', 'fileChanges', 'pendingApprovals', 'nextAction', 'nextActionHint'] as const) {
    assert.deepEqual(brief[key], context[key], key);
  }
  assert.deepEqual(brief.usage.total, context.usage!.total);
  assert.deepEqual(brief.usage.tasks, context.usage!.tasks.slice(-3));
  assert.equal(brief.usage.omittedTasks, 13);
  assert.equal(context.usage!.omittedTasks, 4);
  assert.match(context.summaryMarkdown, /唯一纠偏说明/);
  for (const name of ['mesh_handoff_context', 'mesh_status']) {
    const properties = MESH_MCP_TOOLS.find(tool => tool.name === name)!.inputSchema.properties as Record<string, unknown>;
    assert.ok(properties.full);
    const full = await handler.callTool(name, { projectId: 'p', full: true });
    assert.deepEqual(JSON.parse(full.content[0].text), name === 'mesh_status' ? context : { matched: true, ...context });
  }
  const status = await handler.callTool('mesh_status', { project: 'Demo' });
  assert.deepEqual({ matched: true, ...JSON.parse(status.content[0].text) }, brief);
  assert.ok(!Object.hasOwn(JSON.parse(status.content[0].text), 'matched'));
  assert.equal(calls.length, 4, 'status reuses the name lookup');
});

test('legacy handoff with only a Markdown summary keeps that summary exactly once', async () => {
  const legacy = { project: { id: 'p' }, nextAction: 'resume_from_checkpoint', summaryMarkdown: '## MESH 跨工具接力现场包 · Demo\n唯一建议' };
  const handler = createMeshMcpHandler({ meshUrl: 'http://127.0.0.1:1', fetchImpl: async () => Response.json(legacy) });
  const result = await handler.callTool('mesh_handoff_context', { workspace: 'D:/fixture' });
  assert.deepEqual(JSON.parse(result.content[0].text), legacy);
});
