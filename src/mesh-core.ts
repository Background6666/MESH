import { StudioError, requiredText, intBetween } from './types.ts';
import type { Store } from './store.ts';
import type { BudgetTier, PermissionLevel } from './types.ts';

const intents = ['answer', 'work', 'research', 'review', 'status', 'notify'] as const;
type Intent = typeof intents[number];
type Selection = { intent: Intent; skill: string | null };
type SkillHint = { name: string; description: string };
type Settings = { mode: 'auto' | 'low_resource'; model: string; port: number };
type Context = { skills: SkillHint[]; canWork: boolean; permission: PermissionLevel; budget: BudgetTier };

const defaults: Settings = { mode: 'auto', model: 'qwen3:4b', port: 11434 };
const tiers: BudgetTier[] = ['lean', 'standard', 'deep'];
const localModel = /^[a-z0-9][a-z0-9_.:/-]{0,99}$/i;
const remoteName = /(?:[-:]cloud)(?:$|:)/i;

function classify(text: string): Intent {
  if (/通知|发(?:邮件|消息)|企微|微信|gmail|notify|send.*(?:email|message)/i.test(text)) return 'notify';
  if (/进度|状态|剩余|status|progress/i.test(text)) return 'status';
  if (/审查|复核|验收|review|audit/i.test(text)) return 'review';
  if (/调研|查找|搜集|联网|research|look up|search/i.test(text)) return 'research';
  if (/实现|修改|修复|代码|编程|开发|测试|fix|implement|code|build|edit/i.test(text)) return 'work';
  return 'answer';
}

function validateSelection(value: unknown, skills: SkillHint[]): Selection | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { intent, skill } = value as Record<string, unknown>;
  if (Object.keys(value).some(key => key !== 'intent' && key !== 'skill') || !intents.includes(intent as Intent)) return null;
  if (skill !== null && (typeof skill !== 'string' || !skills.some(item => item.name === skill))) return null;
  return { intent: intent as Intent, skill };
}

function skillFor(text: string, skills: SkillHint[]) {
  const lower = text.toLowerCase();
  const named = [...lower.matchAll(/(?:^|\s)\/([a-z0-9-]+)(?=$|\s|[，。,.])/g)].map(match => match[1]);
  return skills.find(skill => named.includes(skill.name))?.name
    ?? skills.find(skill => skill.name.length > 3 && lower.includes(skill.name.replaceAll('-', ' ')))?.name
    ?? null;
}

function enforce(selection: Selection, context: Context, text: string) {
  const canWrite = ['workspace', 'full_access'].includes(context.permission) && context.canWork;
  const permission = selection.intent === 'work' && canWrite ? 'workspace'
    : selection.intent === 'research' && ['workspace', 'full_access', 'research'].includes(context.permission) ? 'research' : 'read_only';
  const team = /并行|多端|团队|跨部门|多模块|parallel|multi-team|full stack/i.test(text);
  const recommended = team ? 'deep' : ['work', 'research', 'review'].includes(selection.intent) ? 'standard' : 'lean';
  return {
    ...selection,
    permission,
    budget: tiers[Math.min(tiers.indexOf(recommended), Math.max(0, tiers.indexOf(context.budget)))],
    executionMode: team ? 'team' : selection.intent === 'work' && canWrite ? 'fast_direct' : 'auto',
    requiresConfirmation: selection.intent === 'notify',
    actionable: selection.intent === 'work' ? canWrite : selection.intent !== 'notify',
  };
}

export class MeshCore {
  private readonly store: Store;
  private readonly fetcher: typeof fetch;

  constructor(store: Store, fetcher: typeof fetch = fetch) {
    this.store = store;
    this.fetcher = fetcher;
    store.db.exec("CREATE TABLE IF NOT EXISTS studio_mesh_core_settings (name TEXT PRIMARY KEY, config TEXT NOT NULL) STRICT");
  }

  settings(): Settings {
    const row = this.store.db.prepare("SELECT config FROM studio_mesh_core_settings WHERE name='settings'").get();
    return row ? JSON.parse(String(row.config)) as Settings : { ...defaults };
  }

