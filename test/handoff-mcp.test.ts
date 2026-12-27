import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Studio } from '../src/studio.ts';
import { Workflow } from '../src/workflow.ts';
import { StudioError } from '../src/types.ts';
import type { ModelAdapter, Project } from '../src/types.ts';
import { matchProjectByQuery } from '../src/handoff-context.ts';
import { createMeshMcpHandler, normalizeLoopbackMeshUrl } from '../src/mcp-server.ts';

async function waitForState(
  workflow: Workflow,
  projectId: string,
  runId: string,
  states: string[],
  timeoutMs = 8000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snap = workflow.snapshot(projectId);
    const run = snap.runs.find(r => r.id === runId);
    if (run && states.includes(run.state)) return { run, snap };
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  const snap = workflow.snapshot(projectId);
  const run = snap.runs.find(r => r.id === runId);
  throw new Error(`Timed out waiting for run state ${states.join('/')}; current=${run?.state ?? 'missing'}`);
}

test('multi-account team automatically fails over GENERAL_LEADER quota exhaustion to a healthy teammate without halting', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mesh-peer-failover-'));
  let agyCalls = 0;
  let paygCalls = 0;

  const adapters: Partial<Record<string, ModelAdapter>> = {
    codex: {
      async check() {},
      async complete() {
        throw new StudioError('MODEL_QUOTA', 'Codex 主账号 5 小时额度已用尽', { resetAt: '2030-01-01T06:00:00.000Z' });
      },
    },
    antigravity: {
      async check() {},
      async complete(_model, ctx) {
        agyCalls += 1;
        return { answer: `AGY 队友接棒完成：${ctx.member.name}`, input: 24, output: 18 };
      },
    },
    'deepseek-api': {
      async check() {},
      async complete() {
        paygCalls += 1;
        return { answer: 'should never be called', input: 10, output: 10 };
      },
    },
  };

  const studio = new Studio(join(dir, 'studio.sqlite'), adapters as ConstructorParameters<typeof Studio>[1], {
    root: dir,
    services: {
      async openLogin() {},
      async discover(provider) {
        const modelId = provider === 'codex' ? 'gpt-6.2-sol' : provider === 'antigravity' ? 'gemini-4-neon' : 'deepseek-chat';
        return { method: 'fixture', models: [{ id: modelId, name: modelId, efforts: ['medium'] }] };
      },
      async quota(provider) {
        return {
          provider,
          source: 'fixture',
          checkedAt: new Date().toISOString(),
          available: provider !== 'codex',
          resetAt: provider === 'codex' ? '2030-01-01T06:00:00.000Z' : null,
          windows: [{ id: '5h', label: '5h', remainingPercent: provider === 'codex' ? 0 : 90, usedPercent: provider === 'codex' ? 100 : 10, resetAt: null, exhausted: provider === 'codex' }],
        };
      },
    },
  });

  try {
    const codexAcc = await studio.accounts.refresh((await studio.accounts.connect({ providerId: 'codex', alias: 'Codex账号A' })).id);
    const agyAcc = await studio.accounts.refresh((await studio.accounts.connect({ providerId: 'antigravity', alias: 'AGY账号B' })).id);
    await studio.accounts.connect({ providerId: 'deepseek-api', alias: '按量付费C', key: 'fake-key' });

    const codexBinding = studio.accounts.validate({ accountId: codexAcc.id, modelId: codexAcc.models[0].id });
    const agyBinding = studio.accounts.validate({ accountId: agyAcc.id, modelId: agyAcc.models[0].id });

    const project = studio.createProject({
      name: '三号协同防停机测试',
      goal: '验证总负责人耗尽时由项目队友自动接棒',
      general: { name: '总负责A', function: '统筹', modelId: studio.accountModel(codexBinding).id },
    });
    const general = studio.members(project.id)[0];
    studio.bindAccounts(project.id, general.id, codexBinding, null);

    const peer = studio.addMember(project.id, {
      name: '队友B',
      role: 'PARTICIPANT',
      function: '前端与交互',
      modelId: studio.accountModel(agyBinding).id,
      leaderId: general.id,
    });
    studio.bindAccounts(project.id, peer.id, agyBinding, null);

    // Explicitly disable autoFallbackAccounts and leave backups empty: peer failover inside the SAME project must still keep the team alive!
    studio.store.setAutoFallbackAccounts(project.id, false);
    assert.equal(Boolean(studio.project(project.id).autoFallbackAccounts), false);

    const workflow = new Workflow(studio);
    const runId = workflow.start(project.id, '请协同完成状态栏优化并汇报结果');
    const done = await waitForState(workflow, project.id, runId, ['COMPLETED', 'PAUSED', 'FAILED']);

    assert.equal(done.run.state, 'COMPLETED', '多账号团队中总负责人没额度时应由队友自动接棒，不能当场停机');
    assert.ok(agyCalls >= 1, '应调用项目内可用队友的订阅账号完成任务');
    assert.equal(paygCalls, 0, '严禁自动调用按量付费 API 账号');
    const transfer = done.snap.events.find(e => e.kind === 'QUOTA_HANDOFF' && e.text.includes('队友B'));
    assert.doesNotMatch(transfer?.text ?? '', /接棒完成|已交付/, '接手不代表任务已完成');
    assert.match(transfer?.text ?? '', /接手|接棒执行/);
    assert.ok(done.snap.events.some(e => e.kind === 'QUOTA_HANDOFF' && e.text.includes('队友B')), '应记录总负责人交接给队友的 QUOTA_HANDOFF 事件');
    assert.ok(done.snap.events.some(e => e.kind === 'ACCOUNT_HANDOFF' && e.text.includes('自动接棒协调')), '应记录 ACCOUNT_HANDOFF 事件');
  } finally {
    studio.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('handoffContext reports exact breakpoint state and resume(autoFailover=true) continues after switching to another subscription', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mesh-handoff-resume-'));
  let agyCalls = 0;

  const adapters: Partial<Record<string, ModelAdapter>> = {
    codex: {
      async check() {},
      async complete() {
        throw new StudioError('MODEL_QUOTA', 'Codex 额度已耗尽', { resetAt: '2030-01-01T08:00:00.000Z' });
      },
    },
    antigravity: {
      async check() {},
      async complete() {
        agyCalls += 1;
        return { answer: '已由 AGY 从断点续跑并完成全部步骤', input: 20, output: 16 };
      },
    },
  };

  const studio = new Studio(join(dir, 'studio.sqlite'), adapters as ConstructorParameters<typeof Studio>[1], {
    root: dir,
    services: {
      async openLogin() {},
      async discover(provider) {
        const modelId = provider === 'codex' ? 'gpt-6.2-sol' : 'gemini-4-neon';
        return { method: 'fixture', models: [{ id: modelId, name: modelId, efforts: ['medium'] }] };
      },
      async quota(provider) {
        return {
          provider,
          source: 'fixture',
          checkedAt: new Date().toISOString(),
          available: provider !== 'codex',
          resetAt: provider === 'codex' ? '2030-01-01T08:00:00.000Z' : null,
          windows: [],
        };
      },
    },
  });

  try {
    const codexAcc = await studio.accounts.refresh((await studio.accounts.connect({ providerId: 'codex', alias: 'Codex主号' })).id);
    const codexBinding = studio.accounts.validate({ accountId: codexAcc.id, modelId: codexAcc.models[0].id });
    const project = studio.createProject({
      name: '跨工具接力项目',
      goal: '验证断额度后切 AGY 自动读取进度并续跑',
      workspaceDir: dir,
      workMode: 'work',
      general: { name: '总控', function: '开发', modelId: studio.accountModel(codexBinding).id },
    });
    studio.bindAccounts(project.id, studio.members(project.id)[0].id, codexBinding, null);
    studio.store.setAutoFallbackAccounts(project.id, false);

    const workflow = new Workflow(studio);
    const runId = workflow.start(project.id, '实现跨工具断点接力并输出摘要', undefined, undefined, { permissionLevel: 'read_only' });
    const paused = await waitForState(workflow, project.id, runId, ['PAUSED', 'COMPLETED', 'FAILED']);
    assert.equal(paused.run.state, 'PAUSED');

    // Now user switches to AGY/dsh (connects AGY account) and queries handoffContext
    await studio.accounts.refresh((await studio.accounts.connect({ providerId: 'antigravity', alias: 'AGY接力号' })).id);

    const handoff = await workflow.handoffContext(project.id);
    assert.equal(handoff.project.id, project.id);
    assert.equal(handoff.latestRun?.id, runId);
    assert.equal(handoff.latestRun?.state, 'PAUSED');
    assert.equal(handoff.latestRun?.pauseKind, 'QUOTA');
    assert.equal(handoff.nextAction, 'resume_from_checkpoint');
    assert.ok(handoff.availableAccounts.some(a => a.providerId === 'antigravity' && a.alias === 'AGY接力号'));
    assert.match(handoff.summaryMarkdown, /MESH 跨工具接力现场包/);
    assert.match(handoff.summaryMarkdown, /mesh_resume/);

    // Cross-client resume with autoFailover=true switches to AGY and completes!
    await workflow.resume(project.id, runId, undefined, { autoFailover: true });
    const done = await waitForState(workflow, project.id, runId, ['COMPLETED', 'PAUSED', 'FAILED']);
    assert.equal(done.run.state, 'COMPLETED');
    assert.equal(agyCalls, 1);
    assert.match(done.run.artifact ?? '', /AGY 从断点续跑/);
    assert.ok(done.snap.events.some(e => e.kind === 'QUOTA_HANDOFF' && e.text.includes('跨客户端断点续跑')));
  } finally {
    studio.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('matchProjectByQuery resolves projects by ID, exact/nested workspace path, and project name', () => {
  const projects: Project[] = [
    { id: 'p-1', name: 'MESH 开发', goal: 'core', workspaceDir: 'D:\\work\\mesh-repo', workMode: 'work' },
    { id: 'p-2', name: '文档整理', goal: 'docs', workspaceDir: 'D:\\work\\docs', workMode: 'chat' },
  ];

  assert.equal(matchProjectByQuery(projects, { projectId: 'p-2' })?.id, 'p-2');
  assert.equal(matchProjectByQuery(projects, { workspace: 'D:/work/mesh-repo/' })?.id, 'p-1');
  assert.equal(matchProjectByQuery(projects, { workspace: 'D:\\work\\mesh-repo\\src\\sub' })?.id, 'p-1');
  assert.equal(matchProjectByQuery(projects, { project: '文档整理' })?.id, 'p-2');
  assert.equal(matchProjectByQuery(projects, { workspace: 'D:\\unrelated\\folder' }), null);
});

test('MCP server enforces loopback-only URLs and handles JSON-RPC tool calls end-to-end (including stdio)', async () => {
  assert.equal(normalizeLoopbackMeshUrl('http://localhost:41842/'), 'http://127.0.0.1:41842');
  assert.throws(() => normalizeLoopbackMeshUrl('http://192.168.1.10:41842'), /loopback/i);
  assert.throws(() => normalizeLoopbackMeshUrl('https://example.com'), /http/i);

  const calls: Array<{ method: string; url: string; body: unknown }> = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const parsed = raw ? JSON.parse(raw) : null;
    calls.push({ method: req.method || 'GET', url: req.url || '/', body: parsed });

    const reply = (obj: unknown, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(obj));
    };

    if (req.url === '/api/projects/11111111-1111-1111-1111-111111111111') return reply({ runs: [{ id: 'r1', state: 'PAUSED' }] });
    if (req.url?.endsWith('/worktree')) return reply({ code: 'WORKTREE_NOT_FOUND' }, 404);
    if (req.url?.endsWith('/r1/deliverables')) return reply([{ versionNo: 2 }, { versionNo: 1 }]);
    if (req.url?.endsWith('/r1/deliverables/2')) return reply({
      summary: 'blocked', changedFiles: [{ path: 'demo.js' }], testEvidence: { status: 'failed' },
    });
    if (req.url === '/api/state') {
      return reply({ projects: [{ id: '11111111-1111-1111-1111-111111111111', name: 'DemoProj', goal: 'g', workspaceDir: 'D:\\ws\\demo', workMode: 'work' }], blockers: [] });
    }
    if (req.url?.startsWith('/api/handoff?')) {
      return reply({
        matched: true,
        project: { id: '11111111-1111-1111-1111-111111111111', name: 'DemoProj' },
        nextAction: 'resume_from_checkpoint',
        summaryMarkdown: '## MESH 跨工具接力现场包 · DemoProj\n- 推荐下一步：resume_from_checkpoint',
      });
    }
    if (req.url === '/api/projects/11111111-1111-1111-1111-111111111111/runs' && req.method === 'POST') {
      return reply({ id: 'run-new-1' }, 202);
    }
    if (req.url === '/api/projects/11111111-1111-1111-1111-111111111111/handoff/resume' && req.method === 'POST') {
      return reply({ id: 'run-paused-1', runId: 'run-paused-1', autoFailover: true }, 202);
    }
    return reply({ error: 'not found' }, 404);
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const meshUrl = `http://127.0.0.1:${port}`;

  try {
    const handler = createMeshMcpHandler({ meshUrl });
    const init = await handler.handleRpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
    assert.equal((init?.result as { serverInfo?: { name?: string } })?.serverInfo?.name, 'mesh-local-mcp');

    const listed = await handler.handleRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const toolNames = ((listed?.result as { tools: Array<{ name: string }> }).tools).map(t => t.name);
    assert.ok(toolNames.includes('mesh_handoff_context'));
    assert.ok(toolNames.includes('mesh_dispatch'));
    assert.ok(toolNames.includes('mesh_resume'));

    const handoffRes = await handler.handleRpc({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'mesh_handoff_context', arguments: { workspace: 'D:\\ws\\demo' } },
    });
    const handoffText = ((handoffRes?.result as { content: Array<{ text: string }> }).content[0]).text;
    assert.match(handoffText, /MESH 跨工具接力现场包/);

    const dispatchRes = await handler.handleRpc({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'mesh_dispatch', arguments: { workspace: 'D:\\ws\\demo', prompt: '完成任务 X' } },
    });
    assert.equal((dispatchRes?.result as { isError?: boolean }).isError, undefined);
    const dispatchCall = calls.find(c => c.url.endsWith('/runs'));
    assert.equal((dispatchCall?.body as { allowPayg?: boolean })?.allowPayg, false);
    assert.equal((dispatchCall?.body as { customTokenBudget?: number }).customTokenBudget, undefined);
    for (const cap of [0, 500000]) {
      const result = await handler.handleRpc({
        jsonrpc: '2.0', id: 100 + cap, method: 'tools/call',
        params: { name: 'mesh_dispatch', arguments: {
          projectId: '11111111-1111-1111-1111-111111111111', prompt: '离线预算测试', customTokenBudget: cap,
        } },
      });
      assert.equal((result?.result as { isError?: boolean }).isError, undefined);
      const payload = calls.at(-1)?.body as { customTokenBudget: number; allowPayg: boolean };
      assert.equal(payload.customTokenBudget, cap);
      assert.equal(payload.allowPayg, false);
    }

    const resumeRes = await handler.handleRpc({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'mesh_resume', arguments: { projectId: '11111111-1111-1111-1111-111111111111' } },
    });
    assert.equal((resumeRes?.result as { isError?: boolean }).isError, undefined);
    const resumeCall = calls.find(c => c.url.endsWith('/handoff/resume'));
    assert.equal((resumeCall?.body as { autoFailover?: boolean })?.autoFailover, true);

    const delivery = async (runId?: string) => handler.handleRpc({
      jsonrpc: '2.0', id: 6, method: 'tools/call',
      params: { name: 'mesh_deliverable', arguments: { projectId: '11111111-1111-1111-1111-111111111111', runId } },
    });
    const detail = JSON.parse(((await delivery())?.result as { content: Array<{ text: string }> }).content[0].text);
    assert.equal(detail.state, 'PAUSED');
    assert.equal(detail.testEvidence.status, 'failed');
    assert.equal(detail.changedFiles[0].path, 'demo.js');
    assert.equal(detail.worktree, null);
    assert.equal(((await delivery('missing'))?.result as { isError?: boolean }).isError, true);

    // Real stdio child-process test (NDJSON framing)
    const mcpScriptPath = fileURLToPath(new URL('../src/mcp-server.ts', import.meta.url));
    const child = spawn(process.execPath, [mcpScriptPath], {
      env: { ...process.env, MESH_URL: meshUrl },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    try {
      const lines: string[] = [];
      let pending = '';
      const readLine = () => new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('MCP stdio timeout')), 5000);
        const onData = (chunk: Buffer) => {
          pending += chunk.toString('utf8');
          const idx = pending.indexOf('\n');
          if (idx >= 0) {
            clearTimeout(timer);
            child.stdout.off('data', onData);
            const line = pending.slice(0, idx);
            pending = pending.slice(idx + 1);
            lines.push(line);
            resolve(line);
          }
        };
        child.stdout.on('data', onData);
      });

      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'initialize', params: {} }) + '\n');
      const initLine = JSON.parse(await readLine()) as { id: number; result: { serverInfo: { name: string } } };
      assert.equal(initLine.id, 10);
      assert.equal(initLine.result.serverInfo.name, 'mesh-local-mcp');

      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'mesh_list_projects', arguments: {} } }) + '\n');
      const listLine = JSON.parse(await readLine()) as { id: number; result: { content: Array<{ text: string }> } };
      assert.equal(listLine.id, 11);
      assert.match(listLine.result.content[0].text, /DemoProj/);
    } finally {
      child.kill();
    }
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
