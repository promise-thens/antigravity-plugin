import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  BackgroundEntry,
  CodeCatalog,
  DeleteProjectMode,
  GraphEdgeData,
  GraphNodeData,
  GraphPayload,
  LinkedBusinessFlowRef,
  ProcessSummary,
  ProjectFreshness,
  ProjectInfo,
  ProjectOverviewSnapshot,
  RouteSummary,
  ScanJob,
  SymbolHit,
} from '../shared/protocol.js';
import type { FlowStore } from './flow-store.js';
import {
  detectFrontendProxyPrefixes,
  extractFrontendApiRoutes,
  findFrontendApiCallers,
} from './frontend-routes.js';
import {
  detectSubprojects,
  extractExpressEntries,
  extractJavaSpringEntries,
  normalizeApiPath,
  pairFrontendAndBackendRoutes,
} from './fullstack-routes.js';
import {
  loadGitNexus,
  type GitNexusBackend,
  type LoadedGitNexus,
} from './gitnexus-loader.js';

const execFileAsync = promisify(execFile);

const MAX_SCAN_LOGS = 60;

/** 测试文件路径快速判断（用于在代码路线画布中标记或过滤测试节点） */
function isTestFile(filePath: string): boolean {
  if (!filePath) return false;
  return /(^|\/)(__tests__|tests?|spec)(\/|$)|\.(test|spec)\.[a-z0-9]+$/i.test(filePath);
}

/** 判断路径是否属于第三方静态资源、CDN、构建产物或压缩脚本噪音 */
function isVendorOrAssetPath(filePath: string): boolean {
  if (!filePath) return false;
  return (
    /(^|\/)(public|static|cdn|vendor|vendors|third[_-]?party|dist|build|output|libs?)\//i.test(
      filePath,
    ) ||
    /\.min\.(js|mjs|cjs)$/i.test(filePath) ||
    /-v\d{6,}\.js$/i.test(filePath) ||
    /\.bundle\.js$/i.test(filePath)
  );
}

/**
 * 将相对路径精简为保留末 2~3 级的辨识路径并附带可选行号，
 * 避免 Vue 等项目满屏只显示 `index.vue` 难以分辨所属模块。
 */
function formatShortPath(filePath: string, line?: number): string {
  if (!filePath) return '';
  const parts = filePath.replace(/\\/g, '/').split('/').filter(Boolean);
  let short = parts.join('/');
  if (parts.length > 3) {
    short = parts.slice(-3).join('/');
  }
  return line && line > 0 ? `${short}:${line}` : short;
}

/** 剥离一组代码行的最小公共前导空白，并将 Tab 统一展开为 2 空格 */
function dedentPreviewLines(rawLines: string[]): string[] {
  const expanded = rawLines.map((line) => line.replace(/\t/g, '  '));
  let minIndent = Infinity;
  for (const line of expanded) {
    if (!line.trim()) continue;
    const match = line.match(/^ */);
    const indent = match ? match[0].length : 0;
    if (indent < minIndent) minIndent = indent;
  }
  const strip = Number.isFinite(minIndent) ? minIndent : 0;
  return expanded.map((line) => {
    const trimmedRight = (line.length >= strip ? line.slice(strip) : line).trimEnd();
    return trimmedRight.length > 96 ? `${trimmedRight.slice(0, 95)}…` : trimmedRight;
  });
}

/**
 * 批量为图节点附加两级辨识路径、展示序号与 2~3 行内联核心源码预览（带文件缓存与安全路径校验），
 * 用于画布卡片展示和“调用栈步骤卡片”直出源码摘要。
 */
async function attachNodePreviews(repoPath: string, nodes: GraphNodeData[]): Promise<void> {
  const realRoot = await fs.realpath(path.resolve(repoPath)).catch(() => path.resolve(repoPath));
  const fileCache = new Map<string, string[] | null>();
  let previewCount = 0;

  for (let idx = 0; idx < nodes.length; idx += 1) {
    const node = nodes[idx];
    if (node.stepIndex === undefined) {
      node.stepIndex = idx + 1;
    }
    if (!node.filePath) continue;

    // 使用两级以上辨识路径替代单一 basename
    if (node.role !== 'route') {
      node.sublabel = formatShortPath(node.filePath, node.startLine);
    }

    if (previewCount >= 18) continue;

    let lines = fileCache.get(node.filePath);
    if (lines === undefined) {
      lines = null;
      try {
        const abs = path.isAbsolute(node.filePath)
          ? path.resolve(node.filePath)
          : path.resolve(realRoot, node.filePath);
        const rel = path.relative(realRoot, abs);
        if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
          const realTarget = await fs.realpath(abs);
          const safeRel = path.relative(realRoot, realTarget);
          if (safeRel && !safeRel.startsWith('..') && !path.isAbsolute(safeRel)) {
            const st = await fs.stat(realTarget);
            if (st.isFile() && st.size <= 512 * 1024) {
              const raw = await fs.readFile(realTarget, 'utf8');
              if (!raw.includes('\u0000')) {
                lines = raw.split(/\r?\n/);
              }
            }
          }
        }
      } catch {
        lines = null;
      }
      fileCache.set(node.filePath, lines);
    }

    if (!lines || lines.length === 0) continue;

    const startIdx = node.startLine && node.startLine > 0
      ? Math.min(lines.length - 1, node.startLine - 1)
      : 0;
    const picked: string[] = [];
    for (let i = startIdx; i < lines.length && picked.length < 3; i += 1) {
      if (picked.length === 0 && !lines[i].trim()) continue;
      picked.push(lines[i]);
    }
    if (picked.length > 0) {
      node.previewLines = dedentPreviewLines(picked);
      previewCount += 1;
    }
  }
}

/** 从 Cypher 返回对象中兼容按别名或数字下标取值 */
function pickField<T = unknown>(row: Record<string, any>, key: string, index: number): T {
  if (row && key in row && row[key] !== undefined) return row[key] as T;
  return row?.[index] as T;
}

/** 递归统计目录磁盘占用字节数；遇到失效或无权限目录安全返回 0 */
async function calcDirSizeBytes(dirPath: string): Promise<number> {
  let total = 0;
  try {
    const entries = await fs.readdir(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        total += await calcDirSizeBytes(full);
      } else if (entry.isFile()) {
        const st = await fs.stat(full).catch(() => null);
        if (st) total += st.size;
      }
    }
  } catch {
    return 0;
  }
  return total;
}

/** 读取本地仓库当前 Git HEAD commit 及是否存在未提交改动 */
async function inspectGitWorkingTree(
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

/** 计算自 indexedCommit 以来新增的提交数 */
async function countCommitsSince(repoPath: string, indexedCommit: string): Promise<number> {
  if (!indexedCommit) return 0;
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['rev-list', '--count', `${indexedCommit}..HEAD`],
      { cwd: repoPath, timeout: 3000 },
    );
    const num = Number.parseInt(stdout.trim(), 10);
    return Number.isFinite(num) && num > 0 ? num : 0;
  } catch {
    return 0;
  }
}

/**
 * Code Atlas 核心引擎服务：
 * 1. 懒加载并复用 GitNexus `LocalBackend`（读图操作），在写入/删除前主动释放连接锁；
 * 2. 提供项目清单聚合（已索引仓库 + 活跃工作区 + 仅剩业务路线的历史项目）、体积与新鲜度检测；
 * 3. 管理后台 `gitnexus analyze --index-only` 扫描任务与实时进度日志；
 * 4. 执行严格路径校验的两档删除（仅清理代码索引 / 彻底删除）与失效项目清理；
 * 5. 将执行流、接口路由、符号上下文与影响面转换为画布可用的标准化 DAG 结构。
 */
export class EngineService {
  private readonly flowStore: FlowStore;
  private backend: GitNexusBackend | null = null;
  private backendInitPromise: Promise<GitNexusBackend> | null = null;
  private readonly scanJobs = new Map<string, ScanJob>();
  private readonly scanProcesses = new Map<string, ChildProcess>();

  constructor(flowStore: FlowStore) {
    this.flowStore = flowStore;
  }

  /** 获取或初始化共享的 LocalBackend 实例 */
  private async getBackend(): Promise<{ gn: LoadedGitNexus; backend: GitNexusBackend }> {
    const gn = await loadGitNexus();
    if (this.backend) {
      return { gn, backend: this.backend };
    }
    if (!this.backendInitPromise) {
      this.backendInitPromise = (async () => {
        const instance = gn.createBackend();
        await instance.init();
        this.backend = instance;
        return instance;
      })();
    }
    try {
      const backend = await this.backendInitPromise;
      return { gn, backend };
    } finally {
      this.backendInitPromise = null;
    }
  }

