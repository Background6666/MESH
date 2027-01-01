export const EFFORT_LABELS = {
  minimal: '最低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最高 (max)',
  default: '客户端默认',
};

export const BASE_ROLE_META = {
  GENERAL_LEADER: {
    label: '总负责人',
    icon: '✦',
    desc: '团队执行时负责拆分、派发与汇总。单模型执行时负责从接收任务到最终交付。',
  },
  REVIEWER: {
    label: '独立审查员',
    icon: '◆',
    desc: '独立核验交付结果与实际改动，不参与执行，确保产出符合验收要求。',
  },
  LEADER: {
    label: '普通负责人',
    icon: '◈',
    desc: '拆解子领域任务、协调所属成员执行并汇总阶段结果。',
  },
  PARTICIPANT: {
    label: '参与者',
    icon: '●',
    desc: '承担具体调研、写作、编码或核对任务，并向所属负责人汇报。',
  },
};

export const STATUS_META = {
  idle: { icon: '—', label: '待命', tone: 'neutral' },
  running: { icon: '◌', label: '执行中', tone: 'active' },
  waiting_reply: { icon: '⏳', label: '等待回复', tone: 'waiting' },
  waiting_approval: { icon: '⚑', label: '待审批', tone: 'waiting' },
  rerouted: { icon: '⇄', label: '备用接手中', tone: 'rerouted' },
  completed: { icon: '✓', label: '已完成', tone: 'success' },
  paused: { icon: '⏸', label: '已暂停', tone: 'waiting' },
  stopped: { icon: '⏹', label: '已停止', tone: 'neutral' },
  error: { icon: '✕', label: '异常', tone: 'error' },
};

export const BUDGET_OPTIONS = [
  { id: 'lean', label: '精简 150K', tokens: 150000, claudeNativeTurns: 5 },
  { id: 'standard', label: '标准 500K', tokens: 500000, claudeNativeTurns: 10 },
  { id: 'deep', label: '深度 1.5M', tokens: 1500000, claudeNativeTurns: 20 },
  { id: 'unlimited', label: '无上限', tokens: 0, claudeNativeTurns: 20 },
];

export const PERMISSION_OPTIONS = [
  { id: 'read_only', label: '只读 · 阅读', short: '只读', desc: '仅阅读与搜索本地文件，零写入零联网' },
  { id: 'research', label: '爬墙 · 搜集资料', short: '爬墙', desc: '只读 + 公开联网与原生搜索 + 共享资料去重' },
  { id: 'workspace', label: '工作区 · 小范围工作', short: '工作区', desc: '目录内读写、测试与逐步快照，自动防冲突' },
  { id: 'full_access', label: '完全权限 · 满血模式', short: '完全权限', desc: '原生工具与 MCP/Skills 直通，配暂停、回滚与写锁兜底' },
];

