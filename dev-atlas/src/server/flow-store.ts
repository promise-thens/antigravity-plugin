import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  buildCodeRefWindow,
  collectRepoDiffHunks,
  evaluateCodeRefWindowAgainstHunks,
  type ParsedGitFileDiff,
} from './git-impact.js';
import { withFileLock, writeJsonAtomic } from './shared-storage.js';
import type {
  AcknowledgeJourneyItemResult,
  AcknowledgeJourneysResult,
  AtlasRevisionResult,
  BusinessCodeRef,
  BusinessDataSource,
  BusinessFlow,
  BusinessFlowCompactItem,
  BusinessFlowDetailLevel,
  BusinessFlowEdge,
  BusinessFlowStep,
  BusinessFlowsStats,
  BusinessJourney,
  BusinessJourneyCategory,
  BusinessJourneyCompactItem,
  BusinessJourneyEdge,
  BusinessJourneyLane,
  BusinessJourneyLaneKind,
  BusinessJourneyNode,
  BusinessJourneyNodeKind,
  BusinessJourneysStats,
  BusinessTriggerKind,
  GetBusinessFlowsResult,
  GetBusinessJourneysResult,
  LinkedBusinessFlowRef,
  ModuleWorkpackFileCluster,
  ModuleWorkpackFlowItem,
  ModuleWorkpackResult,
  ProjectBusinessOverview,
  ProjectModuleNote,
  SaveBusinessFlowsBatchResult,
  SaveBusinessJourneysBatchResult,
  SaveBusinessOutlinesResult,
  StepConfidence,
} from '../shared/protocol.js';
import {
  isGroupRef,
  type ResolvedGroupMember,
  resolveMemberAbsFile,
  splitGroupRelPath,
} from './workspace-resolver.js';

/** 工作区信息解析回调（供组合项目读取可读名称与成员目录映射） */
export type WorkspaceLookup = (
  repoPath: string,
) => Promise<{ name: string; members?: ResolvedGroupMember[] } | null>;

type CodeRefQuery = { symbolUid?: string; symbolName?: string; filePath?: string };

/** 单个仓库对应的功能路线与业务路线持久化文件结构 */
interface RepoFlowsDocument {
  repoPath: string;
  repoName: string;
  updatedAt: string;
  overview?: ProjectBusinessOverview;
  flows: BusinessFlow[];
  /** 跨角色泳道图业务路线集合（兼容扩展字段，旧文件缺省为空） */
  journeys?: BusinessJourney[];
}

/** 写入或更新业务路线时的入参 */
export interface SaveBusinessFlowInput {
  id?: string;
  repoPath: string;
  title: string;
  description: string;
  tags?: string[];
  domainPath?: string[];
  actor?: string;
  triggerKind?: BusinessTriggerKind;
  entryLabel?: string;
  sourceKind: 'process' | 'route' | 'symbol' | 'manual';
  sourceRef: string;
  detailLevel?: BusinessFlowDetailLevel;
  entryRefs?: BusinessCodeRef[];
  anchoredCommit?: string;
  steps: BusinessFlowStep[];
  edges?: BusinessFlowEdge[];
}

/** 批量登记业务骨架时的单条输入 */
export interface SaveBusinessOutlineItem {
  id?: string;
  title: string;
  description: string;
  tags?: string[];
  domainPath: string[];
  actor?: string;
  triggerKind?: BusinessTriggerKind;
  entryLabel?: string;
  sourceKind?: 'process' | 'route' | 'symbol' | 'manual';
  sourceRef: string;
  entryRefs?: BusinessCodeRef[];
}

/** 业务路线查询筛选条件 */
export interface ListBusinessFlowsOptions {
  domain?: string;
  detailLevel?: BusinessFlowDetailLevel;
}

/** 判断业务路线是否仍处于“待深挖骨架”阶段（兼容无 detailLevel 的历史数据） */
export function isOutlineFlow(flow: Pick<BusinessFlow, 'detailLevel' | 'steps'>): boolean {
  return flow.detailLevel === 'outline' || (!flow.detailLevel && flow.steps.length === 0);
}

/** 统计业务路线集合的总数、已深挖数、待深挖数与源码变更数 */
export function summarizeFlowStats(flows: BusinessFlow[]): BusinessFlowsStats {
  let outline = 0;
  let stale = 0;
  for (const flow of flows) {
    if (isOutlineFlow(flow)) outline += 1;
    if (flow.stale) stale += 1;
  }
  return {
    total: flows.length,
    detailed: flows.length - outline,
    outline,
    stale,
  };
}

/** 单条业务路线确认指纹后的返回明细 */
export interface AcknowledgeFlowItemResult {
  id: string;
  title: string;
  hashedFileCount: number;
  missingFiles: string[];
  stillStale: boolean;
}

/** 批量确认业务路线无变更（仅刷新源码指纹）的汇总结果 */
export interface AcknowledgeFlowsResult {
  repoPath: string;
  acknowledged: AcknowledgeFlowItemResult[];
  notFoundIds: string[];
}

/** 业务路线（整体端到端流程 / 可选泳道）保存入参 */
export interface SaveBusinessJourneyInput {
  id?: string;
  repoPath: string;
  title: string;
  description: string;
  category: BusinessJourneyCategory;
  entityName?: string;
  trigger?: string;
  outcome?: string;
  tags?: string[];
  // 泳道定义改为可选；省略时自动归入单一默认整体流程通道
  lanes?: BusinessJourneyLane[];
  // 节点所属泳道改为可选；省略时自动归入默认泳道
  nodes: Array<Omit<BusinessJourneyNode, 'laneId'> & { laneId?: string }>;
  edges?: BusinessJourneyEdge[];
  anchoredCommit?: string;
}

/** 业务路线查询筛选条件 */
export interface ListBusinessJourneysOptions {
  category?: BusinessJourneyCategory;
}

const JOURNEY_CATEGORY_LABELS: Record<BusinessJourneyCategory, string> = {
  main_flow: '端到端主流程',
  entity_lifecycle: '实体生命周期',
  role_journey: '角色旅程',
};

const JOURNEY_LANE_KIND_LABELS: Record<BusinessJourneyLaneKind, string> = {
  actor: '参与角色',
  frontend: '前端交互',
  backend: '后端服务',
  async: '后台/异步',
  external: '外部系统',
  data: '数据/存储',
};

const JOURNEY_NODE_KIND_LABELS: Record<BusinessJourneyNodeKind, string> = {
  start: '触发起点',
  action: '业务环节',
  decision: '判断分支',
  manual: '人工操作',
  async: '异步任务',
  end: '流程终点',
  error: '异常分支',
};

/** 统计业务路线集合的总数、各视角分类数与标脏数 */
export function summarizeJourneyStats(journeys: BusinessJourney[]): BusinessJourneysStats {
  let mainFlow = 0;
  let entityLifecycle = 0;
  let roleJourney = 0;
  let stale = 0;
  for (const j of journeys) {
    if (j.category === 'entity_lifecycle') entityLifecycle += 1;
    else if (j.category === 'role_journey') roleJourney += 1;
    else mainFlow += 1;
    if (j.stale) stale += 1;
  }
  return {
    total: journeys.length,
    mainFlow,
    entityLifecycle,
    roleJourney,
    stale,
  };
}

/** 将完整业务路线投影为轻量摘要，省略 nodes/edges/fileHashes 以节省模型上下文 */
export function toCompactJourney(journey: BusinessJourney): BusinessJourneyCompactItem {
  const linkedFlowIds = new Set<string>();
  for (const node of journey.nodes) {
    for (const fid of node.linkedFlowIds || []) {
      if (fid) linkedFlowIds.add(fid);
    }
  }
  return {
    id: journey.id,
    title: journey.title,
    description: journey.description,
    category: journey.category,
    ...(journey.entityName ? { entityName: journey.entityName } : {}),
    ...(journey.trigger ? { trigger: journey.trigger } : {}),
    ...(journey.outcome ? { outcome: journey.outcome } : {}),
    laneCount: journey.lanes.length,
    nodeCount: journey.nodes.length,
    linkedFlowCount: linkedFlowIds.size,
    ...(journey.stale !== undefined ? { stale: journey.stale } : {}),
    ...(journey.staleReason ? { staleReason: journey.staleReason } : {}),
    ...(journey.staleFlowIds?.length ? { staleFlowIds: journey.staleFlowIds } : {}),
    ...(journey.missingFlowIds?.length ? { missingFlowIds: journey.missingFlowIds } : {}),
    ...(journey.changedFiles?.length ? { changedFiles: journey.changedFiles } : {}),
    ...(journey.changedNodeIds?.length ? { changedNodeIds: journey.changedNodeIds } : {}),
  };
}

/** 按视角分类与关键词过滤已保存的业务路线（覆盖标题、实体、泳道、环节与状态跃迁） */
export function filterJourneysByQuery(
  journeys: BusinessJourney[],
  query?: string,
  options?: ListBusinessJourneysOptions,
): BusinessJourney[] {
  const targetCat = options?.category;
  const kw = query?.trim().toLowerCase();

  return journeys.filter((journey) => {
    if (targetCat && journey.category !== targetCat) return false;
    if (!kw) return true;

    const headerTexts: Array<string | undefined> = [
      journey.title,
      journey.description,
      journey.entityName,
      journey.trigger,
      journey.outcome,
      ...(journey.tags || []),
      ...journey.lanes.flatMap((l) => [l.label, l.description]),
    ];
    if (headerTexts.some((t) => t && t.toLowerCase().includes(kw))) return true;

    return journey.nodes.some((node) => {
      const nodeTexts: Array<string | undefined> = [
        node.title,
        node.summary,
        node.stage,
        node.stateChange,
        node.evidenceNote,
        ...(node.rules || []),
        ...(node.codeRefs || []).flatMap((r) => [r.symbolName, r.filePath]),
      ];
      return nodeTexts.some((t) => t && t.toLowerCase().includes(kw));
    });
  });
}

const VALID_CONFIDENCES = new Set<StepConfidence>(['verified', 'inferred', 'unconfirmed']);

/** 生成「业务域路径::标题」规范化去重键，空域统一回落到「未分组业务」 */
function buildDomainTitleKey(domainPath: string[] | undefined, title: string): string {
  const segs = normalizeDomainSegments(domainPath);
  const domainKey = (segs.length > 0 ? segs : ['未分组业务']).join('/').toLowerCase();
  return `${domainKey}::${title.trim().toLowerCase()}`;
}

/** 将完整业务路线投影为轻量摘要，省略 steps/edges/fileHashes 以节省上下文 */
export function toCompactFlow(flow: BusinessFlow): BusinessFlowCompactItem {
  const segs = normalizeDomainSegments(flow.domainPath);
  const domainPath = segs.length > 0 ? segs : ['未分组业务'];
  const detailLevel: BusinessFlowDetailLevel = isOutlineFlow(flow) ? 'outline' : 'detailed';
  const entryFiles = collectFlowFilePaths(flow.steps, flow.entryRefs);
  const unconfirmedCount = flow.steps.filter((s) => s.confidence === 'unconfirmed').length;

  return {
    id: flow.id,
    title: flow.title,
    description: flow.description,
    domainPath,
    detailLevel,
    ...(flow.actor ? { actor: flow.actor } : {}),
    ...(flow.triggerKind ? { triggerKind: flow.triggerKind } : {}),
    ...(flow.entryLabel ? { entryLabel: flow.entryLabel } : {}),
    sourceKind: flow.sourceKind,
    sourceRef: flow.sourceRef,
    stepCount: flow.steps.length,
    ...(entryFiles.length > 0 ? { entryFiles } : {}),
    ...(unconfirmedCount > 0 ? { unconfirmedCount } : {}),
    ...(flow.stale !== undefined ? { stale: flow.stale } : {}),
    ...(flow.staleReason ? { staleReason: flow.staleReason } : {}),
    ...(flow.changedFiles?.length ? { changedFiles: flow.changedFiles } : {}),
    ...(flow.changedStepIds?.length ? { changedStepIds: flow.changedStepIds } : {}),
  };
}

const TRIGGER_LABELS: Record<BusinessTriggerKind, string> = {
  ui_action: '界面操作',
  api: '接口调用',
  cron: '定时任务',
  event: '事件/消息',
  webhook: '外部回调',
  manual: '手工整理',
};

const CONFIDENCE_LABELS: Record<StepConfidence, string> = {
  verified: '✅ 源码实锤',
  inferred: '💡 合理推断',
  unconfirmed: '⚠️ 待确认',
};

/** 根据规范化路径或组合虚拟标识生成稳定且短小的存储文件名 */
function hashRepoKey(repoPath: string): string {
  const key = isGroupRef(repoPath) ? repoPath.trim() : path.resolve(repoPath);
  return createHash('sha256').update(key).digest('hex').slice(0, 16);
}

/** 转义 Mermaid 节点文案中的特殊字符，防止语法报错 */
function escapeMermaidText(text: string): string {
  return text.replace(/"/g, "'").replace(/[\r\n]+/g, ' ').trim();
}

/** 规范化相对文件路径用于宽松前缀/后缀对比 */
function normalizeRelFile(filePath: string | undefined): string {
  if (!filePath) return '';
  return filePath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').trim();
}

/** 判断两个路径是否指向同一源码文件（支持短路径后缀匹配） */
function isSameSourceFile(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  return a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
}

/** 进程内文件 SHA-256 短路缓存条目（依据 mtimeMs 与 size 双重校验跳过重读磁盘） */
interface FileHashCacheEntry {
  mtimeMs: number;
  size: number;
  hash: string;
}

/** 单次查询期间共享的 Git diff 缓存类型 */
type RepoDiffCacheValue = {
  headDiffs: Map<string, ParsedGitFileDiff>;
  baseDiffs: Map<string, ParsedGitFileDiff> | null;
} | null;

const MAX_FILE_HASH_CACHE_ENTRIES = 4000;

/** 校验源码路径在根目录内且为不超过 4 MiB 的普通文件，返回真实路径与 stat；越界或不可读返回 null */
async function resolveSafeSourceTarget(
  repoPath: string,
  relFile: string,
): Promise<{ realTarget: string; mtimeMs: number; size: number } | null> {
  const norm = normalizeRelFile(relFile);
  if (!norm) return null;
  try {
    const realRoot = await fs.realpath(path.resolve(repoPath));
    const candidate = path.isAbsolute(relFile)
      ? path.resolve(relFile)
      : path.resolve(realRoot, norm);
    const lexicalRel = path.relative(realRoot, candidate);
    if (!lexicalRel || lexicalRel.startsWith('..') || path.isAbsolute(lexicalRel)) {
      return null;
    }
    const realTarget = await fs.realpath(candidate);
    const safeRel = path.relative(realRoot, realTarget);
    if (!safeRel || safeRel.startsWith('..') || path.isAbsolute(safeRel)) {
      return null;
    }
    const st = await fs.stat(realTarget);
    if (!st.isFile() || st.size > 4 * 1024 * 1024) return null;
    return { realTarget, mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return null;
  }
}

/** 校验路径位于仓库根目录下并计算 16 位 SHA-256 指纹（支持进程内 mtimeMs+size 短路缓存） */
async function hashFileIfInsideRepo(
  repoPath: string,
  relFile: string,
  fileHashCache?: Map<string, FileHashCacheEntry>,
): Promise<string | null> {
  const target = await resolveSafeSourceTarget(repoPath, relFile);
  if (!target) return null;

  const cached = fileHashCache?.get(target.realTarget);
  if (cached && cached.mtimeMs === target.mtimeMs && cached.size === target.size) {
    return cached.hash;
  }

  try {
    const buf = await fs.readFile(target.realTarget);
    const hash = createHash('sha256').update(buf).digest('hex').slice(0, 16);
    if (fileHashCache) {
      if (fileHashCache.size >= MAX_FILE_HASH_CACHE_ENTRIES && !fileHashCache.has(target.realTarget)) {
        const oldest = fileHashCache.keys().next().value;
        if (oldest !== undefined) fileHashCache.delete(oldest);
      }
      fileHashCache.set(target.realTarget, {
        mtimeMs: target.mtimeMs,
        size: target.size,
        hash,
      });
    }
    return hash;
  } catch {
    fileHashCache?.delete(target.realTarget);
    return null;
  }
}

/** 判断源码行是否为可忽略的纯空白或单行/块注释行（用于局部代码块指纹去噪） */
function isIgnorableCommentOrBlankLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith('//') || trimmed.startsWith('#')) return true;
  if (trimmed === '*' || trimmed.startsWith('* ') || trimmed.startsWith('*/')) return true;
  if (trimmed.startsWith('/*') && (trimmed.endsWith('*/') || !trimmed.includes('*/'))) return true;
  return false;
}