  /**
   * 主动释放所有 LadybugDB 连接句柄：
   * 在扫描、重扫或删除 `.gitnexus/` 目录前必须调用，防止数据库文件锁冲突。
   */
  async disposeBackend(): Promise<void> {
    if (this.backendInitPromise) {
      await this.backendInitPromise.catch(() => undefined);
    }
    const instance = this.backend;
    this.backend = null;
    if (instance) {
      await instance.dispose().catch(() => undefined);
      await instance.disconnect().catch(() => undefined);
    }
  }

  /** 规范化路径（若磁盘不存在则退回 path.resolve） */
  async canonicalizeRepoPath(repoPath: string): Promise<string> {
    try {
      const gn = await loadGitNexus();
      return gn.repoManager.canonicalizePath(repoPath);
    } catch {
      try {
        return await fs.realpath(path.resolve(repoPath));
      } catch {
        return path.resolve(repoPath);
      }
    }
  }

  /** 确认本地存在目录且不指向文件系统根，用于扫描前置检查 */
  private async assertExistingDirectory(targetPath: string): Promise<string> {
    const resolved = path.resolve(targetPath);
    const stat = await fs.stat(resolved).catch(() => null);
    if (!stat || !stat.isDirectory()) {
      throw new Error(`目标目录不存在或不是文件夹：${resolved}`);
    }
    return fs.realpath(resolved);
  }

  /** 查询当前仓库在 GitNexus 注册表中的最新 commit（用于业务路线标脏对比） */
  async getIndexedCommit(repoPath: string): Promise<string | undefined> {
    try {
      const gn = await loadGitNexus();
      const canonical = gn.repoManager.canonicalizePath(repoPath);
      const entries = await gn.repoManager.readRegistry();
      const hit = entries.find((e) => gn.repoManager.canonicalizePath(e.path) === canonical);
      return hit?.lastCommit;
    } catch {
      return undefined;
    }
  }

  /**
   * 聚合列出所有关联项目：
   * - 已索引项目（~/.gitnexus/registry.json）
   * - Antigravity 当前活跃工作区（即使尚未扫描也展示，方便一键触发扫描）
   * - 曾清理掉代码索引但仍保留业务路线的历史项目
   */
  async listProjects(activeWorkspaces: string[] = []): Promise<ProjectInfo[]> {
    const gn = await loadGitNexus();
    const [registryEntries, flowSummaries] = await Promise.all([
      gn.repoManager.readRegistry(),
      this.flowStore.listStoredRepoSummaries(),
    ]);

    const activeSet = new Set(
      await Promise.all(activeWorkspaces.map((w) => this.canonicalizeRepoPath(w))),
    );
    const flowCountMap = new Map<string, number>();
    for (const item of flowSummaries) {
      const key = gn.repoManager.canonicalizePath(item.repoPath);
      flowCountMap.set(key, (flowCountMap.get(key) ?? 0) + item.count);
    }

    const projectMap = new Map<string, ProjectInfo>();

    // 1. 装载注册表中已索引的仓库
    for (const entry of registryEntries) {
      const canonical = gn.repoManager.canonicalizePath(entry.path);
      const storagePath = entry.storagePath || gn.repoManager.getStoragePath(canonical);
      const existsOnDisk = await fs
        .stat(canonical)
        .then((s) => s.isDirectory())
        .catch(() => false);
      const hasStorage = await fs
        .stat(storagePath)
        .then((s) => s.isDirectory())
        .catch(() => false);

      let freshness: ProjectFreshness = 'fresh';
      let freshnessHint: string | undefined;
      let indexSizeBytes = 0;

      if (!existsOnDisk) {
        freshness = 'missing_dir';
        freshnessHint = '本地目录已移除或移动';
      } else if (!hasStorage) {
        freshness = 'unindexed';
        freshnessHint = '索引目录缺失，需要重新扫描';
      } else {
        indexSizeBytes = await calcDirSizeBytes(storagePath);
        const gitInfo = await inspectGitWorkingTree(canonical);
        const behind =
          entry.lastCommit && gitInfo.headCommit && entry.lastCommit !== gitInfo.headCommit
            ? await countCommitsSince(canonical, entry.lastCommit)
            : 0;
        if (behind > 0 || (entry.lastCommit && gitInfo.headCommit && entry.lastCommit !== gitInfo.headCommit)) {
          freshness = 'stale';
          freshnessHint = behind > 0 ? `落后当前 HEAD ${behind} 个提交` : '当前分支 HEAD 已切换';
        } else if (gitInfo.isDirty) {
          freshness = 'stale';
          freshnessHint = '工作区存在未提交的代码改动';
        }
      }

      projectMap.set(canonical, {
        repoPath: canonical,
        name: entry.name || path.basename(canonical) || canonical,
        existsOnDisk,
        indexed: hasStorage,
        isActiveWorkspace: activeSet.has(canonical),
        freshness,
        ...(freshnessHint ? { freshnessHint } : {}),
        storagePath,
        indexSizeBytes,
        indexedAt: entry.indexedAt,
        lastCommit: entry.lastCommit,
        ...(entry.remoteUrl ? { remoteUrl: entry.remoteUrl } : {}),
        ...(entry.stats
          ? {
              stats: {
                files: entry.stats.files ?? 0,
                nodes: entry.stats.nodes ?? 0,
                edges: entry.stats.edges ?? 0,
                communities: entry.stats.communities ?? 0,
                processes: entry.stats.processes ?? 0,
              },
            }
          : {}),
        businessFlowCount: flowCountMap.get(canonical) ?? 0,
      });
    }

    // 2. 补充尚未索引的活跃工作区
    for (const rawWorkspace of activeWorkspaces) {
      const canonical = gn.repoManager.canonicalizePath(rawWorkspace);
      if (projectMap.has(canonical)) continue;
      const existsOnDisk = await fs
        .stat(canonical)
        .then((s) => s.isDirectory())
        .catch(() => false);
      if (!existsOnDisk) continue;

      projectMap.set(canonical, {
        repoPath: canonical,
        name: path.basename(canonical) || canonical,
        existsOnDisk: true,
        indexed: false,
        isActiveWorkspace: true,
        freshness: 'unindexed',
        freshnessHint: '当前工作区尚未扫描代码索引',
        storagePath: gn.repoManager.getStoragePath(canonical),
        indexSizeBytes: 0,
        businessFlowCount: flowCountMap.get(canonical) ?? 0,
      });
    }

    // 3. 补充已删除代码索引但保留了业务路线的历史项目
    for (const item of flowSummaries) {
      const canonical = gn.repoManager.canonicalizePath(item.repoPath);
      if (projectMap.has(canonical)) continue;
      const existsOnDisk = await fs
        .stat(canonical)
        .then((s) => s.isDirectory())
        .catch(() => false);
      projectMap.set(canonical, {
        repoPath: canonical,
        name: item.repoName || path.basename(canonical) || canonical,
        existsOnDisk,
        indexed: false,
        isActiveWorkspace: activeSet.has(canonical),
        freshness: existsOnDisk ? 'unindexed' : 'missing_dir',
        freshnessHint: existsOnDisk
          ? '已清理代码索引，仅保留业务路线'
          : '原项目目录不存在，仅保留业务路线',
        storagePath: gn.repoManager.getStoragePath(canonical),
        indexSizeBytes: 0,
        businessFlowCount: flowCountMap.get(canonical) ?? item.count,
      });
    }

    // 排序：当前活跃工作区优先，其次已索引（按最近扫描时间降序），最后未索引
    return Array.from(projectMap.values()).sort((a, b) => {
      if (a.isActiveWorkspace !== b.isActiveWorkspace) return a.isActiveWorkspace ? -1 : 1;
      if (a.indexed !== b.indexed) return a.indexed ? -1 : 1;
      return (b.indexedAt || '').localeCompare(a.indexedAt || '');
    });
  }

  /** 返回所有仍在内存中追踪的扫描任务 */
  listScanJobs(): ScanJob[] {
    return Array.from(this.scanJobs.values()).sort((a, b) => b.startedAt - a.startedAt);
  }

  /** 查询单个扫描任务快照 */
  getScanJob(jobId: string): ScanJob | null {
    return this.scanJobs.get(jobId) ?? null;
  }

