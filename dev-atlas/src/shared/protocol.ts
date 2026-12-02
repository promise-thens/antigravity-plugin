/**
 * Dev Atlas 前后端共享协议类型定义：
 * 统一约束文件工作台（目录树/Markdown/代码编辑/冲突检测）与代码/业务路线图谱的数据结构。
 */

/** Dev Atlas 顶部一级工作台模式（文件编辑 / 代码路线 / 功能路线 / 业务路线） */
export type DevAtlasTab = 'editor' | 'code' | 'feature' | 'business';

/** Markdown 视图模式：纯编辑 / 左右分屏 / 纯预览 */
export type MdViewMode = 'edit' | 'split' | 'preview';

/** 组合项目中的单个成员文件夹定义 */
export interface WorkspaceGroupFolder {
  /** 成员文件夹的真实磁盘绝对路径 */
  path: string;
  /** 在组合项目树中展示的别名（同时用作虚拟相对路径首段） */
  alias: string;
}

/** 由多个独立本地文件夹逻辑聚合成的组合项目 */
export interface WorkspaceGroup {
  id: string;
  name: string;
  folders: WorkspaceGroupFolder[];
  createdAt: string;
  updatedAt: string;
}

/** 原生文件夹选择弹窗返回载荷 */
export interface PickFoldersResult {
  paths: string[];
  cancelled: boolean;
  supported: boolean;
  message?: string;
}

