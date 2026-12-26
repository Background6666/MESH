import { createHash } from 'node:crypto';
import { lstatSync, mkdtempSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, inflateSync } from 'node:zlib';
import type { GodotCheck } from './godot.ts';

export type SceneImage = { path: string; sha256: string; width: number; height: number; scope: 'main_scene' };

export function screenshotScope(prompt: string): 'none' | 'main_scene' | 'specific' {
  const clauses = prompt.split(/[，,。；;\n]/).filter(s => /截图|截屏|screenshot/i.test(s)
    && !/不要|禁止|无需|不必|不用|不需要|(?:no|without|don't|do not)\s+(?:take\s+)?(?:a\s+)?screenshot/i.test(s));
  if (!clauses.length) return 'none';
  // The default renderer cannot verify UI interactions, alternate levels, or named states.
  if (/点击|拖拽|拖动|切换|展开|收起|交火|对比|操作后|点击后|多张|[两二三四五2-9]\s*张|click|drag|after|before|multiple/i.test(prompt)) return 'specific';
  return clauses.every(s => /^(?:请|给我|并|再|提供|附上|给出|生成|发|保存|拍摄|运行|测试|验证|实测|需要|做|一张|主场景|启动|默认|游戏|画面|可见|实际|真实|的|窗口|预览|和|及|，|、|：|\s|godot|please|take|a|of|the|main|scene|and|capture|visible|screenshot|截图|截屏|[.!！])+$/.test(s.toLowerCase().trim())) ? 'main_scene' : 'specific';
}

// Only project-local, non-link SceneTree test entry points. No shell, package scripts, or arguments from a response.
export function regressionChecks(root: string): GodotCheck[] {
  const checks: GodotCheck[] = [];
  for (const folder of ['', 'tests', 'test']) {
    const dir = join(root, folder);
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
    for (const name of readdirSync(dir).sort()) {
      if (!/^(?:\w+_)?check\.gd$/i.test(name)
        && !(folder && /^(?:(?:headless|regression|test|smoke|run_tests|run_all)(?:_\w+)?|\w+_(?:test|regression|smoke))\.gd$/i.test(name))) continue;
      const file = join(dir, name);
      const st = lstatSync(file);
      if (!st.isFile() || st.size > 1024 * 1024 || !/^\s*extends\s+SceneTree\b/m.test(readFileSync(file, 'utf8'))) continue;
      if (checks.length >= 48) throw new Error('超过 48 个独立 Godot 测试入口，未完成回归检查。');
      const path = 'res://' + (folder ? folder + '/' : '') + name;
      checks.push({ label: 'godot --headless --script ' + path, args: ['--headless', '--path', root, '--script', path] });
    }
  }
  return checks;
}

export function regressionFailure(out: string) {
  return out.split(/\r?\n/).find(line =>
    /^\s*(?:\[(?:FAIL(?:ED)?|ERROR)\]|FAIL(?:ED)?\b|not ok\b|Assertion failed|测试失败|回归失败)|\b(?:failed|failures?|errors?)\s*[:=]\s*[1-9]|\b[1-9]\d*\s+(?:failed|failures?|errors?)\b|^\s*0 tests?\b/i.test(line));
}

// Decode Godot's bounded, non-interlaced RGB(A) PNG, including all five row filters.
// Merely matching the PNG header cannot distinguish a transparent or blank viewport.
export function verifySceneImage(path: string): SceneImage {
  const st = lstatSync(path);
  if (!st.isFile() || st.nlink !== 1 || st.size > 32 * 1024 * 1024) throw Error('截图文件无效');
  const png = readFileSync(path);
  if (png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw Error('不是 PNG 截图');
  let width = 0, height = 0, channels = 0, end = false;
  const blocks: Buffer[] = [];
  for (let i = 8; i + 12 <= png.length;) {
    const len = png.readUInt32BE(i);
    const pos = i + 8, next = pos + len + 4;
    if (next > png.length || crc32(png.subarray(i + 4, next - 4)) !== png.readUInt32BE(next - 4)) throw Error('PNG 数据已损坏');
    const type = png.toString('ascii', i + 4, pos);
    if (type === 'IHDR' && i === 8 && len === 13) {
      width = png.readUInt32BE(pos);
      height = png.readUInt32BE(pos + 4);
      channels = png[pos + 9] === 6 ? 4 : png[pos + 9] === 2 ? 3 : 0;
      if (!channels || png[pos + 8] !== 8 || png[pos + 10] || png[pos + 11] || png[pos + 12]
          || width < 160 || height < 90 || width > 8192 || height > 8192 || width * height > 9_000_000) throw Error('截图尺寸或像素格式无效');
    } else if (type === 'IDAT' && channels && blocks.length < 4096) blocks.push(png.subarray(pos, next - 4));
    else if (type === 'IEND' && len === 0 && next === png.length) end = true;
    else if (!channels || /^[A-Z]/.test(type) || type === 'tRNS') throw Error('不支持的 PNG 数据块');
    i = next;
  }
  if (!end || !blocks.length) throw Error('截图不完整');
  const stride = width * channels + 1;
  const data = inflateSync(Buffer.concat(blocks), { maxOutputLength: stride * height });
  if (data.length !== stride * height) throw Error('截图像素不完整');
  let visible = 0, contrast = 0, first = 0, similar = 0;
  for (let row = 0; row < data.length; row += stride) {
    const filter = data[row];
    if (filter > 4) throw Error('PNG 行过滤器无效');
    for (let j = row + 1; j < row + stride; j++) {
      const left = j > row + channels ? data[j - channels] : 0;
      const up = row ? data[j - stride] : 0;
      const diag = row && j > row + channels ? data[j - stride - channels] : 0;
      let delta = 0;
      if (filter === 1) delta = left;
      if (filter === 2) delta = up;
      if (filter === 3) delta = (left + up) >> 1;
      if (filter === 4) {
        const a = Math.abs(up - diag), b = Math.abs(left - diag), c = Math.abs(left + up - 2 * diag);
        delta = a <= b && a <= c ? left : b <= c ? up : diag;
      }
      data[j] += delta;
    }
    for (let p = row + 1; p < row + stride; p += channels) {
      if (channels === 4 && data[p + 3] < 64) continue;
      visible++;
      if (similar <= 0) first = p;
      if (Math.max(Math.abs(data[p] - data[first]), Math.abs(data[p + 1] - data[first + 1]), Math.abs(data[p + 2] - data[first + 2])) > 12) { similar--; contrast++; }
      else similar++;
    }
  }
  if (visible < width * height / 10 || contrast < width * height / 1000) throw Error('截图空白、透明或无可辨内容');
  return { path, sha256: createHash('sha256').update(png).digest('hex'), width, height, scope: 'main_scene' };
}

const CAPTURE = [
  'extends SceneTree',
  'func _initialize():',
  '    capture.call_deferred()',
  'func capture():',
  '    var scene = ProjectSettings.get_setting("application/run/main_scene", "")',
  '    if scene == "" or change_scene_to_file(scene) != OK:',
  '        quit(1)',
  '        return',
  '    for i in range(12):',
  '        await process_frame',
  '    await RenderingServer.frame_post_draw',
  '    if current_scene == null:',
  '        quit(1)',
  '        return',
  '    var image = root.get_texture().get_image()',
  '    if image == null or image.is_empty() or image.save_png(OS.get_cmdline_user_args()[0]) != OK:',
  '        quit(1)',
  '        return',
  '    print("MESH_MAIN_SCENE_CAPTURED")',
  '    quit(0)',
].join('\n');

export function sceneCapture(root: string) {
  const dir = mkdtempSync(join(tmpdir(), 'mesh-scene-'));
  const script = join(dir, 'capture.gd'), path = join(dir, 'main.png');
  writeFileSync(script, CAPTURE, { flag: 'wx' });
  return {
    path, label: 'godot 可见主场景截图',
    args: ['--path', root, '--windowed', '--audio-driver', 'Dummy', '--resolution', '1280x720', '--script', script, '--', path],
    cleanup() { try { unlinkSync(script); } catch {} },
  };
}

