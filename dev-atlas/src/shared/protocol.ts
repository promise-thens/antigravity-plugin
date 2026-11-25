/**
 * Dev Atlas 前后端共享协议类型定义：
 * 统一约束文件工作台（目录树/Markdown/代码编辑/冲突检测）与代码/业务路线图谱的数据结构。
 */

/** Dev Atlas 顶部一级工作台模式 */
export type DevAtlasTab = 'editor' | 'code' | 'business';

/** Markdown 视图模式：纯编辑 / 左右分屏 / 纯预览 */
export type MdViewMode = 'edit' | 'split' | 'preview';

/** 持久化在 ${PLUGIN_DATA}/state.json 中的用户状态 */
export interface PersistedState {
  /** 上次打开的项目根目录绝对路径 */
  lastRoot: string;
  /** 最近打开过的常用项目目录列表（按最近使用倒序，最多 15 条） */
  recentRoots: string[];
  /** 默认的 Markdown 编辑预览模式 */
  mdViewMode: MdViewMode;
  /** 是否显示默认忽略目录（如 .git / node_modules） */
  showIgnored: boolean;
}

/** 目录树节点条目 */
export interface TreeEntry {
  name: string;
  relPath: string;
  isDir: boolean;
  size: number;
  mtimeMs: number;
}

/** 文件名或全文搜索命中结果 */
export interface SearchHit {
  name: string;
  relPath: string;
  isDir: boolean;
  line?: number;
  excerpt?: string;
}

export interface SearchResults {
  hits: SearchHit[];
  truncated: boolean;
}

/** 读取文件返回结果 */
export interface FileReadResult {
  relPath: string;
  absPath: string;
  content: string;
  hash: string;
  mtimeMs: number;
  size: number;
  isBinary: boolean;
  tooLarge: boolean;
}

/** 轻量文件状态检查结果 */
export interface FileStatResult {
  exists: boolean;
  relPath: string;
  hash?: string;
  mtimeMs?: number;
  size?: number;
}

/** 保存文件返回结果（内置冲突检测） */
export interface FileWriteResult {
  saved: boolean;
  conflict: boolean;
  relPath: string;
  hash?: string;
  mtimeMs?: number;
  size?: number;
  diskHash?: string;
  diskMtimeMs?: number;
  diskContent?: string;
}

/** open_dev_atlas 与 app_get_state 返回的轻量工作区引导载荷 */
export interface OpenWorkspaceResult {
  rootPath: string;
  filePath?: string;
  activeWorkspaces?: string[];
  recentRoots: string[];
  mdViewMode: MdViewMode;
  showIgnored: boolean;
  initialTab?: DevAtlasTab;
  initialMode?: CodeBrowseMode;
  initialTarget?: string;
}

// ============================================================================
// 代码调用路线 & 业务路线协议类型
// ============================================================================

/** 代码视图左侧入口浏览模式 */
export type CodeBrowseMode = 'processes' | 'routes' | 'symbols';

/** 项目索引新鲜度状态 */
export type ProjectFreshness = 'fresh' | 'stale' | 'missing_dir' | 'unindexed';

export interface ProjectStats {
  files: number;
  nodes: number;
  edges: number;
  communities: number;
  processes: number;
}

export interface ProjectInfo {
  repoPath: string;
  name: string;
  existsOnDisk: boolean;
  indexed: boolean;
  isActiveWorkspace: boolean;
  freshness: ProjectFreshness;
  freshnessHint?: string;
  storagePath: string;
  indexSizeBytes: number;
  indexedAt?: string;
  lastCommit?: string;
  remoteUrl?: string;
  stats?: ProjectStats;
  businessFlowCount: number;
}

export type ScanJobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

export interface ScanJob {
  id: string;
  repoPath: string;
  repoName: string;
  force: boolean;
  status: ScanJobStatus;
  percent: number;
  phase: string;
  logs: string[];
  startedAt: number;
  finishedAt?: number;
  error?: string;
}

/** 两档删除模式：仅删代码索引（保留业务路线），或彻底删除全部 */
export type DeleteProjectMode = 'index_only' | 'all';

