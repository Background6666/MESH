import { agentProfile, agentVersion, defaultAgentCheckDeps } from './agent-check.ts';
import type { AgentCheckDeps } from './agent-check.ts';
import { agentSandboxConfig } from './agent-sandbox-config.ts';
import { inspectCliPreflight, wslHarnessTransport } from './agent-sandbox-wsl.ts';
import type { ProbeTransport } from './agent-harness.ts';

type DiagnosticDeps = Pick<AgentCheckDeps, 'locate' | 'version'> & {
  platform: NodeJS.Platform;
  env: Record<string, string | undefined>;
  transport(distro: string): Pick<ProbeTransport, 'call' | 'runnerHash'>;
};

// Only fixed text reaches the caller, including for untrusted runner output and process errors.
const messages = {
  disabled: ['隔离运行时检测已关闭。', '如需使用默认隔离环境，请取消 MESH_AGENT_SANDBOX 的关闭设置。'],
  unsupported: ['当前平台不支持 MESH 的 WSL 驱动。', '请在支持 WSL 2 的 Windows 环境中检测。'],
  invalid_config: ['隔离运行时配置格式无效。', '请检查 MESH_AGENT_SANDBOX 的 WSL 发行版设置。'],
  unavailable: ['无法完成 MESH-Probe 预检。', '请检查 WSL 2、隔离发行版和运行器能否启动，然后重试。'],
  wsl_missing: ['本机未找到 WSL 启动程序。', '请检查 WSL 2 安装和系统命令搜索路径。'],
  runner_missing: ['当前 MESH 缺少用于校验的运行器文件。', '请检查 MESH 安装是否完整，再重新检测。'],
  runner_mismatch: ['WSL 中的运行器与当前 MESH 版本不符。', '请更新隔离环境中的运行器后重新检测。'],
  hardening_failed: ['MESH-Probe 的隔离加固检查未通过。', '请检查挂载、用户权限、网络策略和代理后重试。'],
  invalid_preflight: ['MESH-Probe 的预检信息不完整或无效。', '请核对隔离运行器和构建完整性后重试。'],
  not_installed: ['WSL 隔离环境内未找到 Claude Code。', '请在隔离环境中安装与本机版本一致的 Claude Code。'],
  unsafe_build: ['WSL 中的 Claude Code 未通过文件权限检查。', '请检查隔离构建的 root 所有权及写入权限。'],
  not_signed_in: ['WSL 隔离环境内未检测到 Claude Code 登录凭据。', '请在该隔离环境内通过官方客户端登录。'],
  login_unknown: ['无法确认 WSL 内的 Claude Code 登录状态。', '请核对隔离运行器和官方客户端的登录状态。'],
  host_missing: ['本机未找到 Claude Code。', '请确认本机已安装 Claude Code 且 MESH 可以找到它。'],
  version_unknown: ['无法确认本机和 WSL 中的 Claude Code 版本。', '请检查两端能否读取版本号。'],
  version_mismatch: ['本机和 WSL 中的 Claude Code 版本不同，隔离实测结果无法用于本机。', '请先将两端版本对齐，再重新检测。'],
  ready_to_probe: ['预检通过，可申请边界实测。本次检查不验证登录有效性，也不授予执行权限。', '如需实测，请确认 7 项探测将消耗订阅额度。跨平台实测通过后，Windows 客户端最多授予只读权限。项目副本的原生工具另行核验隔离环境和订阅账号。'],
} as const;

function diagnostic(state: keyof typeof messages) {
  const [detail, action] = messages[state];
  return { state, detail, action };
}

// Host metadata uses the same built-in --version adapter as AgentChecks. No evidence store or run capability.
export async function diagnoseClaudeRuntime(deps: DiagnosticDeps = {
  platform: process.platform, env: process.env, transport: wslHarnessTransport,
  locate: defaultAgentCheckDeps.locate, version: defaultAgentCheckDeps.version,
}): Promise<{ state: string; detail: string; action: string }> {
  const config = agentSandboxConfig(deps.env, deps.platform);
  if (config.state !== 'configured') return diagnostic(config.state);
  const provider = 'claude-code';
  let transport: ReturnType<DiagnosticDeps['transport']>;
  try { transport = deps.transport(config.distro); }
  catch (error) {
    // Constructing the transport reads the reference runner. WSL has not started yet.
    return diagnostic((error as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'runner_missing' : 'unavailable');
  }
  let result: Awaited<ReturnType<typeof inspectCliPreflight>>;
  try { result = await inspectCliPreflight(transport, provider); }
  catch (error) {
    const failure = error as NodeJS.ErrnoException;
    return diagnostic(failure?.code === 'ENOENT' && failure.path === 'wsl.exe' ? 'wsl_missing' : 'unavailable');
  }
  if (result.state !== 'checked') return diagnostic(result.state);
  if (result.signedIn === false) return diagnostic('not_signed_in');
  if (result.signedIn !== true) return diagnostic('login_unknown');
  const isolated = typeof result.build.version === 'string' && agentVersion(result.build.version);
  if (!isolated) return diagnostic('version_unknown');
  try {
    const executable = await deps.locate(agentProfile(provider));
    if (!executable) return diagnostic('host_missing');
    const local = agentVersion(await deps.version(executable));
    if (!local) return diagnostic('version_unknown');
    return diagnostic(local === isolated ? 'ready_to_probe' : 'version_mismatch');
  } catch { return diagnostic('version_unknown'); }
}