/** 构建带行号 codeRef 的局部指纹存储键 `<normRelPath>:<line>` */
function buildRefHashKey(normRelPath: string, line: number): string {
  return `${normRelPath}:${Math.floor(line)}`;
}

/** 按锚定行周围窗口（默认 [line-10, line+40]）剔除空白与注释行后计算 16 位局部 SHA-256 指纹 */
function computeWindowRefHashFromLines(
  lines: string[],
  startLine: number,
  endLine: number,
  anchorLine?: number,
): string | null {
  if (lines.length === 0) return null;
  const safeStart = Math.max(1, Math.floor(startLine));
  if (safeStart > lines.length) return null;
  if (anchorLine !== undefined && Math.floor(anchorLine) > lines.length) return null;
  const safeEnd = Math.min(lines.length, Math.max(safeStart, Math.floor(endLine)));

  const normalizedLines: string[] = [];
  for (let lineNo = safeStart; lineNo <= safeEnd; lineNo += 1) {
    const raw = lines[lineNo - 1];
    if (isIgnorableCommentOrBlankLine(raw)) continue;
    normalizedLines.push(raw.trim());
  }
  return createHash('sha256').update(normalizedLines.join('\n')).digest('hex').slice(0, 16);
}

/** 安全读取工作区内单个文件的全部文本行（兼容单仓与组合项目成员） */
async function readWorkspaceFileLines(
  repoPath: string,
  relFile: string,
  members?: ResolvedGroupMember[],
): Promise<string[] | null> {
  const norm = normalizeRelFile(relFile);
  if (!norm) return null;
  let target: { realTarget: string; mtimeMs: number; size: number } | null = null;
  if (members) {
    const matched = await resolveMemberAbsFile(members, norm);
    if (matched) {
      target = await resolveSafeSourceTarget(matched.member.realPath, matched.absPath);
    }
  } else {
    target = await resolveSafeSourceTarget(repoPath, norm);
  }
  if (!target) return null;
  try {
    const content = await fs.readFile(target.realTarget, 'utf8');
    return content.split(/\r?\n/);
  } catch {
    return null;
  }
}

/** 收集流程步骤与入口锚点中的所有代码引用，标注所属 stepId 以便局部去噪与精准定位变更步骤 */
function collectAnnotatedFlowCodeRefs(
  steps: BusinessFlowStep[],
  entryRefs?: BusinessCodeRef[],
): Array<{ stepId: string | null; normPath: string; ref: BusinessCodeRef }> {
  const result: Array<{ stepId: string | null; normPath: string; ref: BusinessCodeRef }> = [];
  for (const step of steps) {
    for (const ref of step.codeRefs || []) {
      const normPath = normalizeRelFile(ref.filePath);
      if (normPath) result.push({ stepId: step.id, normPath, ref });
    }
  }
  for (const ref of entryRefs || []) {
    const normPath = normalizeRelFile(ref.filePath);
    if (normPath) result.push({ stepId: null, normPath, ref });
  }
  return result;
}

/** 从流程锚定提交串中解析指定目录或组合项目成员对应的 commit SHA */
function resolveMemberAnchoredCommit(anchoredCommit: string | undefined, alias?: string): string | undefined {
  const raw = anchoredCommit?.trim();
  if (!raw) return undefined;
  if (alias) {
    for (const part of raw.split(',')) {
      const idx = part.indexOf(':');
      if (idx > 0 && part.slice(0, idx).trim() === alias) {
        return part.slice(idx + 1).trim() || undefined;
      }
    }
    if (raw.includes(':')) return undefined;
  }
  return raw;
}

/** 收集业务路线所有步骤与骨架入口锚定文件的规范化相对路径（去重并排序） */
function collectFlowFilePaths(
  steps: BusinessFlowStep[],
  entryRefs?: BusinessCodeRef[],
): string[] {
  const paths = new Set<string>();
  for (const step of steps) {
    for (const ref of step.codeRefs || []) {
      const norm = normalizeRelFile(ref.filePath);
      if (norm) paths.add(norm);
    }
  }
  for (const ref of entryRefs || []) {
    const norm = normalizeRelFile(ref.filePath);
    if (norm) paths.add(norm);
  }
  return Array.from(paths).sort();
}

/** 清洗代码锚点清单，过滤空路径或空符号名的脏项 */
function normalizeCodeRefs(items: BusinessCodeRef[] | undefined): BusinessCodeRef[] | undefined {
  if (!Array.isArray(items) || items.length === 0) return undefined;
  const cleaned: BusinessCodeRef[] = [];
  for (const ref of items) {
    const symbolName = ref?.symbolName?.trim();
    const filePath = ref?.filePath?.trim();
    if (!symbolName || !filePath) continue;
    cleaned.push({
      ...(ref.symbolUid?.trim() ? { symbolUid: ref.symbolUid.trim() } : {}),
      symbolName,
      filePath,
      ...(typeof ref.line === 'number' && ref.line > 0 ? { line: ref.line } : {}),
      ...(ref.role?.trim() ? { role: ref.role.trim() } : {}),
    });
  }
  return cleaned.length > 0 ? cleaned : undefined;
}

/** 规范化业务域路径段，空值时返回空数组 */
function normalizeDomainSegments(domainPath: string[] | undefined): string[] {
  if (!Array.isArray(domainPath)) return [];
  return domainPath.map((seg) => seg.trim()).filter(Boolean);
}

/** 规范化业务域前缀字符串，用于跨端或过滤对比 */
function normalizeDomainPrefix(domain: string | undefined): string {
  if (!domain) return '';
  return domain
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean)
    .join('/')
    .toLowerCase();
}

/** 对输入 ID 列表去空白并保序去重，避免重复查询或重复返回 */
function dedupeOrderedIds(ids: string[]): string[] {
  const uniqueIds: string[] = [];
  const seen = new Set<string>();
  for (const rawId of ids) {
    const cleanId = rawId.trim();
    if (!cleanId || seen.has(cleanId)) continue;
    seen.add(cleanId);
    uniqueIds.push(cleanId);
  }
  return uniqueIds;
}

/** 收集业务路线所有节点直挂代码锚点的规范化相对路径（去重并排序） */
function collectJourneyFilePaths(nodes: BusinessJourneyNode[]): string[] {
  const paths = new Set<string>();
  for (const node of nodes) {
    for (const ref of node.codeRefs || []) {
      const norm = normalizeRelFile(ref.filePath);
      if (norm) paths.add(norm);
    }
  }
  return Array.from(paths).sort();
}

/** 按仓库工作区批量计算一组相对路径的 16 位 SHA-256 指纹映射 */
async function computeFileHashesForPaths(
  repoPath: string,
  paths: string[],
  members?: ResolvedGroupMember[],
  hashCache?: Map<string, string | null>,
  fileHashCache?: Map<string, FileHashCacheEntry>,
): Promise<Record<string, string> | undefined> {
  if (paths.length === 0) return undefined;

  const hashes: Record<string, string> = {};
  for (const normPath of paths) {
    let digest: string | null = null;
    if (hashCache && hashCache.has(normPath)) {
      digest = hashCache.get(normPath) ?? null;
    } else {
      if (members) {
        const matched = await resolveMemberAbsFile(members, normPath);
        if (matched) {
          digest = await hashFileIfInsideRepo(
            matched.member.realPath,
            matched.absPath,
            fileHashCache,
          );
        }
      } else {
        digest = await hashFileIfInsideRepo(repoPath, normPath, fileHashCache);
      }
      if (hashCache) hashCache.set(normPath, digest);
    }
    if (digest) hashes[normPath] = digest;
  }
  return Object.keys(hashes).length > 0 ? hashes : undefined;
}

/** 批量计算功能路线所有代码锚点文件的当前 SHA-256 指纹映射（兼容单仓与多文件夹组合） */
async function computeFlowFileHashes(
  repoPath: string,
  steps: BusinessFlowStep[],
  members?: ResolvedGroupMember[],
  entryRefs?: BusinessCodeRef[],
  hashCache?: Map<string, string | null>,
  fileHashCache?: Map<string, FileHashCacheEntry>,
): Promise<Record<string, string> | undefined> {
  return computeFileHashesForPaths(
    repoPath,
    collectFlowFilePaths(steps, entryRefs),
    members,
    hashCache,
    fileHashCache,
  );
}

/** 批量计算功能路线带行号 codeRef 的局部代码块窗口指纹（写入 refHashes 供标脏去噪使用） */
async function computeFlowRefHashes(
  repoPath: string,
  steps: BusinessFlowStep[],
  members?: ResolvedGroupMember[],
  entryRefs?: BusinessCodeRef[],
  linesCache?: Map<string, string[] | null>,
): Promise<Record<string, string> | undefined> {
  const annotated = collectAnnotatedFlowCodeRefs(steps, entryRefs);
  const targets = annotated.filter(
    (item): item is { stepId: string | null; normPath: string; ref: BusinessCodeRef & { line: number } } =>
      typeof item.ref.line === 'number' && Number.isFinite(item.ref.line) && item.ref.line > 0,
  );
  if (targets.length === 0) return undefined;

  const localLinesCache = linesCache ?? new Map<string, string[] | null>();
  const refHashes: Record<string, string> = {};
  for (const item of targets) {
    const line = Math.floor(item.ref.line);
    const key = buildRefHashKey(item.normPath, line);
    if (refHashes[key]) continue;

    let lines: string[] | null;
    if (localLinesCache.has(item.normPath)) {
      lines = localLinesCache.get(item.normPath) ?? null;
    } else {
      lines = await readWorkspaceFileLines(repoPath, item.normPath, members);
      localLinesCache.set(item.normPath, lines);
    }
    if (!lines) continue;

    const win = buildCodeRefWindow(line);
    const digest = computeWindowRefHashFromLines(lines, win.startLine, win.endLine, line);
    if (digest) {
      refHashes[key] = digest;
    }
  }

  return Object.keys(refHashes).length > 0 ? refHashes : undefined;
}

/** 清洗非空字符串列表，空数组统一折叠为 undefined 避免脏数据落盘 */
function normalizeTextList(items: string[] | undefined): string[] | undefined {
  if (!Array.isArray(items) || items.length === 0) return undefined;
  const cleaned = items.map((item) => item.trim()).filter(Boolean);
  return cleaned.length > 0 ? cleaned : undefined;
}

/** 清洗步骤取数来源清单（数据表/字典/接口及关键字段、过滤口径） */
function normalizeDataSources(items: BusinessDataSource[] | undefined): BusinessDataSource[] | undefined {
  if (!Array.isArray(items) || items.length === 0) return undefined;
  const cleaned: BusinessDataSource[] = [];
  for (const item of items) {
    const source = item?.source?.trim();
    if (!source) continue;
    const fields = normalizeTextList(item.fields);
    const filter = item.filter?.trim();
    cleaned.push({
      source,
      ...(fields ? { fields } : {}),
      ...(filter ? { filter } : {}),
    });
  }
  return cleaned.length > 0 ? cleaned : undefined;
}

/** 按关键词、业务域及深挖状态过滤已保存的业务路线（覆盖标题、表名、字段、公式、入口锚点与页面联动口径） */
export function filterFlowsByQuery(
  flows: BusinessFlow[],
  query?: string,
  options?: ListBusinessFlowsOptions,
): BusinessFlow[] {
  const domainPrefix = normalizeDomainPrefix(options?.domain);
  const targetDetail = options?.detailLevel;
  const kw = query?.trim().toLowerCase();

  return flows.filter((flow) => {
    if (targetDetail) {
      const level: BusinessFlowDetailLevel = isOutlineFlow(flow) ? 'outline' : 'detailed';
      if (level !== targetDetail) return false;
    }

    if (domainPrefix) {
      const segs = normalizeDomainSegments(flow.domainPath);
      const full = (segs.length > 0 ? segs : ['未分组业务']).join('/').toLowerCase();
      if (full !== domainPrefix && !full.startsWith(`${domainPrefix}/`)) {
        return false;
      }
    }

    if (!kw) return true;

    const flowTexts: Array<string | undefined> = [
      flow.title,
      flow.description,
      flow.actor,
      flow.entryLabel,
      flow.sourceRef,
      ...(flow.domainPath || []),
      ...(flow.tags || []),
      ...(flow.entryRefs || []).flatMap((r) => [r.symbolName, r.filePath]),
    ];
    if (flowTexts.some((t) => t && t.toLowerCase().includes(kw))) return true;

    return flow.steps.some((step) => {
      const stepTexts: Array<string | undefined> = [
        step.title,
        step.summary,
        step.lane,
        step.condition,
        step.formula,
        step.uiEffect,
        step.evidenceNote,
        ...(step.inputs || []),
        ...(step.outputs || []),
        ...(step.rules || []),
        ...(step.dataSources || []).flatMap((ds) => [ds.source, ds.filter, ...(ds.fields || [])]),
        ...(step.codeRefs || []).flatMap((r) => [r.symbolName, r.filePath]),
      ];
      return stepTexts.some((t) => t && t.toLowerCase().includes(kw));
    });
  });
}

/** 将步骤的业务说明、取数口径、公式、规则与页面联动拼接为紧凑可读的 Markdown 单元格内容 */
function formatStepMarkdownCell(step: BusinessFlowStep, includeNoise: boolean): string {
  const parts: string[] = [step.summary];
  if (step.inputs?.length) {
    parts.push(`输入：${step.inputs.map((v) => `\`${v}\``).join('、')}`);
  }
  if (step.outputs?.length) {
    parts.push(`输出：${step.outputs.map((v) => `\`${v}\``).join('、')}`);
  }
  if (step.dataSources?.length) {
    const dsText = step.dataSources
      .map((ds) => {
        const fields = ds.fields?.length ? `（字段：${ds.fields.map((f) => `\`${f}\``).join(', ')}）` : '';
        const filter = ds.filter ? ` [口径：${ds.filter}]` : '';
        return `\`${ds.source}\`${fields}${filter}`;
      })
      .join('；');
    parts.push(`取数来源：${dsText}`);
  }
  if (step.formula) {
    parts.push(`计算公式：\`${step.formula}\``);
  }
  if (step.rules?.length) {
    parts.push(`业务规则：${step.rules.join('；')}`);
  }
  if (step.uiEffect) {
    parts.push(`页面联动：${step.uiEffect}`);
  }
  if (step.condition) {
    parts.push(`条件：${step.condition}`);
  }
  if (includeNoise && step.collapsedNoise?.length) {
    parts.push(`已折叠噪音：${step.collapsedNoise.join(', ')}`);
  }
  return parts.join('<br>');
}

