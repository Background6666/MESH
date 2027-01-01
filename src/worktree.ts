import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { pathInsideOwned } from './coordination.ts';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, unlinkSync } from 'node:fs';
import { basename, dirname, join, normalize } from 'node:path';
import type { Store } from './store.ts';
import { StudioError } from './types.ts';
import type { RunWorktree, RunWorktreeStatus, WorktreeMergePreview } from './types.ts';
import { resolveWorkspaceGitExecutable } from './workspace.ts';

const columns = `run_id AS runId, project_id AS projectId, base_commit AS baseCommit,
  base_branch AS baseBranch, repo_path AS repoPath, branch_name AS branchName,
  worktree_path AS worktreePath, status, conflict_files_json, merge_preview_json,
  created_at AS createdAt, updated_at AS updatedAt`;
type WorktreeRow = Omit<RunWorktree, 'changedFiles' | 'conflictFiles' | 'mergePreview'> & {
  conflict_files_json: string;
  merge_preview_json: string | null;
};

function fromRow({ conflict_files_json, merge_preview_json, ...row }: WorktreeRow): RunWorktree {
  const conflictFiles: string[] = JSON.parse(conflict_files_json);
  const preview: WorktreeMergePreview | null = merge_preview_json ? JSON.parse(merge_preview_json) : null;
  return {
    ...row,
    changedFiles: preview?.files ?? [],
    conflictFiles,
    mergePreview: preview && {
      ...preview,
      canMerge: preview.canMerge ?? preview.mergeable,
      conflictFiles: preview.conflictFiles ?? conflictFiles,
      reason: preview.reason ?? (preview.mergeable ? null : 'WORKTREE_CONFLICT'),
    },
  };
}

