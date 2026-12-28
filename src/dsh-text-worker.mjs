// Runs under DSH's Electron Node runtime. Compose only first-party account and
// language-model services, never an agent loop, a profile, plugins from disk or a shell.
import { createRequire } from 'node:module';
import { dirname, sep } from 'node:path';

const provider = 'deepseek-account';
export async function accountOnly(entry) {
  const requireDSH = createRequire(entry);
  const root = dirname(dirname(dirname(entry))) + sep;
  function bundled(name) {
    const id = '@deepseek-ai/' + name;
    if (!requireDSH.resolve(id).startsWith(root)) throw Error('bundle');
    return requireDSH(id);
  }
  const ctx = new (bundled('cordis').Context)();
  const fibers = ['dsh-credentials-local', 'dsh-authorization', 'dsh-deepseek-account',
    'dsh-deepseek-auth', 'dsh-llm', 'dsh-llm-deepseek-account'].map(name => {
    const plugin = bundled(name);
    return ctx.plugin(plugin.default || plugin, name === 'dsh-credentials-local' ? { watch:false } : {});
  });
  await Promise.all(fibers.map(fiber => fiber.await()));
  // Registration completes on the next event loop turn on some desktop builds.
  for (let n = 0; n < 80; n++) {
    if (ctx.get('deepseekAccount') && ctx.get('llm')?.listProviders().some(p => p.id === provider)) break;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  const services = ctx.llm.listProviders();
  if (services.length !== 1 || services[0].id !== provider ||
      ['tools','agent','shell','fs','mcp','execHost','terminal'].some(id => ctx.get(id))) throw Error('unexpected services');
  return ctx.llm;
}

export async function textRequest(llm, input) {
  const models = (await llm.listModels(provider)).filter(m => m.provider === provider &&
    typeof m.id === 'string' && /^[a-z0-9][a-z0-9_.-]{0,99}$/i.test(m.id)).map(m => provider + '/' + m.id);
  if (input.op === 'catalog') return {models};
  if (input.op !== 'message' || input.metered !== true || !models.includes(input.model)
      || !Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 65536
      || typeof input.text !== 'string' || !input.text.trim()) return {error:'selection'};
  let answer = '', usage, stop = false;
  const tokens = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
  const receipt = () => ({model:input.model,input:tokens(usage?.inputTokens),output:tokens(usage?.outputTokens),cached:tokens(usage?.cacheReadTokens)});
  const failed = () => ({error:'response',...receipt()});
  const stream = llm.stream({
    provider, model: input.model.slice(provider.length + 1), tools: [], maxTokens:input.limit,
    system:'Answer the user in plain text or Markdown. You have no tools, filesystem, terminal or external actions. Never claim to have performed actions.',
    messages:[{role:'user',content:[{type:'text',text:input.text}]}],
  });
  try {
    for await (const chunk of stream) {
      if (stop) return failed();
      switch (chunk.type) {
        case 'text-delta':
          if (typeof chunk.text !== 'string' || answer.length + chunk.text.length > 128000) return failed();
          answer += chunk.text;
          break;
        case 'block-start':
        case 'block-end':
          if (!['text','reasoning'].includes(chunk.blockType ?? chunk.block?.type)) return failed();
          break;
        case 'reasoning-delta': break;
        case 'usage': usage=chunk.usage; break;
        case 'finish':
          if (chunk.reason?.kind !== 'stop') return failed();
          stop=true;
          break;
        default: return failed();
      }
    }
  } catch { return failed(); }
  if (!stop || !answer.trim()) return failed();
  return {answer,...receipt()};
}

if (process.env.MESH_DSH_BUNDLE && process.argv[2] === '--mesh-text-worker') {
  let result = {error:'runtime'};
  try {
    let payload = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) {
      payload += chunk;
      if (payload.length > 512000) throw Error('input');
    }
    const llm = await accountOnly(process.env.MESH_DSH_BUNDLE);
    result = await textRequest(llm, JSON.parse(payload));
  } catch { /* Do not forward provider diagnostics or account details to stdout. */ }
  process.stdout.write(JSON.stringify(result) + '\n', () => process.exit(0));
}
