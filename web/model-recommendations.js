const profiles = {
  coding: { label: '编程开发', pattern: /编程|修程序|代码|开发|调试|工程|编写程序|重构|coding|develop|debug|backend|frontend|software/i },
  architecture: { label: '架构规划', pattern: /架构|规划|统筹|设计|拆分|architecture|planning|design/i },
  review: { label: '审查验收', pattern: /审查|评审|测试|验收|核验|质量|审计|review|test|audit|\bqa\b/i },
  writing: { label: '文案文档', pattern: /文案|文档|撰写|编辑|写作|writing|copywriting|documentation/i },
  research: { label: '调研收集', pattern: /调研|收集|研究|检索|资料|搜索|research|collect/i },
  light: { label: '轻量汇总', pattern: /轻量|汇总|摘要|整理|翻译|总结|light|summari[sz]|translat/i },
};

const profileKeys = Object.keys(profiles);
const effortOrder = {
  coding: ['medium', 'high', 'default', 'low'],
  architecture: ['medium', 'high', 'default', 'low'],
  review: ['high', 'xhigh', 'medium', 'default', 'low'],
  writing: ['medium', 'default', 'low', 'high'],
  research: ['medium', 'high', 'default', 'low'],
  light: ['low', 'minimal', 'default', 'medium'],
  solo: ['medium', 'default', 'low', 'high', 'minimal'],
};

const fallbackRateByFamily = {
  deepseek: 1.4,
  gemini: 6,
  gpt: 12,
  claude: 18,
};

function modelFamily(label, provider = '') {
  return String(label || '').toLowerCase().match(/\b(gemini|claude|deepseek|gpt|qwen|llama|mistral|grok)\b/)?.[0]
    ?? ({
      codex: 'gpt',
      'openai-api': 'gpt',
      'claude-code': 'claude',
      'anthropic-api': 'claude',
      antigravity: 'gemini',
      'gemini-api': 'gemini',
      'deepseek-api': 'deepseek',
    }[provider] ?? provider);
}

function seatFamily(seat) {
  if (!seat || typeof seat !== 'object') return '';
  const source = seat.primary ?? seat;
  const model = typeof source.model === 'string' ? source.model : source.model?.id;
  const explicit = [seat.modelFamily, seat.family, source.modelFamily, source.family]
    .find(value => typeof value === 'string' && value.trim());
  return explicit?.toLowerCase()
    || modelFamily(`${source.modelId ?? model ?? source.id ?? ''} ${source.name ?? ''}`, source.providerId);
}

function minPercent(values) {
  const known = values.filter(value =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100);
  return known.length ? Math.min(...known) : null;
}

function remainingQuota(account, family) {
  const quota = account.quota;
  if (!quota) return null;
  let windows = Array.isArray(quota.windows) ? quota.windows.filter(window => window && typeof window === 'object') : [];
  const grouped = account.providerId === 'antigravity'
    && windows.some(window => /gemini|claude|gpt/i.test(`${window.group ?? ''} ${window.label ?? ''}`));
  if (grouped) {
    const pool = family === 'gemini' ? /gemini/i : /claude|gpt/i;
    windows = windows.filter(window => pool.test(`${window.group ?? ''} ${window.label ?? ''}`)
      || (!window.group && !/gemini|claude|gpt/i.test(window.label ?? '')));
  }
  if ((!grouped && quota.available === false) || windows.some(window => window.exhausted || window.remainingPercent === 0)) return 0;
  const short = minPercent([
    ...windows.filter(window => /primary|short|5\s*(h|小时)/i.test(`${window.id ?? ''} ${window.label ?? ''}`))
      .map(window => window.remainingPercent),
    ...(!grouped ? [quota.shortRemainPct] : []),
  ]);
  const weekly = minPercent([
    ...windows.filter(window => /secondary|week|周|7\s*天/i.test(`${window.id ?? ''} ${window.label ?? ''}`))
      .map(window => window.remainingPercent),
    ...(!grouped ? [quota.weeklyRemainPct] : []),
  ]);
  if (short === 0 || weekly === 0) return 0;
  if (account.providerId === 'codex' && short !== null && weekly !== null) {
    return { remaining: Math.round((0.4 * short + 0.6 * weekly) * 100) / 100, critical: Math.min(short, weekly) };
  }
  return minPercent([short, weekly, ...windows.map(window => window.remainingPercent)]);
}