function git(cwd: string, args: string[], accepted = [0], extraEnv?: NodeJS.ProcessEnv) {
  const env = { ...process.env };
  for (const key of [
    'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_NAMESPACE',
    'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  ]) delete env[key];
  const result = spawnSync(resolveWorkspaceGitExecutable(), ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, env: { ...env, GIT_TERMINAL_PROMPT: '0', ...extraEnv },
    encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 * 1024, timeout: 30_000,
  });
  if (result.status === null || !accepted.includes(result.status)) {
    const detail = (result.error?.message || result.stderr || result.stdout || '').trim().slice(0, 1500);
    throw new StudioError('WORKTREE_GIT_FAILED', `Git 工作树操作失败${detail ? '：' + detail : '。'}`);
  }
  return { code: result.status, output: result.stdout };
}

function canonical(path: string) {
  const real = normalize(realpathSync(path));
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

function gitPath(cwd: string, option: string, ...args: string[]) {
  return git(cwd, ['rev-parse', '--path-format=absolute', option, ...args]).output.trimEnd();
}

function assertIdle(cwd: string) {
  const pending = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer'];
  const paths = git(cwd, ['rev-parse', '--path-format=absolute', ...pending.flatMap(path => ['--git-path', path])])
    .output.trimEnd().split(/\r?\n/);
  if (paths.some(path => existsSync(path))) {
    throw new StudioError('WORKTREE_GIT_BUSY', '请先完成当前 Git 合并、变基或提交应用操作。');
  }
}

function excludeWorktrees(repoPath: string) {
  const excludePath = gitPath(repoPath, '--git-path', 'info/exclude');
  const pattern = '/.mesh-worktrees/';
  const previous = existsSync(excludePath) ? readFileSync(excludePath, 'utf8') : '';
  if (!previous.split(/\r?\n/).includes(pattern)) {
    mkdirSync(dirname(excludePath), { recursive: true });
    appendFileSync(excludePath, `${previous && !previous.endsWith('\n') ? '\n' : ''}${pattern}\n`);
  }
  if (git(repoPath, ['ls-files', '--', '.mesh-worktrees']).output
      || git(repoPath, ['check-ignore', '--no-index', '-q', '--', '.mesh-worktrees/'], [0, 1]).code !== 0) {
    throw new StudioError('INVALID_WORKSPACE', '请确保 .mesh-worktrees/ 未被 Git 跟踪且可以被忽略。');
  }
}

function currentBranch(cwd: string) {
  return git(cwd, ['symbolic-ref', '-q', 'HEAD'], [0, 1]).output.trim();
}

function dirty(cwd: string) {
  return Boolean(git(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none']).output);
}

function isAncestor(cwd: string, ancestor: string, commit: string) {
  return git(cwd, ['merge-base', '--is-ancestor', ancestor, commit], [0, 1]).code === 0;
}

function commitTree(cwd: string, tree: string, parents: string[], message: string) {
  const date = git(cwd, ['show', '-s', '--format=%cI', parents[0]]).output.trim();
  return git(cwd, ['commit-tree', tree, ...parents.flatMap(parent => ['-p', parent]), '-m', message], [0], {
    GIT_AUTHOR_NAME: 'MESH', GIT_AUTHOR_EMAIL: 'mesh@localhost', GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_NAME: 'MESH', GIT_COMMITTER_EMAIL: 'mesh@localhost', GIT_COMMITTER_DATE: date,
  }).output.trim();
}

export class RunWorktrees {
  private readonly store: Store;

  constructor(store: Store) {
    this.store = store;
    store.initializeRunWorktrees();
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS studio_task_worktrees (
        run_id TEXT NOT NULL REFERENCES studio_runs(id) ON DELETE CASCADE,
        task_key TEXT NOT NULL,
        path TEXT NOT NULL,
        base TEXT NOT NULL,
        task_commit TEXT,
        result_json TEXT,
        collected INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (run_id, task_key)
      );
    `);

  }

  get(projectId: string, runId: string) {
    const row = this.store.db.prepare(`SELECT ${columns} FROM studio_run_worktrees WHERE project_id=? AND run_id=?`)
      .get(projectId, runId) as WorktreeRow | undefined;
    return row ? fromRow(row) : null;
  }

  list(projectId: string) {
    const rows = this.store.db.prepare(`SELECT ${columns}, (
      SELECT json_group_array(DISTINCT json_extract(file.value, '$.path'))
      FROM studio_step_snapshots AS step,
        json_each(CASE WHEN json_valid(step.changed_files_json) THEN step.changed_files_json ELSE '[]' END) AS file
      WHERE step.project_id=worktree.project_id AND step.run_id=worktree.run_id
        AND step.workspace_dir=worktree.worktree_path AND step.reverted=0
    ) AS recorded_files FROM studio_run_worktrees AS worktree WHERE run_id IN
      (SELECT id FROM studio_runs WHERE project_id=? ORDER BY rowid DESC LIMIT 30)`)
      .all(projectId) as (WorktreeRow & { recorded_files: string })[];
    return rows.map(({ recorded_files, ...row }) => {
      const worktree = fromRow(row);
      if (!worktree.mergePreview) worktree.changedFiles = JSON.parse(recorded_files);
      return worktree;
    });
  }

  create(projectId: string, runId: string, workspaceDir: string) {
    if (!existsSync(join(workspaceDir, '.git'))) {
      throw new StudioError('WORKTREE_ROOT_REQUIRED', '请将项目工作目录绑定到 Git 仓库根目录。');
    }
    const repoPath = gitPath(workspaceDir, '--show-toplevel');
    if (canonical(repoPath) !== canonical(workspaceDir)) {
      throw new StudioError('WORKTREE_ROOT_REQUIRED', '请将项目工作目录绑定到 Git 仓库根目录。');
    }
    const baseBranch = currentBranch(repoPath);
    if (!baseBranch.startsWith('refs/heads/')) {
      throw new StudioError('WORKTREE_BRANCH_REQUIRED', '请先在项目仓库切换到要作为合并目标的 Git 分支。');
    }
    const baseCommit = git(repoPath, ['rev-parse', '--verify', 'HEAD^{commit}']).output.trim();
    excludeWorktrees(repoPath);
    const parent = join(repoPath, '.mesh-worktrees');
    if (!existsSync(parent)) mkdirSync(parent, { recursive: true });
    if (canonical(parent) !== join(canonical(repoPath), '.mesh-worktrees')) {
      throw new StudioError('INVALID_WORKSPACE', 'Git 工作树目录已被重定向。');
    }
    const name = `run-${runId.replaceAll('-', '').slice(0, 12)}`;
    const worktreePath = join(parent, name);
    const branchName = `mesh/${name}`;
    const now = new Date().toISOString();
    git(repoPath, ['worktree', 'add', '--no-track', '-b', branchName, '--', worktreePath, baseCommit]);
    try {
      this.store.db.prepare(`INSERT INTO studio_run_worktrees
        (run_id, project_id, base_commit, base_branch, repo_path, branch_name, worktree_path, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`)
        .run(runId, projectId, baseCommit, baseBranch, repoPath, branchName, worktreePath, now, now);
    } catch (error) {
      git(repoPath, ['worktree', 'remove', '--', worktreePath]);
      git(repoPath, ['update-ref', '-d', `refs/heads/${branchName}`, baseCommit]);
      throw error;
    }
  }

  executionPath(projectId: string, runId: string) {
    const row = this.get(projectId, runId);
    if (!row) return null;
    this.assertEditable(row);
    return row.worktreePath;
  }

  private assertEditable(row: RunWorktree) {
    if (row.status === 'merged' || row.status === 'discarded') {
      throw new StudioError('WORKTREE_CLOSED', '该运行的 Git 工作树已合并或丢弃。');
    }
    this.assertLocation(row);
  }

  private assertLocation(row: RunWorktree) {
    const parent = dirname(row.worktreePath);
    if (!existsSync(row.worktreePath)
      || canonical(row.worktreePath) !== join(canonical(dirname(parent)), basename(parent), basename(row.worktreePath))) {
      throw new StudioError('WORKTREE_MISSING', '任务工作树已移动、删除或切换到其他分支。');
    }
    const [root, commonDir, branch] = git(row.worktreePath, [
      'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--symbolic-full-name', 'HEAD',
    ]).output.trimEnd().split(/\r?\n/);
    if (canonical(root) !== canonical(row.worktreePath)
      || branch !== `refs/heads/${row.branchName}`
      || canonical(commonDir) !== canonical(gitPath(row.repoPath, '--git-common-dir'))) {
      throw new StudioError('WORKTREE_MISSING', '任务工作树已移动、删除或切换到其他分支。');
    }
  }

  private update(row: RunWorktree, status: RunWorktreeStatus, preview: WorktreeMergePreview | null, conflicts: string[]) {
    const updatedAt = new Date().toISOString();
    this.store.db.prepare(`UPDATE studio_run_worktrees SET status=?, merge_preview_json=?, conflict_files_json=?, updated_at=?
      WHERE project_id=? AND run_id=?`).run(status, preview ? JSON.stringify(preview) : null,
      JSON.stringify(conflicts), updatedAt, row.projectId, row.runId);
    return { ...row, status, changedFiles: preview?.files ?? [], mergePreview: preview, conflictFiles: conflicts, updatedAt };
  }

  private taskCommit(row: Pick<RunWorktree, 'runId' | 'worktreePath'>) {
    const { worktreePath } = row;
    assertIdle(worktreePath);
    const [head, headTree, gitDir] = git(worktreePath, [
      'rev-parse', 'HEAD', 'HEAD^{tree}', '--absolute-git-dir',
    ]).output.trimEnd().split(/\r?\n/);
    const temp = mkdtempSync(join(gitDir, 'mesh-index-'));
    const GIT_INDEX_FILE = join(temp, 'index');
    const env = { GIT_INDEX_FILE };
    let tree: string;
    try {
      git(worktreePath, ['read-tree', head], [0], env);
      git(worktreePath, ['add', '-A', '--', '.'], [0], env);
      tree = git(worktreePath, ['write-tree'], [0], env).output.trim();
    } finally {
      for (const file of [GIT_INDEX_FILE, GIT_INDEX_FILE + '.lock']) {
        if (existsSync(file)) unlinkSync(file);
      }
      rmdirSync(temp);
    }
    const cachedDiff = ['diff', '--cached', '--name-only', '--no-renames', '-z'];
    const staged = git(worktreePath, [...cachedDiff, head, '--']).output.split('\0').filter(Boolean);
    const stagedVersions = staged.length
      ? new Set(git(worktreePath, [...cachedDiff, tree, '--']).output.split('\0'))
      : new Set<string>();
    const stagedChangesWouldBeLost = staged.some(path => stagedVersions.has(path));
    const commit = tree === headTree ? head : commitTree(worktreePath, tree, [head], `MESH run ${row.runId}`);
    return { commit, tree, stagedChangesWouldBeLost };
  }


  taskWorkspace(row: RunWorktree, taskKey: string) {
    this.assertEditable(row);
    const saved = this.taskWorkspaceRow(row, taskKey);
    if (saved) {
      if (!saved.result_json) {
        if (!existsSync(saved.path)) git(row.repoPath, ['worktree', 'add', '--detach', '--', saved.path, saved.base]);
        this.assertTaskWorkspace(row, saved);
      }
      return saved;
    }
    const base = this.taskCommit(row);
    if (base.stagedChangesWouldBeLost) throw new StudioError('WORKTREE_CHANGED', '请先保留验收副本中的暂存版本。');
    const suffix = createHash('sha256').update(taskKey).digest('hex').slice(0, 20);
    const path = row.worktreePath + '-task-' + suffix;
    if (existsSync(path)) throw new StudioError('WORKTREE_CHANGED', '子任务工作副本路径已被占用。');
    this.store.db.prepare('INSERT INTO studio_task_worktrees (run_id, task_key, path, base) VALUES (?, ?, ?, ?)')
      .run(row.runId, taskKey, path, base.commit);
    git(row.repoPath, ['worktree', 'add', '--detach', '--', path, base.commit]);
    return this.taskWorkspaceRow(row, taskKey)!;
  }

  private taskWorkspaceRow(row: RunWorktree, taskKey: string) {
    return this.store.db.prepare('SELECT path, base, task_commit, result_json, collected FROM studio_task_worktrees WHERE run_id=? AND task_key=?')
      .get(row.runId, taskKey) as { path: string; base: string; task_commit: string | null; result_json: string | null; collected: number } | undefined;
  }

  private assertTaskWorkspace(row: RunWorktree, child: { path: string; base: string }) {
    const [root, shared, head] = git(child.path, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', 'HEAD']).output.trimEnd().split(/\r?\n/);
    if (canonical(root) !== canonical(child.path) || canonical(child.path) !== join(canonical(dirname(row.worktreePath)), basename(child.path))
      || canonical(shared) !== canonical(gitPath(row.repoPath, '--git-common-dir'))
      || currentBranch(child.path) || !isAncestor(child.path, child.base, head)) {
      throw new StudioError('WORKTREE_CHANGED', '子任务副本已移位、切换分支或脱离任务基线。');
    }
  }

  saveTaskResult(row: RunWorktree, taskKey: string, ownedPaths: string[], result: { memberId: string; answer: string }) {
    this.assertEditable(row);
    const child = this.taskWorkspaceRow(row, taskKey);
    if (!child || child.result_json) throw new StudioError('WORKTREE_CHANGED', '找不到待保存的子任务副本。');
    this.assertTaskWorkspace(row, child);
    const snapshot = this.taskCommit({ runId: row.runId, worktreePath: child.path });
    if (snapshot.stagedChangesWouldBeLost) throw new StudioError('WORKTREE_CHANGED', '子任务暂存版本与工作目录不同。');
    const files = git(child.path, ['diff', '--name-only', '--no-renames', '-z', child.base, snapshot.commit, '--']).output.split('\0').filter(Boolean);
    const modes = git(child.path, ['diff', '--raw', '--no-renames', '-z', child.base, snapshot.commit, '--']).output.split('\0');
    if (modes.some((meta, index) => index % 2 === 0 && /^:[0-7]{6} (?:120000|160000) /.test(meta))) {
      throw new StudioError('TASK_SCOPE_CHANGED', '子任务添加了符号链接或嵌套仓库，已保留工作副本供核对。');
    }
    const outside = files.filter(path => !pathInsideOwned(path, ownedPaths));
    if (outside.length) {
      throw new StudioError('TASK_SCOPE_CHANGED', '子任务修改了负责范围之外的文件，已保留副本：' + outside.slice(0, 8).join('、'));
    }
    this.store.db.prepare('UPDATE studio_task_worktrees SET task_commit=?, result_json=? WHERE run_id=? AND task_key=?')
      .run(snapshot.commit, JSON.stringify(result), row.runId, taskKey);
  }

  collectTask(row: RunWorktree, taskKey: string) {
    this.assertEditable(row);
    const child = this.taskWorkspaceRow(row, taskKey);
    if (!child?.task_commit || !child.result_json) throw new StudioError('WORKTREE_CHANGED', '子任务缺少已校验的交付快照。');
    if (!child.collected) {
      const parent = this.taskCommit(row);
      if (parent.stagedChangesWouldBeLost) throw new StudioError('WORKTREE_CHANGED', '请先保留验收副本中的暂存版本。');
      const merged = git(row.worktreePath, ['merge-tree', '--write-tree', '--merge-base=' + child.base, parent.commit, child.task_commit], [0, 1]);
      if (merged.code !== 0) throw new StudioError('WORKTREE_CONFLICT', '子任务与当前验收副本发生冲突，两份改动均已保留。');
      const tree = merged.output.split(/\r?\n/, 1)[0];
      if (tree !== parent.tree) {
        const gitDir = git(row.worktreePath, ['rev-parse', '--absolute-git-dir']).output.trim();
        const temp = mkdtempSync(join(gitDir, 'mesh-collect-'));
        const indexPath = join(temp, 'index');
        const env = { GIT_INDEX_FILE: indexPath };
        try {
          git(row.worktreePath, ['read-tree', parent.tree], [0], env);
          git(row.worktreePath, ['update-index', '--refresh'], [0], env);
          git(row.worktreePath, ['read-tree', '-m', '-u', parent.tree, tree], [0], env);
        } finally {
          for (const file of [indexPath, indexPath + '.lock']) if (existsSync(file)) unlinkSync(file);
          rmdirSync(temp);
        }
      }
      this.store.db.prepare('UPDATE studio_task_worktrees SET collected=1 WHERE run_id=? AND task_key=?').run(row.runId, taskKey);
    }
    // Keep a copy if it was edited after the recorded task result.
    if (existsSync(child.path)) {
      this.assertTaskWorkspace(row, child);
      const current = this.taskCommit({ runId: row.runId, worktreePath: child.path });
      const ignored = git(child.path, ['ls-files', '--others', '--ignored', '--exclude-standard', '-z']).output;
      if (!ignored && current.commit === child.task_commit && !current.stagedChangesWouldBeLost) {
        git(row.repoPath, ['worktree', 'remove', '--force', '--', child.path]);
      }
    }
    return JSON.parse(child.result_json) as { memberId: string; answer: string };
  }

  private targetProblem(row: RunWorktree) {
    try {
      assertIdle(row.repoPath);
    } catch (error) {
      if (error instanceof StudioError && error.code === 'WORKTREE_GIT_BUSY') return error;
      throw error;
    }
    if (currentBranch(row.repoPath) !== row.baseBranch) {
      return new StudioError('WORKTREE_TARGET_BRANCH', `请先在项目仓库切换到 ${row.baseBranch.slice('refs/heads/'.length)} 分支。`);
    }
    if (dirty(row.repoPath)) {
      return new StudioError('WORKTREE_TARGET_DIRTY', '请先处理项目仓库中未提交的更改。');
    }
    return null;
  }

  private prepareMerge(row: RunWorktree) {
    const { repoPath, baseBranch, baseCommit } = row;
    const targetCommit = git(repoPath, ['rev-parse', '--verify', `${baseBranch}^{commit}`]).output.trim();
    const { commit: taskCommit, tree: taskTree, stagedChangesWouldBeLost } = this.taskCommit(row);
    const [targetOnly, taskOnly] = targetCommit === taskCommit ? ['0', '0'] :
      git(repoPath, ['rev-list', '--left-right', '--count', `${targetCommit}...${taskCommit}`]).output.trim().split(/\s+/);
    const integrated = taskOnly === '0';
    const fastForward = targetOnly === '0';
    const result = integrated || fastForward ? null :
      git(repoPath, ['merge-tree', '--write-tree', '--name-only', '-z', targetCommit, taskCommit], [0, 1]);
    const [mergeTree, ...entries] = result?.output.split('\0') ?? [];
    const conflicts: string[] = [];
    if (result?.code === 1) {
      for (const path of entries) {
        if (!path) break;
        conflicts.push(path);
      }
    }
    const diff = ['diff', '--no-ext-diff', '--no-textconv'];
    const files = git(repoPath, [...diff, '--name-only', '-z', baseCommit, taskCommit, '--']).output.split('\0').filter(Boolean);
    const stat = git(repoPath, [...diff, '--stat', baseCommit, taskCommit, '--']).output.trimEnd();
    const mergeable = result?.code !== 1;
    const targetProblem = this.targetProblem(row);
    const reason = !mergeable ? 'WORKTREE_CONFLICT'
      : stagedChangesWouldBeLost ? 'WORKTREE_STAGED_CHANGES'
      : targetProblem?.code ?? null;
    const preview: WorktreeMergePreview = {
      targetCommit, taskCommit, files, stat, mergeable, canMerge: reason === null, conflictFiles: conflicts, reason,
    };
    return { preview, taskTree, mergeTree, integrated, fastForward, targetProblem };
  }

  describe(row: RunWorktree) {
    if (row.status === 'merged' || row.status === 'discarded' || !existsSync(row.worktreePath)) return row;
    this.assertEditable(row);
    const { preview } = this.prepareMerge(row);
    return { ...row, changedFiles: preview.files, conflictFiles: preview.conflictFiles, mergePreview: preview };
  }

  private branchTip(row: RunWorktree) {
    const result = git(row.repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${row.branchName}`], [0, 1]);
    return result.output.trim();
  }

  private cleanUp(row: RunWorktree, force: boolean, tip: string) {
    if (this.branchTip(row) !== tip) {
      throw new StudioError('WORKTREE_CHANGED', '任务副本分支已改变，请检查后重试。');
    }
    const records = git(row.repoPath, ['worktree', 'list', '--porcelain', '-z']).output.split('\0\0');
    const registered = records.find(record => {
      const entry = record.split('\0')[0];
      return entry.startsWith('worktree ') && normalize(entry.slice('worktree '.length)) === normalize(row.worktreePath);
    });
    if (registered && !registered.split('\0').includes(`branch refs/heads/${row.branchName}`)) {
      throw new StudioError('WORKTREE_MISSING', '任务工作树已切换到其他分支。');
    }
    if (registered && (force || existsSync(row.worktreePath))) {
      git(row.repoPath, ['worktree', 'remove', ...(force ? ['--force'] : []), '--', row.worktreePath]);
    } else if (registered) {
      throw new StudioError('WORKTREE_MISSING', '任务工作树目录不存在。');
    }
    if (this.branchTip(row) !== tip) {
      throw new StudioError('WORKTREE_CHANGED', '任务副本分支已改变，请检查后重试。');
    }
    if (tip) {
      git(row.repoPath, ['branch', '--delete', '--force', '--', row.branchName]);
    }
  }

  private discard(row: RunWorktree, force: boolean) {
    const present = existsSync(row.worktreePath);
    if (present) this.assertEditable(row);
    const tip = this.branchTip(row);
    if (!force) {
      const hasChanges = present && dirty(row.worktreePath);
      const target = git(row.repoPath, ['rev-parse', '--verify', '--quiet', row.baseBranch], [0, 1]).output.trim();
      const hasUnmergedCommits = Boolean(tip && !isAncestor(row.repoPath, tip, target || row.baseCommit));
      if (hasChanges || hasUnmergedCommits) {
        const recoveryHint = '请先合并或备份副本中的更改，或确认后传入 force:true 强制弃用。';
        let worktree = row;
        try { worktree = this.describe(row); } catch (error) {
          if (!(error instanceof StudioError)) throw error;
        }
        throw new StudioError('WORKTREE_DISCARD_PROTECTED', '副本中存在未提交改动或未合并提交。', {
          worktree: { ...worktree, hasUnmergedCommits }, recoveryHint,
        });
      }
    }
    this.cleanUp(row, force, tip);
    return this.update(row, 'discarded', null, []);
  }

  private cleanMerged(row: RunWorktree) {
    const worktreePath = row.worktreePath;
    try {
      const tip = this.branchTip(row);
      if (existsSync(worktreePath)) {
        this.assertLocation(row);
        const { commit, stagedChangesWouldBeLost } = this.taskCommit(row);
        if (commit !== row.mergePreview?.taskCommit || stagedChangesWouldBeLost) {
          throw new StudioError('WORKTREE_CHANGED', '合并后副本内容已改变。');
        }
      } else if (tip && row.mergePreview && !isAncestor(row.repoPath, tip, row.mergePreview.taskCommit)) {
        throw new StudioError('WORKTREE_CHANGED', '合并后副本分支已改变。');
      }
      this.cleanUp(row, true, tip);
    } catch (error) {
      if (!(error instanceof StudioError)) throw error;
      throw new StudioError('WORKTREE_CLEANUP_FAILED', `合并已完成，副本清理失败：${error.message}`, {
        worktree: row, recoveryHint: '请检查副本并备份后续改动，再重试合并以清理副本。',
      });
    }
    return row;
  }

  change(row: RunWorktree, action: 'preview' | 'merge' | 'discard' | 'preserve', force = false, approvedTree?: string) {
    if (row.status === 'merged' && action === 'merge') return this.cleanMerged(row);
    if (row.status === 'discarded' && action === 'discard') return row;
    if (action === 'discard' && row.status !== 'merged') return this.discard(row, force);
    this.assertEditable(row);
    if (action === 'preserve') return this.update(row, 'preserved', row.mergePreview, row.conflictFiles);

    const { preview, taskTree, mergeTree, integrated, fastForward, targetProblem } = this.prepareMerge(row);
    const matchesApproval = Boolean(approvedTree && approvedTree === taskTree);
    if (action === 'preview') return this.update(row, row.status, matchesApproval ? preview
      : { ...preview, canMerge: false, reason: 'WORKTREE_CHANGED' }, preview.conflictFiles);
    const recoveryHint = !matchesApproval
      ? '请将当前副本重新提交独立审查，通过后再预览并合并。'
      : row.mergePreview?.taskCommit !== preview.taskCommit ? '请重新预览合并，再确认合并。' : null;
    if (recoveryHint) {
      throw new StudioError('WORKTREE_CHANGED', recoveryHint, {
        worktree: { ...row, changedFiles: preview.files, conflictFiles: preview.conflictFiles,
          mergePreview: { ...preview, canMerge: false, reason: 'WORKTREE_CHANGED' } }, recoveryHint,
      });
    }
    if (!preview.mergeable) {
      const worktree = this.update(row, 'conflict', preview, preview.conflictFiles);
      throw new StudioError('WORKTREE_CONFLICT', '合并有冲突，任务副本已保留。', {
        worktree, recoveryHint: '请在任务副本中解决冲突，再预览并重试合并。',
      });
    }
    if (preview.reason === 'WORKTREE_STAGED_CHANGES') {
      throw new StudioError('WORKTREE_STAGED_CHANGES', '副本中的暂存版本与工作文件不同，合并会丢失暂存版本。', {
        worktree: { ...row, changedFiles: preview.files, conflictFiles: preview.conflictFiles, mergePreview: preview },
        recoveryHint: '请先在副本中提交暂存版本，或确认工作文件后重新暂存，再预览并合并。',
      });
    }
    if (targetProblem) throw targetProblem;
    if (!integrated) {
      if (currentBranch(row.repoPath) !== row.baseBranch
          || git(row.repoPath, ['rev-parse', 'HEAD']).output.trim() !== preview.targetCommit) {
        throw new StudioError('WORKTREE_TARGET_MOVED', '合并目标已变化，请重新预览。');
      }
      const result = fastForward ? preview.taskCommit
        : commitTree(row.repoPath, mergeTree!, [preview.targetCommit, preview.taskCommit], `Merge MESH run ${row.runId}`);
      git(row.repoPath, ['merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', result]);
    }
    return this.cleanMerged(this.update(row, 'merged', preview, []));
  }
}