  configure(input: Record<string, unknown>) {
    const current = this.settings();
    const mode = input.mode ?? current.mode;
    const model = String(input.model ?? current.model).trim();
    if (mode !== 'auto' && mode !== 'low_resource') throw new StudioError('INVALID_INPUT', '请选择本地模型或低占用模式。');
    if (!localModel.test(model) || remoteName.test(model)) throw new StudioError('INVALID_INPUT', '请选择已下载的本机 Ollama 模型。');
    const port = intBetween(Number(input.port ?? current.port), '本机 Ollama 端口', 1, 65535);
    const next = { mode, model, port };
    this.store.db.prepare("INSERT INTO studio_mesh_core_settings VALUES('settings',?) ON CONFLICT(name) DO UPDATE SET config=excluded.config")
      .run(JSON.stringify(next));
    return next;
  }

  async route(input: unknown, context: Context) {
    const text = requiredText(input as string, '任务说明', 12000);
    const skill = skillFor(text, context.skills);
    const fallback = { intent: classify(text), skill };
    const settings = this.settings();
    const rules = (reason: 'low_resource' | 'offline' | 'missing_model' | 'invalid') =>
      ({ ...enforce(fallback, context, text), source: 'rules' as const, reason });
    if (settings.mode === 'low_resource') return rules('low_resource');

    const base = 'http://127.0.0.1:' + settings.port + '/api/';
    try {
      const tags = await this.fetcher(base + 'tags', { redirect: 'error', signal: AbortSignal.timeout(2200) });
      if (!tags.ok) return rules('offline');
      const data = await tags.json() as { models?: { name?: string; model?: string; size?: number; remote_host?: string; remote_model?: string }[] };
      const installed = data.models?.some(item => (item.name ?? item.model) === settings.model
        && !item.remote_host && !item.remote_model && Number(item.size) > 0);
      if (!installed) return rules('missing_model');
      const names = context.skills.slice(0, 30).map(item => item.name);
      const schema = { type: 'object', properties: { intent: { enum: intents }, skill: { enum: [null, ...names] } },
        required: ['intent', 'skill'], additionalProperties: false };
      const response = await this.fetcher(base + 'chat', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(6500),
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: settings.model, stream: false, format: schema, keep_alive: '3m', think: false,
          options: { temperature: 0, num_predict: 128 },
          messages: [
            { role: 'system', content: 'Classify the intent only. Do not execute the task. Respond with JSON matching ' + JSON.stringify(schema) },
            { role: 'user', content: JSON.stringify({ text: text.slice(0, 4000), skills: context.skills.slice(0, 30) }) },
          ],
        }),
      });
      if (!response.ok) return rules('offline');
      const raw = await response.text();
      if (raw.length > 64000) return rules('invalid');
      let selection: Selection | null = null;
      try {
        const body = JSON.parse(raw);
        selection = validateSelection(JSON.parse(body.message?.content ?? ''), context.skills);
      } catch { /* Invalid output is handled by the rule fallback. */ }
      if (!selection) return rules('invalid');
      // A plain status query cannot authorize a different action or an unsolicited skill.
      // Longer requests such as "fix the progress bar" still use semantic routing.
      const statusOnly = /^(?:(?:请|帮我|请帮我)?(?:查看|查询|显示|看看|检查)?(?:当前)?(?:项目|任务|运行)?(?:状态|进度)|(?:(?:show|check|get)\s+)?(?:(?:current|the)\s+)?(?:(?:project|task|run)\s+)?(?:status|progress))\s*[?？。.!！]?$/iu.test(text.trim());
      if (statusOnly && (selection.intent !== 'status' || selection.skill !== null)) return rules('invalid');
      // Explicit skill names and high-risk intents retain the backend interpretation.
      selection.skill = skill ?? selection.skill;
      if (fallback.intent === 'notify') selection.intent = 'notify';
      return { ...enforce(selection, context, text), source: 'ollama' as const, reason: null };
    } catch {
      return rules('offline');
    }
  }
}
