// Local MESH MCP Server (stdio JSON-RPC 2.0, zero external dependencies).
// Connects Codex, Antigravity (AGY), DeepSeek Harness (dsh), or any MCP-compatible client
// to the local MESH control plane (http://127.0.0.1:41842) for cross-tool handoff,
// multi-account dispatch, and checkpoint resume without losing progress on quota exhaustion.

import { platformVersion } from './runtime-context.ts';
import { compactHandoffContext } from './handoff-context.ts';
import type { HandoffContext } from './handoff-context.ts';

type JsonRpcId = string | number | null;

type JsonRpcRequest = {
  jsonrpc?: string;
  id?: JsonRpcId;
  method?: string;
  params?: Record<string, unknown>;
};

type JsonRpcResponse = {
  jsonrpc: '2.0';
  id: JsonRpcId;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
};

export type McpToolDefinition = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

const MCP_INSTRUCTIONS = [
  'MESH is the shared local multi-account orchestration and progress hub for this machine.',
  '1. When the user says "continue", switches from another tool (Codex / Antigravity / DeepSeek Harness), or asks where work left off, ALWAYS call `mesh_handoff_context` first (passing `workspace` or `project`).',
  '2. Never repeat steps already listed under completed tasks in `mesh_handoff_context`. If a run is PAUSED/INTERRUPTED (e.g. quota exhausted on one account), prefer `mesh_resume` with `autoFailover: true` to resume from the saved checkpoint using another available non-paid account.',
  '3. Use `mesh_dispatch` to delegate multi-part work to the MESH project team (uses isolated worktrees and non-paid accounts by default).',
  '4. Before merging an isolated worktree via `mesh_worktree_action`, inspect changes via `mesh_deliverable` or `mesh_worktree_action(preview)` and confirm with the user unless they explicitly authorized merging.',
].join('\n');

const fullHandoffOption = { type: 'boolean', description: 'Include the full Markdown brief and detailed task usage in the JSON (default false).' };

