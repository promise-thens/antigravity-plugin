import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ScanJob, WorkspaceGroup } from '../shared/protocol.js';
import { loadGitNexus, type LoadedGitNexus } from './gitnexus-loader.js';
import { isGroupRef, type ResolvedGroupMember } from './workspace-resolver.js';

const execFileAsync = promisify(execFile);

/** 单个扫描任务在内存中保留的最近日志行数上限 */
const MAX_SCAN_LOGS = 60;

/** 注入给 ScanManager 的宿主引擎依赖回调 */
export interface ScanManagerDeps {
  /** 在启动写库子进程前主动释放 LadybugDB 连接锁 */
  disposeBackend: () => Promise<void>;
  /** 解析组合项目上下文（非组合项目返回 null） */
  resolveGroupContext: (
    repoPath: string,
  ) => Promise<{ groupRef: string; group: WorkspaceGroup; members: ResolvedGroupMember[] } | null>;
}

/** 读取本地仓库当前 Git HEAD commit 及是否存在未提交改动 */
export async function inspectGitWorkingTree(
  repoPath: string,
): Promise<{ headCommit?: string; isDirty: boolean; commitsBehind: number }> {
  try {
    const { stdout: headOut } = await execFileAsync('git', ['rev-parse', 'HEAD'], {
      cwd: repoPath,
      timeout: 3000,
    });
    const headCommit = headOut.trim() || undefined;
    const { stdout: statusOut } = await execFileAsync('git', ['status', '--porcelain'], {
      cwd: repoPath,
      timeout: 3000,
    });
    return {
      headCommit,
      isDirty: statusOut.trim().length > 0,
      commitsBehind: 0,
    };
  } catch {
    return { isDirty: false, commitsBehind: 0 };
  }
}

/** 确认本地存在目录且返回其真实路径，用于扫描前置检查 */
async function assertExistingDirectory(targetPath: string): Promise<string> {
  const resolved = path.resolve(targetPath);
  const stat = await fs.stat(resolved).catch(() => null);
  if (!stat || !stat.isDirectory()) {
    throw new Error(`目标目录不存在或不是文件夹：${resolved}`);
  }
  return fs.realpath(resolved);
}

