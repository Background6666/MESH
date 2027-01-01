import { request } from 'node:http';
import { roleNames, StudioError } from './types.ts';
import type { Model, ModelContext, ModelResponse, Provider } from './types.ts';
import { completeExternal, configuredExternalModel, effectiveCliToolMode } from './external.ts';
import { externalProviders, isExternalProvider } from './types.ts';

export interface ModelAdapter {
  check(model: Model): Promise<void>;
  complete(model: Model, context: ModelContext): Promise<ModelResponse>;
}

const roleInstructions = {
  GENERAL_LEADER: '统筹项目目标并安排简明分工；在最终回复用户时，直接用自然简洁的话回应用户并呈现结果，不要输出组织职位头衔、阶段计划、核验报告或内部思考过程。',
  REVIEWER: '依据项目目标和平台提供的后台实测日志独立审视成果，按要求的 JSON 格式给出正式的 APPROVE 或 REJECT 结论，不要求在给用户的回复中夹杂内部审计术语。',
  LEADER: '在本领域内给出简明清晰的任务拆解并分配给成员；收集成员真实产出与互通交流记录后，如实整合成可提交的领域成果。',
  PARTICIPANT: '直接完成交给你的任务并输出实际内容；当收到其他成员消息或需要向其他模型发送/回复消息时，请直接说出实际内容与回应，不要只写空泛的测试计划。',
};

function localRequest(model: Model, path: string, payload?: object, externalSignal?: AbortSignal): Promise<unknown> {
  if (externalSignal?.aborted) return Promise.reject(new StudioError('RUN_STOPPED', '已停止当前运行。'));
  const body = payload && JSON.stringify(payload);
  const timeoutSignal = AbortSignal.timeout(model.timeoutMs);
  const signal = externalSignal ? AbortSignal.any([timeoutSignal, externalSignal]) : timeoutSignal;
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1',
      port: model.port,
      path,
      method: body ? 'POST' : 'GET',
      agent: false,
      signal,
      headers: body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {},
    }, async (response) => {
      const status = response.statusCode ?? 0;
      if (status !== 200) {
        response.resume();
        const code = status === 502 || status === 503 ? 'MODEL_BUSY' : 'MODEL_HTTP';
        reject(new StudioError(code, `Ollama 返回 HTTP ${status}。`));
        return;
      }
      try {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of response) {
          size += chunk.length;
          if (size > 4 * 1024 * 1024) throw new StudioError('MODEL_RESPONSE', 'Ollama 响应超过 4 MB。');
          chunks.push(chunk);
        }
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (error) {
        if (externalSignal?.aborted) return reject(new StudioError('RUN_STOPPED', '已停止当前运行。'));
        reject(error instanceof StudioError ? error : new StudioError(
          timeoutSignal.aborted ? 'MODEL_TIMEOUT' : 'MODEL_RESPONSE',
          timeoutSignal.aborted ? 'Ollama 响应超时。' : 'Ollama 未返回可读取的 JSON。',
        ));
      }
    });
    req.on('error', (error: NodeJS.ErrnoException) => {
      if (externalSignal?.aborted) reject(new StudioError('RUN_STOPPED', '已停止当前运行。'));
      else if (timeoutSignal.aborted) reject(new StudioError('MODEL_TIMEOUT', 'Ollama 响应超时。'));
      else if (error.code === 'ECONNREFUSED') reject(new StudioError('MODEL_OFFLINE', '连接被拒绝。请检查 Ollama 是否开启及端口是否正确。'));
      else reject(new StudioError('MODEL_CONNECTION', '无法连接到本机 Ollama。'));
    });
    req.end(body);
  });
}

