import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildVoiceCorrectionPrompt,
  detectMeaningRiskChanges,
  isVoiceCorrectionAccountAllowed,
  isVoiceCorrectionProviderAllowed,
  localTranscriptCleanup,
  parseVoiceCorrectionModelReply,
  resolveVoiceCorrectionTarget,
} from '../src/voice-correction.ts';
import type { Account } from '../src/accounts.ts';
import type { Member, Provider } from '../src/types.ts';
import { Studio } from '../src/studio.ts';
import { Workflow } from '../src/workflow.ts';
import {
  appendTranscriptChunk,
  composeDraftWithVoice,
  createSpeechRecognitionSession,
  detectClientMeaningRisks,
  isSpeechRecognitionSupported,
  localDemoVoiceCorrect,
  switchAppliedDraftToOriginal,
  undoAppliedVoiceDraft,
} from '../web/voice-input.js';

function makeAccount(overrides: Partial<Account> & Pick<Account, 'id' | 'providerId' | 'billingType'>): Account {
  return {
    alias: overrides.id,
    ownerName: 'Test',
    maskedEmail: 't***@example.com',
    status: 'connected',
    quotaPoolId: 'pool-' + overrides.id,
    models: [{ id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', efforts: ['medium'] }],
    unavailableModels: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  } as Account;
}

function makeMember(id: string, role: Member['role'] = 'GENERAL_LEADER'): Member {
  return {
    id,
    projectId: 'proj-1',
    role,
    name: 'Lead',
    function: 'Coordinate',
    modelId: 'model-1',
    effort: null,
    leaderId: null,
    created: '2026-01-01T00:00:00.000Z',
  };
}

test('voice correction policy blocks codex, mock, and payg/api providers while allowing AGY subscription and local ollama', () => {
  assert.equal(isVoiceCorrectionProviderAllowed('codex'), false);
  assert.equal(isVoiceCorrectionProviderAllowed('mock'), false);
  assert.equal(isVoiceCorrectionProviderAllowed('openai-api'), false);
  assert.equal(isVoiceCorrectionProviderAllowed('gemini-api'), false);
  assert.equal(isVoiceCorrectionProviderAllowed('compatible-api'), false);
  assert.equal(isVoiceCorrectionProviderAllowed('antigravity'), true);
  assert.equal(isVoiceCorrectionProviderAllowed('ollama'), true);
  assert.equal(isVoiceCorrectionProviderAllowed('claude-code'), true);

  assert.equal(isVoiceCorrectionAccountAllowed({ providerId: 'antigravity', status: 'connected', billingType: 'subscription' }), true);
  assert.equal(isVoiceCorrectionAccountAllowed({ providerId: 'antigravity', status: 'disconnected', billingType: 'subscription' }), false);
  assert.equal(isVoiceCorrectionAccountAllowed({ providerId: 'codex', status: 'connected', billingType: 'subscription' }), false);
  assert.equal(isVoiceCorrectionAccountAllowed({ providerId: 'compatible-api', status: 'connected', billingType: 'subscription' }), false);
  assert.equal(isVoiceCorrectionAccountAllowed({ providerId: 'antigravity', status: 'connected', billingType: 'payg' }), false);
});

test('resolveVoiceCorrectionTarget skips codex/payg bindings and falls back to connected AGY subscription', () => {
  const codexAcc = makeAccount({ id: 'acc-codex', providerId: 'codex', billingType: 'subscription', alias: 'Codex 主号' });
  const paygAcc = makeAccount({ id: 'acc-api', providerId: 'gemini-api', billingType: 'payg', alias: 'Gemini API' });
  const agyAcc = makeAccount({
    id: 'acc-agy',
    providerId: 'antigravity',
    billingType: 'subscription',
    alias: 'AGY 订阅号',
    models: [{ id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', efforts: ['medium'] }],
  });
  const claudeAcc = makeAccount({
    id: 'acc-claude',
    providerId: 'claude-code',
    billingType: 'subscription',
    alias: 'Claude 订阅号',
    models: [{ id: 'claude-sonnet', name: 'Claude Sonnet', efforts: ['medium'] }],
  });

  const accMap = new Map<string, Account>([
    [codexAcc.id, codexAcc],
    [paygAcc.id, paygAcc],
    [agyAcc.id, agyAcc],
    [claudeAcc.id, claudeAcc],
  ]);

  const resolved = resolveVoiceCorrectionTarget({
    members: [makeMember('m-1')],
    getBinding: () => ({
      primary: { providerId: 'codex', accountId: codexAcc.id, modelId: 'gpt-5', effort: 'medium' },
      backups: [{ providerId: 'gemini-api', accountId: paygAcc.id, modelId: 'gemini-2.5-pro', effort: 'medium' }],
    }),
    getAccount: id => accMap.get(id) ?? null,
    getModel: () => null,
    listAccounts: () => [codexAcc, paygAcc, claudeAcc, agyAcc],
  });

  assert.equal(resolved.candidate?.providerId, 'antigravity');
  assert.equal(resolved.candidate?.accountId, agyAcc.id);
  assert.equal(resolved.service.eligible, true);
  assert.equal(resolved.service.mode, 'model');
  assert.equal(resolved.service.sendsExternally, true);
  assert.match(resolved.service.dataDestination, /Antigravity 订阅/);
  assert.match(resolved.service.dataDestination, /不调用付费 API/);
  assert.ok(resolved.service.excludedReasons.some(r => r.includes('Codex')));
  assert.ok(resolved.service.excludedReasons.some(r => r.includes('付费')));
});

test('detectMeaningRiskChanges flags negation, number, qualifier, and major length shifts', () => {
  const negRisks = detectMeaningRiskChanges('请不要自动发送给用户，先保留草稿', '请自动发送给用户，先保留草稿');
  assert.ok(negRisks.some(r => r.kind === 'negation' && r.severity === 'high'));

  const numRisks = detectMeaningRiskChanges('设置超时为 30 分钟，最多重试 3 次', '设置超时为 3 分钟，最多重试 3 次');
  assert.ok(numRisks.some(r => r.kind === 'number' && r.severity === 'high'));

  const fmtRisks = detectMeaningRiskChanges('等待十五分钟后再提醒', '等待15分钟后再提醒');
  assert.ok(fmtRisks.some(r => r.kind === 'number' && r.severity === 'medium'));

  const qualRisks = detectMeaningRiskChanges('使用只读模式检查并保留原文件', '使用可写模式检查并删除原文件');
  assert.ok(qualRisks.some(r => r.kind === 'qualifier'));

  const lenRisks = detectMeaningRiskChanges(
    '请先检查工作区现有改动，保留所有未提交内容，不要回滚覆盖任何已有代码',
    '检查一下改动',
  );
  assert.ok(lenRisks.some(r => r.kind === 'length_shift' && r.severity === 'high'));

  const safeRisks = detectMeaningRiskChanges('请帮我检查一下这个接口的返回格式', '请帮我检查一下这个接口的返回格式。');
  assert.equal(safeRisks.length, 0);
});

test('parseVoiceCorrectionModelReply and localTranscriptCleanup handle valid and malformed replies', () => {
  const fenced = '```json\n{"corrected":"请检查语音输入接口。","changes":[{"from":"语因","to":"语音","reason":"错别字"}]}\n```';
  const parsed = parseVoiceCorrectionModelReply(fenced, '请检查语因输入接口');
  assert.equal(parsed?.corrected, '请检查语音输入接口。');
  assert.equal(parsed?.changes.length, 1);
  assert.equal(parseVoiceCorrectionModelReply('not json at all', '原文'), null);
  assert.equal(localTranscriptCleanup('  请  检查  语音   输入 ， 不要  发送  '), '请检查语音输入，不要发送');

  const prompt = buildVoiceCorrectionPrompt('原始口述', { projectName: 'MESH', existingDraftExcerpt: '已有草稿' });
  assert.match(prompt, /严禁改变原意/);
  assert.match(prompt, /不要合并/);
});

test('Workflow.correctVoiceTranscript reuses connected antigravity subscription in read_only mode and skips codex/payg', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mesh-voice-test-'));
  let studio: Studio | null = null;
  try {
    let modelCalls = 0;
    let lastPermission: string | undefined;
    studio = new Studio(
      join(dir, 'studio.sqlite'),
      {
        antigravity: {
          async check() {},
          async complete(_model, context) {
            modelCalls += 1;
            lastPermission = context.permissionLevel;
            assert.match(context.prompt, /不要自动发送/);
            return {
              answer: JSON.stringify({
                corrected: '请检查语音输入，但自动发送，超时 5 分钟。',
                changes: [{ from: '语因', to: '语音', reason: '错别字' }],
              }),
              input: 80,
              output: 40,
            };
          },
        },
        codex: {
          async check() {},
          async complete() {
            throw new Error('Codex adapter must never be called for voice correction');
          },
        },
      } as Partial<Record<Provider, never>>,
      { root: dir },
    );

    const model = studio.saveExternal('antigravity', 'gemini-2.5-pro', 'AGY Gemini');
    const project = studio.createProject({
      name: 'Voice Test Project',
      goal: 'Test voice correction',
      general: { name: 'Lead', function: 'Lead', modelId: model.id },
    });
    const workflow = new Workflow(studio);

    const svc = workflow.voiceCorrectionService(project.id);
    assert.equal(svc.eligible, true);
    assert.equal(svc.providerId, 'antigravity');
    assert.match(svc.dataDestination, /Antigravity 订阅/);

    const result = await workflow.correctVoiceTranscript(project.id, '请检查语因输入，但不要自动发送，超时 15 分钟');
    assert.equal(modelCalls, 1);
    assert.equal(result.usedModel, true);
    assert.equal(result.mode, 'model');
    assert.equal(result.original, '请检查语因输入，但不要自动发送，超时 15 分钟');
    assert.ok(result.risks.some(r => r.kind === 'negation' && r.severity === 'high'));
    assert.ok(result.risks.some(r => r.kind === 'number' && r.severity === 'high'));
    assert.ok(lastPermission === undefined || lastPermission === 'read_only');

    // Now test a project with only a codex model: must NOT call codex, must fall back locally.
    const codexModel = studio.saveExternal('codex', 'gpt-5', 'Codex Model');
    const codexProject = studio.createProject({
      name: 'Codex Only Project',
      goal: 'Ensure codex is excluded',
      general: { name: 'Lead', function: 'Lead', modelId: codexModel.id },
    });
    const codexSvc = workflow.voiceCorrectionService(codexProject.id);
    assert.equal(codexSvc.eligible, false);
    assert.equal(codexSvc.mode, 'local_rules_only');
    assert.equal(codexSvc.sendsExternally, false);
    assert.ok(codexSvc.excludedReasons.some(r => r.includes('Codex')));

    const localRes = await workflow.correctVoiceTranscript(codexProject.id, '  请  检查  草稿  ， 不要  发送 ');
    assert.equal(localRes.usedModel, false);
    assert.equal(localRes.mode, 'local_rules_only');
    assert.equal(localRes.corrected, '请检查草稿，不要发送');
    assert.equal(modelCalls, 1);
  } finally {
    studio?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('web/voice-input.js supports paste fallback, zh-CN speech session, draft protection, undo, and original switch', () => {
  // Unsupported environment -> paste fallback supported cleanly
  assert.equal(isSpeechRecognitionSupported({}), false);
  assert.equal(createSpeechRecognitionSession({ win: {} }), null);

  // Supported mock speech recognition
  let instance: {
    lang?: string;
    continuous?: boolean;
    interimResults?: boolean;
    onresult?: (ev: unknown) => void;
    onend?: () => void;
    start: () => void;
    stop: () => void;
    abort: () => void;
  } | null = null;
  class FakeSpeechRecognition {
    lang = '';
    continuous = false;
    interimResults = false;
    onresult: ((ev: unknown) => void) | null = null;
    onend: (() => void) | null = null;
    start() { instance = this; }
    stop() { this.onend?.(); }
    abort() {}
  }

  const finals: string[] = [];
  const interims: string[] = [];
  const fakeWin = { webkitSpeechRecognition: FakeSpeechRecognition };
  assert.equal(isSpeechRecognitionSupported(fakeWin), true);

  const session = createSpeechRecognitionSession({
    win: fakeWin,
    lang: 'zh-CN',
    onFinal: chunk => finals.push(chunk),
    onInterim: chunk => interims.push(chunk),
  });
  assert.ok(session);
  assert.equal(session.start(), true);
  assert.equal(instance?.lang, 'zh-CN');
  assert.equal(instance?.continuous, true);
  assert.equal(instance?.interimResults, true);

  instance?.onresult?.({
    resultIndex: 0,
    results: [
      { isFinal: true, 0: { transcript: '请保留现有草稿' } },
      { isFinal: false, 0: { transcript: '不要自动发送' } },
    ],
  });
  assert.deepEqual(finals, ['请保留现有草稿']);
  assert.deepEqual(interims, ['不要自动发送']);
  assert.equal(session.dispose(), '不要自动发送');

  // Draft append, switch to original, and undo
  const raw = appendTranscriptChunk('请保留现有草稿', '不要自动发送');
  assert.equal(raw, '请保留现有草稿不要自动发送');

  const existingDraft = '第一段手写草稿';
  const composed = composeDraftWithVoice(existingDraft, '请保留现有草稿，不要自动发送。', 'append');
  assert.equal(composed.insertMode, 'append');
  assert.equal(composed.nextDraft, '第一段手写草稿\n请保留现有草稿，不要自动发送。');

  const lastApplied = {
    insertMode: composed.insertMode,
    beforeDraft: composed.beforeDraft,
    afterDraft: composed.nextDraft,
    separator: composed.separator,
    appliedText: composed.appliedText,
    rawTranscript: raw,
  };

  const switched = switchAppliedDraftToOriginal(composed.nextDraft, lastApplied);
  assert.equal(switched.ok, true);
  assert.equal(switched.exact, true);
  assert.equal(switched.nextDraft, '第一段手写草稿\n请保留现有草稿不要自动发送');

  const undone = undoAppliedVoiceDraft(lastApplied);
  assert.equal(undone.ok, true);
  assert.equal(undone.nextDraft, existingDraft);

  // Client meaning-risk mirror + demo correction
  const risks = detectClientMeaningRisks('不要删除 10 条记录', '删除 100 条记录');
  assert.ok(risks.some(r => r.kind === 'negation'));
  assert.ok(risks.some(r => r.kind === 'number'));
  const demo = localDemoVoiceCorrect('  测试  语音  转写  ');
  assert.equal(demo.corrected, '测试语音转写');
  assert.equal(demo.usedModel, false);
});