export interface ProcessSummary {
  id: string;
  name: string;
  label: string;
  processType?: string;
  stepCount: number;
  entryFile?: string;
  isVendor?: boolean;
}

export interface RouteConsumer {
  name: string;
  filePath: string;
  accessedKeys?: string[];
  fetchCount?: number;
  line?: number;
}

export interface RouteSummary {
  route: string;
  handler: string;
  middleware: string[];
  consumers: RouteConsumer[];
  flows: string[];
  routeKind?: 'backend_route' | 'frontend_api';
  method?: string;
  fnName?: string;
  line?: number;
  /** 归一化后的请求路径（参数统一占位为 {param}，用于跨端自动配对） */
  normalizedPath?: string;
  /** 识别出的路由来源框架（spring / express / frontend_api / gitnexus 等） */
  framework?: 'spring' | 'express' | 'frontend_api' | 'gitnexus' | string;
  /** 前端 API 配对命中的后端路由标识 */
  pairedBackendRoute?: string;
  /** 前端 API 配对命中的后端处理文件路径 */
  pairedBackendHandler?: string;
  /** 后端路由关联的前端 API 封装列表 */
  pairedFrontendApis?: Array<{
    route: string;
    handler: string;
    fnName?: string;
    line?: number;
  }>;
}

export interface ClusterSummary {
  id: string;
  name: string;
  symbolCount: number;
  cohesion?: number;
}

export interface CodeCatalog {
  repoPath: string;
  processes: ProcessSummary[];
  routes: RouteSummary[];
  clusters: ClusterSummary[];
}

export interface SymbolHit {
  uid: string;
  name: string;
  kind: string;
  filePath: string;
  startLine?: number;
  endLine?: number;
  isTestFile?: boolean;
  isVendor?: boolean;
}

export type GraphNodeRole =
  | 'entry'
  | 'center'
  | 'terminal'
  | 'step'
  | 'route'
  | 'consumer'
  | 'handler'
  | 'caller'
  | 'callee'
  | 'business'
  | 'business_error';

export interface GraphNodeData {
  id: string;
  label: string;
  sublabel?: string;
  kind?: string;
  role: GraphNodeRole;
  layer: number;
  filePath?: string;
  startLine?: number;
  endLine?: number;
  symbolUid?: string;
  isTestFile?: boolean;
  stepIndex?: number;
  previewLines?: string[];
  meta?: Record<string, unknown>;
}

export interface GraphEdgeData {
  id: string;
  from: string;
  to: string;
  label?: string;
  kind?: 'normal' | 'call' | 'fetch' | 'middleware' | 'branch' | 'error' | 'async';
  confidence?: number;
}

export interface GraphPayload {
  title: string;
  subtitle?: string;
  sourceKind: 'process' | 'route' | 'symbol' | 'business';
  sourceRef: string;
  nodes: GraphNodeData[];
  edges: GraphEdgeData[];
  summary?: {
    risk?: string;
    impactedCount?: number;
    linkedFlows?: string[];
    middleware?: string[];
    ambiguousCandidates?: SymbolHit[];
    /** 当前代码节点/路线反向关联的已沉淀业务动作清单 */
    linkedBusinessFlows?: LinkedBusinessFlowRef[];
  };
}

export interface CodeSnippetResult {
  repoPath: string;
  relPath: string;
  absPath: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  highlightLine?: number;
  content: string;
  language: string;
}

/** 业务动作触发方式 */
export type BusinessTriggerKind = 'ui_action' | 'api' | 'cron' | 'event' | 'webhook' | 'manual';

/** 业务步骤的源码证据可信度（已实锤 / 合理推断 / 待确认） */
export type StepConfidence = 'verified' | 'inferred' | 'unconfirmed';

/** 项目子模块职责说明（帮助新人看懂前后端/公共目录分工） */
export interface ProjectModuleNote {
  name: string;
  path: string;
  role: 'frontend' | 'backend' | 'shared' | 'other';
  techStack?: string;
  summary: string;
}

