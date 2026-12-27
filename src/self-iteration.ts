import { execFileSync, spawn } from 'node:child_process';
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { buildDigest, findInstall, listBuildFiles } from './self-update.ts';
import type { SelfUpdate, InstallLayout } from './self-update.ts';
import { captureGitTree } from './snapshots.ts';
import { resolveWorkspaceGitExecutable } from './workspace.ts';
import { StudioError } from './types.ts';
import type { Studio } from './studio.ts';
import type { Workflow } from './workflow.ts';
import type { AccountBinding, DeliverableVersion } from './types.ts';

type Phase = 'preparing' | 'working' | 'paused' | 'testing' | 'waiting' | 'installing' | 'succeeded' | 'failed' | 'cancelled';
export type IterationRecord = {
  id: string; from: string; to: string; phase: Phase; message: string;
  prompt?: string; changedFiles?: string[]; testSummary?: string;
  startedAt?: string; finishedAt?: string; updatedAt: string;
  projectId?: string; runId?: string;
};
type Job = IterationRecord & {
  active: boolean;
  reviewer?: string; base?: string; tree?: string; digest?: string; reportHash?: string; updateId?: string;
};

function stop(message: string): never { throw new StudioError('ITERATION_BLOCKED', message); }
function git(cwd: string, args: string[], env = process.env) {
  return execFileSync(resolveWorkspaceGitExecutable(), args, {
    cwd, env, windowsHide: true, encoding: 'utf8', timeout: 30000, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  }).trimEnd();
}

