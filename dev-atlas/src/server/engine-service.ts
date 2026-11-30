import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  BackgroundEntry,
  BusinessFlow,
  CodeCatalog,
  CrossEndRoutePair,
  DeleteProjectMode,
  FrontendPageGroup,
  GraphEdgeData,
  GraphNodeData,
  GraphPayload,
  LinkedBusinessFlowRef,
  OverviewInventoryStats,
  OverviewModuleBucket,
  ProcessSummary,
  ProjectFreshness,
  ProjectInfo,
  ProjectOverviewSnapshot,
  RouteSummary,
  ScanJob,
  SymbolGraphViewMode,
  SymbolImpact,
  SymbolHit,
  WorkspaceGroup,
} from '../shared/protocol.js';
import { isOutlineFlow, type FlowStore } from './flow-store.js';
import {
  detectFrontendProxyPrefixes,
  discoverFrontendPages,
  discoverFrontendRoots,
  extractFrontendApiRoutes,
  findFrontendApiCallers,
  locateFrontendCaller,
} from './frontend-routes.js';
import {
  detectBackendContextPrefixes,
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
import type { StateStore } from './state-store.js';
import {
  buildGroupRef,
  buildMemberScopedId,
  isGroupRef,
  joinMemberRelPath,
  parseMemberScopedId,
  type ResolvedGroupMember,
  resolveGroupMembers,
  resolveMemberAbsFile,
  splitGroupRelPath,
} from './workspace-resolver.js';

const execFileAsync = promisify(execFile);

const MAX_SCAN_LOGS = 60;
/** 单次目录查询返回的最大执行流条数（配合前端懒渲染避免卡顿） */
const MAX_CATALOG_PROCESSES = 5000;
/** 入口文件反查上限（按每条执行流最多命中 step 0/1 两条边预留充足余量） */
const MAX_CATALOG_ENTRY_ROWS = 15000;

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
 * 兼容单仓根目录与组合项目成员映射。
 */
async function attachNodePreviews(
  repoPath: string,
  nodes: GraphNodeData[],
  members?: ResolvedGroupMember[],
  frontendApiName?: string,
): Promise<void> {
  const realRoot = members
    ? ''
    : await fs.realpath(path.resolve(repoPath)).catch(() => path.resolve(repoPath));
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
        let safeTarget = '';
        if (members) {
          const matched = await resolveMemberAbsFile(members, node.filePath);
          if (matched) safeTarget = matched.absPath;
        } else {
          const abs = path.isAbsolute(node.filePath)
            ? path.resolve(node.filePath)
            : path.resolve(realRoot, node.filePath);
          const rel = path.relative(realRoot, abs);
          if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
            const realTarget = await fs.realpath(abs);
            const safeRel = path.relative(realRoot, realTarget);
            if (safeRel && !safeRel.startsWith('..') && !path.isAbsolute(safeRel)) {
              safeTarget = realTarget;
            }
          }
        }
        if (safeTarget) {
          const st = await fs.stat(safeTarget);
          if (st.isFile() && st.size <= 512 * 1024) {
            const raw = await fs.readFile(safeTarget, 'utf8');
            if (!raw.includes('\u0000')) {
              lines = raw.split(/\r?\n/);
            }
          }
        }
      } catch {
        lines = null;
      }
      fileCache.set(node.filePath, lines);
    }

    if (!lines || lines.length === 0) continue;

    // GitNexus 的 incoming 只有调用方身份，需从已安全读取的源码中补上方法和调用点坐标。
    if (frontendApiName && node.role === 'consumer' && node.symbolUid && !node.startLine) {
      const location = locateFrontendCaller(lines.join('\n'), node.filePath, node.label, frontendApiName);
      if (location) {
        Object.assign(node, location);
        node.sublabel = formatShortPath(node.filePath, node.startLine);
      }
    }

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
/** 合法 HTTP/协议方法校验正则，防止把无动词的 URL 路径误解析为方法名 */
const HTTP_METHOD_RE = /^(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS|ALL|ANY)$/i;

/** 将补充来源路由的中间件、关联执行流与消费方合并到主路由条目中并去重 */
function mergeRouteMetadata(target: RouteSummary, incoming: RouteSummary): void {
  if (incoming.middleware.length > 0) {
    target.middleware = Array.from(new Set([...target.middleware, ...incoming.middleware]));
  }
  if (incoming.flows.length > 0) {
    target.flows = Array.from(new Set([...target.flows, ...incoming.flows]));
  }
  if (incoming.consumers.length > 0) {
    const seen = new Set(target.consumers.map((c) => `${c.name}|${c.filePath}`));
    for (const consumer of incoming.consumers) {
      const key = `${consumer.name}|${consumer.filePath}`;
      if (seen.has(key)) continue;
      seen.add(key);
      target.consumers.push(consumer);
    }
  }
}

// 完整目录与左栏共用相同的路由顺序和去重规则，优先展示后端定义。
function mergeCatalogRoutes(pairedData: { backendRoutes: RouteSummary[]; frontendRoutes: RouteSummary[] }): RouteSummary[] {
  const seenRoutes = new Set(pairedData.backendRoutes.map((r) => `${r.route}|${r.handler}`));
  const routes: RouteSummary[] = [...pairedData.backendRoutes];
  for (const fe of pairedData.frontendRoutes) {
    const key = `${fe.route}|${fe.handler}`;
    if (!seenRoutes.has(key)) {
      seenRoutes.add(key);
      routes.push(fe);
    }
  }
  return routes;
}

export class EngineService {
  private readonly flowStore: FlowStore;
  private readonly stateStore?: StateStore;
  private backend: GitNexusBackend | null = null;
  private backendInitPromise: Promise<GitNexusBackend> | null = null;
  private readonly scanJobs = new Map<string, ScanJob>();
  private readonly scanProcesses = new Map<string, ChildProcess>();

  constructor(flowStore: FlowStore, stateStore?: StateStore) {
    this.flowStore = flowStore;
    this.stateStore = stateStore;
  }

  /** 若传入组合项目标识 group:<id>，解析其配置与成员目录信息 */
  private async resolveGroupContext(
    repoPath: string,
  ): Promise<{ groupRef: string; group: WorkspaceGroup; members: ResolvedGroupMember[] } | null> {
    if (!isGroupRef(repoPath) || !this.stateStore) return null;
    const group = await this.stateStore.getGroup(repoPath);
    if (!group) {
      throw new Error(`未找到组合项目：${repoPath}`);
    }
    const members = await resolveGroupMembers(group);
    return { groupRef: buildGroupRef(group.id), group, members };
  }

  /** 按组合项目内某成员别名，将路径与节点/边 ID 统一加上前缀 */
  private async scopeGraphForMember(
    groupRef: string,
    members: ResolvedGroupMember[],
    alias: string,
    graph: GraphPayload,
  ): Promise<GraphPayload> {
    const idMap = new Map<string, string>();
    const mapId = (rawId: string): string => {
      if (!rawId) return rawId;
      let mapped = idMap.get(rawId);
      if (!mapped) {
        mapped = buildMemberScopedId(alias, rawId);
        idMap.set(rawId, mapped);
      }
      return mapped;
    };

    const nodes: GraphNodeData[] = graph.nodes.map((node) => {
      const nextId = mapId(node.id);
      const nextUid = node.symbolUid ? buildMemberScopedId(alias, node.symbolUid) : undefined;
      const nextFilePath = node.filePath ? joinMemberRelPath(alias, node.filePath) : undefined;
      return {
        ...node,
        id: nextId,
        ...(nextUid ? { symbolUid: nextUid } : {}),
        ...(nextFilePath ? { filePath: nextFilePath } : {}),
        ...(node.role !== 'route' && nextFilePath
          ? { sublabel: formatShortPath(nextFilePath, node.startLine) }
          : {}),
      };
    });

    const edges: GraphEdgeData[] = graph.edges.map((edge) => ({
      ...edge,
      from: mapId(edge.from),
      to: mapId(edge.to),
    }));

    const ambiguousCandidates = graph.summary?.ambiguousCandidates?.map((cand) => ({
      ...cand,
      uid: buildMemberScopedId(alias, cand.uid),
      filePath: cand.filePath ? joinMemberRelPath(alias, cand.filePath) : '',
    }));

    // 成员图已经带有源码预览，上面仅替换了文件与节点的展示路径。
    const linkedBusinessFlows = await this.collectLinkedBusinessFlows(groupRef, nodes);
    const nextRef =
      graph.sourceKind === 'symbol' &&
      (/^(?:Function|Method|Class|Interface|Route):/.test(graph.sourceRef) ||
        graph.sourceRef.includes(':'))
        ? buildMemberScopedId(alias, graph.sourceRef)
        : graph.sourceRef;

    return {
      ...graph,
      sourceRef: nextRef,
      nodes,
      edges,
      summary: {
        ...graph.summary,
        ...(ambiguousCandidates ? { ambiguousCandidates } : {}),
        ...(linkedBusinessFlows.length > 0 ? { linkedBusinessFlows } : {}),
      },
    };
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

  /** 规范化路径（组合虚拟标识原样返回，普通目录退回 path.resolve） */
  async canonicalizeRepoPath(repoPath: string): Promise<string> {
    if (isGroupRef(repoPath)) {
      return repoPath.trim();
    }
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

  /** 查询当前仓库在 GitNexus 注册表中的最新 commit（组合项目聚合各成员 commit 摘要） */
  async getIndexedCommit(repoPath: string): Promise<string | undefined> {
    try {
      const gn = await loadGitNexus();
      const entries = await gn.repoManager.readRegistry();
      if (isGroupRef(repoPath)) {
        const ctx = await this.resolveGroupContext(repoPath).catch(() => null);
        if (!ctx) return undefined;
        const commits: string[] = [];
        for (const m of ctx.members) {
          if (!m.exists) continue;
          const mc = gn.repoManager.canonicalizePath(m.realPath);
          const hit = entries.find((e) => gn.repoManager.canonicalizePath(e.path) === mc);
          if (hit?.lastCommit) commits.push(`${m.alias}:${hit.lastCommit}`);
        }
        return commits.length > 0 ? commits.join(',') : undefined;
      }
      const canonical = gn.repoManager.canonicalizePath(repoPath);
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
    const journeyCountMap = new Map<string, number>();
    for (const item of flowSummaries) {
      const key = gn.repoManager.canonicalizePath(item.repoPath);
      flowCountMap.set(key, (flowCountMap.get(key) ?? 0) + item.count);
      journeyCountMap.set(key, (journeyCountMap.get(key) ?? 0) + item.journeyCount);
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
        businessJourneyCount: journeyCountMap.get(canonical) ?? 0,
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
        businessJourneyCount: journeyCountMap.get(canonical) ?? 0,
      });
    }

    // 3. 补充已删除代码索引但保留了功能/业务路线的历史项目
    for (const item of flowSummaries) {
      if (isGroupRef(item.repoPath)) continue;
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
          ? '已清理代码索引，仅保留功能/业务路线'
          : '原项目目录不存在，仅保留功能/业务路线',
        storagePath: gn.repoManager.getStoragePath(canonical),
        indexSizeBytes: 0,
        businessFlowCount: flowCountMap.get(canonical) ?? item.count,
        businessJourneyCount: journeyCountMap.get(canonical) ?? item.journeyCount,
      });
    }