/** 生成单条业务路线的 Mermaid 流程图代码行（单泳道时直接输出扁平流程，不包多余 subgraph） */
function buildJourneyMermaidLines(journey: BusinessJourney): string[] {
  const lines: string[] = ['```mermaid', 'flowchart LR'];
  const nodeIdMap = new Map<string, string>();
  journey.nodes.forEach((node, idx) => {
    nodeIdMap.set(node.id, `N${idx + 1}`);
  });

  if (journey.lanes.length <= 1) {
    // 整体流程无分块模式：直接扁平输出全部环节节点
    for (const node of journey.nodes) {
      const safeNodeId = nodeIdMap.get(node.id) ?? node.id;
      const suffix = node.stateChange ? ` (${node.stateChange})` : '';
      const label = escapeMermaidText(`${node.title}${suffix}`);
      lines.push(`  ${safeNodeId}["${label}"]`);
    }
  } else {
    // 多泳道模式：按角色/端泳道包裹 subgraph 分区
    const nodesByLane = new Map<string, BusinessJourneyNode[]>();
    for (const node of journey.nodes) {
      const arr = nodesByLane.get(node.laneId) ?? [];
      arr.push(node);
      nodesByLane.set(node.laneId, arr);
    }

    journey.lanes.forEach((lane, laneIdx) => {
      const safeLaneId = `L${laneIdx + 1}`;
      const laneNodes = nodesByLane.get(lane.id) ?? [];
      lines.push(`  subgraph ${safeLaneId}["${escapeMermaidText(lane.label)}"]`);
      for (const node of laneNodes) {
        const safeNodeId = nodeIdMap.get(node.id) ?? node.id;
        const suffix = node.stateChange ? ` (${node.stateChange})` : '';
        const label = escapeMermaidText(`${node.title}${suffix}`);
        lines.push(`    ${safeNodeId}["${label}"]`);
      }
      lines.push('  end');
    });
  }

  for (const edge of journey.edges) {
    const fromId = nodeIdMap.get(edge.from);
    const toId = nodeIdMap.get(edge.to);
    if (!fromId || !toId) continue;
    const edgeLabel = edge.label ? `|"${escapeMermaidText(edge.label)}"|` : '';
    const arrow = edge.kind === 'error' || edge.kind === 'async' ? '-.->' : '-->';
    lines.push(`  ${fromId} ${arrow}${edgeLabel} ${toId}`);
  }

  lines.push('```');
  return lines;
}

/** 业务树分组目录嵌套构建节点 */
interface ExportTreeGroup {
  children: Map<string, ExportTreeGroup>;
  flows: BusinessFlow[];
}

/**
 * 业务路线存储器（方案 A 零污染持久化 + 跨宿主共享）：
 * 1. 所有业务路线与项目业务概览默认保存在跨宿主共享目录 `~/.dev-atlas/flows/<repoKey>.json`（Antigravity / Codex / Claude 等共同读写，支持 `--shared-dir` / `DEV_ATLAS_SHARED_DIR` 覆盖），不写入用户代码仓库；
 * 2. 与底层 GitNexus 代码索引分离管理，清理代码索引时默认保留业务资产；
 * 3. 支持过期标脏检测、按代码符号反向反查受影响业务动作，以及导出单条或整仓业务树 Markdown 手册。
 */
export class FlowStore {
  private readonly flowsDir: string;
  private readonly resolveWorkspace?: WorkspaceLookup;
  private writeQueue: Promise<void> = Promise.resolve();
  /** 进程内轻量版本缓存（键为 repoPath，依据 JSON 文件 mtimeMs 与 size 判断是否命中） */
  private readonly revisionCache = new Map<
    string,
    { mtimeMs: number; size: number; result: AtlasRevisionResult }
  >();
  /** 进程内源码文件 SHA-256 短路缓存（mtimeMs 与 size 均未变时直接命中跳过重读磁盘） */
  private readonly fileHashCache = new Map<string, FileHashCacheEntry>();

  constructor(sharedDir: string, resolveWorkspace?: WorkspaceLookup) {
    this.flowsDir = path.join(sharedDir, 'flows');
    this.resolveWorkspace = resolveWorkspace;
  }

  /** 解析工作区可读名称及可选组合项目成员目录列表 */
  private async getWorkspaceContext(
    repoPath: string,
  ): Promise<{ name: string; members?: ResolvedGroupMember[] }> {
    if (this.resolveWorkspace) {
      const resolved = await this.resolveWorkspace(repoPath).catch(() => null);
      if (resolved) return resolved;
    }
    return { name: path.basename(repoPath) || repoPath };
  }

  /** 按工作区类型计算单个锚定文件的 16 位 SHA-256 指纹（接入进程内 mtimeMs+size 短路缓存） */
  private async hashFileInWorkspace(
    repoPath: string,
    relFile: string,
    members?: ResolvedGroupMember[],
  ): Promise<string | null> {
    if (members) {
      const matched = await resolveMemberAbsFile(members, relFile);
      if (!matched) return null;
      return hashFileIfInsideRepo(matched.member.realPath, matched.absPath, this.fileHashCache);
    }
    return hashFileIfInsideRepo(repoPath, relFile, this.fileHashCache);
  }

  /** 创建带单次查询缓存的工作区文件指纹读取器，避免同一批路线重复计算同一文件哈希 */
  private createDiskHashReader(
    repoPath: string,
    members?: ResolvedGroupMember[],
  ): (relPath: string) => Promise<string | null> {
    const cache = new Map<string, string | null>();
    return async (relPath: string): Promise<string | null> => {
      const norm = normalizeRelFile(relPath);
      if (!norm) return null;
      if (!cache.has(norm)) {
        cache.set(norm, await this.hashFileInWorkspace(repoPath, norm, members));
      }
      return cache.get(norm) ?? null;
    };
  }

  /**
   * 创建单次查询复用的标脏去噪检查器：
   * 仅当某流程锚定文件整文件 SHA-256 发生变化且存在 `refHashes` 时，才按需缓存执行一次 `git diff -U0` 与局部指纹校验。
   */
  private createFlowChangeDenoiser(
    repoPath: string,
    members?: ResolvedGroupMember[],
  ): (
    flow: BusinessFlow,
    normPath: string,
  ) => Promise<{ impacted: boolean; impactedStepIds?: Set<string> }> {
    const diffCache = new Map<string, Promise<RepoDiffCacheValue>>();
    const linesCache = new Map<string, string[] | null>();

    const getRepoDiff = (dirPath: string, baseCommit?: string): Promise<RepoDiffCacheValue> => {
      const key = `${dirPath}::${baseCommit || ''}`;
      let pending = diffCache.get(key);
      if (!pending) {
        pending = collectRepoDiffHunks(dirPath, baseCommit).catch(() => null);
        diffCache.set(key, pending);
      }
      return pending;
    };

    const getFileLines = async (normPath: string): Promise<string[] | null> => {
      if (!linesCache.has(normPath)) {
        linesCache.set(normPath, await readWorkspaceFileLines(repoPath, normPath, members));
      }
      return linesCache.get(normPath) ?? null;
    };

    return async (flow, normPath) => {
      const recordedRefHashes = flow.refHashes;
      if (!recordedRefHashes || Object.keys(recordedRefHashes).length === 0) {
        return { impacted: true };
      }

      const refsForFile = collectAnnotatedFlowCodeRefs(flow.steps, flow.entryRefs).filter(
        (item) => item.normPath === normPath,
      );
      if (refsForFile.length === 0) {
        return { impacted: true };
      }

      let gitDir = repoPath;
      let innerRelPath = normPath;
      let baseCommit = resolveMemberAnchoredCommit(flow.anchoredCommit);

      if (members) {
        try {
          const split = splitGroupRelPath(members, normPath);
          if (!split.innerRelPath) return { impacted: true };
          gitDir = split.member.realPath;
          innerRelPath = normalizeRelFile(split.innerRelPath);
          baseCommit = resolveMemberAnchoredCommit(flow.anchoredCommit, split.member.alias);
        } catch {
          return { impacted: true };
        }
      }

      const diffBundle = await getRepoDiff(gitDir, baseCommit);
      if (!diffBundle) {
        return { impacted: true };
      }

      // 若存在有效且不同于 HEAD 的 anchoredCommit 跨提交 diff，优先使用全程 baseDiffs 以完整累加提交间的行号偏移
      const fileDiff =
        diffBundle.baseDiffs !== null
          ? diffBundle.baseDiffs.get(innerRelPath)
          : diffBundle.headDiffs.get(innerRelPath);
      if (!fileDiff || fileDiff.status !== 'modified' || fileDiff.hunks.length === 0) {
        return { impacted: true };
      }

      const lines = await getFileLines(normPath);
      if (!lines) {
        return { impacted: true };
      }

      let anyImpacted = false;
      let allStepsVerifiable = true;
      const impactedStepIds = new Set<string>();

      for (const item of refsForFile) {
        if (typeof item.ref.line !== 'number' || item.ref.line <= 0) {
          anyImpacted = true;
          allStepsVerifiable = false;
          if (item.stepId) impactedStepIds.add(item.stepId);
          continue;
        }
        const key = buildRefHashKey(normPath, item.ref.line);
        const expectedLocalHash = recordedRefHashes[key];
        if (!expectedLocalHash) {
          anyImpacted = true;
          allStepsVerifiable = false;
          if (item.stepId) impactedStepIds.add(item.stepId);
          continue;
        }

        const { impacted: rangeImpacted, lineShift } = evaluateCodeRefWindowAgainstHunks(
          item.ref.line,
          fileDiff.hunks,
        );
        if (rangeImpacted) {
          anyImpacted = true;
          if (item.stepId) impactedStepIds.add(item.stepId);
          continue;
        }

        const win = buildCodeRefWindow(item.ref.line);
        const actualLocalHash = computeWindowRefHashFromLines(
          lines,
          win.startLine + lineShift,
          win.endLine + lineShift,
          item.ref.line + lineShift,
        );
        if (!actualLocalHash || actualLocalHash !== expectedLocalHash) {
          anyImpacted = true;
          if (item.stepId) impactedStepIds.add(item.stepId);
        }
      }

      if (!anyImpacted) {
        return { impacted: false };
      }
      return {
        impacted: true,
        ...(allStepsVerifiable ? { impactedStepIds } : {}),
      };
    };
  }

