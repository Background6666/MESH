// Godot project support: recognise a Godot project from its project.godot, find a Godot executable on this computer,
// and turn the files a run changed into real headless checks. Nothing here claims a check passed: when no Godot
// executable is found the caller must report the delivery as unverified.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import type { Dirent } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';

export type GodotProject = {
  root: string;
  name: string | null;
  mainScene: string | null;
  // Engine version family from config/features, e.g. "4.3"; null when the file does not say.
  engine: string | null;
  configVersion: number | null;
};

export type GodotCheck = { label: string; args: string[] };

const GODOT_FILE = /(?:^|\/)project\.godot$|\.(?:gd|tscn|tres|gdshader)$/i;
const MAX_SCRIPT_CHECKS = 12;

export function isGodotFile(relPath: string) {
  return GODOT_FILE.test(relPath.replace(/\\/g, '/'));
}

function iniValue(text: string, section: string, key: string) {
  let current = '';
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith(';')) continue;
    const header = /^\[([^\]]+)\]$/.exec(line);
    if (header) { current = header[1]; continue; }
    if (current !== section) continue;
    const eq = line.indexOf('=');
    if (eq > 0 && line.slice(0, eq).trim() === key) return line.slice(eq + 1).trim();
  }
  return null;
}

function unquote(value: string | null) {
  const match = value && /^"((?:[^"\\]|\\.)*)"$/.exec(value);
  return match ? match[1].replace(/\\(.)/g, '$1') : null;
}

// Reads <root>/project.godot. Returns null when the directory is not a Godot project.
export function readGodotProject(root: string | null | undefined): GodotProject | null {
  if (!root) return null;
  const file = join(resolve(root), 'project.godot');
  let text: string;
  try {
    const st = statSync(file);
    if (!st.isFile() || st.size > 1_000_000) return null;
    text = readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const configVersion = Number(iniValue(text, '', 'config_version'));
  const features = iniValue(text, 'application', 'config/features') ?? '';
  const engine = /"(\d+\.\d+)"/.exec(features)?.[1] ?? (configVersion === 5 ? '4.x' : configVersion === 4 ? '3.x' : null);
  return {
    root: resolve(root),
    name: unquote(iniValue(text, 'application', 'config/name')),
    mainScene: unquote(iniValue(text, 'application', 'run/main_scene')),
    engine,
    configVersion: Number.isFinite(configVersion) && configVersion > 0 ? configVersion : null,
  };
}

export function describeGodotProject(project: GodotProject) {
  return [
    `Godot ${project.engine ?? '版本未知'} 项目`,
    project.name ? `名称「${project.name}」` : '',
    project.mainScene ? `主场景 ${project.mainScene}` : '',
  ].filter(Boolean).join('，');
}

function executableFile(path: string) {
  try { return statSync(path).isFile(); } catch { return false; }
}

// Finds a Godot executable: MESH_GODOT_BIN first, then PATH, then (Windows) Steam libraries. On Windows the "_console" build is preferred because the
// GUI build detaches from stdout and its errors would be lost.
export function findGodotExecutable(env: NodeJS.ProcessEnv = process.env, platform = process.platform): string | null {
  const configured = env.MESH_GODOT_BIN?.trim();
  if (configured) return isAbsolute(configured) && executableFile(configured) ? configured : null;
  const dirs = (env.PATH ?? env.Path ?? '').split(delimiter).map(dir => dir.trim().replace(/^"|"$/g, '')).filter(Boolean);
  const found: string[] = [];
  for (const dir of dirs) {
    let names: string[];
    try { names = readdirSync(dir); } catch { continue; }
    for (const name of names) {
      const ok = platform === 'win32'
        ? /^godot[\w.-]*\.exe$/i.test(name)
        : /^godot(?:4|[\w.-]*)$/i.test(name) && !/\.(?:pck|so|dylib|txt|md)$/i.test(name);
      if (ok && executableFile(join(dir, name))) found.push(join(dir, name));
    }
  }
  if (platform === 'win32') found.push(...steamGodotExecutables(env));
  if (!found.length) return null;
  return found.find(path => /_console\.exe$/i.test(path)) ?? found[0];
}

// Godot bought or installed through Steam lives in <library>\steamapps\common\Godot Engine and is not on PATH.
// Libraries are listed in Steam's libraryfolders.vdf.
function steamGodotExecutables(env: NodeJS.ProcessEnv) {
  const steamDirs = [env['ProgramFiles(x86)'], env.ProgramFiles].filter(Boolean).map(dir => join(dir!, 'Steam'));
  const libraries = new Set<string>();
  for (const steam of steamDirs) {
    libraries.add(steam);
    let vdf = '';
    try { vdf = readFileSync(join(steam, 'steamapps', 'libraryfolders.vdf'), 'utf8'); } catch { continue; }
    for (const match of vdf.matchAll(/"path"\s+"((?:[^"\\]|\\.)*)"/g)) libraries.add(match[1].replace(/\\\\/g, '\\'));
  }
  const found: string[] = [];
  for (const library of libraries) {
    const dir = join(library, 'steamapps', 'common', 'Godot Engine');
    let names: string[];
    try { names = readdirSync(dir); } catch { continue; }
    for (const name of names) if (/^godot[\w.-]*\.exe$/i.test(name) && executableFile(join(dir, name))) found.push(join(dir, name));
  }
  return found;
}