    // 4. 聚合已保存的多文件夹组合项目（不单独占用 .gitnexus，复用各成员独立索引）
    const groupItems: ProjectInfo[] = [];
    const groups = this.stateStore ? await this.stateStore.listGroups() : [];
    for (const group of groups) {
      const groupRef = buildGroupRef(group.id);
      const resolvedMembers = await resolveGroupMembers(group);
      let existsCount = 0;
      let indexedCount = 0;
      let staleCount = 0;
      let missingCount = 0;
      let totalSize = 0;
      let latestIndexedAt = '';
      const aggStats = { files: 0, nodes: 0, edges: 0, communities: 0, processes: 0 };

      for (const member of resolvedMembers) {
        if (!member.exists) {
          missingCount += 1;
          continue;
        }
        existsCount += 1;
        const memberCanonical = gn.repoManager.canonicalizePath(member.realPath);
        const memberInfo = projectMap.get(memberCanonical);
        if (memberInfo) {
          if (memberInfo.indexed) indexedCount += 1;
          if (memberInfo.freshness === 'stale') staleCount += 1;
          totalSize += memberInfo.indexSizeBytes;
          if (memberInfo.indexedAt && memberInfo.indexedAt > latestIndexedAt) {
            latestIndexedAt = memberInfo.indexedAt;
          }
          if (memberInfo.stats) {
            aggStats.files += memberInfo.stats.files;
            aggStats.nodes += memberInfo.stats.nodes;
            aggStats.edges += memberInfo.stats.edges;
            aggStats.communities += memberInfo.stats.communities;
            aggStats.processes += memberInfo.stats.processes;
          }
        }
      }

      const memberCount = resolvedMembers.length;
      const allIndexed = memberCount > 0 && indexedCount === memberCount;
      let freshness: ProjectFreshness = 'unindexed';
      let freshnessHint = '点击扫描按钮为未索引成员建立代码图谱';

      if (existsCount === 0) {
        freshness = 'missing_dir';
        freshnessHint = '组合内的本地目录均不存在';
      } else if (missingCount > 0) {
        freshness = indexedCount > 0 ? 'stale' : 'missing_dir';
        freshnessHint = `有 ${missingCount} 个成员目录失效（已索引 ${indexedCount}/${memberCount}）`;
      } else if (!allIndexed) {
        freshness = 'unindexed';
        freshnessHint = `已索引 ${indexedCount}/${memberCount} 个文件夹，点击扫描补齐`;
      } else if (staleCount > 0) {
        freshness = 'stale';
        freshnessHint = `${staleCount}/${memberCount} 个文件夹代码有变更`;
      } else {
        freshness = 'fresh';
        freshnessHint = `${memberCount} 个文件夹索引均最新`;
      }

      groupItems.push({
        repoPath: groupRef,
        name: group.name,
        existsOnDisk: existsCount > 0,
        indexed: indexedCount > 0,
        isActiveWorkspace: activeSet.has(groupRef),
        freshness,
        freshnessHint,
        storagePath: groupRef,
        indexSizeBytes: totalSize,
        ...(latestIndexedAt ? { indexedAt: latestIndexedAt } : {}),
        ...(indexedCount > 0 ? { stats: aggStats } : {}),
        businessFlowCount: flowCountMap.get(groupRef) ?? 0,
        businessJourneyCount: journeyCountMap.get(groupRef) ?? 0,
        isGroup: true,
        groupId: group.id,
        memberPaths: resolvedMembers.map((m) => m.realPath || m.rawPath),
        memberCount,
        indexedMemberCount: indexedCount,
      });
    }

