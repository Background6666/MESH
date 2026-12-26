import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { crc32, deflateSync } from 'node:zlib';
import { regressionChecks, regressionFailure, screenshotScope, verifySceneImage } from '../src/local-godot-proof.ts';
import { Studio } from '../src/studio.ts';
import { Workflow } from '../src/workflow.ts';
import type { ModelAdapter } from '../src/models.ts';

function scenePng(mode: string) {
  const chunk = (key: string, data: Buffer) => {
    const frame = Buffer.alloc(data.length + 12);
    frame.writeUInt32BE(data.length);
    frame.write(key, 4);
    data.copy(frame, 8);
    frame.writeUInt32BE(crc32(frame.subarray(4, -4)), frame.length - 4);
    return frame;
  };
  const raw = Buffer.alloc(641 * 90);
  for (let y = 0; y < 90; y++) for (let x = 0; x < 160; x++) {
    raw[641 * y + 1 + x * 4] = mode === 'blank' ? 10 : x;
    raw[641 * y + 4 + x * 4] = mode === 'transparent' ? 0 : 255;
  }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', Buffer.from('000000a00000005a0806000000', 'hex')),
    chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

test('Godot local proof: only SceneTree checks and structurally valid, visible images', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mesh-godot-proof-'));
  try {
    mkdirSync(join(dir, 'tests'));
    for (const path of ['check.gd', 'battle_check.gd', 'tests/test_move.gd', 'arbitrary.gd', 'bad;cmd_check.gd']) {
      writeFileSync(join(dir, path), 'extends SceneTree\n');
    }
    writeFileSync(join(dir, 'helper_check.gd'), 'extends Node\n');
    assert.deepEqual(regressionChecks(dir).map(c => c.args.at(-1)), ['res://battle_check.gd', 'res://check.gd', 'res://tests/test_move.gd']);
    assert.ok(regressionFailure('failed: 3'));
    assert.ok(!regressionFailure('0 failures'));
    assert.equal(screenshotScope('运行回归，提供主场景截图'), 'main_scene');
    assert.equal(screenshotScope('点击按钮后截图'), 'specific');
    assert.equal(screenshotScope('不要截图'), 'none');
    const file = join(dir, 'scene.png');
    for (const bad of [scenePng('blank'), scenePng('transparent'), scenePng('color').subarray(0, 40), Buffer.from('bad')]) {
      writeFileSync(file, bad);
      assert.throws(() => verifySceneImage(file));
    }
    writeFileSync(file, scenePng('color'));
    assert.equal(verifySceneImage(file).width, 160);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

async function runProject(mode: string, realBin?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'mesh-godot-gate-'));
  const bin = mkdtempSync(join(tmpdir(), 'mesh-fake-engine-'));
  let reviews = 0;
  const adapter: ModelAdapter = {
    async check() {},
    async complete(_model, { member }) {
      const answer = member.role === 'REVIEWER'
        ? JSON.stringify({ decision: ++reviews === 1 ? 'REJECT' : 'APPROVE', notes: '补充交付摘要' })
        : '交付验证。' + reviews;
      return { answer, input: 1, output: 1, toolMode: 'platform' as const }; },
  };
  const studio = new Studio(':memory:', { codex: adapter, antigravity: adapter });
  try {
    writeFileSync(join(dir, 'project.godot'), 'config_version=5\n[application]\nconfig/name="Gate"\nrun/main_scene="res://main.tscn"\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n');
    writeFileSync(join(dir, 'main.tscn'), '[gd_scene format=3]\n[node name="Visible" type="ColorRect"]\noffset_right=400.0\noffset_bottom=300.0\ncolor=Color(0.1, 0.8, 0.2, 1)\n');
    if (mode !== 'missing') writeFileSync(join(dir, 'move_check.gd'), 'extends SceneTree\nfunc _initialize():\n    print("MOVE_OK")\n    quit(0)\n');
    const script = join(bin, 'engine.mjs');
    writeFileSync(script, [
      'import { writeFileSync } from "node:fs";',
      'if (process.argv.includes("res://move_check.gd")) console.log(' + JSON.stringify(mode === 'fail' ? '[FAIL] movement' : 'MOVE_OK') + ');',
      'if (process.argv.includes("--windowed")) {',
      'writeFileSync(process.argv.at(-1), Buffer.from("' + scenePng(mode).toString('base64') + '", "base64"));',
      'console.log("MESH_MAIN_SCENE_CAPTURED"); }',
    ].join('\n'));
    const workflow = new Workflow(studio, { godotExecutable: realBin ?? { file: process.execPath, args: [script] } });
    const project = studio.createProject({ name: 'proof', goal: '测试', workMode: 'work', workspaceDir: dir,
      reviewer: mode === 'reuse' ? { name: '审查', modelId: studio.saveExternal('antigravity', 'gemini-4-neon', 'AGY').id } : undefined,
      general: { name: '执行', modelId: studio.saveExternal('codex', 'gpt-6-luna', 'Codex').id } });
    const prompt = mode === 'special' ? '运行回归，点击按钮后截图' : '运行回归，提供主场景截图';
    const id = workflow.start(project.id, prompt, undefined, undefined, { executionMode: 'fast_direct', autoWorktree: false, toolMode: 'platform', permissionLevel: 'workspace' });
    const deadline = Date.now() + 60_000;
    let row;
    do {
      await delay(50);
      row = workflow.snapshot(project.id).runs.find(r => r.id === id);
    } while (row?.state === 'RUNNING' && Date.now() < deadline);
    const proof = studio.store.deliverable(project.id, id, { versionNo: 1 })?.testEvidence;
    if (mode === 'reuse') {
      assert.equal(row?.state, 'APPROVED', JSON.stringify(workflow.snapshot(project.id).events.slice(-3)));
      const second = studio.store.deliverable(project.id, id, { versionNo: 2 })?.testEvidence;
      assert.equal(second?.sceneImage?.path, proof?.sceneImage?.path);
      assert.ok(second?.checks.some(c => c.command.startsWith('[reused]')));
      return;
    }
    assert.equal(row?.state, mode === 'pass' ? 'COMPLETED' : 'PAUSED', mode + JSON.stringify(proof ?? workflow.snapshot(project.id).events.slice(-3)));
    assert.equal(proof?.failed, mode !== 'pass');
    if (mode === 'pass') {
      assert.ok(proof?.checks.some(c => c.command.includes('move_check.gd') && c.output.includes('MOVE_OK')));
      assert.ok(proof.sceneImage && readFileSync(proof.sceneImage.path).length > 0);
      assert.equal(verifySceneImage(proof.sceneImage.path).sha256, proof.sceneImage.sha256);
      if (realBin) console.log('verified image', proof.sceneImage.path, proof.sceneImage.width, proof.sceneImage.height);
    }
  } finally {
    studio.close();
    for (const tmp of [dir, bin]) rmSync(tmp, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
}

test('Godot local proof: normal no-review workflow blocks failed regression, missing script, blank and insufficient shot', async () => {
  for (const mode of ['pass', 'missing', 'fail', 'blank', 'special', 'reuse']) await runProject(mode);
});

if (process.env.MESH_TEST_GODOT_BIN) test('Real Godot temporary project: headless regression and rendered scene', async () => {
  await runProject('pass', process.env.MESH_TEST_GODOT_BIN);
});