function resPath(rel: string) {
  return 'res://' + rel.replace(/\\/g, '/').replace(/^\.\//, '');
}

// A SceneTree script kept outside the project: loads every res:// path given after "--" and instantiates scenes.
const LOAD_CHECK_SCRIPT = [
  'extends SceneTree',
  '',
  'func _initialize() -> void:',
  '\tvar failed := 0',
  '\tfor path in OS.get_cmdline_user_args():',
  '\t\tvar res = ResourceLoader.load(path)',
  '\t\tif res == null:',
  '\t\t\tprinterr("ERROR: MESH could not load " + path)',
  '\t\t\tfailed += 1',
  '\t\t\tcontinue',
  '\t\tif res is PackedScene:',
  '\t\t\tvar node = res.instantiate()',
  '\t\t\tif node == null:',
  '\t\t\t\tprinterr("ERROR: MESH could not instantiate " + path)',
  '\t\t\t\tfailed += 1',
  '\t\t\t\tcontinue',
  '\t\t\tnode.free()',
  '\t\tprint("MESH loaded " + path)',
  '\tquit(1 if failed else 0)',
  '',
].join('\n');

export function godotLoadCheckScript(dir = join(tmpdir(), 'mesh-godot-check')) {
  const file = join(dir, 'mesh_load_check.gd');
  try {
    if (readFileSync(file, 'utf8') === LOAD_CHECK_SCRIPT) return file;
  } catch {}
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, LOAD_CHECK_SCRIPT, 'utf8');
  return file;
}

const SKIP_DIRS = new Set(['.git', '.godot', 'node_modules', '.import']);
const MAX_WALK = 20_000;

// Files Godot itself generates while importing: *.uid and *.import sidecars, plus the .godot cache directory.
function generatedFiles(root: string) {
  const files: string[] = [];
  let seen = 0;
  const walk = (dir: string, rel: string) => {
    let entries: Dirent[];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (++seen > MAX_WALK) return;
      const childRel = rel ? rel + '/' + entry.name : entry.name;
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(join(dir, entry.name), childRel);
      } else if (/\.(?:uid|import)$/i.test(entry.name)) {
        files.push(childRel);
      }
    }
  };
  walk(root, '');
  return files;
}

// Records what Godot might generate before the checks, so cleanup() removes only what the checks themselves created
// and the project is left exactly as the AI delivered it.
export function godotSideEffectGuard(root: string) {
  const cacheExisted = existsSync(join(root, '.godot'));
  // Sidecars that already exist are kept byte for byte: an import may rewrite them.
  const before = new Map<string, Buffer | null>();
  for (const rel of generatedFiles(root)) {
    try { before.set(rel, readFileSync(join(root, rel))); } catch { before.set(rel, null); }
  }
  return {
    needsImport: !existsSync(join(root, '.godot', 'imported')) && before.size > 0,
    cleanup() {
      const removed: string[] = [];
      for (const rel of generatedFiles(root)) {
        if (before.has(rel)) continue;
        try { rmSync(join(root, rel), { force: true }); removed.push(rel); } catch {}
      }
      for (const [rel, content] of before) {
        if (!content) continue;
        try {
          const now = existsSync(join(root, rel)) ? readFileSync(join(root, rel)) : null;
          if (!now || !now.equals(content)) { writeFileSync(join(root, rel), content); removed.push('~' + rel); }
        } catch {}
      }
      if (!cacheExisted && existsSync(join(root, '.godot'))) {
        try { rmSync(join(root, '.godot'), { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }); removed.push('.godot/'); } catch {}
      }
      return removed;
    },
  };
}

// The headless checks for the changed files:
// - an import first when the project uses imported assets and this copy has no import cache (fresh worktrees);
// - a parse check per changed script (at most 12);
// - one load of every changed scene/resource/shader (instantiating scenes) through a script kept outside the project;
// - one start-up of the project that runs the main scene for a frame, when project settings changed or a main scene is set.
export function godotCheckPlan(project: GodotProject, changedPaths: Iterable<string>, options: { loadScript?: string; needsImport?: boolean } = {}): GodotCheck[] {
  const changed = [...new Set([...changedPaths].map(path => path.replace(/\\/g, '/')).filter(isGodotFile))];
  const present = changed.filter(path => existsSync(join(project.root, path)));
  const checks: GodotCheck[] = [];
  if (!changed.length) return checks;
  const base = ['--headless', '--path', project.root];
  if (options.needsImport) checks.push({ label: 'godot --headless --import（本副本没有导入缓存，先导入资源）', args: [...base, '--import'] });
  for (const path of present.filter(path => /\.gd$/i.test(path)).slice(0, MAX_SCRIPT_CHECKS)) {
    checks.push({ label: `godot --headless --check-only --script ${resPath(path)}`, args: [...base, '--check-only', '--script', resPath(path)] });
  }
  const resources = present.filter(path => /\.(?:tscn|tres|gdshader)$/i.test(path)).slice(0, MAX_SCRIPT_CHECKS * 2);
  if (resources.length && options.loadScript) {
    checks.push({ label: `godot --headless 加载 ${resources.length} 个场景/资源（${resources.slice(0, 3).join('、')}${resources.length > 3 ? ' 等' : ''}）`, args: [...base, '--script', options.loadScript, '--', ...resources.map(resPath)] });
  }
  if (changed.some(path => /(?:^|\/)project\.godot$/i.test(path)) || project.mainScene) {
    checks.push({ label: 'godot --headless --quit（启动项目并运行主场景一帧）', args: [...base, '--quit'] });
  }
  return checks;
}

// Godot often exits 0 even after printing errors, so the output decides as well as the exit code.
export function godotOutputProblems(output: string) {
  return output.split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => /^(?:SCRIPT ERROR|Parse Error|ERROR)\b|Failed to load (?:script|resource)|Parse error|Invalid (?:call|get|set)/i.test(line))
    .slice(0, 12);
}
