import { spawn } from 'node:child_process';
import { externalStatus } from './external.ts';

export type CapabilitySupport = 'native' | 'platform' | 'partial' | 'unsupported';

export type HarnessDomainKey =
  | 'models_session'
  | 'workspace_tools'
  | 'agent_orchestration'
  | 'instructions_extensions'
  | 'permissions_audit'
  | 'replay_compare';

export type HarnessDomainInfo = {
  key: HarnessDomainKey;
  title: string;
  items: string[];
};

export type HarnessEntry = {
  id: string;
  name: string;
  kind: 'cli' | 'api' | 'local' | 'builtin' | 'harness';
  // What the entry is, kept apart on purpose: a model API (DeepSeek API, MiniMax API) is not an agent harness.
  // ACP harnesses (DeepSeek Harness, MiniMax Code) never run on the host; their status comes from the MESH-Probe preflight.
  category: 'cli_agent' | 'model_api' | 'local_model' | 'acp_harness';
  status: string;
  version: string | null;
  billingMode: 'subscription' | 'api' | 'local';
  promptCacheSupport: boolean;
  uniqueFeatures: string[];
  domains: Record<HarnessDomainKey, { level: CapabilitySupport; summary: string }>;
};

export const HARNESS_DOMAINS: HarnessDomainInfo[] = [
  { key: 'models_session', title: '模型与会话', items: ['多模型接入', '模型切换', '历史记录', '上下文压缩', '暂停与恢复'] },
  { key: 'workspace_tools', title: '全机工具与联网', items: ['全机文件浏览/读写/补丁', '任意目录终端与 Git', '互联网实时搜索', '网页正文抓取', '本地浏览器渲染/打开/截图'] },
  { key: 'agent_orchestration', title: 'Agent 编排', items: ['任务拆分', '委派', '并发', '取消/暂停', '失败重试', '结果汇总'] },
  { key: 'instructions_extensions', title: '指令与扩展', items: ['项目级指令', '成员专属私信', '工具协议', '按任务注入上下文'] },
  { key: 'permissions_audit', title: '权限与运行记录', items: ['三级权限', '沙箱与命令分类', '逐次审批卡片', '调用与日志记录', 'Token 预算'] },
  { key: 'replay_compare', title: '回放与对比', items: ['固定任务集回放', '结果断言', '运行回放', '模型与配置对比'] },
];

const versionCache = new Map<string, { version: string | null; at: number }>();