function localTag(tag: string) {
  return /^[a-z0-9][a-z0-9_.-]*(\/[a-z0-9][a-z0-9_.-]*)?(:[a-z0-9][a-z0-9_.-]*)?$/i.test(tag)
    && !/(^|[:/_-])cloud($|[:/_-])/i.test(tag);
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function tokenCount(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

async function verifyInstalledModel(model: Model) {
  if (!localTag(model.model)) throw new StudioError('MODEL_LOCAL_ONLY', '请输入已下载的本地 Ollama 模型标签。');
  const tag = model.model.includes(':') ? model.model : `${model.model}:latest`;
  const result = record(await localRequest(model, '/api/tags'));
  if (!Array.isArray(result.models)) throw new StudioError('MODEL_RESPONSE', 'Ollama 未返回本地模型列表。');

  const installed = result.models.map(record).find((entry) => entry.name === tag || entry.model === tag);
  if (!installed) throw new StudioError('MODEL_NOT_INSTALLED', `本机未找到 ${tag}。请先在 Ollama 下载模型。`);
  if (installed.remote_model || installed.remote_host || typeof installed.size !== 'number' || installed.size <= 0) {
    throw new StudioError('MODEL_LOCAL_ONLY', '这个模型没有可验证的本地权重。');
  }
  const info = record(await localRequest(model, '/api/show', { model: tag }));
  if (info.remote_model || info.remote_host || typeof record(info.model_info)['general.architecture'] !== 'string') {
    throw new StudioError('MODEL_LOCAL_ONLY', 'Ollama 未确认这个模型具有本地权重。');
  }
  return tag;
}

function systemInstructionFor(model: Model, member: ModelContext['member'], project: ModelContext['project'], permissionLevel?: ModelContext['permissionLevel'], budgetTier?: ModelContext['budgetTier']): string {
  const hasWorkspace = Boolean(project.workspaceDir);
  const stablePrefix = [
    `[AI Studio 稳定系统规则]`,
    `成员名称：${member.name}；组织职位：${roleNames[member.role]}；当前模型：${model.name}（${model.provider}/${model.model}）。`,
    `职责：${roleInstructions[member.role]}`,
    project.instructions ? `项目级指令：${project.instructions}` : '',
    budgetTier === 'lean' ? '预算档位：精简（请保持极简表达，先搜索再读必要行段，避免冗余复述）。' : '',
  ].filter(Boolean).join('\n');
  if (member.role === 'REVIEWER') {
    return `${stablePrefix}\n重要机制：你正在 AI Studio 全机多模型 Harness 中担任独立审查员${hasWorkspace ? `（默认目录：${project.workspaceDir}）` : ''}。请注意忽略底层 CLI 进程自带的临时 cwd 目录提示——AI Studio 后端会直接采集真实的磁盘文件更改 Diff、终端命令日志、联网检索与浏览器执行记录附在下方供你独立核验，请以这些真实记录为准输出要求格式的 JSON。`;
  }
  const permText = permissionLevel === 'full_access'
    ? '完全权限（满血模式 + 平台硬兜底：已放行原生工具、MCP/Skills 生态、文件读写、终端、Git 与联网，平台自动执行逐步快照、防冲突写锁与随时暂停保护）'
    : permissionLevel === 'workspace'
      ? (hasWorkspace ? `工作区（小范围工作：限定于 ${project.workspaceDir} 内自动读写、补丁、构建测试与本地 Git；联网/浏览器需审批）` : '工作区（小范围工作：自动读写、补丁、构建测试与本地 Git；联网/浏览器需审批）')
      : permissionLevel === 'research'
        ? '爬墙（搜集资料：只读本地文件 + 公开联网检索与网页抓取 + 官方原生联网搜索，共享资料库自动去重，禁止写入磁盘或执行命令）'
        : permissionLevel === 'custom'
          ? '自定义权限策略'
          : '只读（阅读：仅放行列目录、搜索、读文件与查看 Git；无写入、无联网、无终端命令）';
  const dirDesc = hasWorkspace
    ? `默认目录：${project.workspaceDir}${permissionLevel === 'full_access' ? '（当前为完全权限，可自由操作目录内全部原生工具与外部生态）' : ''}`
    : '未限定单一文件夹（自由工作台，可直接用绝对路径或 ~ 访问文件与目录）';
  return `${stablePrefix}\n重要机制（务必遵守）：\n1. AI Studio 后台会自动投递你的文本回复给上级或队友。\n2. 你运行在 AI Studio 多模型协作平台之上：${dirDesc}；当前权限挡位为「${permText}」。\n3. 如果平台将你运行在临时隔离目录，【绝不要】据此声称“未绑定目录”或“没有工具”——平台协议里的 <<<STUDIO_LIST>>> / <<<STUDIO_SEARCH>>> / <<<STUDIO_READ>>> / <<<STUDIO_EDIT>>> / <<<STUDIO_WRITE>>> / <<<STUDIO_DELETE>>> / <<<STUDIO_GIT>>> / <<<STUDIO_CMD>>> / <<<STUDIO_WEB_SEARCH>>> / <<<STUDIO_WEB_FETCH>>> / <<<STUDIO_BROWSER>>> 标签块会由后端真实执行并回传结果。\n4. 当处于完全权限（满血模式）并已在真实工作目录运行时，你可以直接使用你的原生文件、搜索、终端、联网与用户已安装的 MCP/Skills 生态完成任务；平台会在每步前后自动抓拍快照（支持一键回滚上一步）并把真实磁盘改动交由独立审查员核验。`;
}

const ollama: ModelAdapter = {
  async check(model) {
    await verifyInstalledModel(model);
  },
  async complete(model, context) {
    const tag = await verifyInstalledModel(model);
    const { member, project, prompt, permissionLevel, budgetTier, execution } = context;
    const result = record(await localRequest(model, '/api/chat', {
      model: tag,
      stream: false,
      messages: [
        { role: 'system', content: systemInstructionFor(model, member, project, permissionLevel, budgetTier) },
        { role: 'user', content: JSON.stringify({ projectGoal: project.goal, memberName: member.name, provider: model.provider, model: model.model, functionalIdentity: member.function, request: prompt }) },
      ],
      options: { temperature: model.temperature, num_predict: model.maxOutput },
    }, execution?.signal));
    const answer = record(result.message).content;
    if (result.done !== true || typeof answer !== 'string' || !answer.trim()) {
      throw new StudioError('MODEL_RESPONSE', 'Ollama 没有返回完整的正文。');
    }
    return { answer, input: tokenCount(result.prompt_eval_count), output: tokenCount(result.eval_count), cached: null };
  },
};

const mock: ModelAdapter = {
  async check() {},
  async complete(_model, { member, project, prompt }) {
    return {
      answer: [
        `[模拟] ${member.name} · ${roleNames[member.role]} · ${member.function}`,
        roleInstructions[member.role],
        `项目目标：${project.goal}`,
        `收到的测试请求：${prompt}`,
      ].join('\n'),
      input: 0,
      output: 0,
      cached: 0,
    };
  },
};

const external: ModelAdapter = {
  async check(model) {
    if (isExternalProvider(model.provider)) configuredExternalModel(model.provider, model.model);
  },
  async complete(model, { member, project, prompt, permissionLevel, budgetTier, execution }) {
    const effectiveMode = isExternalProvider(model.provider) && execution?.toolMode
      ? effectiveCliToolMode(model.provider, execution.toolMode, execution.projectOnly === true)
      : execution?.toolMode;
    const toolNote = effectiveMode === 'hybrid_native_search'
      ? '\n可用官方原生公开搜索。如果用了原生搜索，请附上公开来源 URL；平台标签仍可用于读取公开网页。'
      : effectiveMode === 'native_full' && execution?.projectOnly === true
        // Project-scoped: describe exactly what codexScopedFullConfig / the MESH-Probe route allow, not the host-wide set.
        ? `\n已开启项目内满血模式：可直接使用客户端原生文件读写和命令（以及客户端在本模式下开放的检索），只能写入当前项目副本；命令不能联网，不加载用户配置、MCP、插件、钩子或连接器${execution?.allowNativeSubagents ? '（已授权使用原生子代理）' : '（当前未授权衍生原生子代理，请单链路完成）'}。平台已记录本步快照，可随时暂停或一键回滚上一步。`
        : effectiveMode === 'native_full'
        ? `\n已开启完全权限满血模式${execution?.workDir ? `（当前真实工作目录：${execution.workDir}）` : ''}：可直接使用客户端原生文件/搜索/命令/联网及已安装的 MCP/Skills 生态完成任务${execution?.allowNativeSubagents ? '（已授权使用原生子代理）' : '（当前未授权衍生原生子代理，请单链路完成）'}。严禁越出平台分配的独占路径；平台已记录本步快照并支持随时暂停与一键回滚上一步。`
        : '';
    return completeExternal(model,
      systemInstructionFor(model, member, project, permissionLevel, budgetTier) + toolNote,
      JSON.stringify({ projectGoal: project.goal, memberName: member.name, provider: model.provider, model: model.model, functionalIdentity: member.function, request: prompt }),
      execution?.effort ?? member.effort, execution);
  },
};
export const adapters = { mock, ollama, ...Object.fromEntries(externalProviders.map(provider => [provider,external])) } as Record<Provider, ModelAdapter>;
