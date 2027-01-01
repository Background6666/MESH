import { modelFamily, remainingQuota } from './model-recommendations.ts';
import { directEvidence } from './adaptive-routing.ts';
import type { RoutingHistory } from './adaptive-routing.ts';
import type { ProviderQuota } from './types.ts';

type Difficulty = 'simple' | 'moderate' | 'complex';
const parallel = /并行开发|分工|多模块|跨端|多方案|分别实现|多个独立|parallel|multi[- ]module/i;
const collaboration = /团队|小组|成员|协作|协同|配合|共同|联手|合作|并行|分头|分配|派工|分派|增援|拆分|分模块|独立(?:复核|审查)|多端|(?:[两双二三四五六七八九十多]|\d{1,2})\s*(?:人|名|位|个?\s*(?:AI|智能体|模型|代理|agent))|\b(?:teams?|collaborat\w*|multi[- ]?agents?|agents|delegate|together|split the work)\b/i;
const allowsDirect = (text: string) => !parallel.test(text) && !collaboration.test(text);
export function smartDifficulty(text: string): Difficulty {
  if (parallel.test(text) || /重构|架构|性能|寻路|同步|死锁|多次失败|复杂|安全|迁移|refactor|architecture|optimi[sz]|deadlock|pathfind/i.test(text)) return 'complex';
  if (text.length < 160 && !/团队|协作|并行|独立审查|多个文件|multi[- ]file|team work/i.test(text)
      && /文案|颜色|改名|改成|替换|错字|错别字|翻译|润色|摘要|总结|概括|解释一下|改标题|改一下|rename|typo|replace|label|summari[sz]e|translate|proofread/i.test(text)) return 'simple';
  return 'moderate';
}

export function smartTeam(text: string, difficulty: Difficulty, left: number | null, workers: number,
  leaders: number, staffing: boolean, budget: number, history?: RoutingHistory) {
  const solo = (reason: string) => ({ team: false, limit: 0, reason });
  if (/单人|单个\s*AI|不要并行|只改一个文件|single agent/i.test(text)) return solo('指定单人执行');
  if (difficulty !== 'complex') return solo('集中执行，省去拆单');
  if (left !== null && left <= 20) return solo('负责人额度较低，减少协调调用');
  if (!workers && !leaders && !staffing) return solo('没有可用协作者，单人执行');
  if (!parallel.test(text) && /只改|仅修改|同一文件/.test(text)) return solo('改动集中，避免并发写入');
  const limit = Math.max(0, Math.min(budget - leaders, left === null || left < 45 ? 2 : 4));
  if (!leaders && !limit) return solo('预算有限，单人执行');
  if (history && allowsDirect(text)) {
    const reason = directEvidence(history, prior => allowsDirect(prior) && smartDifficulty(prior) === difficulty);
    if (reason) return solo(reason);
  }
  return { team: true, limit, reason: '团队规划，按模块分工' };
}

// Only select text models from the same subscribed account and model family.
export function smartPick(provider: string, primary: string, models: {id:string; available?: boolean; status?: string}[],
  quota: ProviderQuota | null, difficulty: Difficulty, unavailableModels: readonly string[] = []) {
  const family = modelFamily(primary.toLowerCase(), provider);
  const value = remainingQuota({id:'', providerId:provider, quota}, family);
  const left = typeof value === 'number' || value === null ? value : value.critical;
  const keep = { name: primary, left };
  if (left === 0 || quota?.available === false || !['codex','antigravity','claude-code'].includes(provider)) return keep;
  const light = left !== null && left <= 20 || difficulty === 'simple';
  if (!light && difficulty !== 'complex') return keep;
  const tier = light ? /mini|luna|flash|hydrogen|haiku/i : /astra|opus|carbon/i;
  if (tier.test(primary)) return keep;
  const choice = models.find(m => m.available !== false && m.status !== 'unavailable' && !unavailableModels.includes(m.id)
    && tier.test(m.id) && !/image|video|audio|vision|preview|router|orchestrator/i.test(m.id)
    && modelFamily(m.id.toLowerCase(), provider) === family);
  return {name: choice?.id ?? primary, left};
}