function capability(profile, label, family) {
  const light = /\b(flash|mini|nano|lite|haiku|luna|terra|hydrogen)\b/.test(label);
  const advanced = /\b(astra|opus|pro|neon|reasoner)\b/.test(label);
  if (profile === 'light') return light ? 10 : advanced ? 6 : 8;
  if (profile === 'solo') return light ? 6 : advanced ? 9 : 10;
  if (profile === 'writing') return (light ? 7 : 9) + Number(family === 'claude');
  if (profile === 'research') return (light ? 7 : 9) + Number(family === 'gemini');
  return (light ? 5 : 9) + Number(advanced)
    + Number(profile === 'coding' && /gpt|claude|gemini|deepseek/.test(family));
}

function estimateRate(account, model, family) {
  const configuredRate = Number(model.inputUsdPerMillion) + Number(model.outputUsdPerMillion);
  if (Number.isFinite(configuredRate) && configuredRate >= 0 && model.inputUsdPerMillion != null && model.outputUsdPerMillion != null) {
    return configuredRate;
  }
  const label = `${model.id} ${model.name ?? ''}`.toLowerCase();
  if (/\b(flash|mini|nano|lite|haiku)\b/.test(label)) return 1.2;
  return fallbackRateByFamily[family] ?? (account.providerId?.endsWith('-api') ? 8 : 0);
}

/**
 * 多维额度感知模型推荐引擎（与后端 src/model-recommendations.ts 同步）
 * 支持对象参数 rankAccountModels({ role, memberName, memberFunction, existingMembers, accounts, getModels, coordinatorMode, general, demo })
 * 以及兼容旧版位置参数 rankAccountModels(accounts, getModels, role, general, demo, coordinatorMode)
 */
export function rankAccountModels(inputOrAccounts, legacyGetModels, legacyRole, legacyGeneral = {}, legacyDemo = false, legacyCoordinatorMode = 'team') {
  const isObjectInput = inputOrAccounts && !Array.isArray(inputOrAccounts) && typeof inputOrAccounts === 'object';
  const input = isObjectInput
    ? inputOrAccounts
    : {
        accounts: Array.isArray(inputOrAccounts) ? inputOrAccounts : [],
        getModels: legacyGetModels,
        role: legacyRole,
        general: legacyGeneral,
        demo: legacyDemo,
        coordinatorMode: legacyCoordinatorMode,
      };

  const { role, general } = input;
  const fallback = {
    GENERAL_LEADER: input.coordinatorMode === 'solo' ? 'solo' : 'light',
    REVIEWER: 'review',
    LEADER: 'architecture',
    PARTICIPANT: 'light',
  };
  if (!fallback[role]) return [];

  const name = typeof input.memberName === 'string' ? input.memberName : '';
  const description = typeof input.memberFunction === 'string' ? input.memberFunction : '';
  const matched = profileKeys.filter(profile => profiles[profile].pattern.test(`${name} ${description}`));
  const requested = matched.length ? matched : [fallback[role]];

  const existing = Array.isArray(input.existingMembers) ? input.existingMembers.filter(seat => seat && typeof seat === 'object') : [];
  const generalFamily = general ? seatFamily(general) : '';
  const seniorFamilies = new Set([
    generalFamily,
    ...existing.filter(seat => ['GENERAL_LEADER', 'LEADER', 'PARTICIPANT'].includes(seat.role ?? seat.baseRole ?? '')).map(seatFamily),
  ].filter(Boolean));

  const accounts = Array.isArray(input.accounts) ? input.accounts : [];
  const accountPools = new Map(accounts.filter(Boolean).map(account => [account.id, account.quotaPoolId ?? account.id]));

  const candidates = accounts.flatMap(account => {
    if (!account || typeof account.id !== 'string' || typeof account.providerId !== 'string'
      || (account.status && account.status !== 'connected' && account.status !== 'quota_exhausted')
      || (account.providerId === 'mock' && !input.demo)) return [];
    const billing = account.billingType ?? (account.providerId.endsWith('-api') ? 'payg'
      : ['ollama', 'mock'].includes(account.providerId) ? 'local' : 'subscription');
    const accountPool = accountPools.get(account.id);
    const occupiedSeats = existing.filter(seat => {
      const accountId = (seat.primary ?? seat).accountId;
      return accountId && (accountPools.get(accountId) ?? accountId) === accountPool;
    }).length;
    const rawModels = Array.isArray(account.models) && account.models.length
      ? account.models
      : typeof input.getModels === 'function' ? input.getModels(account.providerId, account.id) : [];

    return (Array.isArray(rawModels) ? rawModels : []).flatMap(model => {
      if (!model || typeof model.id !== 'string' || !model.id
        || model.available === false || model.status === 'unavailable'
        || (Array.isArray(account.unavailableModels) && account.unavailableModels.includes(model.id))) return [];
      const label = `${model.id} ${model.name ?? ''}`.toLowerCase();
      const family = modelFamily(label, account.providerId);
      const quota = remainingQuota(account, family);
      const remainingPercent = typeof quota === 'object' && quota ? quota.remaining : quota;
      const criticalPercent = typeof quota === 'object' && quota ? quota.critical : quota;
      if (remainingPercent === 0 || (account.status === 'quota_exhausted' && remainingPercent === null)) return [];

      const supportedEfforts = Array.isArray(model.efforts) ? model.efforts.filter(value => typeof value === 'string' && value) : [];
      const efforts = supportedEfforts.length ? supportedEfforts : ['default'];
      const preferredEfforts = effortOrder[role === 'REVIEWER' ? 'review' : requested[0]] || effortOrder.light;
      const effort = preferredEfforts.find(value => efforts.includes(value)) ?? efforts[0];
      const match = requested.reduce((sum, profile) => sum + capability(profile, label, family), 0) / requested.length;
      const notes = typeof account.userNote === 'string' && requested.some(profile => profiles[profile]?.pattern.test(account.userNote));
      const independence = role !== 'REVIEWER' || !seniorFamilies.size || !family ? 0
        : !seniorFamilies.has(family) ? 2 : generalFamily && family !== generalFamily ? 1 : 0;
      const rate = estimateRate(account, model, family);
      const value = billing === 'payg' ? match / (1 + rate) : match;
      const score = match + (remainingPercent ?? 50) * 0.25 + (occupiedSeats ? -Math.min(occupiedSeats * 4, 16) : 4) + Number(notes);
      return [{ account, model, effort, score, remainingPercent, criticalPercent, occupiedSeats, independence, billing, value }];
    });
  });

  const needsPaidFallback = !candidates.some(item => item.billing === 'subscription'
    && (item.criticalPercent === null || item.criticalPercent >= 15));
  const billingPriority = item => {
    if (item.billing === 'local') return 3;
    if (item.billing === 'subscription') return (item.criticalPercent ?? 100) >= 15 ? 4 : 2;
    return needsPaidFallback ? 1 : 0;
  };

  candidates.sort((a, b) => b.independence - a.independence
    || billingPriority(b) - billingPriority(a)
    || b.score - a.score
    || (b.remainingPercent ?? -1) - (a.remainingPercent ?? -1)
    || a.occupiedSeats - b.occupiedSeats
    || b.value - a.value);

  const shown = new Set();
  return candidates.filter(({ account }) => {
    if (shown.has(account.id)) return false;
    shown.add(account.id);
    return true;
  }).slice(0, 4).map(({ account, model, effort, score, remainingPercent, occupiedSeats, independence, billing }) => ({
    account,
    model,
    effort,
    score,
    remainingPercent,
    occupiedSeats,
    reason: [
      independence === 2 ? '采用不同模型家族独立核验' : independence === 1 ? '与总负责人使用不同模型家族' : null,
      `匹配${requested.map(profile => profiles[profile]?.label || '单模型独立执行').join('、')}`,
      billing === 'subscription' ? '订阅账号' : billing === 'local' ? '本地运行' : needsPaidFallback ? '按量计费兜底' : '按量计费备选',
      remainingPercent !== null ? `剩余额度 ${remainingPercent}%` : billing === 'subscription' ? '当前额度未读取' : null,
      occupiedSeats ? `当前已占 ${occupiedSeats} 席` : '当前未占席',
    ].filter(Boolean).join('，'),
  }));
}