export function iterationBase(source: string, repo: string) {
  mkdirSync(repo, { recursive: false });
  for (const { rel } of listBuildFiles(source)) {
    if (rel.startsWith('mobile-ios/dist/')) continue;
    mkdirSync(dirname(join(repo, rel)), { recursive: true });
    copyFileSync(join(source, rel), join(repo, rel));
  }
  git(repo, ['init', '-q', '-b', 'main']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  git(repo, ['add', '--force', '.']);
  git(repo, ['-c', 'user.name=MESH', '-c', 'user.email=local@mesh.invalid', '-c', 'commit.gpgsign=false',
    'commit', '-qm', 'Installed MESH baseline']);
  return git(repo, ['rev-parse', 'HEAD']);
}

export function approvedSnapshot(version: DeliverableVersion | undefined, reviewer: string) {
  const review = version?.approvalMeta.review;
  if (!version || version.reviewStatus !== 'approved' || review?.method !== 'independent'
    || review.decision !== 'APPROVE' || review.reviewerId !== reviewer || !reviewer
    || version.testEvidence.failed || version.testEvidence.status !== 'passed'
    || !version.approvalMeta.snapshotTree?.match(/^[a-f0-9]{40,64}$/)) {
    stop('缺少与本轮匹配的独立审查、测试或代码快照，未发布。');
  }
  return version.approvalMeta.snapshotTree;
}

// Only presentation, planning and non-privileged app changes may be auto-published.
// New back-end modules, providers, execution drivers and permission code need a human review.
const allowedTests = new Set(['test/studio.test.ts','test/invariants.test.ts','test/agent-harness.test.ts','test/planned-capabilities.test.ts']);
export function iterationPathAllowed(path: string) {
  return allowedTests.has(path) || /^(?:web|team-web)\/[\w-]+(?:\.[\w-]+)*\.(?:css|js|html)$/.test(path)
    || /^src\/(?:adaptive-routing|smart-routing|model-recommendations|project-profile|project-ui|session-context|handoff-context|run-usage|delivery-export|voice-correction)\.ts$/.test(path);
}

export function reportHash(file: string) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

// Materialize only tracked blobs from the reviewed tree. Never copy live workspace files or ignored output.
export function stageIteration(repo: string, base: string, tree: string, target: string, to: string) {
  if (![base, tree].every(hash => /^[a-f0-9]{40,64}$/.test(hash)) || !/^v\d+\.\d+\.\d+$/.test(to)) stop('版本或快照无效。');
  const changed = git(repo, ['diff', '--no-renames', '--name-only', '-z', base, tree, '--']).split('\0').filter(Boolean);
  if (!changed.some(file => /^(src|web|team-web)\//.test(file))) stop('没有实际应用改动，未发布。');
  const blocked = changed.find(file => !file.startsWith('test/') && !iterationPathAllowed(file));
  if (blocked) stop('涉及需人工复核的发布、权限或基础设施文件，保留开发副本。' + blocked);
  for (const path of changed.filter(path => path.startsWith('test/'))) {
    if (!allowedTests.has(path)
      || !git(repo, ['show',tree + ':' + path]).startsWith(git(repo, ['show',base + ':' + path]))) {
      stop('测试必须追加到完整门禁运行的现有套件，已有测试不得删改。' + path);
    }
  }
  const entries = git(repo, ['ls-tree', '-rz', tree]).split('\0').filter(Boolean);
  if (entries.some(line => !/^100(?:644|755) blob /.test(line))) stop('候选版本含链接或子模块，未发布。');
  mkdirSync(target);
  const env = { ...process.env, GIT_INDEX_FILE: target + '.index' };
  git(repo, ['read-tree', tree], env);
  git(repo, ['checkout-index', '--all', '--prefix=' + resolve(target).replaceAll('\\', '/') + '/'], env);
  const manifest = join(target, 'package.json');
  const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
  pkg.version = to.slice(1);
  writeFileSync(manifest, JSON.stringify(pkg, null, 2) + '\n');
  return buildDigest(target);
}

export function verifyIterationReport(report: any, candidate: string) {
  const names = ['static-audit', 'web-check', 'invariants', 'agent-harness', 'planned-capabilities', 'member-supervision', 'desktop-beta', 'studio-test',
    'smoke-dirty', 'mobile-regression', 'smoke-real'];
  if (report?.tool !== 'verify-all' || report.mode !== 'full' || report.state !== 'done' || report.exitCode !== 0
    || !report.snapshot?.sha256 || report.cwd !== resolve(candidate) || !Array.isArray(report.steps)
    || report.steps.some((s: any) => s.ok !== true || s.skipped)
    || names.some(name => report.steps.filter((s: any) => s.name === name).length !== 1)) {
    stop('完整门禁未通过或报告不匹配，未发布。');
  }
}

async function runNode(cwd: string, args: string[], log: string, timeout: number) {
  const fd = openSync(log, 'a');
  const env = { ...process.env };
  for (const key of ['NODE_TEST_CONTEXT','NODE_OPTIONS','AI_STUDIO_RELEASE','AI_STUDIO_HOME','AI_STUDIO_PORT','AI_STUDIO_MOBILE_PORT']) delete env[key];
  try {
    await new Promise<void>((ok, fail) => {
      const child = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', fd, fd], windowsHide: true, timeout });
      child.once('error', fail);
      child.once('close', code => code === 0 ? ok() : fail(new Error('验证失败，已保留日志 ' + log)));
    });
  } finally { closeSync(fd); }
}

export class SelfIteration {
  private readonly studio: Studio;
  private readonly workflow: Workflow;
  private readonly updater: SelfUpdate;
  private readonly layout: InstallLayout | string;
  private job: Job | null = null;
  private timer?: NodeJS.Timeout;
  private checking = false;
  private closed = false;

  constructor(studio: Studio, workflow: Workflow, updater: SelfUpdate, srcDir = fileURLToPath(new URL('.', import.meta.url)), env: NodeJS.ProcessEnv = process.env) {
    this.studio = studio;
    this.workflow = workflow;
    this.updater = updater;
    this.layout = findInstall(srcDir, env);
    if (typeof this.layout === 'string' || !existsSync(this.file)) return;
    try {
      const saved = JSON.parse(readFileSync(this.file, 'utf8'));
      if (!/^[a-f0-9-]{36}$/.test(saved.id)) return;
      this.job = saved;
      if (!saved.active) return;
      if (['preparing','testing'].includes(saved.phase)) this.set('failed', '准备或验证时发生中断，没有自动重试或发布。');
      else this.schedule();
    } catch { this.job = null; }
  }

  private get install() { if (typeof this.layout === 'string') stop(this.layout); return this.layout; }
  private get file() { return join(this.install.dataDir, 'self-update', 'iteration.json'); }
  private get historyFile() { return join(this.install.dataDir, 'self-update', 'iteration-history.json'); }
  private get dir() { return join(this.install.root, 'dev', 'iterations', this.job!.id); }
  private recordHistory(job: Job) {
    if (typeof this.layout === 'string') return;
    const entry: IterationRecord = {
      id: job.id, from: job.from, to: job.to, phase: job.phase, message: job.message,
      prompt: job.prompt, changedFiles: job.changedFiles, testSummary: job.testSummary,
      startedAt: job.startedAt, finishedAt: job.finishedAt, updatedAt: job.updatedAt,
      projectId: job.projectId, runId: job.runId,
    };
    const existing = this.history().filter(item => item.id !== entry.id);
    const next = [entry, ...existing].slice(0, 30);
    mkdirSync(dirname(this.historyFile), { recursive: true });
    writeFileSync(this.historyFile + '.tmp', JSON.stringify(next, null, 2), { mode: 0o600 });
    renameSync(this.historyFile + '.tmp', this.historyFile);
    if (job.projectId && this.workflow?.memories) {
      const outcome = job.phase === 'succeeded' ? '成功升级' : job.phase === 'cancelled' ? '已取消自动发布' : '未完成/失败经验';
      const filesPart = job.changedFiles?.length ? `；改动 ${job.changedFiles.length} 个文件（${job.changedFiles.slice(0, 8).join(', ')}）` : '';
      const testPart = job.testSummary ? `；验证：${job.testSummary}` : '';
      const content = `自迭代记录 ${job.from} → ${job.to}（${outcome}）：需求「${(job.prompt || '').slice(0, 120)}」${filesPart}${testPart}；结果：${job.message}`.slice(0, 1800);
      try {
        this.workflow.memories.create({ scope: 'project', projectId: job.projectId, source: 'settings', content });
      } catch { /* Best-effort: never fail iteration recording if project was deleted or memory unavailable. */ }
    }
  }
  history(): IterationRecord[] {
    if (typeof this.layout === 'string' || !existsSync(this.historyFile)) return [];
    try {
      const parsed = JSON.parse(readFileSync(this.historyFile, 'utf8'));
      return Array.isArray(parsed) ? parsed : [];
    } catch { return []; }
  }
  private set(phase: Phase, message: string) {
    const job = this.job!;
    const active = !['cancelled','failed','succeeded'].includes(phase);
    if (job.phase === phase && job.message === message && job.updatedAt) return;
    const now = new Date().toISOString();
    Object.assign(job, { phase, message, active, updatedAt: now, ...(!active ? { finishedAt: now } : {}) });
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file + '.tmp', JSON.stringify(job), { mode: 0o600 });
    renameSync(this.file + '.tmp', this.file);
    if (!active) this.recordHistory(job);
  }
  status() { return this.job && { ...this.job }; }
  close() { this.closed = true; clearTimeout(this.timer); }
  cancel(id: unknown) {
    if (!this.job?.active || this.job.id !== id || this.job.phase === 'installing') stop('没有可取消的自动发布，或已经开始切换。');
    this.set('cancelled', '已取消自动发布。已启动的开发或测试可以继续，结果不会自动安装。');
    clearTimeout(this.timer);
    return this.status();
  }

  start(input: Record<string, unknown>) {
    const layout = this.install;
    if (this.job?.active || this.checking || this.updater.switching) stop('已有自迭代或更新正在进行。');
    if (input.authorize !== true || typeof input.prompt !== 'string' || !input.prompt.trim() || input.prompt.length > 32000) stop('请输入需求并授权本轮测试与更新。');
    const check = (value: unknown) => {
      const binding = this.studio.accounts.validate(value);
      if (this.studio.accounts.get(binding.accountId).billingType !== 'subscription' || binding.providerId.endsWith('-api')) stop('自迭代只接受已连接的订阅账号。');
      return binding;
    };
    const developer = check(input.developer), reviewer = check(input.reviewer);
    const version = /^v(\d+\.\d+\.)(\d+)$/.exec(layout.current);
    if (!version) stop('当前版本不支持自动递增。');
    let patch = Number(version[2]);
    if (!Number.isSafeInteger(patch) || patch >= Number.MAX_SAFE_INTEGER - 10000) stop('版本号超出支持范围。');
    let to: string;
    do { to = 'v' + version[1] + (++patch); } while (existsSync(join(layout.releasesDir, to)));
    const now = new Date().toISOString();
    const job: Job = {
      id: randomUUID(), from: layout.current, to, active: true, phase: 'preparing',
      prompt: input.prompt.trim().slice(0, 300), startedAt: now, updatedAt: '', message: '',
    };
    this.job = job;
    this.set('preparing', '正在从当前安装版创建独立开发项目。');
    try {
      mkdirSync(this.dir, { recursive: true });
      const repo = join(this.dir, 'source');
      job.base = iterationBase(join(layout.releasesDir, layout.current), repo);
      const iterationBindings: Record<string, AccountBinding> = {};
      const project = this.studio.store.atomic(() => {
        const p = this.studio.createProject({ name: 'MESH 自迭代 ' + to + ' · ' + job.id.slice(0, 6), goal: input.prompt!.toString().trim().slice(0, 120),
          workMode: 'work', workspaceDir: repo,
          general: { name: '开发', modelId: this.studio.accountModel(developer).id },
          reviewer: { name: '独立复核', modelId: this.studio.accountModel(reviewer).id } });
        for (const member of this.studio.members(p.id)) {
          if (member.role === 'REVIEWER') job.reviewer = member.id;
          iterationBindings[member.id] = member.role === 'REVIEWER' ? reviewer : developer;
          this.studio.accounts.bind(member.id, iterationBindings[member.id], null);
        }
        this.studio.store.setAutoFallbackAccounts(p.id, false);
        return p;
      });
      job.projectId = project.id;
      const prompt = '请修改 MESH 的代码。当前目录就是本轮独立开发副本。通过 MESH 平台完成以下需求，并在 test/studio.test.ts 末尾追加测试，勿改已有测试。仅允许调整界面、摘要、派工等非特权功能。先用 STUDIO_READ 读取要改的文件，再将 STUDIO_EDIT 或 STUDIO_WRITE 的完整三尖括号指令块作为最终答复交给 MESH 落盘。请勿只描述修改。仅使用平台文件工具，不得请求命令或浏览器操作。测试由平台执行。由桌面更新器在独立复核和完整门禁通过后发布，勿自行改版本号、门禁、权限配置或正式版。\n' + input.prompt.trim();
      job.runId = this.workflow.start(project.id, prompt, undefined, undefined, {
        iterationBindings, autoWorktree: true, checkMode: 'independent', permissionLevel: 'workspace', toolMode: 'platform',
        disallowPayg: true, executionMode: 'fast_direct', maxReworkRounds: 2,
      });
      this.set('working', '独立开发、测试和复核中。可在新建的自迭代项目查看任务。');
      this.schedule();
      return this.status();
    } catch (error) {
      this.set('failed', error instanceof StudioError ? error.message : '无法准备开发副本，未更新。');
      throw error;
    }
  }

  private schedule() {
    if (!this.closed && this.job?.active) this.timer = setTimeout(() => void this.poll(), 2000).unref();
  }
  async poll() {
    clearTimeout(this.timer);
    if (this.closed || !this.job?.active || this.checking) return;
    this.checking = true;
    const job = this.job;
    try { await this.advance(job); }
    catch (error) {
      if (job.active) this.set('failed', error instanceof Error ? error.message.slice(0, 500) : '自迭代未完成。');
    } finally { this.checking = false; this.schedule(); }
  }

  private async advance(job: Job) {
    if (job.phase === 'installing') {
      const s = this.updater.status();
      if (!s || s.from !== job.from || s.to !== job.to || s.source !== join(this.dir,'candidate') || s.stale || (job.updateId && s.id !== job.updateId)) stop('无法核实本轮更新结果，请检查版本。');
      if (s.result === 'running') return;
      if (s.result === 'succeeded' && this.install.current !== job.to) stop('运行版本与本轮更新目标不符。');
      this.set(s.result === 'succeeded' ? 'succeeded' : 'failed', s.message);
      return;
    }
    if (this.install.current !== job.from || !job.projectId || !job.runId || !job.base || !job.reviewer) stop('基线或任务信息已改变。');
    const db = this.studio.store.db;
    const row = db.prepare('SELECT state FROM studio_runs WHERE project_id=? AND id=?').get(job.projectId, job.runId);
    if (!row) stop('任务已删除。');
    if (row.state === 'RUNNING') { this.set('working', '正在开发与独立复核。'); return; }
    if (['PAUSED','INTERRUPTED','WAITING_APPROVAL'].includes(String(row.state))) { this.set('paused','请在自迭代项目中处理暂停或待审批事项。'); return; }
    if (row.state !== 'APPROVED') stop('本轮未获独立批准，保留开发副本。');
    const latest = this.studio.store.deliverables(job.projectId, job.runId)[0];
    const tree = approvedSnapshot(latest && this.studio.store.deliverable(job.projectId, job.runId, latest), job.reviewer);
    const target = join(this.dir, 'candidate');
    if (job.phase !== 'waiting') {
      const work = this.workflow.runWorktree(job.projectId, job.runId);
      const repo = join(this.dir,'source');
      if (!work || work.status !== 'active' || resolve(work.repoPath) !== repo || work.baseCommit !== job.base
        || await captureGitTree(work.worktreePath) !== tree) stop('独立副本与审查快照不一致。');
      if (this.closed || !job.active) return;
      job.tree = tree;
      job.changedFiles = git(repo, ['diff', '--no-renames', '--name-only', '-z', job.base, tree, '--']).split('\0').filter(Boolean).slice(0, 40);
      this.set('testing','独立审查通过。正在准备依赖并运行完整门禁，含手机和真实订阅测试。');
      job.digest = stageIteration(repo, job.base, tree, target, job.to);
      const log = join(this.dir,'verify.log');
      const npm = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
      for (const sub of ['mobile-ios','remote-relay']) {
        if (this.closed || !job.active) return;
        await runNode(join(target,sub), [npm,'ci','--ignore-scripts','--no-audit','--no-fund','--prefer-offline'], log, 300000);
      }
      if (this.closed || !job.active) return;
      // The mobile gate builds into a temporary directory. Build the actual release assets
      // separately, and reject any source drift before including them in the release digest.
      if (buildDigest(target) !== job.digest) stop('安装测试依赖时源码发生变化。');
      await runNode(target, [join('mobile-ios','build.mjs')], log, 120000);
      if (this.closed || !job.active) return;
      if (buildDigest(target, { excludeMobileDist: true }) !== job.digest) stop('生成手机资源时源码发生变化。');
      job.digest = buildDigest(target);
      const report = join(this.dir,'full.json');
      const runner = join('test','verify-all.mjs');
      await runNode(target, [runner,'--full','--studio-shards','3','--report', report], log, 120 * 60000);
      if (this.closed || !job.active) return;
      const parsedReport = JSON.parse(readFileSync(report,'utf8'));
      verifyIterationReport(parsedReport, target);
      job.reportHash = reportHash(report);
      const passedSteps = Array.isArray(parsedReport.steps) ? parsedReport.steps.length : 0;
      const totalSec = typeof parsedReport.totalSeconds === 'number' ? ` · ${parsedReport.totalSeconds}s` : '';
      job.testSummary = `${passedSteps}/${passedSteps} 步完整门禁通过${totalSec}`;
      await runNode(target, [runner,'--status','--report', report], log, 30000);
      if (this.closed || !job.active) return;
      if (buildDigest(target) !== job.digest) stop('测试期间候选文件发生变化。');
      this.set('waiting', '完整门禁通过，等待其他任务自然结束后安装。');
      return;
    }
    if (job.tree !== tree || !job.digest) stop('复核信息已变化。');
    if (this.workflow.hasRunningWork()) return;
    const report = join(this.dir,'full.json');
    if (!job.reportHash || !existsSync(report) || job.reportHash !== reportHash(report)) stop('完整验证记录缺失或已改变，取消发布。');
    verifyIterationReport(JSON.parse(readFileSync(report, 'utf8')), target);
    if (buildDigest(target) !== job.digest) stop('待安装文件已改变，取消发布。');
    this.set('installing', '正在备份、切换版本并等待重启检查。');
    const result = await this.updater.start(target, job.digest);
    job.updateId = result.id;
    this.set('installing', '正在等待新版健康检查。');
  }
}
