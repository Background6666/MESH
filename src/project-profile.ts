import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describeGodotProject, readGodotProject } from './godot.ts';
import type { GodotProject } from './godot.ts';
import type { Store } from './store.ts';
import { requiredText, StudioError } from './types.ts';

export type ProjectProfile = {
  workspaceDir: string | null;
  stack: string[];
  testCommand: string | null;
  buildCommand: string | null;
  godot?: GodotProject | null;
  topEntries: string[];
  guidanceDocs: string[];
  guidanceExcerpt: string;
  summaryText: string;
};

export type ProjectRuleRow = {
  id: string;
  project_id: string;
  text: string;
  created_at: string;
};

const SKIP_TOP_ENTRIES = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.cache', '__pycache__', '.venv']);

function safeReadText(filePath: string, maxBytes = 12_000): string {
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size > 512_000) return '';
    return readFileSync(filePath, 'utf8').slice(0, maxBytes);
  } catch {
    return '';
  }
}

export function inspectProjectProfile(workspaceDir?: string | null): ProjectProfile {
  if (!workspaceDir || !existsSync(workspaceDir)) {
    return {
      workspaceDir: workspaceDir || null,
      stack: [],
      testCommand: null,
      buildCommand: null,
      topEntries: [],
      guidanceDocs: [],
      guidanceExcerpt: '',
      summaryText: '',
    };
  }
  const root = resolve(workspaceDir);
  const stack: string[] = [];
  let testCommand: string | null = null;
  let buildCommand: string | null = null;
  const topEntries: string[] = [];

  try {
    const entries = readdirSync(root, { withFileTypes: true });
    for (const entry of entries) {
      if (SKIP_TOP_ENTRIES.has(entry.name)) continue;
      topEntries.push(entry.isDirectory() ? `${entry.name}/` : entry.name);
      if (topEntries.length >= 28) break;
    }
  } catch {}

  const pkgPath = join(root, 'package.json');
  if (existsSync(pkgPath)) {
    stack.push('Node.js');
    try {
      const pkg = JSON.parse(safeReadText(pkgPath, 24_000)) as {
        type?: string;
        scripts?: Record<string, string>;
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      if (pkg.type === 'module') stack.push('ESM');
      const allDeps = { ...pkg.dependencies, ...pkg.devDependencies };
      if (allDeps.typescript || existsSync(join(root, 'tsconfig.json')) || topEntries.some(e => e === 'src/')) {
        stack.push('TypeScript');
      }
      if (allDeps.react) stack.push('React');
      if (allDeps.vue) stack.push('Vue');
      if (allDeps.vite) stack.push('Vite');
      if (pkg.scripts?.test) testCommand = pkg.scripts.test;
      if (pkg.scripts?.build) buildCommand = pkg.scripts.build;
    } catch {}
  }
  if (!testCommand && existsSync(join(root, 'test', 'studio.test.ts'))) {
    testCommand = 'node --test test/studio.test.ts';
  }
  if (existsSync(join(root, 'pyproject.toml')) || existsSync(join(root, 'requirements.txt'))) {
    stack.push('Python');
    if (!testCommand) testCommand = 'pytest';
  }
  if (existsSync(join(root, 'Cargo.toml'))) {
    stack.push('Rust');
    if (!testCommand) testCommand = 'cargo test';
  }
  if (existsSync(join(root, 'go.mod'))) {
    stack.push('Go');
    if (!testCommand) testCommand = 'go test ./...';
  }
  const godot = readGodotProject(root);
  if (godot) {
    stack.push('Godot');
    if (!testCommand) testCommand = 'godot --headless --check-only --script res://<改动的脚本>（改动 .gd/.tscn/.tres 后 MESH 自动运行）';
  }

  const guidanceDocs: string[] = [];
  const excerptParts: string[] = [];
  for (const docName of ['AGENTS.md', 'CLAUDE.md', 'README.md']) {
    const docPath = join(root, docName);
    if (!existsSync(docPath)) continue;
    const raw = safeReadText(docPath, 4_000).trim();
    if (!raw) continue;
    guidanceDocs.push(docName);
    excerptParts.push(`[${docName}]\n${raw.slice(0, 700)}`);
    if (excerptParts.length >= 2) break;
  }
  const guidanceExcerpt = excerptParts.join('\n\n').slice(0, 1200);

  const lines: string[] = [];
  if (stack.length) lines.push(`技术栈：${[...new Set(stack)].join(' / ')}`);
  if (godot) lines.push(`Godot：${describeGodotProject(godot)}。场景 .tscn、资源 .tres 与脚本 .gd 都是文本文件，用文件写入格式直接修改。`);
  if (testCommand) lines.push(`测试命令：${testCommand}`);
  if (buildCommand) lines.push(`构建命令：${buildCommand}`);
  if (topEntries.length) lines.push(`顶层结构：${topEntries.join('、')}`);
  if (guidanceDocs.length) lines.push(`说明文档：${guidanceDocs.join('、')}`);

  return {
    workspaceDir: root,
    stack: [...new Set(stack)],
    testCommand,
    buildCommand,
    godot,
    topEntries,
    guidanceDocs,
    guidanceExcerpt,
    summaryText: lines.join('\n'),
  };
}

export class ProjectRuleStore {
  private readonly store: Store;

  constructor(store: Store) {
    this.store = store;
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS studio_project_rules (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        text TEXT NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS project_rules_idx ON studio_project_rules (project_id);
    `);
  }

  list(projectId: string): ProjectRuleRow[] {
    return this.store.db.prepare(
      'SELECT id, project_id, text, created_at FROM studio_project_rules WHERE project_id=? ORDER BY rowid ASC LIMIT 40',
    ).all(projectId) as ProjectRuleRow[];
  }

  add(projectId: string, rawText: string): ProjectRuleRow {
    const text = requiredText(rawText, '项目规则', 600);
    const row: ProjectRuleRow = {
      id: randomUUID(),
      project_id: projectId,
      text,
      created_at: new Date().toISOString(),
    };
    this.store.db.prepare('INSERT INTO studio_project_rules (id, project_id, text, created_at) VALUES (?, ?, ?, ?)')
      .run(row.id, row.project_id, row.text, row.created_at);
    return row;
  }

  remove(projectId: string, ruleId: string): { deleted: boolean; id: string } {
    const res = this.store.db.prepare('DELETE FROM studio_project_rules WHERE project_id=? AND id=?').run(projectId, ruleId);
    if (!res.changes) throw new StudioError('NOT_FOUND', '未找到该条项目规则。');
    return { deleted: true, id: ruleId };
  }
}
