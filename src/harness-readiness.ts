import { StudioError, isHarnessProvider } from './types.ts';
import type { HarnessProvider } from './types.ts';
import type { AcpHarnessRoute, AcpHarnessAvailability } from './harness-route.ts';

type Availability = Omit<AcpHarnessAvailability, 'state'> & {state: AcpHarnessAvailability['state'] | 'unavailable'};
const missingSandbox = 'MESH-Probe 隔离运行时未启用。';
const dsh = 'deepseek-harness';

// The Windows client may supply a list of names but is never a fallback execution environment.
export function combineAcpRoutes(sandbox: AcpHarnessRoute | null, host: Pick<AcpHarnessRoute,'catalog'>,
  hasEvidence: (provider: string) => boolean): AcpHarnessRoute {
  return {
    availability: async (provider, signal) => sandbox
      ? sandbox.availability(provider, signal) : {state:'sandbox',level:'refused',reason:missingSandbox},
    catalog: async (provider, signal) => {
      if (provider === dsh && (!sandbox || !hasEvidence(provider))) return { ...await host.catalog(provider,signal), catalogSource:'windows' as const };
      if (!sandbox) throw new StudioError('MODEL_OFFLINE', missingSandbox);
      return sandbox.catalog(provider,signal);
    },
    run: async (provider, input) => {
      if (!sandbox) throw new StudioError('HARNESS_DENIED', missingSandbox, {stage:'sandbox'});
      return sandbox.run(provider,input);
    },
  };
}

export function describeAcp(provider: string, value: Availability, hostInstalled: boolean) {
  const hostCatalogAvailable = provider === dsh && hostInstalled;
  const name = provider === dsh ? 'DSH' : 'MiniMax Code';
  const runtimeLevel = value.state === 'ready' ? value.level : 'refused';
  const canReadOnly = runtimeLevel === 'read_only' || runtimeLevel === 'execute';
  const canWriteBack = runtimeLevel === 'execute';
  const runtimeState = value.state === 'ready' && !canReadOnly ? 'needs_probe' : value.state;
  const nextAction = ({
    unavailable: '请先启动并配置 MESH-Probe 隔离运行时。',
    sandbox: '请检查 MESH-Probe 启动状态、运行器版本和隔离预检。',
    not_installed: '先在 MESH-Probe 安装 Linux 版 ' + name + ' 和官方 ACP 启动清单。重新检测不会自动安装。',
    manifest: '请修复 MESH-Probe 中 ' + name + ' 的 ACP 清单，核对来源、参数和 root 所有权。',
    not_signed_in: '请在 MESH-Probe 内使用 ' + name + ' 官方登录，Windows 登录不会自动转移。登录后再运行实测。',
    needs_probe: provider === dsh ? '当前构建缺少有效证据。请在账号页选择「付费实测」。普通刷新免费，不能授予权限。' : '请在「Agent 检测」为 MESH-Probe 中的当前构建运行实测。普通检测不消耗额度，也不授予权限。',
    ready: canWriteBack ? '' : 'MESH-Probe 已通过只读检测，项目写回仍需完整实测和项目授权。',
  })[runtimeState];
  const runtimeReason = [hostCatalogAvailable && !canReadOnly ? 'Windows 的 ACP 只列出模型。以下状态仅适用于工具任务，纯文本通道单独检测。' : '',value.reason,nextAction]
    .filter(Boolean).join(' ');
  return { runtimeState, runtimeReason, runtimeLevel, canReadOnly, canWriteBack, hostCatalogAvailable, nextAction,
    billingType: provider === dsh ? 'payg' : 'subscription', allowedWhenPaygDisabled: provider !== dsh,
    canRunWithoutPayg: provider !== dsh && canReadOnly };
}

// Keep both gates. A live preflight can explain an inventory refusal, never turn it into a pass.
type Gate = (provider:string, need:'read_only'|'execute') => Promise<void>;
export function guardAcp(gate: Gate, inspect: (provider:HarnessProvider)=>Promise<Availability>, hostInstalled:()=>boolean): Gate {
  return async (provider,need) => {
    try { await gate(provider,need); }
    catch (error) {
      if (!isHarnessProvider(provider) || (error as {code?:string})?.code !== 'AGENT_UNVERIFIED') throw error;
      const report = describeAcp(provider, await inspect(provider), hostInstalled());
      if (need === 'read_only' ? report.canReadOnly : report.canWriteBack) throw error;
      const name = provider === dsh ? 'DeepSeek Harness (DSH)' : 'MiniMax Code';
      throw new StudioError('AGENT_UNVERIFIED', name + ' 没有通过' + (need === 'read_only' ? '只读' : '可执行')
        + '所需的检测，MESH 拒绝调用：' + report.runtimeReason, {provider,need,stage:report.runtimeState,nextAction:report.nextAction});
    }
  };
}