  /** 读取指定仓库的业务路线文档；不存在时返回空集合 */
  private async readDoc(repoPath: string): Promise<RepoFlowsDocument> {
    const filePath = path.join(this.flowsDir, `${hashRepoKey(repoPath)}.json`);
    try {
      const raw = await fs.readFile(filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<RepoFlowsDocument>;
      const overview =
        parsed.overview && typeof parsed.overview.summary === 'string'
          ? parsed.overview
          : undefined;
      return {
        repoPath: typeof parsed.repoPath === 'string' ? parsed.repoPath : repoPath,
        repoName: typeof parsed.repoName === 'string' ? parsed.repoName : path.basename(repoPath),
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
        ...(overview ? { overview } : {}),
        flows: Array.isArray(parsed.flows) ? parsed.flows : [],
        journeys: Array.isArray(parsed.journeys) ? parsed.journeys : [],
      };
    } catch {
      return {
        repoPath,
        repoName: path.basename(repoPath) || repoPath,
        updatedAt: '',
        flows: [],
        journeys: [],
      };
    }
  }

  /** 串行化单进程内的文档读-改-写任务，避免同进程并发互相覆盖 */
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.writeQueue.then(task, task);
    this.writeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** 统一串行队列 + 跨进程文件锁保护的写事务包装（复用跨宿主共享文件锁） */
  private runLockedWrite<T>(repoPath: string, task: () => Promise<T>): Promise<T> {
    const lockPath = path.join(this.flowsDir, `${hashRepoKey(repoPath)}.json.lock`);
    return this.enqueue(() =>
      withFileLock(lockPath, task, '业务路线数据文件锁等待超时，请稍后重试'),
    );
  }

  /** 原子写入指定仓库的业务路线文档（调用方需处于 enqueue 串行队列内） */
  private async writeDocAtomic(repoPath: string, doc: RepoFlowsDocument): Promise<void> {
    const filePath = path.join(this.flowsDir, `${hashRepoKey(repoPath)}.json`);
    await writeJsonAtomic(filePath, doc);
    // 写入后清理同仓库轻量版本缓存，确保同进程后续查询立即读到最新统计
    this.revisionCache.delete(repoPath);
  }

  /**
   * 扫描所有已保存功能路线/业务路线的仓库摘要，用于在“项目管理”中识别
   * “已删代码索引但仍保留资产”的历史项目。
   */
  async listStoredRepoSummaries(): Promise<
    Array<{
      repoPath: string;
      repoName: string;
      count: number;
      journeyCount: number;
      updatedAt: string;
    }>
  > {
    try {
      const files = await fs.readdir(this.flowsDir);
      const list: Array<{
        repoPath: string;
        repoName: string;
        count: number;
        journeyCount: number;
        updatedAt: string;
      }> = [];
      for (const file of files) {
        if (!file.endsWith('.json')) continue;
        try {
          const raw = await fs.readFile(path.join(this.flowsDir, file), 'utf8');
          const parsed = JSON.parse(raw) as Partial<RepoFlowsDocument>;
          const flowCount = Array.isArray(parsed.flows) ? parsed.flows.length : 0;
          const journeyCount = Array.isArray(parsed.journeys) ? parsed.journeys.length : 0;
          if (
            typeof parsed.repoPath === 'string' &&
            (flowCount > 0 || journeyCount > 0 || parsed.overview)
          ) {
            list.push({
              repoPath: parsed.repoPath,
              repoName:
                typeof parsed.repoName === 'string'
                  ? parsed.repoName
                  : path.basename(parsed.repoPath),
              count: flowCount,
              journeyCount,
              updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
            });
          }
        } catch {
          continue;
        }
      }
      return list;
    } catch {
      return [];
    }
  }

  /** 读取项目的业务概览（帮助新人快速看懂“这项目是干嘛的”） */
  async getOverview(repoPath: string): Promise<ProjectBusinessOverview | null> {
    const doc = await this.readDoc(repoPath);
    return doc.overview ?? null;
  }

  /** 保存或更新项目的业务概览（完整保留已有业务路线列表） */
  async saveOverview(
    repoPath: string,
    input: Omit<ProjectBusinessOverview, 'updatedAt'>,
  ): Promise<ProjectBusinessOverview> {
    return this.runLockedWrite(repoPath, async () => {
      const now = new Date().toISOString();
      const doc = await this.readDoc(repoPath);

      const modules: ProjectModuleNote[] = Array.isArray(input.modules)
        ? input.modules
            .map((m) => ({
              name: m.name.trim(),
              path: m.path.trim(),
              role: m.role,
              ...(m.techStack?.trim() ? { techStack: m.techStack.trim() } : {}),
              summary: m.summary.trim(),
            }))
            .filter((m) => m.name || m.path || m.summary)
        : [];

      const overview: ProjectBusinessOverview = {
        summary: input.summary.trim(),
        problemSolved: input.problemSolved.trim(),
        actors: Array.isArray(input.actors)
          ? input.actors.map((a) => a.trim()).filter(Boolean)
          : [],
        modules,
        updatedAt: now,
      };

      const ctx = await this.getWorkspaceContext(repoPath);
      await this.writeDocAtomic(repoPath, {
        ...doc,
        repoPath,
        repoName: ctx.name || doc.repoName || path.basename(repoPath) || repoPath,
        updatedAt: now,
        overview,
      });

      return overview;
    });
  }

  /**
   * 为单条功能路线实时计算文件级与局部窗口精准标脏状态：
   * - 文件缺失时严格标黄；
   * - 记录 `fileHashes` 且文件内容变化时，若同时记录了 `refHashes` 并可确认所有锚定行区间外改动且局部指纹一致，则去噪不标黄；
   * - 无法判定（非 Git 仓、无行号、区间重合或局部指纹变化）时保守标黄兜底，绝不错漏；
   * - 同步输出 `changedFiles` 与 `changedStepIds`，供导图标黄与局部增量同步使用。
   */
  private async enrichFlow(
    flow: BusinessFlow,
    repoExists: boolean,
    currentIndexedCommit: string | undefined,
    getDiskHash: (relPath: string) => Promise<string | null>,
    denoiseModifiedFile?: (
      flow: BusinessFlow,
      normPath: string,
    ) => Promise<{ impacted: boolean; impactedStepIds?: Set<string> }>,
  ): Promise<BusinessFlow> {
    const reasons: string[] = [];
    const changedFileSet = new Set<string>();
    const fullFileFallbackSet = new Set<string>();
    const verifiedImpactedStepIds = new Set<string>();
    const modifiedFiles: string[] = [];
    const missingFiles: string[] = [];
    const recordedHashes = flow.fileHashes;
    const hasRecordedHashes = Boolean(recordedHashes && Object.keys(recordedHashes).length > 0);

    // 收集本条业务所有步骤与骨架入口锚定的规范化文件集合
    const stepFiles = new Set<string>(collectFlowFilePaths(flow.steps, flow.entryRefs));

    if (hasRecordedHashes && recordedHashes) {
      if (repoExists) {
        const filesToCheck = Array.from(
          new Set([...Object.keys(recordedHashes), ...stepFiles]),
        ).sort();
        for (const normPath of filesToCheck) {
          const diskHash = await getDiskHash(normPath);
          if (diskHash === null) {
            missingFiles.push(normPath);
            changedFileSet.add(normPath);
            fullFileFallbackSet.add(normPath);
          } else if (recordedHashes[normPath] !== undefined && diskHash !== recordedHashes[normPath]) {
            if (denoiseModifiedFile) {
              const verdict = await denoiseModifiedFile(flow, normPath);
              if (!verdict.impacted) {
                // 改动未波及本路线任何锚定行窗口且局部指纹一致：静默去噪，不计入标脏
                continue;
              }
              if (verdict.impactedStepIds) {
                for (const sid of verdict.impactedStepIds) {
                  verifiedImpactedStepIds.add(sid);
                }
              } else {
                fullFileFallbackSet.add(normPath);
              }
            } else {
              fullFileFallbackSet.add(normPath);
            }
            modifiedFiles.push(normPath);
            changedFileSet.add(normPath);
          }
        }
      }
    } else {
      // 兼容未记录 fileHashes 的早期数据：按全仓 commit 与磁盘文件存在性判断
      if (
        currentIndexedCommit &&
        flow.anchoredCommit &&
        flow.anchoredCommit !== currentIndexedCommit
      ) {
        reasons.push(
          `代码索引已更新（路线基于 ${flow.anchoredCommit.slice(0, 7)}，当前为 ${currentIndexedCommit.slice(0, 7)}）`,
        );
      }
      if (repoExists) {
        for (const normPath of stepFiles) {
          const diskHash = await getDiskHash(normPath);
          if (diskHash === null) {
            missingFiles.push(normPath);
            changedFileSet.add(normPath);
            fullFileFallbackSet.add(normPath);
          }
        }
      }
    }

    if (modifiedFiles.length > 0) {
      const preview = modifiedFiles.slice(0, 2).map((p) => path.posix.basename(p)).join('、');
      reasons.push(
        `关联源码已变更：${preview}${modifiedFiles.length > 2 ? ` 等 ${modifiedFiles.length} 个文件` : ''}`,
      );
    }
    if (missingFiles.length > 0) {
      const preview = missingFiles.slice(0, 2).map((p) => path.posix.basename(p)).join('、');
      reasons.push(
        `锚定源码文件缺失：${preview}${missingFiles.length > 2 ? ` 等 ${missingFiles.length} 个` : ''}`,
      );
    }

    const changedFiles = Array.from(changedFileSet);
    const changedStepIds = flow.steps
      .filter(
        (s) =>
          verifiedImpactedStepIds.has(s.id) ||
          (s.codeRefs || []).some((r) => fullFileFallbackSet.has(normalizeRelFile(r.filePath))),
      )
      .map((s) => s.id);
    const detailLevel: BusinessFlowDetailLevel = isOutlineFlow(flow) ? 'outline' : 'detailed';

    return {
      ...flow,
      detailLevel,
      stale: reasons.length > 0,
      ...(reasons.length > 0 ? { staleReason: reasons.join('；') } : {}),
      ...(changedFiles.length > 0 ? { changedFiles } : {}),
      ...(changedStepIds.length > 0 ? { changedStepIds } : {}),
    };
  }

  /**
   * 列出指定仓库的所有业务路线，并实时执行文件级精准标脏（接入缓存与局部指纹去噪）
   */
  async listFlows(
    repoPath: string,
    currentIndexedCommit?: string,
    query?: string,
    options?: ListBusinessFlowsOptions,
  ): Promise<BusinessFlow[]> {
    const doc = await this.readDoc(repoPath);
    const ctx = await this.getWorkspaceContext(repoPath);
    const enriched: BusinessFlow[] = [];

    const repoExists = await this.checkWorkspaceExists(repoPath, ctx.members);
    const getDiskHash = this.createDiskHashReader(repoPath, ctx.members);
    const denoiseModifiedFile = this.createFlowChangeDenoiser(repoPath, ctx.members);

    for (const flow of doc.flows) {
      enriched.push(
        await this.enrichFlow(
          flow,
          repoExists,
          currentIndexedCommit,
          getDiskHash,
          denoiseModifiedFile,
        ),
      );
    }

    const sorted = enriched.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return filterFlowsByQuery(sorted, query, options);
  }

  /**
   * 超轻量读取指定仓库的业务资产版本号与统计快照（< 1ms）：
   * 仅对 flows/<hash>.json 执行 fs.stat，mtimeMs + size 未变时直接命中进程内缓存；
   * 绝不读取业务源码或计算源码 SHA-256。
   */
  async getRevision(repoPath: string): Promise<AtlasRevisionResult> {
    const filePath = path.join(this.flowsDir, `${hashRepoKey(repoPath)}.json`);
    const stat = await fs.stat(filePath).catch(() => null);
    if (!stat || !stat.isFile()) {
      this.revisionCache.delete(repoPath);
      return {
        repoPath,
        revision: 'empty',
        updatedAt: '',
        flowStats: { total: 0, detailed: 0, outline: 0, stale: 0 },
        journeyStats: { total: 0, mainFlow: 0, entityLifecycle: 0, roleJourney: 0, stale: 0 },
      };
    }

    const cached = this.revisionCache.get(repoPath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.result;
    }

    const doc = await this.readDoc(repoPath);
    const updatedAt = doc.updatedAt || new Date(stat.mtimeMs).toISOString();
    const result: AtlasRevisionResult = {
      repoPath,
      revision: `${stat.mtimeMs}:${stat.size}:${updatedAt}`,
      updatedAt,
      flowStats: summarizeFlowStats(doc.flows),
      journeyStats: summarizeJourneyStats(doc.journeys || []),
    };

    // 限制缓存上限，防止长期运行中缓存条目无限增长
    if (this.revisionCache.size >= 200 && !this.revisionCache.has(repoPath)) {
      const oldestKey = this.revisionCache.keys().next().value;
      if (oldestKey !== undefined) this.revisionCache.delete(oldestKey);
    }
    this.revisionCache.set(repoPath, {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      result,
    });
    return result;
  }

  /** 读取指定仓库各深挖状态数量与同域待深挖列表（仅读 JSON 元数据，不重算文件哈希） */
  async getFlowProgress(
    repoPath: string,
    domainPath?: string[],
  ): Promise<{
    total: number;
    detailed: number;
    outline: number;
    remainingInDomain: Array<{ id: string; title: string }>;
  }> {
    const doc = await this.readDoc(repoPath);
    let outline = 0;
    const targetPrefix = normalizeDomainPrefix(normalizeDomainSegments(domainPath).join('/'));
    const remainingInDomain: Array<{ id: string; title: string }> = [];

    for (const flow of doc.flows) {
      if (!isOutlineFlow(flow)) continue;
      outline += 1;
      if (targetPrefix && remainingInDomain.length < 5) {
        const segs = normalizeDomainSegments(flow.domainPath);
        const full = (segs.length > 0 ? segs : ['未分组业务']).join('/').toLowerCase();
        if (full === targetPrefix || full.startsWith(`${targetPrefix}/`)) {
          remainingInDomain.push({ id: flow.id, title: flow.title });
        }
      }
    }

    return {
      total: doc.flows.length,
      detailed: doc.flows.length - outline,
      outline,
      remainingInDomain,
    };
  }

  /** 获取单条业务路线（带实时标脏检测） */
  async getFlow(
    repoPath: string,
    flowId: string,
    currentIndexedCommit?: string,
  ): Promise<BusinessFlow | null> {
    const { flows } = await this.getFlowsByIds(repoPath, [flowId], currentIndexedCommit);
    return flows[0] ?? null;
  }

  /**
   * 按 ID 列表精准读取功能路线完整明细（去重并保留传入顺序，记录未命中的 missingIds），
   * 仅对命中的条目计算实时标脏状态与文件哈希，避免全仓扫描浪费 I/O。
   */
  async getFlowsByIds(
    repoPath: string,
    flowIds: string[],
    currentIndexedCommit?: string,
  ): Promise<GetBusinessFlowsResult> {
    const uniqueIds = dedupeOrderedIds(flowIds);
    if (uniqueIds.length === 0) {
      return { repoPath, flows: [], missingIds: [] };
    }

    const [doc, ctx] = await Promise.all([
      this.readDoc(repoPath),
      this.getWorkspaceContext(repoPath),
    ]);
    const rawById = new Map<string, BusinessFlow>();
    for (const flow of doc.flows) {
      if (!rawById.has(flow.id)) rawById.set(flow.id, flow);
    }

    const matchedRaw: BusinessFlow[] = [];
    const missingIds: string[] = [];
    for (const id of uniqueIds) {
      const found = rawById.get(id);
      if (found) matchedRaw.push(found);
      else missingIds.push(id);
    }

    if (matchedRaw.length === 0) {
      return { repoPath, flows: [], missingIds };
    }

    const repoExists = await this.checkWorkspaceExists(repoPath, ctx.members);
    const getDiskHash = this.createDiskHashReader(repoPath, ctx.members);
    const denoiseModifiedFile = this.createFlowChangeDenoiser(repoPath, ctx.members);
    const flows: BusinessFlow[] = [];
    for (const flow of matchedRaw) {
      flows.push(
        await this.enrichFlow(
          flow,
          repoExists,
          currentIndexedCommit,
          getDiskHash,
          denoiseModifiedFile,
        ),
      );
    }

    return { repoPath, flows, missingIds };
  }

  /**
   * 按代码锚点反向查询“修改该函数会影响哪些业务动作”：
   * 支持按 `symbolUid` 精确命中，或按 `filePath + symbolName` 匹配（未传函数名时按文件匹配）。
   */
  findFlowsByCodeRef(repoPath: string, query: CodeRefQuery): Promise<LinkedBusinessFlowRef[]> {
    return this.findFlowsByCodeRefs(repoPath, [query]);
  }

  /** 一张图内的节点共读一份业务文档，按节点顺序保留每个命中步骤或待深挖骨架入口的首次出现。 */
  async findFlowsByCodeRefs(repoPath: string, queries: CodeRefQuery[]): Promise<LinkedBusinessFlowRef[]> {
    if (!queries.length) return [];
    const doc = await this.readDoc(repoPath);
    const hits: LinkedBusinessFlowRef[] = [];
    const seen = new Set<string>();
    const matchedFlowIds = new Set<string>();

    const parsedQueries = queries
      .map((q) => ({
        uid: q.symbolUid?.trim(),
        name: q.symbolName?.trim().toLowerCase(),
        file: normalizeRelFile(q.filePath),
      }))
      .filter((q) => Boolean(q.uid || q.name || q.file));

    if (parsedQueries.length === 0) return [];

    const matchesRef = (
      ref: BusinessCodeRef,
      q: { uid?: string; name?: string; file: string },
    ): boolean => {
      if (q.uid && ref.symbolUid === q.uid) return true;
      if (!q.file && !q.name) return false;
      if (q.name && (ref.symbolName || '').trim().toLowerCase() !== q.name) return false;
      return !q.file || isSameSourceFile(normalizeRelFile(ref.filePath), q.file);
    };

    // 先匹配已深挖步骤的代码锚点
    for (const q of parsedQueries) {
      for (const flow of doc.flows) {
        const domainPath =
          Array.isArray(flow.domainPath) && flow.domainPath.length ? flow.domainPath : ['未分组业务'];
        for (const step of flow.steps) {
          const key = `${flow.id}::${step.id}`;
          if (seen.has(key)) continue;
          if (!(step.codeRefs || []).some((ref) => matchesRef(ref, q))) continue;
          seen.add(key);
          matchedFlowIds.add(flow.id);
          hits.push({
            flowId: flow.id,
            title: flow.title,
            domainPath,
            stepId: step.id,
            stepTitle: step.title,
            ...(flow.triggerKind ? { triggerKind: flow.triggerKind } : {}),
          });
        }
      }
    }

    // 未在具体步骤命中时，回退匹配骨架入口锚点 entryRefs
    for (const q of parsedQueries) {
      for (const flow of doc.flows) {
        if (matchedFlowIds.has(flow.id)) continue;
        if (!(flow.entryRefs || []).some((ref) => matchesRef(ref, q))) continue;
        matchedFlowIds.add(flow.id);
        hits.push({
          flowId: flow.id,
          title: flow.title,
          domainPath:
            Array.isArray(flow.domainPath) && flow.domainPath.length ? flow.domainPath : ['未分组业务'],
          stepId: '',
          stepTitle: '待深挖骨架',
          ...(flow.triggerKind ? { triggerKind: flow.triggerKind } : {}),
        });
      }
    }

    return hits;
  }

  /** 将输入标准化为可落盘的 BusinessFlow，供单条保存与批量保存共用 */
  private async buildNormalizedFlow(
    input: SaveBusinessFlowInput,
    existing: BusinessFlow | undefined,
    ctx: { name: string; members?: ResolvedGroupMember[] },
    now: string,
    hashCache?: Map<string, string | null>,
    linesCache?: Map<string, string[] | null>,
  ): Promise<BusinessFlow> {
    const normalizedSteps: BusinessFlowStep[] = input.steps.map((step, index) => {
      const confidence =
        step.confidence && VALID_CONFIDENCES.has(step.confidence) ? step.confidence : undefined;
      const collapsedNoise = normalizeTextList(step.collapsedNoise);
      const dataSources = normalizeDataSources(step.dataSources);
      const inputs = normalizeTextList(step.inputs);
      const outputs = normalizeTextList(step.outputs);
      const rules = normalizeTextList(step.rules);
      const formula = step.formula?.trim();
      const uiEffect = step.uiEffect?.trim();
      return {
        id: step.id?.trim() || `step-${index + 1}`,
        title: step.title.trim(),
        summary: step.summary.trim(),
        ...(step.lane?.trim() ? { lane: step.lane.trim() } : {}),
        ...(step.condition?.trim() ? { condition: step.condition.trim() } : {}),
        ...(step.isErrorPath ? { isErrorPath: true } : {}),
        ...(collapsedNoise ? { collapsedNoise } : {}),
        ...(dataSources ? { dataSources } : {}),
        ...(inputs ? { inputs } : {}),
        ...(outputs ? { outputs } : {}),
        ...(formula ? { formula } : {}),
        ...(rules ? { rules } : {}),
        ...(uiEffect ? { uiEffect } : {}),
        ...(confidence ? { confidence } : {}),
        ...(step.evidenceNote?.trim() ? { evidenceNote: step.evidenceNote.trim() } : {}),
        codeRefs: Array.isArray(step.codeRefs) ? step.codeRefs : [],
      };
    });

    let edges: BusinessFlowEdge[] =
      Array.isArray(input.edges) && input.edges.length > 0
        ? input.edges
        : normalizedSteps.slice(0, -1).map((step, i) => ({
            from: step.id,
            to: normalizedSteps[i + 1].id,
            kind: normalizedSteps[i + 1].isErrorPath ? 'error' : 'normal',
          }));

    // 过滤掉指向不存在步骤 ID 的悬空边
    const validIds = new Set(normalizedSteps.map((s) => s.id));
    edges = edges.filter((e) => validIds.has(e.from) && validIds.has(e.to));

    const domainPath = normalizeDomainSegments(input.domainPath);
    const entryRefs =
      input.entryRefs !== undefined ? normalizeCodeRefs(input.entryRefs) : existing?.entryRefs;
    const detailLevel: BusinessFlowDetailLevel =
      input.detailLevel ?? (normalizedSteps.length === 0 ? 'outline' : 'detailed');

    const [fileHashes, refHashes] = await Promise.all([
      computeFlowFileHashes(
        input.repoPath,
        normalizedSteps,
        ctx.members,
        entryRefs,
        hashCache,
        this.fileHashCache,
      ),
      computeFlowRefHashes(
        input.repoPath,
        normalizedSteps,
        ctx.members,
        entryRefs,
        linesCache,
      ),
    ]);

    return {
      id: existing?.id ?? (input.id?.trim() || randomUUID()),
      repoPath: input.repoPath,
      title: input.title.trim(),
      description: input.description.trim(),
      tags: Array.isArray(input.tags)
        ? input.tags.map((t) => t.trim()).filter(Boolean)
        : [],
      ...(domainPath.length > 0 ? { domainPath } : {}),
      ...(input.actor?.trim() ? { actor: input.actor.trim() } : {}),
      ...(input.triggerKind ? { triggerKind: input.triggerKind } : {}),
      ...(input.entryLabel?.trim() ? { entryLabel: input.entryLabel.trim() } : {}),
      sourceKind: input.sourceKind,
      sourceRef: input.sourceRef,
      detailLevel,
      ...(entryRefs && entryRefs.length > 0 ? { entryRefs } : {}),
      ...(input.anchoredCommit ? { anchoredCommit: input.anchoredCommit } : {}),
      ...(fileHashes ? { fileHashes } : {}),
      ...(refHashes ? { refHashes } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      steps: normalizedSteps,
      edges,
    };
  }

  /** 按顶层业务域统计仍处于待深挖状态的骨架数量（按数量降序、域名升序） */
  private summarizeRemainingDomains(
    flows: BusinessFlow[],
  ): Array<{ domain: string; outlineCount: number }> {
    const counts = new Map<string, number>();
    for (const flow of flows) {
      if (!isOutlineFlow(flow)) continue;
      const top = normalizeDomainSegments(flow.domainPath)[0] || '未分组业务';
      counts.set(top, (counts.get(top) ?? 0) + 1);
    }
    return Array.from(counts.entries())
      .map(([domain, outlineCount]) => ({ domain, outlineCount }))
      .sort((a, b) => b.outlineCount - a.outlineCount || a.domain.localeCompare(b.domain, 'zh-CN'));
  }

  /** 保存或更新一条业务路线；若未传 edges 则按步骤顺序自动串联，携带步骤保存时自动升级为 detailed */
  async saveFlow(input: SaveBusinessFlowInput): Promise<BusinessFlow> {
    return this.runLockedWrite(input.repoPath, async () => {
      const now = new Date().toISOString();
      const doc = await this.readDoc(input.repoPath);
      const existing = input.id ? doc.flows.find((f) => f.id === input.id) : undefined;
      const ctx = await this.getWorkspaceContext(input.repoPath);
      const saved = await this.buildNormalizedFlow(input, existing, ctx, now);

      const nextFlows = existing
        ? doc.flows.map((item) => (item.id === saved.id ? saved : item))
        : [saved, ...doc.flows];

      await this.writeDocAtomic(input.repoPath, {
        repoPath: input.repoPath,
        repoName: ctx.name || path.basename(input.repoPath) || input.repoPath,
        updatedAt: now,
        ...(doc.overview ? { overview: doc.overview } : {}),
        flows: nextFlows,
        ...(doc.journeys?.length ? { journeys: doc.journeys } : {}),
      });

      return saved;
    });
  }

  /**
   * 批量保存或升级已深挖的业务路线（单次跨进程锁事务 + 共享哈希缓存 + 极简回执）：
   * - 优先按 id 原地更新；未传 id 时仅匹配同域同名的 outline 骨架原地升级，绝不误覆盖已 detailed 路线；
   * - 返回极简保存摘要、总进度与剩余待挖域队列，避免大 JSON 回显撑爆模型上下文。
   */
  async saveFlowsBatch(
    repoPath: string,
    items: Array<Omit<SaveBusinessFlowInput, 'repoPath' | 'anchoredCommit'>>,
    anchoredCommit?: string,
  ): Promise<SaveBusinessFlowsBatchResult> {
    return this.runLockedWrite(repoPath, async () => {
      const now = new Date().toISOString();
      const doc = await this.readDoc(repoPath);
      const ctx = await this.getWorkspaceContext(repoPath);
      const hashCache = new Map<string, string | null>();
      const linesCache = new Map<string, string[] | null>();
      const workingFlows = [...doc.flows];
      const savedSummary: SaveBusinessFlowsBatchResult['saved'] = [];

      for (const item of items) {
        const reqId = item.id?.trim();
        let matchIdx = reqId ? workingFlows.findIndex((f) => f.id === reqId) : -1;
        if (matchIdx < 0 && !reqId) {
          const targetKey = buildDomainTitleKey(item.domainPath, item.title);
          matchIdx = workingFlows.findIndex(
            (f) => isOutlineFlow(f) && buildDomainTitleKey(f.domainPath, f.title) === targetKey,
          );
        }

        const existing = matchIdx >= 0 ? workingFlows[matchIdx] : undefined;
        const wasOutline = Boolean(existing && isOutlineFlow(existing));
        const saved = await this.buildNormalizedFlow(
          {
            ...item,
            repoPath,
            ...(anchoredCommit ? { anchoredCommit } : {}),
          },
          existing,
          ctx,
          now,
          hashCache,
          linesCache,
        );

        if (matchIdx >= 0) {
          workingFlows[matchIdx] = saved;
        } else {
          workingFlows.unshift(saved);
        }

        const domainSegs = normalizeDomainSegments(saved.domainPath);
        savedSummary.push({
          id: saved.id,
          title: saved.title,
          domainPath: domainSegs.length > 0 ? domainSegs : ['未分组业务'],
          detailLevel: isOutlineFlow(saved) ? 'outline' : 'detailed',
          stepCount: saved.steps.length,
          upgradedFromOutline: wasOutline && !isOutlineFlow(saved),
        });
      }

      if (items.length > 0) {
        await this.writeDocAtomic(repoPath, {
          repoPath,
          repoName: ctx.name || doc.repoName || path.basename(repoPath) || repoPath,
          updatedAt: now,
          ...(doc.overview ? { overview: doc.overview } : {}),
          flows: workingFlows,
          ...(doc.journeys?.length ? { journeys: doc.journeys } : {}),
        });
      }

      const rawStats = summarizeFlowStats(workingFlows);
      return {
        repoPath,
        saved: savedSummary,
        stats: {
          total: rawStats.total,
          detailed: rawStats.detailed,
          outline: rawStats.outline,
        },
        remainingDomains: this.summarizeRemainingDomains(workingFlows),
      };
    });
  }

  /**
   * 为干净上下文子代理或无状态串行续挖提供单模块工作包（仅读 JSON 元数据，不重算文件哈希）：
   * - 省略 domain 时自动领取待挖条目最多的顶层业务域；
   * - 将本批待深挖路线依赖的源码文件按引用频次聚类排序，便于子代理一次性通读共享文件。
   */
  async getModuleWorkpack(
    repoPath: string,
    options?: { domain?: string; detailLevel?: 'outline' | 'all'; maxFlows?: number },
  ): Promise<ModuleWorkpackResult> {
    const doc = await this.readDoc(repoPath);
    const rawStats = summarizeFlowStats(doc.flows);

    // 汇总各顶层业务域的待深挖数与总条目数
    const domainAgg = new Map<string, { outlineCount: number; totalCount: number }>();
    for (const flow of doc.flows) {
      const top = normalizeDomainSegments(flow.domainPath)[0] || '未分组业务';
      const entry = domainAgg.get(top) ?? { outlineCount: 0, totalCount: 0 };
      entry.totalCount += 1;
      if (isOutlineFlow(flow)) entry.outlineCount += 1;
      domainAgg.set(top, entry);
    }

    const pendingDomains = Array.from(domainAgg.entries())
      .filter(([, counts]) => counts.outlineCount > 0)
      .map(([domain, counts]) => ({ domain, ...counts }))
      .sort((a, b) => b.outlineCount - a.outlineCount || a.domain.localeCompare(b.domain, 'zh-CN'));

    const explicitSegs = options?.domain?.trim()
      ? normalizeDomainSegments(options.domain.split('/'))
      : [];
    const selectedDomain =
      explicitSegs.length > 0 ? explicitSegs.join('/') : (pendingDomains[0]?.domain ?? null);

    const overview = doc.overview
      ? {
          summary: doc.overview.summary,
          problemSolved: doc.overview.problemSolved,
          actors: doc.overview.actors,
        }
      : undefined;

    if (!selectedDomain) {
      return {
        repoPath,
        selectedDomain: null,
        ...(overview ? { overview } : {}),
        stats: {
          total: rawStats.total,
          detailed: rawStats.detailed,
          outline: rawStats.outline,
        },
        pendingDomains,
        totalMatchingInDomain: 0,
        hasMoreInDomain: false,
        existingDetailedTitles: [],
        flows: [],
        clusteredFiles: [],
      };
    }

    const targetPrefix = selectedDomain.toLowerCase();
    const domainFlows = doc.flows.filter((flow) => {
      const segs = normalizeDomainSegments(flow.domainPath);
      const full = (segs.length > 0 ? segs : ['未分组业务']).join('/').toLowerCase();
      return full === targetPrefix || full.startsWith(`${targetPrefix}/`);
    });

    const existingDetailedTitles = domainFlows
      .filter((f) => !isOutlineFlow(f))
      .map((f) => f.title)
      .slice(0, 50);

    // 若本域内待挖项跨越至少 2 个二级子域，返回子域统计方便超大模块二次拆批
    const subDomainCounts = new Map<string, number>();
    for (const flow of domainFlows) {
      if (!isOutlineFlow(flow)) continue;
      const segs = normalizeDomainSegments(flow.domainPath);
      const subKey = (segs.length >= 2 ? segs.slice(0, 2) : segs.length > 0 ? segs : ['未分组业务']).join('/');
      subDomainCounts.set(subKey, (subDomainCounts.get(subKey) ?? 0) + 1);
    }
    const subDomains =
      subDomainCounts.size >= 2
        ? Array.from(subDomainCounts.entries())
            .map(([domain, outlineCount]) => ({ domain, outlineCount }))
            .sort((a, b) => b.outlineCount - a.outlineCount || a.domain.localeCompare(b.domain, 'zh-CN'))
        : undefined;

    const targetLevel = options?.detailLevel ?? 'outline';
    const matching = targetLevel === 'all' ? domainFlows : domainFlows.filter(isOutlineFlow);
    const maxFlows = Math.max(1, Math.min(50, Math.floor(options?.maxFlows ?? 25)));
    const sliced = matching.slice(0, maxFlows);

    const workFlows: ModuleWorkpackFlowItem[] = sliced.map((flow) => {
      const segs = normalizeDomainSegments(flow.domainPath);
      return {
        id: flow.id,
        title: flow.title,
        description: flow.description,
        domainPath: segs.length > 0 ? segs : ['未分组业务'],
        detailLevel: isOutlineFlow(flow) ? 'outline' : 'detailed',
        ...(flow.actor ? { actor: flow.actor } : {}),
        ...(flow.triggerKind ? { triggerKind: flow.triggerKind } : {}),
        ...(flow.entryLabel ? { entryLabel: flow.entryLabel } : {}),
        sourceKind: flow.sourceKind,
        sourceRef: flow.sourceRef,
        ...(flow.entryRefs?.length ? { entryRefs: flow.entryRefs } : {}),
      };
    });

    // 按源码文件聚类汇总本批路线涉及的 ID 与符号名，优先读高频共享文件
    const fileClusters = new Map<string, { flowIds: Set<string>; symbols: Set<string> }>();
    const addFileRef = (flowId: string, filePath: string | undefined, symbolName: string | undefined) => {
      const norm = normalizeRelFile(filePath);
      if (!norm) return;
      let cluster = fileClusters.get(norm);
      if (!cluster) {
        cluster = { flowIds: new Set<string>(), symbols: new Set<string>() };
        fileClusters.set(norm, cluster);
      }
      cluster.flowIds.add(flowId);
      const sym = symbolName?.trim();
      if (sym) cluster.symbols.add(sym);
    };

    for (const flow of sliced) {
      for (const ref of flow.entryRefs || []) {
        addFileRef(flow.id, ref.filePath, ref.symbolName);
      }
      for (const step of flow.steps) {
        for (const ref of step.codeRefs || []) {
          addFileRef(flow.id, ref.filePath, ref.symbolName);
        }
      }
    }

    const clusteredFiles: ModuleWorkpackFileCluster[] = Array.from(fileClusters.entries())
      .map(([filePath, cluster]) => ({
        filePath,
        flowIds: Array.from(cluster.flowIds),
        symbols: Array.from(cluster.symbols),
      }))
      .sort((a, b) => b.flowIds.length - a.flowIds.length || a.filePath.localeCompare(b.filePath));

    return {
      repoPath,
      selectedDomain,
      ...(overview ? { overview } : {}),
      stats: {
        total: rawStats.total,
        detailed: rawStats.detailed,
        outline: rawStats.outline,
      },
      pendingDomains,
      ...(subDomains ? { subDomains } : {}),
      totalMatchingInDomain: matching.length,
      hasMoreInDomain: matching.length > maxFlows,
      existingDetailedTitles,
      flows: workFlows,
      clusteredFiles,
    };
  }

  /**
   * 批量登记业务功能骨架（全仓梳理阶段 1 专用）：
   * - 在单次原子读写内批量去重登记全部模块的待深挖条目（detailLevel: 'outline'）；
   * - 对已经深挖（detailed）的路线严格跳过保护，绝不抹除已分析的源码步骤与计算口径。
   */
  async saveOutlines(
    repoPath: string,
    items: SaveBusinessOutlineItem[],
    anchoredCommit?: string,
  ): Promise<SaveBusinessOutlinesResult> {
    return this.runLockedWrite(repoPath, async () => {
      const now = new Date().toISOString();
      const doc = await this.readDoc(repoPath);
      const ctx = await this.getWorkspaceContext(repoPath);
      const hashCache = new Map<string, string | null>();
      const linesCache = new Map<string, string[] | null>();
      const workingFlows = [...doc.flows];

      const created: SaveBusinessOutlinesResult['created'] = [];
      const updatedMap = new Map<string, SaveBusinessOutlinesResult['updated'][number]>();
      const skippedMap = new Map<string, SaveBusinessOutlinesResult['skippedDetailed'][number]>();
      const newlyCreatedFlows: BusinessFlow[] = [];

      const findMatchingIndex = (item: SaveBusinessOutlineItem): number => {
        const reqId = item.id?.trim();
        if (reqId) {
          const byId = workingFlows.findIndex((f) => f.id === reqId);
          if (byId >= 0) return byId;
        }
        const normTitle = item.title.trim().toLowerCase();
        const normDomainSegs = normalizeDomainSegments(item.domainPath);
        const domainTitleKey = `${(normDomainSegs.length > 0 ? normDomainSegs : ['未分组业务']).join('/').toLowerCase()}::${normTitle}`;
        const rawRef = item.sourceRef.trim().toLowerCase();
        const refTitleKey = rawRef && rawRef !== 'manual' ? `${rawRef}::${normTitle}` : '';

        return workingFlows.findIndex((f) => {
          const fSegs = normalizeDomainSegments(f.domainPath);
          const fDomainKey = `${(fSegs.length > 0 ? fSegs : ['未分组业务']).join('/').toLowerCase()}::${f.title.trim().toLowerCase()}`;
          if (fDomainKey === domainTitleKey) return true;
          if (refTitleKey) {
            const fRef = (f.sourceRef || '').trim().toLowerCase();
            if (fRef && `${fRef}::${f.title.trim().toLowerCase()}` === refTitleKey) {
              return true;
            }
          }
          return false;
        });
      };

      for (const item of items) {
        const domainPath = normalizeDomainSegments(item.domainPath);
        const safeDomain = domainPath.length > 0 ? domainPath : ['未分组业务'];
        const matchIdx = findMatchingIndex(item);

        if (matchIdx >= 0) {
          const existing = workingFlows[matchIdx];
          if (!isOutlineFlow(existing)) {
            if (!skippedMap.has(existing.id)) {
              skippedMap.set(existing.id, {
                id: existing.id,
                title: existing.title,
                reason: '已深挖，保留原详细步骤',
              });
            }
            continue;
          }

          const entryRefs =
            item.entryRefs !== undefined ? normalizeCodeRefs(item.entryRefs) : existing.entryRefs;
          const [fileHashes, refHashes] = await Promise.all([
            computeFlowFileHashes(
              repoPath,
              [],
              ctx.members,
              entryRefs,
              hashCache,
              this.fileHashCache,
            ),
            computeFlowRefHashes(repoPath, [], ctx.members, entryRefs, linesCache),
          ]);
          const tags =
            item.tags !== undefined
              ? item.tags.map((t) => t.trim()).filter(Boolean)
              : existing.tags;

          const nextFlow: BusinessFlow = {
            ...existing,
            title: item.title.trim(),
            description: item.description.trim(),
            tags,
            domainPath: safeDomain,
            ...(item.actor?.trim()
              ? { actor: item.actor.trim() }
              : existing.actor
                ? { actor: existing.actor }
                : {}),
            ...(item.triggerKind
              ? { triggerKind: item.triggerKind }
              : existing.triggerKind
                ? { triggerKind: existing.triggerKind }
                : {}),
            ...(item.entryLabel?.trim()
              ? { entryLabel: item.entryLabel.trim() }
              : existing.entryLabel
                ? { entryLabel: existing.entryLabel }
                : {}),
            sourceKind: item.sourceKind ?? existing.sourceKind ?? 'route',
            sourceRef: item.sourceRef.trim(),
            detailLevel: 'outline',
            ...(entryRefs && entryRefs.length > 0 ? { entryRefs } : {}),
            ...(anchoredCommit
              ? { anchoredCommit }
              : existing.anchoredCommit
                ? { anchoredCommit: existing.anchoredCommit }
                : {}),
            ...(fileHashes ? { fileHashes } : {}),
            ...(refHashes ? { refHashes } : {}),
            updatedAt: now,
            steps: [],
            edges: [],
          };
          if (!entryRefs || entryRefs.length === 0) delete nextFlow.entryRefs;
          if (!fileHashes) delete nextFlow.fileHashes;
          if (!refHashes) delete nextFlow.refHashes;

          workingFlows[matchIdx] = nextFlow;
          updatedMap.set(nextFlow.id, {
            id: nextFlow.id,
            title: nextFlow.title,
            domainPath: safeDomain,
          });
          continue;
        }

        const entryRefs = normalizeCodeRefs(item.entryRefs);
        const [fileHashes, refHashes] = await Promise.all([
          computeFlowFileHashes(
            repoPath,
            [],
            ctx.members,
            entryRefs,
            hashCache,
            this.fileHashCache,
          ),
          computeFlowRefHashes(repoPath, [], ctx.members, entryRefs, linesCache),
        ]);
        const newFlow: BusinessFlow = {
          id: item.id?.trim() || randomUUID(),
          repoPath,
          title: item.title.trim(),
          description: item.description.trim(),
          tags: Array.isArray(item.tags) ? item.tags.map((t) => t.trim()).filter(Boolean) : [],
          domainPath: safeDomain,
          ...(item.actor?.trim() ? { actor: item.actor.trim() } : {}),
          ...(item.triggerKind ? { triggerKind: item.triggerKind } : {}),
          ...(item.entryLabel?.trim() ? { entryLabel: item.entryLabel.trim() } : {}),
          sourceKind: item.sourceKind ?? 'route',
          sourceRef: item.sourceRef.trim(),
          detailLevel: 'outline',
          ...(entryRefs && entryRefs.length > 0 ? { entryRefs } : {}),
          ...(anchoredCommit ? { anchoredCommit } : {}),
          ...(fileHashes ? { fileHashes } : {}),
          ...(refHashes ? { refHashes } : {}),
          createdAt: now,
          updatedAt: now,
          steps: [],
          edges: [],
        };
        workingFlows.unshift(newFlow);
        newlyCreatedFlows.push(newFlow);
        created.push({
          id: newFlow.id,
          title: newFlow.title,
          domainPath: safeDomain,
        });
      }

      const updated = Array.from(updatedMap.values());
      const skippedDetailed = Array.from(skippedMap.values());

      if (created.length > 0 || updated.length > 0) {
        await this.writeDocAtomic(repoPath, {
          repoPath,
          repoName: ctx.name || path.basename(repoPath) || repoPath,
          updatedAt: now,
          ...(doc.overview ? { overview: doc.overview } : {}),
          flows: workingFlows,
          ...(doc.journeys?.length ? { journeys: doc.journeys } : {}),
        });
      }

      const outlineCount = workingFlows.filter((f) => isOutlineFlow(f)).length;
      return {
        repoPath,
        created,
        updated,
        skippedDetailed,
        stats: {
          total: workingFlows.length,
          detailed: workingFlows.length - outlineCount,
          outline: outlineCount,
        },
      };
    });
  }

  /**
   * 批量确认业务路线无业务口径变更，仅重算并刷新锚定源码文件的 SHA-256 指纹：
   * - 绝对不修改标题、描述、业务域、步骤内容、公式、边或路线自身 updatedAt；
   * - 若部分锚定文件已缺失或不可读，如实返回 missingFiles 与 stillStale: true。
   */
  async acknowledgeFlows(
    repoPath: string,
    flowIds: string[],
    currentIndexedCommit?: string,
  ): Promise<AcknowledgeFlowsResult> {
    const uniqueIds: string[] = [];
    const targetIdSet = new Set<string>();
    for (const rawId of flowIds) {
      const trimmed = rawId.trim();
      if (!trimmed || targetIdSet.has(trimmed)) continue;
      targetIdSet.add(trimmed);
      uniqueIds.push(trimmed);
    }
    if (uniqueIds.length === 0) {
      return { repoPath, acknowledged: [], notFoundIds: [] };
    }

    return this.runLockedWrite(repoPath, async () => {
      const doc = await this.readDoc(repoPath);
      const ctx = await this.getWorkspaceContext(repoPath);
      // 单次批量刷新共享磁盘指纹与行读取缓存，避免多条路线引用同一文件时重复读盘
      const hashCache = new Map<string, string | null>();
      const linesCache = new Map<string, string[] | null>();
      const getDiskHash = async (normPath: string): Promise<string | null> => {
        if (!hashCache.has(normPath)) {
          hashCache.set(normPath, await this.hashFileInWorkspace(repoPath, normPath, ctx.members));
        }
        return hashCache.get(normPath) ?? null;
      };

      const ackMap = new Map<string, AcknowledgeFlowItemResult>();
      const nextFlows: BusinessFlow[] = [];

      for (const flow of doc.flows) {
        if (!targetIdSet.has(flow.id)) {
          nextFlows.push(flow);
          continue;
        }

        const stepFiles = collectFlowFilePaths(flow.steps, flow.entryRefs);
        const nextHashes: Record<string, string> = {};
        const missingFiles: string[] = [];
        for (const normPath of stepFiles) {
          const digest = await getDiskHash(normPath);
          if (digest === null) {
            missingFiles.push(normPath);
          } else {
            nextHashes[normPath] = digest;
          }
        }
        const nextRefHashes = await computeFlowRefHashes(
          repoPath,
          flow.steps,
          ctx.members,
          flow.entryRefs,
          linesCache,
        );

        // 剥离旧指纹并仅重写锚点、fileHashes 与 refHashes，保持其余字段和路线 updatedAt 原封不动
        const { fileHashes: _oldHashes, refHashes: _oldRefHashes, ...rest } = flow;
        const updatedFlow: BusinessFlow = {
          ...rest,
          ...(currentIndexedCommit ? { anchoredCommit: currentIndexedCommit } : {}),
          ...(Object.keys(nextHashes).length > 0 ? { fileHashes: nextHashes } : {}),
          ...(nextRefHashes ? { refHashes: nextRefHashes } : {}),
        };
        nextFlows.push(updatedFlow);

        ackMap.set(flow.id, {
          id: flow.id,
          title: flow.title,
          hashedFileCount: Object.keys(nextHashes).length,
          missingFiles,
          stillStale: missingFiles.length > 0,
        });
      }

      if (ackMap.size > 0) {
        await this.writeDocAtomic(repoPath, {
          ...doc,
          repoPath: doc.repoPath || repoPath,
          repoName: ctx.name || doc.repoName || path.basename(repoPath) || repoPath,
          updatedAt: new Date().toISOString(),
          flows: nextFlows,
        });
      }

      const acknowledged: AcknowledgeFlowItemResult[] = [];
      const notFoundIds: string[] = [];
      for (const id of uniqueIds) {
        const item = ackMap.get(id);
        if (item) acknowledged.push(item);
        else notFoundIds.push(id);
      }

      return { repoPath, acknowledged, notFoundIds };
    });
  }

  /** 删除单条业务路线 */
  async deleteFlow(repoPath: string, flowId: string): Promise<boolean> {
    return this.runLockedWrite(repoPath, async () => {
      const doc = await this.readDoc(repoPath);
      const filtered = doc.flows.filter((f) => f.id !== flowId);
      if (filtered.length === doc.flows.length) return false;
      await this.writeDocAtomic(repoPath, {
        ...doc,
        updatedAt: new Date().toISOString(),
        flows: filtered,
      });
      return true;
    });
  }

  /** 彻底删除某项目下的全部业务路线文件（用于两档删除中的「彻底删除」） */
  async deleteAllForRepo(repoPath: string): Promise<void> {
    const filePath = path.join(this.flowsDir, `${hashRepoKey(repoPath)}.json`);
    return this.runLockedWrite(repoPath, async () => {
      await fs.rm(filePath, { force: true });
      this.revisionCache.delete(repoPath);
    });
  }

  /** 将单条功能路线导出为结构化的 Markdown + Mermaid 文档 */
  exportMarkdown(flow: BusinessFlow): string {
    const outline = isOutlineFlow(flow);
    const metaLines: string[] = [
      `> 来源项目：\`${flow.repoPath}\`  `,
      ...(flow.domainPath?.length ? [`> 所属业务域：${flow.domainPath.join(' / ')}  `] : []),
      ...(outline ? ['> 状态：待深挖骨架（尚未细化源码步骤）  '] : []),
      ...(flow.actor ? [`> 发起角色：${flow.actor}  `] : []),
      ...(flow.triggerKind ? [`> 触发方式：${TRIGGER_LABELS[flow.triggerKind]}  `] : []),
      ...(flow.entryLabel ? [`> 业务入口：${flow.entryLabel}  `] : []),
      `> 关联入口：\`${flow.sourceKind}:${flow.sourceRef}\`  `,
      ...(flow.anchoredCommit ? [`> 锚定提交：\`${flow.anchoredCommit.slice(0, 7)}\`  `] : []),
      `> 更新时间：${flow.updatedAt}`,
    ];

    const lines: string[] = [
      `# ${flow.title}`,
      '',
      ...metaLines,
      '',
      flow.description,
      '',
    ];

    if (outline && flow.steps.length === 0) {
      lines.push('_当前为功能骨架，尚未深挖源码步骤与计算口径。_');
      if (flow.entryRefs && flow.entryRefs.length > 0) {
        lines.push(
          '',
          '## 入口代码定位',
          '',
          ...flow.entryRefs.map(
            (r) => `- \`${r.symbolName}\` (${r.filePath}${r.line ? `:${r.line}` : ''})`,
          ),
        );
      }
      lines.push('');
      return lines.join('\n');
    }

    lines.push('## 功能流程图（Mermaid）', '', '```mermaid', 'flowchart LR');

    const idMap = new Map<string, string>();
    flow.steps.forEach((step, i) => {
      const safeId = `S${i + 1}`;
      idMap.set(step.id, safeId);
      const label = escapeMermaidText(
        step.lane ? `[${step.lane}] ${step.title}` : step.title,
      );
      lines.push(`  ${safeId}["${label}"]`);
    });

    for (const edge of flow.edges) {
      const fromId = idMap.get(edge.from);
      const toId = idMap.get(edge.to);
      if (!fromId || !toId) continue;
      const edgeLabel = edge.label ? `|"${escapeMermaidText(edge.label)}"|` : '';
      const arrow = edge.kind === 'error' ? '-.->' : '-->';
      lines.push(`  ${fromId} ${arrow}${edgeLabel} ${toId}`);
    }

    lines.push('```', '', '## 步骤详情、证据状态与代码锚点', '');
    lines.push('| 步骤 | 业务模块 | 业务规则与说明 | 证据状态 | 对应代码实现 |');
    lines.push('| --- | --- | --- | --- | --- |');

    for (const step of flow.steps) {
      const refs =
        step.codeRefs.length > 0
          ? step.codeRefs
              .map((r) => `\`${r.symbolName}\` (${r.filePath}${r.line ? `:${r.line}` : ''})`)
              .join('<br>')
          : '—';
      const summary = formatStepMarkdownCell(step, true);
      const confBadge = step.confidence ? CONFIDENCE_LABELS[step.confidence] : '—';
      const evidenceCell = [confBadge, step.evidenceNote || '']
        .filter((v) => v && v !== '—')
        .join('：') || confBadge;
      lines.push(
        `| **${step.title}** | ${step.lane || '—'} | ${summary.replace(/\|/g, '\\|')} | ${evidenceCell.replace(/\|/g, '\\|')} | ${refs} |`,
      );
    }

    lines.push('');
    return lines.join('\n');
  }

  // ============================================================================
  // 跨角色泳道图「业务路线」持久化、双轨标脏与导出
  // ============================================================================

  /** 检测当前仓库或组合项目在磁盘上是否存在 */
  private async checkWorkspaceExists(
    repoPath: string,
    members?: ResolvedGroupMember[],
  ): Promise<boolean> {
    if (members) {
      return members.some((m) => m.exists);
    }
    try {
      await fs.access(repoPath);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 为单条业务路线实时计算双轨精准标脏状态：
   * 1. 关联功能轨：检查节点 `linkedFlowIds` 指向的功能卡片是否已标脏或被删除；
   * 2. 直挂源码轨：检查节点直挂 `codeRefs` 对应磁盘文件的 16 位 SHA-256 指纹变化。
   */
  private async enrichJourney(
    journey: BusinessJourney,
    flowById: Map<string, BusinessFlow>,
    repoExists: boolean,
    currentIndexedCommit: string | undefined,
    getDiskHash: (relPath: string) => Promise<string | null>,
  ): Promise<BusinessJourney> {
    const reasons: string[] = [];
    const staleFlowIdSet = new Set<string>();
    const staleFlowTitleSet = new Set<string>();
    const missingFlowIdSet = new Set<string>();
    const changedNodeIdSet = new Set<string>();
    const changedFileSet = new Set<string>();
    const modifiedFiles: string[] = [];
    const missingFiles: string[] = [];

    // 轨道 1：关联功能路线状态同步检测
    for (const node of journey.nodes) {
      for (const fid of node.linkedFlowIds || []) {
        const cleanId = fid.trim();
        if (!cleanId) continue;
        const targetFlow = flowById.get(cleanId);
        if (!targetFlow) {
          missingFlowIdSet.add(cleanId);
          changedNodeIdSet.add(node.id);
        } else if (targetFlow.stale) {
          staleFlowIdSet.add(cleanId);
          staleFlowTitleSet.add(targetFlow.title);
          changedNodeIdSet.add(node.id);
        }
      }
    }

    // 轨道 2：节点直挂源码文件 SHA-256 指纹检测
    const recordedHashes = journey.fileHashes;
    const hasRecordedHashes = Boolean(recordedHashes && Object.keys(recordedHashes).length > 0);
    const directFiles = collectJourneyFilePaths(journey.nodes);

    if (hasRecordedHashes && recordedHashes) {
      if (repoExists) {
        const filesToCheck = Array.from(
          new Set([...Object.keys(recordedHashes), ...directFiles]),
        ).sort();
        for (const normPath of filesToCheck) {
          const diskHash = await getDiskHash(normPath);
          if (diskHash === null) {
            missingFiles.push(normPath);
            changedFileSet.add(normPath);
          } else if (recordedHashes[normPath] !== undefined && diskHash !== recordedHashes[normPath]) {
            modifiedFiles.push(normPath);
            changedFileSet.add(normPath);
          }
        }
      }
    } else {
      if (
        currentIndexedCommit &&
        journey.anchoredCommit &&
        journey.anchoredCommit !== currentIndexedCommit &&
        directFiles.length > 0
      ) {
        reasons.push(
          `代码索引已更新（业务路线基于 ${journey.anchoredCommit.slice(0, 7)}，当前为 ${currentIndexedCommit.slice(0, 7)}）`,
        );
      }
      if (repoExists) {
        for (const normPath of directFiles) {
          const diskHash = await getDiskHash(normPath);
          if (diskHash === null) {
            missingFiles.push(normPath);
            changedFileSet.add(normPath);
          }
        }
      }
    }

    if (changedFileSet.size > 0) {
      for (const node of journey.nodes) {
        if ((node.codeRefs || []).some((r) => changedFileSet.has(normalizeRelFile(r.filePath)))) {
          changedNodeIdSet.add(node.id);
        }
      }
    }

    if (staleFlowIdSet.size > 0) {
      const preview = Array.from(staleFlowTitleSet).slice(0, 2).join('、');
      reasons.push(
        `关联功能源码已变更：${preview}${staleFlowTitleSet.size > 2 ? ` 等 ${staleFlowTitleSet.size} 项` : ''}`,
      );
    }
    if (missingFlowIdSet.size > 0) {
      reasons.push(`关联功能卡片已删除或缺失（${missingFlowIdSet.size} 项）`);
    }
    if (modifiedFiles.length > 0) {
      const preview = modifiedFiles.slice(0, 2).map((p) => path.posix.basename(p)).join('、');
      reasons.push(
        `直挂源码已变更：${preview}${modifiedFiles.length > 2 ? ` 等 ${modifiedFiles.length} 个文件` : ''}`,
      );
    }
    if (missingFiles.length > 0) {
      const preview = missingFiles.slice(0, 2).map((p) => path.posix.basename(p)).join('、');
      reasons.push(
        `直挂源码文件缺失：${preview}${missingFiles.length > 2 ? ` 等 ${missingFiles.length} 个` : ''}`,
      );
    }

    const staleFlowIds = Array.from(staleFlowIdSet);
    const missingFlowIds = Array.from(missingFlowIdSet);
    const changedFiles = Array.from(changedFileSet);
    const changedNodeIds = Array.from(changedNodeIdSet);

    return {
      ...journey,
      stale: reasons.length > 0,
      ...(reasons.length > 0 ? { staleReason: reasons.join('；') } : {}),
      ...(staleFlowIds.length > 0 ? { staleFlowIds } : {}),
      ...(missingFlowIds.length > 0 ? { missingFlowIds } : {}),
      ...(changedFiles.length > 0 ? { changedFiles } : {}),
      ...(changedNodeIds.length > 0 ? { changedNodeIds } : {}),
    };
  }

  /**
   * 列出指定仓库的所有跨角色业务路线，并实时执行双轨精准标脏
   */
  async listJourneys(
    repoPath: string,
    currentIndexedCommit?: string,
    query?: string,
    options?: ListBusinessJourneysOptions,
  ): Promise<BusinessJourney[]> {
    const [doc, ctx, allFlows] = await Promise.all([
      this.readDoc(repoPath),
      this.getWorkspaceContext(repoPath),
      this.listFlows(repoPath, currentIndexedCommit),
    ]);
    const rawJourneys = doc.journeys || [];
    if (rawJourneys.length === 0) return [];

    const flowById = new Map(allFlows.map((f) => [f.id, f]));
    const repoExists = await this.checkWorkspaceExists(repoPath, ctx.members);
    const getDiskHash = this.createDiskHashReader(repoPath, ctx.members);

    const enriched: BusinessJourney[] = [];
    for (const journey of rawJourneys) {
      enriched.push(
        await this.enrichJourney(
          journey,
          flowById,
          repoExists,
          currentIndexedCommit,
          getDiskHash,
        ),
      );
    }

    const sorted = enriched.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return filterJourneysByQuery(sorted, query, options);
  }

  /** 获取单条跨角色业务路线（带实时双轨标脏计算） */
  async getJourney(
    repoPath: string,
    journeyId: string,
    currentIndexedCommit?: string,
  ): Promise<BusinessJourney | null> {
    const { journeys } = await this.getJourneysByIds(repoPath, [journeyId], currentIndexedCommit);
    return journeys[0] ?? null;
  }

  /**
   * 按 ID 列表精准读取业务路线完整明细（去重并保留传入顺序，记录未命中的 missingIds）：
   * - 仅对命中路线实际引用的 linkedFlowIds 与直挂源码文件计算实时双轨标脏状态；
   * - 当 includeLinkedFlows=true 时，顺带返回去重后的关联功能卡片轻量摘要（BusinessFlowCompactItem）。
   */
  async getJourneysByIds(
    repoPath: string,
    journeyIds: string[],
    currentIndexedCommit?: string,
    options?: { includeLinkedFlows?: boolean },
  ): Promise<GetBusinessJourneysResult> {
    const uniqueIds = dedupeOrderedIds(journeyIds);
    if (uniqueIds.length === 0) {
      return {
        repoPath,
        journeys: [],
        missingIds: [],
        ...(options?.includeLinkedFlows ? { linkedFlows: [] } : {}),
      };
    }

    const [doc, ctx] = await Promise.all([
      this.readDoc(repoPath),
      this.getWorkspaceContext(repoPath),
    ]);
    const rawJourneyById = new Map<string, BusinessJourney>();
    for (const journey of doc.journeys || []) {
      if (!rawJourneyById.has(journey.id)) rawJourneyById.set(journey.id, journey);
    }

    const matchedRaw: BusinessJourney[] = [];
    const missingIds: string[] = [];
    for (const id of uniqueIds) {
      const found = rawJourneyById.get(id);
      if (found) matchedRaw.push(found);
      else missingIds.push(id);
    }

    if (matchedRaw.length === 0) {
      return {
        repoPath,
        journeys: [],
        missingIds,
        ...(options?.includeLinkedFlows ? { linkedFlows: [] } : {}),
      };
    }

    // 收集命中业务路线实际引用到的功能卡片 ID，按需评估标脏状态，避免无关路线拖慢读取
    const linkedFlowIdsOrder: string[] = [];
    const seenLinkedIds = new Set<string>();
    for (const journey of matchedRaw) {
      for (const node of journey.nodes) {
        for (const fid of node.linkedFlowIds || []) {
          const cleanId = fid.trim();
          if (!cleanId || seenLinkedIds.has(cleanId)) continue;
          seenLinkedIds.add(cleanId);
          linkedFlowIdsOrder.push(cleanId);
        }
      }
    }

    const rawFlowById = new Map<string, BusinessFlow>();
    for (const flow of doc.flows) {
      if (!rawFlowById.has(flow.id)) rawFlowById.set(flow.id, flow);
    }

    const repoExists = await this.checkWorkspaceExists(repoPath, ctx.members);
    const getDiskHash = this.createDiskHashReader(repoPath, ctx.members);
    const enrichedFlowById = new Map<string, BusinessFlow>();

    for (const fid of linkedFlowIdsOrder) {
      const rawFlow = rawFlowById.get(fid);
      if (!rawFlow) continue;
      enrichedFlowById.set(
        fid,
        await this.enrichFlow(rawFlow, repoExists, currentIndexedCommit, getDiskHash),
      );
    }

    const journeys: BusinessJourney[] = [];
    for (const journey of matchedRaw) {
      journeys.push(
        await this.enrichJourney(
          journey,
          enrichedFlowById,
          repoExists,
          currentIndexedCommit,
          getDiskHash,
        ),
      );
    }

    const linkedFlows = options?.includeLinkedFlows
      ? linkedFlowIdsOrder
          .map((fid) => enrichedFlowById.get(fid))
          .filter((flow): flow is BusinessFlow => Boolean(flow))
          .map(toCompactFlow)
      : undefined;

    return {
      repoPath,
      journeys,
      missingIds,
      ...(linkedFlows ? { linkedFlows } : {}),
    };
  }

  /** 将业务路线入参归一化为可落盘文档，保障泳道与节点引用一致性并计算直挂文件指纹 */
  private async buildNormalizedJourney(
    input: SaveBusinessJourneyInput,
    existing: BusinessJourney | undefined,
    ctx: { name: string; members?: ResolvedGroupMember[] },
    now: string,
    hashCache?: Map<string, string | null>,
  ): Promise<BusinessJourney> {
    const laneMap = new Map<string, BusinessJourneyLane>();
    if (Array.isArray(input.lanes)) {
      input.lanes.forEach((lane, idx) => {
        const id = lane.id?.trim() || `lane-${idx + 1}`;
        const label = lane.label?.trim() || id;
        if (!laneMap.has(id)) {
          laneMap.set(id, {
            id,
            label,
            ...(lane.kind ? { kind: lane.kind } : {}),
            ...(lane.description?.trim() ? { description: lane.description.trim() } : {}),
          });
        }
      });
    }
    if (laneMap.size === 0) {
      laneMap.set('lane-1', { id: 'lane-1', label: '核心流程', kind: 'backend' });
    }

    const normalizedNodes: BusinessJourneyNode[] = (input.nodes || []).map((node, idx) => {
      const id = node.id?.trim() || `node-${idx + 1}`;
      const laneId = node.laneId?.trim() || Array.from(laneMap.keys())[0];
      if (!laneMap.has(laneId)) {
        laneMap.set(laneId, { id: laneId, label: laneId, kind: 'backend' });
      }
      const rules = normalizeTextList(node.rules);
      const linkedFlowIds = normalizeTextList(node.linkedFlowIds);
      const codeRefs = normalizeCodeRefs(node.codeRefs);
      const confidence =
        node.confidence && VALID_CONFIDENCES.has(node.confidence) ? node.confidence : undefined;
      return {
        id,
        laneId,
        title: node.title.trim(),
        summary: node.summary.trim(),
        ...(node.nodeKind ? { nodeKind: node.nodeKind } : {}),
        ...(node.stage?.trim() ? { stage: node.stage.trim() } : {}),
        ...(node.stateChange?.trim() ? { stateChange: node.stateChange.trim() } : {}),
        ...(rules ? { rules } : {}),
        ...(linkedFlowIds ? { linkedFlowIds } : {}),
        ...(codeRefs ? { codeRefs } : {}),
        ...(confidence ? { confidence } : {}),
        ...(node.evidenceNote?.trim() ? { evidenceNote: node.evidenceNote.trim() } : {}),
      };
    });

    const validNodeIds = new Set(normalizedNodes.map((n) => n.id));
    let edges: BusinessJourneyEdge[] = [];
    if (Array.isArray(input.edges)) {
      edges = input.edges
        .filter((e) => validNodeIds.has(e.from) && validNodeIds.has(e.to))
        .map((e) => ({
          from: e.from,
          to: e.to,
          ...(e.label?.trim() ? { label: e.label.trim() } : {}),
          ...(e.kind ? { kind: e.kind } : {}),
        }));
    } else if (normalizedNodes.length > 1) {
      edges = normalizedNodes.slice(0, -1).map((node, i) => ({
        from: node.id,
        to: normalizedNodes[i + 1].id,
        kind: normalizedNodes[i + 1].nodeKind === 'error' ? 'error' : 'normal',
      }));
    }

    const fileHashes = await computeFileHashesForPaths(
      input.repoPath,
      collectJourneyFilePaths(normalizedNodes),
      ctx.members,
      hashCache,
      this.fileHashCache,
    );

    return {
      id: existing?.id ?? (input.id?.trim() || randomUUID()),
      repoPath: input.repoPath,
      title: input.title.trim(),
      description: input.description.trim(),
      category: input.category ?? 'main_flow',
      ...(input.entityName?.trim() ? { entityName: input.entityName.trim() } : {}),
      ...(input.trigger?.trim() ? { trigger: input.trigger.trim() } : {}),
      ...(input.outcome?.trim() ? { outcome: input.outcome.trim() } : {}),
      tags: Array.isArray(input.tags)
        ? input.tags.map((t) => t.trim()).filter(Boolean)
        : [],
      lanes: Array.from(laneMap.values()),
      nodes: normalizedNodes,
      edges,
      ...(input.anchoredCommit ? { anchoredCommit: input.anchoredCommit } : {}),
      ...(fileHashes ? { fileHashes } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
  }

  /** 保存或更新单条跨角色业务路线 */
  async saveJourney(input: SaveBusinessJourneyInput): Promise<BusinessJourney> {
    return this.runLockedWrite(input.repoPath, async () => {
      const now = new Date().toISOString();
      const doc = await this.readDoc(input.repoPath);
      const journeys = doc.journeys || [];
      const reqId = input.id?.trim();
      const existing = reqId
        ? journeys.find((j) => j.id === reqId)
        : journeys.find(
            (j) =>
              j.category === input.category &&
              j.title.trim().toLowerCase() === input.title.trim().toLowerCase(),
          );
      const ctx = await this.getWorkspaceContext(input.repoPath);
      const saved = await this.buildNormalizedJourney(input, existing, ctx, now);

      const nextJourneys = existing
        ? journeys.map((item) => (item.id === saved.id ? saved : item))
        : [saved, ...journeys];

      await this.writeDocAtomic(input.repoPath, {
        ...doc,
        repoPath: input.repoPath,
        repoName: ctx.name || doc.repoName || path.basename(input.repoPath) || input.repoPath,
        updatedAt: now,
        journeys: nextJourneys,
      });

      return saved;
    });
  }

  /** 批量保存多条整体业务路线（单次跨进程文件锁保护；支持 replaceExisting 整仓替换为最新整体流程） */
  async saveJourneysBatch(
    repoPath: string,
    items: Array<Omit<SaveBusinessJourneyInput, 'repoPath' | 'anchoredCommit'>>,
    anchoredCommit?: string,
    options?: { replaceExisting?: boolean },
  ): Promise<SaveBusinessJourneysBatchResult> {
    return this.runLockedWrite(repoPath, async () => {
      const now = new Date().toISOString();
      const doc = await this.readDoc(repoPath);
      const ctx = await this.getWorkspaceContext(repoPath);
      const hashCache = new Map<string, string | null>();
      const previousJourneys = doc.journeys || [];
      // replaceExisting 为 true 时从空数组重建，用于清理旧的碎片化路线
      const workingJourneys = options?.replaceExisting ? [] : [...previousJourneys];
      const savedSummary: SaveBusinessJourneysBatchResult['saved'] = [];

      for (const item of items) {
        const reqId = item.id?.trim();
        const normTitle = item.title.trim().toLowerCase();
        // 优先在当前工作数组查找原位更新项；整仓替换模式下从历史记录中找同 ID 或同名路线以继承 createdAt
        let matchIdx = workingJourneys.findIndex((j) =>
          reqId
            ? j.id === reqId
            : j.category === item.category && j.title.trim().toLowerCase() === normTitle,
        );
        const existingInWorking = matchIdx >= 0 ? workingJourneys[matchIdx] : undefined;
        const matchedPrevious =
          existingInWorking ??
          (options?.replaceExisting
            ? previousJourneys.find((j) =>
                reqId
                  ? j.id === reqId
                  : j.category === item.category && j.title.trim().toLowerCase() === normTitle,
              )
            : undefined);

        const saved = await this.buildNormalizedJourney(
          {
            ...item,
            repoPath,
            ...(anchoredCommit ? { anchoredCommit } : {}),
          },
          matchedPrevious,
          ctx,
          now,
          hashCache,
        );
        if (matchIdx >= 0) {
          workingJourneys[matchIdx] = saved;
        } else if (options?.replaceExisting) {
          // 替换模式下按提交顺序直接追加，保持整体主流程从前到后的自然顺序
          workingJourneys.push(saved);
        } else {
          workingJourneys.unshift(saved);
        }
        savedSummary.push({
          id: saved.id,
          title: saved.title,
          category: saved.category,
          laneCount: saved.lanes.length,
          nodeCount: saved.nodes.length,
          updated: Boolean(matchedPrevious),
        });
      }

      if (items.length > 0 || options?.replaceExisting) {
        await this.writeDocAtomic(repoPath, {
          ...doc,
          repoPath,
          repoName: ctx.name || doc.repoName || path.basename(repoPath) || repoPath,
          updatedAt: now,
          journeys: workingJourneys,
        });
      }

      return {
        repoPath,
        saved: savedSummary,
        stats: summarizeJourneyStats(workingJourneys),
      };
    });
  }

  /**
   * 批量确认业务路线直挂源码无业务口径变化（仅刷新节点直挂 codeRefs 的 SHA-256 指纹）：
   * - 同时检查关联的功能路线是否仍存在标脏，如实返回 stillStaleFlowIds 与 stillStale。
   */
  async acknowledgeJourneys(
    repoPath: string,
    journeyIds: string[],
    currentIndexedCommit?: string,
  ): Promise<AcknowledgeJourneysResult> {
    const uniqueIds: string[] = [];
    const targetIdSet = new Set<string>();
    for (const rawId of journeyIds) {
      const trimmed = rawId.trim();
      if (!trimmed || targetIdSet.has(trimmed)) continue;
      targetIdSet.add(trimmed);
      uniqueIds.push(trimmed);
    }
    if (uniqueIds.length === 0) {
      return { repoPath, acknowledged: [], notFoundIds: [] };
    }

    // 在锁外预先评估关联功能路线的实时标脏情况，避免锁内重算拖慢
    const liveFlows = await this.listFlows(repoPath, currentIndexedCommit);
    const flowById = new Map(liveFlows.map((f) => [f.id, f]));

    return this.runLockedWrite(repoPath, async () => {
      const doc = await this.readDoc(repoPath);
      const ctx = await this.getWorkspaceContext(repoPath);
      const hashCache = new Map<string, string | null>();
      const getDiskHash = async (normPath: string): Promise<string | null> => {
        if (!hashCache.has(normPath)) {
          hashCache.set(normPath, await this.hashFileInWorkspace(repoPath, normPath, ctx.members));
        }
        return hashCache.get(normPath) ?? null;
      };

      const ackMap = new Map<string, AcknowledgeJourneyItemResult>();
      const nextJourneys: BusinessJourney[] = [];

      for (const journey of doc.journeys || []) {
        if (!targetIdSet.has(journey.id)) {
          nextJourneys.push(journey);
          continue;
        }

        const directFiles = collectJourneyFilePaths(journey.nodes);
        const nextHashes: Record<string, string> = {};
        const missingFiles: string[] = [];
        for (const normPath of directFiles) {
          const digest = await getDiskHash(normPath);
          if (digest === null) missingFiles.push(normPath);
          else nextHashes[normPath] = digest;
        }

        const stillStaleFlowSet = new Set<string>();
        let hasMissingFlow = false;
        for (const node of journey.nodes) {
          for (const fid of node.linkedFlowIds || []) {
            const f = flowById.get(fid);
            if (!f) hasMissingFlow = true;
            else if (f.stale) stillStaleFlowSet.add(fid);
          }
        }
        const stillStaleFlowIds = Array.from(stillStaleFlowSet);

        const { fileHashes: _oldHashes, ...rest } = journey;
        const updatedJourney: BusinessJourney = {
          ...rest,
          ...(currentIndexedCommit ? { anchoredCommit: currentIndexedCommit } : {}),
          ...(Object.keys(nextHashes).length > 0 ? { fileHashes: nextHashes } : {}),
        };
        nextJourneys.push(updatedJourney);

        ackMap.set(journey.id, {
          id: journey.id,
          title: journey.title,
          hashedFileCount: Object.keys(nextHashes).length,
          missingFiles,
          stillStaleFlowIds,
          stillStale:
            missingFiles.length > 0 || stillStaleFlowIds.length > 0 || hasMissingFlow,
        });
      }

      if (ackMap.size > 0) {
        await this.writeDocAtomic(repoPath, {
          ...doc,
          repoPath: doc.repoPath || repoPath,
          repoName: ctx.name || doc.repoName || path.basename(repoPath) || repoPath,
          updatedAt: new Date().toISOString(),
          journeys: nextJourneys,
        });
      }

      const acknowledged: AcknowledgeJourneyItemResult[] = [];
      const notFoundIds: string[] = [];
      for (const id of uniqueIds) {
        const item = ackMap.get(id);
        if (item) acknowledged.push(item);
        else notFoundIds.push(id);
      }

      return { repoPath, acknowledged, notFoundIds };
    });
  }

  /** 删除单条跨角色业务路线 */
  async deleteJourney(repoPath: string, journeyId: string): Promise<boolean> {
    return this.runLockedWrite(repoPath, async () => {
      const doc = await this.readDoc(repoPath);
      const current = doc.journeys || [];
      const filtered = current.filter((j) => j.id !== journeyId);
      if (filtered.length === current.length) return false;
      await this.writeDocAtomic(repoPath, {
        ...doc,
        updatedAt: new Date().toISOString(),
        journeys: filtered,
      });
      return true;
    });
  }

  /** 将单条跨角色业务路线导出为含 Mermaid 泳道图与关联功能对照表的 Markdown 文档 */
  exportJourneyMarkdown(journey: BusinessJourney, flows: BusinessFlow[] = []): string {
    const flowById = new Map(flows.map((f) => [f.id, f]));
    const metaLines: string[] = [
      `> 来源项目：\`${journey.repoPath}\`  `,
      `> 视角分类：${JOURNEY_CATEGORY_LABELS[journey.category] || journey.category}  `,
      ...(journey.entityName ? [`> 核心实体：${journey.entityName}  `] : []),
      ...(journey.trigger ? [`> 触发起点：${journey.trigger}  `] : []),
      ...(journey.outcome ? [`> 预期终态：${journey.outcome}  `] : []),
      ...(journey.anchoredCommit ? [`> 锚定提交：\`${journey.anchoredCommit.slice(0, 7)}\`  `] : []),
      `> 更新时间：${journey.updatedAt}`,
    ];

    const lines: string[] = [
      `# ${journey.title}`,
      '',
      ...metaLines,
      '',
      journey.description,
      '',
      '## 跨角色泳道流程图（Mermaid）',
      '',
      ...buildJourneyMermaidLines(journey),
      '',
      '## 环节详情与关联功能对照表',
      '',
      '| 泳道 | 环节 | 节点类型 | 状态变化 | 流转说明与规则 | 关联功能 / 代码锚点 |',
      '| --- | --- | --- | --- | --- | --- |',
    ];

    const laneLabelMap = new Map(journey.lanes.map((l) => [l.id, l.label]));
    for (const node of journey.nodes) {
      const laneName = laneLabelMap.get(node.laneId) || node.laneId;
      const kindLabel = node.nodeKind ? JOURNEY_NODE_KIND_LABELS[node.nodeKind] : '业务环节';
      const detailParts: string[] = [node.summary];
      if (node.stage) detailParts.push(`阶段：${node.stage}`);
      if (node.rules?.length) detailParts.push(`规则：${node.rules.join('；')}`);
      if (node.confidence) detailParts.push(`可信度：${CONFIDENCE_LABELS[node.confidence]}`);
      if (node.evidenceNote) detailParts.push(`备注：${node.evidenceNote}`);

      const refParts: string[] = [];
      for (const fid of node.linkedFlowIds || []) {
        const f = flowById.get(fid);
        refParts.push(f ? `功能卡：${f.title}` : `功能ID：\`${fid}\``);
      }
      for (const ref of node.codeRefs || []) {
        refParts.push(`\`${ref.symbolName}\` (${ref.filePath}${ref.line ? `:${ref.line}` : ''})`);
      }

      lines.push(
        `| ${laneName.replace(/\|/g, '\\|')} | **${node.title.replace(/\|/g, '\\|')}** | ${kindLabel} | ${(node.stateChange || '—').replace(/\|/g, '\\|')} | ${detailParts.join('<br>').replace(/\|/g, '\\|')} | ${refParts.length ? refParts.join('<br>').replace(/\|/g, '\\|') : '—'} |`,
      );
    }

    lines.push('');
    return lines.join('\n');
  }

  /**
   * 导出整仓《项目业务与功能路线上手手册》Markdown：
   * 涵盖项目概览、跨角色业务主线泳道图、完整功能目录树与各功能规则代码链路。
   */
  exportProjectTreeMarkdown(
    repoPath: string,
    overview: ProjectBusinessOverview | null,
    flows: BusinessFlow[],
    displayName?: string,
    journeys: BusinessJourney[] = [],
  ): string {
    const repoName = displayName?.trim() || path.basename(repoPath) || repoPath;
    const outlineCount = flows.filter((f) => isOutlineFlow(f)).length;
    const detailedCount = flows.length - outlineCount;
    const lines: string[] = [
      `# ${repoName} · 项目业务与功能路线手册`,
      '',
      `> 项目路径：\`${repoPath}\`  `,
      `> 已沉淀业务路线：${journeys.length} 条 ｜ 功能路线：${flows.length} 条（已深挖 ${detailedCount} 条，待深挖 ${outlineCount} 条）`,
      '',
      '## 1. 项目概览（解决什么问题）',
      '',
    ];

    if (overview) {
      lines.push(`- **一句话定位**：${overview.summary || '暂未填写'}`);
      lines.push(`- **解决的问题**：${overview.problemSolved || '暂未填写'}`);
      lines.push(
        `- **主要角色**：${overview.actors.length > 0 ? overview.actors.join('、') : '暂未填写'}`,
      );
      if (overview.modules.length > 0) {
        lines.push('', '### 前后端模块分工', '');
        lines.push('| 模块名称 | 目录路径 | 角色 | 技术栈 | 职责说明 |');
        lines.push('| --- | --- | --- | --- | --- |');
        for (const mod of overview.modules) {
          lines.push(
            `| ${mod.name.replace(/\|/g, '\\|')} | \`${mod.path}\` | ${mod.role} | ${mod.techStack || '—'} | ${mod.summary.replace(/\|/g, '\\|')} |`,
          );
        }
      }
    } else {
      lines.push('_尚未保存项目业务概览，可在 Dev Atlas「功能路线」中点击「AI 梳理功能」或手动补充。_');
    }

    let sectionNum = 2;
    if (journeys.length > 0) {
      const flowById = new Map(flows.map((f) => [f.id, f]));
      lines.push('', `## ${sectionNum}. 核心业务路线（整体流程图）`, '');
      sectionNum += 1;

      for (const journey of journeys) {
        const catLabel = JOURNEY_CATEGORY_LABELS[journey.category] || journey.category;
        lines.push(`### [${catLabel}] ${journey.title}`);
        lines.push('');
        const meta: string[] = [];
        if (journey.entityName) meta.push(`核心实体：${journey.entityName}`);
        if (journey.trigger) meta.push(`触发：${journey.trigger}`);
        if (journey.outcome) meta.push(`终态：${journey.outcome}`);
        if (meta.length > 0) lines.push(`- ${meta.join(' ｜ ')}`);
        lines.push(`- 路线说明：${journey.description}`);
        lines.push('');
        lines.push(...buildJourneyMermaidLines(journey));
        lines.push('');

        const laneLabelMap = new Map(journey.lanes.map((l) => [l.id, l.label]));
        for (const node of journey.nodes) {
          const laneName = laneLabelMap.get(node.laneId) || node.laneId;
          const stateStr = node.stateChange ? `（${node.stateChange}）` : '';
          const linkedNames = (node.linkedFlowIds || [])
            .map((fid) => flowById.get(fid)?.title || fid)
            .filter(Boolean);
          const linkStr = linkedNames.length ? ` · 关联功能：${linkedNames.join('、')}` : '';
          lines.push(`- **[${laneName}] ${node.title}**${stateStr}：${node.summary}${linkStr}`);
        }
        lines.push('');
      }
    }

    lines.push('', `## ${sectionNum}. 完整功能目录树`, '');
    sectionNum += 1;

    if (flows.length === 0) {
      lines.push('_当前项目暂无已保存的功能路线卡片。_');
      return lines.join('\n');
    }

    // 按 domainPath 组装多级功能树
    const root: ExportTreeGroup = { children: new Map(), flows: [] };
    for (const flow of flows) {
      const segs =
        Array.isArray(flow.domainPath) && flow.domainPath.length > 0
          ? flow.domainPath
          : ['未分组业务'];
      let cursor = root;
      for (const seg of segs) {
        let next = cursor.children.get(seg);
        if (!next) {
          next = { children: new Map(), flows: [] };
          cursor.children.set(seg, next);
        }
        cursor = next;
      }
      cursor.flows.push(flow);
    }

    const walkTree = (node: ExportTreeGroup, depth: number) => {
      const indent = '  '.repeat(depth);
      for (const [groupName, child] of node.children.entries()) {
        lines.push(`${indent}- **${groupName}**`);
        walkTree(child, depth + 1);
      }
      for (const flow of node.flows) {
        const trig = flow.triggerKind ? `[${TRIGGER_LABELS[flow.triggerKind]}]` : '';
        const actor = flow.actor ? `（发起方：${flow.actor}）` : '';
        const outlineMark = isOutlineFlow(flow) ? ' `[待深挖骨架]`' : '';
        const unconfirmedCount = flow.steps.filter((s) => s.confidence === 'unconfirmed').length;
        const warn = unconfirmedCount > 0 ? ` · ⚠️ ${unconfirmedCount} 处待确认` : '';
        lines.push(`${indent}- ${trig} **${flow.title}**${actor}${outlineMark} — ${flow.description}${warn}`);
      }
    };
    walkTree(root, 0);

    lines.push('', `## ${sectionNum}. 各功能规则与前后端代码链路`, '');

    for (const flow of flows) {
      const domainStr = flow.domainPath?.length ? flow.domainPath.join(' / ') : '未分组业务';
      const outlineMark = isOutlineFlow(flow) ? ' `[待深挖骨架]`' : '';
      lines.push(`### ${domainStr} → ${flow.title}${outlineMark}`);
      lines.push('');
      if (flow.actor || flow.triggerKind || flow.entryLabel) {
        const meta: string[] = [];
        if (flow.actor) meta.push(`发起人：${flow.actor}`);
        if (flow.triggerKind) meta.push(`触发：${TRIGGER_LABELS[flow.triggerKind]}`);
        if (flow.entryLabel) meta.push(`入口：${flow.entryLabel}`);
        lines.push(`- ${meta.join(' ｜ ')}`);
      }
      lines.push(`- 业务说明：${flow.description}`);
      lines.push('');
      if (isOutlineFlow(flow) && flow.steps.length === 0) {
        lines.push('_当前为功能骨架，尚未深挖源码步骤与计算口径。_');
        if (flow.entryRefs && flow.entryRefs.length > 0) {
          lines.push(
            `- 入口锚点：${flow.entryRefs
              .map((r) => `\`${r.symbolName}\` (${r.filePath}${r.line ? `:${r.line}` : ''})`)
              .join('、')}`,
          );
        }
        lines.push('');
        continue;
      }
      lines.push('| 步骤 | 业务模块 | 说明与条件 | 证据状态 | 代码锚点 |');
      lines.push('| --- | --- | --- | --- | --- |');
      for (const step of flow.steps) {
        const refs =
          step.codeRefs.length > 0
            ? step.codeRefs
                .map((r) => `\`${r.symbolName}\` (${r.filePath}${r.line ? `:${r.line}` : ''})`)
                .join('<br>')
            : '—';
        const desc = formatStepMarkdownCell(step, false);
        const conf = step.confidence ? CONFIDENCE_LABELS[step.confidence] : '—';
        const evi = [conf, step.evidenceNote || ''].filter((v) => v && v !== '—').join('：') || conf;
        lines.push(
          `| **${step.title}** | ${step.lane || '—'} | ${desc.replace(/\|/g, '\\|')} | ${evi.replace(/\|/g, '\\|')} | ${refs} |`,
        );
      }
      lines.push('');
    }

    return lines.join('\n');
  }
}