/** 持久化在 ${PLUGIN_DATA}/state.json 中的用户状态 */
export interface PersistedState {
  /** 上次打开的项目根目录绝对路径（或 group:<id>） */
  lastRoot: string;
  /** 最近打开过的常用项目目录列表（按最近使用倒序，最多 15 条） */
  recentRoots: string[];
  /** 已保存的多文件夹组合项目清单 */
  workspaceGroups: WorkspaceGroup[];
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

/** 画布高清图片或矢量图导出落盘返回结果 */
export interface SaveExportedAssetResult {
  absPath: string;
  relPath?: string;
  size: number;
  format: 'svg' | 'png';
}

/** open_dev_atlas 与 app_get_state 返回的轻量工作区引导载荷 */
export interface OpenWorkspaceResult {
  rootPath: string;
  filePath?: string;
  activeWorkspaces?: string[];
  recentRoots: string[];
  workspaceGroups?: WorkspaceGroup[];
  activeGroup?: WorkspaceGroup;
  mdViewMode: MdViewMode;
  showIgnored: boolean;
  initialTab?: DevAtlasTab;
  initialMode?: CodeBrowseMode;
  initialTarget?: string;
}

// ============================================================================
// 代码调用路线 & 业务路线协议类型
// ============================================================================

/** 代码视图左侧入口浏览模式（'processes' 仅保留用于历史工具调用参数兼容，UI 侧会映射至 'files'，'git' 对应 Git 改动影响面雷达） */
export type CodeBrowseMode = 'files' | 'processes' | 'routes' | 'symbols' | 'git';

/** 符号调用图展示范围：实时多步执行流 / 1 跳上下游影响 */
export type SymbolGraphViewMode = 'trace' | 'neighborhood';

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
  /** 已沉淀的功能路线数量 */
  businessFlowCount: number;
  /** 已沉淀的跨角色业务路线数量 */
  businessJourneyCount?: number;
  /** 是否为多文件夹组合项目 */
  isGroup?: boolean;
  /** 组合项目 ID */
  groupId?: string;
  /** 组合项目包含的成员文件夹真实路径列表 */
  memberPaths?: string[];
  /** 组合项目成员总数 */
  memberCount?: number;
  /** 组合项目中已完成索引的成员数量 */
  indexedMemberCount?: number;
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
  /** 识别出的路由来源框架（spring / express / nestjs / nextjs / nuxt / fastapi / flask / gin / echo / frontend_api / gitnexus 等） */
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
  /** 图谱中已索引的执行流真实总数（用于识别是否触达展示上限） */
  totalProcesses?: number;
  /** 本次目录查询允许返回的最大执行流条数 */
  processLimit?: number;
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
  /** 当前调用方方法内的 API 调用行，源码预览优先聚焦此处。 */
  callLine?: number;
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

/** 可在图谱首屏渲染后单独补齐的上游风险统计。 */
export type SymbolImpact = {
  risk?: string;
  impactedCount?: number;
};

export interface GraphPayload {
  title: string;
  subtitle?: string;
  sourceKind: 'process' | 'route' | 'symbol' | 'business';
  sourceRef: string;
  nodes: GraphNodeData[];
  edges: GraphEdgeData[];
  summary?: SymbolImpact & {
    /** 符号调用图当前展示模式（实时多步执行流 / 1 跳上下游影响） */
    viewMode?: SymbolGraphViewMode;
    /** 实时追踪是否触达深度或节点数量上限 */
    traceTruncated?: boolean;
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

/** 业务路线深挖状态：骨架登记 vs 已逐条读取源码深挖 */
export type BusinessFlowDetailLevel = 'outline' | 'detailed';

/** 业务步骤的源码证据可信度（已实锤 / 合理推断 / 待确认） */
export type StepConfidence = 'verified' | 'inferred' | 'unconfirmed';

/** 全仓侦察总账统计（包含未被截断的真实总量与已覆盖进度） */
export interface OverviewInventoryStats {
  totalPairedRoutes: number;
  totalFrontendOnlyRoutes: number;
  totalBackendOnlyRoutes: number;
  totalBackgroundEntries: number;
  totalUniqueEntries: number;
  coveredEntries: number;
  totalFlows: number;
  detailedFlows: number;
  outlineFlows: number;
  /** 明细列表是否因单次数量上限被截断（moduleBuckets 与总账统计始终保持全量） */
  truncated: boolean;
}

/** 按业务/路径前缀聚合的模块侦察账本（用于防止大仓遗漏模块） */
export interface OverviewModuleBucket {
  moduleKey: string;
  files: string[];
  totalCount: number;
  pairedCount: number;
  frontendOnlyCount: number;
  backendOnlyCount: number;
  backgroundCount: number;
  coveredCount: number;
  uncoveredEntries: string[];
  entries: string[];
}

/** 前端页面目录分组（用于交叉核对纯前端交互或可视化页面，避免遗漏） */
export interface FrontendPageGroup {
  dir: string;
  files: string[];
}

/** 业务路线列表的深挖进度汇总 */
export interface BusinessFlowsStats {
  total: number;
  detailed: number;
  outline: number;
  stale?: number;
}

/** 批量登记业务骨架的执行结果 */
export interface SaveBusinessOutlinesResult {
  repoPath: string;
  created: Array<{ id: string; title: string; domainPath: string[] }>;
  updated: Array<{ id: string; title: string; domainPath: string[] }>;
  skippedDetailed: Array<{ id: string; title: string; reason: string }>;
  stats: {
    total: number;
    detailed: number;
    outline: number;
  };
}

/** 业务路线轻量摘要条目（compact 模式专用，省略 steps/edges/fileHashes 以节省上下文） */
export interface BusinessFlowCompactItem {
  id: string;
  title: string;
  description: string;
  domainPath: string[];
  detailLevel: BusinessFlowDetailLevel;
  actor?: string;
  triggerKind?: BusinessTriggerKind;
  entryLabel?: string;
  sourceKind: BusinessFlow['sourceKind'];
  sourceRef: string;
  stepCount: number;
  entryFiles?: string[];
  unconfirmedCount?: number;
  stale?: boolean;
  staleReason?: string;
  changedFiles?: string[];
  changedStepIds?: string[];
}

/** 单条或批量精准读取功能路线的返回结果 */
export interface GetBusinessFlowsResult {
  repoPath: string;
  flows: BusinessFlow[];
  /** 传入但未在当前项目文档中命中的功能路线 ID（去重并保持请求顺序） */
  missingIds: string[];
}

/** 批量保存已深挖业务路线的极简回执（仅返回进度与剩余待挖域，不回显 steps） */
export interface SaveBusinessFlowsBatchResult {
  repoPath: string;
  saved: Array<{
    id: string;
    title: string;
    domainPath: string[];
    detailLevel: BusinessFlowDetailLevel;
    stepCount: number;
    upgradedFromOutline: boolean;
  }>;
  stats: {
    total: number;
    detailed: number;
    outline: number;
  };
  remainingDomains: Array<{
    domain: string;
    outlineCount: number;
  }>;
}

/** 模块工作包内按引用频次聚类的核心源码文件条目 */
export interface ModuleWorkpackFileCluster {
  filePath: string;
  flowIds: string[];
  symbols: string[];
}

/** 模块工作包内的单条业务功能线索 */
export interface ModuleWorkpackFlowItem {
  id: string;
  title: string;
  description: string;
  domainPath: string[];
  detailLevel: BusinessFlowDetailLevel;
  actor?: string;
  triggerKind?: BusinessTriggerKind;
  entryLabel?: string;
  sourceKind: BusinessFlow['sourceKind'];
  sourceRef: string;
  entryRefs?: BusinessCodeRef[];
}

/** 单模块待深挖工作包（供干净上下文子代理或无状态串行续挖领取任务） */
export interface ModuleWorkpackResult {
  repoPath: string;
  selectedDomain: string | null;
  overview?: Pick<ProjectBusinessOverview, 'summary' | 'problemSolved' | 'actors'>;
  stats: {
    total: number;
    detailed: number;
    outline: number;
  };
  pendingDomains: Array<{
    domain: string;
    outlineCount: number;
    totalCount: number;
  }>;
  subDomains?: Array<{
    domain: string;
    outlineCount: number;
  }>;
  totalMatchingInDomain: number;
  hasMoreInDomain: boolean;
  existingDetailedTitles: string[];
  flows: ModuleWorkpackFlowItem[];
  clusteredFiles: ModuleWorkpackFileCluster[];
}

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

/** 后台暗线入口（定时任务 / XXL-JOB / Quartz / 消息队列消费者 / 事件监听器） */
export interface BackgroundEntry {
  kind: 'cron' | 'event' | 'webhook';
  name: string;
  trigger: string;
  filePath: string;
  line: number;
  /** 识别出的后台任务或监听框架（如 spring / xxl-job / quartz / express_node / nestjs / celery / apscheduler / robfig/cron） */
  framework: 'spring' | 'xxl-job' | 'quartz' | 'express_node' | string;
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

/** 仓库高密度元数据文件类别 */
export type MetadataFileKind = 'openapi' | 'schema' | 'sql' | 'mapper' | 'router';

/** 仓库高密度元数据文件条目（供 AI 梳理快速定位路由表、契约与数据模型，减少盲扫 Token） */
export interface MetadataFileEntry {
  /** 相对于工作区根路径的 POSIX 相对路径（组合项目带 `<alias>/` 前缀） */
  path: string;
  /** 元数据文件类型分类 */
  kind: MetadataFileKind;
  /** 可选展示标签 */
  label?: string;
}

/** 全仓业务与跨端接口侦察快照（供 AI 梳理项目业务树使用） */
export interface ProjectOverviewSnapshot {
  repoPath: string;
  repoName: string;
  indexed: boolean;
  /** 组合项目成员文件夹映射（仅 group:<id> 返回） */
  members?: WorkspaceGroupFolder[];
  savedOverview?: ProjectBusinessOverview;
  subprojects: DetectedSubproject[];
  /** 全仓未截断总账与覆盖率统计 */
  inventoryStats: OverviewInventoryStats;
  /** 按模块聚合的未截断功能入口账本 */
  moduleBuckets: OverviewModuleBucket[];
  /** 扫描到的前端页面目录与文件清单，用于交叉核对纯前端功能 */
  frontendPages?: FrontendPageGroup[];
  /** 嗅探到的仓库高密度元数据文件清单（接口契约、Schema、SQL DDL、Mapper、路由表等） */
  metadataFiles?: MetadataFileEntry[];
  /** 若本次按模块过滤拉取了明细，记录生效的过滤词 */
  appliedModuleFilter?: string;
  pairedRoutes: CrossEndRoutePair[];
  frontendOnlyRoutes: CrossEndRoutePair[];
  backendOnlyRoutes: CrossEndRoutePair[];
  backgroundEntries: BackgroundEntry[];
  existingFlows: Array<{
    id: string;
    title: string;
    domainPath: string[];
    detailLevel: BusinessFlowDetailLevel;
    sourceRef: string;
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

/** 业务步骤涉及的数据来源（数据表 / 字典 / 接口 / 时序库及筛选口径） */
export interface BusinessDataSource {
  /** 来源名称，例如表名 `t_well_history`、字典 `well_site_type` 或接口路径 */
  source: string;
  /** 涉及的关键字段名列表 */
  fields?: string[];
  /** 查询、过滤、排序、时间窗或去重口径说明 */
  filter?: string;
}

export interface BusinessFlowStep {
  id: string;
  title: string;
  summary: string;
  lane?: string;
  condition?: string;
  isErrorPath?: boolean;
  collapsedNoise?: string[];
  /** 取数来源：表名、字典编码或数据源及其关键字段、过滤口径 */
  dataSources?: BusinessDataSource[];
  /** 当前步骤消费的输入字段或用户操作参数列表 */
  inputs?: string[];
  /** 当前步骤产出的输出字段或返回值列表 */
  outputs?: string[];
  /** 核心计算、汇总或换算公式（精确到字段级运算，供前后端互相核对） */
  formula?: string;
  /** 关键业务规则、单位换算、阈值判断、空值兜底或字段契约差异说明 */
  rules?: string[];
  /** 页面/Canvas/图表呈现与交互联动说明（只写字段如何驱动展示，不写渲染框架细节） */
  uiEffect?: string;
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
  /** 深挖等级：outline=待深挖骨架，detailed=已读源码完整步骤（缺省且有步骤按 detailed 处理） */
  detailLevel?: BusinessFlowDetailLevel;
  /** 骨架阶段可选绑定的入口源码定位，方便直接跳源码及反向关联 */
  entryRefs?: BusinessCodeRef[];
  anchoredCommit?: string;
  createdAt: string;
  updatedAt: string;
  steps: BusinessFlowStep[];
  edges: BusinessFlowEdge[];
  /** 保存或核对时各锚定源码文件的 16 位 SHA-256 指纹，用于文件级精准标脏 */
  fileHashes?: Record<string, string>;
  /** 保存或核对时带行号 codeRef 周围代码块窗口的 16 位局部指纹，用于同文件无关改动去噪 */
  refHashes?: Record<string, string>;
  /** 动态检测出内容已变更或缺失的源码文件路径列表 */
  changedFiles?: string[];
  /** 动态计算出的受变更源码影响的步骤 ID 列表 */
  changedStepIds?: string[];
  stale?: boolean;
  staleReason?: string;
}

// ============================================================================
// 跨角色泳道图「业务路线」协议类型（兼容主流程 / 实体生命周期 / 角色旅程）
// ============================================================================

/** 业务路线的视角分类：端到端主流程 / 实体生命周期 / 角色旅程 */
export type BusinessJourneyCategory = 'main_flow' | 'entity_lifecycle' | 'role_journey';

/** 泳道角色类型，用于泳道配色与语义标注 */
export type BusinessJourneyLaneKind =
  | 'actor'
  | 'frontend'
  | 'backend'
  | 'async'
  | 'external'
  | 'data';

/** 泳道图业务环节节点类型 */
export type BusinessJourneyNodeKind =
  | 'start'
  | 'action'
  | 'decision'
  | 'manual'
  | 'async'
  | 'end'
  | 'error';

/** 业务路线中的单条角色/端泳道定义 */
export interface BusinessJourneyLane {
  id: string;
  /** 泳道显示名称，例如「用户」「前端页面」「订单服务」「定时任务」「第三方支付」 */
  label: string;
  /** 泳道角色语义类型 */
  kind?: BusinessJourneyLaneKind;
  /** 可选泳道职责说明 */
  description?: string;
}

/** 业务路线中的单个业务环节节点（支持关联功能卡片、直挂源码或纯人工/外部节点） */
export interface BusinessJourneyNode {
  id: string;
  /** 所属泳道 ID（对应 BusinessJourneyLane.id） */
  laneId: string;
  title: string;
  summary: string;
  /** 节点语义类型 */
  nodeKind?: BusinessJourneyNodeKind;
  /** 可选业务阶段标签，例如「下单阶段」「履约阶段」 */
  stage?: string;
  /** 可选状态变化描述，例如「待支付 → 已支付」 */
  stateChange?: string;
  /** 关键流转条件、约束或异常处理规则 */
  rules?: string[];
  /** 关联的功能路线卡片 ID 列表（强联动：变更自动标脏并支持双向跳转） */
  linkedFlowIds?: string[];
  /** 可选：未关联功能路线时直接挂载的代码锚点 */
  codeRefs?: BusinessCodeRef[];
  /** 证据可信度（verified / inferred / unconfirmed） */
  confidence?: StepConfidence;
  /** 证据缺口或跨模块断链说明 */
  evidenceNote?: string;
}

/** 业务路线中的有向流转边（支持条件分支、异常回退与异步触发） */
export interface BusinessJourneyEdge {
  from: string;
  to: string;
  label?: string;
  kind?: 'normal' | 'branch' | 'error' | 'async';
}

/** 跨角色泳道图业务路线完整文档 */
export interface BusinessJourney {
  id: string;
  repoPath: string;
  title: string;
  description: string;
  /** 视角分类：端到端主流程 / 实体生命周期 / 角色旅程 */
  category: BusinessJourneyCategory;
  /** 当分类为实体生命周期或围绕核心对象时，标注核心实体名，例如「订单」 */
  entityName?: string;
  /** 业务主线的触发起点说明 */
  trigger?: string;
  /** 业务主线的预期终态结果说明 */
  outcome?: string;
  tags: string[];
  lanes: BusinessJourneyLane[];
  nodes: BusinessJourneyNode[];
  edges: BusinessJourneyEdge[];
  anchoredCommit?: string;
  /** 仅记录节点直挂 codeRefs 的 16 位 SHA-256 指纹 */
  fileHashes?: Record<string, string>;
  createdAt: string;
  updatedAt: string;
  /** 动态检测：关联功能变更或直挂源码变更时为 true */
  stale?: boolean;
  staleReason?: string;
  /** 动态检测出的受源码变更波及的关联功能 ID */
  staleFlowIds?: string[];
  /** 动态检测出的缺失功能卡片 ID */
  missingFlowIds?: string[];
  /** 动态检测出的直挂源码变更或缺失文件路径 */
  changedFiles?: string[];
  /** 动态计算出的受变更影响的节点 ID 列表 */
  changedNodeIds?: string[];
}

/** 业务路线轻量摘要条目（compact 模式专用，省略详细节点/边与文件指纹） */
export interface BusinessJourneyCompactItem {
  id: string;
  title: string;
  description: string;
  category: BusinessJourneyCategory;
  entityName?: string;
  trigger?: string;
  outcome?: string;
  laneCount: number;
  nodeCount: number;
  linkedFlowCount: number;
  stale?: boolean;
  staleReason?: string;
  staleFlowIds?: string[];
  missingFlowIds?: string[];
  changedFiles?: string[];
  changedNodeIds?: string[];
}

/** 业务路线统计汇总 */
export interface BusinessJourneysStats {
  total: number;
  mainFlow: number;
  entityLifecycle: number;
  roleJourney: number;
  stale: number;
}

/** 批量保存业务路线的精简回执 */
export interface SaveBusinessJourneysBatchResult {
  repoPath: string;
  saved: Array<{
    id: string;
    title: string;
    category: BusinessJourneyCategory;
    laneCount: number;
    nodeCount: number;
    updated: boolean;
  }>;
  stats: BusinessJourneysStats;
}

/** 单条业务路线刷新直挂指纹后的结果明细 */
export interface AcknowledgeJourneyItemResult {
  id: string;
  title: string;
  hashedFileCount: number;
  missingFiles: string[];
  stillStaleFlowIds: string[];
  stillStale: boolean;
}

/** 批量确认业务路线直挂源码无变更（刷新指纹）的汇总结果 */
export interface AcknowledgeJourneysResult {
  repoPath: string;
  acknowledged: AcknowledgeJourneyItemResult[];
  notFoundIds: string[];
}

/** 单条或批量精准读取业务路线（整体流程图）的返回结果 */
export interface GetBusinessJourneysResult {
  repoPath: string;
  journeys: BusinessJourney[];
  /** 传入但未在当前项目文档中命中的业务路线 ID（去重并保持请求顺序） */
  missingIds: string[];
  /** 当 includeLinkedFlows=true 时，顺带返回关联功能卡片的轻量摘要列表（已去重） */
  linkedFlows?: BusinessFlowCompactItem[];
}

/** 业务路线轻量版本号与统计快照（供前端低开销轮询判断资产是否变化） */
export interface AtlasRevisionResult {
  repoPath: string;
  revision: string;
  updatedAt: string;
  flowStats: BusinessFlowsStats;
  journeyStats: BusinessJourneysStats;
}

// ============================================================================
// Git 改动影响面雷达协议类型
// ============================================================================

/** Git 改动对比模式：工作区未提交改动 / 最近一次提交 / 对比主干分支 */
export type GitImpactMode = 'working' | 'last_commit' | 'base_branch';

/** 单个文件的 Git 变更状态 */
export type GitFileChangeStatus = 'modified' | 'added' | 'deleted' | 'untracked';

/** Git diff 解析出的单个连续改动行区间（1-based 闭区间） */
export interface GitChangedRange {
  /** 新文件视角下的起始行号（>= 1） */
  startLine: number;
  /** 新文件视角下的结束行号（>= startLine） */
  endLine: number;
  /** 可选：变更前旧文件起始行号（用于删除 hunk 或行偏移回溯） */
  oldStartLine?: number;
  /** 可选：变更前旧文件结束行号 */
  oldEndLine?: number;
}

/** 单个改动源码文件及其局部改动区间与波及对象索引 */
export interface GitChangedFileImpact {
  /** 相对于工作区的 POSIX 路径（组合项目带 `<alias>/` 前缀） */
  filePath: string;
  /** Git 变更状态 */
  status: GitFileChangeStatus;
  /** 精确改动行区间列表 */
  ranges: GitChangedRange[];
  /** 组合项目所属成员别名（单仓省略） */
  memberAlias?: string;
  /** 该文件内直接受改动区间命中的符号 UID 列表 */
  affectedSymbolUids?: string[];
  /** 该文件关联到的受影响功能路线 ID 列表 */
  affectedFlowIds?: string[];
}

/** Git 改动直接命中的符号及其 1~2 跳上游调用方 */
export interface GitAffectedSymbolImpact {
  uid: string;
  name: string;
  kind: string;
  filePath: string;
  startLine?: number;
  endLine?: number;
  /** 命中原因说明 */
  reason: string;
  /** 1~2 跳上游调用方清单 */
  callers: Array<{
    uid?: string;
    name: string;
    kind?: string;
    filePath?: string;
    startLine?: number;
    hop: 1 | 2;
  }>;
  /** 关联受波及的路由标识列表 */
  impactedRoutes?: string[];
}

/** 受 Git 改动直接或间接波及的前后端接口路由 */
export interface GitAffectedRouteImpact {
  route: string;
  handler: string;
  method?: string;
  fnName?: string;
  line?: number;
  routeKind?: 'backend_route' | 'frontend_api';
  framework?: string;
  pairedBackendRoute?: string;
  pairedFrontendApis?: Array<{
    route: string;
    handler: string;
    fnName?: string;
    line?: number;
  }>;
  /** 波及该路由的原因说明 */
  reasons: string[];
  /** 关联命中的改动或上游符号名称 */
  matchedSymbols?: string[];
}

/** 受 Git 改动波及的功能路线卡片及其具体命中步骤 */
export interface GitAffectedFlowImpact {
  flowId: string;
  title: string;
  domainPath: string[];
  detailLevel: BusinessFlowDetailLevel;
  triggerKind?: BusinessTriggerKind;
  matchedStepIds: string[];
  matchedStepTitles?: string[];
  matchedFiles: string[];
  reasons: string[];
}

/** 受 Git 改动波及的业务主线节点详情 */
export interface GitAffectedJourneyNode {
  nodeId: string;
  title: string;
  laneId: string;
  linkedFlowIds?: string[];
  matchedFiles?: string[];
}

/** 受 Git 改动波及的整体业务路线 */
export interface GitAffectedJourneyImpact {
  journeyId: string;
  title: string;
  category: BusinessJourneyCategory;
  entityName?: string;
  matchedNodeIds: string[];
  matchedNodes: GitAffectedJourneyNode[];
  linkedFlowIds: string[];
  reasons: string[];
}

/** Git 改动影响面雷达完整分析结果 */
export interface GitImpactResult {
  repoPath: string;
  isGitRepo: boolean;
  mode: GitImpactMode;
  /** 实际使用的对比基准分支（mode 为 base_branch 时返回） */
  baseRef?: string;
  /** 各维度影响面数量汇总 */
  summary: {
    changedFiles: number;
    affectedSymbols: number;
    affectedRoutes: number;
    affectedFlows: number;
    affectedJourneys: number;
  };
  changedFiles: GitChangedFileImpact[];
  affectedSymbols: GitAffectedSymbolImpact[];
  affectedRoutes: GitAffectedRouteImpact[];
  affectedFlows: GitAffectedFlowImpact[];
  affectedJourneys: GitAffectedJourneyImpact[];
  /** 非阻塞告警或降级说明（如非 Git 目录、单提交仓库、未建索引或大 diff 截断） */
  warnings?: string[];
  /** 是否因文件或符号数量触达上限而截断 */
  truncated?: boolean;
}