    // 排序：组合项目与当前活跃工作区优先，其次已索引（按最近扫描时间降序），最后未索引
    return [...groupItems, ...Array.from(projectMap.values())].sort((a, b) => {
      if (Boolean(a.isGroup) !== Boolean(b.isGroup)) return a.isGroup ? -1 : 1;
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
   * 若传入组合标识 `group:<id>`，则串行补齐/重建各成员文件夹的独立索引。
   */
  async startScanJob(rawRepoPath: string, force = false): Promise<ScanJob> {
    if (isGroupRef(rawRepoPath)) {
      return this.startGroupScanJob(rawRepoPath, force);
    }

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

  /** 为组合项目串行扫描各个有效成员文件夹，增量模式下跳过索引已最新的成员 */
  private async startGroupScanJob(rawGroupRef: string, force = false): Promise<ScanJob> {
    const ctx = await this.resolveGroupContext(rawGroupRef);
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
    await this.disposeBackend();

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

    const pushLog = (line: string) => {
      job.logs.push(line);
      if (job.logs.length > MAX_SCAN_LOGS) {
        job.logs.splice(0, job.logs.length - MAX_SCAN_LOGS);
      }
    };

    const runOneMember = (
      member: ResolvedGroupMember,
      index: number,
      total: number,
    ): Promise<number> => {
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
            const args = [gn.cliEntryPath, 'analyze', '--index-only'];
            if (force) args.push('--force');
            if (!hasGit) args.push('--skip-git');
            args.push(canonicalMember);

            const child = spawn(process.execPath, args, {
              cwd: canonicalMember,
              env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
              stdio: ['ignore', 'pipe', 'pipe'],
            });
            this.scanProcesses.set(jobId, child);

            const basePct = Math.round((index / total) * 90) + 5;
            const spanPct = Math.max(5, Math.round(90 / total));

            const handleData = (chunk: Buffer) => {
              const lines = chunk
                .toString('utf8')
                .split(/[\r\n]+/)
                .map((line) => line.replace(/\x1b\[[0-9;]*m/g, '').trim())
                .filter(Boolean);
              for (const line of lines) {
                pushLog(`[${member.alias}] ${line}`);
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
              this.scanProcesses.delete(jobId);
              reject(err);
            });
            child.on('close', (code) => {
              this.scanProcesses.delete(jobId);
              resolve(code ?? 1);
            });
          });
      });
    };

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
              pushLog(`[跳过已最新] ${member.alias} (${canonicalMember})`);
              job.percent = Math.max(
                job.percent,
                Math.min(96, Math.round(((i + 1) / validMembers.length) * 90) + 5),
              );
              continue;
            }
          }

          job.phase = `[${i + 1}/${validMembers.length}] 正在扫描 ${member.alias}…`;
          pushLog(`[${i + 1}/${validMembers.length}] 开始扫描：${member.alias} (${canonicalMember})`);
          await this.disposeBackend();
          const exitCode = await runOneMember(member, i, validMembers.length);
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

  /**
   * 安全执行两档删除：
   * - `index_only`: 仅删除 `<repo>/.gitnexus` 并移出全局注册表，完整保留业务路线；
   * - `all`: 同时删除代码索引与 `${PLUGIN_DATA}/flows/` 下的业务路线。
   * 对 `group:<id>` 绝不删除任何成员文件夹的 `.gitnexus` 索引。
   */
  async deleteProject(
    rawRepoPath: string,
    mode: DeleteProjectMode,
  ): Promise<{ deletedIndex: boolean; deletedFlows: boolean; repoPath: string }> {
    if (isGroupRef(rawRepoPath)) {
      const ref = rawRepoPath.trim();
      for (const job of this.scanJobs.values()) {
        if (job.repoPath === ref && job.status === 'running') {
          this.cancelScanJob(job.id);
        }
      }
      let deletedFlows = false;
      if (mode === 'all') {
        await this.flowStore.deleteAllForRepo(ref);
        deletedFlows = true;
      }
      return { deletedIndex: false, deletedFlows, repoPath: ref };
    }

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

  /** 为单个物理目录提取原始前端 API、后端路由、代理/上下文前缀与后台任务（可选统一前置成员别名） */
  private async collectRawRepoEntries(
    canonical: string,
    backend?: GitNexusBackend,
    aliasPrefix = '',
  ) {
    const prefixRel = (p: string): string => {
      if (!aliasPrefix || !p) return p;
      return joinMemberRelPath(aliasPrefix, p);
    };

    // 同一请求的接口提取和配置探测共用前端根目录，避免重复遍历大仓库。
    const frontendRoots = discoverFrontendRoots(canonical);
    const [routeRes, feRoutesRaw, proxyPrefixes, backendPrefixes, springRes, expressRes] =
      await Promise.all([
        backend
          ? backend.callTool('route_map', { repo: canonical }).catch(() => ({ routes: [] }))
          : Promise.resolve({ routes: [] }),
        frontendRoots.then(roots => extractFrontendApiRoutes(canonical, roots)).catch(() => []),
        frontendRoots.then(roots => detectFrontendProxyPrefixes(canonical, roots)).catch(() => []),
        detectBackendContextPrefixes(canonical).catch(() => []),
        extractJavaSpringEntries(canonical).catch(() => ({ routes: [], backgroundEntries: [] })),
        extractExpressEntries(canonical).catch(() => ({ routes: [], backgroundEntries: [] })),
      ]);

    const scopeRoute = (r: RouteSummary): RouteSummary => ({
      ...r,
      handler: prefixRel(r.handler),
      consumers: (r.consumers || []).map((c) => ({ ...c, filePath: prefixRel(c.filePath) })),
    });

    const feRoutes = feRoutesRaw.map(scopeRoute);

    const gitnexusBackendRoutes: RouteSummary[] = Array.isArray(routeRes?.routes)
      ? routeRes.routes.map((r: any) => {
          const rawRoute = String(r.route || '').trim();
          const explicitMethod =
            typeof r.method === 'string' && HTTP_METHOD_RE.test(r.method.trim())
              ? r.method.trim().toUpperCase()
              : '';
          const prefixMatch = rawRoute.match(
            /^(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS|ALL|ANY)\s+(.+)$/i,
          );
          const method = explicitMethod || (prefixMatch ? prefixMatch[1].toUpperCase() : undefined);
          const rawPath = prefixMatch ? prefixMatch[2].trim() : rawRoute;
          return scopeRoute({
            route: rawRoute,
            handler: String(r.handler || ''),
            middleware: Array.isArray(r.middleware) ? r.middleware.map(String) : [],
            consumers: Array.isArray(r.consumers) ? r.consumers : [],
            flows: Array.isArray(r.flows) ? r.flows.map(String) : [],
            routeKind: 'backend_route',
            framework: 'gitnexus',
            ...(method ? { method } : {}),
            normalizedPath: normalizeApiPath(rawPath),
          });
        })
      : [];

    // 合并 Spring / Express 静态提取路由与 GitNexus route_map：
    // 静态提取带精确行号和函数名优先保留；GitNexus 无明确 HTTP 动词或同路径同文件条目只合并元数据，不再重复展示
    const mergedBackend: RouteSummary[] = [];
    const byExactKey = new Map<string, RouteSummary>();
    const byPathHandler = new Map<string, RouteSummary[]>();
    const pushBackend = (item: RouteSummary) => {
      const explicitItemMethod =
        item.method && HTTP_METHOD_RE.test(item.method.trim())
          ? item.method.trim().toUpperCase()
          : '';
      const prefixMatch = item.route
        .trim()
        .match(/^(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS|ALL|ANY)\s+(.+)$/i);
      const hasExplicitMethod = Boolean(explicitItemMethod || prefixMatch);
      const method = explicitItemMethod || (prefixMatch ? prefixMatch[1].toUpperCase() : 'API');
      const rawPath = prefixMatch ? prefixMatch[2].trim() : item.route.trim();
      const norm = item.normalizedPath || normalizeApiPath(rawPath);
      const normHandler = item.handler.replace(/\\/g, '/');
      const exactKey = `${method} ${norm.toLowerCase()}|${normHandler}`;
      const pathHandlerKey = `${norm.toLowerCase()}|${normHandler}`;

      const exactExisting = byExactKey.get(exactKey);
      if (exactExisting) {
        mergeRouteMetadata(exactExisting, item);
        return;
      }

      const sameFileExisting = byPathHandler.get(pathHandlerKey);
      if (
        item.framework === 'gitnexus' &&
        sameFileExisting &&
        sameFileExisting.length > 0 &&
        (!hasExplicitMethod || method === 'API' || method === 'ALL' || method === 'ANY')
      ) {
        for (const existing of sameFileExisting) {
          mergeRouteMetadata(existing, item);
        }
        return;
      }

      const entry: RouteSummary = {
        ...item,
        middleware: [...item.middleware],
        consumers: [...item.consumers],
        flows: [...item.flows],
        method,
        normalizedPath: norm,
      };
      byExactKey.set(exactKey, entry);
      if (!sameFileExisting) {
        byPathHandler.set(pathHandlerKey, [entry]);
      } else {
        sameFileExisting.push(entry);
      }
      mergedBackend.push(entry);
    };

    for (const r of springRes.routes) pushBackend(scopeRoute(r));
    for (const r of expressRes.routes) pushBackend(scopeRoute(r));
    for (const r of gitnexusBackendRoutes) pushBackend(r);

    const backgroundEntries: BackgroundEntry[] = [
      ...springRes.backgroundEntries,
      ...expressRes.backgroundEntries,
    ].map((b) => ({
      ...b,
      filePath: prefixRel(b.filePath),
    }));

    return {
      feRoutes,
      mergedBackend,
      proxyPrefixes,
      backendPrefixes,
      backgroundEntries,
    };
  }

  /** 聚合获取并配对当前项目的前后端路由（GitNexus + Spring + Express + 前端 API）与后台暗线入口 */
  private async collectPairedRoutes(canonical: string, backend?: GitNexusBackend) {
    const raw = await this.collectRawRepoEntries(canonical, backend);
    const pairedResult = pairFrontendAndBackendRoutes(
      raw.feRoutes,
      raw.mergedBackend,
      raw.proxyPrefixes,
      raw.backendPrefixes,
    );
    return {
      ...pairedResult,
      backgroundEntries: raw.backgroundEntries,
      proxyPrefixes: raw.proxyPrefixes,
    };
  }

  /** 聚合所有组合项目成员的前后端路由、代理前缀与后台暗线，并执行跨文件夹自动配对 */
  private async collectPairedRoutesForGroup(
    members: ResolvedGroupMember[],
    backend?: GitNexusBackend,
  ) {
    const existing = members.filter((m) => m.exists);
    const perMember = await Promise.all(
      existing.map(async (m) => {
        const hasIndex = backend
          ? await fs
              .stat(path.join(m.realPath, '.gitnexus'))
              .then((s) => s.isDirectory())
              .catch(() => false)
          : false;
        return this.collectRawRepoEntries(
          m.realPath,
          hasIndex ? backend : undefined,
          m.alias,
        );
      }),
    );

    const feRoutes: RouteSummary[] = [];
    const mergedBackend: RouteSummary[] = [];
    const proxyPrefixes = new Set<string>();
    const backendPrefixes = new Set<string>();
    const backgroundEntries: BackgroundEntry[] = [];

    for (const part of perMember) {
      feRoutes.push(...part.feRoutes);
      mergedBackend.push(...part.mergedBackend);
      part.proxyPrefixes.forEach((p) => proxyPrefixes.add(p));
      part.backendPrefixes.forEach((p) => backendPrefixes.add(p));
      backgroundEntries.push(...part.backgroundEntries);
    }

    const proxyList = Array.from(proxyPrefixes);
    const pairedResult = pairFrontendAndBackendRoutes(
      feRoutes,
      mergedBackend,
      proxyList,
      Array.from(backendPrefixes),
    );
    return {
      ...pairedResult,
      backgroundEntries,
      proxyPrefixes: proxyList,
    };
  }

  /** 批量按图谱节点反查已沉淀的业务动作，实现“代码 -> 受影响业务”双向联动 */
  private async collectLinkedBusinessFlows(
    canonical: string,
    nodes: GraphNodeData[],
  ): Promise<LinkedBusinessFlowRef[]> {
    const queries = nodes
      .filter(node => node.role !== 'route' && (node.filePath || node.symbolUid))
      .map(node => ({ symbolUid: node.symbolUid, symbolName: node.label, filePath: node.filePath }));
    return this.flowStore.findFlowsByCodeRefs(canonical, queries).catch(() => []);
  }

  /** 左栏只展示接口目录，跳过全量执行流、入口文件与聚类查询。 */
  async getRouteCatalog(repoPath: string): Promise<Pick<CodeCatalog, 'repoPath' | 'routes'>> {
    const group = await this.resolveGroupContext(repoPath);
    if (group) {
      const backend = await this.getBackend().then(result => result.backend, () => undefined);
      const paired = await this.collectPairedRoutesForGroup(group.members, backend);
      return { repoPath: group.groupRef, routes: mergeCatalogRoutes(paired) };
    }
    const { gn, backend } = await this.getBackend();
    const canonical = gn.repoManager.canonicalizePath(repoPath);
    const paired = await this.collectPairedRoutes(canonical, backend);
    return { repoPath: canonical, routes: mergeCatalogRoutes(paired) };
  }

  /** 获取某已索引项目或组合项目的执行流、接口路由与功能模块目录 */
  async getCodeCatalog(repoPath: string): Promise<CodeCatalog> {
    const groupCtx = await this.resolveGroupContext(repoPath);
    if (groupCtx) {
      return this.getGroupCodeCatalog(groupCtx.groupRef, groupCtx.members);
    }

    const { gn, backend } = await this.getBackend();
    const canonical = gn.repoManager.canonicalizePath(repoPath);

    // 并行拉取执行流（放宽到 5000）、路由配对、模块聚类、入口文件及真实执行流总数
    const [procRes, pairedData, clusterRes, entryRows, countRows] = await Promise.all([
      backend.queryProcesses(canonical, MAX_CATALOG_PROCESSES).catch(() => ({ processes: [] })),
      this.collectPairedRoutes(canonical, backend),
      backend.queryClusters(canonical, 100).catch(() => ({ clusters: [] })),
      backend
        .executeCypher(
          canonical,
          `
            MATCH (n)-[r:CodeRelation {type: 'STEP_IN_PROCESS'}]->(p:Process)
            WHERE r.step <= 1
            RETURN p.id AS pid, n.filePath AS filePath, r.step AS step
            LIMIT ${MAX_CATALOG_ENTRY_ROWS}
          `,
        )
        .catch(() => []),
      backend
        .executeCypher(
          canonical,
          `
            MATCH (p:Process)
            RETURN count(p) AS total
          `,
        )
        .catch(() => []),
    ]);

    // 提取图谱中已索引的执行流真实总数，方便前端判断并提示截断状态
    const rawTotalProcesses =
      Array.isArray(countRows) && countRows.length > 0
        ? Number(pickField(countRows[0], 'total', 0) ?? 0)
        : 0;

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

    const routes = mergeCatalogRoutes(pairedData);

    const clusters = (clusterRes.clusters || []).map((c: any) => ({
      id: String(c.id || c.label || ''),
      name: String(c.heuristicLabel || c.label || ''),
      symbolCount: Number(c.symbolCount || 0),
      ...(typeof c.cohesion === 'number' ? { cohesion: c.cohesion } : {}),
    }));

    const totalProcesses = Math.max(
      Number.isFinite(rawTotalProcesses) ? rawTotalProcesses : 0,
      processes.length,
    );

    return {
      repoPath: canonical,
      processes,
      totalProcesses,
      processLimit: MAX_CATALOG_PROCESSES,
      routes,
      clusters,
    };
  }

  /** 聚合组合项目所有已索引成员的执行流、模块聚类与跨仓配对路由 */
  private async getGroupCodeCatalog(
    groupRef: string,
    members: ResolvedGroupMember[],
  ): Promise<CodeCatalog> {
    const existing = members.filter((m) => m.exists);
    const indexedMembers: Array<{ member: ResolvedGroupMember; canonical: string }> = [];
    const gn = await loadGitNexus().catch(() => null);
    for (const member of existing) {
      const hasIdx = await fs
        .stat(path.join(member.realPath, '.gitnexus'))
        .then((s) => s.isDirectory())
        .catch(() => false);
      if (hasIdx) {
        indexedMembers.push({
          member,
          canonical: gn ? gn.repoManager.canonicalizePath(member.realPath) : member.realPath,
        });
      }
    }

    let backend: GitNexusBackend | undefined;
    if (indexedMembers.length > 0) {
      backend = (await this.getBackend().catch(() => ({ backend: undefined }))).backend;
    }

    const [pairedData, perMemberData] = await Promise.all([
      this.collectPairedRoutesForGroup(members, backend),
      backend
        ? Promise.all(
            indexedMembers.map(async ({ member, canonical }) => {
              const [procRes, clusterRes, entryRows, countRows] = await Promise.all([
                backend!.queryProcesses(canonical, MAX_CATALOG_PROCESSES).catch(() => ({ processes: [] })),
                backend!.queryClusters(canonical, 100).catch(() => ({ clusters: [] })),
                backend!
                  .executeCypher(
                    canonical,
                    `
                      MATCH (n)-[r:CodeRelation {type: 'STEP_IN_PROCESS'}]->(p:Process)
                      WHERE r.step <= 1
                      RETURN p.id AS pid, n.filePath AS filePath, r.step AS step
                      LIMIT ${MAX_CATALOG_ENTRY_ROWS}
                    `,
                  )
                  .catch(() => []),
                backend!
                  .executeCypher(canonical, 'MATCH (p:Process) RETURN count(p) AS total')
                  .catch(() => []),
              ]);
              return { member, procRes, clusterRes, entryRows, countRows };
            }),
          )
        : Promise.resolve([]),
    ]);

    const processes: ProcessSummary[] = [];
    const clusters: CodeCatalog['clusters'] = [];
    let totalProcesses = 0;

    for (const part of perMemberData) {
      const rawTotal =
        Array.isArray(part.countRows) && part.countRows.length > 0
          ? Number(pickField(part.countRows[0], 'total', 0) ?? 0)
          : 0;
      totalProcesses += Number.isFinite(rawTotal) ? rawTotal : 0;

      const entryFileByProcId = new Map<string, { filePath: string; step: number }>();
      if (Array.isArray(part.entryRows)) {
        for (const row of part.entryRows) {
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

      for (const p of part.procRes.processes || []) {
        const rawId = String(p.id || p.label || '');
        const innerEntry = entryFileByProcId.get(rawId)?.filePath;
        const entryFile = innerEntry ? joinMemberRelPath(part.member.alias, innerEntry) : undefined;
        const isVendor = innerEntry ? isVendorOrAssetPath(innerEntry) : false;
        processes.push({
          id: buildMemberScopedId(part.member.alias, rawId),
          name: String(p.label || p.heuristicLabel || rawId),
          label: `[${part.member.alias}] ${String(p.heuristicLabel || p.label || '')}`,
          ...(p.processType ? { processType: String(p.processType) } : {}),
          stepCount: Number(p.stepCount || 0),
          ...(entryFile ? { entryFile } : {}),
          isVendor,
        });
      }

      for (const c of part.clusterRes.clusters || []) {
        const rawId = String(c.id || c.label || '');
        clusters.push({
          id: buildMemberScopedId(part.member.alias, rawId),
          name: `[${part.member.alias}] ${String(c.heuristicLabel || c.label || '')}`,
          symbolCount: Number(c.symbolCount || 0),
          ...(typeof c.cohesion === 'number' ? { cohesion: c.cohesion } : {}),
        });
      }
    }

    processes.sort((a, b) => {
      if (Boolean(a.isVendor) !== Boolean(b.isVendor)) return a.isVendor ? 1 : -1;
      return b.stepCount - a.stepCount;
    });

    const routes = mergeCatalogRoutes(pairedData);

    return {
      repoPath: groupRef,
      processes,
      totalProcesses: Math.max(totalProcesses, processes.length),
      processLimit: MAX_CATALOG_PROCESSES,
      routes,
      clusters,
    };
  }

  /** 查询一条执行流（Process）的完整节点链与真实调用边（优先按唯一 processId 精确匹配） */
  async getProcessGraph(
    repoPath: string,
    processName: string,
    includeTests = true,
    processId?: string,
  ): Promise<GraphPayload> {
    const groupCtx = await this.resolveGroupContext(repoPath);
    if (groupCtx) {
      const parsed = parseMemberScopedId(processId);
      if (parsed) {
        const member = groupCtx.members.find((m) => m.alias === parsed.alias && m.exists);
        if (!member) throw new Error(`未找到执行流所属成员目录：${parsed.alias}`);
        const innerGraph = await this.getProcessGraph(
          member.realPath,
          processName,
          includeTests,
          parsed.rawId,
        );
        return this.scopeGraphForMember(groupCtx.groupRef, groupCtx.members, member.alias, innerGraph);
      }
      // 未传带前缀的 processId 时，依次在组合各有效成员中查找匹配的执行流
      for (const member of groupCtx.members) {
        if (!member.exists) continue;
        try {
          const innerGraph = await this.getProcessGraph(member.realPath, processName, includeTests);
          return this.scopeGraphForMember(groupCtx.groupRef, groupCtx.members, member.alias, innerGraph);
        } catch {
          continue;
        }
      }
      throw new Error(`未在组合项目中找到执行流：${processName}`);
    }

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
    const groupCtx = await this.resolveGroupContext(repoPath);
    if (groupCtx) {
      const { backend } = await this.getBackend().catch(() => ({
        backend: undefined as GitNexusBackend | undefined,
      }));
      const pairedData = await this.collectPairedRoutesForGroup(groupCtx.members, backend);
      const beTarget =
        pairedData.backendRoutes.find((r) => r.route === routeName) ??
        pairedData.backendRoutes.find((r) => r.route.includes(routeName) || r.fnName === routeName);
      const feTarget =
        pairedData.frontendRoutes.find((r) => r.route === routeName) ??
        pairedData.frontendRoutes.find((r) => r.route.includes(routeName) || r.fnName === routeName);

      if (feTarget && feTarget.pairedBackendRoute) {
        const pairedBe =
          pairedData.backendRoutes.find(
            (b) =>
              b.route === feTarget.pairedBackendRoute && b.handler === feTarget.pairedBackendHandler,
          ) ?? pairedData.backendRoutes.find((b) => b.route === feTarget.pairedBackendRoute);
        return this.buildFullstackRouteGraph(
          groupCtx.groupRef,
          backend,
          feTarget,
          pairedBe,
          groupCtx.members,
        );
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
        return this.buildFullstackRouteGraph(
          groupCtx.groupRef,
          backend,
          pairedFe,
          beTarget,
          groupCtx.members,
        );
      }

      if (beTarget) {
        return this.buildFullstackRouteGraph(
          groupCtx.groupRef,
          backend,
          undefined,
          beTarget,
          groupCtx.members,
        );
      }
      if (feTarget) {
        return this.buildFrontendApiRouteGraph(
          groupCtx.groupRef,
          backend,
          feTarget.route,
          groupCtx.members,
          feTarget,
        );
      }
      throw new Error(`未在组合项目中找到匹配路由：${routeName}`);
    }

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
      // 配对阶段已找到精确的前端定义，直接使用，省去第二遍全项目接口提取。
      return this.buildFrontendApiRouteGraph(canonical, backend, feTarget.route, undefined, feTarget);
    }

    let target = beTarget;
    if (!target) {
      // 目录未命中时才需要向图谱补查，支持外部传入的部分路径。
      const routeRes = await backend.callTool('route_map', { repo: canonical, route: routeName })
        .catch(() => ({ routes: [] }));
      const backendList: RouteSummary[] = Array.isArray(routeRes?.routes) ? routeRes.routes : [];
      target = backendList.find(r => r.route === routeName) ?? backendList[0];
      if (!target) return this.buildFrontendApiRouteGraph(canonical, backend, routeName);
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
   * 兼容单仓路径与组合项目跨成员目录配对（通过 groupMembers 自动剥离与还原成员前缀）。
   */
  private async buildFullstackRouteGraph(
    canonical: string,
    backend: GitNexusBackend | undefined,
    feTarget: RouteSummary | undefined,
    beTarget: RouteSummary | undefined,
    groupMembers?: ResolvedGroupMember[],
  ): Promise<GraphPayload> {
    const nodes: GraphNodeData[] = [];
    const edges: GraphEdgeData[] = [];
    const seenNodeIds = new Set<string>();
    const pushNode = (node: GraphNodeData) => {
      if (seenNodeIds.has(node.id)) return;
      seenNodeIds.add(node.id);
      nodes.push(node);
    };

    // 组合模式下按 handler 路径首段路由到对应成员目录与成员内相对路径
    const resolveRouteLocation = (handlerPath?: string): {
      repoDir: string;
      innerPath: string;
      alias: string;
    } => {
      if (!groupMembers || !handlerPath) {
        return { repoDir: canonical, innerPath: handlerPath || '', alias: '' };
      }
      try {
        const split = splitGroupRelPath(groupMembers, handlerPath);
        return {
          repoDir: split.member.realPath,
          innerPath: split.innerRelPath,
          alias: split.member.alias,
        };
      } catch {
        return { repoDir: canonical, innerPath: handlerPath, alias: '' };
      }
    };

    const feLoc = resolveRouteLocation(feTarget?.handler);
    const beLoc = resolveRouteLocation(beTarget?.handler);
    const formatNodeFile = (alias: string, fp: string): string =>
      alias && fp ? joinMemberRelPath(alias, fp) : fp;
    const formatNodeUid = (alias: string, uid?: string): string | undefined => {
      if (!uid) return undefined;
      return alias ? buildMemberScopedId(alias, uid) : uid;
    };

    // 1. 收集前端调用方与前端 API 封装符号上下文
    const [feCtx, feTextCallers, beCtx] = await Promise.all([
      backend && feTarget?.fnName && feLoc.innerPath
        ? backend
            .callTool('context', {
              repo: feLoc.repoDir,
              name: feTarget.fnName,
              file_path: feLoc.innerPath,
            })
            .catch(() => null)
        : Promise.resolve(null),
      feTarget?.fnName && feLoc.innerPath
        ? findFrontendApiCallers(feLoc.repoDir, feTarget.fnName, feLoc.innerPath).catch(() => [])
        : Promise.resolve([]),
      backend && beTarget?.fnName && beLoc.innerPath
        ? backend
            .callTool('context', {
              repo: beLoc.repoDir,
              name: beTarget.fnName,
              file_path: beLoc.innerPath,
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
          const rawFilePath = String(item?.filePath || '');
          const filePath = formatNodeFile(feLoc.alias, rawFilePath);
          const name = String(item?.name || path.basename(rawFilePath) || '');
          if (!filePath || filePath === feTarget?.handler) continue;
          const key = `${filePath}:${name}`;
          if (!callerMap.has(key)) {
            callerMap.set(key, {
              uid: formatNodeUid(feLoc.alias, item?.uid ? String(item.uid) : undefined),
              name,
              filePath,
            });
          }
        }
      }
    }
    for (const c of feTextCallers) {
      const filePath = formatNodeFile(feLoc.alias, c.filePath);
      const key = `${filePath}:${c.name}`;
      if (!callerMap.has(key)) {
        callerMap.set(key, { name: c.name, filePath, line: c.line });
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
        symbolUid: formatNodeUid(feLoc.alias, feCtx?.symbol?.uid ? String(feCtx.symbol.uid) : undefined),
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
      const handlerSymbolUid = formatNodeUid(
        beLoc.alias,
        beCtx?.symbol?.uid ? String(beCtx.symbol.uid) : undefined,
      );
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
          const rawUid = item?.uid || item?.id ? String(item.uid || item.id) : '';
          const scopedUid = formatNodeUid(beLoc.alias, rawUid || undefined);
          const uid = scopedUid || `fs-out:${idx}:${item?.name}`;
          const outFile = item?.filePath ? formatNodeFile(beLoc.alias, String(item.filePath)) : undefined;
          pushNode({
            id: uid,
            label: String(item?.name || uid),
            sublabel: outFile,
            kind: String(item?.kind || '下游调用'),
            role: 'callee',
            layer: nextLayer,
            filePath: outFile,
            symbolUid: item?.uid ? formatNodeUid(beLoc.alias, String(item.uid)) : undefined,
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

    await attachNodePreviews(canonical, nodes, groupMembers, feTarget?.fnName);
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
    backend: GitNexusBackend | undefined,
    routeName: string,
    groupMembers?: ResolvedGroupMember[],
    preResolvedTarget?: RouteSummary,
  ): Promise<GraphPayload> {
    let target = preResolvedTarget;
    if (!target) {
      const feRoutes = await extractFrontendApiRoutes(canonical);
      target =
        feRoutes.find((r) => r.route === routeName) ??
        feRoutes.find((r) => r.route.includes(routeName) || r.fnName === routeName);
    }
    if (!target) {
      throw new Error(`未找到匹配路由或前端 API：${routeName}`);
    }

    let lookupRepo = canonical;
    let lookupHandler = target.handler;
    let alias = '';
    if (groupMembers && target.handler) {
      const split = splitGroupRelPath(groupMembers, target.handler);
      lookupRepo = split.member.realPath;
      lookupHandler = split.innerRelPath;
      alias = split.member.alias;
    }

    // 同时通过 GitNexus 图谱上下文与 Vue/前端源码引用查找调用方与关联执行流
    const [ctxRes, textCallers] = await Promise.all([
      backend && target.fnName
        ? backend
            .callTool('context', {
              repo: lookupRepo,
              name: target.fnName,
              file_path: lookupHandler,
            })
            .catch(() => null)
        : Promise.resolve(null),
      target.fnName
        ? findFrontendApiCallers(lookupRepo, target.fnName, lookupHandler).catch(() => [])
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
          const rawFp = String(item?.filePath || '');
          const filePath = alias && rawFp ? joinMemberRelPath(alias, rawFp) : rawFp;
          const name = String(item?.name || path.basename(rawFp) || '');
          if (!filePath || filePath === target.handler) continue;
          const key = `${filePath}:${name}`;
          if (!callerMap.has(key)) {
            callerMap.set(key, {
              uid: item?.uid
                ? alias
                  ? buildMemberScopedId(alias, String(item.uid))
                  : String(item.uid)
                : undefined,
              name,
              filePath,
            });
          }
        }
      }
    }

    for (const c of textCallers) {
      const filePath = alias ? joinMemberRelPath(alias, c.filePath) : c.filePath;
      const key = `${filePath}:${c.name}`;
      if (!callerMap.has(key)) {
        callerMap.set(key, { name: c.name, filePath, line: c.line });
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
        symbolUid: ctxRes?.symbol?.uid
          ? alias
            ? buildMemberScopedId(alias, String(ctxRes.symbol.uid))
            : String(ctxRes.symbol.uid)
          : undefined,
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

    await attachNodePreviews(canonical, nodes, groupMembers, target.fnName);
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

  /**
   * 在图谱中按名称或文件路径搜索符号（Function / Method / Class / Interface / Route）：
   * 组合模式下并发查询全部已索引成员并加上成员别名前缀。
   */
  async searchSymbols(
    repoPath: string,
    query: string,
    includeTests = true,
  ): Promise<SymbolHit[]> {
    const trimmed = query.trim();
    if (!trimmed) return [];

    const groupCtx = await this.resolveGroupContext(repoPath);
    if (groupCtx) {
      const existing = groupCtx.members.filter((m) => m.exists);
      const perMember = await Promise.all(
        existing.map(async (member) => {
          const hasIdx = await fs
            .stat(path.join(member.realPath, '.gitnexus'))
            .then((s) => s.isDirectory())
            .catch(() => false);
          if (!hasIdx) return [];
          const hits = await this.searchSymbols(member.realPath, trimmed, includeTests).catch(() => []);
          return hits.map((hit) => ({
            ...hit,
            uid: buildMemberScopedId(member.alias, hit.uid),
            filePath: hit.filePath ? joinMemberRelPath(member.alias, hit.filePath) : member.alias,
          }));
        }),
      );
      const qLower = trimmed.toLowerCase();
      const scoreHit = (hit: SymbolHit): number => {
        const nameLower = hit.name.toLowerCase();
        if (nameLower === qLower) return 0;
        if (nameLower.startsWith(qLower)) return 1;
        if (nameLower.includes(qLower)) return 2;
        return 3;
      };
      return perMember
        .flat()
        .sort((a, b) => {
          const vendorDiff = Number(Boolean(a.isVendor)) - Number(Boolean(b.isVendor));
          if (vendorDiff !== 0) return vendorDiff;
          return scoreHit(a) - scoreHit(b);
        })
        .slice(0, 60);
    }

    const { gn, backend } = await this.getBackend();
    const canonical = gn.repoManager.canonicalizePath(repoPath);

    // Function / Method / Class / Interface 均具备 startLine / endLine 字段；Route 表不含行号需单独查询
    const codeLabels = ['Function', 'Method', 'Class', 'Interface'] as const;
    const labelQueries = codeLabels.map((label) =>
      backend
        .executeCypher(
          canonical,
          `
            MATCH (n:${label})
            WHERE n.name CONTAINS $q OR n.filePath CONTAINS $q
            RETURN n.id AS uid, n.name AS name, '${label}' AS kind, n.filePath AS filePath, n.startLine AS startLine, n.endLine AS endLine
            LIMIT 30
          `,
          { q: trimmed },
        )
        .catch(() => []),
    );
    const routeQuery = backend
      .executeCypher(
        canonical,
        `
          MATCH (n:Route)
          WHERE n.name CONTAINS $q OR n.filePath CONTAINS $q
          RETURN n.id AS uid, n.name AS name, 'Route' AS kind, n.filePath AS filePath
          LIMIT 30
        `,
        { q: trimmed },
      )
      .catch(() => []);

    const tableResults = await Promise.all([...labelQueries, routeQuery]);
    const qLower = trimmed.toLowerCase();
    const seenUid = new Set<string>();
    const hits: SymbolHit[] = [];

    for (let idx = 0; idx < tableResults.length; idx += 1) {
      const rows = tableResults[idx];
      if (!Array.isArray(rows)) continue;
      const isRouteTable = idx === codeLabels.length;
      for (const row of rows) {
        const uid = String(pickField(row, 'uid', 0) || '');
        if (!uid || seenUid.has(uid)) continue;
        seenUid.add(uid);

        const name = String(pickField(row, 'name', 1) || '');
        const filePath = String(pickField(row, 'filePath', 3) || '');
        const rawKind = String(pickField(row, 'kind', 2) || '');
        const kind = rawKind || (uid.includes(':') ? uid.split(':')[0] : 'Symbol');
        const testFlag = isTestFile(filePath);
        const vendorFlag = isVendorOrAssetPath(filePath);
        if (!includeTests && testFlag) continue;

        hits.push({
          uid,
          name,
          kind,
          filePath,
          ...(isRouteTable
            ? {}
            : {
                startLine: Number(pickField(row, 'startLine', 4) || 0) || undefined,
                endLine: Number(pickField(row, 'endLine', 5) || 0) || undefined,
              }),
          isTestFile: testFlag,
          isVendor: vendorFlag,
        });
      }
    }

    // 排序优先级：非第三方文件 > 精确或名称前缀命中 > 名称包含命中 > 仅路径包含命中
    const scoreHit = (hit: SymbolHit): number => {
      const nameLower = hit.name.toLowerCase();
      if (nameLower === qLower) return 0;
      if (nameLower.startsWith(qLower)) return 1;
      if (nameLower.includes(qLower)) return 2;
      return 3;
    };

    return hits
      .sort((a, b) => {
        const vendorDiff = Number(Boolean(a.isVendor)) - Number(Boolean(b.isVendor));
        if (vendorDiff !== 0) return vendorDiff;
        return scoreHit(a) - scoreHit(b);
      })
      .slice(0, 40);
  }

  /**
   * 按相对路径精确查询单个源码文件内的所有已索引符号（函数/方法/类/接口/路由），
   * 供「项目文件」完整目录树展开具体文件时直接罗列可点击入口。
   */
  async getFileSymbols(
    repoPath: string,
    filePath: string,
    includeTests = true,
  ): Promise<SymbolHit[]> {
    const groupCtx = await this.resolveGroupContext(repoPath);
    if (groupCtx) {
      const { member, innerRelPath } = splitGroupRelPath(groupCtx.members, filePath);
      if (!innerRelPath) return [];
      const hasIdx = await fs
        .stat(path.join(member.realPath, '.gitnexus'))
        .then((s) => s.isDirectory())
        .catch(() => false);
      if (!hasIdx) return [];
      const hits = await this.getFileSymbols(member.realPath, innerRelPath, includeTests);
      return hits.map((h) => ({
        ...h,
        uid: buildMemberScopedId(member.alias, h.uid),
        filePath: h.filePath ? joinMemberRelPath(member.alias, h.filePath) : filePath,
      }));
    }

    // 同时构造 POSIX 斜杠路径与 Windows 反斜杠路径，兼容跨平台索引记录
    const posixPath = filePath.replace(/\\/g, '/').replace(/^\/+/, '').trim();
    if (!posixPath) return [];
    const winPath = posixPath.replace(/\//g, '\\');

    const { gn, backend } = await this.getBackend();
    const canonical = gn.repoManager.canonicalizePath(repoPath);

    // 分别按明确标签表并发查询，避免无标签全表扫描拖慢大项目响应
    const codeLabels = ['Function', 'Method', 'Class', 'Interface'] as const;
    const labelQueries = codeLabels.map((label) =>
      backend
        .executeCypher(
          canonical,
          `
            MATCH (n:${label})
            WHERE n.filePath = $posixPath OR n.filePath = $winPath
            RETURN n.id AS uid, n.name AS name, '${label}' AS kind, n.filePath AS filePath, n.startLine AS startLine, n.endLine AS endLine
            ORDER BY n.startLine ASC
            LIMIT 300
          `,
          { posixPath, winPath },
        )
        .catch(() => []),
    );
    const routeQuery = backend
      .executeCypher(
        canonical,
        `
          MATCH (n:Route)
          WHERE n.filePath = $posixPath OR n.filePath = $winPath
          RETURN n.id AS uid, n.name AS name, 'Route' AS kind, n.filePath AS filePath
          LIMIT 200
        `,
        { posixPath, winPath },
      )
      .catch(() => []);

    const tableResults = await Promise.all([...labelQueries, routeQuery]);
    const seenUid = new Set<string>();
    const hits: SymbolHit[] = [];

    for (let idx = 0; idx < tableResults.length; idx += 1) {
      const rows = tableResults[idx];
      if (!Array.isArray(rows)) continue;
      const isRouteTable = idx === codeLabels.length;
      for (const row of rows) {
        const uid = String(pickField(row, 'uid', 0) || '');
        if (!uid || seenUid.has(uid)) continue;
        seenUid.add(uid);

        const name = String(pickField(row, 'name', 1) || '');
        const fp = String(pickField(row, 'filePath', 3) || posixPath);
        const rawKind = String(pickField(row, 'kind', 2) || '');
        const kind = rawKind || (uid.includes(':') ? uid.split(':')[0] : 'Symbol');
        const testFlag = isTestFile(fp);
        if (!includeTests && testFlag) continue;

        hits.push({
          uid,
          name,
          kind,
          filePath: fp,
          ...(isRouteTable
            ? {}
            : {
                startLine: Number(pickField(row, 'startLine', 4) || 0) || undefined,
                endLine: Number(pickField(row, 'endLine', 5) || 0) || undefined,
              }),
          isTestFile: testFlag,
          isVendor: isVendorOrAssetPath(fp),
        });
      }
    }

    // 按源码行号从上到下排列，方便对照文件内容逐个点击查看调用链
    return hits.sort((a, b) => {
      const lineA = a.startLine ?? Number.MAX_SAFE_INTEGER;
      const lineB = b.startLine ?? Number.MAX_SAFE_INTEGER;
      if (lineA !== lineB) return lineA - lineB;
      return a.name.localeCompare(b.name);
    });
  }

  /** 影响面可在画布出现后单独查询，组合工作区按中心节点 UID 定位到真实成员。 */
  async getSymbolImpact(
    repoPath: string,
    uid: string,
    name: string,
    includeTests: boolean,
    maxDepth = 2,
  ): Promise<SymbolImpact> {
    const group = await this.resolveGroupContext(repoPath);
    if (group) {
      const scoped = parseMemberScopedId(uid);
      const member = group.members.find(m => m.exists && m.alias === scoped?.alias);
      if (!scoped || !member) throw new Error('无法定位影响面所属的成员文件夹');
      return this.getSymbolImpact(member.realPath, scoped.rawId, name, includeTests, maxDepth);
    }
    const { gn, backend } = await this.getBackend();
    const result = await backend.callTool('impact', {
      repo: gn.repoManager.canonicalizePath(repoPath),
      target: name, target_uid: uid, direction: 'upstream',
      includeTests, maxDepth: Math.max(1, Math.min(4, maxDepth)),
    });
    return {
      ...(result?.risk ? { risk: String(result.risk) } : {}),
      ...(typeof result?.impactedCount === 'number' ? { impactedCount: result.impactedCount } : {}),
    };
  }

  /**
   * 生成符号调用图：
   * - `trace`（默认）：基于图谱真实 CALLS 边按需向下实时追踪多步执行流（摆脱 Top-200 抽样限制），并附带直接上游调用方；
   * - `neighborhood`：仅展示中心符号的 1 跳直接上游 Callers 与下游 Callees（局部影响面）。
   * 两种模式均附带上游影响面（Impact）风险评估与反向关联的业务动作清单。
   */
  async getSymbolGraph(
    repoPath: string,
    target: { uid?: string; name?: string; filePath?: string },
    options?: { includeTests?: boolean; maxDepth?: number; viewMode?: SymbolGraphViewMode; deferImpact?: boolean },
  ): Promise<GraphPayload> {
    const groupCtx = await this.resolveGroupContext(repoPath);
    if (groupCtx) {
      return this.getGroupSymbolGraph(groupCtx.groupRef, groupCtx.members, target, options);
    }

    const { gn, backend } = await this.getBackend();
    const canonical = gn.repoManager.canonicalizePath(repoPath);
    const includeTests = options?.includeTests ?? false;
    const viewMode: SymbolGraphViewMode = options?.viewMode ?? 'trace';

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
          viewMode,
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

    // 面板先取图的主体；其它调用方继续获得完整影响面，独立查询与追踪并行。
    const impactPromise = options?.deferImpact ? {} : this.getSymbolImpact(
      canonical, String(sym.uid), String(sym.name), includeTests, options?.maxDepth,
    ).catch(() => ({}));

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

    const incomingRefs = flattenRefs(ctx.incoming);
    const outgoingRefs = flattenRefs(ctx.outgoing);

    let nodes: GraphNodeData[] = [];
    let edges: GraphEdgeData[] = [];
    let subtitle = '';
    let traceTruncated = false;

    if (viewMode === 'trace') {
      const built = await this.buildSymbolTraceGraph(
        backend,
        canonical,
        sym,
        incomingRefs,
        outgoingRefs,
        includeTests,
        options?.maxDepth,
      );
      nodes = built.nodes;
      edges = built.edges;
      subtitle = built.subtitle;
      traceTruncated = built.traceTruncated;
    } else {
      const built = this.buildSymbolNeighborhoodGraph(
        sym,
        incomingRefs,
        outgoingRefs,
        includeTests,
      );
      nodes = built.nodes;
      edges = built.edges;
      subtitle = `${sym.kind || 'Symbol'} · 上下游影响（1跳）· ${sym.filePath || ''}${sym.startLine ? `:${sym.startLine}` : ''}`;
    }

    const linkedFlows: string[] = Array.isArray(ctx.processes)
      ? ctx.processes.map((p: any) => String(p.name || p.id)).filter(Boolean)
      : [];

    const [impact, linkedBusinessFlows] = await Promise.all([
      impactPromise,
      this.flowStore.findFlowsByCodeRef(canonical, {
        symbolUid: String(sym.uid || ''),
        symbolName: String(sym.name || ''),
        filePath: sym.filePath ? String(sym.filePath) : undefined,
      }).catch(() => []),
      attachNodePreviews(canonical, nodes),
    ]);

    return {
      title: String(sym.name),
      subtitle,
      sourceKind: 'symbol',
      sourceRef: String(sym.uid || sym.name),
      nodes,
      edges,
      summary: {
        viewMode,
        ...(viewMode === 'trace' && traceTruncated ? { traceTruncated: true } : {}),
        ...impact,
        linkedFlows,
        ...(linkedBusinessFlows.length > 0 ? { linkedBusinessFlows } : {}),
      },
    };
  }

  /** 在组合项目内定位符号所属成员并返回封装后的调用图（支持消歧与跨仓同名合并） */
  private async getGroupSymbolGraph(
    groupRef: string,
    members: ResolvedGroupMember[],
    target: { uid?: string; name?: string; filePath?: string },
    options?: { includeTests?: boolean; maxDepth?: number; viewMode?: SymbolGraphViewMode; deferImpact?: boolean },
  ): Promise<GraphPayload> {
    // 1. 若 UID 携带 wsg:<alias>:: 前缀，直接定位到对应成员
    const parsedUid = parseMemberScopedId(target.uid);
    if (parsedUid) {
      const member = members.find((m) => m.alias === parsedUid.alias && m.exists);
      if (!member) throw new Error(`未找到符号所属成员文件夹：${parsedUid.alias}`);
      let innerFile = target.filePath;
      if (innerFile) {
        try {
          innerFile = splitGroupRelPath(members, innerFile).innerRelPath;
        } catch {
          // 若传入的是成员内路径则保持原值
        }
      }
      const graph = await this.getSymbolGraph(
        member.realPath,
        { uid: parsedUid.rawId, name: target.name, filePath: innerFile },
        options,
      );
      return this.scopeGraphForMember(groupRef, members, member.alias, graph);
    }

    // 2. 若 filePath 带 <alias>/ 前缀，直接路由到该成员
    if (target.filePath) {
      try {
        const split = splitGroupRelPath(members, target.filePath);
        if (split.innerRelPath) {
          const graph = await this.getSymbolGraph(
            split.member.realPath,
            { uid: target.uid, name: target.name, filePath: split.innerRelPath },
            options,
          );
          return this.scopeGraphForMember(groupRef, members, split.member.alias, graph);
        }
      } catch {
        // 文件路径不含有效成员前缀时回退全组搜索
      }
    }

    // 3. 仅传符号名时：并发在所有已索引成员中查找候选符号并做跨仓消歧
    const rawTarget = (target.name || target.uid || '').trim();
    if (!rawTarget) {
      throw new Error('缺少符号名称或 UID');
    }

    const hits = await this.searchSymbols(groupRef, rawTarget, options?.includeTests ?? true);
    const exactHits = hits.filter((h) => h.name === rawTarget);
    const candidates = exactHits.length > 0 ? exactHits : hits;

    if (candidates.length === 0) {
      throw new Error(`未在组合项目中查询到符号：${rawTarget}`);
    }
    if (candidates.length === 1) {
      return this.getGroupSymbolGraph(
        groupRef,
        members,
        { uid: candidates[0].uid, name: candidates[0].name, filePath: candidates[0].filePath },
        options,
      );
    }

    return {
      title: rawTarget,
      subtitle: `组合项目中共发现 ${candidates.length} 个候选符号，请选择具体定义`,
      sourceKind: 'symbol',
      sourceRef: rawTarget,
      nodes: [],
      edges: [],
      summary: {
        viewMode: options?.viewMode ?? 'trace',
        ambiguousCandidates: candidates,
      },
    };
  }

  /**
   * 按需向下实时追踪多步执行流：
   * 从中心符号出发沿高置信度 CALLS 边分层 BFS，同时保留最多 6 个直接上游调用方。
   */
  private async buildSymbolTraceGraph(
    backend: GitNexusBackend,
    canonical: string,
    sym: any,
    incomingRefs: Array<{ relType: string; item: any }>,
    outgoingRefs: Array<{ relType: string; item: any }>,
    includeTests: boolean,
    requestedDepth?: number,
  ): Promise<{
    nodes: GraphNodeData[];
    edges: GraphEdgeData[];
    subtitle: string;
    traceTruncated: boolean;
  }> {
    /** 向下追踪最大层数（默认 5 层，支持 1~8 层） */
    const traceDepth = Math.max(1, Math.min(8, requestedDepth ?? 5));
    /** 向下追踪保留的最大节点总数，防止高扇出函数撑爆画布 */
    const MAX_DOWNSTREAM_NODES = 36;
    /** 单个节点每层最多展开的下游分支数 */
    const PER_NODE_OUT_CAP = 6;
    /** 中心节点上方最多保留的直接上游调用方数量 */
    const MAX_UPSTREAM_CALLERS = 6;
    /** 过滤低置信度模糊边，与引擎过程检测阈值保持一致 */
    const MIN_TRACE_CONFIDENCE = 0.5;
    /** 追踪过程跳过文件/目录/社区等非代码调用节点 */
    const IGNORED_TRACE_KINDS = new Set(['File', 'Folder', 'Community', 'Process', 'BasicBlock']);
    /** 上游直接调用方采纳的关系类型 */
    const UPSTREAM_REL_TYPES = new Set(['CALLS', 'HANDLES_ROUTE', 'FETCHES']);
    /** 深度 1 Cypher 无 CALLS 边时允许的 context.outgoing 回退关系类型 */
    const FALLBACK_OUT_REL_TYPES = new Set([
      'CALLS',
      'FETCHES',
      'QUERIES',
      'HANDLES_ROUTE',
      'HAS_METHOD',
    ]);

    const centerId = String(sym.uid);
    const nodeMap = new Map<string, GraphNodeData>();
    const edges: GraphEdgeData[] = [];
    const seenEdge = new Set<string>();

    // 1. 提取直接上游调用方（最多 6 个）；context 返回的分类键为小写，统一转大写比对
    const upstreamItems: Array<{
      uid: string;
      relType: string;
      item: any;
      filePath: string;
      kind: string;
    }> = [];
    const seenUpstream = new Set<string>([centerId]);
    for (let idx = 0; idx < incomingRefs.length; idx += 1) {
      const normalizedRel = incomingRefs[idx].relType.toUpperCase();
      const { item } = incomingRefs[idx];
      if (!UPSTREAM_REL_TYPES.has(normalizedRel)) continue;
      const uid = String(item?.uid || item?.id || `in:${idx}:${item?.name}`);
      if (!uid || seenUpstream.has(uid)) continue;
      const rawKind = String(item?.kind || '');
      const kind = rawKind || (uid.includes(':') ? uid.split(':')[0] : 'Caller');
      if (IGNORED_TRACE_KINDS.has(kind)) continue;
      const filePath = item?.filePath ? String(item.filePath) : '';
      if (!includeTests && isTestFile(filePath)) continue;
      seenUpstream.add(uid);
      upstreamItems.push({ uid, relType: normalizedRel, item, filePath, kind });
      if (upstreamItems.length >= MAX_UPSTREAM_CALLERS) break;
    }

    const baseLayer = upstreamItems.length > 0 ? 1 : 0;

    upstreamItems.forEach(({ uid, relType, item, filePath, kind }, idx) => {
      nodeMap.set(uid, {
        id: uid,
        label: String(item?.name || uid),
        sublabel: filePath ? path.basename(filePath) : undefined,
        kind,
        role: 'caller',
        layer: 0,
        filePath: filePath || undefined,
        startLine: Number(item?.startLine || item?.line || 0) || undefined,
        symbolUid: item?.uid ? String(item.uid) : undefined,
        isTestFile: isTestFile(filePath),
      });
      seenEdge.add(`${uid}->${centerId}`);
      edges.push({
        id: `e-in-${idx}`,
        from: uid,
        to: centerId,
        label: relType,
        kind: relType === 'CALLS' ? 'call' : 'normal',
      });
    });

    // 2. 插入中心符号节点
    nodeMap.set(centerId, {
      id: centerId,
      label: String(sym.name),
      sublabel: sym.filePath ? path.basename(String(sym.filePath)) : undefined,
      kind: String(sym.kind || 'Symbol'),
      role: 'center',
      layer: baseLayer,
      filePath: sym.filePath ? String(sym.filePath) : undefined,
      startLine: Number(sym.startLine || 0) || undefined,
      endLine: Number(sym.endLine || 0) || undefined,
      symbolUid: centerId,
      isTestFile: isTestFile(String(sym.filePath || '')),
    });

    // 3. 按层向下 BFS 追踪真实 CALLS 边
    interface TraceCandidate {
      sourceId: string;
      id: string;
      name: string;
      kind: string;
      filePath: string;
      startLine?: number;
      edgeType: string;
      confidence?: number;
      isVendor: boolean;
      isTest: boolean;
      hasRealUid: boolean;
    }

    let frontier: string[] = [centerId];
    let downstreamCount = 0;
    let traceTruncated = false;

    for (let depth = 1; depth <= traceDepth && frontier.length > 0; depth += 1) {
      // 类/接口首层允许沿 HAS_METHOD 展开方法，其余层只沿 CALLS 追踪执行流
      const edgeTypeLiteral =
        depth === 1 && (sym.kind === 'Class' || sym.kind === 'Interface')
          ? "['CALLS', 'HAS_METHOD']"
          : "['CALLS']";
      // executeCypher 仅允许标量参数，按当前层前沿节点拆分为 $f0, $f1, ... 传参
      const frontierParams: Record<string, string> = {};
      const frontierPlaceholders = frontier.map((fid, idx) => {
        const key = `f${idx}`;
        frontierParams[key] = fid;
        return `$${key}`;
      });

      // 同类前沿可直接查对应节点表；未知或混合类型继续使用多态查询。
      const kind = frontier[0].split(':', 1)[0];
      const sourceLabel = ['Function', 'Method', 'Class', 'Interface'].includes(kind) &&
        frontier.every(id => id.startsWith(kind + ':')) ? ':' + kind : '';
      const sourceFilter = frontier.length === 1 ? 'n.id = $f0' : `n.id IN [${frontierPlaceholders.join(', ')}]`;

      const rows = await backend
        .executeCypher(
          canonical,
          `
            MATCH (n${sourceLabel})-[r:CodeRelation]->(m)
            WHERE ${sourceFilter} AND r.type IN ${edgeTypeLiteral}
            RETURN n.id AS sourceId, m.id AS id, m.name AS name, labels(m)[0] AS kind,
                   m.filePath AS filePath, m.startLine AS startLine,
                   r.type AS edgeType, r.confidence AS confidence, r.reason AS reason
            ORDER BY r.confidence DESC, sourceId, m.startLine, id
            LIMIT 240
          `,
          frontierParams,
        )
        .catch(() => []);

      if (Array.isArray(rows) && rows.length >= 240) {
        traceTruncated = true;
      }

      const groupedBySource = new Map<string, TraceCandidate[]>();
      const seenPair = new Set<string>();

      if (Array.isArray(rows)) {
        for (const row of rows) {
          const sourceId = String(pickField(row, 'sourceId', 0) || '');
          const id = String(pickField(row, 'id', 1) || '');
          const name = String(pickField(row, 'name', 2) || '');
          const rawKind = String(pickField(row, 'kind', 3) || '');
          // LadybugDB 多态查询中 labels(m)[0] 可能返回空串，按 UID 前缀兜底还原节点类型
          const kind = rawKind || (id.includes(':') ? id.split(':')[0] : 'Symbol');
          const filePath = String(pickField(row, 'filePath', 4) || '');
          const rawLine = Number(pickField(row, 'startLine', 5) || 0);
          const startLine = Number.isFinite(rawLine) && rawLine > 0 ? rawLine : undefined;
          const edgeType = String(pickField(row, 'edgeType', 6) || 'CALLS').toUpperCase();
          const rawConf = pickField(row, 'confidence', 7);
          const confidence =
            typeof rawConf === 'number' && Number.isFinite(rawConf) && rawConf > 0
              ? rawConf
              : undefined;
          const reason = String(pickField(row, 'reason', 8) || '');

          if (!sourceId || !id || sourceId === id) continue;
          if (IGNORED_TRACE_KINDS.has(kind)) continue;
          const isTest = isTestFile(filePath);
          if (!includeTests && isTest) continue;
          // 排除仅靠全局同名猜出来的启发式边，保证执行流真实可信
          if (reason === 'global-name-fallback') continue;
          if (confidence !== undefined && confidence < MIN_TRACE_CONFIDENCE) continue;

          const pairKey = `${sourceId}->${id}`;
          if (seenPair.has(pairKey)) continue;
          seenPair.add(pairKey);

          const bucket = groupedBySource.get(sourceId) ?? [];
          bucket.push({
            sourceId,
            id,
            name: name || id,
            kind,
            filePath,
            startLine,
            edgeType,
            confidence,
            isVendor: isVendorOrAssetPath(filePath),
            isTest,
            hasRealUid: true,
          });
          groupedBySource.set(sourceId, bucket);
        }
      }

      // 深度 1 若无直接 CALLS 边（如 Route/API 入口），回退读取 context.outgoing 兜底
      if (depth === 1 && groupedBySource.size === 0 && outgoingRefs.length > 0) {
        const fallbackBucket: TraceCandidate[] = [];
        for (let idx = 0; idx < outgoingRefs.length; idx += 1) {
          const normalizedRel = outgoingRefs[idx].relType.toUpperCase();
          const { item } = outgoingRefs[idx];
          if (!FALLBACK_OUT_REL_TYPES.has(normalizedRel)) continue;
          const realUid = item?.uid || item?.id ? String(item?.uid || item?.id) : '';
          const id = realUid || `out:${idx}:${item?.name}`;
          if (!id || id === centerId) continue;
          const rawKind = String(item?.kind || '');
          const kind = rawKind || (realUid.includes(':') ? realUid.split(':')[0] : 'Callee');
          if (IGNORED_TRACE_KINDS.has(kind)) continue;
          const filePath = item?.filePath ? String(item.filePath) : '';
          const isTest = isTestFile(filePath);
          if (!includeTests && isTest) continue;
          const pairKey = `${centerId}->${id}`;
          if (seenPair.has(pairKey)) continue;
          seenPair.add(pairKey);
          fallbackBucket.push({
            sourceId: centerId,
            id,
            name: String(item?.name || id),
            kind,
            filePath,
            startLine: Number(item?.startLine || item?.line || 0) || undefined,
            edgeType: normalizedRel,
            isVendor: isVendorOrAssetPath(filePath),
            isTest,
            hasRealUid: Boolean(realUid),
          });
        }
        if (fallbackBucket.length > 0) {
          groupedBySource.set(centerId, fallbackBucket);
        }
      }

      const nextFrontier: string[] = [];
      for (const sourceId of frontier) {
        const candidates = groupedBySource.get(sourceId);
        if (!candidates || candidates.length === 0) continue;

        candidates.sort((a, b) => {
          const vendorDiff = Number(a.isVendor) - Number(b.isVendor);
          if (vendorDiff !== 0) return vendorDiff;
          const confDiff = (b.confidence ?? 0) - (a.confidence ?? 0);
          if (confDiff !== 0) return confDiff;
          const lineDiff =
            (a.startLine ?? Number.MAX_SAFE_INTEGER) - (b.startLine ?? Number.MAX_SAFE_INTEGER);
          if (lineDiff !== 0) return lineDiff;
          return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
        });

        if (candidates.length > PER_NODE_OUT_CAP) {
          traceTruncated = true;
        }
        const kept = candidates.slice(0, PER_NODE_OUT_CAP);

        for (const item of kept) {
          if (!nodeMap.has(item.id)) {
            if (downstreamCount >= MAX_DOWNSTREAM_NODES) {
              traceTruncated = true;
              continue;
            }
            nodeMap.set(item.id, {
              id: item.id,
              label: item.name,
              sublabel: item.filePath ? path.basename(item.filePath) : undefined,
              kind: item.kind,
              role: 'step',
              layer: baseLayer + depth,
              filePath: item.filePath || undefined,
              startLine: item.startLine,
              symbolUid: item.hasRealUid ? item.id : undefined,
              isTestFile: item.isTest,
            });
            downstreamCount += 1;
            if (item.hasRealUid) {
              nextFrontier.push(item.id);
            }
          }

          const edgeKey = `${sourceId}->${item.id}`;
          if (!seenEdge.has(edgeKey)) {
            seenEdge.add(edgeKey);
            edges.push({
              id: `e-trace-${edges.length}`,
              from: sourceId,
              to: item.id,
              label: item.edgeType,
              kind: item.edgeType === 'CALLS' ? 'call' : 'normal',
              ...(item.confidence !== undefined ? { confidence: item.confidence } : {}),
            });
          }
        }
      }

      if (nextFrontier.length === 0) break;
      if (depth === traceDepth) {
        traceTruncated = true;
      }
      frontier = nextFrontier;
    }

    // 4. 标记下游终点节点（位于中心符号下游且无后续出边），并按层分配展示序号
    const hasOutEdge = new Set(edges.map((e) => e.from));
    for (const node of nodeMap.values()) {
      if (node.layer > baseLayer && !hasOutEdge.has(node.id)) {
        node.role = 'terminal';
      }
    }

    const nodes = Array.from(nodeMap.values()).sort((a, b) => a.layer - b.layer);
    nodes.forEach((n, idx) => {
      n.stepIndex = idx + 1;
    });

    const maxDownstreamDepth = Math.max(0, ...nodes.map((n) => n.layer)) - baseLayer;
    const locSuffix = `${sym.filePath || ''}${sym.startLine ? `:${sym.startLine}` : ''}`;
    const subtitle =
      maxDownstreamDepth > 0
        ? `${sym.kind || 'Symbol'} · 实时执行流（向下 ${maxDownstreamDepth} 层 · ${nodes.length} 个节点${traceTruncated ? ' · 已按上限收敛' : ''}）· ${locSuffix}`
        : `${sym.kind || 'Symbol'} · 终点函数（无下游调用${upstreamItems.length > 0 ? ` · ${upstreamItems.length} 个上游调用方` : ''}）· ${locSuffix}`;

    return { nodes, edges, subtitle, traceTruncated };
  }

  /** 构建 1 跳局部上下游影响面图（直接 Callers -> 中心符号 -> 直接 Callees） */
  private buildSymbolNeighborhoodGraph(
    sym: any,
    incomingRefs: Array<{ relType: string; item: any }>,
    outgoingRefs: Array<{ relType: string; item: any }>,
    includeTests: boolean,
  ): { nodes: GraphNodeData[]; edges: GraphEdgeData[] } {
    const incoming = incomingRefs.filter(
      ({ item }) => includeTests || !isTestFile(String(item?.filePath || '')),
    );
    const outgoing = outgoingRefs.filter(
      ({ item }) => includeTests || !isTestFile(String(item?.filePath || '')),
    );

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

    const centerLayer = incoming.length > 0 ? 1 : 0;

    incoming.slice(0, 14).forEach(({ relType, item }, idx) => {
      const uid = String(item?.uid || item?.id || `in:${idx}:${item?.name}`);
      const upperRel = relType.toUpperCase();
      pushNode({
        id: uid,
        label: String(item?.name || uid),
        sublabel: item?.filePath ? path.basename(String(item.filePath)) : undefined,
        kind: String(item?.kind || (uid.includes(':') ? uid.split(':')[0] : 'Caller')),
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
        label: upperRel,
        kind: upperRel === 'CALLS' ? 'call' : 'normal',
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
      const upperRel = relType.toUpperCase();
      pushNode({
        id: uid,
        label: String(item?.name || uid),
        sublabel: item?.filePath ? path.basename(String(item.filePath)) : undefined,
        kind: String(item?.kind || (uid.includes(':') ? uid.split(':')[0] : 'Callee')),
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
        label: upperRel,
        kind: upperRel === 'CALLS' ? 'call' : 'normal',
      });
    });

    return { nodes, edges };
  }

  /**
   * 采集整个项目或组合项目的前后端全栈侦察快照（即使尚未运行 GitNexus 扫描也能返回模块、接口配对与后台暗线）：
   * - `moduleBuckets` 与 `inventoryStats` 始终基于全量结果聚合，绝不静默截断；
   * - 可传 `includeRouteDetails: false` 仅取全量模块账本，或传 `moduleFilter` 拉取单模块完整路由明细。
   */
  async getProjectOverviewSnapshot(
    repoPath: string,
    options?: { moduleFilter?: string; includeRouteDetails?: boolean },
  ): Promise<ProjectOverviewSnapshot> {
    const groupCtx = await this.resolveGroupContext(repoPath);
    if (groupCtx) {
      return this.getGroupProjectOverviewSnapshot(
        groupCtx.groupRef,
        groupCtx.group,
        groupCtx.members,
        options,
      );
    }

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
    const [savedOverview, existingFlows, subprojects, pairedData, frontendPages] = await Promise.all([
      this.flowStore.getOverview(canonical),
      this.flowStore.listFlows(canonical, currentCommit),
      detectSubprojects(canonical).catch(() => []),
      this.collectPairedRoutes(canonical, backend),
      discoverFrontendPages(canonical).catch(() => []),
    ]);

    const enrichCallers = async (items: CrossEndRoutePair[]) => {
      await Promise.all(
        items.map(async (item) => {
          if (!item.frontend?.fnName) return;
          const callers = await findFrontendApiCallers(
            canonical,
            item.frontend.fnName,
            item.frontend.filePath,
          ).catch(() => []);
          item.frontend.callers = callers.slice(0, 3);
        }),
      );
    };

    return this.buildOverviewSnapshotPayload({
      repoPath: canonical,
      repoName: path.basename(canonical) || canonical,
      indexed: hasIndex,
      savedOverview,
      existingFlows,
      subprojects,
      frontendPages,
      pairedData,
      options,
      enrichCallers,
    });
  }

  /** 采集多文件夹组合项目的跨仓全栈业务侦察快照（各成员子项目、跨仓已配对接口与后台暗线） */
  private async getGroupProjectOverviewSnapshot(
    groupRef: string,
    group: WorkspaceGroup,
    members: ResolvedGroupMember[],
    options?: { moduleFilter?: string; includeRouteDetails?: boolean },
  ): Promise<ProjectOverviewSnapshot> {
    const existing = members.filter((m) => m.exists);
    const memberIndexFlags = await Promise.all(
      existing.map((m) =>
        fs
          .stat(path.join(m.realPath, '.gitnexus'))
          .then((s) => s.isDirectory())
          .catch(() => false),
      ),
    );
    const anyIndexed = memberIndexFlags.some(Boolean);

    let backend: GitNexusBackend | undefined;
    if (anyIndexed) {
      try {
        backend = (await this.getBackend()).backend;
      } catch {
        backend = undefined;
      }
    }

    const currentCommit = anyIndexed ? await this.getIndexedCommit(groupRef) : undefined;
    const [savedOverview, existingFlows, subprojectLists, frontendPageLists, pairedData] =
      await Promise.all([
        this.flowStore.getOverview(groupRef),
        this.flowStore.listFlows(groupRef, currentCommit),
        Promise.all(
          existing.map(async (m) => {
            const subs = await detectSubprojects(m.realPath).catch(() => []);
            return subs.map((s) => ({
              ...s,
              dir: s.dir === '.' ? m.alias : joinMemberRelPath(m.alias, s.dir),
            }));
          }),
        ),
        Promise.all(
          existing.map(async (m) => {
            const groups = await discoverFrontendPages(m.realPath).catch(() => []);
            return groups.map((g) => ({
              dir: g.dir === '.' ? m.alias : joinMemberRelPath(m.alias, g.dir),
              files: g.files,
            }));
          }),
        ),
        this.collectPairedRoutesForGroup(members, backend),
      ]);

    const enrichCallers = async (items: CrossEndRoutePair[]) => {
      await Promise.all(
        items.map(async (item) => {
          if (!item.frontend?.fnName || !item.frontend.filePath) return;
          try {
            const split = splitGroupRelPath(members, item.frontend.filePath);
            if (!split.innerRelPath) return;
            const callers = await findFrontendApiCallers(
              split.member.realPath,
              item.frontend.fnName,
              split.innerRelPath,
            ).catch(() => []);
            item.frontend.callers = callers.slice(0, 3).map((c) => ({
              ...c,
              filePath: joinMemberRelPath(split.member.alias, c.filePath),
            }));
          } catch {
            return;
          }
        }),
      );
    };

    return this.buildOverviewSnapshotPayload({
      repoPath: groupRef,
      repoName: group.name,
      indexed: anyIndexed,
      members: group.folders,
      savedOverview,
      existingFlows,
      subprojects: subprojectLists.flat(),
      frontendPages: frontendPageLists.flat().slice(0, 120),
      pairedData,
      options,
      enrichCallers,
    });
  }

  /** 统一组装侦察快照：先全量统计 moduleBuckets 与覆盖率，再按需过滤与补全调用方 */
  private async buildOverviewSnapshotPayload(params: {
    repoPath: string;
    repoName: string;
    indexed: boolean;
    members?: WorkspaceGroup['folders'];
    savedOverview: ProjectOverviewSnapshot['savedOverview'] | null;
    existingFlows: BusinessFlow[];
    subprojects: ProjectOverviewSnapshot['subprojects'];
    frontendPages: FrontendPageGroup[];
    pairedData: {
      paired: CrossEndRoutePair[];
      frontendOnly: CrossEndRoutePair[];
      backendOnly: CrossEndRoutePair[];
      backgroundEntries: BackgroundEntry[];
    };
    options?: { moduleFilter?: string; includeRouteDetails?: boolean };
    enrichCallers: (items: CrossEndRoutePair[]) => Promise<void>;
  }): Promise<ProjectOverviewSnapshot> {
    const { pairedData, existingFlows, options } = params;
    const { moduleBuckets, coveredEntries } = aggregateOverviewModules(pairedData, existingFlows);

    const moduleFilter = options?.moduleFilter?.trim() || undefined;
    const includeDetails = options?.includeRouteDetails !== false || Boolean(moduleFilter);

    let pairedRoutes: CrossEndRoutePair[] = [];
    let frontendOnlyRoutes: CrossEndRoutePair[] = [];
    let backendOnlyRoutes: CrossEndRoutePair[] = [];
    let backgroundEntries: BackgroundEntry[] = [];
    let truncated = false;

    if (includeDetails) {
      const filterKw = moduleFilter?.toLowerCase();
      const filteredPaired = filterKw
        ? pairedData.paired.filter((p) => routePairMatchesFilter(p, filterKw))
        : pairedData.paired;
      const filteredFeOnly = filterKw
        ? pairedData.frontendOnly.filter((p) => routePairMatchesFilter(p, filterKw))
        : pairedData.frontendOnly;
      const filteredBeOnly = filterKw
        ? pairedData.backendOnly.filter((p) => routePairMatchesFilter(p, filterKw))
        : pairedData.backendOnly;
      const filteredBg = filterKw
        ? pairedData.backgroundEntries.filter((b) => backgroundMatchesFilter(b, filterKw))
        : pairedData.backgroundEntries;

      const detailLimit = moduleFilter ? 200 : 80;
      const callerLimit = moduleFilter ? 200 : 40;
      truncated =
        filteredPaired.length > detailLimit ||
        filteredFeOnly.length > detailLimit ||
        filteredBeOnly.length > detailLimit ||
        filteredBg.length > detailLimit;

      pairedRoutes = filteredPaired.slice(0, detailLimit);
      frontendOnlyRoutes = filteredFeOnly.slice(0, detailLimit);
      backendOnlyRoutes = filteredBeOnly.slice(0, detailLimit);
      backgroundEntries = filteredBg.slice(0, detailLimit);

      await Promise.all([
        params.enrichCallers(pairedRoutes.slice(0, callerLimit)),
        params.enrichCallers(frontendOnlyRoutes.slice(0, callerLimit)),
      ]);
    }

    const totalPairedRoutes = pairedData.paired.length;
    const totalFrontendOnlyRoutes = pairedData.frontendOnly.length;
    const totalBackendOnlyRoutes = pairedData.backendOnly.length;
    const totalBackgroundEntries = pairedData.backgroundEntries.length;
    const outlineFlows = existingFlows.filter((f) => isOutlineFlow(f)).length;
    const inventoryStats: OverviewInventoryStats = {
      totalPairedRoutes,
      totalFrontendOnlyRoutes,
      totalBackendOnlyRoutes,
      totalBackgroundEntries,
      totalUniqueEntries:
        totalPairedRoutes + totalFrontendOnlyRoutes + totalBackendOnlyRoutes + totalBackgroundEntries,
      coveredEntries,
      totalFlows: existingFlows.length,
      detailedFlows: existingFlows.length - outlineFlows,
      outlineFlows,
      truncated,
    };

    return {
      repoPath: params.repoPath,
      repoName: params.repoName,
      indexed: params.indexed,
      ...(params.members ? { members: params.members } : {}),
      ...(params.savedOverview ? { savedOverview: params.savedOverview } : {}),
      subprojects: params.subprojects,
      inventoryStats,
      moduleBuckets,
      ...(params.frontendPages.length > 0 ? { frontendPages: params.frontendPages } : {}),
      ...(moduleFilter ? { appliedModuleFilter: moduleFilter } : {}),
      pairedRoutes,
      frontendOnlyRoutes,
      backendOnlyRoutes,
      backgroundEntries,
      existingFlows: existingFlows.map((f) => ({
        id: f.id,
        title: f.title,
        domainPath: f.domainPath && f.domainPath.length > 0 ? f.domainPath : ['未分组业务'],
        detailLevel: isOutlineFlow(f) ? 'outline' : 'detailed',
        sourceRef: f.sourceRef,
        ...(f.triggerKind ? { triggerKind: f.triggerKind } : {}),
        ...(f.actor ? { actor: f.actor } : {}),
        stepCount: f.steps.length,
        ...(f.stale ? { stale: true } : {}),
      })),
    };
  }
}

const OVERVIEW_STRIP_PREFIX_RE =
  /^\/(?:api\/v\d+|v\d+|api|prod-api|dev-api|admin-api|app-api)(?=\/|$)/i;
const OVERVIEW_CONTAINER_SEGS = new Set([
  'sys',
  'system',
  'admin',
  'manage',
  'biz',
  'portal',
  'common',
  'open',
]);
const OVERVIEW_GENERIC_BG_DIRS = new Set([
  'job',
  'jobs',
  'task',
  'tasks',
  'schedule',
  'scheduled',
  'scheduler',
  'mq',
  'event',
  'events',
  'listener',
  'listeners',
  'consumer',
  'consumers',
  'handler',
  'handlers',
  'cron',
  'src',
  'java',
  'main',
  '.',
]);

/** 剥除常见网关/版本前缀后，从路径或控制器文件名提取稳定的路由模块标识 */
function deriveRouteModuleKey(pair: CrossEndRoutePair): string {
  let clean = (pair.normalizedPath || '/').trim();
  for (let i = 0; i < 3; i += 1) {
    const next = clean.replace(OVERVIEW_STRIP_PREFIX_RE, '');
    if (next === clean) break;
    clean = next || '/';
  }
  const segs = clean
    .split('/')
    .map((s) => s.trim())
    .filter((s) => Boolean(s) && s !== '{param}');
  if (segs.length > 0) {
    if (OVERVIEW_CONTAINER_SEGS.has(segs[0].toLowerCase()) && segs.length > 1) {
      return `${segs[0]}/${segs[1]}`;
    }
    return segs[0];
  }
  const file = pair.backend?.filePath || pair.frontend?.filePath || '';
  if (file) {
    const base = path.posix
      .basename(file.replace(/\\/g, '/'), path.posix.extname(file))
      .replace(/(Controller|Resource|Endpoint|Api|Service)$/i, '');
    if (base) return base;
  }
  return 'root';
}

/** 为后台定时任务或事件消费入口生成独立可见的模块标识 */
function deriveBackgroundModuleKey(bg: BackgroundEntry): string {
  const norm = (bg.filePath || '').replace(/\\/g, '/');
  const dirName = path.posix.basename(path.posix.dirname(norm));
  if (dirName && !OVERVIEW_GENERIC_BG_DIRS.has(dirName.toLowerCase())) {
    return `background/${dirName}`;
  }
  const baseName = path.posix
    .basename(norm, path.posix.extname(norm))
    .replace(/(Job|Task|Handler|Listener|Consumer|Schedule|Scheduler|Controller)$/i, '');
  return `background/${baseName || dirName || 'default'}`;
}

/** 将带或不带 HTTP 方法的路由引用拆分为规范化方法与路径 */
function parseRouteSourceRef(raw: string): { method?: string; path: string } {
  const trimmed = raw.trim();
  const match = trimmed.match(/^(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS|ALL|ANY|API)\s+(.+)$/i);
  if (match) {
    return { method: match[1].toUpperCase(), path: normalizeApiPath(match[2]) };
  }
  return { path: normalizeApiPath(trimmed) };
}

/** 宽松比对两条源码路径是否指向同一文件 */
function isSameOverviewFile(a?: string, b?: string): boolean {
  const normA = (a || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  const normB = (b || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  if (!normA || !normB) return false;
  return normA === normB || normA.endsWith(`/${normB}`) || normB.endsWith(`/${normA}`);
}

/** 判断某条业务路线是否通过源码锚点命中指定文件与函数 */
function flowHasCodeRef(flow: BusinessFlow, filePath?: string, fnName?: string): boolean {
  if (!filePath || !fnName) return false;
  const targetFn = fnName.trim().toLowerCase();
  const checkList = (refs: BusinessFlow['entryRefs']) =>
    (refs || []).some(
      (r) =>
        isSameOverviewFile(r.filePath, filePath) &&
        (r.symbolName || '').trim().toLowerCase() === targetFn,
    );
  if (checkList(flow.entryRefs)) return true;
  return flow.steps.some((s) => checkList(s.codeRefs));
}

/** 判断一条跨端/单端接口是否已被任意已保存业务路线（含骨架）覆盖 */
function isRouteCovered(pair: CrossEndRoutePair, flows: BusinessFlow[]): boolean {
  const candidates = [
    pair.frontend?.route,
    pair.backend?.route,
    `${pair.method} ${pair.normalizedPath}`,
  ]
    .filter((v): v is string => Boolean(v))
    .map(parseRouteSourceRef);

  const pairMethod = pair.method.toUpperCase();
  const wildcardMethod = (m?: string) => !m || m === 'ALL' || m === 'ANY' || m === 'API';

  for (const flow of flows) {
    if (flow.sourceRef && flow.sourceRef !== 'manual') {
      const refParsed = parseRouteSourceRef(flow.sourceRef);
      const methodOk =
        wildcardMethod(refParsed.method) ||
        wildcardMethod(pairMethod) ||
        refParsed.method === pairMethod;
      if (
        methodOk &&
        candidates.some(
          (c) =>
            c.path === refParsed.path ||
            c.path.endsWith(refParsed.path) ||
            refParsed.path.endsWith(c.path),
        )
      ) {
        return true;
      }
    }
    if (
      flowHasCodeRef(flow, pair.backend?.filePath, pair.backend?.fnName) ||
      flowHasCodeRef(flow, pair.frontend?.filePath, pair.frontend?.fnName)
    ) {
      return true;
    }
  }
  return false;
}

/** 判断一条后台定时任务/事件入口是否已被已保存业务路线覆盖 */
function isBackgroundCovered(bg: BackgroundEntry, flows: BusinessFlow[]): boolean {
  const bgName = bg.name.trim().toLowerCase();
  const bgTrigger = bg.trigger.trim().toLowerCase();
  for (const flow of flows) {
    const src = (flow.sourceRef || '').trim().toLowerCase();
    if (src && (src === bgName || src === bgTrigger || src.includes(bgName))) {
      return true;
    }
    if (flowHasCodeRef(flow, bg.filePath, bg.name)) {
      return true;
    }
  }
  return false;
}

/** 判断路由条目是否命中模块筛选条件 */
function routePairMatchesFilter(pair: CrossEndRoutePair, filterKw: string): boolean {
  const key = deriveRouteModuleKey(pair).toLowerCase();
  if (key === filterKw || key.includes(filterKw)) return true;
  const haystacks = [
    pair.normalizedPath,
    pair.frontend?.route,
    pair.frontend?.filePath,
    pair.frontend?.fnName,
    pair.backend?.route,
    pair.backend?.filePath,
    pair.backend?.fnName,
  ];
  return haystacks.some((h) => h && h.toLowerCase().includes(filterKw));
}

/** 判断后台任务条目是否命中模块筛选条件 */
function backgroundMatchesFilter(bg: BackgroundEntry, filterKw: string): boolean {
  const key = deriveBackgroundModuleKey(bg).toLowerCase();
  if (key === filterKw || key.includes(filterKw)) return true;
  return [bg.name, bg.trigger, bg.filePath, bg.kind].some((h) =>
    h.toLowerCase().includes(filterKw),
  );
}

/** 在任何数量截断前聚合全仓模块账本，确保大项目不会丢掉尾部模块与覆盖率统计 */
function aggregateOverviewModules(
  pairedData: {
    paired: CrossEndRoutePair[];
    frontendOnly: CrossEndRoutePair[];
    backendOnly: CrossEndRoutePair[];
    backgroundEntries: BackgroundEntry[];
  },
  existingFlows: BusinessFlow[],
): { moduleBuckets: OverviewModuleBucket[]; coveredEntries: number } {
  interface BucketAcc {
    moduleKey: string;
    files: Set<string>;
    pairedCount: number;
    frontendOnlyCount: number;
    backendOnlyCount: number;
    backgroundCount: number;
    coveredCount: number;
    uncoveredEntries: string[];
    entries: string[];
  }

  const buckets = new Map<string, BucketAcc>();
  let totalCovered = 0;

  const ensureBucket = (moduleKey: string): BucketAcc => {
    let b = buckets.get(moduleKey);
    if (!b) {
      b = {
        moduleKey,
        files: new Set<string>(),
        pairedCount: 0,
        frontendOnlyCount: 0,
        backendOnlyCount: 0,
        backgroundCount: 0,
        coveredCount: 0,
        uncoveredEntries: [],
        entries: [],
      };
      buckets.set(moduleKey, b);
    }
    return b;
  };

  const addRoute = (
    pair: CrossEndRoutePair,
    kind: 'paired' | 'frontendOnly' | 'backendOnly',
    tag: string,
  ) => {
    const b = ensureBucket(deriveRouteModuleKey(pair));
    if (pair.frontend?.filePath) b.files.add(pair.frontend.filePath);
    if (pair.backend?.filePath) b.files.add(pair.backend.filePath);
    if (kind === 'paired') b.pairedCount += 1;
    else if (kind === 'frontendOnly') b.frontendOnlyCount += 1;
    else b.backendOnlyCount += 1;

    const label = `${pair.method} ${pair.normalizedPath} [${tag}]`;
    b.entries.push(label);
    if (isRouteCovered(pair, existingFlows)) {
      b.coveredCount += 1;
      totalCovered += 1;
    } else {
      b.uncoveredEntries.push(label);
    }
  };

  for (const p of pairedData.paired) addRoute(p, 'paired', '全栈');
  for (const p of pairedData.frontendOnly) addRoute(p, 'frontendOnly', '仅前端');
  for (const p of pairedData.backendOnly) addRoute(p, 'backendOnly', '仅后端');

  for (const bg of pairedData.backgroundEntries) {
    const b = ensureBucket(deriveBackgroundModuleKey(bg));
    if (bg.filePath) b.files.add(bg.filePath);
    b.backgroundCount += 1;
    const label = `[${bg.kind}] ${bg.name} (${bg.trigger})`;
    b.entries.push(label);
    if (isBackgroundCovered(bg, existingFlows)) {
      b.coveredCount += 1;
      totalCovered += 1;
    } else {
      b.uncoveredEntries.push(label);
    }
  }

  const moduleBuckets: OverviewModuleBucket[] = Array.from(buckets.values())
    .map((b) => {
      const totalCount =
        b.pairedCount + b.frontendOnlyCount + b.backendOnlyCount + b.backgroundCount;
      const entries =
        b.entries.length > 60
          ? [...b.entries.slice(0, 60), `...等共 ${b.entries.length} 条`]
          : b.entries;
      const uncoveredEntries =
        b.uncoveredEntries.length > 25
          ? [
              ...b.uncoveredEntries.slice(0, 25),
              `...还有 ${b.uncoveredEntries.length - 25} 条未覆盖`,
            ]
          : b.uncoveredEntries;
      return {
        moduleKey: b.moduleKey,
        files: Array.from(b.files).sort().slice(0, 20),
        totalCount,
        pairedCount: b.pairedCount,
        frontendOnlyCount: b.frontendOnlyCount,
        backendOnlyCount: b.backendOnlyCount,
        backgroundCount: b.backgroundCount,
        coveredCount: b.coveredCount,
        uncoveredEntries,
        entries,
      };
    })
    .sort((a, b) => {
      const uncDiff = b.totalCount - b.coveredCount - (a.totalCount - a.coveredCount);
      if (uncDiff !== 0) return uncDiff;
      if (b.totalCount !== a.totalCount) return b.totalCount - a.totalCount;
      return a.moduleKey.localeCompare(b.moduleKey);
    });

  return { moduleBuckets, coveredEntries: totalCovered };
}

/** 路由图构建时过滤测试文件的辅助函数 */
function includeTestInRoute(filePath: string): boolean {
  return !isTestFile(filePath);
}