export const PROVIDER_SVGS = {
  codex: `<img class="brand-logo-img" src="/icons/codex.png" alt="Codex">`,
  antigravity: `<img class="brand-logo-img" src="/icons/antigravity.png" alt="Antigravity">`,
  'claude-code': `<svg viewBox="0 0 24 24" aria-hidden="true"><g fill="#D97757" transform="translate(12 12)"><rect x="-1.1" y="-9.2" width="2.2" height="7.6" rx="1.1"/><rect x="-1.1" y="-9.2" width="2.2" height="7.6" rx="1.1" transform="rotate(30)"/><rect x="-1.1" y="-9.2" width="2.2" height="7.6" rx="1.1" transform="rotate(60)"/><rect x="-1.1" y="-9.2" width="2.2" height="7.6" rx="1.1" transform="rotate(90)"/><rect x="-1.1" y="-9.2" width="2.2" height="7.6" rx="1.1" transform="rotate(120)"/><rect x="-1.1" y="-9.2" width="2.2" height="7.6" rx="1.1" transform="rotate(150)"/><rect x="-1.1" y="-9.2" width="2.2" height="7.6" rx="1.1" transform="rotate(180)"/><rect x="-1.1" y="-9.2" width="2.2" height="7.6" rx="1.1" transform="rotate(210)"/><rect x="-1.1" y="-9.2" width="2.2" height="7.6" rx="1.1" transform="rotate(240)"/><rect x="-1.1" y="-9.2" width="2.2" height="7.6" rx="1.1" transform="rotate(270)"/><rect x="-1.1" y="-9.2" width="2.2" height="7.6" rx="1.1" transform="rotate(300)"/><rect x="-1.1" y="-9.2" width="2.2" height="7.6" rx="1.1" transform="rotate(330)"/><circle r="2.2"/></g></svg>`,
  api: `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="4" fill="#EEF6F1" stroke="#157A4E" stroke-width="1.8"/><path d="M8.2 14.8l2-5.6h1.2l2 5.6m-4.2-1.7h3.2M15.8 9.2v5.6" stroke="#157A4E" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" fill="none"/></svg>`,
  ollama: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8.5 3.2c-1 0-1.8 1.2-1.8 3.2 0 1 .2 1.9.5 2.5C6.1 10 5.5 11.4 5.5 13c0 2 .9 3.6 2.2 4.6v2.7c0 .5.4.9.9.9h6.8c.5 0 .9-.4.9-.9v-2.7c1.3-1 2.2-2.6 2.2-4.6 0-1.6-.6-3-1.7-4.1.3-.6.5-1.5.5-2.5 0-2-.8-3.2-1.8-3.2-1.1 0-2 1.4-2.1 3.5h-2.8c-.1-2.1-1-3.5-2.1-3.5Z" fill="#1E2522"/><circle cx="9.6" cy="12.2" r="1.15" fill="#FFFFFF"/><circle cx="14.4" cy="12.2" r="1.15" fill="#FFFFFF"/><path d="M10.4 15.2c.5.5 1.1.7 1.6.7s1.1-.2 1.6-.7" stroke="#FFFFFF" stroke-width="1.3" stroke-linecap="round" fill="none"/></svg>`,
  deepseek: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4.2 13.4c.5-3.8 3.8-6.4 7.8-6.2 2.9.1 4.9 1.6 6.2 3.3.7-.7 1.5-1.5 2.4-1.7.4-.1.7.3.5.7-.5 1-1 1.9-1.2 2.8.8.4 1.5.9 1.9 1.6.2.4-.1.8-.6.7-1-.1-2-.4-2.7-.8-1.4 2.8-4.5 4.6-8 4.4-4-.2-6.8-2.2-6.3-4.8Zm4.2-.6a1.1 1.1 0 1 0 0 2.2 1.1 1.1 0 0 0 0-2.2Z" fill="#2E3B4E"/></svg>`,
  mock: `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="5" fill="#EBF6F0" stroke="#157A4E" stroke-width="1.8"/><path d="M9.5 7.5h5M10.5 7.5v3.4l-3.1 4.9a1.2 1.2 0 0 0 1 1.8h7.2a1.2 1.2 0 0 0 1-1.8l-3.1-4.9V7.5" stroke="#157A4E" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" fill="none"/><path d="M8.8 14.8h6.4" stroke="#157A4E" stroke-width="1.5" stroke-linecap="round"/></svg>`,
};

