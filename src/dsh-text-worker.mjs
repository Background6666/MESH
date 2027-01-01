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

// Progress is advisory. Only count visible text deltas, never block snapshots
// or reasoning. Keep the stream used for the actual response untouched.
function streamProgress(notify) {
  let previous = '', chars = 0, spaces = 0, output = 0, sentChars = 0, sentOutput = 0;
  let nextAnswer = 0, nextTokens = 0, nextActivity = 0;
  const send = event => {
    try { Promise.resolve(notify(event)).catch(() => {}); } catch { /* observer failure */ }
  };
  function flush(now = Infinity) {
    if (chars > sentChars && now >= nextAnswer) {
      sentChars = chars;
      nextAnswer = now + 250;
      send({kind:'answer', chars});
    }
    if (output > sentOutput && now >= nextTokens) {
      sentOutput = output;
      nextTokens = now + 250;
      send({kind:'tokens', tokens:output});
    }
  }
  return {
    flush,
    block() { previous = ''; },
    activity(kind = 'activity') {
      const now = Date.now();
      if (now < nextActivity) return;
      nextActivity = now + 1000;
      send({kind});
    },
    text(delta) {
      if (!delta || delta === previous) return;
      // Replays and growing snapshots must not inflate progress.
      const added = delta.startsWith(previous) ? delta.slice(previous.length) : delta;
      previous = delta;
      // Count Unicode code points, including internal spaces only once real
      // output follows them. Blank deltas alone cannot signal an answer.
      for (const char of added) {
        if (/\S/u.test(char)) { chars += 1 + spaces; spaces = 0; }
        else if (chars) spaces++;
      }
      flush(Date.now());
    },
    usage(count) {
      if (count > output) {
        output = count;
        flush(Date.now());
      }
    },
  };
}

export async function textRequest(llm, input, onProgress) {
  const models = (await llm.listModels(provider)).filter(m => m.provider === provider &&
    typeof m.id === 'string' && /^[a-z0-9][a-z0-9_.-]{0,99}$/i.test(m.id)).map(m => provider + '/' + m.id);
  if (input.op === 'catalog') return {models};
  if (input.op !== 'message' || input.metered !== true || !models.includes(input.model)
      || !Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 65536
      || typeof input.text !== 'string' || !input.text.trim()) return {error:'selection'};
  let answer = '', usage, stop = false;
  let reasoningBlock = false;
  const progress = typeof onProgress === 'function' ? streamProgress(onProgress) : undefined;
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
          if (reasoningBlock) { progress?.activity(); break; }
          answer += chunk.text;
          progress?.text(chunk.text);
          break;
        case 'block-start':
        case 'block-end': {
          const type = chunk.blockType ?? chunk.block?.type;
          if (!['text','reasoning'].includes(type)) return failed();
          if (reasoningBlock && type !== 'reasoning') return failed();
          reasoningBlock = chunk.type === 'block-start' && type === 'reasoning';
          progress?.block();
          break;
        }
        case 'reasoning-delta': if (typeof chunk.text === 'string' && chunk.text.trim()) progress?.activity('reasoning'); break;
        case 'usage':
          usage=chunk.usage;
          progress?.usage(tokens(usage?.outputTokens));
          break;
        case 'finish':
          if (chunk.reason?.kind !== 'stop') return failed();
          stop=true;
          break;
        default: return failed();
      }
    }
  } catch { return failed(); }
  finally { progress?.flush(); }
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
    // Only progress-aware callers open IPC. stdout remains one final receipt.
    const notify = process.send && (event => process.send(event, () => {}));
    result = await textRequest(llm, JSON.parse(payload), notify);
  } catch { /* Do not forward provider diagnostics or account details to stdout. */ }
  process.stdout.write(JSON.stringify(result) + '\n', () => process.exit(0));
}
