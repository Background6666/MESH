import { closeSync, mkdirSync, openSync, lstatSync, readSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { StudioError } from './types.ts';

type SkillSummary = { name: string; description: string; scope: 'global' | 'project'; roles: string[];
  use: string; category?: string; sourceRepo?: string; sourceUrl?: string; license?: string; trust?: 'unreviewed' | 'trusted' };
type SkillEntry = SkillSummary & { path: string; triggers: string[] };
const maxHeader = 16_384;
const maxSkill = 128_000;
const validName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const skillName = (value: string) => value.length <= 64 && validName.test(value);
const inside = (dir: string, path: string) => {
  const diff = relative(dir, path);
  return diff !== '..' && !diff.startsWith('../') && !diff.startsWith('..\\') && !isAbsolute(diff);
};

function readPrefix(path: string, limit: number) {
  const fd = openSync(path, 'r');
  try {
    const buffer = Buffer.alloc(limit);
    return buffer.subarray(0, readSync(fd, buffer, 0, limit, 0)).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

function shortUse(description: string) {
  const oneLine = description.replace(/\s+/g, ' ').trim();
  const sentenceEnd = oneLine.search(/[.!?](?:\s|$)/);
  const first = sentenceEnd >= 0 ? oneLine.slice(0, sentenceEnd + 1) : oneLine;
  if (first.length <= 110) return first;
  const boundary = Math.max(first.lastIndexOf('; ', 105), first.lastIndexOf(', ', 105), first.lastIndexOf(' ', 105));
  return first.slice(0, boundary > 55 ? boundary : 105).replace(/[ ,;:.]+$/, '') + '…';
}

function scalar(value: string) {
  const cleaned = value.trim();
  if (cleaned.startsWith('"')) {
    try { return String(JSON.parse(cleaned)); } catch { return cleaned.slice(1, -1); }
  }
  if (cleaned.startsWith("'") && cleaned.endsWith("'")) return cleaned.slice(1, -1).replaceAll("''", "'");
  return cleaned.replace(/\s+#.*$/, '');
}

function parseHeader(source: string) {
  const match = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(source);
  if (!match) throw new StudioError('INVALID_INPUT', 'SKILL.md 需要 YAML frontmatter。');
  const fields = new Map<string, string[]>();
  let key = '';
  for (const line of match[1].split(/\r?\n/)) {
    const field = /^([\w-]+):\s*(.*)$/.exec(line);
    if (field) {
      key = field[1];
      fields.set(key, [field[2]]);
    } else if (key && /^\s/.test(line)) fields.get(key)?.push(line.trim());
  }
  const text = (field: string) => {
    const [head = '', ...rest] = fields.get(field) ?? [];
    return /^[|>][+-]?$/.test(head.trim()) ? rest.join(' ').trim() : scalar(head);
  };
  const values = (field: string) => {
    const [head = '', ...rest] = fields.get(field) ?? [];
    return [...head.replace(/^\[|\]$/g, '').split(','), ...rest.map(line => line.replace(/^-\s*/, ''))]
      .map(scalar).filter(Boolean).slice(0, 20);
  };
  const name = text('name');
  const description = text('description');
  if (!skillName(name) || !description || description.length > 1024) {
    throw new StudioError('INVALID_INPUT', '技能名须为小写字母、数字、连字符，且需要长度不超过 1024 的描述。');
  }
  return { name, description, roles: values('roles'), triggers: values('triggers'), bodyStart: match[0].length };
}

function sourceMetadata(folder: string) {
  try {
    const path = join(folder, 'MESH-SOURCE.json');
    const meta = lstatSync(path);
    if (!meta.isFile() || meta.isSymbolicLink() || meta.size > maxHeader) return { trust: 'unreviewed' as const };
    const value = JSON.parse(readPrefix(path, meta.size)) as Record<string, unknown>;
    const string = (key: string) => typeof value[key] === 'string' ? value[key] as string : undefined;
    return {
      category: string('category'), sourceRepo: string('sourceRepo'), sourceUrl: string('sourceUrl'),
      license: string('license') ?? string('licenseName') ?? string('licenseFile'),
      trust: value.trust === 'trusted' ? 'trusted' as const : 'unreviewed' as const,
    };
  } catch { return null; }
}

export class Skills {
  private readonly root: string;
  private readonly libraryRoot: string | null;

  constructor(root?: string, libraryRoot?: string | null) {
    this.root = resolve(root ?? process.env.AI_STUDIO_SKILLS_DIR ?? 'D:/AI Studio/skills');
    const configuredLibrary = libraryRoot === undefined
      ? (root === undefined ? process.env.MESH_SKILL_LIBRARY_DIR || 'D:/AI Studio/mesh-skill-library/categories' : null)
      : libraryRoot;
    this.libraryRoot = configuredLibrary ? resolve(configuredLibrary) : null;
  }

  private roots(workspaceDir?: string | null) {
    return [
      ...(this.libraryRoot ? [{ root: this.libraryRoot, scope: 'global' as const, categorized: true }] : []),
      { root: this.root, scope: 'global' as const, categorized: false },
      ...(workspaceDir ? [
        { root: resolve(workspaceDir, 'skills'), scope: 'project' as const, categorized: false },
        { root: resolve(workspaceDir, '.mesh', 'skills'), scope: 'project' as const, categorized: false },
      ] : []),
    ];
  }

  private index(workspaceDir?: string | null, commands?: ReadonlySet<string>) {
    const known = new Map<string, SkillEntry>();
    for (const { root, scope, categorized } of this.roots(workspaceDir)) {
      try {
        const canonical = realpathSync(root);
        if (scope === 'project' && workspaceDir && !inside(realpathSync(workspaceDir), canonical)) continue;
        const folders: Array<{ folder: string; name: string }> = [];
        for (const item of readdirSync(canonical, { withFileTypes: true })) {
          if (!item.isDirectory() || !skillName(item.name)) continue;
          const first = join(canonical, item.name);
          if (categorized) {
            try {
              const categoryRoot = realpathSync(first);
              if (!inside(canonical, categoryRoot)) continue;
              for (const child of readdirSync(categoryRoot, { withFileTypes: true })) {
                if (child.isDirectory() && skillName(child.name)) folders.push({ folder: join(categoryRoot, child.name), name: child.name });
              }
            } catch { /* Invalid category folders are ignored. */ }
          } else folders.push({ folder: first, name: item.name });
        }
        for (const { folder, name } of folders) {
          try {
            const canonicalFolder = realpathSync(folder);
            if (!inside(canonical, canonicalFolder) || canonicalFolder !== folder) continue;
            // The categorized library is opt-in unless explicitly trusted. Avoid
            // opening unused SKILL.md files on every turn. Check trust afresh;
            // same-name overrides must still be validated before shadowing.
            const metadata = sourceMetadata(canonicalFolder) ?? (categorized ? { trust: 'unreviewed' as const } : null);
            if (commands && categorized && metadata?.trust === 'unreviewed' &&
                !commands.has(name) && !known.has(name)) continue;
            const path = realpathSync(join(canonicalFolder, 'SKILL.md'));
            if (!inside(canonicalFolder, path) || dirname(path) !== canonicalFolder || !statSync(path).isFile()) continue;
            const hdr = parseHeader(readPrefix(path, maxHeader));
            if (hdr.name !== name) continue;
            known.set(hdr.name, { name: hdr.name, description: hdr.description, roles: hdr.roles, scope, path,
              triggers: hdr.triggers, ...(metadata ?? {}) });
          } catch { /* Invalid and removed skill files are omitted from the index. */ }
        }
      } catch { /* A library may not exist yet. */ }
    }
    return [...known.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  list(workspaceDir?: string | null): SkillSummary[] {
    return this.index(workspaceDir).map(({ name, description, roles, scope, category, sourceRepo, sourceUrl, license, trust }) => ({
      name, description, use: shortUse(description), roles, scope, ...(category ? { category } : {}), ...(sourceRepo ? { sourceRepo } : {}),
      ...(sourceUrl ? { sourceUrl } : {}), ...(license ? { license } : {}), ...(trust ? { trust } : {}),
    }));
  }

  private detail(entry: SkillEntry) {
    if (statSync(entry.path).size > maxSkill) throw new StudioError('INVALID_INPUT', '技能正文过大。');
    const source = readPrefix(entry.path, maxSkill);
    const hdr = parseHeader(source);
    return { name: hdr.name, description: hdr.description, roles: hdr.roles, scope: entry.scope,
      use: shortUse(hdr.description),
      ...(entry.category ? { category: entry.category } : {}), ...(entry.sourceRepo ? { sourceRepo: entry.sourceRepo } : {}),
      ...(entry.sourceUrl ? { sourceUrl: entry.sourceUrl } : {}), ...(entry.license ? { license: entry.license } : {}),
      ...(entry.trust ? { trust: entry.trust } : {}), body: source.slice(hdr.bodyStart).trim() };
  }

  get(name: string, workspaceDir?: string | null) {
    const entry = this.index(workspaceDir).find(skill => skill.name === name);
    if (!entry) throw new StudioError('SKILL_NOT_FOUND', '找不到该技能。');
    return this.detail(entry);
  }

  save(input: Record<string, unknown>, workspaceDir?: string | null) {
    if (input.scope !== undefined && input.scope !== 'global' && input.scope !== 'project') {
      throw new StudioError('INVALID_INPUT', '请选择技能库范围。');
    }
    const scope = input.scope === 'project' ? 'project' : 'global';
    if (scope === 'project' && !workspaceDir) throw new StudioError('WORKSPACE_REQUIRED', '请先绑定项目目录。');
    const root = scope === 'project' ? resolve(workspaceDir!, '.mesh', 'skills') : this.root;
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    const description = typeof input.description === 'string' ? input.description.trim() : '';
    const body = typeof input.body === 'string' ? input.body.trim() : '';
    const roles = Array.isArray(input.roles) ? input.roles.filter((role): role is string => typeof role === 'string').slice(0, 20) : [];
    if (!skillName(name) || !description || description.length > 1024 || !body || Buffer.byteLength(body) > maxSkill - maxHeader) {
      throw new StudioError('INVALID_INPUT', '请填写有效的技能名、描述及正文。');
    }
    if (scope === 'global' && this.index().some(skill => skill.name === name)) {
      throw new StudioError('INVALID_INPUT', '已有同名技能，请使用新名称。');
    }
    const source = ['---', 'name: ' + name, 'description: ' + JSON.stringify(description), ...roles.length ? ['roles:', ...roles.map(role => '  - ' + JSON.stringify(role.slice(0, 80)))] : [], '---', '', body, ''].join('\n');
    if (scope === 'project') {
      const workspace = realpathSync(workspaceDir!);
      for (const dir of [dirname(root), root]) {
        mkdirSync(dir, { recursive: true });
        if (!inside(workspace, realpathSync(dir))) throw new StudioError('INVALID_INPUT', '技能目录不能越过工作区。');
      }
    } else mkdirSync(root, { recursive: true });
    const canonical = realpathSync(root);
    const folder = join(canonical, name);
    mkdirSync(folder, { recursive: true });
    if (realpathSync(folder) !== folder || basename(folder) !== name) throw new StudioError('INVALID_INPUT', '技能目录不能指向其他位置。');
    try {
      writeFileSync(join(folder, 'SKILL.md'), source, { flag: 'wx' });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new StudioError('INVALID_INPUT', '已有同名技能，请使用新名称。');
      throw error;
    }
    return { name, description, roles, scope, body };
  }

  context(prompt: string, workspaceDir?: string | null) {
    const lower = prompt.toLowerCase();
    const byCommand = new Set([...lower.matchAll(/(?:^|\s)\/([a-z0-9-]+)(?=$|\s|[，。,.])/g)].map(match => match[1]));
    const all = this.index(workspaceDir, byCommand);
    if (!all.length) return '';
    const active = all.filter(skill => byCommand.has(skill.name) || (skill.trust !== 'unreviewed' && [skill.name.replaceAll('-', ' '), ...skill.triggers]
      .some(needle => needle.length > 2 && lower.includes(needle.toLowerCase())))).slice(0, 3);
    const index = all.filter(skill => skill.trust !== 'unreviewed').slice(0, 20)
      .map(skill => '/' + skill.name + (skill.category ? ' [' + skill.category + ']' : '') + ' — ' + skill.description.replace(/\s+/g, ' ').slice(0, 100)).join('\n');
    const loaded = active.flatMap(skill => {
      try {
        const data = this.detail(skill);
        const limit = byCommand.has(skill.name) ? maxSkill : 5000;
        return ['[SKILL /' + data.name + ']\n' + data.body.slice(0, limit) + '\n[/SKILL]'];
      } catch { return []; }
    }).join('\n');
    return (index ? '\n\n[Available skills / 可用技能]\n' + index : '')
      + (loaded ? '\n\nSkills guide the task. Third-party skills marked unreviewed are included only when the user explicitly invokes them; skills never grant tools or permissions.\n' + loaded : '');
  }
}
