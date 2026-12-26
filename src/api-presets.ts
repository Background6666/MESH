import { StudioError } from './types.ts';

export const compatiblePresets = {
  minimax: { name: 'MiniMax CN', baseUrl: 'https://api.minimaxi.com/v1' },
  'minimax-global': { name: 'MiniMax Global', baseUrl: 'https://api.minimax.io/v1' },
  grok: { name: 'Grok API', baseUrl: 'https://api.x.ai/v1' },
  doubao: { name: 'Doubao · Volcengine', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3' },
  qwen: { name: 'Qwen · DashScope', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' },
  kimi: { name: 'Kimi · Moonshot', baseUrl: 'https://api.moonshot.cn/v1' },
  zhipu: { name: 'Zhipu GLM', baseUrl: 'https://open.bigmodel.cn/api/paas/v4' },
  openrouter: { name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1' },
  custom: { name: 'OpenAI-compatible', baseUrl: '' },
} as const;

export type CompatiblePreset = keyof typeof compatiblePresets;
export type ApiConnection = { preset?: CompatiblePreset; baseUrl?: string; manualModels?: string[] };
export const validModelId = /^[a-z0-9][a-z0-9._:/-]{0,139}$/i;

export function normalizeBaseUrl(input: unknown): string {
  if (typeof input !== 'string' || input.length > 500) throw new StudioError('INVALID_INPUT', '请输入 OpenAI 兼容接口的 Base URL。');
  let target: URL;
  try { target = new URL(input.trim()); }
  catch { throw new StudioError('INVALID_INPUT', '请输入有效的 Base URL。'); }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(target.hostname);
  if ((target.protocol !== 'https:' && !(loopback && target.protocol === 'http:'))
    || target.username || target.password || target.search || target.hash) {
    throw new StudioError('INVALID_INPUT', 'Base URL 需要 HTTPS（本机回环允许 HTTP），且不能包含凭据、查询参数或片段。');
  }
  return target.origin + target.pathname.replace(/\/+$/, '');
}

export function apiConnection(provider: string, input: Record<string, unknown>, previous?: ApiConnection): ApiConnection {
  const config: ApiConnection = {};
  if (provider === 'compatible-api') {
    const raw = input.preset ?? previous?.preset ?? 'custom';
    if (typeof raw !== 'string' || !Object.hasOwn(compatiblePresets, raw)) throw new StudioError('INVALID_INPUT', '请选择有效的 API 预设。');
    config.preset = raw as CompatiblePreset;
    config.baseUrl = normalizeBaseUrl(compatiblePresets[config.preset].baseUrl || input.baseUrl || previous?.baseUrl);
  }
  const source = input.manualModels ?? previous?.manualModels;
  if (source !== undefined) {
    const entries = typeof source === 'string' ? source.split(/[\s,，]+/).filter(Boolean) : source;
    if (!Array.isArray(entries) || entries.length > 100 || entries.some(value => typeof value !== 'string' || !validModelId.test(value))) {
      throw new StudioError('INVALID_INPUT', '请输入有效的模型 ID，最多 100 个，用换行或逗号分隔。');
    }
    if (entries.length) config.manualModels = [...new Set(entries)];
  }
  return config;
}