// Realistic Illustrated Google Profile Photo Data URIs (Clearly marked as demo data in UI)
function makeDemoPortraitDataUri({ bg1, bg2, shirt, skin, hair, glasses = false, accent = '#ffffff' }) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96">
    <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${bg1}"/><stop offset="100%" stop-color="${bg2}"/></linearGradient></defs>
    <rect width="96" height="96" fill="url(#g)"/>
    <circle cx="78" cy="18" r="14" fill="${accent}" opacity="0.16"/>
    <path d="M16 96c3-20 17-30 32-30s29 10 32 30z" fill="${shirt}"/>
    <rect x="41" y="55" width="14" height="14" rx="6" fill="${skin}"/>
    <circle cx="48" cy="40" r="19" fill="${skin}"/>
    <path d="M29 37c0-13 9-21 19-21 11 0 19 8 19 20-4-6-10-9-19-9-9 0-15 4-19 10z" fill="${hair}"/>
    <circle cx="41.5" cy="40.5" r="2.1" fill="#1e2420"/>
    <circle cx="54.5" cy="40.5" r="2.1" fill="#1e2420"/>
    ${glasses ? '<rect x="35" y="36.5" width="12" height="8" rx="3" fill="none" stroke="#24302a" stroke-width="1.8"/><rect x="49" y="36.5" width="12" height="8" rx="3" fill="none" stroke="#24302a" stroke-width="1.8"/><line x1="47" y1="40.5" x2="49" y2="40.5" stroke="#24302a" stroke-width="1.8"/>' : ''}
    <path d="M42.5 48.5c2.2 2.4 8.8 2.4 11 0" fill="none" stroke="#8f5443" stroke-width="2" stroke-linecap="round"/>
  </svg>`;
  return 'data:image/svg+xml;utf8,' + encodeURIComponent(svg);
}

export const DEMO_GOOGLE_AVATARS = {
  work: makeDemoPortraitDataUri({ bg1: '#dff2e7', bg2: '#b6e0c9', shirt: '#1a5c40', skin: '#f3ccb0', hair: '#232826', glasses: true }),
  personal: makeDemoPortraitDataUri({ bg1: '#e6effa', bg2: '#c5daf5', shirt: '#2b4d78', skin: '#f1c5a8', hair: '#3b2b22', glasses: false }),
  studio: makeDemoPortraitDataUri({ bg1: '#f8ece2', bg2: '#efd4be', shirt: '#7d4427', skin: '#e8bc9c', hair: '#1d1e20', glasses: true }),
};

export const INITIAL_PROVIDERS = [
  {
    id: 'codex',
    name: 'Codex',
    vendor: 'OpenAI 官方客户端',
    billingType: 'subscription',
    models: [
      { id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol', summary: '适合代码实现、逻辑核验与严谨审查', efforts: ['low', 'medium', 'high', 'xhigh'] },
      { id: 'gpt-6.2-astra', name: 'GPT-6.2-Astra', summary: '适合复杂系统架构分析与长链路排障', efforts: ['low', 'medium', 'high'] },
      { id: 'gpt-6-luna', name: 'GPT-6-Luna', summary: '轻量高速，适合日常摘要与快速核对', efforts: ['low', 'medium'] },
    ],
  },
  {
    id: 'antigravity',
    name: 'Antigravity',
    vendor: 'Google 官方客户端',
    billingType: 'subscription',
    models: [
      { id: 'gemini-4-neon', name: 'Gemini 4 Neon', summary: '适合多资料整合、简报写作与界面设计', efforts: ['low', 'medium', 'high', 'xhigh'] },
      { id: 'gemini-4-flash', name: 'Gemini 4 Flash', summary: '极速响应，适合轻量问答与批量整理', efforts: ['low', 'medium', 'high'] },
    ],
  },
  {
    id: 'claude-code',
    name: 'Claude Code',
    vendor: 'Anthropic 官方客户端',
    billingType: 'subscription',
    models: [
      { id: 'claude-sonnet-4.5', name: 'Claude Sonnet 4.5', summary: '适合深度代码重构、文档润色与安全评审', efforts: ['low', 'medium', 'high'] },
      { id: 'claude-haiku-4.5', name: 'Claude Haiku 4.5', summary: '高频低延迟，适合快速分拣与摘要', efforts: ['default'] },
    ],
  },
  {
    id: 'api',
    name: 'API 按量接入',
    vendor: 'OpenAI / Gemini / DeepSeek API Key',
    billingType: 'payg',
    models: [
      { id: 'api-gpt-5.2', name: 'OpenAI API · GPT-5.2', summary: '按量计费兜底，不占订阅周额度', efforts: ['low', 'medium', 'high'] },
      { id: 'api-gemini-pro', name: 'Gemini API · 2.5 Pro', summary: '长上下文按量兜底，支持费用上限控制', efforts: ['low', 'medium', 'high'] },
      { id: 'api-deepseek-r2', name: 'DeepSeek API · R2', summary: '高性价比按量推理兜底', efforts: ['default'] },
    ],
  },
  {
    id: 'ollama',
    name: '本地模型',
    vendor: 'Ollama 本机离线权重',
    billingType: 'local',
    models: [
      { id: 'qwen3:4b', name: 'Qwen3 4B', summary: '本地离线隐私处理，适合敏感文档整理', efforts: ['default'] },
      { id: 'qwen3:1.7b', name: 'Qwen3 1.7B', summary: '轻量本地模型，适合快速分类与提取', efforts: ['default'] },
    ],
  },
];

// Preset demo accounts (with real Google-style demo avatars + fallback initial avatar)
export const INITIAL_ACCOUNTS = [
  {
    id: 'acc-codex-work',
    providerId: 'codex',
    alias: '工作主号',
    ownerName: '示例用户（工作）',
    maskedEmail: 'zh***72@example.com',
    googleAvatarUrl: DEMO_GOOGLE_AVATARS.work,
    avatarIsDemo: true,
    status: 'connected', // 'connected' | 'quota_exhausted' | 'reauth_needed' | 'disconnected'
    billingType: 'subscription',
    quotaPoolId: 'pool-codex-work',
    quota: { shortLabel: '5小时窗口', shortRemainPct: 78, weeklyRemainPct: 64, resetHint: '约 2 小时后重置' },
    authNote: 'Google 头像用于识别账号；实际调用使用 Codex 工作区 OAuth 授权（演示）',
  },
  {
    id: 'acc-agy-personal',
    providerId: 'antigravity',
    alias: '个人主力号',
    ownerName: '示例用户（个人）',
    maskedEmail: 'ji***01@example.com',
    googleAvatarUrl: DEMO_GOOGLE_AVATARS.personal,
    avatarIsDemo: true,
    status: 'connected',
    billingType: 'subscription',
    quotaPoolId: 'pool-agy-personal',
    quota: { shortLabel: '5小时窗口', shortRemainPct: 86, weeklyRemainPct: 81, resetHint: '约 3 小时后重置' },
    authNote: 'Google 头像来自个人 Google 账号授权（演示照片）；执行走 Antigravity 授权',
  },
  {
    id: 'acc-api-fallback',
    providerId: 'api',
    alias: '按量 API 兜底',
    ownerName: '财务兜底账户',
    maskedEmail: 'bi***ng@studio.dev',
    googleAvatarUrl: null, // 演示无个人照片时显示姓名首字！
    avatarIsDemo: true,
    status: 'connected',
    billingType: 'payg',
    quotaPoolId: 'pool-api-payg',
    quota: null, // 按量付费额度暂不可用/按费用上限控制
    authNote: '未绑定 Google 头像，已自动显示姓名首字；按量付费支持单轮费用上限（演示）',
  },
  {
    id: 'acc-ollama-local',
    providerId: 'ollama',
    alias: '本机 Ollama',
    ownerName: '本地主机',
    maskedEmail: '127.0.0.1:11434',
    googleAvatarUrl: null,
    avatarIsDemo: true,
    status: 'connected',
    billingType: 'local',
    quotaPoolId: 'pool-ollama-local',
    quota: null,
    authNote: '本机离线推理服务，无需云端额度（演示）',
  },
];

// Quick-connect presets when user clicks "+ 添加另一个账号" in Connect AI modal
export const ADD_ACCOUNT_PRESETS = {
  codex: { alias: 'Codex 备用订阅号', ownerName: '示例用户（备用）', maskedEmail: 'jh***88@example.com', googleAvatarUrl: DEMO_GOOGLE_AVATARS.studio, billingType: 'subscription', quota: { shortLabel: '5小时窗口', shortRemainPct: 95, weeklyRemainPct: 92, resetHint: '约 4 小时后重置' } },
  antigravity: { alias: 'AGY 工作室号', ownerName: '示例用户（工作室）', maskedEmail: 'st***io@example.com', googleAvatarUrl: DEMO_GOOGLE_AVATARS.studio, billingType: 'subscription', quota: { shortLabel: '5小时窗口', shortRemainPct: 91, weeklyRemainPct: 87, resetHint: '约 3 小时后重置' } },
  'claude-code': { alias: 'Claude 订阅号', ownerName: '示例用户（Claude）', maskedEmail: 'cl***de@example.com', googleAvatarUrl: DEMO_GOOGLE_AVATARS.personal, billingType: 'subscription', quota: { shortLabel: '5小时窗口', shortRemainPct: 88, weeklyRemainPct: 79, resetHint: '约 3 小时后重置' } },
  api: { alias: '按量备用 Key', ownerName: 'API 备用', maskedEmail: 'ke***99@company.io', googleAvatarUrl: null, billingType: 'payg', quota: null },
  ollama: { alias: '局域网 Ollama', ownerName: '本地算力', maskedEmail: '192.168.1.20:11434', googleAvatarUrl: null, billingType: 'local', quota: null },
};

export const RECOMMENDED_CANDIDATES = {
  REVIEWER: [
    {
      providerId: 'codex',
      modelId: 'gpt-6.2-sol',
      effort: 'high',
      displayName: '独立审查员',
      responsibility: '独立核验改动 Diff、边界漏洞与验收标准',
      fitReason: '适合承担严格代码与逻辑把关，降低单模型盲区',
    },
    {
      providerId: 'antigravity',
      modelId: 'gemini-4-neon',
      effort: 'medium',
      displayName: '交付质检员',
      responsibility: '核对文档完整性、排版结构与需求覆盖度',
      fitReason: '适合承担报告、简报与多资料汇总的成品核验',
    },
  ],
  LEADER: [
    {
      providerId: 'codex',
      modelId: 'gpt-6.2-sol',
      effort: 'medium',
      displayName: '技术组长',
      responsibility: '拆解研发任务、协调实现并汇总测试结果',
      fitReason: '适合承担研发类任务拆分与多成员进度统筹',
    },
    {
      providerId: 'antigravity',
      modelId: 'gemini-4-neon',
      effort: 'medium',
      displayName: '内容策划组长',
      responsibility: '梳理大纲、整合调研素材并统一表达风格',
      fitReason: '适合承担多份资料调研、方案撰写与结构统筹',
    },
  ],
  PARTICIPANT: [
    {
      providerId: 'antigravity',
      modelId: 'gemini-4-neon',
      effort: 'medium',
      displayName: '资料整理员',
      responsibility: '提炼多份附件要点、整理对比表格与结论',
      fitReason: '适合承担多文件汇总、摘要提炼与视觉结构梳理',
    },
    {
      providerId: 'codex',
      modelId: 'gpt-6.2-sol',
      effort: 'medium',
      displayName: '实现执行员',
      responsibility: '按规格编写代码、修复缺陷并跑通自检',
      fitReason: '适合承担精准补丁修改、脚本验证与接口实现',
    },
  ],
};

export const SAMPLE_ATTACHMENTS = [
  { id: 'att-sample-1', name: 'Q4业务复盘纪要.md', size: '18 KB', kind: 'doc', preview: '核心指标：Q4 活跃团队数环比增长 34%，远程移动审批占比达到 41%，跨模型主备自动切换可消除 82% 的额度中断。' },
  { id: 'att-sample-2', name: '高频出门用户访谈摘录.pdf', size: '420 KB', kind: 'pdf', preview: '受访者 A（产品总监）：出门后最怕主力账号额度突然用完任务卡死，希望自动切到备用号无缝接着跑。\n受访者 B（独立开发者）：节点上直接看到 Google 个人头像，一眼就知道现在是哪个号在干活。' },
  { id: 'att-sample-3', name: '竞品桌面与手机端对比.png', size: '612 KB', kind: 'image', preview: '对比要点：多账号主备接力 + 清晰展示「共用一份额度」与费用上限控制，是 MESH · 脉思 相对单账号工具的显著优势。' },
];

export const AGENT_CATALOG = [
  { id: 'ag-brief', name: '一页简报整理官', providerId: 'antigravity', modelId: 'gemini-4-neon', desc: '将多份文档、访谈与截图浓缩为一页可直接转发的结构化简报。' },
  { id: 'ag-review', name: '边界与安全审查官', providerId: 'codex', modelId: 'gpt-6.2-sol', desc: '专注检查权限越界、撤销冲突、状态机漏洞与测试覆盖缺口。' },
  { id: 'ag-fe', name: '桌面 UI 交互设计师', providerId: 'antigravity', modelId: 'gemini-4-neon', desc: '按白绿极简视觉规范设计清晰信息层级、卡片交付与响应布局。' },
  { id: 'ag-local', name: '本地离线脱敏专员', providerId: 'ollama', modelId: 'qwen3:4b', desc: '完全离线处理本机敏感文档，不发送至云端。' },
];

export function defaultEffortFor(model) {
  if (!model || !Array.isArray(model.efforts) || !model.efforts.length) return 'default';
  return model.efforts.includes('medium') ? 'medium' : 'default';
}

export function createInitialDemoState() {
  const now = new Date();
  const minsAgo = m => new Date(now.getTime() - m * 60000).toISOString();

  return {
    user: {
      name: 'Demo',
      initials: 'JH',
      roleTitle: '产品负责人',
      email: 'zh***72@example.com',
      googleAvatarUrl: DEMO_GOOGLE_AVATARS.work,
    },
    settings: {
      showCompletionPopup: true,
      showUnreadBadges: true,
      rightRailOpenOnHome: true,
    },
    groups: [
      { id: 'grp-dev', name: '研发与改版', collapsed: false },
      { id: 'grp-office', name: '日常交付', collapsed: false },
    ],
    providers: structuredClone(INITIAL_PROVIDERS),
    accounts: structuredClone(INITIAL_ACCOUNTS),
    alerts: [],
    projects: [
      {
        id: 'proj-team-demo',
        name: '多模型桌面改版协作',
        goal: '多人分工完成桌面 UI 改版、主备额度接力与交接异常核验',
        groupId: 'grp-dev',
        pinned: true,
        unreadCount: 0,
        defaultTab: 'mindmap',
        crossProjectInbox: [],
        members: [
          {
            id: 'm-tm-gl',
            baseRole: 'GENERAL_LEADER',
            displayName: '总负责人',
            responsibility: '统筹改版目标、把控验收标准并汇总最终成果',
            providerId: 'codex',
            accountId: 'acc-codex-work',
            modelId: 'gpt-6.2-sol',
            effort: 'medium',
            backup: {
              providerId: 'antigravity',
              accountId: 'acc-agy-personal',
              modelId: 'gemini-4-neon',
              effort: 'medium',
              autoSwitchOnQuota: true,
              costLimitUsd: null,
            },
            activeSlot: 'primary', // 'primary' | 'backup'
            leaderId: null,
            status: 'completed',
            taskSummary: '已完成整体改版拆解与验收标准确认，已配置跨厂商主备账号接力。',
            longTermInstructions: ['所有对外输出保持白绿极简风格，重要结论前置。'],
            directMessages: [],
            logs: [
              { time: minsAgo(14), text: '「工作主号」制定主备账号切换与双页签验收清单' },
              { time: minsAgo(8), text: '汇总前端与执行侧阶段产出' },
            ],
            pos: { x: 220, y: 92 },
          },
          {
            id: 'm-tm-rev',
            baseRole: 'REVIEWER',
            displayName: '独立审查员',
            responsibility: '独立核验交互覆盖度、异常跳转与主备接力记录',
            providerId: 'antigravity',
            accountId: 'acc-agy-personal',
            modelId: 'gemini-4-neon',
            effort: 'high',
            backup: null,
            activeSlot: 'primary',
            leaderId: null,
            status: 'completed',
            taskSummary: '已完成第 1 轮独立核验；当前未配置备用账号。',
            longTermInstructions: ['严格检查未接入后端的演示标注是否清晰。'],
            directMessages: [],
            logs: [
              { time: minsAgo(13), text: '「个人主力号」就位并核验候选交付包' },
            ],
            pos: { x: 560, y: 92 },
          },
          {
            id: 'm-tm-lead',
            baseRole: 'LEADER',
            displayName: '编程组长',
            responsibility: '拆解前端任务、协调实现并汇总测试结果',
            providerId: 'codex',
            accountId: 'acc-codex-work',
            modelId: 'gpt-6.2-sol',
            effort: 'medium',
            backup: {
              providerId: 'api',
              accountId: 'acc-api-fallback',
              modelId: 'api-gpt-5.2',
              effort: 'medium',
              autoSwitchOnQuota: true,
              costLimitUsd: 3.0,
            },
            activeSlot: 'primary',
            leaderId: 'm-tm-gl',
            status: 'completed',
            taskSummary: '已拆解首页账号连接与向导主备配置任务（与总负责人共用一份 Codex 额度）。',
            longTermInstructions: [],
            directMessages: [],
            logs: [
              { time: minsAgo(12), text: '拆解首页连接账号弹层与主备账号选择控件' },
            ],
            pos: { x: 220, y: 248 },
          },
          {
            id: 'm-tm-w1',
            baseRole: 'PARTICIPANT',
            displayName: '执行员',
            responsibility: '实现交互原型、生成交付卡并向审查员交接验收包',
            providerId: 'antigravity',
            accountId: 'acc-agy-personal',
            modelId: 'gemini-4-neon',
            effort: 'medium',
            backup: null,
            activeSlot: 'primary',
            leaderId: 'm-tm-lead',
            status: 'completed',
            taskSummary: '已完成交互原型与交付卡初稿，已交接给独立审查员。',
            longTermInstructions: [],
            directMessages: [],
            logs: [
              { time: minsAgo(10), text: '完成节点 Google 头像 + AI 小图标叠层样式' },
            ],
            pos: { x: 560, y: 248 },
          },
        ],
        runs: [
          {
            id: 'run-tm-1',
            round: 1,
            prompt: '完成首页连接账号、主备账号选择与导图实时接手展示原型',
            attachments: [{ id: 'a1', name: '账号主备规范.md', size: '14 KB', kind: 'doc' }],
            budgetId: 'standard',
            permissionId: 'workspace',
            budgetSpentTokens: 42800,
            status: 'completed',
            reviewStatus: 'approved',
            estimatedSeconds: 0,
            elapsedLabel: '耗时 42 秒',
            startedAt: minsAgo(15),
            finishedAt: minsAgo(4),
            unread: false,
            edges: [
              { id: 'e-gl-lead', from: 'm-tm-gl', to: 'm-tm-lead', kind: 'hierarchy', status: 'completed', label: '任务分派' },
              { id: 'e-lead-w1', from: 'm-tm-lead', to: 'm-tm-w1', kind: 'hierarchy', status: 'completed', label: '子任务执行' },
              { id: 'e-w1-rev', from: 'm-tm-w1', to: 'm-tm-rev', kind: 'handoff', status: 'completed', label: '交接验收', stepName: '向独立审查员交接交付包', detail: '交接成功并通过独立审查（演示）。' },
            ],
            deliverable: {
              title: '主备账号与接手可视化首轮原型（演示）',
              summary: '已完成首页直连多账号、向导主备绑定与导图节点实时切换 Google 头像演示。',
              markdown: [
                '## 本轮交付亮点（演示数据）',
                '',
                '1. **首页直连多账号**：支持 Codex / Antigravity / Claude Code / API / 本地模型，账号卡展示 Google 演示头像、脱敏邮箱与独立 AI 小图标。',
                '2. **主备账号灵活配置**：新建项目第 1、2 页均可按「AI → 主账号 → 具体模型 → 推理强度」配置，并可选绑定另一家 AI 的备用账号（按量付费支持费用上限）。',
                '3. **运行时接手透明可见**：主账号额度耗尽后节点头像立即切换为备用账号，记录明确写出「谁因何把哪一步交给了谁」；主备均不可用时暂停并弹出红色警报。',
              ].join('\n'),
              files: [
                { name: 'web/demo-data.js', tag: '已更新 · 演示', size: '15.2 KB' },
                { name: 'web/ui-adapter.js', tag: '已更新 · 演示', size: '18.4 KB' },
                { name: 'web/studio.js', tag: '已更新 · 演示', size: '45.1 KB' },
              ],
              reviewNotes: '独立审查员（演示）：核验账号头像与供应商图标职责分离、脱敏邮箱防混淆与交接记录清晰度均达标。',
            },
          },
        ],
      },
      {
        id: 'proj-solo-brief',
        name: '周报与竞品整理',
        goal: '单人总负责人快速汇总本周竞品动态并输出一页简报',
        groupId: 'grp-office',
        pinned: false,
        unreadCount: 1,
        defaultTab: 'output',
        crossProjectInbox: [],
        members: [
          {
            id: 'm-solo-gl',
            baseRole: 'GENERAL_LEADER',
            displayName: '总负责人',
            responsibility: '独自读取资料并直接生成结构化简报',
            providerId: 'antigravity',
            accountId: 'acc-agy-personal',
            modelId: 'gemini-4-neon',
            effort: 'medium',
            backup: null,
            activeSlot: 'primary',
            leaderId: null,
            status: 'completed',
            taskSummary: '已完成本周 3 份资料提炼并输出一页简报。',
            longTermInstructions: ['输出控制在 1 页内，先给 3 条行动建议。'],
            directMessages: [],
            logs: [
              { time: minsAgo(28), text: '「个人主力号」读取 3 份参考资料并提取关键数据' },
              { time: minsAgo(26), text: '生成一页结构化简报（单人模式未经过独立审查）' },
            ],
            pos: { x: 380, y: 150 },
          },
        ],
        runs: [
          {
            id: 'run-solo-1',
            round: 1,
            prompt: '把本周竞品记录整理成一页高层简报，突出 3 个优先动作',
            attachments: [{ id: 'a-s1', name: '本周竞品动态.md', size: '9 KB', kind: 'doc' }],
            budgetId: 'lean',
            permissionId: 'read_only',
            budgetSpentTokens: 14600,
            status: 'completed',
            reviewStatus: 'unreviewed',
            estimatedSeconds: 0,
            elapsedLabel: '耗时 14 秒',
            startedAt: minsAgo(29),
            finishedAt: minsAgo(26),
            unread: true,
            edges: [],
            deliverable: {
              title: '本周竞品与行动一页简报（演示）',
              summary: '单人极速模式 14 秒完成整理（未独立审查 · 演示）。',
              markdown: '## 核心结论（演示）\n\n- 首页无需先建项目即可完成多账号连接与管理。\n- 为关键角色配置跨厂商备用账号后，额度耗尽可无缝接力不中断。',
              files: [{ name: '周报简报-2026W49.md', tag: '候选产物 · 演示', size: '4.2 KB' }],
              reviewNotes: '当前项目未配置独立审查员。你可以随时在「思维导图」中按需添加审查员进行复核。',
            },
          },
        ],
      },
    ],
  };
}