export const MESH_MCP_TOOLS: McpToolDefinition[] = [
  {
    name: 'mesh_list_projects',
    description: 'List all MESH projects (optionally filtered by workspace path) with their IDs, bound workspace directories, and latest status.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string', description: 'Optional local workspace path to filter or highlight matching projects.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'mesh_handoff_context',
    description: 'Fetch the structured cross-tool handoff brief ("where are we right now?"): latest run state, checkpoint phase, completed steps (do not redo), pending/failed steps, modified files, worktree status, recent steers, available non-paid accounts, and recommended next action. Pass projectId, project name, or current workspace directory.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Exact MESH project ID (UUID).' },
        project: { type: 'string', description: 'MESH project name (exact or partial match).' },
        workspace: { type: 'string', description: 'Current workspace directory path to auto-match the bound MESH project.' },
        refreshQuota: { type: 'boolean', description: 'Refresh live quota check for blocked providers (default false).' },
        full: fullHandoffOption,
      },
      additionalProperties: false,
    },
  },
  {
    name: 'mesh_dispatch',
    description: 'Dispatch a new task to a MESH project team so multiple accounts collaborate in parallel with file-scope isolation and checkpoints. Defaults to disallowing pay-as-you-go APIs unless allowPayg=true.',
    inputSchema: {
      type: 'object',
      required: ['prompt'],
      properties: {
        projectId: { type: 'string', description: 'Exact MESH project ID.' },
        project: { type: 'string', description: 'Project name (used if projectId is omitted).' },
        workspace: { type: 'string', description: 'Workspace directory path (used if projectId is omitted).' },
        prompt: { type: 'string', description: 'Clear task prompt for the MESH team.' },
        permissionLevel: {
          type: 'string',
          enum: ['read_only', 'research', 'workspace', 'full_access'],
          description: 'Permission tier for this run (defaults to workspace for work projects or read_only for chat projects).',
        },
        budgetTier: {
          type: 'string',
          enum: ['lean', 'standard', 'deep'],
          description: 'Context and staffing profile, with no task token cap. Defaults to lean for simple tasks, standard otherwise.',
        },
        customTokenBudget: {
          type: 'integer', minimum: 0,
          description: 'Optional effective token cap. Omit or set to 0 for unlimited. Provider quotas and paid-account safeguards still apply.',
        },
        executionMode: {
          type: 'string',
          enum: ['auto', 'smart', 'fast_direct', 'team'],
          description: 'Execution mode (default auto).',
        },
        autoWorktree: {
          type: 'boolean',
          description: 'Run inside an isolated Git worktree so changes can be reviewed before merging (default true for bound Git workspaces).',
        },
        requirePlanApproval: {
          type: 'boolean',
          description: 'Pause after planning so the user can review and approve the plan before file writes.',
        },
        allowPayg: {
          type: 'boolean',
          description: 'Allow pay-as-you-go API accounts (default false).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'mesh_resume',
    description: 'Resume a paused, interrupted, or quota-exhausted MESH run from its saved checkpoint without re-running completed steps. With autoFailover=true (default), automatically switches the blocked seat to another available non-paid teammate or connected subscription/local account.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Exact MESH project ID.' },
        project: { type: 'string', description: 'Project name (used if projectId is omitted).' },
        workspace: { type: 'string', description: 'Workspace directory path (used if projectId is omitted).' },
        runId: { type: 'string', description: 'Optional specific run ID; defaults to the latest paused/interrupted/stopped run.' },
        autoFailover: { type: 'boolean', description: 'Automatically hand off blocked seat to another available non-paid account/teammate (default true).' },
        force: { type: 'boolean', description: 'Force resume even when quota status is unknown (default false).' },
        allowPayg: { type: 'boolean', description: 'Permit already authorized pay-as-you-go project members on this resume only. Defaults to false.' },
        extraTokens: { type: 'number', description: 'Optional additional token budget to add before resuming.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'mesh_status',
    description: 'Check live run status, active tasks, blockers, pending approvals, and recent events for a MESH project.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Exact MESH project ID.' },
        project: { type: 'string', description: 'Project name (used if projectId is omitted).' },
        workspace: { type: 'string', description: 'Workspace directory path (used if projectId is omitted).' },
        full: fullHandoffOption,
      },
      additionalProperties: false,
    },
  },
  {
    name: 'mesh_deliverable',
    description: 'Read the latest deliverable summary, changed files list, test verification evidence, and isolated worktree status for a MESH project run.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Exact MESH project ID.' },
        project: { type: 'string', description: 'Project name (used if projectId is omitted).' },
        workspace: { type: 'string', description: 'Workspace directory path (used if projectId is omitted).' },
        runId: { type: 'string', description: 'Optional run ID; defaults to latest run.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'mesh_steer',
    description: 'Send a mid-run steering instruction or correction to a currently RUNNING MESH run.',
    inputSchema: {
      type: 'object',
      required: ['text'],
      properties: {
        projectId: { type: 'string', description: 'Exact MESH project ID.' },
        project: { type: 'string', description: 'Project name (used if projectId is omitted).' },
        workspace: { type: 'string', description: 'Workspace directory path (used if projectId is omitted).' },
        runId: { type: 'string', description: 'Optional run ID; defaults to latest running run.' },
        text: { type: 'string', description: 'Steering instruction text.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'mesh_worktree_action',
    description: 'Preview, merge, preserve, or discard a run isolated Git worktree. Always preview and confirm with the user before calling merge or discard.',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        projectId: { type: 'string', description: 'Exact MESH project ID.' },
        project: { type: 'string', description: 'Project name (used if projectId is omitted).' },
        workspace: { type: 'string', description: 'Workspace directory path (used if projectId is omitted).' },
        runId: { type: 'string', description: 'Optional run ID; defaults to latest run.' },
        action: { type: 'string', enum: ['preview', 'merge', 'preserve', 'discard'] },
        force: { type: 'boolean', description: 'Only for discard when protected.' },
      },
      additionalProperties: false,
    },
  },
];

export function normalizeLoopbackMeshUrl(raw?: string): string {
  const input = String(raw || process.env.MESH_URL || 'http://127.0.0.1:41842').trim();
  const parsed = new URL(input);
  if (parsed.protocol !== 'http:') {
    throw new Error('MESH_URL must use http:// on loopback.');
  }
  if (parsed.hostname === 'localhost') {
    parsed.hostname = '127.0.0.1';
  }
  if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== '[::1]') {
    throw new Error('MESH MCP server only connects to local loopback MESH instances (127.0.0.1).');
  }
  return parsed.origin;
}