  /**
   * 触发后台代码索引扫描（使用 `--index-only` 保证绝不向用户仓库注入任何文档文件）。
   * 同一仓库若已有运行中的任务则直接复用返回，避免并发锁冲突。
   */
  async startScanJob(rawRepoPath: string, force = false): Promise<ScanJob> {
    const repoPath = await this.assertExistingDirectory(rawRepoPath);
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
    await this.disposeBackend();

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

    const args = [gn.cliEntryPath, 'analyze', '--index-only'];
    if (force) args.push('--force');
    if (!hasGit) args.push('--skip-git');
    args.push(canonical);

    const child = spawn(process.execPath, args, {
      cwd: canonical,
      env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.scanProcesses.set(jobId, child);

    const pushOutput = (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      const lines = text
        .split(/[\r\n]+/)
        .map((line) => line.replace(/\x1b\[[0-9;]*m/g, '').trim())
        .filter(Boolean);
      for (const line of lines) {
        job.logs.push(line);
        if (job.logs.length > MAX_SCAN_LOGS) {
          job.logs.splice(0, job.logs.length - MAX_SCAN_LOGS);
        }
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

  /** 取消正在运行的后台扫描任务 */
  cancelScanJob(jobId: string): ScanJob | null {
    const job = this.scanJobs.get(jobId);
    if (!job) return null;
    const child = this.scanProcesses.get(jobId);
    if (child && (job.status === 'running' || job.status === 'queued')) {
      job.status = 'cancelled';
      job.phase = '已手动取消扫描';
      job.finishedAt = Date.now();
      child.kill('SIGTERM');
      this.scanProcesses.delete(jobId);
    }
    return job;
  }

  /**
   * 安全执行两档删除：
   * - `index_only`: 仅删除 `<repo>/.gitnexus` 并移出全局注册表，完整保留业务路线；
   * - `all`: 同时删除代码索引与 `${PLUGIN_DATA}/flows/` 下的业务路线。
   */
  async deleteProject(
    rawRepoPath: string,
    mode: DeleteProjectMode,
  ): Promise<{ deletedIndex: boolean; deletedFlows: boolean; repoPath: string }> {
    const gn = await loadGitNexus();
    const canonical = gn.repoManager.canonicalizePath(rawRepoPath);

    // 若目标仓库正在扫描，先中止扫描任务
    for (const job of this.scanJobs.values()) {
      if (job.repoPath === canonical && job.status === 'running') {
        this.cancelScanJob(job.id);
      }
    }

    await this.disposeBackend();

    const expectedStorage = path.join(canonical, '.gitnexus');
    const registry = await gn.repoManager.readRegistry();
    const matched = registry.find(
      (entry) => gn.repoManager.canonicalizePath(entry.path) === canonical,
    );

    let deletedIndex = false;
    // 防护校验：严格核对待删目录为 `<canonical>/.gitnexus`，绝不允许删错成仓库根目录
    const candidateStorage = matched?.storagePath
      ? path.resolve(matched.storagePath)
      : expectedStorage;

    if (
      candidateStorage === expectedStorage &&
      path.basename(candidateStorage) === '.gitnexus'
    ) {
      const exists = await fs
        .stat(candidateStorage)
        .then((s) => s.isDirectory())
        .catch(() => false);
      if (exists) {
        await fs.rm(candidateStorage, { recursive: true, force: true });
        deletedIndex = true;
      }
    }

    if (matched) {
      await gn.repoManager.unregisterRepo(matched.path);
    } else {
      await gn.repoManager.unregisterRepo(canonical).catch(() => undefined);
    }

    let deletedFlows = false;
    if (mode === 'all') {
      await this.flowStore.deleteAllForRepo(canonical);
      deletedFlows = true;
    }

    return { deletedIndex, deletedFlows, repoPath: canonical };
  }

  /** 一键清理所有本地目录已失效的注册表僵尸记录（不影响已保存的业务路线） */
  async pruneMissingProjects(): Promise<{ removedPaths: string[] }> {
    const gn = await loadGitNexus();
    await this.disposeBackend();
    const registry = await gn.repoManager.readRegistry();
    const removedPaths: string[] = [];

    for (const entry of registry) {
      const canonical = gn.repoManager.canonicalizePath(entry.path);
      const existsOnDisk = await fs
        .stat(canonical)
        .then((s) => s.isDirectory())
        .catch(() => false);
      if (!existsOnDisk) {
        await gn.repoManager.unregisterRepo(entry.path);
        removedPaths.push(canonical);
      }
    }

    return { removedPaths };
  }

  /** 聚合获取并配对当前项目的前后端路由（GitNexus + Spring + Express + 前端 API）与后台暗线入口 */
  private async collectPairedRoutes(canonical: string, backend?: GitNexusBackend) {
    const [routeRes, feRoutes, proxyPrefixes, springRes, expressRes] = await Promise.all([
      backend
        ? backend.callTool('route_map', { repo: canonical }).catch(() => ({ routes: [] }))
        : Promise.resolve({ routes: [] }),
      extractFrontendApiRoutes(canonical).catch(() => []),
      detectFrontendProxyPrefixes(canonical).catch(() => []),
      extractJavaSpringEntries(canonical).catch(() => ({ routes: [], backgroundEntries: [] })),
      extractExpressEntries(canonical).catch(() => ({ routes: [], backgroundEntries: [] })),
    ]);

    const gitnexusBackendRoutes: RouteSummary[] = Array.isArray(routeRes?.routes)
      ? routeRes.routes.map((r: any) => {
          const rawRoute = String(r.route || '');
          const m = rawRoute.match(/^([A-Za-z]+)\s+(.+)$/);
          return {
            route: rawRoute,
            handler: String(r.handler || ''),
            middleware: Array.isArray(r.middleware) ? r.middleware.map(String) : [],
            consumers: Array.isArray(r.consumers) ? r.consumers : [],
            flows: Array.isArray(r.flows) ? r.flows.map(String) : [],
            routeKind: 'backend_route',
            framework: 'gitnexus',
            ...(m ? { method: m[1].toUpperCase(), normalizedPath: normalizeApiPath(m[2]) } : {}),
          };
        })
      : [];

    // 合并 Spring / Express 静态提取路由与 GitNexus route_map（静态提取带精确行号和函数名优先保留）
    const mergedBackend: RouteSummary[] = [];
    const seenBackendKeys = new Set<string>();
    const pushBackend = (item: RouteSummary) => {
      const method = (item.method || item.route.split(' ')[0] || 'GET').toUpperCase();
      const norm = item.normalizedPath || normalizeApiPath(item.route.replace(/^[A-Za-z]+\s+/, ''));
      const key = `${method} ${norm}|${item.handler}`;
      if (seenBackendKeys.has(key)) return;
      seenBackendKeys.add(key);
      mergedBackend.push({ ...item, method, normalizedPath: norm });
    };

    for (const r of springRes.routes) pushBackend(r);
    for (const r of expressRes.routes) pushBackend(r);
    for (const r of gitnexusBackendRoutes) pushBackend(r);

    const pairedResult = pairFrontendAndBackendRoutes(feRoutes, mergedBackend, proxyPrefixes);
    const backgroundEntries: BackgroundEntry[] = [
      ...springRes.backgroundEntries,
      ...expressRes.backgroundEntries,
    ];

    return {
      ...pairedResult,
      backgroundEntries,
      proxyPrefixes,
    };
  }

  /** 批量按图谱节点反查已沉淀的业务动作，实现“代码 -> 受影响业务”双向联动 */
  private async collectLinkedBusinessFlows(
    canonical: string,
    nodes: GraphNodeData[],
  ): Promise<LinkedBusinessFlowRef[]> {
    const result: LinkedBusinessFlowRef[] = [];
    const seen = new Set<string>();
    for (const node of nodes) {
      if (node.role === 'route' || (!node.filePath && !node.symbolUid)) continue;
      const refs = await this.flowStore
        .findFlowsByCodeRef(canonical, {
          symbolUid: node.symbolUid,
          symbolName: node.label,
          filePath: node.filePath,
        })
        .catch(() => []);
      for (const ref of refs) {
        const key = `${ref.flowId}::${ref.stepId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        result.push(ref);
      }
    }
    return result;
  }

  /** 获取某已索引项目的执行流、接口路由与功能模块目录 */
  async getCodeCatalog(repoPath: string): Promise<CodeCatalog> {
    const { gn, backend } = await this.getBackend();
    const canonical = gn.repoManager.canonicalizePath(repoPath);

    const [procRes, pairedData, clusterRes, entryRows] = await Promise.all([
      backend.queryProcesses(canonical, 500).catch(() => ({ processes: [] })),
      this.collectPairedRoutes(canonical, backend),
      backend.queryClusters(canonical, 100).catch(() => ({ clusters: [] })),
      backend
        .executeCypher(
          canonical,
          `
            MATCH (n)-[r:CodeRelation {type: 'STEP_IN_PROCESS'}]->(p:Process)
            WHERE r.step <= 1
            RETURN p.id AS pid, n.filePath AS filePath, r.step AS step
            LIMIT 2000
          `,
        )
        .catch(() => []),
    ]);

    // 组装每个 Process 的入口文件路径，用于识别并过滤第三方/CDN 脚本噪音
    const entryFileByProcId = new Map<string, { filePath: string; step: number }>();
    if (Array.isArray(entryRows)) {
      for (const row of entryRows) {
        const pid = String(pickField(row, 'pid', 0) || '');
        const filePath = String(pickField(row, 'filePath', 1) || '');
        const step = Number(pickField(row, 'step', 2) ?? 99);
        if (!pid || !filePath) continue;
        const prev = entryFileByProcId.get(pid);
        if (!prev || step < prev.step) {
          entryFileByProcId.set(pid, { filePath, step });
        }
      }
    }

    const processes: ProcessSummary[] = (procRes.processes || [])
      .map((p: any) => {
        const id = String(p.id || p.label || '');
        const entryFile = entryFileByProcId.get(id)?.filePath;
        const isVendor = entryFile ? isVendorOrAssetPath(entryFile) : false;
        return {
          id,
          name: String(p.label || p.heuristicLabel || p.id || ''),
          label: String(p.heuristicLabel || p.label || ''),
          ...(p.processType ? { processType: String(p.processType) } : {}),
          stepCount: Number(p.stepCount || 0),
          ...(entryFile ? { entryFile } : {}),
          isVendor,
        };
      })
      .sort((a, b) => {
        if (Boolean(a.isVendor) !== Boolean(b.isVendor)) return a.isVendor ? 1 : -1;
        return b.stepCount - a.stepCount;
      });

    // 合并后端路由（Spring / Express / GitNexus）与前端 API 定义（后端路由优先）
    const seenRoutes = new Set(pairedData.backendRoutes.map((r) => `${r.route}|${r.handler}`));
    const routes: RouteSummary[] = [...pairedData.backendRoutes];
    for (const fe of pairedData.frontendRoutes) {
      const key = `${fe.route}|${fe.handler}`;
      if (!seenRoutes.has(key)) {
        seenRoutes.add(key);
        routes.push(fe);
      }
    }

    const clusters = (clusterRes.clusters || []).map((c: any) => ({
      id: String(c.id || c.label || ''),
      name: String(c.heuristicLabel || c.label || ''),
      symbolCount: Number(c.symbolCount || 0),
      ...(typeof c.cohesion === 'number' ? { cohesion: c.cohesion } : {}),
    }));

    return { repoPath: canonical, processes, routes, clusters };
  }

  /** 查询一条执行流（Process）的完整节点链与真实调用边（优先按唯一 processId 精确匹配） */
  async getProcessGraph(
    repoPath: string,
    processName: string,
    includeTests = true,
    processId?: string,
  ): Promise<GraphPayload> {
    const { gn, backend } = await this.getBackend();
    const canonical = gn.repoManager.canonicalizePath(repoPath);

    const procRows = processId
      ? await backend.executeCypher(
          canonical,
          `
            MATCH (p:Process)
            WHERE p.id = $processId
            RETURN p.id AS id, p.label AS label, p.heuristicLabel AS heuristicLabel, p.processType AS processType, p.stepCount AS stepCount
            LIMIT 1
          `,
          { processId },
        )
      : await backend.executeCypher(
          canonical,
          `
            MATCH (p:Process)
            WHERE p.label = $processName OR p.heuristicLabel = $processName OR p.id = $processName
            RETURN p.id AS id, p.label AS label, p.heuristicLabel AS heuristicLabel, p.processType AS processType, p.stepCount AS stepCount
            LIMIT 1
          `,
          { processName },
        );

    if (!Array.isArray(procRows) || procRows.length === 0) {
      throw new Error(`未找到执行流：${processName}`);
    }

    const proc = procRows[0];
    const procId = String(pickField(proc, 'id', 0));
    const procLabel = String(
      pickField(proc, 'heuristicLabel', 2) || pickField(proc, 'label', 1) || processName,
    );

    const stepRows = await backend.executeCypher(
      canonical,
      `
        MATCH (n)-[r:CodeRelation {type: 'STEP_IN_PROCESS'}]->(p {id: $procId})
        RETURN n.id AS uid, n.name AS name, labels(n)[0] AS kind, n.filePath AS filePath, n.startLine AS startLine, n.endLine AS endLine, r.step AS step
        ORDER BY r.step
      `,
      { procId },
    );

    const rawSteps = (Array.isArray(stepRows) ? stepRows : []).map((row: any, idx: number) => {
      const uid = String(pickField(row, 'uid', 0) || `step-${idx}`);
      const name = String(pickField(row, 'name', 1) || uid);
      const kind = String(pickField(row, 'kind', 2) || 'Function');
      const filePath = String(pickField(row, 'filePath', 3) || '');
      const startLine = Number(pickField(row, 'startLine', 4) || 0) || undefined;
      const endLine = Number(pickField(row, 'endLine', 5) || 0) || undefined;
      const step = Number(pickField(row, 'step', 6) ?? idx);
      return {
        uid,
        name,
        kind,
        filePath,
        startLine,
        endLine,
        step,
        isTestFile: isTestFile(filePath),
      };
    });

    const filteredSteps = includeTests ? rawSteps : rawSteps.filter((s) => !s.isTestFile);
    const effectiveSteps = filteredSteps.length > 0 ? filteredSteps : rawSteps;

    // 同一符号可能在流程中多次出现，按 uid 去重并保留最早的拓扑层
    const uniqueByUid = new Map<string, typeof effectiveSteps[number]>();
    for (const s of effectiveSteps) {
      if (!uniqueByUid.has(s.uid)) {
        uniqueByUid.set(s.uid, s);
      }
    }
    const deduped = Array.from(uniqueByUid.values());

    // 查询这些节点内部真实的 CALLS 边，让分叉调用也能如实画出来
    const callEdgesRaw = await backend
      .executeCypher(
        canonical,
        `
          MATCH (a)-[r:CodeRelation {type: 'CALLS'}]->(b),
                (a)-[:CodeRelation {type: 'STEP_IN_PROCESS'}]->(p {id: $procId}),
                (b)-[:CodeRelation {type: 'STEP_IN_PROCESS'}]->(p {id: $procId})
          RETURN a.id AS fromId, b.id AS toId, r.confidence AS confidence
          LIMIT 200
        `,
        { procId },
      )
      .catch(() => []);

    const nodes: GraphNodeData[] = deduped.map((item, idx) => {
      let role: GraphNodeData['role'] = 'step';
      if (idx === 0) role = 'entry';
      else if (idx === deduped.length - 1) role = 'terminal';

      return {
        id: item.uid,
        label: item.name,
        sublabel: item.filePath ? path.basename(item.filePath) : undefined,
        kind: item.kind,
        role,
        layer: idx,
        filePath: item.filePath || undefined,
        startLine: item.startLine,
        endLine: item.endLine,
        symbolUid: item.uid,
        isTestFile: item.isTestFile,
        meta: { stepIndex: item.step },
      };
    });

    const nodeSet = new Set(nodes.map((n) => n.id));
    const edges: GraphEdgeData[] = [];
    const seenEdge = new Set<string>();

    // 按顺序主链先连边，确保主路径不断裂
    for (let i = 0; i < nodes.length - 1; i += 1) {
      const from = nodes[i].id;
      const to = nodes[i + 1].id;
      const key = `${from}->${to}`;
      seenEdge.add(key);
      edges.push({
        id: `e-seq-${i}`,
        from,
        to,
        label: `step ${i + 1}`,
        kind: 'normal',
      });
    }

    // 补充真实图谱中的跨步 CALLS 边
    if (Array.isArray(callEdgesRaw)) {
      callEdgesRaw.forEach((row: any, idx: number) => {
        const from = String(pickField(row, 'fromId', 0) || '');
        const to = String(pickField(row, 'toId', 1) || '');
        const confidence = Number(pickField(row, 'confidence', 2) || 0) || undefined;
        if (!from || !to || from === to || !nodeSet.has(from) || !nodeSet.has(to)) return;
        const key = `${from}->${to}`;
        if (seenEdge.has(key)) return;
        seenEdge.add(key);
        edges.push({
          id: `e-call-${idx}`,
          from,
          to,
          label: 'calls',
          kind: 'call',
          confidence,
        });
      });
    }

    await attachNodePreviews(canonical, nodes);
    const linkedBusinessFlows = await this.collectLinkedBusinessFlows(canonical, nodes);

    return {
      title: procLabel,
      subtitle: `${nodes.length} 个调用步骤 · 执行流 ${procId}`,
      sourceKind: 'process',
      sourceRef: procLabel,
      nodes,
      edges,
      summary: {
        linkedFlows: [procLabel],
        ...(linkedBusinessFlows.length > 0 ? { linkedBusinessFlows } : {}),
      },
    };
  }

  /** 构建接口路由图谱：优先输出串联前后端的跨端路由图，其次回退单端后端或前端 API 调用图 */
  async getRouteGraph(repoPath: string, routeName: string): Promise<GraphPayload> {
    const { gn, backend } = await this.getBackend();
    const canonical = gn.repoManager.canonicalizePath(repoPath);

    const pairedData = await this.collectPairedRoutes(canonical, backend);
    const beTarget =
      pairedData.backendRoutes.find((r) => r.route === routeName) ??
      pairedData.backendRoutes.find((r) => r.route.includes(routeName) || r.fnName === routeName);
    const feTarget =
      pairedData.frontendRoutes.find((r) => r.route === routeName) ??
      pairedData.frontendRoutes.find((r) => r.route.includes(routeName) || r.fnName === routeName);

    // 若命中后端路由且存在跨端配对，或点击了配对后的前端 API，则串联「页面 -> API 函数 -> 端点 -> 后端 Handler -> 下游」
    if (feTarget && feTarget.pairedBackendRoute) {
      const pairedBe =
        pairedData.backendRoutes.find(
          (b) => b.route === feTarget.pairedBackendRoute && b.handler === feTarget.pairedBackendHandler,
        ) ?? pairedData.backendRoutes.find((b) => b.route === feTarget.pairedBackendRoute);
      return this.buildFullstackRouteGraph(canonical, backend, feTarget, pairedBe);
    }

    if (beTarget && beTarget.pairedFrontendApis && beTarget.pairedFrontendApis.length > 0) {
      const firstFe = beTarget.pairedFrontendApis[0];
      const pairedFe =
        pairedData.frontendRoutes.find(
          (f) => f.route === firstFe.route && f.handler === firstFe.handler,
        ) ?? {
          route: firstFe.route,
          handler: firstFe.handler,
          middleware: [],
          consumers: [],
          flows: [],
          routeKind: 'frontend_api' as const,
          framework: 'frontend_api',
          fnName: firstFe.fnName,
          line: firstFe.line,
        };
      return this.buildFullstackRouteGraph(canonical, backend, pairedFe, beTarget);
    }

    if (beTarget && (beTarget.framework === 'spring' || beTarget.framework === 'express')) {
      return this.buildFullstackRouteGraph(canonical, backend, undefined, beTarget);
    }

    if (!beTarget && feTarget) {
      return this.buildFrontendApiRouteGraph(canonical, backend, feTarget.route);
    }

    const routeRes = await backend
      .callTool('route_map', {
        repo: canonical,
        route: routeName,
      })
      .catch(() => ({ routes: [] }));
    const backendList: RouteSummary[] = Array.isArray(routeRes?.routes) ? routeRes.routes : [];
    const target = beTarget ?? backendList.find((r) => r.route === routeName) ?? backendList[0];

    if (!target) {
      return this.buildFrontendApiRouteGraph(canonical, backend, routeName);
    }

    const nodes: GraphNodeData[] = [];
    const edges: GraphEdgeData[] = [];

    const routeNodeId = `route:${target.route}`;
    const hasConsumers = target.consumers.length > 0;
    const routeLayer = hasConsumers ? 1 : 0;

    if (hasConsumers) {
      target.consumers.slice(0, 10).forEach((consumer, idx) => {
        const cid = `consumer:${idx}:${consumer.name}`;
        nodes.push({
          id: cid,
          label: consumer.name,
          sublabel: path.basename(consumer.filePath),
          kind: 'Consumer',
          role: 'consumer',
          layer: 0,
          filePath: consumer.filePath,
          isTestFile: isTestFile(consumer.filePath),
          meta: {
            accessedKeys: consumer.accessedKeys,
            fetchCount: consumer.fetchCount,
          },
        });
        edges.push({
          id: `e-fetch-${idx}`,
          from: cid,
          to: routeNodeId,
          label: 'FETCHES',
          kind: 'fetch',
        });
      });
    }

    nodes.push({
      id: routeNodeId,
      label: target.route,
      sublabel: target.middleware.length > 0 ? target.middleware.join(' → ') : 'API Route',
      kind: 'Route',
      role: 'route',
      layer: routeLayer,
      filePath: target.handler || undefined,
      meta: { middleware: target.middleware },
    });

    const handlerLayer = routeLayer + 1;
    const handlerId = `handler:${target.handler || target.route}`;
    if (target.handler) {
      nodes.push({
        id: handlerId,
        label: path.basename(target.handler),
        sublabel: target.handler,
        kind: 'Handler',
        role: 'handler',
        layer: handlerLayer,
        filePath: target.handler,
        isTestFile: isTestFile(target.handler),
      });
      edges.push({
        id: 'e-handles-route',
        from: routeNodeId,
        to: handlerId,
        label: target.middleware.length > 0 ? target.middleware.join(', ') : 'HANDLES',
        kind: target.middleware.length > 0 ? 'middleware' : 'normal',
      });
    }

    const flowLayer = target.handler ? handlerLayer + 1 : routeLayer + 1;
    target.flows.slice(0, 8).forEach((flowName, idx) => {
      const fid = `flow:${flowName}`;
      nodes.push({
        id: fid,
        label: flowName,
        sublabel: '关联执行流（双击切入）',
        kind: 'Process',
        role: 'terminal',
        layer: flowLayer,
        meta: { processName: flowName },
      });
      edges.push({
        id: `e-flow-${idx}`,
        from: target.handler ? handlerId : routeNodeId,
        to: fid,
        label: 'ENTRY_POINT_OF',
        kind: 'call',
      });
    });

    await attachNodePreviews(canonical, nodes);
    const linkedBusinessFlows = await this.collectLinkedBusinessFlows(canonical, nodes);

    return {
      title: target.route,
      subtitle: `${target.consumers.length} 个前端调用 · ${target.flows.length} 条关联执行流`,
      sourceKind: 'route',
      sourceRef: target.route,
      nodes,
      edges,
      summary: {
        linkedFlows: target.flows,
        middleware: target.middleware,
        ...(linkedBusinessFlows.length > 0 ? { linkedBusinessFlows } : {}),
      },
    };
  }

  /**
   * 构建全栈跨端路由调用图：
   * 前端页面/组件 -> 前端 API 封装 -> HTTP 接口端点 -> 后端 Handler (Spring/Express) -> 后端下游调用/执行流。
   */
  private async buildFullstackRouteGraph(
    canonical: string,
    backend: GitNexusBackend,
    feTarget: RouteSummary | undefined,
    beTarget: RouteSummary | undefined,
  ): Promise<GraphPayload> {
    const nodes: GraphNodeData[] = [];
    const edges: GraphEdgeData[] = [];
    const seenNodeIds = new Set<string>();
    const pushNode = (node: GraphNodeData) => {
      if (seenNodeIds.has(node.id)) return;
      seenNodeIds.add(node.id);
      nodes.push(node);
    };

    // 1. 收集前端调用方与前端 API 封装符号上下文
    const [feCtx, feTextCallers, beCtx] = await Promise.all([
      feTarget?.fnName
        ? backend
            .callTool('context', {
              repo: canonical,
              name: feTarget.fnName,
              file_path: feTarget.handler,
            })
            .catch(() => null)
        : Promise.resolve(null),
      feTarget?.fnName
        ? findFrontendApiCallers(canonical, feTarget.fnName, feTarget.handler).catch(() => [])
        : Promise.resolve([]),
      beTarget?.fnName
        ? backend
            .callTool('context', {
              repo: canonical,
              name: beTarget.fnName,
              file_path: beTarget.handler,
            })
            .catch(() => null)
        : Promise.resolve(null),
    ]);

    const callerMap = new Map<
      string,
      { uid?: string; name: string; filePath: string; line?: number }
    >();
    if (feCtx?.status === 'found' && feCtx.incoming && typeof feCtx.incoming === 'object') {
      for (const arr of Object.values(feCtx.incoming as Record<string, unknown>)) {
        if (!Array.isArray(arr)) continue;
        for (const item of arr as Array<Record<string, any>>) {
          const filePath = String(item?.filePath || '');
          const name = String(item?.name || path.basename(filePath) || '');
          if (!filePath || filePath === feTarget?.handler) continue;
          const key = `${filePath}:${name}`;
          if (!callerMap.has(key)) {
            callerMap.set(key, {
              uid: item?.uid ? String(item.uid) : undefined,
              name,
              filePath,
            });
          }
        }
      }
    }
    for (const c of feTextCallers) {
      const key = `${c.filePath}:${c.name}`;
      if (!callerMap.has(key)) {
        callerMap.set(key, { name: c.name, filePath: c.filePath, line: c.line });
      }
    }
    if (beTarget?.consumers?.length) {
      for (const c of beTarget.consumers) {
        const key = `${c.filePath}:${c.name}`;
        if (!callerMap.has(key)) {
          callerMap.set(key, { name: c.name, filePath: c.filePath, line: c.line });
        }
      }
    }

    const callers = Array.from(callerMap.values()).slice(0, 10);
    let nextLayer = 0;

    const feFnId = feTarget ? `fs-fe-fn:${feTarget.handler}:${feTarget.fnName || feTarget.line || 0}` : '';
    const routeLabel = beTarget?.route || feTarget?.route || '';
    const routeNodeId = `fs-route:${routeLabel}`;

    if (callers.length > 0) {
      callers.forEach((caller, idx) => {
        const cid = caller.uid || `fs-caller:${idx}:${caller.filePath}`;
        pushNode({
          id: cid,
          label: caller.name,
          sublabel: caller.filePath,
          kind: caller.filePath.endsWith('.vue') ? 'Vue 页面/组件' : '前端调用方',
          role: 'consumer',
          layer: 0,
          filePath: caller.filePath,
          startLine: caller.line,
          symbolUid: caller.uid,
          isTestFile: isTestFile(caller.filePath),
        });
        edges.push({
          id: `e-fs-caller-${idx}`,
          from: cid,
          to: feTarget?.fnName ? feFnId : routeNodeId,
          label: 'CALLS',
          kind: 'call',
        });
      });
      nextLayer += 1;
    }

    if (feTarget?.fnName) {
      pushNode({
        id: feFnId,
        label: feTarget.fnName,
        sublabel: feTarget.handler,
        kind: 'API 函数',
        role: 'center',
        layer: nextLayer,
        filePath: feTarget.handler,
        startLine: feTarget.line,
        symbolUid: feCtx?.symbol?.uid ? String(feCtx.symbol.uid) : undefined,
      });
      edges.push({
        id: 'e-fs-req',
        from: feFnId,
        to: routeNodeId,
        label: feTarget.method || 'REQUEST',
        kind: 'fetch',
      });
      nextLayer += 1;
    }

    const isPaired = Boolean(feTarget && beTarget);
    const frameworkTag =
      beTarget?.framework === 'spring'
        ? 'Java Spring'
        : beTarget?.framework === 'express'
          ? 'Node Express'
          : beTarget?.framework || 'API Route';
    const routeSublabel = isPaired
      ? `前后端已配对 · ${frameworkTag}`
      : beTarget?.middleware?.length
        ? beTarget.middleware.join(' → ')
        : frameworkTag;

    pushNode({
      id: routeNodeId,
      label: routeLabel,
      sublabel: routeSublabel,
      kind: isPaired ? '跨端接口' : 'Route',
      role: 'route',
      layer: nextLayer,
      filePath: beTarget?.handler || feTarget?.handler,
      startLine: beTarget?.line || feTarget?.line,
    });
    nextLayer += 1;

    const linkedFlows = new Set<string>(beTarget?.flows || []);
    if (Array.isArray(feCtx?.processes)) {
      for (const p of feCtx.processes) {
        const n = String(p.name || p.id || '');
        if (n) linkedFlows.add(n);
      }
    }
    if (Array.isArray(beCtx?.processes)) {
      for (const p of beCtx.processes) {
        const n = String(p.name || p.id || '');
        if (n) linkedFlows.add(n);
      }
    }

    if (beTarget?.handler) {
      const handlerId = `fs-handler:${beTarget.handler}:${beTarget.fnName || beTarget.line || 0}`;
      const handlerSymbolUid = beCtx?.symbol?.uid ? String(beCtx.symbol.uid) : undefined;
      pushNode({
        id: handlerId,
        label: beTarget.fnName || path.basename(beTarget.handler),
        sublabel: beTarget.handler,
        kind: frameworkTag === 'API Route' ? 'Handler' : `${frameworkTag} Handler`,
        role: 'handler',
        layer: nextLayer,
        filePath: beTarget.handler,
        startLine: beTarget.line,
        symbolUid: handlerSymbolUid,
        isTestFile: isTestFile(beTarget.handler),
      });
      edges.push({
        id: 'e-fs-handle',
        from: routeNodeId,
        to: handlerId,
        label: beTarget.middleware.length > 0 ? beTarget.middleware.join(', ') : 'HANDLES',
        kind: beTarget.middleware.length > 0 ? 'middleware' : 'normal',
      });
      nextLayer += 1;

      // 从 GitNexus context 补充后端 Handler 直连的下游调用（Service/Repository）
      let addedDownstream = false;
      if (beCtx?.status === 'found' && beCtx.outgoing && typeof beCtx.outgoing === 'object') {
        const outItems: Array<{ relType: string; item: Record<string, any> }> = [];
        for (const [relType, arr] of Object.entries(beCtx.outgoing as Record<string, unknown>)) {
          if (!Array.isArray(arr)) continue;
          for (const item of arr as Array<Record<string, any>>) {
            if (!includeTestInRoute(String(item?.filePath || ''))) continue;
            outItems.push({ relType, item });
          }
        }
        outItems.slice(0, 6).forEach(({ relType, item }, idx) => {
          const uid = String(item?.uid || item?.id || `fs-out:${idx}:${item?.name}`);
          pushNode({
            id: uid,
            label: String(item?.name || uid),
            sublabel: item?.filePath ? String(item.filePath) : undefined,
            kind: String(item?.kind || '下游调用'),
            role: 'callee',
            layer: nextLayer,
            filePath: item?.filePath ? String(item.filePath) : undefined,
            symbolUid: item?.uid ? String(item.uid) : undefined,
          });
          edges.push({
            id: `e-fs-out-${idx}`,
            from: handlerId,
            to: uid,
            label: relType,
            kind: relType === 'CALLS' ? 'call' : 'normal',
          });
          addedDownstream = true;
        });
      }

      const flowLayer = addedDownstream ? nextLayer + 1 : nextLayer;
      Array.from(linkedFlows)
        .slice(0, 6)
        .forEach((flowName, idx) => {
          const fid = `fs-flow:${flowName}`;
          pushNode({
            id: fid,
            label: flowName,
            sublabel: '关联执行流（双击切入）',
            kind: 'Process',
            role: 'terminal',
            layer: flowLayer,
            meta: { processName: flowName },
          });
          edges.push({
            id: `e-fs-flow-${idx}`,
            from: handlerId,
            to: fid,
            label: 'FLOW',
            kind: 'normal',
          });
        });
    }

    await attachNodePreviews(canonical, nodes);
    const linkedBusinessFlows = await this.collectLinkedBusinessFlows(canonical, nodes);
    const linkedFlowsList = Array.from(linkedFlows);

    return {
      title: routeLabel,
      subtitle: isPaired
        ? `全栈跨端链路（${feTarget?.route} ↔ ${beTarget?.route}）· ${callers.length} 个前端调用方`
        : `${frameworkTag} · ${beTarget?.fnName || beTarget?.handler || ''}`,
      sourceKind: 'route',
      sourceRef: routeLabel,
      nodes,
      edges,
      summary: {
        linkedFlows: linkedFlowsList,
        middleware: beTarget?.middleware || [],
        ...(linkedBusinessFlows.length > 0 ? { linkedBusinessFlows } : {}),
      },
    };
  }

  /** 为纯前端 API 定义构建「调用页面/组件 -> API 封装函数 -> 接口端点 -> 关联执行流」图谱 */
  private async buildFrontendApiRouteGraph(
    canonical: string,
    backend: GitNexusBackend,
    routeName: string,
  ): Promise<GraphPayload> {
    const feRoutes = await extractFrontendApiRoutes(canonical);
    const target =
      feRoutes.find((r) => r.route === routeName) ??
      feRoutes.find((r) => r.route.includes(routeName) || r.fnName === routeName);
    if (!target) {
      throw new Error(`未找到匹配路由或前端 API：${routeName}`);
    }

    // 同时通过 GitNexus 图谱上下文与 Vue/前端源码引用查找调用方与关联执行流
    const [ctxRes, textCallers] = await Promise.all([
      target.fnName
        ? backend
            .callTool('context', {
              repo: canonical,
              name: target.fnName,
              file_path: target.handler,
            })
            .catch(() => null)
        : Promise.resolve(null),
      target.fnName
        ? findFrontendApiCallers(canonical, target.fnName, target.handler).catch(() => [])
        : Promise.resolve([]),
    ]);

    const callerMap = new Map<
      string,
      { uid?: string; name: string; filePath: string; line?: number }
    >();

    if (ctxRes?.status === 'found' && ctxRes.incoming && typeof ctxRes.incoming === 'object') {
      for (const arr of Object.values(ctxRes.incoming as Record<string, unknown>)) {
        if (!Array.isArray(arr)) continue;
        for (const item of arr as Array<Record<string, any>>) {
          const filePath = String(item?.filePath || '');
          const name = String(item?.name || path.basename(filePath) || '');
          if (!filePath || filePath === target.handler) continue;
          const key = `${filePath}:${name}`;
          if (!callerMap.has(key)) {
            callerMap.set(key, {
              uid: item?.uid ? String(item.uid) : undefined,
              name,
              filePath,
            });
          }
        }
      }
    }

    for (const c of textCallers) {
      const key = `${c.filePath}:${c.name}`;
      if (!callerMap.has(key)) {
        callerMap.set(key, { name: c.name, filePath: c.filePath, line: c.line });
      }
    }

    const callers = Array.from(callerMap.values()).slice(0, 12);
    const linkedFlows: string[] = Array.isArray(ctxRes?.processes)
      ? ctxRes.processes.map((p: any) => String(p.name || p.id)).filter(Boolean)
      : [];

    const nodes: GraphNodeData[] = [];
    const edges: GraphEdgeData[] = [];

    const hasCallers = callers.length > 0;
    const fnLayer = hasCallers ? 1 : 0;
    const fnNodeId = `fe-fn:${target.handler}:${target.fnName || target.line || 0}`;
    const routeLayer = target.fnName ? fnLayer + 1 : fnLayer;
    const routeNodeId = `fe-route:${target.route}`;

    if (hasCallers) {
      callers.forEach((caller, idx) => {
        const cid = caller.uid || `fe-caller:${idx}:${caller.filePath}`;
        nodes.push({
          id: cid,
          label: caller.name,
          sublabel: caller.filePath,
          kind: caller.filePath.endsWith('.vue') ? 'Vue 页面/组件' : '前端调用方',
          role: 'consumer',
          layer: 0,
          filePath: caller.filePath,
          startLine: caller.line,
          symbolUid: caller.uid,
          isTestFile: isTestFile(caller.filePath),
        });
        edges.push({
          id: `e-fe-call-${idx}`,
          from: cid,
          to: target.fnName ? fnNodeId : routeNodeId,
          label: 'CALLS',
          kind: 'call',
        });
      });
    }

    if (target.fnName) {
      nodes.push({
        id: fnNodeId,
        label: target.fnName,
        sublabel: target.handler,
        kind: 'API 函数',
        role: 'center',
        layer: fnLayer,
        filePath: target.handler,
        startLine: target.line,
        symbolUid: ctxRes?.symbol?.uid ? String(ctxRes.symbol.uid) : undefined,
      });
      edges.push({
        id: 'e-fe-req',
        from: fnNodeId,
        to: routeNodeId,
        label: target.method || 'REQUEST',
        kind: 'fetch',
      });
    }

    nodes.push({
      id: routeNodeId,
      label: target.route,
      sublabel: `${target.handler}${target.line ? `:${target.line}` : ''}`,
      kind: '前端 API',
      role: 'route',
      layer: routeLayer,
      filePath: target.handler,
      startLine: target.line,
    });

    linkedFlows.slice(0, 6).forEach((flowName, idx) => {
      const fid = `fe-flow:${flowName}`;
      nodes.push({
        id: fid,
        label: flowName,
        sublabel: '关联执行流（双击切入）',
        kind: 'Process',
        role: 'terminal',
        layer: routeLayer + 1,
        meta: { processName: flowName },
      });
      edges.push({
        id: `e-fe-flow-${idx}`,
        from: routeNodeId,
        to: fid,
        label: 'FLOW',
        kind: 'normal',
      });
    });

    await attachNodePreviews(canonical, nodes);
    const linkedBusinessFlows = await this.collectLinkedBusinessFlows(canonical, nodes);

    return {
      title: target.route,
      subtitle: `前端 API${target.fnName ? ` · ${target.fnName}()` : ''} · ${callers.length} 个页面/调用方`,
      sourceKind: 'route',
      sourceRef: target.route,
      nodes,
      edges,
      summary: {
        linkedFlows,
        ...(linkedBusinessFlows.length > 0 ? { linkedBusinessFlows } : {}),
      },
    };
  }

  /** 在图谱中按名称或文件路径搜索符号（Function / Method / Class / Interface / Route） */
  async searchSymbols(
    repoPath: string,
    query: string,
    includeTests = true,
  ): Promise<SymbolHit[]> {
    const trimmed = query.trim();
    if (!trimmed) return [];

    const { gn, backend } = await this.getBackend();
    const canonical = gn.repoManager.canonicalizePath(repoPath);

    const rows = await backend.executeCypher(
      canonical,
      `
        MATCH (n)
        WHERE (n.id STARTS WITH 'Function:' OR n.id STARTS WITH 'Method:' OR n.id STARTS WITH 'Class:' OR n.id STARTS WITH 'Interface:' OR n.id STARTS WITH 'Route:')
          AND (n.name CONTAINS $q OR n.filePath CONTAINS $q)
        RETURN n.id AS uid, n.name AS name, labels(n)[0] AS kind, n.filePath AS filePath, n.startLine AS startLine, n.endLine AS endLine
        LIMIT 80
      `,
      { q: trimmed },
    );

    if (!Array.isArray(rows)) {
      if (rows && typeof rows === 'object' && 'error' in rows) {
        throw new Error(String((rows as { error: unknown }).error));
      }
      return [];
    }

    const hits: SymbolHit[] = [];
    for (const row of rows) {
      const uid = String(pickField(row, 'uid', 0) || '');
      const filePath = String(pickField(row, 'filePath', 3) || '');
      const rawKind = String(pickField(row, 'kind', 2) || '');
      const kind = rawKind || (uid.includes(':') ? uid.split(':')[0] : 'Symbol');
      const testFlag = isTestFile(filePath);
      const vendorFlag = isVendorOrAssetPath(filePath);
      if (!includeTests && testFlag) continue;
      hits.push({
        uid,
        name: String(pickField(row, 'name', 1) || ''),
        kind,
        filePath,
        startLine: Number(pickField(row, 'startLine', 4) || 0) || undefined,
        endLine: Number(pickField(row, 'endLine', 5) || 0) || undefined,
        isTestFile: testFlag,
        isVendor: vendorFlag,
      });
    }
    return hits
      .sort((a, b) => Number(Boolean(a.isVendor)) - Number(Boolean(b.isVendor)))
      .slice(0, 40);
  }

  /**
   * 以某个符号为中心生成「上游 Callers -> 中心符号 -> 下游 Callees」局部调用图，
   * 并附带上游影响面（Impact）风险评估与关联执行流清单。
   */
  async getSymbolGraph(
    repoPath: string,
    target: { uid?: string; name?: string; filePath?: string },
    options?: { includeTests?: boolean; maxDepth?: number },
  ): Promise<GraphPayload> {
    const { gn, backend } = await this.getBackend();
    const canonical = gn.repoManager.canonicalizePath(repoPath);
    const includeTests = options?.includeTests ?? false;
    const maxDepth = Math.max(1, Math.min(4, options?.maxDepth ?? 2));

    const ctx = await backend.callTool('context', {
      repo: canonical,
      ...(target.uid ? { uid: target.uid } : {}),
      ...(target.name ? { name: target.name } : {}),
      ...(target.filePath ? { file_path: target.filePath } : {}),
    });

    if (ctx?.error) {
      throw new Error(String(ctx.error));
    }

    if (ctx?.status === 'ambiguous' && Array.isArray(ctx.candidates)) {
      return {
        title: target.name || '符号消歧',
        subtitle: `存在 ${ctx.candidates.length} 个同名符号，请选择具体定义`,
        sourceKind: 'symbol',
        sourceRef: target.name || '',
        nodes: [],
        edges: [],
        summary: {
          ambiguousCandidates: ctx.candidates.map((c: any) => ({
            uid: String(c.uid || ''),
            name: String(c.name || ''),
            kind: String(c.kind || ''),
            filePath: String(c.filePath || ''),
            startLine: Number(c.line || 0) || undefined,
            isTestFile: isTestFile(String(c.filePath || '')),
          })),
        },
      };
    }

    const sym = ctx?.symbol;
    if (!sym) {
      throw new Error(`未查询到符号上下文：${target.name || target.uid}`);
    }

    const impactRes = await backend
      .callTool('impact', {
        repo: canonical,
        target: sym.name,
        target_uid: sym.uid,
        direction: 'upstream',
        maxDepth,
        includeTests,
      })
      .catch(() => null);

    const nodes: GraphNodeData[] = [];
    const edges: GraphEdgeData[] = [];
    const seenNode = new Set<string>();

    const centerId = String(sym.uid);
    seenNode.add(centerId);

    const pushNode = (node: GraphNodeData) => {
      if (seenNode.has(node.id)) return;
      seenNode.add(node.id);
      nodes.push(node);
    };

    // 解析 context.incoming / outgoing（可能是按关系分类的对象，也可能是数组）
    const flattenRefs = (bag: unknown): Array<{ relType: string; item: any }> => {
      const list: Array<{ relType: string; item: any }> = [];
      if (Array.isArray(bag)) {
        for (const item of bag) {
          list.push({ relType: String(item?.relType || 'CALLS'), item });
        }
      } else if (bag && typeof bag === 'object') {
        for (const [relType, arr] of Object.entries(bag as Record<string, unknown>)) {
          if (!Array.isArray(arr)) continue;
          for (const item of arr) {
            list.push({ relType, item });
          }
        }
      }
      return list;
    };

    const incoming = flattenRefs(ctx.incoming).filter(
      ({ item }) => includeTests || !isTestFile(String(item?.filePath || '')),
    );
    const outgoing = flattenRefs(ctx.outgoing).filter(
      ({ item }) => includeTests || !isTestFile(String(item?.filePath || '')),
    );

    const hasIncoming = incoming.length > 0;
    const centerLayer = hasIncoming ? 1 : 0;

    incoming.slice(0, 14).forEach(({ relType, item }, idx) => {
      const uid = String(item?.uid || item?.id || `in:${idx}:${item?.name}`);
      pushNode({
        id: uid,
        label: String(item?.name || uid),
        sublabel: item?.filePath ? path.basename(String(item.filePath)) : undefined,
        kind: String(item?.kind || 'Caller'),
        role: 'caller',
        layer: 0,
        filePath: item?.filePath ? String(item.filePath) : undefined,
        symbolUid: item?.uid ? String(item.uid) : undefined,
        isTestFile: isTestFile(String(item?.filePath || '')),
      });
      edges.push({
        id: `e-in-${idx}`,
        from: uid,
        to: centerId,
        label: relType,
        kind: relType === 'CALLS' ? 'call' : 'normal',
      });
    });

    nodes.push({
      id: centerId,
      label: String(sym.name),
      sublabel: sym.filePath ? path.basename(String(sym.filePath)) : undefined,
      kind: String(sym.kind || 'Symbol'),
      role: 'center',
      layer: centerLayer,
      filePath: sym.filePath ? String(sym.filePath) : undefined,
      startLine: Number(sym.startLine || 0) || undefined,
      endLine: Number(sym.endLine || 0) || undefined,
      symbolUid: centerId,
      isTestFile: isTestFile(String(sym.filePath || '')),
    });

    outgoing.slice(0, 14).forEach(({ relType, item }, idx) => {
      const uid = String(item?.uid || item?.id || `out:${idx}:${item?.name}`);
      pushNode({
        id: uid,
        label: String(item?.name || uid),
        sublabel: item?.filePath ? path.basename(String(item.filePath)) : undefined,
        kind: String(item?.kind || 'Callee'),
        role: 'callee',
        layer: centerLayer + 1,
        filePath: item?.filePath ? String(item.filePath) : undefined,
        symbolUid: item?.uid ? String(item.uid) : undefined,
        isTestFile: isTestFile(String(item?.filePath || '')),
      });
      edges.push({
        id: `e-out-${idx}`,
        from: centerId,
        to: uid,
        label: relType,
        kind: relType === 'CALLS' ? 'call' : 'normal',
      });
    });

    const linkedFlows: string[] = Array.isArray(ctx.processes)
      ? ctx.processes.map((p: any) => String(p.name || p.id)).filter(Boolean)
      : [];

    await attachNodePreviews(canonical, nodes);
    const linkedBusinessFlows = await this.flowStore
      .findFlowsByCodeRef(canonical, {
        symbolUid: String(sym.uid || ''),
        symbolName: String(sym.name || ''),
        filePath: sym.filePath ? String(sym.filePath) : undefined,
      })
      .catch(() => []);

    return {
      title: String(sym.name),
      subtitle: `${sym.kind || 'Symbol'} · ${sym.filePath || ''}${sym.startLine ? `:${sym.startLine}` : ''}`,
      sourceKind: 'symbol',
      sourceRef: String(sym.uid || sym.name),
      nodes,
      edges,
      summary: {
        risk: impactRes?.risk ? String(impactRes.risk) : undefined,
        impactedCount:
          typeof impactRes?.impactedCount === 'number' ? impactRes.impactedCount : undefined,
        linkedFlows,
        ...(linkedBusinessFlows.length > 0 ? { linkedBusinessFlows } : {}),
      },
    };
  }

  /**
   * 采集整个项目的前后端全栈侦察快照（即使尚未运行 GitNexus 扫描也能返回模块、接口配对与后台暗线）：
   * 专门供 AI 协助新接手研发快速回答“项目干嘛的、前后端怎么连的、有哪些定时/异步暗线”。
   */
  async getProjectOverviewSnapshot(repoPath: string): Promise<ProjectOverviewSnapshot> {
    const canonical = await this.canonicalizeRepoPath(repoPath);
    const hasIndex = await fs
      .stat(path.join(canonical, '.gitnexus'))
      .then((s) => s.isDirectory())
      .catch(() => false);

    let backend: GitNexusBackend | undefined;
    if (hasIndex) {
      try {
        backend = (await this.getBackend()).backend;
      } catch {
        backend = undefined;
      }
    }

    const currentCommit = hasIndex ? await this.getIndexedCommit(canonical) : undefined;
    const [savedOverview, existingFlows, subprojects, pairedData] = await Promise.all([
      this.flowStore.getOverview(canonical),
      this.flowStore.listFlows(canonical, currentCommit),
      detectSubprojects(canonical).catch(() => []),
      this.collectPairedRoutes(canonical, backend),
    ]);

    // 为前 40 条已配对和纯前端 API 补全页面调用方定位（避免扫描耗时过长）
    const enrichFeCallers = async (items: typeof pairedData.paired) => {
      const sliced = items.slice(0, 80);
      await Promise.all(
        sliced.slice(0, 40).map(async (item) => {
          if (!item.frontend?.fnName) return;
          const callers = await findFrontendApiCallers(
            canonical,
            item.frontend.fnName,
            item.frontend.filePath,
          ).catch(() => []);
          item.frontend.callers = callers.slice(0, 3);
        }),
      );
      return sliced;
    };

    const [pairedRoutes, frontendOnlyRoutes] = await Promise.all([
      enrichFeCallers(pairedData.paired),
      enrichFeCallers(pairedData.frontendOnly),
    ]);

    return {
      repoPath: canonical,
      repoName: path.basename(canonical) || canonical,
      indexed: hasIndex,
      ...(savedOverview ? { savedOverview } : {}),
      subprojects,
      pairedRoutes,
      frontendOnlyRoutes,
      backendOnlyRoutes: pairedData.backendOnly.slice(0, 80),
      backgroundEntries: pairedData.backgroundEntries.slice(0, 80),
      existingFlows: existingFlows.map((f) => ({
        id: f.id,
        title: f.title,
        domainPath: f.domainPath && f.domainPath.length > 0 ? f.domainPath : ['未分组业务'],
        ...(f.triggerKind ? { triggerKind: f.triggerKind } : {}),
        ...(f.actor ? { actor: f.actor } : {}),
        stepCount: f.steps.length,
        ...(f.stale ? { stale: true } : {}),
      })),
    };
  }
}

/** 路由图构建时过滤测试文件的辅助函数 */
function includeTestInRoute(filePath: string): boolean {
  return !isTestFile(filePath);
}
