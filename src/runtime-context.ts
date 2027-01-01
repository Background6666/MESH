import { execFileSync } from 'node:child_process';
import manifest from '../package.json' with { type: 'json' };
import type { WorkMode } from './types.ts';
import { resolveWorkspaceGitExecutable } from './workspace.ts';

type RuntimeInput = {
  version: string;
  workMode: WorkMode;
  workspaceDir: string | null;
};

type GitState =
  | { status: 'unbound' | 'unavailable' }
  | { status: 'clean' | 'dirty'; branch: string | null; head: string | null };

const platform = /(?:\bMESH\b(?:\s*[·・]\s*脉思)?|脉思|\bAI\s*Studio\b|本平台|这个平台|当前平台|平台自身|应用自身|你们的平台|你自己)/iu;
const action = /(?:升级|更新|改版|打包|发布|部署|迭代|修改|改动|改造|开发|修复|实现|重构|添加|增加|新增|加(?:入|上|个|一个)|\b(?:upgrade|update|release|deploy|modify|implement|fix|refactor|add|build)\b)/iu;
const platformTarget = /(?:代码|源码|功能|界面|应用|客户端|服务端|后端|前端|版本|设置|存储|数据库|\b(?:code|feature|version|UI|app|settings)\b)/iu;
const actionBeforePlatform = new RegExp(`${action.source}\\s*(?:(?:一下|下|一下这个|最新版的?|新版的?|the|this)\\s*)?${platform.source}`, 'iu');
const actionForPlatform = new RegExp(`${action.source}\\b[^.!?]{0,80}\\b(?:to|for|of)\\s+(?:the\\s+)?${platform.source}`, 'iu');

export function platformVersion(): string {
  return process.env.AI_STUDIO_RELEASE || `v${manifest.version}`;
}

export function requestsPlatformUpgrade(message: string): boolean {
  return message.split(/[，,。；;！!？?\n]/u).some(clause => {
    const mention = platform.exec(clause);
    if (!mention || !action.test(clause)) return false;
    const before = clause.slice(0, mention.index);
    const after = clause.slice(mention.index + mention[0].length).trim();
    if (/^(?:(?:平台|应用)\s*)?(?:里面|里|中|内|上)(?:\s|的|执行|运行|工作|使用|完成|开发|修复|更新|升级|部署|发布|对|给|为|请|帮|$)/u.test(after)
      || /\b(?:in|inside|within|using)\s*$/iu.test(before)) return false;
    return actionBeforePlatform.test(clause) || actionForPlatform.test(clause)
      || action.test(after) || (platformTarget.test(after) && action.test(before));
  });
}

export const platformUpgradeReminder =
  '这项需求会修改 MESH · 脉思自身。请在独立 Git 开发副本中修改和验证，不要直接改动正式版。已授权的自迭代任务由桌面更新器在独立审查和完整门禁通过后安装，其他任务由用户选择更新。';

function inspectGit(workspaceDir: string | null): GitState {
  if (!workspaceDir) return { status: 'unbound' };

  try {
    const output = execFileSync(resolveWorkspaceGitExecutable(), ['status', '--porcelain=v2', '--branch', '--no-ahead-behind', '--untracked-files=normal'], {
      cwd: workspaceDir,
      encoding: 'utf8',
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
      maxBuffer: 256 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 1500,
      windowsHide: true,
    });
    const lines = output.split(/\r?\n/u);
    const branch = lines.find(line => line.startsWith('# branch.head '))?.slice(14);
    const head = lines.find(line => line.startsWith('# branch.oid '))?.slice(13);
    return {
      status: lines.some(line => /^[12u?] /u.test(line)) ? 'dirty' : 'clean',
      branch: branch && branch !== '(detached)' && branch !== '(unknown)' ? branch : null,
      head: head && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(head) ? head : null,
    };
  } catch {
    return { status: 'unavailable' };
  }
}

export function formatRuntimeContext(input: RuntimeInput, userMessage: string): string {
  const selfUpgrade = requestsPlatformUpgrade(userMessage);
  return [
    '以下运行时字段由 MESH · 脉思服务端生成，字段值来自当前运行环境。',
    JSON.stringify({
      platform: 'MESH · 脉思',
      version: input.version,
      workMode: input.workMode,
      workspaceDir: input.workspaceDir,
      git: inspectGit(input.workspaceDir),
      selfUpgrade,
    }),
    '涉及本平台自身的升级、开发或发布时，不要直接改动正式版。由桌面更新器根据用户授权执行升级。',
    ...(selfUpgrade ? [platformUpgradeReminder] : []),
  ].join('\n');
}