/** 项目级业务概览（回答“项目是干嘛的、解决什么问题、主要角色有哪些”） */
export interface ProjectBusinessOverview {
  summary: string;
  problemSolved: string;
  actors: string[];
  modules: ProjectModuleNote[];
  updatedAt: string;
}

/** 代码节点反向关联到的业务动作摘要（用于影响面双向查看） */
export interface LinkedBusinessFlowRef {
  flowId: string;
  title: string;
  domainPath: string[];
  stepId: string;
  stepTitle: string;
  triggerKind?: BusinessTriggerKind;
}

/** 后台暗线入口（定时任务 / 消息队列消费者 / 事件监听器） */
export interface BackgroundEntry {
  kind: 'cron' | 'event' | 'webhook';
  name: string;
  trigger: string;
  filePath: string;
  line: number;
  framework: 'spring' | 'express_node';
}

/** 自动识别出的子项目或前后端模块目录 */
export interface DetectedSubproject {
  dir: string;
  role: 'frontend' | 'backend' | 'fullstack' | 'unknown';
  frameworks: string[];
  proxyPrefixes?: string[];
}

/** 前后端接口跨端配对结果 */
export interface CrossEndRoutePair {
  method: string;
  normalizedPath: string;
  frontend?: {
    route: string;
    filePath: string;
    fnName?: string;
    line?: number;
    callers: Array<{ name: string; filePath: string; line?: number }>;
  };
  backend?: {
    route: string;
    filePath: string;
    fnName?: string;
    line?: number;
    framework?: string;
  };
  matchKind: 'exact' | 'suffix_prefix_stripped' | 'frontend_only' | 'backend_only';
}

/** 全仓业务与跨端接口侦察快照（供 AI 梳理项目业务树使用） */
export interface ProjectOverviewSnapshot {
  repoPath: string;
  repoName: string;
  indexed: boolean;
  savedOverview?: ProjectBusinessOverview;
  subprojects: DetectedSubproject[];
  pairedRoutes: CrossEndRoutePair[];
  frontendOnlyRoutes: CrossEndRoutePair[];
  backendOnlyRoutes: CrossEndRoutePair[];
  backgroundEntries: BackgroundEntry[];
  existingFlows: Array<{
    id: string;
    title: string;
    domainPath: string[];
    triggerKind?: BusinessTriggerKind;
    actor?: string;
    stepCount: number;
    stale?: boolean;
  }>;
}

export interface BusinessCodeRef {
  symbolUid?: string;
  symbolName: string;
  filePath: string;
  line?: number;
  role?: string;
}

export interface BusinessFlowStep {
  id: string;
  title: string;
  summary: string;
  lane?: string;
  condition?: string;
  isErrorPath?: boolean;
  collapsedNoise?: string[];
  codeRefs: BusinessCodeRef[];
  /** 步骤规则的可信度等级 */
  confidence?: StepConfidence;
  /** 证据缺口或源码校验说明（例如仅前端隐藏按钮、后端未见校验） */
  evidenceNote?: string;
}

export interface BusinessFlowEdge {
  from: string;
  to: string;
  label?: string;
  kind?: 'normal' | 'branch' | 'error' | 'async';
}

export interface BusinessFlow {
  id: string;
  repoPath: string;
  title: string;
  description: string;
  tags: string[];
  /** 业务树分组路径，例如 ["交易", "订单"] */
  domainPath?: string[];
  /** 发起人或触发角色，例如 "买家" / "定时任务" / "管理员" */
  actor?: string;
  /** 业务动作触发方式 */
  triggerKind?: BusinessTriggerKind;
  /** 人话触发入口说明，例如 "订单详情页 → 取消订单按钮" */
  entryLabel?: string;
  sourceKind: 'process' | 'route' | 'symbol' | 'manual';
  sourceRef: string;
  anchoredCommit?: string;
  createdAt: string;
  updatedAt: string;
  steps: BusinessFlowStep[];
  edges: BusinessFlowEdge[];
  stale?: boolean;
  staleReason?: string;
}