/** 将子进程输出块拆分为去除 ANSI 颜色控制符的非空日志行 */
function parseCleanLogLines(chunk: Buffer): string[] {
  return chunk
    .toString('utf8')
    .split(/[\r\n]+/)
    .map((line) => line.replace(/\x1b\[[0-9;]*m/g, '').trim())
    .filter(Boolean);
}

/** 向扫描任务追加日志并按 MAX_SCAN_LOGS 滚动截断 */
function appendScanLog(job: ScanJob, line: string): void {
  job.logs.push(line);
  if (job.logs.length > MAX_SCAN_LOGS) {
    job.logs.splice(0, job.logs.length - MAX_SCAN_LOGS);
  }
}

/** 拉起 `gitnexus analyze --index-only` 子进程执行零污染索引构建 */
function spawnGitNexusAnalyze(
  cliEntryPath: string,
  targetRepoPath: string,
  force: boolean,
  hasGit: boolean,
): ChildProcess {
  const args = [cliEntryPath, 'analyze', '--index-only'];
  if (force) args.push('--force');
  if (!hasGit) args.push('--skip-git');
  args.push(targetRepoPath);

  return spawn(process.execPath, args, {
    cwd: targetRepoPath,
    env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/**
 * 后台索引扫描管理器：
 * 1. 维护内存中的扫描任务队列与正在运行的子进程句柄；
 * 2. 负责单仓 `gitnexus analyze --index-only` 子进程拉起、ANSI 日志清洗、阶段进度解析与取消；
 * 3. 负责 `group:<id>` 多文件夹组合项目的串行扫描编排与增量跳过策略。
 */
export class ScanManager {
  private readonly deps: ScanManagerDeps;
  private readonly scanJobs = new Map<string, ScanJob>();
  private readonly scanProcesses = new Map<string, ChildProcess>();

  constructor(deps: ScanManagerDeps) {
    this.deps = deps;
  }

  /** 返回所有仍在内存中追踪的扫描任务（按启动时间倒序） */
  listScanJobs(): ScanJob[] {
    return Array.from(this.scanJobs.values()).sort((a, b) => b.startedAt - a.startedAt);
  }

  /** 查询单个扫描任务快照 */
  getScanJob(jobId: string): ScanJob | null {
    return this.scanJobs.get(jobId) ?? null;
  }

  /**
   * 触发后台代码索引扫描（使用 `--index-only` 保证绝不向用户仓库注入任何文档文件）。
   * 若传入组合标识 `group:<id>`，则串行补齐/重建各成员文件夹的独立索引。
   */
  async startScanJob(rawRepoPath: string, force = false): Promise<ScanJob> {
    if (isGroupRef(rawRepoPath)) {
      return this.startGroupScanJob(rawRepoPath, force);
    }

    const repoPath = await assertExistingDirectory(rawRepoPath);
    const gn = await loadGitNexus();
    const canonical = gn.repoManager.canonicalizePath(repoPath);

    for (const job of this.scanJobs.values()) {
      if (job.repoPath === canonical && (job.status === 'queued' || job.status === 'running')) {
        return job;
      }
    }

    // 若非 git 仓库，gitnexus 默认可能会向上探测，非 git 目录需加 --skip-git
    const hasGit = await fs
      .stat(path.join(canonical, '.git'))
      .then(() => true)
      .catch(() => false);

    // 启动前先释放当前持有的 LadybugDB 连接锁
    await this.deps.disposeBackend();

    const jobId = randomUUID();
    const job: ScanJob = {
      id: jobId,
      repoPath: canonical,
      repoName: path.basename(canonical) || canonical,
      force,
      status: 'running',
      percent: 5,
      phase: '准备启动 GitNexus 引擎…',
      logs: [`开始扫描：${canonical}${force ? '（强制全量重建）' : ''}`],
      startedAt: Date.now(),
    };
    this.scanJobs.set(jobId, job);

    const child = spawnGitNexusAnalyze(gn.cliEntryPath, canonical, force, hasGit);
    this.scanProcesses.set(jobId, child);

    const pushOutput = (chunk: Buffer) => {
      for (const line of parseCleanLogLines(chunk)) {
        appendScanLog(job, line);
        const pctMatch = line.match(/(\d{1,3})%/);
        if (pctMatch) {
          const parsedPct = Number.parseInt(pctMatch[1], 10);
          if (Number.isFinite(parsedPct)) {
            job.percent = Math.max(job.percent, Math.min(98, parsedPct));
          }
        }
        if (/parsing|extract/i.test(line)) {
          job.phase = '正在解析源码 AST 与符号关系…';
          job.percent = Math.max(job.percent, 25);
        } else if (/communit|cluster/i.test(line)) {
          job.phase = '正在聚类功能模块与执行流…';
          job.percent = Math.max(job.percent, 65);
        } else if (/ladybug|database|writing|graph/i.test(line)) {
          job.phase = '正在写入本地图数据库…';
          job.percent = Math.max(job.percent, 82);
        } else if (/up to date|complete|indexed/i.test(line)) {
          job.phase = '索引已就绪';
          job.percent = Math.max(job.percent, 95);
        }
      }
    };

    child.stdout?.on('data', pushOutput);
    child.stderr?.on('data', pushOutput);

    child.on('error', (err) => {
      this.scanProcesses.delete(jobId);
      if (job.status === 'cancelled') return;
      job.status = 'failed';
      job.error = err.message;
      job.phase = '扫描进程启动失败';
      job.finishedAt = Date.now();
    });

    child.on('close', (code) => {
      this.scanProcesses.delete(jobId);
      if (job.status === 'cancelled') return;
      if (code === 0) {
        job.status = 'completed';
        job.percent = 100;
        job.phase = '扫描完成';
        job.finishedAt = Date.now();
      } else {
        job.status = 'failed';
        job.phase = `扫描失败（退出码 ${code ?? 'unknown'}）`;
        job.error = job.logs[job.logs.length - 1] || job.phase;
        job.finishedAt = Date.now();
      }
    });

    return job;
  }

  /** 执行组合项目内单个成员目录的索引扫描并返回退出码 */
  private runGroupMemberScan(
    job: ScanJob,
    gn: LoadedGitNexus,
    member: ResolvedGroupMember,
    index: number,
    total: number,
    force: boolean,
  ): Promise<number> {
    return new Promise((resolve, reject) => {
      const canonicalMember = gn.repoManager.canonicalizePath(member.realPath);
      void fs
        .stat(path.join(canonicalMember, '.git'))
        .then(() => true)
        .catch(() => false)
        .then((hasGit) => {
          // 外部 cancelScanJob 可能在异步间隙修改 job.status，用类型标注读取最新状态
          if ((job.status as string) === 'cancelled') {
            resolve(0);
            return;
          }

          const child = spawnGitNexusAnalyze(gn.cliEntryPath, canonicalMember, force, hasGit);
          this.scanProcesses.set(job.id, child);

          const basePct = Math.round((index / total) * 90) + 5;
          const spanPct = Math.max(5, Math.round(90 / total));

          const handleData = (chunk: Buffer) => {
            for (const line of parseCleanLogLines(chunk)) {
              appendScanLog(job, `[${member.alias}] ${line}`);
              const pctMatch = line.match(/(\d{1,3})%/);
              if (pctMatch) {
                const subPct = Math.min(100, Number.parseInt(pctMatch[1], 10));
                if (Number.isFinite(subPct)) {
                  job.percent = Math.max(
                    job.percent,
                    Math.min(98, basePct + Math.round((subPct / 100) * spanPct)),
                  );
                }
              }
              if (/parsing|extract/i.test(line)) {
                job.phase = `[${index + 1}/${total}] ${member.alias}：正在解析源码 AST…`;
              } else if (/communit|cluster/i.test(line)) {
                job.phase = `[${index + 1}/${total}] ${member.alias}：正在聚类模块与执行流…`;
              } else if (/ladybug|database|writing|graph/i.test(line)) {
                job.phase = `[${index + 1}/${total}] ${member.alias}：正在写入图数据库…`;
              }
            }
          };

          child.stdout?.on('data', handleData);
          child.stderr?.on('data', handleData);
          child.on('error', (err) => {
            this.scanProcesses.delete(job.id);
            reject(err);
          });
          child.on('close', (code) => {
            this.scanProcesses.delete(job.id);
            resolve(code ?? 1);
          });
        });
    });
  }

  /** 为组合项目串行扫描各个有效成员文件夹，增量模式下跳过索引已最新的成员 */
  private async startGroupScanJob(rawGroupRef: string, force = false): Promise<ScanJob> {
    const ctx = await this.deps.resolveGroupContext(rawGroupRef);
    if (!ctx) {
      throw new Error(`无效的组合项目标识：${rawGroupRef}`);
    }

    for (const existing of this.scanJobs.values()) {
      if (
        existing.repoPath === ctx.groupRef &&
        (existing.status === 'queued' || existing.status === 'running')
      ) {
        return existing;
      }
    }

    const validMembers = ctx.members.filter((m) => m.exists);
    if (validMembers.length === 0) {
      throw new Error(`组合项目「${ctx.group.name}」中没有可用的有效文件夹`);
    }

    const gn = await loadGitNexus();
    await this.deps.disposeBackend();

    const jobId = randomUUID();
    const job: ScanJob = {
      id: jobId,
      repoPath: ctx.groupRef,
      repoName: ctx.group.name,
      force,
      status: 'running',
      percent: 5,
      phase: `准备扫描 ${validMembers.length} 个成员文件夹…`,
      logs: [`开始组合扫描：${ctx.group.name}（共 ${validMembers.length} 个文件夹）`],
      startedAt: Date.now(),
    };
    this.scanJobs.set(jobId, job);

    void (async () => {
      try {
        const registry = await gn.repoManager.readRegistry().catch(() => []);
        for (let i = 0; i < validMembers.length; i += 1) {
          if ((job.status as string) === 'cancelled') return;
          const member = validMembers[i];
          const canonicalMember = gn.repoManager.canonicalizePath(member.realPath);
          const regHit = registry.find(
            (e) => gn.repoManager.canonicalizePath(e.path) === canonicalMember,
          );
          const hasStorage = await fs
            .stat(regHit?.storagePath || gn.repoManager.getStoragePath(canonicalMember))
            .then((s) => s.isDirectory())
            .catch(() => false);

          // 非强制模式下，已最新且无未提交改动的成员直接跳过以加快组合补扫
          if (!force && hasStorage && regHit?.lastCommit) {
            const gitInfo = await inspectGitWorkingTree(canonicalMember);
            if (gitInfo.headCommit && gitInfo.headCommit === regHit.lastCommit && !gitInfo.isDirty) {
              appendScanLog(job, `[跳过已最新] ${member.alias} (${canonicalMember})`);
              job.percent = Math.max(
                job.percent,
                Math.min(96, Math.round(((i + 1) / validMembers.length) * 90) + 5),
              );
              continue;
            }
          }

          job.phase = `[${i + 1}/${validMembers.length}] 正在扫描 ${member.alias}…`;
          appendScanLog(job, `[${i + 1}/${validMembers.length}] 开始扫描：${member.alias} (${canonicalMember})`);
          await this.deps.disposeBackend();
          const exitCode = await this.runGroupMemberScan(
            job,
            gn,
            member,
            i,
            validMembers.length,
            force,
          );
          if ((job.status as string) === 'cancelled') return;
          if (exitCode !== 0) {
            job.status = 'failed';
            job.phase = `${member.alias} 扫描失败（退出码 ${exitCode}）`;
            job.error = job.logs[job.logs.length - 1] || job.phase;
            job.finishedAt = Date.now();
            return;
          }
        }
        job.status = 'completed';
        job.percent = 100;
        job.phase = '全部成员索引已就绪';
        job.finishedAt = Date.now();
      } catch (err) {
        if ((job.status as string) === 'cancelled') return;
        job.status = 'failed';
        job.error = err instanceof Error ? err.message : String(err);
        job.phase = '组合扫描启动失败';
        job.finishedAt = Date.now();
      }
    })();

    return job;
  }

  /** 取消正在运行的后台扫描任务 */
  cancelScanJob(jobId: string): ScanJob | null {
    const job = this.scanJobs.get(jobId);
    if (!job) return null;
    const child = this.scanProcesses.get(jobId);
    if (job.status === 'running' || job.status === 'queued') {
      job.status = 'cancelled';
      job.phase = '已手动取消扫描';
      job.finishedAt = Date.now();
      if (child) {
        child.kill('SIGTERM');
        this.scanProcesses.delete(jobId);
      }
    }
    return job;
  }

  /** 按项目路径（含 group:<id>）中止正在运行中的扫描任务 */
  cancelRunningJobsForRepo(repoPath: string): void {
    for (const job of this.scanJobs.values()) {
      if (job.repoPath === repoPath && job.status === 'running') {
        this.cancelScanJob(job.id);
      }
    }
  }
}