export function createMeshMcpHandler(options?: { meshUrl?: string; fetchImpl?: typeof fetch }) {
  const baseUrl = normalizeLoopbackMeshUrl(options?.meshUrl);
  const doFetch = options?.fetchImpl ?? fetch;

  async function meshApi(path: string, body?: Record<string, unknown>): Promise<unknown> {
    const res = await doFetch(`${baseUrl}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: body === undefined
        ? { Accept: 'application/json' }
        : { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(25_000),
    });
    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = { raw: text };
    }
    if (!res.ok) {
      const msg = (parsed && typeof parsed === 'object' && 'error' in parsed && typeof (parsed as { error?: unknown }).error === 'string')
        ? (parsed as { error: string }).error
        : `MESH API HTTP ${res.status}`;
      const err = new Error(msg) as Error & { status?: number; payload?: unknown };
      err.status = res.status;
      err.payload = parsed;
      throw err;
    }
    return parsed;
  }

  async function resolveProjectId(args: Record<string, unknown>): Promise<{ projectId: string; handoff?: HandoffContext }> {
    const directId = typeof args.projectId === 'string' ? args.projectId.trim() : '';
    if (directId) return { projectId: directId };
    const qs = new URLSearchParams();
    if (typeof args.project === 'string' && args.project.trim()) qs.set('project', args.project.trim());
    if (typeof args.workspace === 'string' && args.workspace.trim()) qs.set('workspace', args.workspace.trim());
    if (!qs.toString()) {
      throw new Error('请提供 projectId、project（项目名）或 workspace（工作目录路径）。');
    }
    const found = await meshApi(`/api/handoff?${qs.toString()}`) as HandoffContext & { matched?: boolean };
    const pid = found?.project?.id;
    if (!pid) throw new Error('未能匹配到对应 MESH 项目。');
    // Only the lookup route adds "matched". Keep the project status response consistent by ID and name.
    const { matched: _matched, ...handoff } = found;
    return { projectId: pid, handoff };
  }

  async function callTool(name: string, args: Record<string, unknown> = {}): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
    try {
      if (name === 'mesh_list_projects') {
        const state = await meshApi('/api/state') as {
          projects?: Array<{ id: string; name: string; goal: string; workMode?: string; workspaceDir?: string | null }>;
          blockers?: unknown[];
        };
        const projects = Array.isArray(state?.projects) ? state.projects : [];
        const wsFilter = typeof args.workspace === 'string' ? args.workspace.trim().toLowerCase().replace(/\\/g, '/') : '';
        const items = projects.map(p => {
          const normWs = String(p.workspaceDir ?? '').toLowerCase().replace(/\\/g, '/');
          return {
            id: p.id,
            name: p.name,
            goal: p.goal,
            workMode: p.workMode ?? 'chat',
            workspaceDir: p.workspaceDir ?? null,
            workspaceMatch: Boolean(wsFilter && normWs && (normWs === wsFilter || wsFilter.startsWith(normWs + '/') || normWs.startsWith(wsFilter + '/'))),
          };
        });
        return {
          content: [{ type: 'text', text: JSON.stringify({ meshUrl: baseUrl, count: items.length, projects: items, activeBlockersCount: state?.blockers?.length ?? 0 }, null, 2) }],
        };
      }

      if (name === 'mesh_handoff_context') {
        const qs = new URLSearchParams();
        if (typeof args.projectId === 'string' && args.projectId.trim()) qs.set('projectId', args.projectId.trim());
        if (typeof args.project === 'string' && args.project.trim()) qs.set('project', args.project.trim());
        if (typeof args.workspace === 'string' && args.workspace.trim()) qs.set('workspace', args.workspace.trim());
        if (args.refreshQuota === true) qs.set('refresh', '1');
        if (!qs.toString()) {
          throw new Error('请至少提供 projectId、project 或 workspace 之一，或先调用 mesh_list_projects。');
        }
        const ctx = await meshApi(`/api/handoff?${qs.toString()}`) as HandoffContext;
        return { content: [{ type: 'text', text: JSON.stringify(args.full === true ? ctx : compactHandoffContext(ctx)) }] };
      }

      if (name === 'mesh_dispatch') {
        const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
        if (!prompt) throw new Error('prompt 不能为空。');
        const { projectId } = await resolveProjectId(args);
        if (args.customTokenBudget !== undefined && !(typeof args.customTokenBudget === 'number'
            && Number.isSafeInteger(args.customTokenBudget) && args.customTokenBudget >= 0)) {
          throw new Error('customTokenBudget 必须是非负整数，0 表示无上限。');
        }
        const payload: Record<string, unknown> = {
          prompt,
          ...(typeof args.customTokenBudget === 'number' ? { customTokenBudget: args.customTokenBudget } : {}),
          allowPayg: args.allowPayg === true,
          ...(typeof args.permissionLevel === 'string' ? { permissionLevel: args.permissionLevel } : {}),
          ...(typeof args.budgetTier === 'string' ? { budgetTier: args.budgetTier } : {}),
          ...(typeof args.executionMode === 'string' ? { executionMode: args.executionMode } : {}),
          ...(typeof args.autoWorktree === 'boolean' ? { autoWorktree: args.autoWorktree } : {}),
          ...(args.requirePlanApproval === true ? { requirePlanApproval: true } : {}),
        };
        const res = await meshApi(`/api/projects/${encodeURIComponent(projectId)}/runs`, payload);
        return {
          content: [{ type: 'text', text: JSON.stringify({ dispatched: true, projectId, run: res }, null, 2) }],
        };
      }

      if (name === 'mesh_resume') {
        const { projectId } = await resolveProjectId(args);
        const payload: Record<string, unknown> = {
          autoFailover: args.autoFailover !== false,
          ...(typeof args.runId === 'string' && args.runId.trim() ? { runId: args.runId.trim() } : {}),
          ...(args.force === true ? { force: true } : {}),
          allowPayg: args.allowPayg === true,
          ...(typeof args.extraTokens === 'number' ? { extraTokens: args.extraTokens } : {}),
        };
        const res = await meshApi(`/api/projects/${encodeURIComponent(projectId)}/handoff/resume`, payload);
        return {
          content: [{ type: 'text', text: JSON.stringify({ resumed: true, projectId, result: res }, null, 2) }],
        };
      }

      if (name === 'mesh_status') {
        const { projectId, handoff } = await resolveProjectId(args);
        // A name/workspace lookup already fetched the same live handoff as the ID-based route.
        const ctx = handoff?.progress ? handoff : await meshApi(`/api/projects/${encodeURIComponent(projectId)}/handoff`) as HandoffContext;
        return { content: [{ type: 'text', text: JSON.stringify(args.full === true ? ctx : compactHandoffContext(ctx)) }] };
      }

      if (name === 'mesh_deliverable') {
        const { projectId } = await resolveProjectId(args);
        const projectPath = '/api/projects/' + encodeURIComponent(projectId);
        const snap = await meshApi(projectPath) as { runs?: Array<{ id: string; state: string; artifact?: string }> };
        const runId = (typeof args.runId === 'string' && args.runId.trim()) || snap.runs?.[0]?.id;
        if (!runId) throw new Error('该项目暂无运行记录。');
        const run = snap.runs?.find(row => row.id === runId);
        const base = projectPath + '/runs/' + encodeURIComponent(runId);
        const [deliverables, worktree] = await Promise.all([
          meshApi(base + '/deliverables') as Promise<Array<{ versionNo: number }>>,
          meshApi(base + '/worktree').catch((err: Error & { payload?: { code?: string } }) => {
            if (err.payload?.code === 'WORKTREE_NOT_FOUND') return null;
            throw err;
          }),
        ]);
        const latest = deliverables[0];
        const version = latest ? await meshApi(base + '/deliverables/' + latest.versionNo) as {
          changedFiles: unknown[]; testEvidence: unknown; summary: string;
        } : null;
        const result = {
          projectId, runId, state: run?.state ?? null, summary: run?.artifact || version?.summary || null,
          changedFiles: version?.changedFiles ?? [], testEvidence: version?.testEvidence ?? null,
          deliverables, worktree,
        };
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      }

      if (name === 'mesh_steer') {
        const text = typeof args.text === 'string' ? args.text.trim() : '';
        if (!text) throw new Error('text 不能为空。');
        const { projectId } = await resolveProjectId(args);
        let runId = typeof args.runId === 'string' ? args.runId.trim() : '';
        if (!runId) {
          const snap = await meshApi(`/api/projects/${encodeURIComponent(projectId)}`) as { runs?: Array<{ id: string; state: string }> };
          runId = snap?.runs?.find(r => r.state === 'RUNNING')?.id ?? '';
        }
        if (!runId) throw new Error('当前项目没有正在运行的轮次，无法发送纠偏。');
        const res = await meshApi(`/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/steer`, { text });
        return {
          content: [{ type: 'text', text: JSON.stringify({ steered: true, projectId, runId, result: res }, null, 2) }],
        };
      }

      if (name === 'mesh_worktree_action') {
        const action = typeof args.action === 'string' ? args.action.trim() : '';
        if (!['preview', 'merge', 'preserve', 'discard'].includes(action)) {
          throw new Error('action 必须为 preview、merge、preserve 或 discard。');
        }
        const { projectId } = await resolveProjectId(args);
        let runId = typeof args.runId === 'string' ? args.runId.trim() : '';
        if (!runId) {
          const snap = await meshApi(`/api/projects/${encodeURIComponent(projectId)}`) as { runs?: Array<{ id: string }> };
          runId = snap?.runs?.[0]?.id ?? '';
        }
        if (!runId) throw new Error('该项目暂无运行记录。');
        const res = await meshApi(
          `/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/worktree/${action}`,
          action === 'discard' && args.force === true ? { force: true } : {},
        );
        return {
          content: [{ type: 'text', text: JSON.stringify({ projectId, runId, action, result: res }, null, 2) }],
        };
      }

      throw new Error(`Unknown tool: ${name}`);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const extra = (error as { payload?: unknown })?.payload;
      return {
        isError: true,
        content: [{
          type: 'text',
          text: extra ? `${msg}\n${JSON.stringify(extra, null, 2)}` : msg,
        }],
      };
    }
  }

  async function handleRpc(req: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    const id = req.id;
    const isNotification = id === undefined;
    const method = String(req.method ?? '');

    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return null;
    }
    if (method === 'initialize') {
      const clientProto = typeof req.params?.protocolVersion === 'string' ? req.params.protocolVersion : '2024-11-05';
      return {
        jsonrpc: '2.0',
        id: id ?? null,
        result: {
          protocolVersion: clientProto,
          capabilities: { tools: {} },
          serverInfo: {
            name: 'mesh-local-mcp',
            version: platformVersion().replace(/^v/, ''),
          },
          instructions: MCP_INSTRUCTIONS,
        },
      };
    }
    if (method === 'ping') {
      return { jsonrpc: '2.0', id: id ?? null, result: {} };
    }
    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id: id ?? null, result: { tools: MESH_MCP_TOOLS } };
    }
    if (method === 'tools/call') {
      const toolName = typeof req.params?.name === 'string' ? req.params.name : '';
      const toolArgs = (req.params?.arguments && typeof req.params.arguments === 'object' && !Array.isArray(req.params.arguments))
        ? req.params.arguments as Record<string, unknown>
        : {};
      const result = await callTool(toolName, toolArgs);
      return { jsonrpc: '2.0', id: id ?? null, result };
    }
    if (isNotification) return null;
    return {
      jsonrpc: '2.0',
      id: id ?? null,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  }

  return { baseUrl, handleRpc, callTool };
}

function startStdioServer() {
  const handler = createMeshMcpHandler();
  let buffer = Buffer.alloc(0);
  let framingMode: 'unknown' | 'content-length' | 'ndjson' = 'unknown';

  const sendMessage = (payload: JsonRpcResponse) => {
    const json = JSON.stringify(payload);
    if (framingMode === 'content-length') {
      const bytes = Buffer.byteLength(json, 'utf8');
      process.stdout.write(`Content-Length: ${bytes}\r\n\r\n${json}`);
    } else {
      process.stdout.write(`${json}\n`);
    }
  };

  const processMessage = async (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    let parsed: JsonRpcRequest;
    try {
      parsed = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      sendMessage({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    const resp = await handler.handleRpc(parsed);
    if (resp) sendMessage(resp);
  };

  let chain = Promise.resolve();
  const enqueue = (raw: string) => {
    chain = chain.then(() => processMessage(raw)).catch(err => {
      process.stderr.write(`[mesh-mcp] error: ${err instanceof Error ? err.message : String(err)}\n`);
    });
  };

  process.stdin.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length > 0) {
      if (framingMode === 'unknown') {
        const preview = buffer.subarray(0, Math.min(32, buffer.length)).toString('utf8').trimStart();
        if (!preview) {
          buffer = Buffer.alloc(0);
          return;
        }
        if (/^Content-Length:/i.test(preview)) {
          framingMode = 'content-length';
        } else if (preview.startsWith('{')) {
          framingMode = 'ndjson';
        } else {
          return;
        }
      }

      if (framingMode === 'content-length') {
        const headerEnd = buffer.indexOf('\r\n\r\n');
        if (headerEnd === -1) return;
        const headerText = buffer.subarray(0, headerEnd).toString('utf8');
        const match = headerText.match(/Content-Length:\s*(\d+)/i);
        if (!match) {
          buffer = buffer.subarray(headerEnd + 4);
          continue;
        }
        const len = Number(match[1]);
        const bodyStart = headerEnd + 4;
        if (buffer.length < bodyStart + len) return;
        const bodyText = buffer.subarray(bodyStart, bodyStart + len).toString('utf8');
        buffer = buffer.subarray(bodyStart + len);
        enqueue(bodyText);
      } else {
        const nl = buffer.indexOf('\n');
        if (nl === -1) return;
        const line = buffer.subarray(0, nl).toString('utf8');
        buffer = buffer.subarray(nl + 1);
        enqueue(line);
      }
    }
  });
}

if (import.meta.main) {
  startStdioServer();
}