export function suggestTeamBlueprint(projectGoal, accounts, getModels, demo = false) {
  const goal = String(projectGoal || '').trim();
  if (!goal) return { hasGoal: false, recommendedMode: 'solo', summary: '', seats: [] };

  const wantsMulti = /多端|全栈|前端.*后端|后端.*前端|手机.*桌面|桌面.*手机|苹果.*桌面|定时.*手机|ios|android|苹果|并行|多模块|大型|团队|多人|多路|竞品|市场|报告|深度调研/i.test(goal);
  const wantsSolo = !wantsMulti
    && !/审查|审核|把关|复核/i.test(goal)
    && /单\s*ai|单人|只要一个|极简|问答|咨询|聊天|随手问|翻译|润色|改错字|摘要|总结|小脚本|简单脚本|修小\s*bug|改样式|个人助手|日常助手/i.test(goal);

  let recommendedMode = 'fast_direct';
  let summary = '⚡ 极速工程双人（1 位全栈主力直通 + 1 位跨家族独立审查）';
  let template;

  if (wantsSolo) {
    recommendedMode = 'solo';
    summary = '单 AI 极速助手（1 位全能主力，响应最快、最省额度）';
    template = [
      { role: 'GENERAL_LEADER', name: '全能主力', function: `独立高效完成目标并直接交付结果：${goal.slice(0, 60)}`, soloStyle: true },
    ];
  } else if (/多端|全栈|前端.*后端|后端.*前端|手机.*桌面|桌面.*手机|苹果.*桌面|定时.*手机|ios|android|苹果|并行|多模块|大型/i.test(goal)) {
    recommendedMode = 'team';
    summary = '全栈与工程协作（总负责 + 后端 + 前端 + 独立审查）';
    template = [
      { role: 'GENERAL_LEADER', name: '总负责人', function: '统筹架构拆解、协调前后端接口契约与测试验收' },
      { role: 'PARTICIPANT', name: '后端核心开发', function: '负责编写后端代码、数据存储与接口逻辑并修理程序' },
      { role: 'PARTICIPANT', name: '前端与交互开发', function: '负责前端页面交互、界面样式与状态联动开发' },
      { role: 'REVIEWER', name: '独立审查员', function: '跨模型家族独立审查代码质量、安全边界与测试验收' },
    ];
  } else if (/调研|分析|竞品|市场|报告|收集|研究|资料|规划|战略/i.test(goal)) {
    recommendedMode = 'team';
    summary = '深度调研与分析（总负责 + 调研收集 + 分析撰写 + 独立审查）';
    template = [
      { role: 'GENERAL_LEADER', name: '总负责人', function: '确定分析框架、分工与整合最终结论' },
      { role: 'PARTICIPANT', name: '信息调研员', function: '负责搜集公开资料、核验来源与整理证据' },
      { role: 'PARTICIPANT', name: '分析撰写员', function: '负责对比分析与撰写结构化报告文档' },
      { role: 'REVIEWER', name: '独立审查员', function: '独立核查数据来源、逻辑漏洞与报告质量' },
    ];
  } else if (/代码|编程|程序|bug|修|脚本|重构|算法|接口|工具|开发|测试|升级|软件|平台|网页|网站|桌面|app|系统/i.test(goal)) {
    recommendedMode = 'fast_direct';
    summary = '⚡ 极速工程双人（1 位全栈主力直通 + 1 位跨家族独立审查）';
    template = [
      { role: 'GENERAL_LEADER', name: '全栈主力', function: '在单一持久会话内完成代码读取、修改、语法检查与自动化测试', soloStyle: true },
      { role: 'REVIEWER', name: '独立审查员', function: '跨模型家族独立复核代码正确性、安全边界与测试验收' },
    ];
  } else if (/文案|写作|文章|策划|剧本|宣发|内容/i.test(goal)) {
    recommendedMode = 'team';
    summary = '内容创作与审校（总负责 + 内容撰写 + 独立审校）';
    template = [
      { role: 'GENERAL_LEADER', name: '总负责人', function: '统筹内容结构、受众定位与风格把控' },
      { role: 'PARTICIPANT', name: '内容撰写员', function: '负责文案文档撰写、润色与结构化排版' },
      { role: 'REVIEWER', name: '独立审校员', function: '独立审校文字流畅度、事实准确性与风格统一' },
    ];
  } else if (goal.length <= 28 && !/团队|多人|协作|审查|审核/i.test(goal)) {
    recommendedMode = 'solo';
    summary = '单 AI 轻任务助手（1 位全能主力，按需随时增员）';
    template = [
      { role: 'GENERAL_LEADER', name: '全能主力', function: `直接完成任务目标：${goal.slice(0, 60)}`, soloStyle: true },
    ];
  } else {
    recommendedMode = 'fast_direct';
    summary = '⚡ 极速双人交付（1 位主力执行 + 1 位跨家族独立审查）';
    template = [
      { role: 'GENERAL_LEADER', name: '主力执行', function: `直接落实核心目标并交付可用成果：${goal.slice(0, 60)}`, soloStyle: true },
      { role: 'REVIEWER', name: '独立审查员', function: '独立核验交付质量、完整性与边界问题' },
    ];
  }

  const existingMembers = [];
  let generalSeat = {};
  const seats = [];
  for (const spec of template) {
    const recs = rankAccountModels({
      role: spec.role,
      memberName: spec.name,
      memberFunction: spec.function,
      existingMembers,
      accounts,
      getModels,
      general: generalSeat,
      demo,
      coordinatorMode: spec.soloStyle ? 'solo' : 'team',
    });
    const best = recs[0] || null;
    if (best) {
      const seatRef = {
        role: spec.role,
        accountId: best.account.id,
        providerId: best.account.providerId,
        modelId: best.model.id,
      };
      existingMembers.push(seatRef);
      if (spec.role === 'GENERAL_LEADER') generalSeat = seatRef;
    }
    seats.push({
      role: spec.role,
      displayName: spec.name,
      responsibility: spec.function,
      recommendation: best,
    });
  }
  return { hasGoal: true, recommendedMode, summary, seats };
}
