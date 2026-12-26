// Run with node test/smoke-real.mjs --supervision-only.
// Keep the real local HTTP server, UI, workflow, and review gate. Only model I/O is replaced.
import assert from 'node:assert/strict';

const calls = [];
export const supervisorFixture = {
  tag: 'smoke-supervision',
  async complete({ member, prompt, execution }) {
    const first = !calls.some(c => c.id === member.id);
    const signal = execution?.signal;
    calls.push({ id: member.id, prompt, signal });
    if (member.name === 'Alpha' && first) {
      assert.ok(signal);
      if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      // A provider may still resolve after cancellation. This output must be fenced.
      return { answer: 'STALE-SUPERVISOR-ALPHA', input: 4, output: 3 };
    }
    const answer = member.role === 'REVIEWER'
      ? JSON.stringify({ decision: 'APPROVE', notes: 'Fixture review complete.' })
      : member.name + ' report';
    return { answer, input: 4, output: 3 };
  },
};

export async function checkSupervision({ ui, api, until, activeRuns, service, browserErrors }) {
  const { studio } = service;
  const modelId = studio.saveOllama({
    name: 'Supervisor fixture', model: supervisorFixture.tag, port: 11434, temperature: 0, maxOutput: 1024, timeoutMs: 60000,
  }).id;
  async function click(selector) {
    const pos = await until('clickable ' + selector, () => ui.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el || el.disabled || !el.getClientRects().length) return;
      el.scrollIntoView({block: 'center', inline: 'nearest', behavior: 'instant'});
      const r = el.getBoundingClientRect(), x = r.left + r.width/2, y = r.top + r.height/2;
      return el.contains(document.elementFromPoint(x,y)) ? { x, y } : null;
    })()`));
    for (const type of ['mousePressed','mouseReleased']) {
      await ui.cdp('Input.dispatchMouseEvent', { type, ...pos, button: 'left', clickCount: 1 });
    }
  }
  await ui.cdp('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  try {
    for (const last of ['resume', 'replace', 'fire']) {
      const p = studio.createProject({
        name: 'Smoke · supervision ' + last, goal: 'Verify member controls',
        general: { name: 'Boss', modelId }, reviewer: { name: 'Reviewer', modelId },
      });
      const lead = studio.addMember(p.id, { name: 'Lead', modelId, role: 'LEADER', function: '协调' });
      const [a,b] = ['Alpha','Beta'].map(name => studio.addMember(p.id, {
        name, modelId, leaderId: lead.id, role: 'PARTICIPANT', function: '分析' + name,
      }));
      const base = '/api/projects/' + p.id;
      const run = await api(base + '/runs', { prompt: '两个成员分别并行分析，汇总实际结论。', executionMode: 'team' });
      const runBase = base + '/runs/' + run.id;
      activeRuns.add(runBase);
      const alpha = await until('Alpha started', () => calls.find(c => c.id === a.id));
      const member = async () => (await api(runBase + '/supervision')).members.find(m => m.id === a.id);
      await ui.go('/');
      await click(`[data-open-project="${p.id}"]`);
      await click('[role=tab][data-switch-tab="supervision"]');
      const card = `.supervision-panel [data-supervisor-member="${a.id}"]`;
      await ui.wait(card);
      assert.equal(await ui.evaluate('document.querySelectorAll(".supervision-panel [data-supervisor-member]").length'), 5);
      assert.equal(await ui.evaluate(`document.querySelectorAll('[data-supervisor-member="${lead.id}"] [data-supervisor-action]').length`), 0);
      const form = '#supervisor-control-form';
      async function act(action, note) {
        await click(`${card} [data-supervisor-action="${action}"]`);
        await ui.wait(form + '[data-supervisor-command="' + action + '"]');
        if (note) await ui.set(form + ' [name=note]', note);
        if (action === 'replace') await ui.set(form + ' [name=replacementId]', b.id);
        await click(form + ' button[type=submit]');
        await until(action + ' submitted', () => ui.evaluate('!document.querySelector("#supervisor-control-form")?.getClientRects().length'));
      }
      if (last === 'resume') {
        await act('pause');
        await until('paused', async () => (await member()).mode === 'paused');
        assert.equal(alpha.signal.aborted, true);
        await until('Beta unaffected', () => calls.some(c => c.id === b.id));
        assert.equal((await api(base)).runs[0].state, 'RUNNING');
        await act('query', '请提供复核证据');
        await act('warn', '先核对事实');
      } else if (last === 'fire') {
        await click(card + ' [data-supervisor-action="fire"]');
        await click(form + ' [data-close-modal]');
        assert.equal(alpha.signal.aborted, false, 'Cancelling the dialog must not stop Alpha');
      }
      await act(last);
      await until(last + ' finished', async () => (await api(base)).runs[0].state === 'APPROVED');
      activeRuns.delete(runBase);
      assert.ok(alpha.signal.aborted, 'The original invocation must stop');
      const attempts = calls.filter(c => c.id === a.id);
      assert.equal(attempts.length, last === 'resume' ? 2 : 1);
      if (last === 'resume') {
        assert.match(attempts[1].prompt, /先核对事实/);
        assert.match(attempts[1].prompt, /请提供复核证据/);
      } else {
        const owner = last === 'replace' ? b.id : lead.id;
        assert.equal(calls.filter(c => c.id === owner && c.prompt.includes('(worker:' + a.id + ':work)')).length, 1);
        assert.equal((await member()).mode, last === 'replace' ? 'replaced' : 'fired');
      }
      assert.ok(!calls.some(c => c.prompt.includes('STALE-SUPERVISOR-ALPHA')));
      await ui.wait('.supervision-review .status-pill.success');
      assert.equal(await ui.evaluate('document.querySelectorAll(".supervision-panel [data-supervisor-action]").length'), 0);
      assert.deepEqual([...browserErrors], []);
      console.log('PASS browser supervision: ' + last + ' stopped the old call, no stale output, review approved.');
    }
  } catch (error) {
    const page = await ui.evaluate('document.body.innerText.slice(-1100)');
    throw new Error(error.message + '\n' + page + '\n' + [...browserErrors].join('\n'), { cause: error });
  } finally {
    await ui.cdp('Emulation.clearDeviceMetricsOverride');
  }
}