function probeCliVersion(exe: string): Promise<string | null> {
  const cached = versionCache.get(exe);
  if (cached && Date.now() - cached.at < 60_000) return Promise.resolve(cached.version);
  return new Promise(resolve => {
    const child = spawn(exe, ['--version'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const timer = setTimeout(() => { child.kill(); resolve(null); }, 3500);
    child.stdout.setEncoding('utf8').on('data', c => { if (out.length < 512) out += c; });
    child.stderr.setEncoding('utf8').on('data', c => { if (out.length < 512) out += c; });
    child.once('error', () => { clearTimeout(timer); versionCache.set(exe, { version: null, at: Date.now() }); resolve(null); });
    child.once('close', code => {
      clearTimeout(timer);
      const line = out.trim().split(/\r?\n/)[0]?.trim() || null;
      const version = code === 0 && line ? line.slice(0, 60) : null;
      versionCache.set(exe, { version, at: Date.now() });
      resolve(version);
    });
  });
}

const HARNESS_PROFILES: Record<string, {
  billingMode: 'subscription' | 'api' | 'local';
  promptCacheSupport: boolean;
  uniqueFeatures: string[];
  cliExe?: string;
}> = {
  codex: {
    billingMode: 'subscription',
    promptCacheSupport: true,
    cliExe: 'codex',
    uniqueFeatures: ['ChatGPT 订阅额度查询', '推理强度档位（低/中/高）', '原生 cached_input_tokens 统计'],
  },
  antigravity: {
    billingMode: 'subscription',
    promptCacheSupport: true,
    cliExe: 'agy',
    uniqueFeatures: ['官方多模型窗口实时额度', '多档位思考预算切换', '临时会话自动清理'],
  },
  'grok-build': {
    billingMode: 'subscription',
    promptCacheSupport: false,
    uniqueFeatures: ['Grok Build 订阅登录', '文本模式，客户端工具关闭'],
  },
  'claude-code': {
    billingMode: 'subscription',
    promptCacheSupport: true,
    cliExe: 'claude',
    uniqueFeatures: ['Anthropic Prompt Cache 命中统计', 'Sonnet/Opus/Haiku 快捷切换', 'CLI 授权免密钥'],
  },
  'openai-api': {
    billingMode: 'api',
    promptCacheSupport: true,
    uniqueFeatures: ['Responses API 自动前缀缓存', '按 1M Token 精确费用估算', '全系列模型接入'],
  },
  'anthropic-api': {
    billingMode: 'api',
    promptCacheSupport: true,
    uniqueFeatures: ['长上下文精确缓存统计', '按量费用独立核算'],
  },
  'gemini-api': {
    billingMode: 'api',
    promptCacheSupport: true,
    uniqueFeatures: ['Flash 轻量低成本路由', 'cachedContentTokenCount 统计'],
  },
  'deepseek-api': {
    billingMode: 'api',
    promptCacheSupport: true,
    uniqueFeatures: ['高性价比缓存命中统计', '低成本代码修改'],
  },
  // Not APIs: MESH sends no metered request and books no per-call cost for them.
  'deepseek-harness': {
    billingMode: 'subscription',
    promptCacheSupport: false,
    uniqueFeatures: ['官方 ACP profile（dsh --profile acp）', '只在 MESH-Probe 隔离副本内运行', '模型取自隔离运行时 ACP configOptions（id=model），经 session/set_config_option 设置'],
  },
  'minimax-code': {
    billingMode: 'subscription',
    promptCacheSupport: false,
    uniqueFeatures: ['官方 ACP 入口（mcode acp）', 'MiniMax-M4 等模型经 session/set_model 选择', '只在 MESH-Probe 隔离副本内运行'],
  },
};

function buildDomains(billingMode: 'subscription' | 'api' | 'local', hasCache: boolean): HarnessEntry['domains'] {
  return {
    models_session: {
      level: 'native',
      summary: hasCache ? '多模型切换、滚动摘要压缩、暂停续跑、支持缓存统计' : '多模型切换、滚动摘要压缩、暂停续跑',
    },
    workspace_tools: {
      level: 'platform',
      summary: '全机 Harness 托管：全电脑文件浏览/读写/补丁、任意目录终端与 Git、互联网搜索、网页抓取与本地浏览器操控',
    },
    agent_orchestration: {
      level: 'platform',
      summary: '统一任务 ID 追踪、2 路并发、自动返工、跨服务额度交接',
    },
    instructions_extensions: {
      level: 'platform',
      summary: '项目级指令注入、成员隔离私信、按任务注入最小上下文',
    },
    permissions_audit: {
      level: 'platform',
      summary: billingMode === 'subscription'
        ? '三级权限、逐次审批卡片、服务端校验、订阅额度 + Token 预算管控'
        : '三级权限、逐次审批卡片、服务端校验、Token 预算 + 费用分离核算',
    },
    replay_compare: {
      level: 'platform',
      summary: '一键回放历史任务、多运行配置/用量/耗时/成果对比',
    },
  };
}

export function harnessCapabilities(id: string, kind: HarnessEntry['kind']) {
  const { billingMode, promptCacheSupport, uniqueFeatures } = HARNESS_PROFILES[id]
    ?? { billingMode: 'api' as const, promptCacheSupport: false, uniqueFeatures: [] };
  const domains = buildDomains(billingMode, promptCacheSupport);
  if (id === 'grok-build') {
    domains.models_session = { level: 'platform', summary: 'MESH 管理对话上下文，通过 Grok Build CLI 收发文本' };
    domains.workspace_tools = { level: 'platform', summary: '仅可请求 MESH 代为执行本次获准的操作，客户端工具关闭' };
  } else if (id === 'antigravity') {
    domains.workspace_tools = { level: 'platform', summary: '按本次权限和实际运行模式使用工具，回退后仅可请求获准的 MESH 平台操作' };
  } else if (kind === 'harness') {
    // Claimed only as far as the code goes: native tools act on an isolated copy and need same-build probe evidence.
    domains.workspace_tools = { level: 'partial', summary: '仅在 MESH-Probe 隔离副本内使用原生工具；写回须同版本边界实测证据并经 MESH 校验，无宿主终端、无全机访问' };
  }
  return { billingMode, promptCacheSupport, uniqueFeatures, domains };
}

export async function harnessMatrix(): Promise<{ domains: HarnessDomainInfo[]; harnesses: HarnessEntry[] }> {
  const clients = await externalStatus();
  const [codexVer, agyVer, claudeVer] = await Promise.all([
    probeCliVersion('codex'),
    probeCliVersion('agy'),
    probeCliVersion('claude'),
  ]);
  const versions: Record<string, string | null> = {
    codex: codexVer,
    antigravity: agyVer,
    'claude-code': claudeVer,
  };

  const harnesses: HarnessEntry[] = clients.map(c => {
    return {
      id: c.id,
      name: c.name,
      kind: c.kind,
      category: c.kind === 'cli' ? 'cli_agent' as const : c.kind === 'harness' ? 'acp_harness' as const : 'model_api' as const,
      // An ACP harness is shown connected only when the MESH-Probe preflight and evidence allow execution.
      status: c.status,
      version: versions[c.id] ?? null,
      ...harnessCapabilities(c.id, c.kind),
    };
  });

  harnesses.push({
    id: 'ollama',
    name: '本机 Ollama',
    kind: 'local',
    category: 'local_model',
    status: 'local',
    version: null,
    billingMode: 'local',
    promptCacheSupport: false,
    uniqueFeatures: ['100% 本机离线推理', '零云端费用', '自定义本地端口'],
    domains: buildDomains('local', false),
  });

  return { domains: HARNESS_DOMAINS, harnesses };
}
