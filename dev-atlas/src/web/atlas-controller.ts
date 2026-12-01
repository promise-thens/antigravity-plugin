import type {
  AtlasRevisionResult,
  BusinessCodeRef,
  BusinessFlow,
  BusinessFlowStep,
  BusinessJourney,
  CodeBrowseMode,
  CodeCatalog,
  CodeSnippetResult,
  DeleteProjectMode,
  DevAtlasTab,
  GraphNodeData,
  GraphPayload,
  LinkedBusinessFlowRef,
  PickFoldersResult,
  ProjectBusinessOverview,
  ProjectInfo,
  ProjectModuleNote,
  RouteSummary,
  SaveExportedAssetResult,
  ScanJob,
  SearchHit,
  SearchResults,
  SymbolGraphViewMode,
  SymbolImpact,
  SymbolHit,
  TreeEntry,
  WorkspaceGroup,
} from '../shared/protocol.js';
import { AtlasTreeView } from './atlas-tree.js';
import { BusinessNodeFinder } from './business-node-finder.js';
import type { AppBridge } from './bridge.js';
import type { CanvasExportMeta } from './canvas-viewport.js';
import { GraphCanvas } from './graph-canvas.js';
import { renderHighlightedSnippet, renderInlinePreview } from './highlight.js';
import { createFileIcon, createFolderIcon } from './icons.js';
import {
  BusinessMindMap,
  buildBusinessMindMapTree,
  type MindMapNode,
} from './mindmap-canvas.js';
import type { Reference } from './references.js';
import { StackView } from './stack-view.js';
import { serializeStandaloneSvg, svgToPngBase64 } from './svg-export.js';

/** 将文件相对路径统一为 POSIX 正斜杠格式并去除前导斜杠 */
function normalizeRelPath(rawPath?: string): string {
  return (rawPath || '').replace(/\\/g, '/').replace(/^\/+/, '').trim();
}

/** 判断业务路线是否仍处于待深挖骨架状态 */
function isFlowOutline(flow: BusinessFlow): boolean {
  return flow.detailLevel === 'outline' || (!flow.detailLevel && flow.steps.length === 0);
}

/** 汇总业务路线列表的已深挖/待深挖进度与百分比 */
function computeFlowProgress(flows: BusinessFlow[]): {
  total: number;
  detailed: number;
  outline: number;
  pct: number;
} {
  const total = flows.length;
  const outline = flows.filter(isFlowOutline).length;
  const detailed = total - outline;
  const pct = total > 0 ? Math.round((detailed / total) * 100) : 0;
  return { total, detailed, outline, pct };
}

type SymbolTarget = { uid?: string; name?: string; filePath?: string; previewLine?: number };
type GraphSelection =
  | ({ kind: 'symbol' } & SymbolTarget)
  | { kind: 'route'; route: string }
  | { kind: 'process'; processName: string; processId?: string };

export type CodeDisplayView = 'vertical' | 'horizontal' | 'stack';

/** 业务思维导图支持的四个预设展开层级 */
type BizExpandLevel = 'top-domains' | 'sub-domains' | 'flows' | 'steps';

/** 顶栏视图层级按钮展示态（包含节点手动局部展开时的自定义态） */
type BizExpandLevelDisplay = BizExpandLevel | 'custom';

/** 画布导出保存目标目录 */
type CanvasExportDestination = 'workspace' | 'downloads' | 'desktop';

/** 实时监听激活态短周期与空闲检测周期（毫秒） */
const LIVE_WATCH_BURST_INTERVAL_MS = 3500;
const LIVE_WATCH_IDLE_INTERVAL_MS = 9000;
const LIVE_WATCH_BURST_DURATION_MS = 5 * 60 * 1000;

/** 拼接功能路线资产轻量指纹串，便于轮询比对是否有新增/变更 */
function formatFeatureRevisionKey(rev: AtlasRevisionResult): string {
  return [
    rev.revision,
    rev.flowStats.total,
    rev.flowStats.detailed,
    rev.flowStats.outline,
    rev.flowStats.stale ?? 0,
  ].join('|');
}

/** 根据锚点定位信息定位并防止原生不支持 anchor-positioning 的弹出层溢出视口 */
function positionPopoverNearTrigger(trigger: HTMLElement, popover: HTMLElement, alignEnd = false): void {
  const btnRect = trigger.getBoundingClientRect();
  const popRect = popover.getBoundingClientRect();
  const desiredLeft = alignEnd ? btnRect.right - popRect.width : btnRect.left;
  const left = Math.max(8, Math.min(desiredLeft, window.innerWidth - popRect.width - 8));
  let top = btnRect.bottom + 6;
  if (top + popRect.height > window.innerHeight - 8 && btnRect.top - popRect.height - 6 >= 8) {
    top = btnRect.top - popRect.height - 6;
  } else {
    top = Math.max(8, Math.min(top, window.innerHeight - popRect.height - 8));
  }
  popover.style.left = `${left}px`;
  popover.style.top = `${top}px`;
}

/** 判断两个字符串集合包含的元素是否完全一致 */
function setsEqual(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

const BIZ_TRIGGER_LABELS: Record<string, string> = {
  ui_action: '界面操作',
  api: '接口调用',
  cron: '定时任务',
  event: '事件/消息',
  webhook: '外部回调',
  manual: '手工整理',
};

const BIZ_CONFIDENCE_META: Record<string, { label: string; cls: string }> = {
  verified: { label: '✅ 源码实锤', cls: 'is-fresh' },
  inferred: { label: '💡 合理推断', cls: 'is-info' },
  unconfirmed: { label: '⚠️ 待确认', cls: 'is-stale' },
};

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`页面缺少必需元素 #${id}`);
  return node as T;
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function freshnessLabel(project: ProjectInfo): { text: string; cls: string } {
  switch (project.freshness) {
    case 'fresh':
      return { text: '索引最新', cls: 'is-fresh' };
    case 'stale':
      return { text: '代码有变更', cls: 'is-stale' };
    case 'missing_dir':
      return { text: '路径失效', cls: 'is-missing' };
    default:
      return { text: '未扫描', cls: '' };
  }
}

export interface AtlasControllerCallbacks {
  onOpenFileInEditor: (relPath: string, line?: number) => Promise<void>;
  onSwitchRoot: (repoPath: string) => Promise<void>;
  onSwitchTab: (tab: DevAtlasTab) => Promise<void>;
  onProjectsUpdated: (projects: ProjectInfo[]) => void;
  onGroupsUpdated: (groups: WorkspaceGroup[], switchToRoot?: string) => void;
  onAttachReference: (item: Reference) => void;
  onFlowsUpdated?: (flows: BusinessFlow[]) => void;
  onJumpToBusinessJourney?: (journeyId: string, nodeId?: string) => void;
  showToast: (message: string, kind?: 'info' | 'success' | 'error') => void;
}

/** 右键“研究此线”支持的分析视角 */
export type ResearchAngle = 'deep' | 'trace' | 'risk' | 'impact' | 'contract';

/** 各研究视角对应的展示标题与精细化提示词指令 */
const RESEARCH_ANGLES: Record<ResearchAngle, { label: string; instruction: string }> = {
  deep: {
    label: '全面深度研究',
    instruction:
      '请围绕这条线展开全面深度研究：结合上下游源码与数据流，梳清触发入口、核心处理逻辑、持久化/副作用及返回结果，并总结关键设计与注意点。',
  },
  trace: {
    label: '追通完整实现链路',
    instruction:
      '请顺着这条线把完整源码调用链追通：从前端交互/接口入口（或事件触发）一路追到后端处理、内部函数调用与数据存储读写，标注关键文件路径、符号名称及参数流转。',
  },
  risk: {
    label: '排查边界与潜在隐患',
    instruction:
      '请重点排查这条线上的边界条件与潜在隐患：关注异常分支、空值与并发一致性、权限或参数校验遗漏、超时重试与失败兜底逻辑，并给出具体源码依据。',
  },
  impact: {
    label: '评估改动影响面',
    instruction:
      '请评估修改这条线会影响哪些上下游模块：列出直接与间接调用方、共享数据结构或接口契约、跨端配对及关联业务流程，并给出修改与回归验证建议。',
  },
  contract: {
    label: '核对字段与计算口径',
    instruction:
      '请重点核对这条线涉及的接口入参/出参字段、类型定义、状态枚举与关键计算/过滤口径，确认前后端或跨模块间是否存在命名差异、单位不一致或隐式默认值。',
  },
};

/** 通用节点右键菜单挂载的目标实体描述 */
type AtlasContextTarget =
  | { source: 'biz-mindmap' | 'biz-outline'; node: MindMapNode }
  | { source: 'biz-outline-root' }
  | { source: 'biz-outline-domain'; domainPath: string }
  | { source: 'biz-outline-flow'; flow: BusinessFlow }
  | { source: 'code-graph' | 'code-stack'; node: GraphNodeData };

/**
 * 代码路线 / 业务路线 / 索引管理子控制器：
 * 懒加载管理底层 GitNexus 索引状态与图谱渲染，并通过轻量回调与文件编辑器双向打通。
 */
export class AtlasController {
  private readonly bridge: AppBridge;
  private readonly callbacks: AtlasControllerCallbacks;

  private activeRepoPath = '';
  private activeGroup: WorkspaceGroup | null = null;
  private workspaceGroups: WorkspaceGroup[] = [];
  private recentRoots: string[] = [];
  private activeWorkspaces: string[] = [];
  private editingGroupId: string | null = null;
  private draftGroupFolders: Array<{ path: string; alias: string }> = [];
  private groupNameManuallyEdited = false;
  private projects: ProjectInfo[] = [];
  private projectsLoaded = false;
  private initialProjectsRequest?: Promise<ProjectInfo[]>;
  private currentMode: CodeBrowseMode = 'files';
  private symbolGraphViewMode: SymbolGraphViewMode = 'trace';
  // 请求序号同时保护图谱、延迟加载的影响面和自动打开的文件入口。
  private graphSelection: GraphSelection | null = null;
  private graphSeq = 0;
  private sourceLocation?: { filePath: string; line?: number };
  private pendingGraph?: { key: string; promise: Promise<void> };
  private codeDisplayView: CodeDisplayView = 'vertical';
  private catalog: Pick<CodeCatalog, 'repoPath' | 'routes'> | null = null;
  private symbolSearchHits: SymbolHit[] = [];
  private get activeRouteName(): string {
    return this.graphSelection?.kind === 'route' ? this.graphSelection.route : '';
  }

  private get activeSymbolUid(): string {
    return this.graphSelection?.kind === 'symbol' ? this.graphSelection.uid || '' : '';
  }
  private currentCodeGraph: GraphPayload | null = null;
  private selectedCodeNode: GraphNodeData | null = null;
  // 「项目文件」完整目录树缓存与展开状态
  private fileDirCache = new Map<string, TreeEntry[]>();
  private fileDirLoading = new Map<string, Promise<void>>();
  private expandedFileDirs = new Set<string>();
  private expandedFiles = new Set<string>();
  private fileSymbolsCache = new Map<string, SymbolHit[]>();
  private fileSymbolsLoading = new Map<string, Promise<void>>();
  private fileSearchHits: SearchHit[] = [];
  private fileSearchTruncated = false;
  private fileSearchSeq = 0;
  private activeFileRelPath = '';
  private catalogRouteByFile = new Map<string, RouteSummary[]>();
  private catalogEntryCountByDir = new Map<string, number>();
  private lastRenderedMode: CodeBrowseMode = 'files';
  private businessFlows: BusinessFlow[] = [];
  private businessJourneys: BusinessJourney[] = [];
  private bizFlowsLoadedForRepo = '';
  private businessLoadSeq = 0;
  private projectOverview: ProjectBusinessOverview | null = null;
  private editingFlowMetaId: string | null = null;
  private linkedBizSeq = 0;
  private bizSnippetRenderToken = 0;
  private readonly bizSnippetCache = new Map<string, CodeSnippetResult>();
  private selectedBizNodeId = 'root';
  private expandedBizNodes = new Set<string>();
  private bizExpandedInitialized = false;
  private isEditingBizStep = false;
  /** 防止切回工作台触发并发静默刷新 */
  private isRefreshingBizFlows = false;
  /** P2-2 画布图片导出目标目录偏好 */
  private exportDestination: CanvasExportDestination = 'workspace';
  /** P2-3 功能路线实时生长监听状态与并发保护 */
  private liveWatchTimer: number | undefined;
  private liveWatchSyncedTimer: number | undefined;
  private liveWatchInFlight = false;
  private liveWatchPaused = false;
  private liveWatchBurstUntil = 0;
  private lastAtlasRevisionKey = '';
  private featureTabObserver?: MutationObserver;
  private readonly handleDocVisibilityChange: () => void;
  private currentMindMapRoot: MindMapNode | null = null;
  private pendingBizJump: { flowId: string; stepId?: string } | null = null;
  private pendingDeleteProject: ProjectInfo | null = null;
  private activeJob: ScanJob | null = null;
  private scanPollTimer: number | undefined;
  private searchTimer: number | undefined;

  private readonly atlasTree: AtlasTreeView;
  private readonly bizTree: AtlasTreeView;
  private readonly codeCanvas: GraphCanvas;
  private readonly stackView: StackView;
  private readonly bizMindMap: BusinessMindMap;
  private readonly bizNodeFinder: BusinessNodeFinder;

  // 关键 DOM 引用
  private readonly btnIndexStatus = el<HTMLButtonElement>('btn-index-status');
  private readonly scanBanner = el<HTMLDivElement>('scan-banner');
  private readonly scanBannerTitle = el<HTMLElement>('scan-banner-title');
  private readonly scanBannerPhase = el<HTMLSpanElement>('scan-banner-phase');
  private readonly scanBannerBar = el<HTMLDivElement>('scan-banner-bar');
  private readonly scanBannerPct = el<HTMLSpanElement>('scan-banner-pct');
  private readonly btnCancelScan = el<HTMLButtonElement>('btn-cancel-scan');

  private readonly codeWorkspace = el<HTMLDivElement>('code-workspace');
  private readonly bizWorkspace = el<HTMLDivElement>('biz-workspace');
  private readonly viewBusinessEl = el<HTMLElement>('view-business');
  private readonly bizInspectorEl = el<HTMLElement>('biz-inspector');
  private readonly modeButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('#view-code .atlas-seg-btn'));
  private readonly codeSearchInput = el<HTMLInputElement>('code-search-input');
  private readonly chkHideVendor = el<HTMLInputElement>('chk-hide-vendor');
  private readonly chkIncludeTests = el<HTMLInputElement>('chk-include-tests');
  private readonly codeCatalogCount = el<HTMLSpanElement>('code-catalog-count');
  private readonly codeTreeHost = el<HTMLDivElement>('code-atlas-tree');
  private readonly codeGraphTitle = el<HTMLSpanElement>('code-graph-title');
  private readonly codeGraphSub = el<HTMLSpanElement>('code-graph-sub');
  private readonly btnViewVertical = el<HTMLButtonElement>('btn-view-vertical');
  private readonly btnViewHorizontal = el<HTMLButtonElement>('btn-view-horizontal');
  private readonly btnViewStack = el<HTMLButtonElement>('btn-view-stack');
  private readonly symbolScopeToggle = el<HTMLDivElement>('symbol-scope-toggle');
  private readonly btnSymbolTrace = el<HTMLButtonElement>('btn-symbol-trace');
  private readonly btnSymbolNeighbors = el<HTMLButtonElement>('btn-symbol-neighbors');
  private readonly canvasZoomControls = el<HTMLDivElement>('canvas-zoom-controls');
  private readonly btnCodeZoomOut = el<HTMLButtonElement>('btn-code-zoom-out');
  private readonly btnCodeFit = el<HTMLButtonElement>('btn-code-fit');
  private readonly btnCodeZoomIn = el<HTMLButtonElement>('btn-code-zoom-in');
  private readonly btnCodeExportImg = el<HTMLButtonElement>('btn-code-export-img');
  private readonly codeExportPopover = el<HTMLDivElement>('code-export-popover') as HTMLDivElement & {
    hidePopover?: () => void;
  };
  private readonly btnAttachCodeRoute = el<HTMLButtonElement>('btn-attach-code-route');
  private readonly btnDeriveBusiness = el<HTMLButtonElement>('btn-derive-business');
  private readonly codeCanvasStage = el<HTMLDivElement>('code-canvas-stage');
  private readonly codeGraphLoading = el<HTMLDivElement>('code-graph-loading');
  private readonly codeLoadingTarget = el<HTMLSpanElement>('code-loading-target');
  private readonly codeCanvasEmpty = el<HTMLDivElement>('code-canvas-empty');
  private readonly codeEmptyTitle = el<HTMLDivElement>('code-empty-title');
  private readonly codeEmptyDesc = el<HTMLDivElement>('code-empty-desc');
  private readonly codeEmptyActions = el<HTMLDivElement>('code-empty-actions');
  private readonly codeStackStage = el<HTMLDivElement>('code-stack-stage');

  private readonly codeInspectorTitle = el<HTMLDivElement>('code-inspector-title');
  private readonly codeInspectorMeta = el<HTMLDivElement>('code-inspector-meta');
  private readonly btnOpenInEditor = el<HTMLButtonElement>('btn-open-in-editor');
  private readonly btnPivotSymbol = el<HTMLButtonElement>('btn-pivot-symbol');
  private readonly codeImpactBox = el<HTMLDivElement>('code-impact-box');
  private readonly codeImpactBody = el<HTMLDivElement>('code-impact-body');
  private readonly codeLinkedBizBox = el<HTMLDivElement>('code-linked-biz-box');
  private readonly codeLinkedBizList = el<HTMLDivElement>('code-linked-biz-list');
  private readonly codeSnippetTitle = el<HTMLDivElement>('code-snippet-title');
  private readonly codeSnippetView = el<HTMLDivElement>('code-snippet-view');

  private readonly btnNewBusinessFlow = el<HTMLButtonElement>('btn-new-business-flow');
  private readonly btnExportBizTree = el<HTMLButtonElement>('btn-export-biz-tree');
  private readonly btnAiDiscoverProject = el<HTMLButtonElement>('btn-ai-discover-project');
  private readonly btnBizDeepenNext = el<HTMLButtonElement>('btn-biz-deepen-next');
  private readonly btnBizSyncStale = el<HTMLButtonElement>('btn-biz-sync-stale');
  /** 业务导图视图层级下拉触发按钮、当前标签、弹窗容器与档位选项 */
  private readonly btnBizExpandLevel = el<HTMLButtonElement>('btn-biz-expand-level');
  private readonly bizExpandLevelLabel = el<HTMLSpanElement>('biz-expand-level-label');
  private readonly bizLevelPopover = el<HTMLDivElement>('biz-level-popover') as HTMLDivElement & {
    hidePopover?: () => void;
  };
  private readonly bizLevelOptionButtons = Array.from(
    document.querySelectorAll<HTMLButtonElement>('#biz-level-popover [data-biz-level]'),
  );
  private readonly btnBizFit = el<HTMLButtonElement>('btn-biz-fit');
  private readonly btnBizExportImg = el<HTMLButtonElement>('btn-biz-export-img');
  private readonly bizExportPopover = el<HTMLDivElement>('biz-export-popover') as HTMLDivElement & {
    hidePopover?: () => void;
  };
  private readonly btnBizLiveWatch = el<HTMLButtonElement>('btn-biz-live-watch');
  private readonly bizLiveWatchLabel = el<HTMLSpanElement>('biz-live-watch-label');
  private readonly bizCoverageStrip = el<HTMLDivElement>('biz-coverage-strip');
  private readonly bizCoverageBar = el<HTMLProgressElement>('biz-coverage-bar');
  private readonly bizCoverageText = el<HTMLSpanElement>('biz-coverage-text');
  private readonly bizSearchInput = el<HTMLInputElement>('biz-search-input');
  private readonly bizList = el<HTMLDivElement>('biz-list');
  private readonly bizGraphTitle = el<HTMLElement>('biz-graph-title');
  private readonly bizGraphSub = el<HTMLParagraphElement>('biz-graph-sub');
  private readonly bizMindMapStage = el<HTMLDivElement>('biz-mindmap-stage');
  private readonly bizCanvasEmpty = el<HTMLDivElement>('biz-canvas-empty');
  private readonly btnEmptyAiDiscover = el<HTMLButtonElement>('btn-empty-ai-discover');
  private readonly btnEmptyNewFlow = el<HTMLButtonElement>('btn-empty-new-flow');
  private readonly bizReadPane = el<HTMLDivElement>('biz-read-pane');
  private readonly bizStepForm = el<HTMLFormElement>('biz-step-form');
  private readonly editStepTitle = el<HTMLInputElement>('edit-step-title');
  private readonly editStepLane = el<HTMLInputElement>('edit-step-lane');
  private readonly editStepSummary = el<HTMLTextAreaElement>('edit-step-summary');
  private readonly editStepFormula = el<HTMLInputElement>('edit-step-formula');
  private readonly editStepRules = el<HTMLTextAreaElement>('edit-step-rules');
  private readonly editStepUiEffect = el<HTMLTextAreaElement>('edit-step-ui-effect');
  private readonly editStepCondition = el<HTMLInputElement>('edit-step-condition');
  private readonly editStepError = el<HTMLInputElement>('edit-step-error');
  private readonly btnCancelStepEdit = el<HTMLButtonElement>('btn-cancel-step-edit');
  private readonly btnAddStepAfter = el<HTMLButtonElement>('btn-add-step-after');

  // 项目与索引管理弹窗 DOM
  private readonly modalProjects = el<HTMLDialogElement>('modal-projects');
  private readonly btnCloseProjects = el<HTMLButtonElement>('btn-close-projects');
  private readonly scanCustomForm = el<HTMLFormElement>('scan-custom-form');
  private readonly customRepoInput = el<HTMLInputElement>('custom-repo-input');
  private readonly btnRefreshProjects = el<HTMLButtonElement>('btn-refresh-projects');
  private readonly btnPruneMissing = el<HTMLButtonElement>('btn-prune-missing');
  private readonly scanLogPanel = el<HTMLDivElement>('scan-log-panel');
  private readonly scanLogTitle = el<HTMLSpanElement>('scan-log-title');
  private readonly scanLogStatus = el<HTMLSpanElement>('scan-log-status');
  private readonly scanLogPre = el<HTMLPreElement>('scan-log-pre');
  private readonly projectGrid = el<HTMLDivElement>('project-grid');

  // 组合多文件夹工作区弹窗 DOM
  private readonly btnNewWorkspaceGroup = el<HTMLButtonElement>('btn-new-workspace-group');
  private readonly modalWorkspaceGroup = el<HTMLDialogElement>('modal-workspace-group');
  private readonly workspaceGroupForm = el<HTMLFormElement>('workspace-group-form');
  private readonly modalGroupTitle = el<HTMLHeadingElement>('modal-group-title');
  private readonly btnGroupClose = el<HTMLButtonElement>('btn-group-close');
  private readonly groupNameInput = el<HTMLInputElement>('group-name-input');
  private readonly btnPickNativeFolders = el<HTMLButtonElement>('btn-pick-native-folders');
  private readonly groupFolderPathInput = el<HTMLInputElement>('group-folder-path-input');
  private readonly btnAddGroupFolder = el<HTMLButtonElement>('btn-add-group-folder');
  private readonly groupQuickPicksWrap = el<HTMLDivElement>('group-quick-picks-wrap');
  private readonly groupQuickPicks = el<HTMLDivElement>('group-quick-picks');
  private readonly groupSelectedFolders = el<HTMLDivElement>('group-selected-folders');
  private readonly chkGroupAutoScan = el<HTMLInputElement>('chk-group-auto-scan');
  private readonly btnDeleteGroup = el<HTMLButtonElement>('btn-delete-group');
  private readonly btnGroupCancel = el<HTMLButtonElement>('btn-group-cancel');

  private readonly modalAtlasDelete = el<HTMLDialogElement>('modal-atlas-delete');
  private readonly modalAtlasDeleteDesc = el<HTMLParagraphElement>('modal-atlas-delete-desc');
  private readonly btnAtlasDelCancel = el<HTMLButtonElement>('btn-atlas-del-cancel');
  private readonly btnAtlasDelIndexOnly = el<HTMLButtonElement>('btn-atlas-del-index-only');
  private readonly btnAtlasDelAll = el<HTMLButtonElement>('btn-atlas-del-all');

  private readonly modalNewFlow = el<HTMLDialogElement>('modal-new-flow');
  private readonly modalNewFlowTitle = el<HTMLHeadingElement>('modal-new-flow-title');
  private readonly newFlowForm = el<HTMLFormElement>('new-flow-form');
  private readonly newFlowTitle = el<HTMLInputElement>('new-flow-title');
  private readonly newFlowDomain = el<HTMLInputElement>('new-flow-domain');
  private readonly newFlowEntry = el<HTMLInputElement>('new-flow-entry');
  private readonly newFlowDesc = el<HTMLTextAreaElement>('new-flow-desc');
  private readonly btnNewFlowCancel = el<HTMLButtonElement>('btn-new-flow-cancel');
  private readonly btnNewFlowSubmit = el<HTMLButtonElement>('btn-new-flow-submit');

  private readonly modalProjectOverview = el<HTMLDialogElement>('modal-project-overview');
  private readonly projectOverviewForm = el<HTMLFormElement>('project-overview-form');
  private readonly ovSummary = el<HTMLInputElement>('ov-summary');
  private readonly ovProblem = el<HTMLTextAreaElement>('ov-problem');
  private readonly ovActors = el<HTMLInputElement>('ov-actors');
  private readonly ovModules = el<HTMLTextAreaElement>('ov-modules');
  private readonly btnOverviewCancel = el<HTMLButtonElement>('btn-overview-cancel');

  private readonly modalExport = el<HTMLDialogElement>('modal-export');
  private readonly modalExportTitle = el<HTMLHeadingElement>('modal-export-title');
  private readonly modalExportText = el<HTMLTextAreaElement>('modal-export-text');
  private readonly btnExportCopy = el<HTMLButtonElement>('btn-export-copy');
  private readonly btnExportClose = el<HTMLButtonElement>('btn-export-close');
  // 节点右键上下文菜单与左侧业务大纲容器引用
  private readonly atlasContextMenu = el<HTMLDivElement>('atlas-context-menu');
  private readonly atlasCtxTitle = el<HTMLDivElement>('atlas-ctx-title');
  private readonly atlasCtxDeepen = el<HTMLButtonElement>('atlas-ctx-deepen');
  private readonly atlasCtxSepDeepen = el<HTMLHRElement>('atlas-ctx-sep-deepen');
  private readonly atlasCtxResearchWrap = el<HTMLDivElement>('atlas-ctx-research-wrap');
  private readonly atlasCtxSepExtra = el<HTMLHRElement>('atlas-ctx-sep-extra');
  private readonly atlasCtxOpenSource = el<HTMLButtonElement>('atlas-ctx-open-source');
  private readonly bizOutlineList = el<HTMLElement>('biz-list');
  private activeContextTarget: AtlasContextTarget | null = null;

  constructor(bridge: AppBridge, callbacks: AtlasControllerCallbacks) {
    this.bridge = bridge;
    this.callbacks = callbacks;

    this.atlasTree = new AtlasTreeView(this.codeTreeHost);
    this.bizTree = new AtlasTreeView(this.bizList);

    const onDoubleClickNode = (node: GraphNodeData) => {
      const linkedProc = node.meta?.processName;
      if (typeof linkedProc === 'string' && linkedProc) {
        void this.openProcessGraph(linkedProc);
        return;
      }
      if (node.symbolUid || node.kind !== 'Route') {
        void this.openSymbolGraph({
          uid: node.symbolUid,
          name: node.label,
          filePath: node.filePath,
        });
      }
    };

    this.codeCanvas = new GraphCanvas(
      this.codeCanvasStage,
      {
        onSelectNode: (node) => {
          this.selectedCodeNode = node;
          this.stackView.selectNode(node?.id ?? null, false);
          void this.renderCodeInspector(node);
        },
        onDoubleClickNode,
        onContextMenuNode: (node, ev) => {
          this.openContextMenu({ source: 'code-graph', node }, ev);
        },
      },
      'vertical',
    );

    this.stackView = new StackView(this.codeStackStage, {
      onSelectNode: (node) => {
        this.selectedCodeNode = node;
        this.codeCanvas.selectNode(node?.id ?? null, false);
        void this.renderCodeInspector(node);
      },
      onDoubleClickNode,
      onContextMenuNode: (node, ev) => {
        this.openContextMenu({ source: 'code-stack', node }, ev);
      },
    });

    this.bizMindMap = new BusinessMindMap(this.bizMindMapStage, {
      onSelectNode: (node) => {
        this.selectedBizNodeId = node.id;
        this.isEditingBizStep = false;
        this.renderBusinessOutlineOnly();
        this.renderBusinessReadPane();
      },
      onToggleExpand: (nodeId) => {
        this.toggleMindMapNodeExpand(nodeId);
      },
      onContextMenuNode: (node, ev) => {
        this.openContextMenu({ source: 'biz-mindmap', node }, ev);
      },
    });

    this.bizNodeFinder = new BusinessNodeFinder(({ id, ancestors }) => {
      // 可见节点只更新选中态与视口；折叠节点仅展开通往目标的祖先。
      if (this.findNodeInMindMap(this.currentMindMapRoot, id)) {
        this.bizMindMap.selectNode(id);
        this.bizMindMap.focusNode(id);
        return;
      }
      if (this.bizSearchInput.value.trim()) {
        this.bizSearchInput.value = '';
        this.callbacks.showToast('已清除左侧目录筛选，显示目标节点');
      }
      for (const ancestor of ancestors) this.expandedBizNodes.add(ancestor);
      this.selectedBizNodeId = id;
      this.isEditingBizStep = false;
      this.rebuildAndRenderMindMap({ preserveViewport: true, focusNodeId: id });
    });

    // 监听浏览器标签页前后台切换与功能路线面板显隐，隐藏时自动停表省资源
    this.handleDocVisibilityChange = () => {
      if (this.isFeatureTabVisible()) {
        this.scheduleLiveWatchPoll();
      } else {
        this.clearLiveWatchTimer();
      }
      this.syncLiveWatchUi();
    };
    document.addEventListener('visibilitychange', this.handleDocVisibilityChange);
    if (typeof MutationObserver !== 'undefined') {
      this.featureTabObserver = new MutationObserver(() => {
        if (this.isFeatureTabVisible()) {
          this.scheduleLiveWatchPoll();
        } else {
          this.clearLiveWatchTimer();
        }
        this.syncLiveWatchUi();
      });
      this.featureTabObserver.observe(this.viewBusinessEl, {
        attributes: true,
        attributeFilter: ['hidden'],
      });
    }

    this.bindEvents();
    this.bindExportPopovers();
    this.bindLiveWatch();
    this.syncModeButtons();
    this.syncHostCapabilities();
    this.syncLiveWatchUi();
  }

  /** 清空「项目文件」完整目录树的所有懒加载缓存与展开记忆 */
  private resetFileTreeState(): void {
    this.fileDirCache.clear();
    this.fileDirLoading.clear();
    this.expandedFileDirs.clear();
    this.expandedFiles.clear();
    this.fileSymbolsCache.clear();
    this.fileSymbolsLoading.clear();
    this.fileSearchHits = [];
    this.fileSearchTruncated = false;
    this.fileSearchSeq += 1;
    this.activeFileRelPath = '';
  }

  /** 根据已加载的 CodeCatalog 重建按文件与目录归档的接口路由快捷索引 */
  private rebuildCatalogFileIndex(): void {
    this.catalogRouteByFile.clear();
    this.catalogEntryCountByDir.clear();
    if (!this.catalog) return;

    const bumpDirCount = (relFile: string) => {
      const parts = relFile.split('/').filter(Boolean);
      let dir = '';
      for (let i = 0; i < parts.length - 1; i += 1) {
        dir = dir ? `${dir}/${parts[i]}` : parts[i];
        this.catalogEntryCountByDir.set(dir, (this.catalogEntryCountByDir.get(dir) ?? 0) + 1);
      }
    };

    for (const route of this.catalog.routes) {
      const fp = normalizeRelPath(route.handler);
      if (!fp) continue;
      const list = this.catalogRouteByFile.get(fp);
      if (list) list.push(route);
      else this.catalogRouteByFile.set(fp, [route]);
      bumpDirCount(fp);
    }
  }

  /** 根据宿主能力更新对话交互按钮显示状态 */
  syncHostCapabilities(): void {
    this.btnAttachCodeRoute.hidden = !this.bridge.canUpdateModelContext();
    this.btnDeriveBusiness.textContent = this.bridge.canSendMessage()
      ? '✨ AI 反推功能路线'
      : '复制反推指令';
    const aiLabel = this.bridge.canSendMessage() ? '✨ AI 梳理功能' : '复制梳理指令';
    this.btnAiDiscoverProject.textContent = aiLabel;
    this.btnEmptyAiDiscover.textContent = aiLabel;
  }

  /** 同步更新后的业务路线集合（用于功能详情卡反向显示所属业务路线） */
  setBusinessJourneys(journeys: BusinessJourney[]): void {
    this.businessJourneys = journeys;
    if (this.selectedBizNodeId.startsWith('flow:')) {
      this.renderBusinessReadPane();
    }
  }

  /** 供外部控制器复用统一的 Markdown / 指令导出弹窗 */
  openExportModal(title: string, markdown: string): void {
    this.modalExportTitle.textContent = title;
    this.modalExportText.value = markdown;
    this.modalExport.showModal();
  }

  /** 更新内存中的功能路线并同步通知联动视图 */
  private commitBusinessFlows(flows: BusinessFlow[]): void {
    this.businessFlows = flows;
    this.callbacks.onFlowsUpdated?.(flows);
  }

  /** 同步顶栏透传的组合项目、常用路径与活跃工作区元信息 */
  setWorkspaceMeta(meta: {
    workspaceGroups: WorkspaceGroup[];
    recentRoots: string[];
    activeWorkspaces: string[];
  }): void {
    this.workspaceGroups = meta.workspaceGroups;
    this.recentRoots = meta.recentRoots;
    this.activeWorkspaces = meta.activeWorkspaces;
  }

  /** 切换当前项目根目录时重置目录树与图谱缓存（支持组合项目原地变更成员时刷新） */
  setActiveRoot(repoPath: string, activeGroup: WorkspaceGroup | null = null): void {
    const sameRoot = this.activeRepoPath === repoPath;
    const sameGroupVer =
      (this.activeGroup?.updatedAt || '') === (activeGroup?.updatedAt || '') &&
      (this.activeGroup?.folders.length || 0) === (activeGroup?.folders.length || 0);
    if (sameRoot && (!activeGroup || sameGroupVer)) return;
    this.activeRepoPath = repoPath;
    this.activeGroup = activeGroup;
    this.catalog = null;
    this.symbolSearchHits = [];
    this.resetGraphSelection();
    this.symbolScopeToggle.hidden = true;
    this.resetFileTreeState();
    this.catalogRouteByFile.clear();
    this.catalogEntryCountByDir.clear();
    this.businessJourneys = [];
    this.bizFlowsLoadedForRepo = '';
    this.commitBusinessFlows([]);
    this.businessLoadSeq++;
    this.bizNodeFinder.setSource('', this.businessFlows);
    this.projectOverview = null;
    this.editingFlowMetaId = null;
    this.selectedBizNodeId = 'root';
    this.expandedBizNodes.clear();
    this.bizExpandedInitialized = false;
    this.isEditingBizStep = false;
    this.bizSnippetCache.clear();
    this.currentMindMapRoot = null;
    this.pendingBizJump = null;
    this.codeLinkedBizBox.hidden = true;
    this.atlasTree.resetExpanded();
    this.bizTree.resetExpanded();
    this.codeCanvas.render(null);
    this.stackView.render(null);
    this.bizMindMap.render(null);
    this.bizLevelPopover.hidePopover?.();
    this.codeExportPopover.hidePopover?.();
    this.bizExportPopover.hidePopover?.();
    // 切换工作区时重置实时生长基线与活跃窗口，避免跨项目误比对版本号
    this.lastAtlasRevisionKey = '';
    this.liveWatchBurstUntil = 0;
    this.clearLiveWatchTimer();
    this.syncExpandLevelControl();
    this.syncBusinessCoverageUi();
    this.updateIndexStatusPill();
    this.syncLiveWatchUi();
    if (this.isFeatureTabVisible()) {
      this.scheduleLiveWatchPoll();
    }
  }

  /** 按当前活跃 Tab 控制代码/功能工作区的侧边栏展开/收起 */
  setSidebarCollapsed(collapsed: boolean, tab: DevAtlasTab): void {
    if (tab === 'code') {
      this.codeWorkspace.classList.toggle('sidebar-collapsed', collapsed);
    } else if (tab === 'feature') {
      this.bizWorkspace.classList.toggle('sidebar-collapsed', collapsed);
    }
  }

  /** 确保已拉取项目与索引列表（懒加载，不拖慢首屏文件编辑启动） */
  async ensureProjectsLoaded(): Promise<ProjectInfo[]> {
    if (this.projectsLoaded) return this.projects;
    // 启动预加载和首次打开面板可能重叠，等同一次在途请求即可。
    this.initialProjectsRequest ??= this.refreshProjects().finally(() => {
      this.initialProjectsRequest = undefined;
    });
    return this.initialProjectsRequest;
  }

  getCachedProjects(): ProjectInfo[] {
    return this.projects;
  }

  /** 刷新全部项目与索引状态 */
  async refreshProjects(): Promise<ProjectInfo[]> {
    const res = await this.bridge.callTool<{ projects: ProjectInfo[]; activeScanJobs: ScanJob[] }>(
      'app_list_projects',
    );
    this.projects = res.projects;
    this.projectsLoaded = true;
    const running = res.activeScanJobs.find((j) => j.status === 'running' || j.status === 'queued');
    if (running) {
      this.activeJob = running;
      this.renderScanProgress();
      this.ensureScanPolling();
    }
    this.updateIndexStatusPill();
    this.renderProjectsGrid();
    this.callbacks.onProjectsUpdated(this.projects);
    return this.projects;
  }

  /** 切换到「代码路线」或「功能路线」或响应工具定位请求时激活加载 */
  async activateForTab(
    tab: DevAtlasTab,
    options?: { mode?: CodeBrowseMode; target?: string },
  ): Promise<void> {
    if (tab === 'editor' || tab === 'business') return;

    await this.ensureProjectsLoaded();
    if (options?.mode) {
      // 历史调用传入 'processes' 时统一映射为「项目文件」，保持三栏简洁心智
      this.currentMode = options.mode === 'processes' ? 'files' : options.mode;
      this.syncModeButtons();
    }

    if (tab === 'code') {
      if (this.codeDisplayView !== 'stack') this.codeCanvas.fitView();
      if (this.currentMode === 'files' && this.activeRepoPath) {
        void this.ensureFileDirLoaded('');
      }
      await this.loadCodeCatalogIfNeeded(!options?.target);
      if (options?.target) {
        if (options.mode === 'routes') await this.openRouteGraph(options.target);
        else if (options.mode === 'processes') await this.openProcessGraph(options.target);
        else await this.openSymbolGraph({ name: options.target });
      }
    } else if (tab === 'feature') {
      this.bizMindMap.fitView();
      await this.loadBusinessFlows();
    }
  }

  /** 确保已为当前项目加载过功能路线列表（供业务路线 Tab 联动选择器复用） */
  async ensureBusinessFlowsLoaded(): Promise<BusinessFlow[]> {
    if (this.activeRepoPath && this.bizFlowsLoadedForRepo !== this.activeRepoPath) {
      await this.loadBusinessFlows();
    }
    return this.businessFlows;
  }

  /** 从文件编辑器一键跳转到「项目文件」目录树定位并打开该文件的路由或首个实时执行流 */
  async inspectFileInCodeTab(relPath: string): Promise<void> {
    const norm = normalizeRelPath(relPath);
    this.currentMode = 'files';
    this.syncModeButtons();
    this.codeSearchInput.value = '';
    this.fileSearchHits = [];
    this.fileSearchTruncated = false;
    const repoPath = this.activeRepoPath;
    const selectionSeq = this.graphSeq;
    // 切换视图本身会加载项目和目录，直接等它完成，避免并发读取两份目录。
    await this.callbacks.onSwitchTab('code');
    if (!norm || !repoPath || repoPath !== this.activeRepoPath || selectionSeq !== this.graphSeq) return;

    // 逐级展开文件所在的全部上级目录及目标文件自身
    const parts = norm.split('/').filter(Boolean);
    const dirsToLoad = [''];
    let cur = '';
    for (let i = 0; i < parts.length - 1; i += 1) {
      cur = cur ? `${cur}/${parts[i]}` : parts[i];
      this.expandedFileDirs.add(cur);
      dirsToLoad.push(cur);
    }
    this.expandedFiles.add(norm);
    this.activeFileRelPath = norm;

    await Promise.all(dirsToLoad.map((d) => this.ensureFileDirLoaded(d)));
    this.renderCodeList();

    const proj = this.currentProject();
    if (proj?.indexed) {
      await this.ensureFileSymbolsLoaded(norm);
      if (repoPath === this.activeRepoPath && selectionSeq === this.graphSeq && this.activeFileRelPath === norm) {
        this.openFirstEntryInFile(norm);
      }
    }
  }

  /** 打开「项目与索引管理」弹窗 */
  async openProjectsModal(): Promise<void> {
    this.customRepoInput.value = this.activeRepoPath.startsWith('group:') ? '' : (this.activeRepoPath || '');
    this.modalProjects.showModal();
    await this.refreshProjects();
  }

  private currentProject(): ProjectInfo | undefined {
    const clean = this.activeRepoPath.replace(/\/+$/, '');
    return this.projects.find((p) => p.repoPath.replace(/\/+$/, '') === clean);
  }

  /** 更新顶部栏右侧索引状态药丸 */
  private updateIndexStatusPill(): void {
    if (this.activeJob && (this.activeJob.status === 'running' || this.activeJob.status === 'queued')) {
      this.btnIndexStatus.textContent = `扫描中 ${this.activeJob.percent}%`;
      this.btnIndexStatus.className = 'index-pill is-info';
      return;
    }
    const proj = this.currentProject();
    if (!proj) {
      this.btnIndexStatus.textContent = '索引管家';
      this.btnIndexStatus.className = 'index-pill';
      return;
    }
    if (!proj.indexed) {
      this.btnIndexStatus.textContent = proj.isGroup
        ? `未建索引 (0/${proj.memberCount ?? 0})`
        : '未建索引 · 点击扫描';
      this.btnIndexStatus.className = 'index-pill is-unindexed';
      return;
    }
    const badge = freshnessLabel(proj);
    this.btnIndexStatus.textContent = proj.isGroup
      ? `${badge.text} (${proj.indexedMemberCount ?? 0}/${proj.memberCount ?? 0})`
      : badge.text;
    this.btnIndexStatus.className = `index-pill ${badge.cls}`;
    this.btnIndexStatus.title = proj.freshnessHint || proj.repoPath;
  }

  private async loadCodeCatalogIfNeeded(openDefault = true): Promise<void> {
    const proj = this.currentProject();
    if (!this.activeRepoPath || !proj?.indexed) {
      this.catalog = null;
      this.rebuildCatalogFileIndex();
      this.renderCodeList();
      this.renderUnindexedGuide();
      return;
    }
    if (!this.catalog || this.catalog.repoPath !== proj.repoPath) {
      const catalog = await this.bridge
        .callTool<Pick<CodeCatalog, 'repoPath' | 'routes'>>('app_get_code_catalog', { repoPath: proj.repoPath, routesOnly: true })
        .catch(() => null);
      if (proj.repoPath !== this.currentProject()?.repoPath) return;
      this.catalog = catalog;
      this.rebuildCatalogFileIndex();
    }
    this.renderCodeList();
    if (openDefault && this.catalog && !this.graphSelection) {
      if (this.currentMode === 'routes' && this.catalog.routes.length > 0) {
        await this.openRouteGraph(this.catalog.routes[0].route);
      } else if (this.currentMode === 'files') {
        void this.ensureFileDirLoaded('');
        this.renderIndexedReadyGuide(proj);
      }
    }
  }

  /** 当项目已建立代码索引但尚未挑选具体文件或函数时，在画布展示清晰的使用引导 */
  private renderIndexedReadyGuide(proj: ProjectInfo): void {
    this.symbolScopeToggle.hidden = true;
    this.codeCanvasEmpty.hidden = false;
    this.codeCanvas.render(null);
    this.stackView.render(null);
    this.codeEmptyActions.textContent = '';

    this.codeGraphTitle.textContent = `${proj.name} · 代码图谱已就绪`;
    this.codeGraphSub.textContent =
      '从左侧「项目文件」展开任意文件并选择函数，即可实时追踪多步执行流';
    this.codeEmptyTitle.textContent = '已就绪 · 请从左侧选择项目文件与函数';
    this.codeEmptyDesc.textContent =
      '展开任意源码文件后，点击「函数 / 符号执行流」中的任意定义，将基于真实调用关系按需追踪完整多步调用链；也可切换「接口路由」查看跨端调用。';

    if (this.catalog && this.catalog.routes.length > 0) {
      const firstRoute = this.catalog.routes[0];
      const routeBtn = document.createElement('button');
      routeBtn.type = 'button';
      routeBtn.className = 'btn btn-primary';
      routeBtn.textContent = '查看首条接口路由';
      routeBtn.addEventListener('click', () => {
        this.currentMode = 'routes';
        this.syncModeButtons();
        this.renderCodeList();
        void this.openRouteGraph(firstRoute.route);
      });
      this.codeEmptyActions.appendChild(routeBtn);
    }
  }

  /** 当当前对话项目尚未扫描索引时，提供一键扫描与已索引项目快捷跳转芯片 */
  private renderUnindexedGuide(): void {
    this.symbolScopeToggle.hidden = true;
    this.codeCanvasEmpty.hidden = false;
    this.codeCanvas.render(null);
    this.stackView.render(null);
    this.codeEmptyActions.textContent = '';

    const proj = this.currentProject();
    const targetPath = proj?.repoPath || this.activeRepoPath;
    this.codeGraphTitle.textContent = proj ? `${proj.name} 尚未扫描代码索引` : '当前目录尚未扫描';
    this.codeGraphSub.textContent = targetPath;
    this.codeEmptyTitle.textContent = '当前项目还没有建立代码图谱索引';
    this.codeEmptyDesc.textContent =
      '点击下方按钮即可在后台扫描生成调用路线与接口图谱（使用 --index-only，绝不修改或污染你的代码仓库）。';

    if (targetPath) {
      const scanBtn = document.createElement('button');
      scanBtn.type = 'button';
      scanBtn.className = 'btn btn-primary';
      scanBtn.textContent = '立即扫描当前项目';
      scanBtn.addEventListener('click', () => {
        void this.startScan(targetPath, false);
      });
      this.codeEmptyActions.appendChild(scanBtn);
    }

    const otherIndexed = this.projects.filter(
      (p) => !p.isGroup && p.indexed && p.repoPath !== targetPath,
    );
    if (otherIndexed.length > 0) {
      const wrap = document.createElement('div');
      wrap.className = 'quick-switch-chips';
      const label = document.createElement('span');
      label.className = 'meta-kv';
      label.textContent = '或快捷查看已索引项目：';
      wrap.appendChild(label);

      for (const item of otherIndexed.slice(0, 5)) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'btn btn-secondary btn-sm';
        chip.textContent = item.name;
        chip.title = item.repoPath;
        chip.addEventListener('click', () => {
          void this.callbacks.onSwitchRoot(item.repoPath);
        });
        wrap.appendChild(chip);
      }
      this.codeEmptyActions.appendChild(wrap);
    }
  }

  /** 确保指定业务域路径及所有上级域节点处于展开状态 */
  private ensureDomainExpanded(domainPath: string[]): void {
    const segs = domainPath.length > 0 ? domainPath : ['未分组业务'];
    let cur = '';
    for (const seg of segs) {
      cur = cur ? `${cur}/${seg}` : seg;
      this.expandedBizNodes.add(`domain:${cur}`);
    }
  }

  /** 从当前仓库路径提取可读项目名（组合项目返回组合名称） */
  private currentRepoName(): string {
    if (this.activeGroup) return this.activeGroup.name;
    const clean = this.activeRepoPath.replace(/[\\/]+$/, '');
    return clean.split('/').pop() || clean || '当前项目';
  }

  private async loadBusinessFlows(): Promise<void> {
    if (!this.activeRepoPath) return;
    const targetRepo = this.activeRepoPath;
    const seq = ++this.businessLoadSeq;
    const res = await this.bridge
      .callTool<{ overview?: ProjectBusinessOverview | null; flows: BusinessFlow[] }>(
        'app_list_business_flows',
        { repoPath: targetRepo },
      )
      .catch(() => ({ overview: null, flows: [] }));
    // 切换项目后，晚到的旧数据不能重新进入当前项目的导图与查找结果。
    if (seq !== this.businessLoadSeq) return;
    this.bizFlowsLoadedForRepo = targetRepo;
    this.projectOverview = res.overview ?? null;
    this.commitBusinessFlows(res.flows);

    // 初次进入或全清后，默认保持「仅一级模块」收起态，保证第一眼导图清爽不拥挤
    if (!this.bizExpandedInitialized) {
      this.bizExpandedInitialized = true;
    }

    let focusNodeId: string | undefined;
    if (this.pendingBizJump) {
      const jump = this.pendingBizJump;
      this.pendingBizJump = null;
      const targetFlow = this.businessFlows.find((f) => f.id === jump.flowId);
      if (targetFlow) {
        this.ensureDomainExpanded(targetFlow.domainPath || []);
        this.expandedBizNodes.add(`flow:${targetFlow.id}`);
        this.selectedBizNodeId =
          jump.stepId && targetFlow.steps.some((s) => s.id === jump.stepId)
            ? `step:${targetFlow.id}:${jump.stepId}`
            : `flow:${targetFlow.id}`;
        focusNodeId = this.selectedBizNodeId;
      }
    }

    this.rebuildAndRenderMindMap({ focusNodeId });
    this.syncLiveWatchUi();
    this.scheduleLiveWatchPoll();
  }

  /** 切回工作台或实时监听命中更新时静默刷新功能路线，仅在数据确有变动时重绘并锁住视口与阅读位置 */
  async refreshBusinessFlowsSilently(opts: { fromLiveWatch?: boolean } = {}): Promise<void> {
    if (!this.activeRepoPath || this.isEditingBizStep || this.isRefreshingBizFlows) return;
    const targetRepo = this.activeRepoPath;
    this.isRefreshingBizFlows = true;
    const seq = this.businessLoadSeq;
    try {
      const res = await this.bridge
        .callTool<{ overview?: ProjectBusinessOverview | null; flows: BusinessFlow[] }>(
          'app_list_business_flows',
          { repoPath: targetRepo },
        )
        .catch(() => null);
      if (!res || seq !== this.businessLoadSeq || this.isEditingBizStep) return;

      const nextOverview = res.overview ?? null;
      const prevSnapshot = JSON.stringify({
        overview: this.projectOverview,
        flows: this.businessFlows,
      });
      const nextSnapshot = JSON.stringify({
        overview: nextOverview,
        flows: res.flows,
      });
      if (prevSnapshot === nextSnapshot) return;

      const prevFlowCount = this.businessFlows.length;
      const prevListScroll = this.bizList.scrollTop;
      const prevInspectorScroll = this.bizInspectorEl.scrollTop;
      const prevSelectedId = this.selectedBizNodeId;

      this.bizFlowsLoadedForRepo = targetRepo;
      this.projectOverview = nextOverview;
      this.commitBusinessFlows(res.flows);
      // 初次静默拉取同样默认保持「仅一级模块」收起态，仅记录已完成初始化
      if (!this.bizExpandedInitialized) {
        this.bizExpandedInitialized = true;
      }
      // 空画布首次长出模块时自动居中适应，其余实时生长场景严格锁定当前视口避免跳动
      const shouldPreserveViewport = prevFlowCount > 0;
      this.rebuildAndRenderMindMap({ preserveViewport: shouldPreserveViewport });

      this.bizList.scrollTop = prevListScroll;
      if (this.selectedBizNodeId === prevSelectedId) {
        this.bizInspectorEl.scrollTop = prevInspectorScroll;
      }
      if (opts.fromLiveWatch) {
        this.flashLiveWatchSynced();
      }
    } finally {
      this.isRefreshingBizFlows = false;
    }
  }

  /** 从代码视图或业务路线一键跳转到功能思维导图中的对应功能卡片或步骤 */
  jumpToBusinessFlow(flowId: string, stepId?: string): void {
    this.pendingBizJump = { flowId, stepId };
    this.isEditingBizStep = false;
    this.callbacks.onSwitchTab('feature');
  }

  /** 打开编辑项目业务概览弹窗 */
  private openOverviewModal(): void {
    if (!this.activeRepoPath) {
      this.callbacks.showToast('请先选择或打开一个项目', 'error');
      return;
    }
    const ov = this.projectOverview;
    this.ovSummary.value = ov?.summary || '';
    this.ovProblem.value = ov?.problemSolved || '';
    this.ovActors.value = ov?.actors.join(', ') || '';
    this.ovModules.value = (ov?.modules || [])
      .map((m) => `${m.path} | ${m.role} | ${m.techStack || ''} | ${m.summary}`)
      .join('\n');
    this.modalProjectOverview.showModal();
  }

  /** 同步代码浏览子模式（项目文件 / 接口路由 / 符号搜索）的激活态样式与搜索提示 */
  private syncModeButtons(): void {
    this.modeButtons.forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.mode === this.currentMode);
    });
    const placeholderMap: Partial<Record<CodeBrowseMode, string>> = {
      files: '搜索项目内任意文件名或目录路径…',
      routes: '过滤接口 URL、控制器路径或函数名…',
      symbols: '输入函数名、类名或文件路径搜索符号…',
    };
    this.codeSearchInput.placeholder = placeholderMap[this.currentMode] || placeholderMap.files!;
  }

  private setCodeDisplayView(view: CodeDisplayView): void {
    const wasStack = this.codeDisplayView === 'stack';
    this.codeDisplayView = view;
    this.btnViewVertical.setAttribute('aria-pressed', String(view === 'vertical'));
    this.btnViewHorizontal.setAttribute('aria-pressed', String(view === 'horizontal'));
    this.btnViewStack.setAttribute('aria-pressed', String(view === 'stack'));

    const isStack = view === 'stack';
    this.codeCanvasStage.hidden = isStack;
    this.codeStackStage.hidden = !isStack;
    this.canvasZoomControls.hidden = isStack;

    if (!isStack) {
      this.codeCanvas.setLayout(view);
      if (wasStack && this.currentCodeGraph) {
        this.codeCanvas.render(this.currentCodeGraph, this.selectedCodeNode?.id);
      } else {
        this.codeCanvas.fitView();
      }
    } else if (this.currentCodeGraph) {
      this.stackView.render(this.currentCodeGraph, this.selectedCodeNode?.id ?? null);
    }
  }

  /** 创建单条接口路由的目录叶子按钮（供「项目文件」目录树及搜索结果复用） */
  private createRouteLeafButton(route: RouteSummary): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `atlas-tree-leaf${route.route === this.activeRouteName ? ' is-selected' : ''}`;
    btn.dataset.route = route.route;
    btn.title = `${route.route}${route.fnName ? ` · ${route.fnName}()` : ''} (${route.handler})`;

    const validMethodRe = /^(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS|ALL|ANY|API|RPC|WS)$/i;
    const rawRoute = route.route.trim();
    const firstToken = rawRoute.split(/\s+/)[0] || '';
    const explicitMethod = route.method?.trim() || '';
    const methodName = (
      validMethodRe.test(explicitMethod)
        ? explicitMethod
        : validMethodRe.test(firstToken)
          ? firstToken
          : 'API'
    ).toUpperCase();
    const mLower = methodName.toLowerCase();
    const pill = document.createElement('span');
    pill.className = `http-pill ${['get', 'post', 'put', 'patch', 'delete'].includes(mLower) ? `m-${mLower}` : ''}`;
    pill.textContent = methodName;

    const urlText = rawRoute.toUpperCase().startsWith(`${methodName} `)
      ? rawRoute.slice(methodName.length + 1).trim()
      : rawRoute;

    const titleSpan = document.createElement('span');
    titleSpan.className = 'atlas-leaf-title';
    titleSpan.textContent = urlText;

    btn.append(pill, titleSpan);
    if (route.fnName) {
      const fnSpan = document.createElement('span');
      fnSpan.className = 'atlas-leaf-fn';
      fnSpan.textContent = route.fnName;
      btn.appendChild(fnSpan);
    }
    btn.addEventListener('click', () => {
      void this.openRouteGraph(route.route);
    });
    return btn;
  }

  /** 按需拉取指定目录的直接子条目并缓存，供「项目文件」完整目录树展开 */
  private async ensureFileDirLoaded(relPath: string): Promise<void> {
    const repoPath = this.activeRepoPath;
    if (!repoPath) return;
    const norm = normalizeRelPath(relPath);
    if (this.fileDirCache.has(norm)) return;
    const pending = this.fileDirLoading.get(norm);
    if (pending) return pending;

    const request = this.bridge.callTool<{ entries: TreeEntry[] }>('app_list_dir', {
      rootPath: repoPath, relPath: norm, showIgnored: false,
    }).then(res => res.entries || [], () => []).then(entries => {
      if (this.fileDirLoading.get(norm) !== request) return;
      this.fileDirLoading.delete(norm);
      this.fileDirCache.set(norm, entries);
      // 根目录首次返回时建立整棵树，子目录由对应的展开节点原地填充。
      if (!norm && this.currentMode === 'files') this.renderCodeList();
    });
    this.fileDirLoading.set(norm, request);
    return request;
  }

  /** 按关键词搜索项目内真实文件与目录路径 */
  private async searchProjectFiles(rawQuery: string): Promise<void> {
    const repoPath = this.activeRepoPath;
    const q = rawQuery.trim();
    const seq = ++this.fileSearchSeq;
    if (!repoPath || !q) {
      this.fileSearchHits = [];
      this.fileSearchTruncated = false;
      if (this.currentMode === 'files') this.renderCodeList();
      return;
    }

    try {
      const res = await this.bridge.callTool<SearchResults>('app_search_files', {
        rootPath: repoPath,
        query: q,
        mode: 'path',
        showIgnored: false,
      });
      if (seq !== this.fileSearchSeq || this.activeRepoPath !== repoPath) return;
      this.fileSearchHits = res.hits || [];
      this.fileSearchTruncated = Boolean(res.truncated);
    } catch {
      if (seq !== this.fileSearchSeq || this.activeRepoPath !== repoPath) return;
      this.fileSearchHits = [];
      this.fileSearchTruncated = false;
    }
    if (this.currentMode === 'files') {
      this.renderCodeList();
    }
  }

  /** 按文件打开右侧画布中优先级最高的第一个代码入口（接口路由 -> 函数/方法实时执行流 -> 首个符号） */
  private openFirstEntryInFile(relPath: string): void {
    const routes = this.catalogRouteByFile.get(relPath) || [];
    if (routes.length > 0) {
      void this.openRouteGraph(routes[0].route);
      return;
    }
    const syms = this.fileSymbolsCache.get(relPath) || [];
    if (syms.length > 0) {
      const primary =
        syms.find((s) => s.kind === 'Function' || s.kind === 'Method') ?? syms[0];
      void this.openFileSymbol(primary);
    }
  }

  /** 按需拉取单个源码文件内部的全部函数/方法/类/路由符号并缓存 */
  private async ensureFileSymbolsLoaded(norm: string): Promise<void> {
    if (!norm || !this.currentProject()?.indexed || this.fileSymbolsCache.has(norm)) return;
    const pending = this.fileSymbolsLoading.get(norm);
    if (pending) return pending;

    const request = this.bridge.callTool<{ hits: SymbolHit[] }>('app_get_file_symbols', {
      repoPath: this.activeRepoPath,
      filePath: norm,
      includeTests: this.chkIncludeTests.checked,
    }).then(res => res.hits || [], () => []).then(hits => {
      // 切换项目或过滤条件后，同一路径可能已有新的请求。
      if (this.fileSymbolsLoading.get(norm) !== request) return;
      this.fileSymbolsLoading.delete(norm);
      this.fileSymbolsCache.set(norm, hits);
    });
    this.fileSymbolsLoading.set(norm, request);
    return request;
  }

  /** 构建「项目文件」模式下的单个文件可展开节点，展开后列出接口路由与函数/符号实时执行流入口 */
  private buildProjectFileNode(
    filePath: string,
    displayName: string,
    depth: number,
    isIndexed: boolean,
  ): HTMLElement {
    const norm = normalizeRelPath(filePath);
    const details = document.createElement('details');
    details.className = 'atlas-tree-node is-file-group';
    const isOpen = this.expandedFiles.has(norm);
    if (isOpen) details.open = true;

    const routes = this.catalogRouteByFile.get(norm) || [];
    const summary = document.createElement('summary');
    summary.className = `atlas-tree-summary${this.activeFileRelPath === norm ? ' is-selected' : ''}`;
    summary.style.paddingLeft = `${depth * 14 + 6}px`;

    const chevron = document.createElement('span');
    chevron.className = 'atlas-tree-chevron';
    chevron.setAttribute('aria-hidden', 'true');
    chevron.textContent = '▸';

    const icon = createFileIcon(displayName);
    const nameEl = document.createElement('span');
    nameEl.className = 'atlas-tree-name';
    nameEl.textContent = displayName;
    nameEl.title = norm;

    summary.append(chevron, icon, nameEl);

    const countEl = document.createElement('span');
    countEl.className = 'atlas-tree-count';
    summary.appendChild(countEl);

    // 符号返回时只刷新本文件的数量与子项，保留摘要、焦点和滚动锚点。
    const fileSymbols = () => this.fileSymbolsCache.get(norm)?.filter(
      (s) => s.kind !== 'Route' || !routes.some((r) => r.route.includes(s.name)),
    );
    const updateCount = (symbols: SymbolHit[] | undefined) => {
      const total = routes.length + (symbols?.length ?? 0);
      countEl.hidden = total === 0;
      countEl.textContent = String(total);
    };
    updateCount(fileSymbols());

    const leafBox = document.createElement('div');
    leafBox.className = 'atlas-tree-leaves';
    leafBox.style.paddingLeft = `${(depth + 1) * 14 + 8}px`;

    const populateFileBody = () => {
      const symItems = fileSymbols();
      updateCount(symItems);
      leafBox.textContent = '';

      if (routes.length > 0) {
        const label = document.createElement('div');
        label.className = 'atlas-file-section-label';
        label.textContent = `接口路由 (${routes.length})`;
        leafBox.appendChild(label);
        for (const route of routes) {
          leafBox.appendChild(this.createRouteLeafButton(route));
        }
      }

      if (!isIndexed) {
        const row = document.createElement('div');
        row.className = 'atlas-file-empty-row';
        const tip = document.createElement('span');
        tip.textContent = '未建索引';
        const openBtn = document.createElement('button');
        openBtn.type = 'button';
        openBtn.className = 'btn-ghost btn-xs';
        openBtn.textContent = '打开源码';
        openBtn.addEventListener('click', () => {
          void this.callbacks.onOpenFileInEditor(norm);
        });
        row.append(tip, openBtn);
        leafBox.appendChild(row);
        return;
      }

      if (symItems === undefined) {
        void this.ensureFileSymbolsLoaded(norm).then(() => {
          if (details.isConnected && details.open && this.fileSymbolsCache.has(norm)) populateFileBody();
        });
        const loading = document.createElement('div');
        loading.className = 'atlas-file-empty-row';
        loading.textContent = '正在加载文件内符号…';
        leafBox.appendChild(loading);
        return;
      }

      if (symItems.length > 0) {
        const label = document.createElement('div');
        label.className = 'atlas-file-section-label';
        label.textContent = `函数 / 符号执行流 (${symItems.length})`;
        leafBox.appendChild(label);
        for (const sym of symItems) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = `atlas-tree-leaf${sym.uid === this.activeSymbolUid ? ' is-selected' : ''}`;
          btn.title = `${sym.name} (${sym.kind}) · ${norm}${sym.startLine ? `:${sym.startLine}` : ''}`;
          btn.dataset.symbolUid = sym.uid;
          const kindPill = document.createElement('span');
          kindPill.className = 'atlas-kind-pill';
          kindPill.textContent = sym.kind;
          const titleSpan = document.createElement('span');
          titleSpan.className = 'atlas-leaf-title';
          titleSpan.textContent = sym.name;
          btn.append(kindPill, titleSpan);
          if (sym.startLine) {
            const lineSpan = document.createElement('span');
            lineSpan.className = 'atlas-leaf-badge';
            lineSpan.textContent = `:${sym.startLine}`;
            btn.appendChild(lineSpan);
          }
          btn.addEventListener('click', () => {
            void this.openFileSymbol(sym);
          });
          leafBox.appendChild(btn);
        }
      } else if (routes.length === 0) {
        const row = document.createElement('div');
        row.className = 'atlas-file-empty-row';
        const tip = document.createElement('span');
        tip.textContent = '该文件无索引符号';
        const openBtn = document.createElement('button');
        openBtn.type = 'button';
        openBtn.className = 'btn-ghost btn-xs';
        openBtn.textContent = '打开源码';
        openBtn.addEventListener('click', () => {
          void this.callbacks.onOpenFileInEditor(norm);
        });
        row.append(tip, openBtn);
        leafBox.appendChild(row);
      }
    };

    if (isOpen) {
      populateFileBody();
    }

    details.addEventListener('toggle', () => {
      if (!details.isConnected) return;
      if (details.open) {
        // 仅在由折叠转为展开时记录状态、按需加载符号并联动画布，避免重建树时重复触发
        if (!this.expandedFiles.has(norm)) {
          this.expandedFiles.add(norm);
          this.activeFileRelPath = norm;
          this.codeTreeHost
            .querySelectorAll('.atlas-tree-summary.is-selected')
            .forEach((el) => el.classList.remove('is-selected'));
          summary.classList.add('is-selected');
          populateFileBody();
          if (routes.length > 0) {
            this.openFirstEntryInFile(norm);
          } else if (isIndexed) {
            const seq = this.graphSeq;
            void this.ensureFileSymbolsLoaded(norm).then(() => {
              if (seq === this.graphSeq && this.currentMode === 'files' &&
                  this.activeFileRelPath === norm && this.expandedFiles.has(norm)) {
                this.openFirstEntryInFile(norm);
              }
            });
          }
        }
      } else {
        this.expandedFiles.delete(norm);
      }
    });

    details.append(summary, leafBox);
    return details;
  }

  /** 渲染「项目文件」完整磁盘目录树（或路径搜索结果） */
  private renderProjectFilesMode(kw: string, isIndexed: boolean): void {
    if (!this.activeRepoPath) {
      this.codeCatalogCount.textContent = '0 项';
      this.codeCatalogCount.title = '';
      return;
    }

    // 带关键词时展示路径搜索结果：目录可跳转展开，文件可就地展开符号
    if (kw) {
      this.codeCatalogCount.textContent = `${this.fileSearchHits.length}${this.fileSearchTruncated ? '+' : ''} 项`;
      this.codeCatalogCount.title = this.fileSearchTruncated
        ? '已达搜索上限，仅展示部分匹配结果'
        : '路径搜索结果';

      if (this.fileSearchHits.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'meta-kv';
        empty.style.padding = '10px';
        empty.textContent = '未搜索到匹配的文件或目录';
        this.codeTreeHost.appendChild(empty);
        return;
      }

      const frag = document.createDocumentFragment();
      for (const hit of this.fileSearchHits) {
        if (hit.isDir) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'atlas-tree-leaf';
          btn.title = `定位并展开目录：${hit.relPath}`;
          const icon = createFolderIcon(false);
          const titleSpan = document.createElement('span');
          titleSpan.className = 'atlas-leaf-title';
          titleSpan.textContent = hit.relPath;
          btn.append(icon, titleSpan);
          btn.addEventListener('click', () => {
            this.codeSearchInput.value = '';
            this.fileSearchHits = [];
            this.fileSearchTruncated = false;
            const parts = normalizeRelPath(hit.relPath).split('/').filter(Boolean);
            const dirsToLoad = [''];
            let cur = '';
            for (const seg of parts) {
              cur = cur ? `${cur}/${seg}` : seg;
              this.expandedFileDirs.add(cur);
              dirsToLoad.push(cur);
            }
            void Promise.all(dirsToLoad.map((d) => this.ensureFileDirLoaded(d))).then(() => {
              this.renderCodeList();
            });
          });
          frag.appendChild(btn);
        } else {
          frag.appendChild(this.buildProjectFileNode(hit.relPath, hit.relPath, 0, isIndexed));
        }
      }
      this.codeTreeHost.appendChild(frag);
      return;
    }

    const rootEntries = this.fileDirCache.get('');
    if (!rootEntries) {
      this.codeCatalogCount.textContent = '加载中…';
      this.codeCatalogCount.title = '';
      void this.ensureFileDirLoaded('');
      const loading = document.createElement('div');
      loading.className = 'meta-kv';
      loading.style.padding = '10px';
      loading.textContent = '正在加载项目目录…';
      this.codeTreeHost.appendChild(loading);
      return;
    }

    this.codeCatalogCount.textContent = `${rootEntries.length} 项（完整目录）`;
    this.codeCatalogCount.title = '完整真实项目目录树（已自动隐藏 .git / node_modules / dist 等构建目录）';

    if (rootEntries.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'meta-kv';
      empty.style.padding = '10px';
      empty.textContent = '当前项目目录为空';
      this.codeTreeHost.appendChild(empty);
      return;
    }

    const buildDirNode = (entry: TreeEntry, depth: number): HTMLElement => {
      const dirPath = normalizeRelPath(entry.relPath);
      const details = document.createElement('details');
      details.className = 'atlas-tree-node';
      const shouldOpen = this.expandedFileDirs.has(dirPath);

      const summary = document.createElement('summary');
      summary.className = 'atlas-tree-summary';
      summary.style.paddingLeft = `${depth * 14 + 6}px`;

      const chevron = document.createElement('span');
      chevron.className = 'atlas-tree-chevron';
      chevron.setAttribute('aria-hidden', 'true');
      chevron.textContent = '▸';

      const icon = createFolderIcon(shouldOpen);
      const nameEl = document.createElement('span');
      nameEl.className = 'atlas-tree-name';
      nameEl.textContent = entry.name;
      nameEl.title = dirPath;

      summary.append(chevron, icon, nameEl);

      const entryCount = this.catalogEntryCountByDir.get(dirPath) ?? 0;
      if (entryCount > 0) {
        const countEl = document.createElement('span');
        countEl.className = 'atlas-tree-count';
        countEl.title = `目录下含 ${entryCount} 条接口路由`;
        countEl.textContent = String(entryCount);
        summary.appendChild(countEl);
      }

      const body = document.createElement('div');
      body.className = 'atlas-tree-children';

      let populated = false;
      const populateDirBody = () => {
        const children = this.fileDirCache.get(dirPath);
        if (!children) {
          void this.ensureFileDirLoaded(dirPath).then(() => {
            if (details.isConnected && details.open && this.fileDirCache.has(dirPath)) populateDirBody();
          });
          body.textContent = '';
          const loading = document.createElement('div');
          loading.className = 'atlas-file-empty-row';
          loading.style.paddingLeft = `${(depth + 1) * 14 + 10}px`;
          loading.textContent = '正在加载目录…';
          body.appendChild(loading);
          return;
        }
        if (populated) return;
        populated = true;
        body.textContent = '';
        if (children.length === 0) {
          const empty = document.createElement('div');
          empty.className = 'atlas-file-empty-row';
          empty.style.paddingLeft = `${(depth + 1) * 14 + 10}px`;
          empty.textContent = '空目录';
          body.appendChild(empty);
          return;
        }
        const childFrag = document.createDocumentFragment();
        for (const child of children) {
          childFrag.appendChild(
            child.isDir
              ? buildDirNode(child, depth + 1)
              : this.buildProjectFileNode(child.relPath, child.name, depth + 1, isIndexed),
          );
        }
        body.appendChild(childFrag);
      };

      if (shouldOpen) {
        details.open = true;
        populateDirBody();
      }

      details.addEventListener('toggle', () => {
        if (!details.isConnected) return;
        const folderSlot = summary.querySelector('.folder-icon');
        if (folderSlot) {
          folderSlot.replaceWith(createFolderIcon(details.open));
        }
        if (details.open) {
          if (!this.expandedFileDirs.has(dirPath)) {
            this.expandedFileDirs.add(dirPath);
            populateDirBody();
          }
        } else {
          this.expandedFileDirs.delete(dirPath);
        }
      });

      details.append(summary, body);
      return details;
    };

    const frag = document.createDocumentFragment();
    for (const entry of rootEntries) {
      frag.appendChild(
        entry.isDir
          ? buildDirNode(entry, 0)
          : this.buildProjectFileNode(entry.relPath, entry.name, 0, isIndexed),
      );
    }
    this.codeTreeHost.appendChild(frag);
  }

  /** 渲染左栏真正的嵌套目录树或符号搜索列表 */
  private renderCodeList(): void {
    // 同一浏览模式下重绘（如点击条目更新高亮）保留当前滚动条位置
    const sameMode = this.lastRenderedMode === this.currentMode;
    const prevScrollTop = sameMode ? this.codeTreeHost.scrollTop : 0;
    this.lastRenderedMode = this.currentMode;

    this.codeTreeHost.textContent = '';
    const kw = this.codeSearchInput.value.trim().toLowerCase();
    const proj = this.currentProject();

    // 「项目文件」展示真实磁盘完整目录树，不强依赖索引或抽样限制
    if (this.currentMode === 'files' || this.currentMode === 'processes') {
      this.renderProjectFilesMode(kw, Boolean(proj?.indexed));
      if (sameMode && prevScrollTop > 0) this.codeTreeHost.scrollTop = prevScrollTop;
      return;
    }

    if (!proj || !proj.indexed || !this.catalog) {
      this.codeCatalogCount.textContent = '0 项';
      this.codeCatalogCount.title = '';
      const empty = document.createElement('div');
      empty.className = 'meta-kv';
      empty.style.padding = '10px';
      empty.textContent = proj && !proj.indexed ? '当前项目尚未建立代码索引' : '暂无索引数据';
      this.codeTreeHost.appendChild(empty);
      return;
    }

    if (this.currentMode === 'routes') {
      const filtered = this.catalog.routes.filter(
        (r) =>
          !kw ||
          r.route.toLowerCase().includes(kw) ||
          r.handler.toLowerCase().includes(kw) ||
          (r.fnName || '').toLowerCase().includes(kw),
      );
      const totalRoutes = this.catalog.routes.length;
      this.codeCatalogCount.textContent =
        filtered.length < totalRoutes ? `${filtered.length} / ${totalRoutes} 条` : `${filtered.length} 条`;
      this.codeCatalogCount.title = '';
      if (filtered.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'meta-kv';
        empty.style.padding = '10px';
        empty.textContent = kw
          ? '未搜索到匹配的接口路由'
          : '未检测到后端框架路由或常见前端 API 调用，可切换「符号搜索」定位函数。';
        this.codeTreeHost.appendChild(empty);
        return;
      }

      this.atlasTree.renderRoutes(filtered, () => this.activeRouteName, Boolean(kw), (route) => {
        void this.openRouteGraph(route.route);
      });
      if (sameMode && prevScrollTop > 0) this.codeTreeHost.scrollTop = prevScrollTop;
      return;
    }

    // 符号搜索模式
    const visibleHits = this.chkHideVendor.checked
      ? this.symbolSearchHits.filter((h) => !h.isVendor)
      : this.symbolSearchHits;
    this.codeCatalogCount.textContent = `${visibleHits.length} 个`;
    this.codeCatalogCount.title = '';
    if (visibleHits.length === 0) {
      const hint = document.createElement('div');
      hint.className = 'meta-kv';
      hint.style.padding = '10px';
      hint.textContent = kw
        ? '未搜索到匹配的函数/类/路由符号'
        : '在上方输入函数名、类名或文件路径搜索…';
      this.codeTreeHost.appendChild(hint);
      return;
    }

    for (const hit of visibleHits) {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = `list-item${this.activeSymbolUid === hit.uid ? ' is-selected' : ''}`;
      item.dataset.symbolUid = hit.uid;
      const title = document.createElement('div');
      title.className = 'list-item-title';
      title.textContent = `${hit.name} (${hit.kind})`;
      const sub = document.createElement('div');
      sub.className = 'list-item-sub';
      sub.textContent = `${hit.filePath}${hit.startLine ? `:${hit.startLine}` : ''}`;
      item.append(title, sub);
      item.addEventListener('click', () => {
        void this.openSymbolGraph({ uid: hit.uid, name: hit.name, filePath: hit.filePath });
      });
      this.codeTreeHost.appendChild(item);
    }
    if (sameMode && prevScrollTop > 0) this.codeTreeHost.scrollTop = prevScrollTop;
  }

  private applyCodeGraph(graph: GraphPayload): void {
    this.currentCodeGraph = graph;
    this.codeGraphTitle.textContent = graph.title;
    this.codeGraphSub.textContent = graph.subtitle || '';

    if (graph.summary?.ambiguousCandidates && graph.summary.ambiguousCandidates.length > 0) {
      this.symbolScopeToggle.hidden = true;
      this.symbolSearchHits = graph.summary.ambiguousCandidates;
      this.currentMode = 'symbols';
      this.syncModeButtons();
      this.renderCodeList();
      this.codeCanvasEmpty.hidden = false;
      void this.renderCodeInspector(null);
      this.codeEmptyTitle.textContent = '请选择具体定义';
      this.codeEmptyDesc.textContent = graph.subtitle || '';
      this.codeCanvas.render(null);
      this.stackView.render(null);
      this.callbacks.showToast('存在同名符号，请在左侧选择具体定义', 'info');
      return;
    }

    // 仅在展示符号调用图时显示「多步执行流 / 上下游影响」范围切换控件
    const isSymbol = graph.sourceKind === 'symbol';
    this.symbolScopeToggle.hidden = !isSymbol;
    if (isSymbol) {
      const mode = graph.summary?.viewMode ?? this.symbolGraphViewMode;
      this.symbolGraphViewMode = mode;
      this.btnSymbolTrace.setAttribute('aria-pressed', String(mode === 'trace'));
      this.btnSymbolNeighbors.setAttribute('aria-pressed', String(mode === 'neighborhood'));
    }

    this.codeCanvasEmpty.hidden = graph.nodes.length > 0;
    if (!graph.nodes.length) {
      this.codeEmptyTitle.textContent = '当前路线没有可展示的节点';
      this.codeEmptyDesc.textContent = graph.subtitle || '';
    }
    const initialNode = graph.nodes.find((n) => n.role === 'center') ?? graph.nodes[0] ?? null;

    // 一次只构建可见视图，避免纵向图加载时还给隐藏的步骤卡片逐行着色。
    if (this.codeDisplayView === 'stack') this.stackView.render(graph, initialNode?.id);
    else this.codeCanvas.render(graph, initialNode?.id);

    this.selectedCodeNode = initialNode;
    // 符号图已在服务端查询中心节点的业务关联，首屏直接采用同一份结果。
    const initialRefs = graph.sourceKind === 'symbol' && initialNode?.role === 'center'
      ? graph.summary?.linkedBusinessFlows ?? [] : undefined;
    void this.renderCodeInspector(initialNode, initialRefs, true);
    this.renderCodeImpact(graph);
  }

  openProcessGraph(processName: string, processId?: string): Promise<void> {
    return this.loadCodeGraph({ kind: 'process', processName, processId });
  }

  openRouteGraph(route: string): Promise<void> {
    return this.loadCodeGraph({ kind: 'route', route });
  }

  /** 文件符号的原始索引行号从 0 起算，源码读取接口和图谱中心节点从 1 起算。 */
  private openFileSymbol(hit: SymbolHit): Promise<void> {
    return this.openSymbolGraph({
      uid: hit.uid, name: hit.name, filePath: hit.filePath,
      previewLine: hit.startLine !== undefined ? hit.startLine + 1 : undefined,
    });
  }

  openSymbolGraph(target: SymbolTarget): Promise<void> {
    return this.loadCodeGraph({ ...target, kind: 'symbol' });
  }

  /** 工作区改变时，正在返回的旧图、源码和业务关联均失效。 */
  private resetGraphSelection(): void {
    this.graphSeq++;
    this.pendingGraph = undefined;
    this.graphSelection = null;
    this.selectedCodeNode = null;
    this.currentCodeGraph = null;
    this.codeGraphLoading.hidden = true;
    this.codeImpactBox.hidden = true;
    void this.renderCodeInspector(null);
  }

  /** 切换路线仅更新选中按钮，保留左侧树、键盘焦点以及滚动位置。 */
  private highlightGraphSelection(): void {
    for (const item of this.codeTreeHost.querySelectorAll('button.is-selected')) {
      item.classList.remove('is-selected');
    }
    const selector = this.activeRouteName
      ? `[data-route="${CSS.escape(this.activeRouteName)}"]`
      : this.activeSymbolUid ? `[data-symbol-uid="${CSS.escape(this.activeSymbolUid)}"]` : '';
    if (!selector) return;
    const targets = this.codeTreeHost.querySelectorAll(selector);
    for (const item of targets) item.classList.add('is-selected');
    // 从外部入口定位到尚未展开的接口时，沿用接口目录的自动展开逻辑。
    if (this.currentMode === 'routes' && this.activeRouteName && !targets.length) this.renderCodeList();
  }

  /** 文件自动打开和手动连点同一入口时，只合并在途查询，完成后再次点击仍读取最新数据。 */
  private loadCodeGraph(selection: GraphSelection): Promise<void> {
    const target = selection.kind === 'symbol' ? [selection.uid, selection.name, selection.filePath]
      : selection.kind === 'route' ? [selection.route] : [selection.processId, selection.processName];
    const key = JSON.stringify([this.activeRepoPath, selection.kind, target, this.chkIncludeTests.checked, this.symbolGraphViewMode]);
    if (this.pendingGraph?.key === key) return this.pendingGraph.promise;
    const promise = this.fetchAndRenderCodeGraph(selection).finally(() => {
      if (this.pendingGraph?.promise === promise) this.pendingGraph = undefined;
    });
    this.pendingGraph = { key, promise };
    return promise;
  }

  /** 图谱和补充详情共享本次选择的序号，只允许最新点击更新界面。 */
  private async fetchAndRenderCodeGraph(selection: GraphSelection): Promise<void> {
    const repoPath = this.activeRepoPath;
    if (!repoPath) return;
    const seq = ++this.graphSeq;
    const isCurrent = () => seq === this.graphSeq;
    const includeTests = this.chkIncludeTests.checked;
    const viewMode = this.symbolGraphViewMode;
    const maxDepth = viewMode === 'trace' ? 5 : 2;
    this.graphSelection = selection;
    this.highlightGraphSelection();
    const label = selection.kind === 'route' ? selection.route : selection.kind === 'process'
      ? selection.processName : selection.name || selection.uid || '符号';
    this.codeGraphTitle.textContent = label;
    this.codeGraphSub.textContent = '';
    this.codeLoadingTarget.textContent = `正在加载 ${label} 的代码路线…`;
    this.codeGraphLoading.hidden = false;
    this.codeCanvasEmpty.hidden = true;
    this.codeEmptyActions.replaceChildren();
    this.currentCodeGraph = null;
    this.selectedCodeNode = null;
    this.codeCanvas.render(null);
    this.stackView.render(null);
    this.symbolScopeToggle.hidden = selection.kind !== 'symbol';
    this.codeImpactBox.hidden = true;
    void this.renderCodeInspector(null);
    this.codeInspectorTitle.textContent = label;
    this.codeInspectorMeta.textContent = '正在读取节点详情…';
    this.codeSnippetView.replaceChildren();

    try {
      let graph: GraphPayload;
      if (selection.kind === 'symbol') {
        const { uid, name, filePath, previewLine } = selection;
        const graphRequest = this.bridge.callTool<GraphPayload>('app_get_symbol_graph', {
          uid, name, filePath, repoPath, includeTests, viewMode, maxDepth, deferImpact: true,
        }, isCurrent);
        // 已精确定位的函数可并行读取源码；图谱回来后会再核对中心节点位置。
        if (uid && filePath && previewLine) void this.renderCodeSource(filePath, previewLine);
        graph = await graphRequest;
      } else if (selection.kind === 'route') {
        graph = await this.bridge.callTool<GraphPayload>('app_get_route_graph', {
          repoPath, route: selection.route,
        }, isCurrent);
      } else {
        graph = await this.bridge.callTool<GraphPayload>('app_get_process_graph', {
          repoPath, processName: selection.processName, processId: selection.processId, includeTests,
        }, isCurrent);
      }
      if (seq !== this.graphSeq) return;
      this.codeGraphLoading.hidden = true;
      this.applyCodeGraph(graph);
      const center = graph.nodes.find(node => node.role === 'center');
      if (selection.kind === 'symbol' && center?.symbolUid) {
        // 图谱先上屏，影响面独立查询，较慢的上游分析不会挡住画布和源码。
        this.renderCodeImpact(graph, true);
        const impact = await this.bridge.callTool<SymbolImpact>(
          'app_get_symbol_impact', { repoPath, uid: center.symbolUid, name: center.label, includeTests, maxDepth }, isCurrent,
        ).catch(() => ({}));
        if (seq !== this.graphSeq) return;
        graph.summary = { ...graph.summary, ...impact };
        this.renderCodeImpact(graph);
      }
    } catch (err) {
      if (seq !== this.graphSeq) return;
      this.codeGraphLoading.hidden = true;
      this.codeCanvasEmpty.hidden = false;
      this.codeEmptyTitle.textContent = '代码路线加载失败';
      this.codeEmptyDesc.textContent = err instanceof Error ? err.message : String(err);
      this.codeInspectorMeta.textContent = '可重新点击左侧条目加载。';
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'btn btn-primary';
      retry.textContent = '重试';
      retry.onclick = () => void this.loadCodeGraph(selection);
      this.codeEmptyActions.replaceChildren(retry);
    }
  }

  private renderCodeImpact(graph: GraphPayload, pending = false): void {
    const s = graph.summary;
    if (!pending && !s?.risk && s?.impactedCount === undefined && !s?.linkedFlows?.length) {
      this.codeImpactBox.hidden = true;
      return;
    }
    this.codeImpactBox.hidden = false;
    const parts: string[] = [];
    if (s?.risk) parts.push(`上游变更风险：${s.risk}`);
    if (typeof s?.impactedCount === 'number') parts.push(`影响节点数：${s.impactedCount}`);
    if (s?.middleware?.length) parts.push(`中间件：${s.middleware.join(' → ')}`);
    if (s?.linkedFlows?.length) parts.push(`所属执行流：${s.linkedFlows.join('、')}`);
    if (pending) parts.push('正在分析上游影响…');
    this.codeImpactBody.textContent = parts.join(' ｜ ');
  }

  private async renderCodeInspector(
    node: GraphNodeData | null,
    knownRefs?: LinkedBusinessFlowRef[],
    reuseSource = false,
  ): Promise<void> {
    if (!node) {
      this.sourceLocation = undefined;
      this.linkedBizSeq++;
      this.codeInspectorTitle.textContent = '节点详情';
      this.codeInspectorMeta.textContent = '点击画布或步骤卡片查看所在文件与源码片段。';
      this.btnOpenInEditor.disabled = true;
      this.btnPivotSymbol.disabled = true;
      this.codeLinkedBizBox.hidden = true;
      this.codeSnippetTitle.textContent = '源码片段';
      this.codeSnippetView.textContent = '';
      const placeholder = document.createElement('div');
      placeholder.className = 'snippet-placeholder';
      placeholder.textContent = '暂无选中的源码节点。';
      this.codeSnippetView.appendChild(placeholder);
      return;
    }

    this.codeInspectorTitle.textContent = `${node.label} (${node.kind || node.role})`;
    const loc = node.filePath
      ? `${node.filePath}${node.startLine ? `:${node.startLine}` : ''}`
      : '无文件定位信息';
    this.codeInspectorMeta.textContent = loc;
    this.btnOpenInEditor.disabled = !node.filePath;
    this.btnPivotSymbol.disabled = !node.symbolUid && node.kind === 'Route';

    // 并行反查当前代码节点被哪些业务动作引用（实现“改这个函数会影响谁”）
    void this.renderLinkedBusinessFlows(node, knownRefs);

    if (!node.filePath || !this.activeRepoPath) {
      this.sourceLocation = undefined;
      this.codeSnippetTitle.textContent = '源码片段';
      this.codeSnippetView.textContent = '';
      const placeholder = document.createElement('div');
      placeholder.className = 'snippet-placeholder';
      placeholder.textContent = '该节点暂无可直接读取的源码路径。';
      this.codeSnippetView.appendChild(placeholder);
      return;
    }

    const targetLine = node.callLine ?? node.startLine;
    const methodRange = node.role === 'consumer' && node.startLine && node.endLine
      ? { startLine: node.startLine, endLine: node.endLine } : undefined;
    if (reuseSource && !methodRange && this.sourceLocation?.filePath === node.filePath && this.sourceLocation.line === targetLine) return;
    await this.renderCodeSource(node.filePath, targetLine, node.previewLines, methodRange);
  }

  /** 只接受当前选中位置的回包，避免切换函数后旧源码覆盖新内容。 */
  private async renderCodeSource(
    filePath: string, line?: number, previewLines?: string[], methodRange?: { startLine: number; endLine: number },
  ): Promise<void> {
    const location = { filePath, line };
    this.sourceLocation = location;
    const isCurrent = () => this.sourceLocation === location;
    this.codeSnippetTitle.textContent = `源码 · ${filePath}`;
    this.codeSnippetView.textContent = '';
    const loading = document.createElement('div');
    loading.className = 'snippet-placeholder';
    loading.textContent = '正在加载源码…';
    // 图谱附带的短预览先显示，完整源码仍从磁盘读取并定位到目标行。
    if (previewLines?.length) {
      const preview = document.createElement('div');
      preview.className = 'stack-preview-box';
      renderInlinePreview(preview, previewLines);
      this.codeSnippetView.appendChild(preview);
    }
    this.codeSnippetView.appendChild(loading);

    try {
      const snippet = await this.bridge.callTool<CodeSnippetResult>('app_read_code_snippet', {
        repoPath: this.activeRepoPath,
        filePath,
        ...(line ? { targetLine: line } : {}),
      }, isCurrent);
      if (!isCurrent()) return;
      renderHighlightedSnippet(this.codeSnippetView, snippet, { methodRange });
    } catch (err) {
      if (!isCurrent()) return;
      this.sourceLocation = undefined;
      this.codeSnippetView.textContent = '';
      const errDiv = document.createElement('div');
      errDiv.className = 'snippet-placeholder';
      errDiv.textContent = `读取失败：${err instanceof Error ? err.message : String(err)}`;
      this.codeSnippetView.appendChild(errDiv);
    }
  }

  /** 反查当前选中代码节点关联的所有业务动作，并提供一键直达业务树 */
  private async renderLinkedBusinessFlows(node: GraphNodeData, knownRefs?: LinkedBusinessFlowRef[]): Promise<void> {
    const seq = ++this.linkedBizSeq;
    if (!this.activeRepoPath || (!node.symbolUid && !node.filePath)) {
      this.codeLinkedBizBox.hidden = true;
      return;
    }

    const refs = knownRefs ?? await this.bridge
      .callTool<{ refs: LinkedBusinessFlowRef[] }>('app_find_business_by_code', {
        repoPath: this.activeRepoPath,
        ...(node.symbolUid ? { symbolUid: node.symbolUid } : {}),
        ...(node.role !== 'route' && node.label ? { symbolName: node.label } : {}),
        ...(node.filePath ? { filePath: node.filePath } : {}),
      }, () => seq === this.linkedBizSeq)
      .then(res => res.refs || [], () => []);

    if (seq !== this.linkedBizSeq) return;

    const merged = new Map<string, LinkedBusinessFlowRef>();
    for (const ref of refs) {
      merged.set(`${ref.flowId}::${ref.stepId}`, ref);
    }
    if (node.role === 'center' && this.currentCodeGraph?.summary?.linkedBusinessFlows) {
      for (const ref of this.currentCodeGraph.summary.linkedBusinessFlows) {
        merged.set(`${ref.flowId}::${ref.stepId}`, ref);
      }
    }

    const list = Array.from(merged.values());
    if (list.length === 0) {
      this.codeLinkedBizBox.hidden = true;
      return;
    }

    this.codeLinkedBizBox.hidden = false;
    this.codeLinkedBizList.textContent = '';
    for (const ref of list) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'linked-biz-chip';
      btn.title = '点击跳转到业务逻辑树中的对应动作与步骤';
      const domainStr = ref.domainPath.length > 0 ? ref.domainPath.join(' / ') : '未分组业务';
      const nameDiv = document.createElement('div');
      nameDiv.className = 'linked-biz-title';
      nameDiv.textContent = `${domainStr} → ${ref.title}`;
      const stepDiv = document.createElement('div');
      stepDiv.className = 'list-item-sub';
      stepDiv.textContent = `命中步骤：${ref.stepTitle}`;
      btn.append(nameDiv, stepDiv);
      btn.addEventListener('click', () => {
        this.jumpToBusinessFlow(ref.flowId, ref.stepId);
      });
      this.codeLinkedBizList.appendChild(btn);
    }
  }

  /** 按搜索词过滤后的业务动作清单 */
  private getFilteredBusinessFlows(): { filtered: BusinessFlow[]; hasKeyword: boolean } {
    const kw = this.bizSearchInput.value.trim().toLowerCase();
    if (!kw) return { filtered: this.businessFlows, hasKeyword: false };
    const filtered = this.businessFlows.filter(
      (f) =>
        f.title.toLowerCase().includes(kw) ||
        f.description.toLowerCase().includes(kw) ||
        (f.actor || '').toLowerCase().includes(kw) ||
        (f.domainPath || []).some((d) => d.toLowerCase().includes(kw)) ||
        f.tags.some((t) => t.toLowerCase().includes(kw)) ||
        f.steps.some(
          (s) =>
            s.title.toLowerCase().includes(kw) ||
            s.summary.toLowerCase().includes(kw) ||
            (s.lane || '').toLowerCase().includes(kw) ||
            (s.formula || '').toLowerCase().includes(kw) ||
            (s.uiEffect || '').toLowerCase().includes(kw) ||
            (s.rules || []).some((r) => r.toLowerCase().includes(kw)) ||
            (s.inputs || []).some((i) => i.toLowerCase().includes(kw)) ||
            (s.outputs || []).some((o) => o.toLowerCase().includes(kw)) ||
            (s.dataSources || []).some(
              (ds) =>
                ds.source.toLowerCase().includes(kw) ||
                (ds.filter || '').toLowerCase().includes(kw) ||
                (ds.fields || []).some((fd) => fd.toLowerCase().includes(kw)),
            ),
        ),
    );
    return { filtered, hasKeyword: true };
  }

  /** 在不重绘思维导图的前提下同步刷新左侧大纲选中态 */
  private renderBusinessOutlineOnly(): void {
    const { filtered, hasKeyword } = this.getFilteredBusinessFlows();
    this.renderBusinessOutline(filtered, hasKeyword);
  }

  /** 渲染左侧极简业务目录大纲，并绑定点击联动导图 */
  private renderBusinessOutline(flows: BusinessFlow[], hasKeyword: boolean): void {
    this.bizList.textContent = '';
    if (flows.length === 0 && !this.projectOverview) {
      const empty = document.createElement('div');
      empty.className = 'meta-kv';
      empty.style.padding = '10px';
      empty.textContent = hasKeyword ? '没有匹配的模块或业务' : '暂无业务目录';
      this.bizList.appendChild(empty);
      return;
    }

    this.bizTree.renderBusinessOutline(
      this.currentRepoName(),
      flows,
      this.selectedBizNodeId,
      hasKeyword,
      {
        onSelectRoot: () => {
          this.selectedBizNodeId = 'root';
          this.isEditingBizStep = false;
          this.bizMindMap.selectNode('root', false);
          this.bizMindMap.focusNode('root');
          this.renderBusinessOutlineOnly();
          this.renderBusinessReadPane();
        },
        onSelectDomain: (domainPath) => {
          this.ensureDomainExpanded(domainPath);
          const id = `domain:${domainPath.join('/')}`;
          this.selectedBizNodeId = id;
          this.isEditingBizStep = false;
          this.rebuildAndRenderMindMap({ preserveViewport: true, focusNodeId: id });
        },
        onSelectFlow: (flow) => {
          this.ensureDomainExpanded(flow.domainPath || []);
          const id = `flow:${flow.id}`;
          this.expandedBizNodes.add(id);
          this.selectedBizNodeId = id;
          this.isEditingBizStep = false;
          this.rebuildAndRenderMindMap({ preserveViewport: true, focusNodeId: id });
        },
      },
    );
  }

  /** 重建思维导图树并同步刷新左侧大纲与右侧纯阅读卡 */
  private rebuildAndRenderMindMap(
    opts: { preserveViewport?: boolean; focusNodeId?: string } = {},
  ): void {
    const repoName = this.currentRepoName();
    const { filtered, hasKeyword } = this.getFilteredBusinessFlows();
    const isEmptyRepo = this.businessFlows.length === 0 && !this.projectOverview;
    this.bizNodeFinder.setSource(isEmptyRepo ? '' : repoName, this.businessFlows);

    this.bizGraphTitle.textContent = `${repoName} · 业务思维导图`;
    if (isEmptyRepo) {
      this.bizGraphSub.textContent = '点击「✨ AI 梳理业务」生成项目业务思维导图';
      this.bizCanvasEmpty.hidden = false;
      this.currentMindMapRoot = null;
      this.bizMindMap.render(null);
      this.renderBusinessOutline(filtered, hasKeyword);
      this.renderBusinessReadPane();
      this.syncExpandLevelControl();
      this.syncStaleFlowsButton();
      this.syncBusinessCoverageUi();
      return;
    }

    this.bizCanvasEmpty.hidden = true;
    this.bizGraphSub.textContent =
      this.projectOverview?.summary ||
      `${filtered.length} 个业务功能 · 点击节点 + 号逐层展开`;

    const effectiveExpanded = new Set(this.expandedBizNodes);
    if (hasKeyword) {
      for (const f of filtered) {
        const segs =
          Array.isArray(f.domainPath) && f.domainPath.length > 0
            ? f.domainPath
            : ['未分组业务'];
        let cur = '';
        for (const seg of segs) {
          cur = cur ? `${cur}/${seg}` : seg;
          effectiveExpanded.add(`domain:${cur}`);
        }
        effectiveExpanded.add(`flow:${f.id}`);
      }
    }

    const tree = buildBusinessMindMapTree(
      repoName,
      this.projectOverview,
      filtered,
      effectiveExpanded,
    );
    this.currentMindMapRoot = tree;

    if (!this.findNodeInMindMap(tree, this.selectedBizNodeId)) {
      this.selectedBizNodeId = 'root';
    }

    // 热刷新重绘前先抓拍视口缩放与偏移，绘制后立即恢复，确保拖拽浏览期间不跳动
    const viewportSnap = opts.preserveViewport ? this.bizMindMap.getViewportSnapshot() : null;
    this.bizMindMap.render(tree, this.selectedBizNodeId, Boolean(opts.preserveViewport));
    if (viewportSnap) {
      this.bizMindMap.restoreViewportSnapshot(viewportSnap);
    }
    if (opts.focusNodeId) {
      this.bizMindMap.focusNode(opts.focusNodeId);
    }

    this.renderBusinessOutline(filtered, hasKeyword);
    this.renderBusinessReadPane();
    this.syncExpandLevelControl();
    this.syncStaleFlowsButton();
    this.syncBusinessCoverageUi();
  }

  /** 在导图树中查找指定节点 */
  private findNodeInMindMap(node: MindMapNode | null, id: string): MindMapNode | null {
    if (!node) return null;
    if (node.id === id) return node;
    for (const child of node.children) {
      const hit = this.findNodeInMindMap(child, id);
      if (hit) return hit;
    }
    return null;
  }

  /** 切换思维导图某个节点的展开/收起状态 */
  private toggleMindMapNodeExpand(nodeId: string): void {
    if (this.expandedBizNodes.has(nodeId)) {
      this.expandedBizNodes.delete(nodeId);
    } else {
      this.expandedBizNodes.add(nodeId);
    }
    this.selectedBizNodeId = nodeId;
    this.isEditingBizStep = false;
    this.rebuildAndRenderMindMap({ preserveViewport: true, focusNodeId: nodeId });
  }

  /** 统计当前业务导图的模块层级与可展开节点集合，供顶栏视图层级识别与切换使用 */
  private collectBizHierarchyStats(): {
    topDomains: Set<string>;
    parentDomains: Set<string>;
    allDomains: Set<string>;
    subDomainCount: number;
    expandableFlowIds: Set<string>;
    totalStepCount: number;
    hasSubDomains: boolean;
  } {
    const topDomains = new Set<string>();
    const parentDomains = new Set<string>();
    const allDomains = new Set<string>();
    const expandableFlowIds = new Set<string>();
    let totalStepCount = 0;

    for (const flow of this.businessFlows) {
      // 与 buildBusinessMindMapTree 保持一致的默认分组兜底
      const segs =
        Array.isArray(flow.domainPath) && flow.domainPath.length > 0
          ? flow.domainPath
          : ['未分组业务'];
      let cur = '';
      for (let i = 0; i < segs.length; i += 1) {
        cur = cur ? `${cur}/${segs[i]}` : segs[i];
        const domainId = `domain:${cur}`;
        allDomains.add(domainId);
        if (i === 0) topDomains.add(domainId);
        // 只要后续仍有子模块路径，当前域即为包含子模块的父域
        if (i < segs.length - 1) parentDomains.add(domainId);
      }
      totalStepCount += flow.steps.length;
      if (flow.steps.length > 0) {
        expandableFlowIds.add(`flow:${flow.id}`);
      }
    }

    const subDomainCount = Math.max(0, allDomains.size - topDomains.size);
    return {
      topDomains,
      parentDomains,
      allDomains,
      subDomainCount,
      expandableFlowIds,
      totalStepCount,
      hasSubDomains: parentDomains.size > 0,
    };
  }

  /** 根据当前展开节点集合与业务树结构识别所属预设视图层级 */
  private detectBizExpandLevel(
    stats: ReturnType<AtlasController['collectBizHierarchyStats']>,
  ): BizExpandLevelDisplay {
    // 仅统计当前项目中仍然有效的域/业务节点，避免删改业务后遗留 ID 干扰判断
    const expandedDomains = new Set<string>();
    const expandedFlows = new Set<string>();
    for (const id of this.expandedBizNodes) {
      if (stats.allDomains.has(id)) expandedDomains.add(id);
      else if (stats.expandableFlowIds.has(id)) expandedFlows.add(id);
    }

    if (expandedDomains.size === 0 && expandedFlows.size === 0) {
      return 'top-domains';
    }
    if (
      stats.hasSubDomains &&
      expandedFlows.size === 0 &&
      setsEqual(expandedDomains, stats.parentDomains)
    ) {
      return 'sub-domains';
    }
    if (expandedFlows.size === 0 && setsEqual(expandedDomains, stats.allDomains)) {
      return 'flows';
    }
    if (
      stats.expandableFlowIds.size > 0 &&
      setsEqual(expandedDomains, stats.allDomains) &&
      setsEqual(expandedFlows, stats.expandableFlowIds)
    ) {
      return 'steps';
    }
    return 'custom';
  }

  /** 同步顶栏「视图层级」下拉触发按钮标签与面板内各档位选中态、数量说明 */
  private syncExpandLevelControl(): void {
    const totalFlows = this.businessFlows.length;
    if (totalFlows === 0) {
      this.btnBizExpandLevel.disabled = true;
      this.bizExpandLevelLabel.textContent = '视图：仅模块';
      this.bizLevelPopover.hidePopover?.();
      return;
    }

    const stats = this.collectBizHierarchyStats();
    const level = this.detectBizExpandLevel(stats);
    const levelLabelMap: Record<BizExpandLevelDisplay, string> = {
      'top-domains': '视图：仅模块',
      'sub-domains': '视图：子模块',
      flows: '视图：业务',
      steps: '视图：含步骤',
      custom: '视图：自定义',
    };

    this.btnBizExpandLevel.disabled = false;
    this.bizExpandLevelLabel.textContent = levelLabelMap[level];

    const descMap: Record<BizExpandLevel, string> = {
      'top-domains': `全部收起，只看 ${stats.topDomains.size} 个一级模块`,
      'sub-domains': `展开模块骨架，含 ${stats.subDomainCount} 个子模块`,
      flows: `显示全部 ${totalFlows} 条业务，步骤收起`,
      steps:
        stats.totalStepCount > 0
          ? `展开全部业务与 ${stats.totalStepCount} 个步骤`
          : '当前暂无可展开的执行步骤',
    };

    for (const btn of this.bizLevelOptionButtons) {
      const optLevel = btn.dataset.bizLevel as BizExpandLevel | undefined;
      if (!optLevel) continue;
      if (optLevel === 'sub-domains') {
        btn.hidden = !stats.hasSubDomains;
      }
      if (optLevel === 'steps') {
        btn.disabled = stats.expandableFlowIds.size === 0;
      }
      btn.setAttribute('aria-pressed', String(level === optLevel));
      const descEl = btn.querySelector<HTMLElement>('[data-level-desc]');
      if (descEl) {
        descEl.textContent = descMap[optLevel];
      }
    }
  }

  /** 一键将业务思维导图切换到指定的展开层级并居中适应画布 */
  private applyBizExpandLevel(level: BizExpandLevel): void {
    if (this.businessFlows.length === 0) return;
    const stats = this.collectBizHierarchyStats();
    this.expandedBizNodes.clear();

    if (level === 'sub-domains') {
      for (const id of stats.parentDomains) {
        this.expandedBizNodes.add(id);
      }
    } else if (level === 'flows' || level === 'steps') {
      for (const id of stats.allDomains) {
        this.expandedBizNodes.add(id);
      }
      if (level === 'steps') {
        for (const id of stats.expandableFlowIds) {
          this.expandedBizNodes.add(id);
        }
      }
    }

    // 收起步骤时，若当前选中在某个步骤节点上，回退到所属业务节点以保持上下文聚焦
    if (level === 'flows' && this.selectedBizNodeId.startsWith('step:')) {
      const flowId = this.selectedBizNodeId.split(':')[1] || '';
      this.selectedBizNodeId = flowId ? `flow:${flowId}` : 'root';
    }

    this.isEditingBizStep = false;
    this.bizLevelPopover.hidePopover?.();
    this.rebuildAndRenderMindMap({ preserveViewport: false });
  }

  /** 按当前存在源码变更的业务数量刷新顶栏「同步变更」按钮 */
  private syncStaleFlowsButton(): void {
    const staleCount = this.businessFlows.filter((f) => f.stale).length;
    this.btnBizSyncStale.hidden = staleCount === 0;
    if (staleCount > 0) {
      this.btnBizSyncStale.textContent = `🔄 同步变更 (${staleCount})`;
    }
  }

  /** 同步顶栏全局深挖覆盖率进度条与意外中断时的「断点续挖」按钮（平时默认隐藏） */
  private syncBusinessCoverageUi(): void {
    const { total, detailed, outline, pct } = computeFlowProgress(this.businessFlows);
    if (total === 0) {
      this.bizCoverageStrip.hidden = true;
      this.btnBizDeepenNext.hidden = true;
      return;
    }
    this.bizCoverageStrip.hidden = false;
    this.bizCoverageBar.max = total;
    this.bizCoverageBar.value = detailed;
    this.bizCoverageBar.classList.toggle('is-complete', outline === 0);
    this.bizCoverageText.textContent =
      outline === 0
        ? `已完整深挖 (${total}/${total})`
        : `已深挖 ${detailed} / ${total} (${pct}%) · 残留 ${outline} 项未完成`;
    // 平时全自动 100% 跑完默认不展示；仅在意外中断仍残留 outline 骨架时自动浮现断点续挖
    this.btnBizDeepenNext.hidden = outline === 0;
    if (outline > 0) {
      this.btnBizDeepenNext.textContent = `🔁 断点续挖 (${outline})`;
    }
  }

  /** 派发局部增量同步任务：只核对源码已变更的业务条目与步骤，严禁全仓重生成 */
  private async dispatchIncrementalSync(targetFlows: BusinessFlow[]): Promise<void> {
    if (!this.activeRepoPath || targetFlows.length === 0) return;

    const targetLines = targetFlows.map((f, idx) => {
      const changedStepSet = new Set(f.changedStepIds || []);
      const stepTitles = f.steps
        .filter((s) => changedStepSet.has(s.id))
        .map((s) => `${s.id}（${s.title}）`);
      const filesText = f.changedFiles?.length ? f.changedFiles.join('、') : '需结合 git diff 核对';
      const stepsText = stepTitles.length > 0 ? stepTitles.join('、') : '按变更文件核对相关步骤';
      return `${idx + 1}. id: "${f.id}"｜标题:「${f.title}」｜变更文件: ${filesText}｜受影响步骤: ${stepsText}`;
    });

    const prompt = [
      `请对项目 \`${this.activeRepoPath}\` 中源码已变更的 ${targetFlows.length} 条业务路线执行「局部增量同步」（严禁全仓重生成或覆盖无关业务）：`,
      ...targetLines,
      '',
      '执行要求：',
      '1. 先调用 `atlas_list_business_flows` 读取上述业务的现有结构，并结合 `git diff` 或直接读取变更文件最新源码，只核对受影响步骤的 `dataSources`、`inputs`、`outputs`、`formula`、`rules`、`uiEffect` 与行号；',
      '2. 若业务逻辑、口径或代码锚点路径确实发生变化，务必携带原有 `id` 调用 `atlas_save_business_flow` 原地更新（完整保留原有 `domainPath` 与未改动步骤）；',
      '3. 若改动仅为注释、日志、纯样式或无关重构且业务口径未变，严禁无意义改写步骤内容，直接批量调用 `atlas_ack_business_flows` 传入这些路线的 `flowIds` 自动刷新文件指纹清除变更标记，并在回复中逐条注明已核对无变化。',
    ].join('\n');

    if (this.bridge.canSendMessage()) {
      const sent = await this.bridge.sendMessage(prompt);
      if (sent) {
        this.enterFeatureLiveWatchBurst();
        this.callbacks.showToast(
          `已派发 ${targetFlows.length} 条业务的局部增量同步任务`,
          'success',
        );
        return;
      }
    }

    this.enterFeatureLiveWatchBurst();
    this.modalExportTitle.textContent = '复制下方局部增量同步指令发给对话即可更新';
    this.modalExportText.value = prompt;
    this.modalExport.showModal();
  }

  /** 0 Token 刷新业务路线锚定文件指纹并清除源码变更标记 */
  private async acknowledgeFlowClean(flow: BusinessFlow): Promise<void> {
    try {
      const res = await this.bridge.callTool<{ flow: BusinessFlow }>(
        'app_save_business_flow',
        this.buildSaveFlowPayload(flow),
      );
      this.commitBusinessFlows(this.businessFlows.map((f) => (f.id === res.flow.id ? res.flow : f)));
      this.rebuildAndRenderMindMap({ preserveViewport: true });
      this.callbacks.showToast('已刷新源码指纹，标记为最新', 'success');
    } catch (err) {
      this.callbacks.showToast(err instanceof Error ? err.message : String(err), 'error');
    }
  }

  /** 收集指定业务域路径下的所有业务功能 */
  private flowsUnderDomain(domainPath: string[]): BusinessFlow[] {
    const prefix = domainPath.join('/');
    return this.businessFlows.filter((f) => {
      const segs =
        Array.isArray(f.domainPath) && f.domainPath.length > 0
          ? f.domainPath
          : ['未分组业务'];
      const full = segs.join('/');
      return full === prefix || full.startsWith(`${prefix}/`);
    });
  }

  /**
   * 构造源码锚点卡片：保留「打开源码」「代码图」直达按钮，并支持按需或自动加载内联高亮源码片段。
   */
  private createBizCodeRefCard(
    ref: BusinessCodeRef,
    opts: { autoLoadSnippet?: boolean; renderToken?: number } = {},
  ): HTMLElement {
    const card = document.createElement('div');
    card.className = 'biz-code-card';

    const topRow = document.createElement('div');
    topRow.className = 'biz-code-top';

    const info = document.createElement('div');
    info.className = 'biz-code-info';
    const symEl = document.createElement('div');
    symEl.className = 'biz-code-symbol';
    symEl.textContent = ref.symbolName;
    const pathEl = document.createElement('div');
    pathEl.className = 'list-item-sub';
    pathEl.textContent = `${ref.filePath}${ref.line ? `:${ref.line}` : ''}`;
    info.append(symEl, pathEl);

    const btns = document.createElement('div');
    btns.className = 'biz-code-btns';

    const previewBtn = document.createElement('button');
    previewBtn.type = 'button';
    previewBtn.className = 'btn btn-ghost btn-xs';
    previewBtn.textContent = opts.autoLoadSnippet ? '收起' : '预览';

    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'btn btn-secondary btn-xs';
    openBtn.textContent = '打开源码';
    openBtn.addEventListener('click', () => {
      void this.callbacks.onOpenFileInEditor(ref.filePath, ref.line);
    });

    const graphBtn = document.createElement('button');
    graphBtn.type = 'button';
    graphBtn.className = 'btn btn-ghost btn-xs';
    graphBtn.textContent = '代码图';
    graphBtn.addEventListener('click', () => {
      this.callbacks.onSwitchTab('code');
      this.currentMode = 'symbols';
      this.syncModeButtons();
      void this.openSymbolGraph({
        uid: ref.symbolUid,
        name: ref.symbolName,
        filePath: ref.filePath,
      });
    });

    btns.append(previewBtn, openBtn, graphBtn);
    topRow.append(info, btns);

    const snippetBox = document.createElement('div');
    snippetBox.className = 'biz-code-snippet-box';
    snippetBox.hidden = !opts.autoLoadSnippet;
    const snippetBody = document.createElement('div');
    snippetBody.className = 'biz-code-snippet-body';
    snippetBox.appendChild(snippetBody);

    let loaded = false;
    const loadSnippet = async () => {
      if (loaded || !this.activeRepoPath || !ref.filePath) return;
      const cacheKey = `${this.activeRepoPath}::${ref.filePath}::${ref.line || 0}`;
      const cached = this.bizSnippetCache.get(cacheKey);
      if (cached) {
        loaded = true;
        renderHighlightedSnippet(snippetBody, cached, { scrollIntoView: false });
        return;
      }

      snippetBody.textContent = '';
      const loading = document.createElement('div');
      loading.className = 'snippet-placeholder';
      loading.textContent = '正在加载相关源码…';
      snippetBody.appendChild(loading);

      try {
        const snippet = await this.bridge.callTool<CodeSnippetResult>('app_read_code_snippet', {
          repoPath: this.activeRepoPath,
          filePath: ref.filePath,
          ...(ref.line
            ? {
                targetLine: ref.line,
                startLine: Math.max(1, ref.line - 6),
                endLine: ref.line + 10,
              }
            : { startLine: 1, endLine: 20 }),
        });
        this.bizSnippetCache.set(cacheKey, snippet);
        if (opts.renderToken !== undefined && opts.renderToken !== this.bizSnippetRenderToken) {
          return;
        }
        loaded = true;
        renderHighlightedSnippet(snippetBody, snippet, { scrollIntoView: false });
      } catch {
        if (opts.renderToken !== undefined && opts.renderToken !== this.bizSnippetRenderToken) {
          return;
        }
        snippetBody.textContent = '';
        const empty = document.createElement('div');
        empty.className = 'snippet-placeholder';
        empty.textContent = '暂无法内联预览该源码（可点击上方「打开源码」查看完整文件）';
        snippetBody.appendChild(empty);
      }
    };

    previewBtn.addEventListener('click', () => {
      const nextHidden = !snippetBox.hidden;
      snippetBox.hidden = nextHidden;
      previewBtn.textContent = nextHidden ? '预览' : '收起';
      if (!nextHidden && !loaded) {
        void loadSnippet();
      }
    });

    if (opts.autoLoadSnippet) {
      void loadSnippet();
    }

    card.append(topRow, snippetBox);
    return card;
  }

  /** 构建状态徽章胶囊元素，统一用于泳道、触发类型和证据等级展示 */
  private createBizBadge(text: string, variant = ''): HTMLSpanElement {
    const badge = document.createElement('span');
    badge.className = `status-badge${variant ? ` ${variant}` : ''}`;
    badge.textContent = text;
    return badge;
  }

  /** 渲染可复用的字段胶囊组（用于输入/输出/关键表字段） */
  private createFieldChipList(items: string[], extraClass = ''): HTMLDivElement {
    const wrap = document.createElement('div');
    wrap.className = 'biz-chip-list';
    for (const item of items) {
      const chip = document.createElement('span');
      chip.className = `biz-field-chip${extraClass ? ` ${extraClass}` : ''}`;
      chip.textContent = item;
      wrap.appendChild(chip);
    }
    return wrap;
  }

  /** 打开编辑业务功能元信息弹窗 */
  private openEditFlowMetaModal(flow: BusinessFlow): void {
    this.editingFlowMetaId = flow.id;
    this.modalNewFlowTitle.textContent = '编辑业务信息';
    this.btnNewFlowSubmit.textContent = '保存修改';
    this.newFlowTitle.value = flow.title;
    this.newFlowDomain.value = (flow.domainPath || []).join(' / ');
    this.newFlowEntry.value = flow.entryLabel || '';
    this.newFlowDesc.value = flow.description;
    this.modalNewFlow.showModal();
  }

  /** 构造透传所有动作与步骤底层字段的持久化载荷，确保编辑不丢数据 */
  private buildSaveFlowPayload(
    flow: BusinessFlow,
    overrides: Partial<{
      title: string;
      description: string;
      domainPath: string[];
      entryLabel: string;
      steps: BusinessFlowStep[];
      edges: BusinessFlow['edges'];
    }> = {},
  ) {
    const domainPath = overrides.domainPath !== undefined ? overrides.domainPath : flow.domainPath;
    const entryLabel =
      overrides.entryLabel !== undefined ? overrides.entryLabel : flow.entryLabel;
    return {
      id: flow.id,
      repoPath: this.activeRepoPath,
      title: overrides.title ?? flow.title,
      description: overrides.description ?? flow.description,
      tags: flow.tags,
      ...(domainPath && domainPath.length > 0 ? { domainPath } : {}),
      ...(flow.actor ? { actor: flow.actor } : {}),
      ...(flow.triggerKind ? { triggerKind: flow.triggerKind } : {}),
      ...(entryLabel ? { entryLabel } : {}),
      sourceKind: flow.sourceKind,
      sourceRef: flow.sourceRef,
      ...(overrides.steps && overrides.steps.length > 0
        ? { detailLevel: 'detailed' as const }
        : flow.detailLevel
          ? { detailLevel: flow.detailLevel }
          : {}),
      ...(flow.entryRefs && flow.entryRefs.length > 0 ? { entryRefs: flow.entryRefs } : {}),
      steps: overrides.steps ?? flow.steps,
      edges: overrides.edges ?? flow.edges,
    };
  }

  /**
   * 渲染右侧「纯阅读卡」：
   * 默认完全零表单，按当前选中的项目根 / 业务模块 / 业务功能 / 执行步骤展示人话业务说明与直达代码入口；
   * 仅当用户在步骤卡片点击「编辑」时，才切换到极简步骤表单。
   */
  private renderBusinessReadPane(): void {
    const renderToken = ++this.bizSnippetRenderToken;
    if (this.isEditingBizStep) {
      const node = this.findNodeInMindMap(this.currentMindMapRoot, this.selectedBizNodeId);
      if (node?.kind === 'step' && node.step && node.flow) {
        this.bizReadPane.hidden = true;
        this.bizStepForm.hidden = false;
        this.editStepTitle.value = node.step.title;
        this.editStepLane.value = node.step.lane || '';
        this.editStepSummary.value = node.step.summary;
        this.editStepFormula.value = node.step.formula || '';
        this.editStepRules.value = (node.step.rules || []).join('\n');
        this.editStepUiEffect.value = node.step.uiEffect || '';
        this.editStepCondition.value = node.step.condition || '';
        this.editStepError.checked = Boolean(node.step.isErrorPath);
        return;
      }
      this.isEditingBizStep = false;
    }

    this.bizStepForm.hidden = true;
    this.bizReadPane.hidden = false;
    this.bizReadPane.textContent = '';

    const node = this.findNodeInMindMap(this.currentMindMapRoot, this.selectedBizNodeId);
    if (!node) {
      const card = document.createElement('div');
      card.className = 'biz-read-card';
      const title = document.createElement('h3');
      title.className = 'biz-read-title';
      title.textContent = '业务阅读卡片';
      const desc = document.createElement('p');
      desc.className = 'biz-read-desc';
      desc.textContent = '点击左侧「✨ AI 梳理业务」自动梳理项目全貌，或手工新建第一条业务功能。';
      card.append(title, desc);
      this.bizReadPane.appendChild(card);
      return;
    }

    // 1. 项目根节点：展示“这项目是干嘛的、解决什么问题、主要角色与模块分工”
    if (node.kind === 'root') {
      const card = document.createElement('div');
      card.className = 'biz-read-card';

      const head = document.createElement('div');
      head.className = 'biz-read-head';
      const titleBox = document.createElement('div');
      const crumb = document.createElement('div');
      crumb.className = 'biz-read-crumb';
      crumb.textContent = '项目整体概览';
      const title = document.createElement('h3');
      title.className = 'biz-read-title';
      title.textContent = node.title;
      titleBox.append(crumb, title);

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'btn-xs';
      editBtn.textContent = '编辑';
      editBtn.addEventListener('click', () => this.openOverviewModal());
      head.append(titleBox, editBtn);
      card.appendChild(head);

      const ov = this.projectOverview;
      if (!ov) {
        const desc = document.createElement('p');
        desc.className = 'biz-read-desc';
        desc.textContent = '尚未填写项目整体说明，可点右上角「编辑」补充，或点上方「✨ AI 梳理业务」自动生成。';
        card.appendChild(desc);
      } else {
        const sumP = document.createElement('p');
        sumP.className = 'biz-read-desc';
        sumP.textContent = ov.summary;
        card.appendChild(sumP);

        if (ov.problemSolved) {
          const prob = document.createElement('div');
          prob.className = 'biz-read-meta';
          prob.textContent = `解决的问题：${ov.problemSolved}`;
          card.appendChild(prob);
        }
        if (ov.actors.length > 0) {
          const act = document.createElement('div');
          act.className = 'biz-read-meta';
          act.textContent = `参与角色：${ov.actors.join('、')}`;
          card.appendChild(act);
        }

        if (ov.modules.length > 0) {
          const modSec = document.createElement('div');
          modSec.className = 'biz-read-section';
          const secTitle = document.createElement('div');
          secTitle.className = 'inspector-section-title';
          secTitle.textContent = '前后端模块分工';
          modSec.appendChild(secTitle);

          for (const mod of ov.modules) {
            const row = document.createElement('div');
            row.className = 'biz-module-row';
            const mName = document.createElement('div');
            mName.className = 'biz-module-name';
            mName.textContent = `${mod.name}${mod.techStack ? ` · ${mod.techStack}` : ''}`;
            const mPath = document.createElement('div');
            mPath.className = 'biz-module-path';
            mPath.textContent = mod.path;
            const mSum = document.createElement('div');
            mSum.className = 'biz-step-summary-desc';
            mSum.textContent = mod.summary;
            row.append(mName, mPath, mSum);
            modSec.appendChild(row);
          }
          card.appendChild(modSec);
        }
      }

      // 展示全局深挖覆盖率与按顶层业务域分组的一键深挖入口
      if (this.businessFlows.length > 0) {
        const allProg = computeFlowProgress(this.businessFlows);
        const covSec = document.createElement('div');
        covSec.className = 'biz-read-section';
        const covTitle = document.createElement('div');
        covTitle.className = 'inspector-section-title';
        covTitle.textContent = `全仓模块覆盖进度（${allProg.detailed}/${allProg.total}）`;
        covSec.appendChild(covTitle);

        const globalCard = document.createElement('div');
        globalCard.className = 'biz-domain-progress-card';
        const gHead = document.createElement('div');
        gHead.className = 'biz-domain-progress-head';
        const gText = document.createElement('span');
        gText.textContent =
          allProg.outline === 0
            ? `已全部深挖 ${allProg.total} 项业务功能`
            : `已深挖 ${allProg.detailed} 项，残留 ${allProg.outline} 项未完成（${allProg.pct}%）`;
        gHead.appendChild(gText);
        const gBar = document.createElement('progress');
        gBar.className = `biz-progress is-wide${allProg.outline === 0 ? ' is-complete' : ''}`;
        gBar.max = Math.max(1, allProg.total);
        gBar.value = allProg.detailed;
        gBar.setAttribute('aria-label', '全仓业务深挖覆盖率');
        globalCard.append(gHead, gBar);
        covSec.appendChild(globalCard);

        const topBuckets = new Map<string, BusinessFlow[]>();
        for (const f of this.businessFlows) {
          const topName = f.domainPath?.[0]?.trim() || '未分组业务';
          const arr = topBuckets.get(topName);
          if (arr) arr.push(f);
          else topBuckets.set(topName, [f]);
        }
        const sortedBuckets = Array.from(topBuckets.entries()).sort((a, b) => {
          const pa = computeFlowProgress(a[1]);
          const pb = computeFlowProgress(b[1]);
          if (pb.outline !== pa.outline) return pb.outline - pa.outline;
          return pb.total - pa.total;
        });

        for (const [domainName, domainItems] of sortedBuckets) {
          const dProg = computeFlowProgress(domainItems);
          const row = document.createElement('div');
          row.className = 'biz-domain-row';
          const top = document.createElement('div');
          top.className = 'biz-domain-row-top';
          const nameEl = document.createElement('span');
          nameEl.className = 'biz-domain-row-title';
          nameEl.textContent = domainName;
          const metaEl = document.createElement('div');
          metaEl.className = 'biz-domain-row-meta';
          const countSpan = document.createElement('span');
          countSpan.textContent = `${dProg.detailed}/${dProg.total}`;
          const deepBtn = document.createElement('button');
          deepBtn.type = 'button';
          deepBtn.className = `btn-xs${dProg.outline > 0 ? ' btn-primary' : ''}`;
          deepBtn.textContent = dProg.outline > 0 ? `🔁 续挖 (${dProg.outline})` : '补全复查';
          deepBtn.addEventListener('click', () => void this.dispatchDeepenDomain([domainName]));
          metaEl.append(countSpan, deepBtn);
          top.append(nameEl, metaEl);

          const bar = document.createElement('progress');
          bar.className = `biz-progress is-wide${dProg.outline === 0 ? ' is-complete' : ''}`;
          bar.max = Math.max(1, dProg.total);
          bar.value = dProg.detailed;
          bar.setAttribute('aria-label', `${domainName} 深挖进度`);
          row.append(top, bar);
          covSec.appendChild(row);
        }
        card.appendChild(covSec);
      }

      this.bizReadPane.appendChild(card);
      return;
    }

    // 2. 业务模块节点：展示本模块深挖进度、一键补全/深挖入口及功能清单
    if (node.kind === 'domain') {
      const card = document.createElement('div');
      card.className = 'biz-read-card';
      const domainPath = node.domainPath || [node.title];
      const domainFlows = this.flowsUnderDomain(domainPath);
      const domainProg = computeFlowProgress(domainFlows);

      const head = document.createElement('div');
      head.className = 'biz-read-head';
      const titleBox = document.createElement('div');
      const crumb = document.createElement('div');
      crumb.className = 'biz-read-crumb';
      crumb.textContent = `业务模块 · ${domainPath.join(' / ')}`;
      const title = document.createElement('h3');
      title.className = 'biz-read-title';
      title.textContent = `${node.title}（${domainFlows.length} 项业务）`;
      titleBox.append(crumb, title);

      const deepenBtn = document.createElement('button');
      deepenBtn.type = 'button';
      deepenBtn.className = 'btn-xs btn-primary';
      deepenBtn.textContent =
        domainProg.outline > 0 ? `🔁 AI 断点续挖本模块 (${domainProg.outline})` : '✨ AI 补全/复查';
      deepenBtn.addEventListener('click', () => void this.dispatchDeepenDomain(domainPath));
      head.append(titleBox, deepenBtn);
      card.appendChild(head);

      const progCard = document.createElement('div');
      progCard.className = 'biz-domain-progress-card';
      const pHead = document.createElement('div');
      pHead.className = 'biz-domain-progress-head';
      const pText = document.createElement('span');
      pText.textContent =
        domainProg.outline === 0
          ? `本模块 ${domainProg.total} 项功能已全部深挖`
          : `已深挖 ${domainProg.detailed} / ${domainProg.total} 项（残留 ${domainProg.outline} 项未完成）`;
      const pPct = document.createElement('strong');
      pPct.textContent = `${domainProg.pct}%`;
      pHead.append(pText, pPct);
      const pBar = document.createElement('progress');
      pBar.className = `biz-progress is-wide${domainProg.outline === 0 ? ' is-complete' : ''}`;
      pBar.max = Math.max(1, domainProg.total);
      pBar.value = domainProg.detailed;
      pBar.setAttribute('aria-label', `${node.title} 深挖进度`);
      progCard.append(pHead, pBar);
      card.appendChild(progCard);

      const listSec = document.createElement('div');
      listSec.className = 'biz-read-section';
      for (const f of domainFlows) {
        const itemBtn = document.createElement('button');
        itemBtn.type = 'button';
        itemBtn.className = 'biz-step-summary-item';
        const t = document.createElement('div');
        t.className = 'biz-step-summary-title';
        t.textContent = f.title;
        const d = document.createElement('div');
        d.className = 'biz-step-summary-desc';
        d.textContent = f.description;
        itemBtn.append(t, d);

        const miniTags = document.createElement('div');
        miniTags.className = 'biz-mini-tags';
        const tag = document.createElement('span');
        if (isFlowOutline(f)) {
          tag.className = 'biz-tree-outline-tag';
          tag.textContent = '待深挖骨架';
        } else {
          tag.className = 'biz-mini-tag';
          tag.textContent = `已深挖 · ${f.steps.length} 步`;
        }
        miniTags.appendChild(tag);
        if (f.stale) {
          const staleTag = document.createElement('span');
          staleTag.className = 'biz-mini-tag is-warn';
          staleTag.textContent = '源码已变';
          miniTags.appendChild(staleTag);
        }
        itemBtn.appendChild(miniTags);

        itemBtn.addEventListener('click', () => {
          this.ensureDomainExpanded(f.domainPath || []);
          const flowNodeId = `flow:${f.id}`;
          this.expandedBizNodes.add(flowNodeId);
          this.selectedBizNodeId = flowNodeId;
          this.rebuildAndRenderMindMap({ preserveViewport: true, focusNodeId: flowNodeId });
        });
        listSec.appendChild(itemBtn);
      }
      card.appendChild(listSec);
      this.bizReadPane.appendChild(card);
      return;
    }

    // 3. 具体业务功能节点：展示业务目的、流程步骤清单与涉及的核心代码
    if (node.kind === 'flow' && node.flow) {
      const flow = node.flow;
      const card = document.createElement('div');
      card.className = 'biz-read-card';

      const head = document.createElement('div');
      head.className = 'biz-read-head';
      const titleBox = document.createElement('div');
      const crumb = document.createElement('div');
      crumb.className = 'biz-read-crumb';
      crumb.textContent = (flow.domainPath || ['未分组业务']).join(' / ');
      const title = document.createElement('h3');
      title.className = 'biz-read-title';
      title.textContent = flow.title;
      titleBox.append(crumb, title);

      const actions = document.createElement('div');
      actions.className = 'biz-read-actions';

      if (flow.steps.length > 0) {
        const walkBtn = document.createElement('button');
        walkBtn.type = 'button';
        walkBtn.className = 'btn-xs btn-secondary';
        walkBtn.textContent = '逐步阅读';
        walkBtn.addEventListener('click', () => {
          const flowNodeId = `flow:${flow.id}`;
          const firstStepId = `step:${flow.id}:${flow.steps[0].id}`;
          this.expandedBizNodes.add(flowNodeId);
          this.selectedBizNodeId = firstStepId;
          this.rebuildAndRenderMindMap({ preserveViewport: true, focusNodeId: firstStepId });
        });
        actions.appendChild(walkBtn);
      }

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'btn-xs';
      editBtn.textContent = '编辑';
      editBtn.addEventListener('click', () => this.openEditFlowMetaModal(flow));

      const exportBtn = document.createElement('button');
      exportBtn.type = 'button';
      exportBtn.className = 'btn-xs';
      exportBtn.textContent = '导出';
      exportBtn.addEventListener('click', async () => {
        try {
          const res = await this.bridge.callTool<{ markdown: string; title: string }>(
            'app_export_business_flow_md',
            { repoPath: this.activeRepoPath, flowId: flow.id },
          );
          this.modalExportTitle.textContent = `导出文档 · ${res.title}`;
          this.modalExportText.value = res.markdown;
          this.modalExport.showModal();
        } catch (err) {
          this.callbacks.showToast(err instanceof Error ? err.message : String(err), 'error');
        }
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn-xs btn-text-danger';
      delBtn.textContent = '删除';
      delBtn.addEventListener('click', async () => {
        try {
          await this.bridge.callTool('app_delete_business_flow', {
            repoPath: this.activeRepoPath,
            flowId: flow.id,
          });
          this.commitBusinessFlows(this.businessFlows.filter((f) => f.id !== flow.id));
          this.expandedBizNodes.delete(`flow:${flow.id}`);
          this.selectedBizNodeId = 'root';
          this.rebuildAndRenderMindMap({ preserveViewport: false });
          await this.refreshProjects();
          this.callbacks.showToast('已删除该条业务', 'info');
        } catch (err) {
          this.callbacks.showToast(err instanceof Error ? err.message : String(err), 'error');
        }
      });

      actions.append(editBtn, exportBtn, delBtn);
      head.append(titleBox, actions);
      card.appendChild(head);

      const badgeRow = document.createElement('div');
      badgeRow.className = 'biz-badge-row';
      const flowIsOutline = isFlowOutline(flow);
      if (flowIsOutline) {
        badgeRow.appendChild(this.createBizBadge('待深挖骨架', 'is-info'));
      }
      if (flow.triggerKind && BIZ_TRIGGER_LABELS[flow.triggerKind]) {
        badgeRow.appendChild(this.createBizBadge(BIZ_TRIGGER_LABELS[flow.triggerKind], 'is-info'));
      }
      if (flow.actor) {
        badgeRow.appendChild(this.createBizBadge(`角色：${flow.actor}`));
      }
      const unconfirmedCount = flow.steps.filter((s) => s.confidence === 'unconfirmed').length;
      if (unconfirmedCount > 0) {
        badgeRow.appendChild(this.createBizBadge(`⚠️ ${unconfirmedCount} 处待确认`, 'is-stale'));
      }
      if (badgeRow.childElementCount > 0) {
        card.appendChild(badgeRow);
      }

      const desc = document.createElement('p');
      desc.className = 'biz-read-desc';
      desc.textContent = flow.description;
      card.appendChild(desc);

      if (flow.entryLabel) {
        const meta = document.createElement('div');
        meta.className = 'biz-read-meta';
        meta.textContent = `触发入口：${flow.entryLabel}`;
        card.appendChild(meta);
      }

      if (flowIsOutline) {
        const outlineBanner = document.createElement('div');
        outlineBanner.className = 'biz-outline-banner';
        const outlineMsg = document.createElement('div');
        outlineMsg.className = 'biz-stale-msg';
        outlineMsg.textContent =
          '当前仅登记了功能骨架，尚未读取真实源码拆解步骤、数据表字段与计算口径。';
        const outlineActions = document.createElement('div');
        outlineActions.className = 'biz-stale-actions';
        const deepBtn = document.createElement('button');
        deepBtn.type = 'button';
        deepBtn.className = 'btn-xs btn-primary';
        deepBtn.textContent = '✨ AI 深挖此功能源码';
        deepBtn.addEventListener('click', () => void this.dispatchDeepenFlow(flow));
        outlineActions.appendChild(deepBtn);
        outlineBanner.append(outlineMsg, outlineActions);
        card.appendChild(outlineBanner);
      }

      if (flow.stale) {
        const staleBanner = document.createElement('div');
        staleBanner.className = 'biz-stale-banner';
        const staleMsg = document.createElement('div');
        staleMsg.className = 'biz-stale-msg';
        staleMsg.textContent =
          flow.staleReason || '关联源码近期有变动，建议局部核对受影响步骤与口径。';
        const staleBtns = document.createElement('div');
        staleBtns.className = 'biz-stale-actions';

        const syncBtn = document.createElement('button');
        syncBtn.type = 'button';
        syncBtn.className = 'btn-xs btn-primary';
        syncBtn.textContent = '✨ 增量同步本条';
        syncBtn.addEventListener('click', () => void this.dispatchIncrementalSync([flow]));

        const ackBtn = document.createElement('button');
        ackBtn.type = 'button';
        ackBtn.className = 'btn-xs btn-secondary';
        ackBtn.textContent = '标记已核对';
        ackBtn.title = '若只改了注释/样式未变业务逻辑，直接刷新文件指纹';
        ackBtn.addEventListener('click', () => void this.acknowledgeFlowClean(flow));

        staleBtns.append(syncBtn, ackBtn);
        staleBanner.append(staleMsg, staleBtns);
        card.appendChild(staleBanner);
      }

      // 执行步骤列表（附带泳道与公式/取数/联动/待确认/变更速览标记，点击直达该步详情）
      if (flow.steps.length > 0) {
        const changedStepSet = new Set(flow.changedStepIds || []);
        const stepSec = document.createElement('div');
        stepSec.className = 'biz-read-section';
        const sTitle = document.createElement('div');
        sTitle.className = 'inspector-section-title';
        sTitle.textContent = `执行步骤（共 ${flow.steps.length} 步）`;
        stepSec.appendChild(sTitle);

        flow.steps.forEach((s, idx) => {
          const itemBtn = document.createElement('button');
          itemBtn.type = 'button';
          itemBtn.className = 'biz-step-summary-item';
          const st = document.createElement('div');
          st.className = 'biz-step-summary-title';
          st.textContent = `${idx + 1}. ${s.title}`;
          const sd = document.createElement('div');
          sd.className = 'biz-step-summary-desc';
          sd.textContent = s.summary;
          itemBtn.append(st, sd);

          const miniTags = document.createElement('div');
          miniTags.className = 'biz-mini-tags';
          const appendMiniTag = (label: string, cls = '') => {
            const tag = document.createElement('span');
            tag.className = `biz-mini-tag${cls ? ` ${cls}` : ''}`;
            tag.textContent = label;
            miniTags.appendChild(tag);
          };
          if (changedStepSet.has(s.id)) appendMiniTag('源码已变', 'is-warn');
          if (s.lane) appendMiniTag(s.lane);
          if (s.dataSources?.length) appendMiniTag(`取数 ×${s.dataSources.length}`);
          if (s.formula) appendMiniTag('含计算公式');
          if (s.uiEffect) appendMiniTag('页面联动');
          if (s.confidence === 'unconfirmed') appendMiniTag('待确认', 'is-warn');
          if (miniTags.childElementCount > 0) itemBtn.appendChild(miniTags);

          itemBtn.addEventListener('click', () => {
            const flowNodeId = `flow:${flow.id}`;
            const stepNodeId = `step:${flow.id}:${s.id}`;
            this.expandedBizNodes.add(flowNodeId);
            this.selectedBizNodeId = stepNodeId;
            this.rebuildAndRenderMindMap({ preserveViewport: true, focusNodeId: stepNodeId });
          });
          stepSec.appendChild(itemBtn);
        });
        card.appendChild(stepSec);
      }

      // 反向关联「所属业务路线」：一眼看清当前功能卡片被哪些端到端跨角色主线引用
      const referencingNodes: Array<{ journey: BusinessJourney; nodeTitle: string; nodeId: string }> =
        [];
      for (const j of this.businessJourneys) {
        for (const jn of j.nodes) {
          if (jn.linkedFlowIds?.includes(flow.id)) {
            referencingNodes.push({ journey: j, nodeTitle: jn.title, nodeId: jn.id });
          }
        }
      }
      if (referencingNodes.length > 0) {
        const jSec = document.createElement('div');
        jSec.className = 'biz-read-section';
        const jTitle = document.createElement('div');
        jTitle.className = 'inspector-section-title';
        jTitle.textContent = `所属业务路线（${referencingNodes.length} 处串联）`;
        jSec.appendChild(jTitle);

        for (const item of referencingNodes) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'journey-linked-flow-btn';
          const top = document.createElement('div');
          top.className = 'journey-linked-flow-top';
          const nameEl = document.createElement('strong');
          nameEl.textContent = item.journey.title;
          const jumpEl = document.createElement('span');
          jumpEl.className = 'journey-linked-jump';
          jumpEl.textContent = '流程定位 →';
          top.append(nameEl, jumpEl);

          const sub = document.createElement('div');
          sub.className = 'journey-linked-flow-sub';
          sub.textContent = `所在环节：${item.nodeTitle}`;
          btn.append(top, sub);
          btn.addEventListener('click', () => {
            this.callbacks.onJumpToBusinessJourney?.(item.journey.id, item.nodeId);
          });
          jSec.appendChild(btn);
        }
        card.appendChild(jSec);
      }

      // 汇总当前业务涉及的核心源码入口（包含骨架 entryRefs 与步骤 codeRefs 并去重）
      const uniqueRefs = new Map<string, BusinessCodeRef>();
      for (const r of flow.entryRefs || []) {
        const key = `${r.filePath}:${r.symbolName}:${r.line || 0}`;
        if (!uniqueRefs.has(key)) uniqueRefs.set(key, r);
      }
      for (const s of flow.steps) {
        for (const r of s.codeRefs || []) {
          const key = `${r.filePath}:${r.symbolName}:${r.line || 0}`;
          if (!uniqueRefs.has(key)) uniqueRefs.set(key, r);
        }
      }
      if (uniqueRefs.size > 0) {
        const codeSec = document.createElement('div');
        codeSec.className = 'biz-read-section';
        const cTitle = document.createElement('div');
        cTitle.className = 'inspector-section-title';
        cTitle.textContent = '涉及的核心代码';
        codeSec.appendChild(cTitle);
        for (const ref of uniqueRefs.values()) {
          codeSec.appendChild(this.createBizCodeRefCard(ref, { renderToken }));
        }
        card.appendChild(codeSec);
      }

      this.bizReadPane.appendChild(card);
      return;
    }

    // 4. 具体执行步骤节点：结构化展示输入输出、表字段取数口径、公式、规则、页面联动与内联代码预览
    if (node.kind === 'step' && node.step && node.flow) {
      const flow = node.flow;
      const step = node.step;
      const stepIdx =
        node.stepIndex !== undefined
          ? node.stepIndex
          : Math.max(
              0,
              flow.steps.findIndex((s) => s.id === step.id),
            );
      const stepNum = stepIdx + 1;
      const card = document.createElement('div');
      card.className = 'biz-read-card';

      const head = document.createElement('div');
      head.className = 'biz-read-head';
      const titleBox = document.createElement('div');
      const crumb = document.createElement('div');
      crumb.className = 'biz-read-crumb';
      crumb.textContent = `${flow.title} · 第 ${stepNum} / ${flow.steps.length} 步`;
      const title = document.createElement('h3');
      title.className = 'biz-read-title';
      title.textContent = step.title;
      titleBox.append(crumb, title);

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'btn-xs';
      editBtn.textContent = '编辑';
      editBtn.addEventListener('click', () => {
        this.isEditingBizStep = true;
        this.renderBusinessReadPane();
      });
      head.append(titleBox, editBtn);
      card.appendChild(head);

      // 泳道 + 证据可信度 + 异常分支 + 源码变更状态徽章行
      const isStepStale = Boolean(flow.changedStepIds?.includes(step.id));
      const badgeRow = document.createElement('div');
      badgeRow.className = 'biz-badge-row';
      if (step.lane) {
        badgeRow.appendChild(this.createBizBadge(step.lane, 'is-info'));
      }
      if (step.confidence && BIZ_CONFIDENCE_META[step.confidence]) {
        const meta = BIZ_CONFIDENCE_META[step.confidence];
        badgeRow.appendChild(this.createBizBadge(meta.label, meta.cls));
      }
      if (isStepStale) {
        badgeRow.appendChild(this.createBizBadge('⚠️ 源码已变更', 'is-stale'));
      }
      if (step.isErrorPath) {
        badgeRow.appendChild(this.createBizBadge('异常 / 失败分支', 'is-missing'));
      }
      if (badgeRow.childElementCount > 0) {
        card.appendChild(badgeRow);
      }

      if (isStepStale) {
        const stepStaleBanner = document.createElement('div');
        stepStaleBanner.className = 'biz-stale-banner';
        const stepFiles = (step.codeRefs || [])
          .map((r) => r.filePath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, ''))
          .filter((p) => (flow.changedFiles || []).includes(p));
        const msg = document.createElement('div');
        msg.className = 'biz-stale-msg';
        msg.textContent =
          stepFiles.length > 0
            ? `本步关联源码已发生修改（${stepFiles.join('、')}），建议局部同步核对。`
            : '本步关联源码已发生修改，建议局部同步核对。';
        const actions = document.createElement('div');
        actions.className = 'biz-stale-actions';
        const syncBtn = document.createElement('button');
        syncBtn.type = 'button';
        syncBtn.className = 'btn-xs btn-primary';
        syncBtn.textContent = '✨ 增量同步本条';
        syncBtn.addEventListener('click', () => void this.dispatchIncrementalSync([flow]));
        const ackBtn = document.createElement('button');
        ackBtn.type = 'button';
        ackBtn.className = 'btn-xs btn-secondary';
        ackBtn.textContent = '标记已核对';
        ackBtn.addEventListener('click', () => void this.acknowledgeFlowClean(flow));
        actions.append(syncBtn, ackBtn);
        stepStaleBanner.append(msg, actions);
        card.appendChild(stepStaleBanner);
      }

      const desc = document.createElement('p');
      desc.className = 'biz-read-desc';
      desc.textContent = step.summary;
      card.appendChild(desc);

      // 4.1 输入 → 输出字段流转块
      if ((step.inputs && step.inputs.length > 0) || (step.outputs && step.outputs.length > 0)) {
        const ioSec = document.createElement('div');
        ioSec.className = 'biz-detail-block';
        const ioTitle = document.createElement('div');
        ioTitle.className = 'inspector-section-title';
        ioTitle.textContent = '输入与产出字段';
        const ioGrid = document.createElement('div');
        ioGrid.className = 'biz-io-grid';

        if (step.inputs && step.inputs.length > 0) {
          const inCol = document.createElement('div');
          inCol.className = 'biz-io-col';
          const lbl = document.createElement('div');
          lbl.className = 'biz-io-label';
          lbl.textContent = '输入参数 / 依赖字段';
          inCol.append(lbl, this.createFieldChipList(step.inputs));
          ioGrid.appendChild(inCol);
        }
        if (step.outputs && step.outputs.length > 0) {
          const outCol = document.createElement('div');
          outCol.className = 'biz-io-col';
          const lbl = document.createElement('div');
          lbl.className = 'biz-io-label';
          lbl.textContent = '产出字段 / 结果';
          outCol.append(lbl, this.createFieldChipList(step.outputs, 'is-output'));
          ioGrid.appendChild(outCol);
        }

        ioSec.append(ioTitle, ioGrid);
        card.appendChild(ioSec);
      }

      // 4.2 取数来源（数据表 / 字典 / 接口及筛选口径）
      if (step.dataSources && step.dataSources.length > 0) {
        const dsSec = document.createElement('div');
        dsSec.className = 'biz-detail-block';
        const dsTitle = document.createElement('div');
        dsTitle.className = 'inspector-section-title';
        dsTitle.textContent = '取数来源（表 / 字典 / 接口）';
        const dsList = document.createElement('div');
        dsList.className = 'biz-ds-list';

        for (const ds of step.dataSources) {
          const item = document.createElement('div');
          item.className = 'biz-ds-item';
          const srcName = document.createElement('div');
          srcName.className = 'biz-ds-source';
          srcName.textContent = ds.source;
          item.appendChild(srcName);
          if (ds.fields && ds.fields.length > 0) {
            item.appendChild(this.createFieldChipList(ds.fields));
          }
          if (ds.filter) {
            const filterEl = document.createElement('div');
            filterEl.className = 'biz-ds-filter';
            filterEl.textContent = `筛选与排序口径：${ds.filter}`;
            item.appendChild(filterEl);
          }
          dsList.appendChild(item);
        }

        dsSec.append(dsTitle, dsList);
        card.appendChild(dsSec);
      }

      // 4.3 核心计算 / 换算公式
      if (step.formula?.trim()) {
        const fSec = document.createElement('div');
        fSec.className = 'biz-read-section';
        const fTitle = document.createElement('div');
        fTitle.className = 'inspector-section-title';
        fTitle.textContent = '计算公式 / 字段换算';
        const fBox = document.createElement('div');
        fBox.className = 'biz-formula-box';
        fBox.textContent = step.formula;
        fSec.append(fTitle, fBox);
        card.appendChild(fSec);
      }

      // 4.4 业务规则与边界口径明细
      if (step.rules && step.rules.length > 0) {
        const rSec = document.createElement('div');
        rSec.className = 'biz-detail-block';
        const rTitle = document.createElement('div');
        rTitle.className = 'inspector-section-title';
        rTitle.textContent = '业务规则与口径明细';
        const ul = document.createElement('ul');
        ul.className = 'biz-rules-list';
        for (const rule of step.rules) {
          const li = document.createElement('li');
          li.textContent = rule;
          ul.appendChild(li);
        }
        rSec.append(rTitle, ul);
        card.appendChild(rSec);
      }

      // 4.5 页面呈现与交互联动效果（字段如何驱动页面/Canvas）
      if (step.uiEffect?.trim()) {
        const uSec = document.createElement('div');
        uSec.className = 'biz-read-section';
        const uTitle = document.createElement('div');
        uTitle.className = 'inspector-section-title';
        uTitle.textContent = '页面呈现与交互联动';
        const uBox = document.createElement('div');
        uBox.className = 'biz-ui-effect-box';
        uBox.textContent = step.uiEffect;
        uSec.append(uTitle, uBox);
        card.appendChild(uSec);
      }

      if (step.condition) {
        const cond = document.createElement('div');
        cond.className = 'biz-read-meta';
        cond.textContent = `触发条件：${step.condition}`;
        card.appendChild(cond);
      }

      if (step.evidenceNote) {
        const note = document.createElement('div');
        note.className = `biz-read-note${step.confidence === 'unconfirmed' ? ' is-warn' : ''}`;
        note.textContent = `${step.confidence === 'unconfirmed' ? '待确认缺口' : '证据说明'}：${step.evidenceNote}`;
        card.appendChild(note);
      }

      if (step.collapsedNoise && step.collapsedNoise.length > 0) {
        const details = document.createElement('details');
        details.className = 'biz-noise-details';
        const summary = document.createElement('summary');
        summary.textContent = `已折叠 ${step.collapsedNoise.length} 项辅助代码噪音（日志/格式化等）`;
        const list = document.createElement('div');
        list.style.marginTop = '4px';
        list.textContent = step.collapsedNoise.join('、');
        details.append(summary, list);
        card.appendChild(details);
      }

      // 4.6 关联源码与首条片段自动内联预览
      const codeSec = document.createElement('div');
      codeSec.className = 'biz-read-section';
      const cTitle = document.createElement('div');
      cTitle.className = 'inspector-section-title';
      cTitle.textContent = '关联源码（可内联核对）';
      codeSec.appendChild(cTitle);

      if (step.codeRefs && step.codeRefs.length > 0) {
        step.codeRefs.forEach((ref, idx) => {
          codeSec.appendChild(
            this.createBizCodeRefCard(ref, {
              autoLoadSnippet: idx === 0,
              renderToken,
            }),
          );
        });
      } else {
        const noRef = document.createElement('div');
        noRef.className = 'meta-kv';
        noRef.textContent = '这一步暂无绑定的源码文件。';
        codeSec.appendChild(noRef);
      }
      card.appendChild(codeSec);

      // 4.7 底部「上一步 / 下一步」连贯阅读导航
      if (flow.steps.length > 1) {
        const nav = document.createElement('div');
        nav.className = 'biz-step-nav';
        const prevStep = stepIdx > 0 ? flow.steps[stepIdx - 1] : null;
        const nextStep = stepIdx < flow.steps.length - 1 ? flow.steps[stepIdx + 1] : null;

        const prevBtn = document.createElement('button');
        prevBtn.type = 'button';
        prevBtn.className = 'biz-step-nav-btn';
        prevBtn.disabled = !prevStep;
        prevBtn.textContent = prevStep ? `← ${stepIdx}. ${prevStep.title}` : '← 已是第一步';
        if (prevStep) {
          prevBtn.addEventListener('click', () => {
            const targetId = `step:${flow.id}:${prevStep.id}`;
            this.selectedBizNodeId = targetId;
            this.rebuildAndRenderMindMap({ preserveViewport: true, focusNodeId: targetId });
          });
        }

        const nextBtn = document.createElement('button');
        nextBtn.type = 'button';
        nextBtn.className = 'biz-step-nav-btn is-next';
        nextBtn.disabled = !nextStep;
        nextBtn.textContent = nextStep ? `${stepIdx + 2}. ${nextStep.title} →` : '已是最后一步 →';
        if (nextStep) {
          nextBtn.addEventListener('click', () => {
            const targetId = `step:${flow.id}:${nextStep.id}`;
            this.selectedBizNodeId = targetId;
            this.rebuildAndRenderMindMap({ preserveViewport: true, focusNodeId: targetId });
          });
        }

        nav.append(prevBtn, nextBtn);
        card.appendChild(nav);
      }

      this.bizReadPane.appendChild(card);
    }
  }

  /** 启动后台扫描任务并轮询进度 */
  async startScan(repoPath: string, force = false): Promise<void> {
    try {
      const res = await this.bridge.callTool<{ job: ScanJob }>('app_scan_project', {
        repoPath,
        force,
      });
      this.activeJob = res.job;
      this.renderScanProgress();
      this.updateIndexStatusPill();
      this.ensureScanPolling();
      this.callbacks.showToast(`已启动后台扫描：${res.job.repoName}`, 'info');
    } catch (err) {
      this.callbacks.showToast(err instanceof Error ? err.message : String(err), 'error');
    }
  }

  private renderScanProgress(): void {
    if (!this.activeJob) {
      this.scanBanner.hidden = true;
      return;
    }
    const isActive = this.activeJob.status === 'running' || this.activeJob.status === 'queued';
    this.scanBanner.hidden = !isActive;
    this.scanBannerTitle.textContent = `正在扫描 ${this.activeJob.repoName}`;
    this.scanBannerPhase.textContent = this.activeJob.phase;
    this.scanBannerBar.style.width = `${this.activeJob.percent}%`;
    this.scanBannerPct.textContent = `${this.activeJob.percent}%`;

    this.scanLogPanel.hidden = false;
    this.scanLogTitle.textContent = `扫描日志：${this.activeJob.repoName}`;
    this.scanLogStatus.textContent =
      this.activeJob.status === 'completed'
        ? '扫描完成'
        : this.activeJob.status === 'failed'
          ? '扫描失败'
          : this.activeJob.status === 'cancelled'
            ? '已取消'
            : `${this.activeJob.percent}% · ${this.activeJob.phase}`;
    this.scanLogStatus.className = `status-badge ${
      this.activeJob.status === 'completed'
        ? 'is-fresh'
        : this.activeJob.status === 'failed' || this.activeJob.status === 'cancelled'
          ? 'is-error'
          : 'is-info'
    }`;
    this.scanLogPre.textContent = this.activeJob.logs.join('\n');
    this.scanLogPre.scrollTop = this.scanLogPre.scrollHeight;
  }

  private ensureScanPolling(): void {
    if (this.scanPollTimer !== undefined) return;
    this.scanPollTimer = window.setInterval(async () => {
      if (
        !this.activeJob ||
        (this.activeJob.status !== 'running' && this.activeJob.status !== 'queued')
      ) {
        window.clearInterval(this.scanPollTimer);
        this.scanPollTimer = undefined;
        return;
      }
      try {
        const res = await this.bridge.callTool<{ job: ScanJob }>('app_get_scan_job', {
          jobId: this.activeJob.id,
        });
        this.activeJob = res.job;
        this.renderScanProgress();
        this.updateIndexStatusPill();
        if (this.activeJob.status === 'completed') {
          window.clearInterval(this.scanPollTimer);
          this.scanPollTimer = undefined;
          this.callbacks.showToast(`扫描完成：${this.activeJob.repoName}`, 'success');
          await this.refreshProjects();
          if (this.activeJob.repoPath === this.activeRepoPath) {
            this.catalog = null;
            this.fileDirCache.clear();
            this.fileDirLoading.clear();
            this.fileSymbolsCache.clear();
            this.fileSymbolsLoading.clear();
            await this.loadCodeCatalogIfNeeded();
            if (this.currentMode === 'files') {
              void this.ensureFileDirLoaded('');
              for (const fp of this.expandedFiles) {
                void this.ensureFileSymbolsLoaded(fp);
              }
            }
          }
        } else if (this.activeJob.status === 'failed' || this.activeJob.status === 'cancelled') {
          window.clearInterval(this.scanPollTimer);
          this.scanPollTimer = undefined;
          if (this.activeJob.status === 'failed') {
            this.callbacks.showToast(this.activeJob.error || '扫描失败，请查看索引弹窗日志', 'error');
          }
        }
      } catch {
        window.clearInterval(this.scanPollTimer);
        this.scanPollTimer = undefined;
      }
    }, 900);
  }

  /** 打开「组合多文件夹」创建或编辑弹窗 */
  openWorkspaceGroupModal(group?: WorkspaceGroup): void {
    this.editingGroupId = group?.id ?? null;
    this.modalGroupTitle.textContent = group ? `编辑组合项目：${group.name}` : '组合多文件夹（联合检索）';
    this.groupNameInput.value = group?.name ?? '';
    this.groupNameManuallyEdited = Boolean(group?.name);
    this.groupFolderPathInput.value = '';
    this.draftGroupFolders = group
      ? group.folders.map((f) => ({ path: f.path, alias: f.alias }))
      : [];
    this.btnDeleteGroup.hidden = !group;
    this.chkGroupAutoScan.checked = !group;

    // 新建时默认帮用户把当前打开的单仓放进草稿，减少重复点击
    if (!group && this.activeRepoPath && !this.activeRepoPath.startsWith('group:')) {
      this.addDraftGroupPaths([this.activeRepoPath]);
    } else {
      this.renderGroupModalQuickPicks();
      this.renderGroupModalFolders();
    }

    this.modalWorkspaceGroup.showModal();
    void this.ensureProjectsLoaded().then(() => {
      if (this.modalWorkspaceGroup.open) {
        this.renderGroupModalQuickPicks();
        this.renderGroupModalFolders();
      }
    });
  }

  /** 将新增文件夹路径追加到草稿列表并去重、自动生成别名与建议组合名称 */
  private addDraftGroupPaths(rawPaths: string[]): void {
    let added = 0;
    const cleanNorm = (p: string) => p.trim().replace(/[\\/]+$/, '');
    const existingSet = new Set(this.draftGroupFolders.map((f) => cleanNorm(f.path)));
    const usedAliases = new Set(this.draftGroupFolders.map((f) => f.alias));

    for (const raw of rawPaths) {
      const cleaned = cleanNorm(raw);
      if (!cleaned || existingSet.has(cleaned)) continue;
      existingSet.add(cleaned);
      const baseAlias = cleaned.split(/[\\/]/).pop() || 'folder';
      let alias = baseAlias;
      let idx = 2;
      while (usedAliases.has(alias)) {
        alias = `${baseAlias}-${idx}`;
        idx += 1;
      }
      usedAliases.add(alias);
      this.draftGroupFolders.push({ path: cleaned, alias });
      added += 1;
    }

    if (added > 0 && !this.groupNameManuallyEdited && !this.groupNameInput.value.trim()) {
      const previewAliases = this.draftGroupFolders.slice(0, 2).map((f) => f.alias);
      this.groupNameInput.value =
        this.draftGroupFolders.length > 2
          ? `${previewAliases.join(' + ')} 等 ${this.draftGroupFolders.length} 个目录`
          : previewAliases.join(' + ');
    }

    this.renderGroupModalQuickPicks();
    this.renderGroupModalFolders();
  }

  /** 渲染组合弹窗内「快速勾选已有 / 常用文件夹」芯片 */
  private renderGroupModalQuickPicks(): void {
    const cleanNorm = (p: string) => p.trim().replace(/[\\/]+$/, '');
    const candidateMap = new Map<string, { path: string; label: string; indexed: boolean }>();

    for (const p of this.projects) {
      if (p.isGroup || !p.existsOnDisk) continue;
      candidateMap.set(cleanNorm(p.repoPath), {
        path: p.repoPath,
        label: p.name,
        indexed: p.indexed,
      });
    }
    for (const wp of [...this.activeWorkspaces, ...this.recentRoots]) {
      if (!wp || wp.startsWith('group:')) continue;
      const key = cleanNorm(wp);
      if (!candidateMap.has(key)) {
        candidateMap.set(key, {
          path: wp,
          label: key.split(/[\\/]/).pop() || wp,
          indexed: false,
        });
      }
    }

    const candidates = Array.from(candidateMap.values());
    this.groupQuickPicksWrap.hidden = candidates.length === 0;
    this.groupQuickPicks.textContent = '';

    const selectedSet = new Set(this.draftGroupFolders.map((f) => cleanNorm(f.path)));
    for (const item of candidates) {
      const key = cleanNorm(item.path);
      const isPicked = selectedSet.has(key);
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = `group-pick-chip${isPicked ? ' is-picked' : ''}`;
      chip.title = item.path;
      chip.textContent = `${isPicked ? '✓ ' : '+ '}${item.label}${item.indexed ? ' · 已索引' : ''}`;
      chip.addEventListener('click', () => {
        if (isPicked) {
          this.draftGroupFolders = this.draftGroupFolders.filter((f) => cleanNorm(f.path) !== key);
          this.renderGroupModalQuickPicks();
          this.renderGroupModalFolders();
        } else {
          this.addDraftGroupPaths([item.path]);
        }
      });
      this.groupQuickPicks.appendChild(chip);
    }
  }

  /** 渲染组合弹窗中已加入的成员文件夹与可编辑别名行 */
  private renderGroupModalFolders(): void {
    this.groupSelectedFolders.textContent = '';
    if (this.draftGroupFolders.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'meta-kv';
      empty.textContent = '尚未添加任何文件夹，请点击上方按钮选目录、快捷勾选或粘贴本地路径。';
      this.groupSelectedFolders.appendChild(empty);
      return;
    }

    const cleanNorm = (p: string) => p.trim().replace(/[\\/]+$/, '');
    const projByPath = new Map(
      this.projects.filter((p) => !p.isGroup).map((p) => [cleanNorm(p.repoPath), p]),
    );

    this.draftGroupFolders.forEach((folder, idx) => {
      const row = document.createElement('div');
      row.className = 'group-folder-row';

      const aliasInput = document.createElement('input');
      aliasInput.type = 'text';
      aliasInput.className = 'group-alias-input';
      aliasInput.value = folder.alias;
      aliasInput.placeholder = '别名';
      aliasInput.title = '在组合目录树中显示的顶层文件夹名称';
      aliasInput.addEventListener('input', () => {
        this.draftGroupFolders[idx].alias = aliasInput.value;
      });

      const pathSpan = document.createElement('span');
      pathSpan.className = 'group-folder-path';
      pathSpan.textContent = folder.path;
      pathSpan.title = folder.path;

      const proj = projByPath.get(cleanNorm(folder.path));
      const statusBadge = document.createElement('span');
      statusBadge.className = `status-badge ${proj?.indexed ? 'is-fresh' : ''}`;
      statusBadge.textContent = proj?.indexed ? '已索引' : '待扫描';

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'popover-remove-btn';
      removeBtn.title = '移除此文件夹';
      removeBtn.textContent = '×';
      removeBtn.addEventListener('click', () => {
        this.draftGroupFolders.splice(idx, 1);
        this.renderGroupModalQuickPicks();
        this.renderGroupModalFolders();
      });

      row.append(aliasInput, pathSpan, statusBadge, removeBtn);
      this.groupSelectedFolders.appendChild(row);
    });
  }

  private renderProjectsGrid(): void {
    this.projectGrid.textContent = '';
    if (this.projects.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'card-box';
      empty.textContent = '暂无已扫描或活跃的项目，可在上方输入本地目录路径立即扫描，或点击「+ 组合多文件夹」。';
      this.projectGrid.appendChild(empty);
      return;
    }

    for (const proj of this.projects) {
      const card = document.createElement('div');
      // 与 styles.css 中的 .project-card.is-active 保持一致，高亮当前正在查看的项目卡片
      card.className = `project-card${proj.repoPath === this.activeRepoPath ? ' is-active' : ''}`;

      const badge = freshnessLabel(proj);
      const head = document.createElement('div');
      head.className = 'project-card-head';

      const titleWrap = document.createElement('div');
      titleWrap.style.minWidth = '0';
      const nameEl = document.createElement('div');
      nameEl.className = 'project-name';
      nameEl.textContent = proj.isGroup
        ? `📦 ${proj.name}（组合 · ${proj.memberCount ?? 0} 目录）`
        : `${proj.name}${proj.isActiveWorkspace ? ' · 当前工作区' : ''}`;
      const pathEl = document.createElement('div');
      pathEl.className = 'project-path';
      pathEl.textContent = proj.isGroup
        ? `组合标识：${proj.repoPath}`
        : proj.repoPath;
      titleWrap.append(nameEl, pathEl);

      const badgeEl = document.createElement('span');
      badgeEl.className = `status-badge ${badge.cls}`;
      badgeEl.textContent = badge.text;
      if (proj.freshnessHint) badgeEl.title = proj.freshnessHint;

      head.append(titleWrap, badgeEl);
      card.appendChild(head);

      // 组合项目卡片内明确列出各成员目录路径
      if (proj.isGroup) {
        const grp = this.workspaceGroups.find((g) => `group:${g.id}` === proj.repoPath);
        if (grp && grp.folders.length > 0) {
          const membersBox = document.createElement('div');
          membersBox.className = 'project-card-members';
          for (const f of grp.folders) {
            const line = document.createElement('div');
            line.className = 'project-member-line';
            const aliasSpan = document.createElement('span');
            aliasSpan.className = 'project-member-alias';
            aliasSpan.textContent = `${f.alias}/`;
            const fPathSpan = document.createElement('span');
            fPathSpan.className = 'project-member-path';
            fPathSpan.textContent = f.path;
            fPathSpan.title = f.path;
            line.append(aliasSpan, fPathSpan);
            membersBox.appendChild(line);
          }
          card.appendChild(membersBox);
        }
      }

      const statsEl = document.createElement('div');
      statsEl.className = 'project-stats';
      const items = [
        `索引体积: ${proj.indexed ? formatBytes(proj.indexSizeBytes) : '无'}`,
        `功能路线: ${proj.businessFlowCount} 条`,
        `业务路线: ${proj.businessJourneyCount ?? 0} 条`,
      ];
      if (proj.isGroup) {
        items.push(`已索引成员: ${proj.indexedMemberCount ?? 0}/${proj.memberCount ?? 0}`);
      }
      if (proj.stats) {
        items.push(`文件: ${proj.stats.files}`);
        items.push(`执行流: ${proj.stats.processes}`);
      }
      statsEl.textContent = items.join(' · ');
      card.appendChild(statsEl);

      if (proj.freshnessHint) {
        const hintEl = document.createElement('div');
        hintEl.className = 'meta-kv';
        hintEl.textContent = proj.freshnessHint;
        card.appendChild(hintEl);
      }

      const actions = document.createElement('div');
      actions.className = 'project-actions';

      const btnOpen = document.createElement('button');
      btnOpen.type = 'button';
      btnOpen.className = 'btn btn-primary btn-sm';
      btnOpen.textContent =
        proj.repoPath === this.activeRepoPath
          ? '查看路线'
          : proj.isGroup
            ? '切换至此组合'
            : '切换至此项目';
      btnOpen.addEventListener('click', () => {
        this.modalProjects.close();
        if (proj.repoPath !== this.activeRepoPath) {
          void this.callbacks.onSwitchRoot(proj.repoPath).then(() => {
            this.callbacks.onSwitchTab('code');
          });
        } else {
          this.callbacks.onSwitchTab('code');
        }
      });
      actions.appendChild(btnOpen);

      if (proj.isGroup) {
        const grp = this.workspaceGroups.find((g) => `group:${g.id}` === proj.repoPath);
        if (grp) {
          const btnEdit = document.createElement('button');
          btnEdit.type = 'button';
          btnEdit.className = 'btn btn-secondary btn-sm';
          btnEdit.textContent = '编辑文件夹';
          btnEdit.addEventListener('click', () => {
            this.modalProjects.close();
            this.openWorkspaceGroupModal(grp);
          });
          actions.appendChild(btnEdit);
        }
      }

      if (proj.existsOnDisk) {
        const btnScan = document.createElement('button');
        btnScan.type = 'button';
        btnScan.className = 'btn btn-secondary btn-sm';
        btnScan.textContent = proj.isGroup
          ? proj.indexedMemberCount === proj.memberCount
            ? '增量检查'
            : '补扫成员索引'
          : proj.indexed
            ? '增量重扫'
            : '立即扫描';
        btnScan.addEventListener('click', () => {
          void this.startScan(proj.repoPath, false);
        });
        actions.appendChild(btnScan);

        if (proj.indexed) {
          const btnForce = document.createElement('button');
          btnForce.type = 'button';
          btnForce.className = 'btn btn-secondary btn-sm';
          btnForce.textContent = '全量重建';
          btnForce.addEventListener('click', () => {
            void this.startScan(proj.repoPath, true);
          });
          actions.appendChild(btnForce);
        }
      }

      if (proj.isGroup) {
        const btnDelGroup = document.createElement('button');
        btnDelGroup.type = 'button';
        btnDelGroup.className = 'btn btn-danger btn-sm';
        btnDelGroup.textContent = '解散组合';
        btnDelGroup.title = '移除组合配置，保留各成员文件夹自身的源码与代码索引';
        btnDelGroup.addEventListener('click', async () => {
          try {
            const res = await this.bridge.callTool<{
              workspaceGroups: WorkspaceGroup[];
              lastRoot: string;
            }>('app_delete_workspace_group', {
              groupId: proj.groupId || proj.repoPath,
              deleteFlows: false,
            });
            this.workspaceGroups = res.workspaceGroups;
            const needSwitch = this.activeRepoPath === proj.repoPath ? (res.lastRoot || '') : undefined;
            this.callbacks.onGroupsUpdated(res.workspaceGroups, needSwitch);
            await this.refreshProjects();
            this.callbacks.showToast(`已解散组合「${proj.name}」（各成员索引已保留）`, 'info');
          } catch (err) {
            this.callbacks.showToast(err instanceof Error ? err.message : String(err), 'error');
          }
        });
        actions.appendChild(btnDelGroup);
      } else if (proj.indexed || proj.businessFlowCount > 0 || (proj.businessJourneyCount ?? 0) > 0) {
        const btnDel = document.createElement('button');
        btnDel.type = 'button';
        btnDel.className = 'btn btn-danger btn-sm';
        btnDel.textContent = '删除/清理';
        btnDel.addEventListener('click', () => {
          this.pendingDeleteProject = proj;
          this.modalAtlasDeleteDesc.textContent = `项目：${proj.name}（${proj.repoPath}），索引占用 ${formatBytes(proj.indexSizeBytes)}，已沉淀 ${proj.businessFlowCount} 条功能路线、${proj.businessJourneyCount ?? 0} 条业务路线。`;
          this.btnAtlasDelIndexOnly.disabled = !proj.indexed;
          this.modalAtlasDelete.showModal();
        });
        actions.appendChild(btnDel);
      }

      card.appendChild(actions);
      this.projectGrid.appendChild(card);
    }
  }

  private bindEvents(): void {
    this.btnIndexStatus.addEventListener('click', () => {
      void this.openProjectsModal();
    });
    this.btnCloseProjects.addEventListener('click', () => this.modalProjects.close());

    this.btnCancelScan.addEventListener('click', async () => {
      if (!this.activeJob) return;
      try {
        const res = await this.bridge.callTool<{ job: ScanJob }>('app_cancel_scan_job', {
          jobId: this.activeJob.id,
        });
        this.activeJob = res.job;
        this.renderScanProgress();
        this.updateIndexStatusPill();
        this.callbacks.showToast('已取消扫描任务', 'info');
      } catch (err) {
        this.callbacks.showToast(err instanceof Error ? err.message : String(err), 'error');
      }
    });

    this.btnViewVertical.addEventListener('click', () => this.setCodeDisplayView('vertical'));
    this.btnViewHorizontal.addEventListener('click', () => this.setCodeDisplayView('horizontal'));
    this.btnViewStack.addEventListener('click', () => this.setCodeDisplayView('stack'));

    this.btnBizFit.addEventListener('click', () => this.bizMindMap.fitView());
    this.btnBizDeepenNext.addEventListener('click', () => void this.dispatchDeepenNextBatch());
    this.btnBizSyncStale.addEventListener('click', () => {
      const staleFlows = this.businessFlows.filter((f) => f.stale);
      if (staleFlows.length > 0) {
        void this.dispatchIncrementalSync(staleFlows);
      }
    });
    // 同步视图层级下拉面板展开状态，并在不支持 CSS Anchor Positioning 的环境中按视口边界定位
    this.bizLevelPopover.addEventListener('toggle', (ev) => {
      const isOpen = (ev as ToggleEvent).newState === 'open';
      this.btnBizExpandLevel.setAttribute('aria-expanded', String(isOpen));
      if (!isOpen || CSS.supports('position-area: block-end')) return;

      const btnRect = this.btnBizExpandLevel.getBoundingClientRect();
      const popRect = this.bizLevelPopover.getBoundingClientRect();
      const left = Math.max(8, Math.min(btnRect.left, window.innerWidth - popRect.width - 8));
      let top = btnRect.bottom + 6;
      if (top + popRect.height > window.innerHeight - 8 && btnRect.top - popRect.height - 6 >= 8) {
        top = btnRect.top - popRect.height - 6;
      } else {
        top = Math.max(8, Math.min(top, window.innerHeight - popRect.height - 8));
      }
      this.bizLevelPopover.style.left = `${left}px`;
      this.bizLevelPopover.style.top = `${top}px`;
    });

    // 绑定视图层级下拉面板各档位点击切换
    for (const btn of this.bizLevelOptionButtons) {
      btn.addEventListener('click', () => {
        const level = btn.dataset.bizLevel as BizExpandLevel | undefined;
        if (level) {
          this.applyBizExpandLevel(level);
        }
      });
    }

    // 切换符号图的「多步执行流」与「上下游影响」展示范围
    const switchSymbolScope = (mode: SymbolGraphViewMode) => {
      if (this.symbolGraphViewMode === mode) return;
      this.symbolGraphViewMode = mode;
      this.btnSymbolTrace.setAttribute('aria-pressed', String(mode === 'trace'));
      this.btnSymbolNeighbors.setAttribute('aria-pressed', String(mode === 'neighborhood'));
      if (this.graphSelection?.kind === 'symbol') {
        void this.loadCodeGraph(this.graphSelection);
      }
    };
    this.btnSymbolTrace.addEventListener('click', () => switchSymbolScope('trace'));
    this.btnSymbolNeighbors.addEventListener('click', () => switchSymbolScope('neighborhood'));

    this.modeButtons.forEach((btn) => {
      btn.addEventListener('click', () => {
        this.currentMode = (btn.dataset.mode as CodeBrowseMode) || 'files';
        this.syncModeButtons();
        if (this.currentMode === 'files') {
          const q = this.codeSearchInput.value.trim();
          if (q) {
            void this.searchProjectFiles(q);
          } else {
            void this.ensureFileDirLoaded('');
          }
        }
        this.renderCodeList();
        if (
          this.currentMode === 'routes' &&
          this.catalog?.routes.length &&
          this.currentCodeGraph?.sourceKind !== 'route'
        ) {
          void this.openRouteGraph(this.catalog.routes[0].route);
        }
      });
    });

    this.chkHideVendor.addEventListener('change', () => this.renderCodeList());

    this.codeSearchInput.addEventListener('input', () => {
      if (this.currentMode === 'routes') {
        this.renderCodeList();
        return;
      }
      window.clearTimeout(this.searchTimer);
      const targetMode = this.currentMode;
      this.searchTimer = window.setTimeout(async () => {
        const q = this.codeSearchInput.value.trim();
        if (targetMode === 'files') {
          await this.searchProjectFiles(q);
          return;
        }
        if (!this.activeRepoPath || !q) {
          this.symbolSearchHits = [];
          this.renderCodeList();
          return;
        }
        try {
          const res = await this.bridge.callTool<{ hits: SymbolHit[] }>('app_search_symbols', {
            repoPath: this.activeRepoPath,
            query: q,
            includeTests: this.chkIncludeTests.checked,
          });
          this.symbolSearchHits = res.hits;
          this.renderCodeList();
        } catch {
          this.symbolSearchHits = [];
          this.renderCodeList();
        }
      }, 240);
    });

    this.chkIncludeTests.addEventListener('change', () => {
      // 切换「含测试」时清掉单文件符号缓存并刷新当前展开中的文件条目
      this.fileSymbolsCache.clear();
      this.fileSymbolsLoading.clear();
      if (this.currentMode === 'files') {
        for (const filePath of this.expandedFiles) {
          void this.ensureFileSymbolsLoaded(filePath);
        }
        this.renderCodeList();
      }
      if (this.graphSelection && this.graphSelection.kind !== 'route') {
        void this.loadCodeGraph(this.graphSelection);
      }
    });

    this.btnCodeZoomIn.addEventListener('click', () => this.codeCanvas.zoomBy(1.2));
    this.btnCodeZoomOut.addEventListener('click', () => this.codeCanvas.zoomBy(0.82));
    this.btnCodeFit.addEventListener('click', () => this.codeCanvas.fitView());

    // 路线图节点 -> 直接跳回 Dev Atlas 编辑器并精准定位行号
    this.btnOpenInEditor.addEventListener('click', () => {
      if (!this.selectedCodeNode?.filePath) return;
      void this.callbacks.onOpenFileInEditor(
        this.selectedCodeNode.filePath,
        this.selectedCodeNode.startLine,
      );
    });

    this.btnPivotSymbol.addEventListener('click', () => {
      if (!this.selectedCodeNode) return;
      void this.openSymbolGraph({
        uid: this.selectedCodeNode.symbolUid,
        name: this.selectedCodeNode.label,
        filePath: this.selectedCodeNode.filePath,
      });
    });

    // 统一将工具栏“附带当前代码路线”接入顶部 ReferenceList，支持多条叠加与移除
    this.btnAttachCodeRoute.addEventListener('click', () => {
      if (!this.currentCodeGraph) return;
      const stepsText = this.currentCodeGraph.nodes
        .map(
          (n, idx) =>
            `${idx + 1}. ${n.label} (${n.kind || n.role})${n.filePath ? ` - ${n.filePath}${n.startLine ? `:${n.startLine}` : ''}` : ''}`,
        )
        .join('\n');
      const context = `[Dev Atlas 代码路线参考]\n项目：${this.activeRepoPath}\n入口：${this.currentCodeGraph.sourceKind}:${this.currentCodeGraph.sourceRef}\n标题：${this.currentCodeGraph.title}\n\n调用节点：\n${stepsText}`;
      this.callbacks.onAttachReference({
        label: `代码路线: ${this.currentCodeGraph.title}`,
        text: `${this.currentCodeGraph.sourceKind}:${this.currentCodeGraph.sourceRef}`,
        context,
      });
    });

    this.btnDeriveBusiness.addEventListener('click', async () => {
      if (!this.currentCodeGraph || !this.activeRepoPath) {
        this.callbacks.showToast('请先在左侧选择一条代码路线或接口路由', 'error');
        return;
      }
      const groupHint = this.activeGroup
        ? `（多文件夹组合「${this.activeGroup.name}」，成员：${this.activeGroup.folders.map((f) => `${f.alias}=${f.path}`).join('，')}）`
        : '';
      const prompt = [
        `请用 Dev Atlas 为项目 \`${this.activeRepoPath}\`${groupHint} 反推并保存一条业务动作卡片：`,
        `1. 调用 \`atlas_inspect_route\` 读取 \`repoPath: "${this.activeRepoPath}"\`、\`sourceKind: "${this.currentCodeGraph.sourceKind}"\`、\`target: "${this.currentCodeGraph.sourceRef}"\` 的完整调用链与源码片段；`,
        '2. 追通前后端两端实现与核心计算：后端必须通过 `dataSources` 写清查哪张表/字典、关键字段与筛选口径，前端必须通过 `inputs`/`outputs`/`formula`/`uiEffect` 写清用什么字段计算得出页面或 Canvas 展示（严禁写渲染框架 API 废话），禁止“请求业务接口”等空壳步骤名；',
        '3. 调用 `atlas_save_business_flow` 保存（传入同一 `repoPath`，`codeRefs.filePath` 保留成员前缀），务必填清 `domainPath`、`actor`、`triggerKind`、`entryLabel`、`lane`、每步真实的 `codeRefs`，以及 `confidence`（`verified`/`inferred`/`unconfirmed`）与 `evidenceNote`（严禁脑补，前后端字段差异或缺失校验标 `unconfirmed`）。',
      ].join('\n');

      if (this.bridge.canSendMessage()) {
        const sent = await this.bridge.sendMessage(prompt);
        if (sent) {
          this.enterFeatureLiveWatchBurst();
          this.callbacks.showToast('已发送功能路线反推指令，生成后在「功能路线」查看', 'success');
          return;
        }
      }

      this.enterFeatureLiveWatchBurst();
      this.modalExportTitle.textContent = '当前为独立全屏视图：复制下方指令发给对话即可反推';
      this.modalExportText.value = prompt;
      this.modalExport.showModal();
    });

    const triggerAiDiscover = async () => {
      if (!this.activeRepoPath) {
        this.callbacks.showToast('请先选择或打开一个项目', 'error');
        return;
      }
      const groupHint = this.activeGroup
        ? `（多文件夹组合「${this.activeGroup.name}」，成员：${this.activeGroup.folders.map((f) => `${f.alias} -> ${f.path}`).join('；')}）`
        : '';
      // 派发「总—分—总」100% 全自动业务梳理指令：全仓骨架 -> 干净模块子代理聚类读源码批量落盘 -> 跨模块缝合终审
      const prompt = [
        `请用 Dev Atlas 为项目 \`${this.activeRepoPath}\`${groupHint} 执行「总—分—总」100% 全自动业务逻辑树梳理（必须全量挖通至 \`outline === 0\`，严禁只挖 1~2 个模块停手或靠摘要臆测）：`,
        '',
        '【阶段 1（总）：全局测绘 + 100% 骨架落盘 + 全局共识卡】',
        `1. 先调用 \`atlas_project_overview(repoPath="${this.activeRepoPath}", includeRouteDetails=false)\` 获取未截断的 \`moduleBuckets\`、\`frontendPages\` 与 \`inventoryStats\`，结合前端路由/菜单与公共约定文件，调用 \`atlas_save_project_overview\` 保存项目定位、角色与模块分工；`,
        '2. 规划统一稳定的 `domainPath`，分批调用 `atlas_save_business_outlines`（每批 20~40 条）将全仓接口、纯前端交互页面与 `backgroundEntries` 100% 登记为 `outline` 骨架，并复核覆盖率确保不漏业务模块；',
        '3. 提炼不超过 300 字的「全局共识卡」（统一术语词表、核心实体/表命名、全局鉴权与网关前缀、已知跨模块事件线索），供各模块深挖共用；',
        '',
        '【阶段 2（分）：干净上下文按模块自动深挖（并发上限 3，遇限流或单线程降级串行）】',
        `4. 调用 \`atlas_get_module_workpack(repoPath="${this.activeRepoPath}")\` 获取待挖域队列 \`pendingDomains\`；支持子代理编排的宿主每批最多并发 3 个干净上下文模块子代理（遇限流或单线程宿主自动降级为无状态逐模块串行循环）；`,
        '5. 每个模块通过 `atlas_get_module_workpack` 取得待挖 `flows` 与 `clusteredFiles`，优先按 `clusteredFiles` 聚类一次通读共享源码并结合 `atlas_inspect_route` 实锤每一步的 `dataSources`、`inputs`、`outputs`、`formula`、`rules`、`uiEffect`、`codeRefs` 与 `confidence`，携带原 `id` 批量调用 `atlas_save_business_flows` 升级落盘，仅向主控回传 3 行精炼战报（完成数、跨模块边、`unconfirmed` 缺口）；',
        '',
        '【阶段 3（总）：跨模块缝合与 100% 终审验收】',
        `6. 调用 \`atlas_list_business_flows(repoPath="${this.activeRepoPath}", compact=true)\` 核验 \`stats.outline === 0\`（有残余则补跑），结合各模块跨模块边与缺口清单完成去重缝合；`,
        `7. 最后调用 \`open_dev_atlas(rootPath="${this.activeRepoPath}", tab="feature")\` 展示，并输出完整【模块覆盖对账表】（\`outline\` 全部清零）与【跨模块联动及待确认风险汇总】。`,
      ].join('\n');

      await this.sendAiPromptOrCopy(
        prompt,
        '已派发 AI 全仓 100% 全自动业务梳理任务',
        '复制下方指令发给对话即可 100% 自动梳理全仓业务思维导图',
      );
    };

    this.btnAiDiscoverProject.addEventListener('click', () => void triggerAiDiscover());
    this.btnEmptyAiDiscover.addEventListener('click', () => void triggerAiDiscover());

    this.btnOverviewCancel.addEventListener('click', () => this.modalProjectOverview.close());

    this.projectOverviewForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (!this.activeRepoPath) return;
      const actors = this.ovActors.value
        .split(/[,，、]/)
        .map((s) => s.trim())
        .filter(Boolean);
      const modules: ProjectModuleNote[] = this.ovModules.value
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
          const [modPath = '', roleRaw = 'other', techStack = '', summary = ''] = line
            .split('|')
            .map((p) => p.trim());
          const role = (['frontend', 'backend', 'shared', 'other'].includes(roleRaw)
            ? roleRaw
            : 'other') as ProjectModuleNote['role'];
          return {
            name: modPath.split('/').pop() || modPath || '模块',
            path: modPath || '.',
            role,
            ...(techStack ? { techStack } : {}),
            summary: summary || '模块职责待补充',
          };
        });

      try {
        const res = await this.bridge.callTool<{ overview: ProjectBusinessOverview }>(
          'app_save_project_overview',
          {
            repoPath: this.activeRepoPath,
            summary: this.ovSummary.value.trim(),
            problemSolved: this.ovProblem.value.trim(),
            actors,
            modules,
          },
        );
        this.projectOverview = res.overview;
        this.modalProjectOverview.close();
        this.rebuildAndRenderMindMap({ preserveViewport: true });
        this.callbacks.showToast('项目业务概览已保存', 'success');
      } catch (err) {
        this.callbacks.showToast(err instanceof Error ? err.message : String(err), 'error');
      }
    });

    // 极简步骤编辑表单（仅在点击阅读卡右上角「编辑」时出现）
    this.btnCancelStepEdit.addEventListener('click', () => {
      this.isEditingBizStep = false;
      this.renderBusinessReadPane();
    });

    this.bizStepForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const node = this.findNodeInMindMap(this.currentMindMapRoot, this.selectedBizNodeId);
      if (node?.kind !== 'step' || !node.flow || !node.step) return;
      const flow = node.flow;
      const targetStepId = node.step.id;

      const nextRules = this.editStepRules.value
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      const updatedSteps: BusinessFlowStep[] = flow.steps.map((s) =>
        s.id === targetStepId
          ? {
              ...s,
              title: this.editStepTitle.value.trim() || s.title,
              lane: this.editStepLane.value.trim() || undefined,
              summary: this.editStepSummary.value.trim() || s.summary,
              formula: this.editStepFormula.value.trim() || undefined,
              rules: nextRules.length > 0 ? nextRules : undefined,
              uiEffect: this.editStepUiEffect.value.trim() || undefined,
              condition: this.editStepCondition.value.trim() || undefined,
              isErrorPath: this.editStepError.checked,
            }
          : s,
      );

      try {
        const res = await this.bridge.callTool<{ flow: BusinessFlow }>(
          'app_save_business_flow',
          this.buildSaveFlowPayload(flow, { steps: updatedSteps }),
        );
        this.commitBusinessFlows(this.businessFlows.map((f) => (f.id === res.flow.id ? res.flow : f)));
        this.isEditingBizStep = false;
        this.rebuildAndRenderMindMap({ preserveViewport: true });
        this.callbacks.showToast('步骤说明已保存', 'success');
      } catch (err) {
        this.callbacks.showToast(err instanceof Error ? err.message : String(err), 'error');
      }
    });

    this.btnAddStepAfter.addEventListener('click', async () => {
      const node = this.findNodeInMindMap(this.currentMindMapRoot, this.selectedBizNodeId);
      if (node?.kind !== 'step' || !node.flow || !node.step) return;
      const flow = node.flow;
      const stepIdx = flow.steps.findIndex((s) => s.id === node.step!.id);
      const insertAt = stepIdx >= 0 ? stepIdx + 1 : flow.steps.length;
      const newId = `step-${Date.now().toString(36)}`;
      const newStep: BusinessFlowStep = {
        id: newId,
        title: '新增业务步骤',
        summary: '补充这一步要做的业务处理',
        codeRefs: [],
      };
      const nextSteps = [...flow.steps];
      nextSteps.splice(insertAt, 0, newStep);

      const prevId = insertAt > 0 ? nextSteps[insertAt - 1].id : '';
      const nextId = insertAt + 1 < nextSteps.length ? nextSteps[insertAt + 1].id : '';
      const nextEdges = flow.edges.filter((e) => !(e.from === prevId && e.to === nextId));
      if (prevId) nextEdges.push({ from: prevId, to: newId, kind: 'normal' });
      if (nextId) nextEdges.push({ from: newId, to: nextId, kind: 'normal' });

      try {
        const res = await this.bridge.callTool<{ flow: BusinessFlow }>(
          'app_save_business_flow',
          this.buildSaveFlowPayload(flow, { steps: nextSteps, edges: nextEdges }),
        );
        this.commitBusinessFlows(this.businessFlows.map((f) => (f.id === res.flow.id ? res.flow : f)));
        this.expandedBizNodes.add(`flow:${res.flow.id}`);
        this.selectedBizNodeId = `step:${res.flow.id}:${newId}`;
        this.isEditingBizStep = true;
        this.rebuildAndRenderMindMap({
          preserveViewport: true,
          focusNodeId: this.selectedBizNodeId,
        });
      } catch (err) {
        this.callbacks.showToast(err instanceof Error ? err.message : String(err), 'error');
      }
    });

    const openNewFlowModal = () => {
      if (!this.activeRepoPath) {
        this.callbacks.showToast('请先选择或打开一个项目', 'error');
        return;
      }
      this.editingFlowMetaId = null;
      this.modalNewFlowTitle.textContent = '新建业务功能';
      this.btnNewFlowSubmit.textContent = '创建业务';
      this.newFlowTitle.value = '';
      this.newFlowDomain.value = '';
      this.newFlowEntry.value = '';
      this.newFlowDesc.value = '';
      this.modalNewFlow.showModal();
    };

    this.btnNewBusinessFlow.addEventListener('click', openNewFlowModal);
    this.btnEmptyNewFlow.addEventListener('click', openNewFlowModal);

    this.btnNewFlowCancel.addEventListener('click', () => this.modalNewFlow.close());

    this.newFlowForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (!this.activeRepoPath) return;
      const domainPath = this.newFlowDomain.value
        .split(/[/\\>]/)
        .map((s) => s.trim())
        .filter(Boolean);
      const entryLabel = this.newFlowEntry.value.trim();
      const title = this.newFlowTitle.value.trim();
      const description = this.newFlowDesc.value.trim() || title;

      try {
        if (this.editingFlowMetaId) {
          const existing = this.businessFlows.find((f) => f.id === this.editingFlowMetaId);
          if (!existing) return;
          const res = await this.bridge.callTool<{ flow: BusinessFlow }>(
            'app_save_business_flow',
            this.buildSaveFlowPayload(existing, {
              title,
              description,
              domainPath,
              entryLabel,
            }),
          );
          this.modalNewFlow.close();
          this.commitBusinessFlows(this.businessFlows.map((f) => (f.id === res.flow.id ? res.flow : f)));
          this.ensureDomainExpanded(res.flow.domainPath || []);
          this.selectedBizNodeId = `flow:${res.flow.id}`;
          this.rebuildAndRenderMindMap({
            preserveViewport: true,
            focusNodeId: this.selectedBizNodeId,
          });
          this.callbacks.showToast('业务信息已更新', 'success');
        } else {
          const res = await this.bridge.callTool<{ flow: BusinessFlow }>('app_save_business_flow', {
            repoPath: this.activeRepoPath,
            title,
            description,
            ...(domainPath.length > 0 ? { domainPath } : {}),
            ...(entryLabel ? { entryLabel } : {}),
            sourceKind: 'manual',
            sourceRef: 'manual',
            steps: [
              {
                id: 'step-1',
                title: '业务入口触发',
                summary: '在此描述流程起点，并可随时追加后续步骤',
                codeRefs: [],
              },
            ],
          });
          this.modalNewFlow.close();
          this.commitBusinessFlows([res.flow, ...this.businessFlows]);
          this.ensureDomainExpanded(res.flow.domainPath || []);
          const flowNodeId = `flow:${res.flow.id}`;
          this.expandedBizNodes.add(flowNodeId);
          this.selectedBizNodeId = flowNodeId;
          this.rebuildAndRenderMindMap({ preserveViewport: false, focusNodeId: flowNodeId });
          await this.refreshProjects();
          this.callbacks.showToast('已创建业务功能', 'success');
        }
      } catch (err) {
        this.callbacks.showToast(err instanceof Error ? err.message : String(err), 'error');
      }
    });

    this.btnExportBizTree.addEventListener('click', async () => {
      if (!this.activeRepoPath) {
        this.callbacks.showToast('请先选择或打开一个项目', 'error');
        return;
      }
      try {
        const res = await this.bridge.callTool<{ markdown: string; repoName: string }>(
          'app_export_business_tree_md',
          { repoPath: this.activeRepoPath },
        );
        this.modalExportTitle.textContent = `导出项目业务逻辑树手册 · ${res.repoName}`;
        this.modalExportText.value = res.markdown;
        this.modalExport.showModal();
      } catch (err) {
        this.callbacks.showToast(err instanceof Error ? err.message : String(err), 'error');
      }
    });

    this.bizSearchInput.addEventListener('input', () => {
      this.rebuildAndRenderMindMap({ preserveViewport: false });
    });

    // 索引管家弹窗表单、组合多文件夹弹窗与两档删除
    this.btnNewWorkspaceGroup.addEventListener('click', () => {
      this.modalProjects.close();
      this.openWorkspaceGroupModal();
    });

    this.btnGroupClose.addEventListener('click', () => this.modalWorkspaceGroup.close());
    this.btnGroupCancel.addEventListener('click', () => this.modalWorkspaceGroup.close());

    this.groupNameInput.addEventListener('input', () => {
      this.groupNameManuallyEdited = this.groupNameInput.value.trim().length > 0;
    });

    this.btnPickNativeFolders.addEventListener('click', async () => {
      this.btnPickNativeFolders.disabled = true;
      try {
        const res = await this.bridge.callTool<PickFoldersResult>('app_pick_folders');
        if (!res.supported && res.message) {
          this.callbacks.showToast(res.message, 'info');
          return;
        }
        if (res.paths && res.paths.length > 0) {
          this.addDraftGroupPaths(res.paths);
        }
      } catch (err) {
        this.callbacks.showToast(err instanceof Error ? err.message : String(err), 'error');
      } finally {
        this.btnPickNativeFolders.disabled = false;
      }
    });

    const addTypedFolder = () => {
      const val = this.groupFolderPathInput.value.trim();
      if (!val) return;
      this.addDraftGroupPaths([val]);
      this.groupFolderPathInput.value = '';
    };
    this.btnAddGroupFolder.addEventListener('click', addTypedFolder);
    this.groupFolderPathInput.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && !ev.isComposing) {
        ev.preventDefault();
        addTypedFolder();
      }
    });

    this.btnDeleteGroup.addEventListener('click', async () => {
      if (!this.editingGroupId) return;
      const targetId = this.editingGroupId;
      try {
        const res = await this.bridge.callTool<{
          workspaceGroups: WorkspaceGroup[];
          lastRoot: string;
        }>('app_delete_workspace_group', { groupId: targetId, deleteFlows: false });
        this.modalWorkspaceGroup.close();
        this.workspaceGroups = res.workspaceGroups;
        const switchTo =
          this.activeRepoPath === `group:${targetId}` ? (res.lastRoot || '') : undefined;
        this.callbacks.onGroupsUpdated(res.workspaceGroups, switchTo);
        await this.refreshProjects();
        this.callbacks.showToast('已解散该组合项目（各成员代码索引保留）', 'info');
      } catch (err) {
        this.callbacks.showToast(err instanceof Error ? err.message : String(err), 'error');
      }
    });

    this.workspaceGroupForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const name = this.groupNameInput.value.trim();
      if (!name) {
        this.callbacks.showToast('请填写组合项目名称', 'error');
        return;
      }
      if (this.draftGroupFolders.length === 0) {
        this.callbacks.showToast('请至少添加一个文件夹', 'error');
        return;
      }
      try {
        const res = await this.bridge.callTool<{
          group: WorkspaceGroup;
          workspaceGroups: WorkspaceGroup[];
        }>('app_save_workspace_group', {
          ...(this.editingGroupId ? { id: this.editingGroupId } : {}),
          name,
          folders: this.draftGroupFolders,
        });
        this.modalWorkspaceGroup.close();
        this.workspaceGroups = res.workspaceGroups;
        const groupRef = `group:${res.group.id}`;
        this.callbacks.onGroupsUpdated(res.workspaceGroups, groupRef);
        await this.refreshProjects();
        this.callbacks.showToast(`已保存组合项目「${res.group.name}」`, 'success');

        if (this.chkGroupAutoScan.checked) {
          const groupProj = this.projects.find((p) => p.repoPath === groupRef);
          if (!groupProj || (groupProj.indexedMemberCount ?? 0) < (groupProj.memberCount ?? 0)) {
            void this.startScan(groupRef, false);
          }
        }
      } catch (err) {
        this.callbacks.showToast(err instanceof Error ? err.message : String(err), 'error');
      }
    });

    this.scanCustomForm.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const target = this.customRepoInput.value.trim();
      if (!target) return;
      void this.startScan(target, false);
    });

    this.btnRefreshProjects.addEventListener('click', () => {
      void this.refreshProjects();
    });

    this.btnPruneMissing.addEventListener('click', async () => {
      try {
        const res = await this.bridge.callTool<{ removedPaths: string[]; projects: ProjectInfo[] }>(
          'app_prune_missing_projects',
        );
        this.projects = res.projects;
        this.renderProjectsGrid();
        this.callbacks.onProjectsUpdated(this.projects);
        this.callbacks.showToast(
          res.removedPaths.length > 0
            ? `已清理 ${res.removedPaths.length} 个失效项目记录`
            : '没有发现路径失效的僵尸项目',
          'info',
        );
      } catch (err) {
        this.callbacks.showToast(err instanceof Error ? err.message : String(err), 'error');
      }
    });

    this.btnAtlasDelCancel.addEventListener('click', () => {
      this.pendingDeleteProject = null;
      this.modalAtlasDelete.close();
    });

    const confirmDelete = async (mode: DeleteProjectMode) => {
      if (!this.pendingDeleteProject) return;
      const target = this.pendingDeleteProject;
      this.pendingDeleteProject = null;
      this.modalAtlasDelete.close();
      try {
        const res = await this.bridge.callTool<{ projects: ProjectInfo[] }>('app_delete_project', {
          repoPath: target.repoPath,
          mode,
        });
        this.projects = res.projects;
        if (this.activeRepoPath.replace(/\/+$/, '') === target.repoPath.replace(/\/+$/, '')) {
          this.catalog = null;
          this.fileSymbolsCache.clear();
          this.rebuildCatalogFileIndex();
          this.fileSymbolsLoading.clear();
          this.resetGraphSelection();
          this.symbolScopeToggle.hidden = true;
          this.codeCanvas.render(null);
          this.stackView.render(null);
          this.renderCodeList();
          this.renderUnindexedGuide();
          if (mode === 'all') {
            this.businessJourneys = [];
            this.commitBusinessFlows([]);
            this.projectOverview = null;
            this.expandedBizNodes.clear();
            this.bizExpandedInitialized = false;
            this.selectedBizNodeId = 'root';
            this.isEditingBizStep = false;
            this.rebuildAndRenderMindMap({ preserveViewport: false });
          }
        }
        this.updateIndexStatusPill();
        this.renderProjectsGrid();
        this.callbacks.onProjectsUpdated(this.projects);
        this.callbacks.showToast(
          mode === 'index_only'
            ? `已清理 ${target.name} 的代码索引（功能与业务路线已保留）`
            : `已彻底删除 ${target.name} 的索引与功能/业务路线`,
          'success',
        );
      } catch (err) {
        this.callbacks.showToast(err instanceof Error ? err.message : String(err), 'error');
      }
    };

    this.btnAtlasDelIndexOnly.addEventListener('click', () => void confirmDelete('index_only'));
    this.btnAtlasDelAll.addEventListener('click', () => void confirmDelete('all'));

    this.btnExportCopy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(this.modalExportText.value);
        this.callbacks.showToast('已复制到剪贴板', 'success');
      } catch {
        this.modalExportText.select();
        document.execCommand('copy');
        this.callbacks.showToast('已复制', 'success');
      }
    });
    this.btnExportClose.addEventListener('click', () => this.modalExport.close());

    // 绑定左侧业务大纲树节点的右键菜单触发（支持已折叠的业务域或流程节点）
    this.bizOutlineList.addEventListener('contextmenu', (ev) => {
      const row = (ev.target as HTMLElement | null)?.closest<HTMLElement>('[data-node-id]');
      const nodeId = row?.dataset.nodeId;
      if (!nodeId) return;
      ev.preventDefault();
      ev.stopPropagation();

      this.selectedBizNodeId = nodeId;
      this.isEditingBizStep = false;
      this.renderBusinessOutlineOnly();
      this.renderBusinessReadPane();
      this.bizMindMap.selectNode(nodeId, false);

      const target = this.resolveBizOutlineTarget(nodeId);
      if (target) {
        this.openContextMenu(target, ev);
      }
    });

    // 绑定节点右键菜单内各项按钮操作与视图外关闭逻辑
    this.atlasContextMenu.addEventListener('contextmenu', (ev) => ev.preventDefault());
    this.atlasContextMenu.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const btn = (ev.target as HTMLElement | null)?.closest<HTMLButtonElement>('button');
      if (!btn || !this.activeContextTarget) return;

      const angle = btn.dataset.researchAngle as ResearchAngle | undefined;
      const action = btn.dataset.action;
      const target = this.activeContextTarget;
      this.hideContextMenu();

      if (angle && angle in RESEARCH_ANGLES) {
        void this.dispatchResearch(target, angle);
        return;
      }
      if (action === 'deepen-business') {
        void this.dispatchDeepenTarget(target);
        return;
      }
      if (action === 'research-default') {
        void this.dispatchResearch(target, 'deep');
        return;
      }
      if (action === 'attach') {
        this.callbacks.onAttachReference(this.buildTargetContext(target));
        return;
      }
      if (action === 'copy') {
        void this.copyTextToClipboard(this.buildTargetContext(target).context, '已复制节点上下文');
        return;
      }
      if (action === 'open-source') {
        const loc = this.getTargetSourceLocation(target);
        if (loc) {
          void this.callbacks.onOpenFileInEditor(loc.filePath, loc.line);
        }
      }
    });

    document.addEventListener('pointerdown', (ev) => {
      if (this.atlasContextMenu.hidden) return;
      if (ev.target instanceof Node && this.atlasContextMenu.contains(ev.target)) return;
      this.hideContextMenu();
    });
    document.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape' && !this.atlasContextMenu.hidden) {
        this.hideContextMenu();
      }
    });
    document.addEventListener('wheel', () => this.hideContextMenu(), { passive: true });
    window.addEventListener('resize', () => this.hideContextMenu());
  }

  /** 收起节点右键上下文菜单并清空暂存目标 */
  hideContextMenu(): void {
    this.atlasContextMenu.hidden = true;
    this.atlasCtxResearchWrap.classList.remove('flip-left', 'flip-up');
    this.activeContextTarget = null;
  }

  /** 解析业务大纲节点 ID，兼容导图已折叠的业务域与流程节点 */
  private resolveBizOutlineTarget(nodeId: string): AtlasContextTarget | null {
    const visibleNode = this.findNodeInMindMap(this.currentMindMapRoot, nodeId);
    if (visibleNode) {
      return { source: 'biz-outline', node: visibleNode };
    }
    if (nodeId === 'root') {
      return { source: 'biz-outline-root' };
    }
    if (nodeId.startsWith('domain:')) {
      return { source: 'biz-outline-domain', domainPath: nodeId.slice('domain:'.length) };
    }
    if (nodeId.startsWith('flow:')) {
      const flowId = nodeId.slice('flow:'.length);
      const flow = this.businessFlows.find((item) => item.id === flowId);
      if (flow) {
        return { source: 'biz-outline-flow', flow };
      }
    }
    return null;
  }

  /** 在鼠标坐标处弹出节点右键菜单，并按视口边界自动防遮挡及翻转子菜单 */
  private openContextMenu(target: AtlasContextTarget, ev: MouseEvent): void {
    this.activeContextTarget = target;
    this.atlasCtxTitle.textContent = this.formatContextTitle(target);

    this.configureDeepenMenuItem(target);

    const sourceLoc = this.getTargetSourceLocation(target);
    this.atlasCtxSepExtra.hidden = !sourceLoc;
    this.atlasCtxOpenSource.hidden = !sourceLoc;

    this.atlasCtxResearchWrap.classList.remove('flip-left', 'flip-up');
    this.atlasContextMenu.hidden = false;

    const rect = this.atlasContextMenu.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const left = Math.max(8, Math.min(ev.clientX, vw - rect.width - 8));
    const top = Math.max(8, Math.min(ev.clientY, vh - rect.height - 8));
    this.atlasContextMenu.style.left = `${left}px`;
    this.atlasContextMenu.style.top = `${top}px`;

    // 靠近右缘或下缘时向左/向上翻转二级研究菜单，避免被右侧详情面板或视口裁切
    if (left + rect.width + 190 > vw) {
      this.atlasCtxResearchWrap.classList.add('flip-left');
    }
    if (top + rect.height + 160 > vh) {
      this.atlasCtxResearchWrap.classList.add('flip-up');
    }
  }

  /** 生成菜单顶部简短标题 */
  private formatContextTitle(target: AtlasContextTarget): string {
    switch (target.source) {
      case 'code-graph':
      case 'code-stack':
        return `代码节点 · ${target.node.label}`;
      case 'biz-outline-root':
        return '项目全貌 · 根节点';
      case 'biz-outline-domain':
        return `业务域 · ${target.domainPath}`;
      case 'biz-outline-flow':
        return `业务流程 · ${target.flow.title}`;
      case 'biz-mindmap':
      case 'biz-outline': {
        const prefix =
          target.node.kind === 'step'
            ? `步骤 ${(target.node.stepIndex ?? 0) + 1}`
            : target.node.kind === 'flow'
              ? '业务流程'
              : target.node.kind === 'domain'
                ? '业务域'
                : '项目全貌';
        return `${prefix} · ${target.node.title}`;
      }
    }
  }

  /** 提取节点直接关联的源码文件定位（用于快速跳转） */
  private getTargetSourceLocation(
    target: AtlasContextTarget,
  ): { filePath: string; line?: number } | null {
    if (target.source === 'code-graph' || target.source === 'code-stack') {
      return target.node.filePath
        ? { filePath: target.node.filePath, line: target.node.startLine }
        : null;
    }
    if (target.source === 'biz-outline-flow') {
      const ref =
        target.flow.steps.find((s) => s.codeRefs?.[0]?.filePath)?.codeRefs?.[0] ??
        target.flow.entryRefs?.[0];
      return ref ? { filePath: ref.filePath, line: ref.line } : null;
    }
    if (target.source === 'biz-mindmap' || target.source === 'biz-outline') {
      const stepRef = target.node.step?.codeRefs?.[0];
      if (stepRef) return { filePath: stepRef.filePath, line: stepRef.line };
      const flowRef =
        target.node.flow?.steps.find((s) => s.codeRefs?.[0]?.filePath)?.codeRefs?.[0] ??
        target.node.flow?.entryRefs?.[0];
      if (flowRef) return { filePath: flowRef.filePath, line: flowRef.line };
    }
    return null;
  }

  /** 根据右键目标动态决定是否展示「AI 补全/断点续挖」菜单项 */
  private configureDeepenMenuItem(target: AtlasContextTarget): void {
    let label = '';
    if (target.source === 'biz-outline-root') {
      const { outline } = computeFlowProgress(this.businessFlows);
      label = outline > 0 ? `🔁 断点续挖全仓 (${outline})` : '⛏️ AI 全仓补漏复查';
    } else if (target.source === 'biz-outline-domain') {
      const segs = target.domainPath.split('/').map((s) => s.trim()).filter(Boolean);
      const { outline } = computeFlowProgress(this.flowsUnderDomain(segs));
      label = outline > 0 ? `🔁 AI 续挖/补全本模块 (${outline})` : '⛏️ AI 补全/复查本模块';
    } else if (target.source === 'biz-outline-flow') {
      if (isFlowOutline(target.flow)) {
        label = '⛏️ AI 深挖此功能源码';
      }
    } else if (target.source === 'biz-mindmap' || target.source === 'biz-outline') {
      if (target.node.kind === 'root') {
        const { outline } = computeFlowProgress(this.businessFlows);
        label = outline > 0 ? `🔁 断点续挖全仓 (${outline})` : '⛏️ AI 全仓补漏复查';
      } else if (target.node.kind === 'domain') {
        const segs = target.node.domainPath || [target.node.title];
        const { outline } = computeFlowProgress(this.flowsUnderDomain(segs));
        label = outline > 0 ? `🔁 AI 续挖/补全本模块 (${outline})` : '⛏️ AI 补全/复查本模块';
      } else if (target.node.kind === 'flow' && target.node.flow && isFlowOutline(target.node.flow)) {
        label = '⛏️ AI 深挖此功能源码';
      }
    }

    this.atlasCtxDeepen.hidden = !label;
    this.atlasCtxSepDeepen.hidden = !label;
    if (label) {
      this.atlasCtxDeepen.textContent = label;
    }
  }

  /** 统一派发 AI 指令，并在不支持直接发消息的独立视图中自动弹窗复制兜底 */
  private async sendAiPromptOrCopy(
    prompt: string,
    toastMsg: string,
    fallbackModalTitle: string,
  ): Promise<void> {
    this.enterFeatureLiveWatchBurst();
    if (this.bridge.canSendMessage()) {
      try {
        const sent = await this.bridge.sendMessage(prompt);
        if (sent) {
          this.callbacks.showToast(toastMsg, 'success');
          return;
        }
      } catch {
        // 发送失败时降级到剪贴板+弹窗，确保不丢失生成好的指令
      }
    }
    await this.copyTextToClipboard(prompt, '当前宿主不支持直接发送消息，已复制任务指令');
    this.modalExportTitle.textContent = fallbackModalTitle;
    this.modalExportText.value = prompt;
    this.modalExport.showModal();
  }

  /** 响应右键菜单中的「AI 补全/深挖」操作 */
  private async dispatchDeepenTarget(target: AtlasContextTarget): Promise<void> {
    if (target.source === 'biz-outline-domain') {
      const segs = target.domainPath.split('/').map((s) => s.trim()).filter(Boolean);
      await this.dispatchDeepenDomain(segs);
      return;
    }
    if (target.source === 'biz-outline-flow') {
      await this.dispatchDeepenFlow(target.flow);
      return;
    }
    if (target.source === 'biz-outline-root') {
      await this.dispatchDeepenNextBatch(true);
      return;
    }
    if (target.source === 'biz-mindmap' || target.source === 'biz-outline') {
      if (target.node.kind === 'domain') {
        await this.dispatchDeepenDomain(target.node.domainPath || [target.node.title]);
      } else if (target.node.kind === 'flow' && target.node.flow) {
        await this.dispatchDeepenFlow(target.node.flow);
      } else if (target.node.kind === 'root') {
        await this.dispatchDeepenNextBatch(true);
      }
    }
  }

  /** 派发全自动「断点续挖」任务：从意外中断处领取全部残余待挖模块直至 100% 完成（支持并发上限 3 / 自动降级串行） */
  private async dispatchDeepenNextBatch(includeAudit = false): Promise<void> {
    if (!this.activeRepoPath) return;
    const outlineFlows = this.businessFlows.filter(isFlowOutline);
    if (outlineFlows.length === 0) {
      const prompt = [
        `请用 Dev Atlas 对项目 \`${this.activeRepoPath}\` 做一次全仓漏项核查与补齐：`,
        `1. 调用 \`atlas_project_overview(repoPath="${this.activeRepoPath}", includeRouteDetails=false)\` 对照 \`moduleBuckets\` 中的 \`uncoveredEntries\` 与 \`frontendPages\`；`,
        '2. 若发现遗漏模块或纯前端功能页面，先用 `atlas_save_business_outlines` 补全登记，再通过 `atlas_get_module_workpack` 领取并按 `clusteredFiles` 读源码，调用 `atlas_save_business_flows` 批量升级为 `detailed`（已深挖路线绝不重复覆盖）；',
        `3. 完成后调用 \`open_dev_atlas(rootPath="${this.activeRepoPath}", tab="feature")\` 并汇报核查对账结果。`,
      ].join('\n');
      await this.sendAiPromptOrCopy(prompt, '已派发全仓补漏复查任务', 'AI 全仓补漏复查指令');
      return;
    }

    // 汇总全部残留未完成业务域，供主控一目了然安排并发/串行续挖
    const byTopDomain = new Map<string, number>();
    for (const f of outlineFlows) {
      const topName = f.domainPath?.[0]?.trim() || '未分组业务';
      byTopDomain.set(topName, (byTopDomain.get(topName) ?? 0) + 1);
    }
    const domainSummary = Array.from(byTopDomain.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([domain, count]) => `${domain}(${count}条)`)
      .join('、');

    const prompt = [
      `请用 Dev Atlas 对项目 \`${this.activeRepoPath}\` 执行全自动「断点续挖」（上次梳理意外中断，当前共残留 ${outlineFlows.length} 条未完成骨架，分布：${domainSummary}），必须全部续挖至 \`outline === 0\`：`,
      ...(includeAudit
        ? [
            `1. 先调用 \`atlas_project_overview(repoPath="${this.activeRepoPath}", includeRouteDetails=false)\` 与 \`atlas_list_business_flows(repoPath="${this.activeRepoPath}", compact=true)\` 核对 \`moduleBuckets\` 与 \`frontendPages\` 是否有漏登项；若有漏项先用 \`atlas_save_business_outlines\` 补齐，并读取已保存 \`overview\` 形成简短「全局共识卡」；`,
          ]
        : [
            `1. 先调用 \`atlas_get_module_workpack(repoPath="${this.activeRepoPath}")\` 读取全部剩余 \`pendingDomains\` 与已保存 \`overview\`（作为「全局共识卡」）；`,
          ]),
      '2. 支持子代理编排的宿主，按模块派发干净上下文子代理（**每批并发上限 3 个**，遇到限流或单线程宿主自动降级为逐模块串行循环）；',
      '3. 每个模块按 `atlas_get_module_workpack` 提供的 `clusteredFiles` 聚类读透原汁原味源码，结合 `atlas_inspect_route` 补齐步骤、`dataSources`、`inputs`、`outputs`、`formula`、`rules`、`uiEffect`、`codeRefs` 与 `confidence`，务必携带原 `id` 批量调用 `atlas_save_business_flows` 升级落盘；',
      `4. 全部完成后调用 \`atlas_list_business_flows(repoPath="${this.activeRepoPath}", compact=true)\` 核验 \`stats.outline === 0\`，执行跨模块缝合验收，最后调用 \`open_dev_atlas(rootPath="${this.activeRepoPath}", tab="feature")\` 并输出完整【模块覆盖对账表】。`,
    ].join('\n');

    await this.sendAiPromptOrCopy(
      prompt,
      `已派发「断点续挖」任务（共 ${outlineFlows.length} 项待补全至 100%）`,
      'AI 全自动断点续挖指令',
    );
  }

  /** 派发单模块全量补全与源码深挖任务（按 clusteredFiles 聚类读源码并批量落盘） */
  private async dispatchDeepenDomain(domainPath: string[]): Promise<void> {
    if (!this.activeRepoPath) return;
    const domainStr = domainPath.join('/');
    const domainFlows = this.flowsUnderDomain(domainPath);
    const pending = domainFlows.filter(isFlowOutline);
    const done = domainFlows.filter((f) => !isFlowOutline(f));

    const prompt = [
      `请用 Dev Atlas 为项目 \`${this.activeRepoPath}\` 彻底补全并深挖业务模块「${domainStr}」：`,
      `当前模块进度：已深挖 ${done.length} 条，待深挖 ${pending.length} 条。`,
      '',
      '执行步骤：',
      `1. 先调用 \`atlas_project_overview(repoPath="${this.activeRepoPath}", moduleFilter="${domainPath[domainPath.length - 1] || domainStr}")\` 与 \`atlas_get_module_workpack(repoPath="${this.activeRepoPath}", domain="${domainStr}", detailLevel="all")\` 核查本模块是否还有遗漏的路由、前端页面或后台任务；若有漏项先调 \`atlas_save_business_outlines\` 补齐骨架；`,
      `2. 再调用 \`atlas_get_module_workpack(repoPath="${this.activeRepoPath}", domain="${domainStr}")\` 领取待深挖条目，优先按 \`clusteredFiles\` 聚类一次性通读共享源码并结合 \`atlas_inspect_route\` 核实跨端调用，写清 \`dataSources\`、\`inputs\`、\`outputs\`、\`formula\`、\`rules\`、\`uiEffect\`、\`codeRefs\` 与 \`confidence\`；`,
      '3. 务必携带原有 `id` 调用 `atlas_save_business_flows` 批量升级为 `detailed`（若 `hasMoreInDomain` 为 true 则继续领下一批直至本模块 `outline` 清零）；',
      `4. 全部完成后调用 \`open_dev_atlas(rootPath="${this.activeRepoPath}", tab="feature")\` 并汇报本模块最终完成率。`,
    ].join('\n');

    await this.sendAiPromptOrCopy(
      prompt,
      `已派发「${domainStr}」模块全量补全与深挖任务`,
      `模块深挖指令 · ${domainStr}`,
    );
  }

  /** 派发单条待深挖骨架的源码深挖任务（携带原 id 升级为 detailed） */
  private async dispatchDeepenFlow(flow: BusinessFlow): Promise<void> {
    if (!this.activeRepoPath) return;
    const domainStr = (flow.domainPath || ['未分组业务']).join('/');
    const refHint = (flow.entryRefs || [])
      .map((r) => `${r.filePath}${r.line ? `:${r.line}` : ''} (${r.symbolName})`)
      .join('、');

    const prompt = [
      `请用 Dev Atlas 为项目 \`${this.activeRepoPath}\` 深挖以下待细化功能卡片并升级为已深挖（detailed）：`,
      `- 原卡片 id: "${flow.id}"`,
      `- 所属业务域: ${domainStr}`,
      `- 功能标题: ${flow.title}`,
      `- 触发入口: ${flow.sourceKind}:${flow.sourceRef}${flow.entryLabel ? `（${flow.entryLabel}）` : ''}`,
      ...(refHint ? [`- 已知入口代码定位: ${refHint}`] : []),
      '',
      '执行要求：',
      '1. 使用 `atlas_inspect_route` 并直接读取对应前后端源码文件，严禁凭函数名脑补；',
      '2. 按源码依据拆分具体业务步骤，填清 `dataSources`、`inputs`、`outputs`、`formula`、`rules`、`uiEffect`、`codeRefs` 与 `confidence`；',
      `3. 务必携带 \`id: "${flow.id}"\`、保留 \`domainPath\` 调用 \`atlas_save_business_flow\` 原地升级保存。`,
    ].join('\n');

    await this.sendAiPromptOrCopy(
      prompt,
      `已派发「${flow.title}」源码深挖任务`,
      `深挖功能指令 · ${flow.title}`,
    );
  }

  /** 格式化单个业务流程的完整步骤、公式口径与源码锚点文本 */
  private formatFlowContextLines(flow: BusinessFlow, highlightStepIndex?: number): string[] {
    const domain = flow.domainPath?.join('/') || '';
    const lines = [
      `流程名称：${flow.title} (id: ${flow.id})`,
      domain ? `所属业务域：${domain}` : '',
      flow.entryLabel ? `触发入口：${flow.entryLabel}` : '',
      flow.description ? `流程说明：${flow.description}` : '',
      flow.steps.length > 0 ? '流程步骤与源码锚点：' : '流程步骤：暂无记录',
    ].filter(Boolean);

    flow.steps.forEach((step, idx) => {
      const marker = highlightStepIndex === idx ? ' [当前右键焦点]' : '';
      const refs = (step.codeRefs || [])
        .map((r) => `${r.filePath}${r.line ? `:${r.line}` : ''}${r.symbolName ? ` (${r.symbolName})` : ''}`)
        .join(', ');
      const extras = [
        step.summary ? ` — ${step.summary}` : '',
        step.formula ? `；公式：${step.formula}` : '',
        step.inputs?.length ? `；入参：${step.inputs.join('、')}` : '',
        step.outputs?.length ? `；出参：${step.outputs.join('、')}` : '',
      ].join('');
      lines.push(`  ${idx + 1}. ${step.title}${extras}${refs ? ` [${refs}]` : ''}${marker}`);
    });
    return lines;
  }

  /** 统一聚合某个业务域下属的所有流程并构建 Reference 上下文 */
  private buildDomainReference(domainPrefix: string, displayTitle: string, subtitle?: string): Reference {
    const normalizedPrefix = domainPrefix.split(/\s*\/\s*/).join('/').trim();
    const related = this.businessFlows.filter((f) => {
      const d = (f.domainPath || []).map((s) => s.trim()).join('/');
      return d === normalizedPrefix || d.startsWith(`${normalizedPrefix}/`);
    });
    const list = related
      .map((f) => `- ${f.title} (${f.steps.length} 步)${f.entryLabel ? `｜入口：${f.entryLabel}` : ''}`)
      .join('\n');
    return {
      label: `业务域: ${displayTitle}`,
      text: subtitle || `${related.length} 条相关流程`,
      context: [
        '[Dev Atlas 业务域参考]',
        `工作区：${this.activeRepoPath}`,
        `业务域路径：${normalizedPrefix}`,
        list ? `域内业务流程（共 ${related.length} 条）：\n${list}` : '该业务域下暂无具体流程',
      ].join('\n'),
    };
  }

  /** 将任意右键目标节点组装为标准 Reference 结构，用于附带对话、复制或发起研究 */
  private buildTargetContext(target: AtlasContextTarget): Reference {
    const wsLine = `工作区：${this.activeRepoPath}`;

    switch (target.source) {
      case 'code-graph':
      case 'code-stack': {
        const node = target.node;
        const loc = node.filePath
          ? `${node.filePath}${node.startLine ? `:${node.startLine}` : ''}`
          : '未知文件';
        const routeNodes = this.currentCodeGraph
          ? this.currentCodeGraph.nodes
              .map(
                (n, idx) =>
                  `  ${idx + 1}. ${n.label} (${n.kind || n.role})${n.filePath ? ` - ${n.filePath}${n.startLine ? `:${n.startLine}` : ''}` : ''}${n.id === node.id ? ' [当前焦点节点]' : ''}`,
              )
              .join('\n')
          : '';
        return {
          label: `节点: ${node.label}`,
          text: `${node.kind || node.role} · ${loc}`,
          context: [
            '[Dev Atlas 代码路线节点参考]',
            wsLine,
            this.currentCodeGraph
              ? `所属路线：${this.currentCodeGraph.title} (${this.currentCodeGraph.sourceKind}:${this.currentCodeGraph.sourceRef})`
              : '',
            `焦点节点：${node.label} (${node.kind || node.role})`,
            `源码位置：${loc}`,
            routeNodes ? `整条代码路线节点：\n${routeNodes}` : '',
          ]
            .filter(Boolean)
            .join('\n'),
        };
      }

      case 'biz-outline-root': {
        const domainSummary = this.businessFlows
          .map((f) => `- [${f.domainPath?.join('/') || '未分组'}] ${f.title} (${f.steps.length} 步)`)
          .join('\n');
        return {
          label: '业务全貌',
          text: `${this.businessFlows.length} 条业务流程`,
          context: [
            '[Dev Atlas 项目业务全貌参考]',
            wsLine,
            this.projectOverview?.summary ? `项目概览：${this.projectOverview.summary}` : '',
            domainSummary ? `已沉淀业务流程（共 ${this.businessFlows.length} 条）：\n${domainSummary}` : '暂无沉淀流程',
          ]
            .filter(Boolean)
            .join('\n'),
        };
      }

      case 'biz-outline-domain':
        return this.buildDomainReference(target.domainPath, target.domainPath);

      case 'biz-outline-flow':
        return {
          label: `流程: ${target.flow.title}`,
          text: `${target.flow.domainPath?.join('/') || '业务流程'} · ${target.flow.steps.length} 步`,
          context: [
            '[Dev Atlas 业务流程参考]',
            wsLine,
            ...this.formatFlowContextLines(target.flow),
          ].join('\n'),
        };

      case 'biz-mindmap':
      case 'biz-outline': {
        const mNode = target.node;
        if (mNode.kind === 'step' && mNode.flow) {
          return {
            label: `步骤: ${mNode.title}`,
            text: `${mNode.flow.title} · 第 ${(mNode.stepIndex ?? 0) + 1} 步`,
            context: [
              '[Dev Atlas 业务步骤与所属主线参考]',
              wsLine,
              `焦点节点：第 ${(mNode.stepIndex ?? 0) + 1} 步 - ${mNode.title}${mNode.isError ? '（异常/兜底分支）' : ''}`,
              ...this.formatFlowContextLines(mNode.flow, mNode.stepIndex),
            ].join('\n'),
          };
        }
        if (mNode.kind === 'flow' && mNode.flow) {
          return {
            label: `流程: ${mNode.flow.title}`,
            text: mNode.subtitle || `${mNode.flow.steps.length} 步`,
            context: [
              '[Dev Atlas 业务流程参考]',
              wsLine,
              ...this.formatFlowContextLines(mNode.flow),
            ].join('\n'),
          };
        }
        if (mNode.kind === 'domain') {
          return this.buildDomainReference(
            mNode.domainPath?.length ? mNode.domainPath.join('/') : mNode.title,
            mNode.title,
            mNode.subtitle,
          );
        }
        return this.buildTargetContext({ source: 'biz-outline-root' });
      }
    }
  }

  /** 按选定视角直接发送“研究此线”提示词，无对话通道时降级为复制并弹窗展示 */
  private async dispatchResearch(target: AtlasContextTarget, angle: ResearchAngle): Promise<void> {
    const meta = RESEARCH_ANGLES[angle];
    const ref = this.buildTargetContext(target);
    const prompt = [
      `[Dev Atlas 深度研究任务｜视角：${meta.label}]`,
      ref.context,
      '',
      `研究指令：${meta.instruction}`,
      '要求：请结合工作区实际源码核实每一处结论，附上对应的文件路径与关键符号名；如涉及多文件夹组合项目，请顺带串联跨端或跨库调用关系。',
    ].join('\n');

    if (this.bridge.canSendMessage()) {
      try {
        await this.bridge.sendMessage(prompt);
        this.callbacks.showToast(`已发送「${meta.label}」研究指令给 AI`, 'success');
        return;
      } catch {
        // 发送失败时降级为剪贴板+弹窗兜底，避免丢掉构建好的研究上下文
      }
    }

    await this.copyTextToClipboard(
      prompt,
      '当前宿主不支持直接发送消息，已复制研究提示词',
    );
    this.modalExportTitle.textContent = `AI 深度研究提示词（${meta.label}）`;
    this.modalExportText.value = prompt;
    this.modalExport.showModal();
  }

  /** 将文本写入剪贴板并给出轻提示，失败时静默降级并在返回值告知调用方 */
  private async copyTextToClipboard(text: string, toastMsg: string): Promise<boolean> {
    try {
      await navigator.clipboard.writeText(text);
      this.callbacks.showToast(toastMsg, 'success');
      return true;
    } catch {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        const copied = document.execCommand('copy');
        ta.remove();
        if (copied) {
          this.callbacks.showToast(toastMsg, 'success');
          return true;
        }
      } catch {
        // 受限沙箱禁用剪贴板时由调用方提示文件落盘替代方案
      }
      return false;
    }
  }

  /** 为代码路线与功能思维导图统一绑定高清 SVG / 2x PNG 导出弹出面板（避免两套重复实现） */
  private bindExportPopovers(): void {
    this.setupCanvasExportPopover({
      triggerBtn: this.btnCodeExportImg,
      popoverEl: this.codeExportPopover,
      getCanvas: () => {
        // 步骤卡片模式下同步隐藏画布内容，确保随时都能导出完整矢量/位图
        if (this.codeDisplayView === 'stack' && this.currentCodeGraph) {
          this.codeCanvas.render(this.currentCodeGraph, this.selectedCodeNode?.id, true);
        }
        return {
          svgEl: this.codeCanvas.getSvgElement(),
          meta: this.codeCanvas.getExportMeta(),
        };
      },
    });

    this.setupCanvasExportPopover({
      triggerBtn: this.btnBizExportImg,
      popoverEl: this.bizExportPopover,
      getCanvas: () => ({
        svgEl: this.bizMindMap.getSvgElement(),
        meta: this.bizMindMap.getExportMeta(),
      }),
    });
  }

  /** 同步全部导出弹出面板中的保存目录选中态，保持跨画布偏好一致 */
  private syncExportDestinationButtons(): void {
    for (const pop of [this.codeExportPopover, this.bizExportPopover]) {
      for (const btn of pop.querySelectorAll<HTMLButtonElement>('[data-export-dest]')) {
        btn.setAttribute('aria-pressed', String(btn.dataset.exportDest === this.exportDestination));
      }
    }
  }

  /** 初始化单个画布的导出图片弹出面板交互（复制 SVG / 保存 SVG / 导出 2x PNG + CSP 温和降级） */
  private setupCanvasExportPopover(config: {
    triggerBtn: HTMLButtonElement;
    popoverEl: HTMLDivElement & { hidePopover?: () => void };
    getCanvas: () => { svgEl: SVGSVGElement; meta: CanvasExportMeta };
  }): void {
    const { triggerBtn, popoverEl, getCanvas } = config;
    const metaHintEl = popoverEl.querySelector<HTMLElement>('[data-export-meta]');
    const actionBtns = Array.from(
      popoverEl.querySelectorAll<HTMLButtonElement>('[data-export-action]'),
    );
    const destBtns = Array.from(
      popoverEl.querySelectorAll<HTMLButtonElement>('[data-export-dest]'),
    );
    let isExporting = false;

    const refreshPopoverState = () => {
      const { meta } = getCanvas();
      if (metaHintEl) {
        metaHintEl.textContent = meta.hasContent
          ? `${Math.ceil(meta.worldW)}×${Math.ceil(meta.worldH)} px · 还原当前主题配色`
          : '当前画布暂无可导出图形';
      }
      for (const btn of actionBtns) {
        btn.disabled = isExporting || !meta.hasContent;
      }
      this.syncExportDestinationButtons();
    };

    popoverEl.addEventListener('toggle', (ev) => {
      const isOpen = (ev as ToggleEvent).newState === 'open';
      triggerBtn.setAttribute('aria-expanded', String(isOpen));
      if (!isOpen) return;
      refreshPopoverState();
      if (!CSS.supports('position-area: block-end')) {
        positionPopoverNearTrigger(triggerBtn, popoverEl, true);
      }
    });

    for (const destBtn of destBtns) {
      destBtn.addEventListener('click', () => {
        const nextDest = destBtn.dataset.exportDest as CanvasExportDestination | undefined;
        if (!nextDest) return;
        this.exportDestination = nextDest;
        this.syncExportDestinationButtons();
      });
    }

    for (const actionBtn of actionBtns) {
      actionBtn.addEventListener('click', async () => {
        if (isExporting) return;
        const action = actionBtn.dataset.exportAction;
        if (!action) return;

        const { svgEl, meta } = getCanvas();
        if (!meta.hasContent) {
          this.callbacks.showToast('请先选择或展开有效图形后再导出', 'info');
          return;
        }

        const titleSpan = actionBtn.querySelector<HTMLElement>('.export-pop-item-title');
        const originLabel = titleSpan?.textContent || '';
        isExporting = true;
        for (const btn of actionBtns) btn.disabled = true;
        if (action === 'save-png' && titleSpan) {
          titleSpan.textContent = '正在导出 2x PNG…';
        }

        try {
          const { svgText, width, height } = serializeStandaloneSvg(svgEl, {
            title: meta.title,
            fallbackWidth: meta.worldW,
            fallbackHeight: meta.worldH,
          });

          if (action === 'copy-svg') {
            const copied = await this.copyTextToClipboard(
              svgText,
              `已复制高清 SVG（${width}×${height}）到剪贴板`,
            );
            if (!copied) {
              this.callbacks.showToast('当前环境限制剪贴板写入，请点击「保存 SVG 矢量图」', 'info');
              return;
            }
            popoverEl.hidePopover?.();
            return;
          }

          if (action === 'save-svg') {
            const saved = await this.persistExportedAsset('svg', svgText, meta);
            this.callbacks.showToast(`已保存高清 SVG：${saved.displayPath}`, 'success');
            popoverEl.hidePopover?.();
            return;
          }

          if (action === 'save-png') {
            const pngDataUrl = await svgToPngBase64(svgText, width, height, 2);
            if (!pngDataUrl) {
              // 受 CSP 或 iframe 限制无法客户端栅格化时，自动降级保存矢量 SVG 绝不报错弹窗
              const fallbackSaved = await this.persistExportedAsset('svg', svgText, meta);
              this.callbacks.showToast(
                `当前环境限制浏览器位图转码，已为您切换为矢量 SVG 导出：${fallbackSaved.displayPath}`,
                'info',
              );
              popoverEl.hidePopover?.();
              return;
            }
            const saved = await this.persistExportedAsset('png', pngDataUrl, meta);
            this.callbacks.showToast(`已导出 2x 高清 PNG：${saved.displayPath}`, 'success');
            popoverEl.hidePopover?.();
          }
        } catch (err) {
          this.callbacks.showToast(err instanceof Error ? err.message : String(err), 'error');
        } finally {
          isExporting = false;
          if (titleSpan && originLabel) titleSpan.textContent = originLabel;
          refreshPopoverState();
        }
      });
    }
  }

  /** 调用后端 app_save_exported_asset 安全落盘导出文件并返回可读路径提示 */
  private async persistExportedAsset(
    format: 'svg' | 'png',
    content: string,
    meta: CanvasExportMeta,
  ): Promise<{ result: SaveExportedAssetResult; displayPath: string }> {
    const result = await this.bridge.callTool<SaveExportedAssetResult>('app_save_exported_asset', {
      ...(this.activeRepoPath ? { rootPath: this.activeRepoPath } : {}),
      format,
      content,
      destination: this.exportDestination,
      fileName: meta.suggestedFileName,
    });
    const displayPath = result.relPath ? `${result.relPath}（${result.absPath}）` : result.absPath;
    return { result, displayPath };
  }

  /** 绑定功能路线实时生长状态胶囊点击暂停/恢复交互 */
  private bindLiveWatch(): void {
    this.btnBizLiveWatch.addEventListener('click', () => {
      this.liveWatchPaused = !this.liveWatchPaused;
      if (this.liveWatchPaused) {
        this.clearLiveWatchTimer();
        this.syncLiveWatchUi();
        return;
      }
      this.syncLiveWatchUi();
      this.scheduleLiveWatchPoll();
      void this.runLiveWatchTick();
    });
  }

  /** 判断当前功能路线页签是否处于可见激活态（同时校验宿主标签页与浏览器页面可见性） */
  private isFeatureTabVisible(): boolean {
    return !this.viewBusinessEl.hidden && document.visibilityState === 'visible';
  }

  /** 触发 AI 梳理/续挖/同步后立即切入 3.5 秒高频实时生长窗口 */
  private enterFeatureLiveWatchBurst(durationMs = LIVE_WATCH_BURST_DURATION_MS): void {
    this.liveWatchPaused = false;
    this.liveWatchBurstUntil = Math.max(this.liveWatchBurstUntil, Date.now() + durationMs);
    this.syncLiveWatchUi();
    if (this.isFeatureTabVisible()) {
      this.scheduleLiveWatchPoll();
    }
  }

  /** 同步功能路线标题旁的实时监听微状态胶囊文案与呼吸样式 */
  private syncLiveWatchUi(syncedJustNow = false): void {
    if (!this.activeRepoPath) {
      this.btnBizLiveWatch.hidden = true;
      return;
    }
    this.btnBizLiveWatch.hidden = false;
    const inBurst = !this.liveWatchPaused && Date.now() < this.liveWatchBurstUntil;
    this.btnBizLiveWatch.classList.toggle('is-paused', this.liveWatchPaused);
    this.btnBizLiveWatch.classList.toggle('is-active-burst', inBurst);
    if (syncedJustNow) {
      this.btnBizLiveWatch.classList.add('is-synced');
    }

    if (this.liveWatchPaused) {
      this.bizLiveWatchLabel.textContent = '监听已暂停';
      this.btnBizLiveWatch.title = '自动实时同步已暂停，点击恢复检测 AI 梳理写入';
      this.btnBizLiveWatch.setAttribute('aria-label', '实时监听已暂停，点击恢复自动同步');
    } else if (syncedJustNow) {
      this.bizLiveWatchLabel.textContent = '已同步更新';
      this.btnBizLiveWatch.title = '检测到 AI 写入新内容，已无跳动更新导图（点击可暂停）';
      this.btnBizLiveWatch.setAttribute('aria-label', '已自动同步更新，点击暂停实时监听');
    } else if (inBurst) {
      this.bizLiveWatchLabel.textContent = '自动同步中';
      this.btnBizLiveWatch.title = 'AI 梳理活跃窗口：每 3.5 秒无感同步画布生长（点击可暂停）';
      this.btnBizLiveWatch.setAttribute('aria-label', '自动同步中，点击暂停实时监听');
    } else {
      this.bizLiveWatchLabel.textContent = '实时监听';
      this.btnBizLiveWatch.title = '正在轻量监听业务路线变更，点击可暂停自动刷新';
      this.btnBizLiveWatch.setAttribute('aria-label', '实时监听中，点击暂停自动同步');
    }
  }

  /** 收到热刷新内容时短暂点亮胶囊反馈，随后恢复常态 */
  private flashLiveWatchSynced(): void {
    window.clearTimeout(this.liveWatchSyncedTimer);
    this.syncLiveWatchUi(true);
    this.liveWatchSyncedTimer = window.setTimeout(() => {
      this.btnBizLiveWatch.classList.remove('is-synced');
      this.syncLiveWatchUi(false);
    }, 1800);
  }

  /** 清理功能路线轮询定时器 */
  private clearLiveWatchTimer(): void {
    if (this.liveWatchTimer !== undefined) {
      window.clearTimeout(this.liveWatchTimer);
      this.liveWatchTimer = undefined;
    }
  }

  /** 仅当功能路线页签可见、存在仓库且未暂停时安排下一轮轻量版本检查 */
  private scheduleLiveWatchPoll(): void {
    this.clearLiveWatchTimer();
    this.syncLiveWatchUi();
    if (!this.activeRepoPath || this.liveWatchPaused || !this.isFeatureTabVisible()) {
      return;
    }
    const inBurst = Date.now() < this.liveWatchBurstUntil;
    const delayMs = inBurst ? LIVE_WATCH_BURST_INTERVAL_MS : LIVE_WATCH_IDLE_INTERVAL_MS;
    this.liveWatchTimer = window.setTimeout(() => {
      void this.runLiveWatchTick();
    }, delayMs);
  }

  /** 单轮轻量 revision 探测（严格并发保护，避免挤占 AppBridge MAX_IN_FLIGHT = 3） */
  private async runLiveWatchTick(): Promise<void> {
    this.liveWatchTimer = undefined;
    if (!this.activeRepoPath || this.liveWatchPaused || !this.isFeatureTabVisible()) {
      this.syncLiveWatchUi();
      return;
    }
    if (this.liveWatchInFlight || this.isRefreshingBizFlows || this.isEditingBizStep) {
      this.scheduleLiveWatchPoll();
      return;
    }

    const targetRepo = this.activeRepoPath;
    this.liveWatchInFlight = true;
    try {
      const rev = await this.bridge.callTool<AtlasRevisionResult>('app_get_atlas_revision', {
        repoPath: targetRepo,
      });
      if (targetRepo !== this.activeRepoPath) return;

      const nextKey = formatFeatureRevisionKey(rev);
      if (this.lastAtlasRevisionKey === '') {
        // 首次对齐：若统计值已与本地不一致或刚发起 AI 梳理则刷新，否则仅记录基线省去全量拉取
        const progress = computeFlowProgress(this.businessFlows);
        const curStale = this.businessFlows.filter((f) => f.stale).length;
        const statsChanged =
          rev.flowStats.total !== progress.total ||
          rev.flowStats.detailed !== progress.detailed ||
          rev.flowStats.outline !== progress.outline ||
          (rev.flowStats.stale ?? 0) !== curStale;
        this.lastAtlasRevisionKey = nextKey;
        if (statsChanged || (Date.now() < this.liveWatchBurstUntil && rev.revision !== 'empty')) {
          await this.refreshBusinessFlowsSilently({ fromLiveWatch: true });
        }
      } else if (nextKey !== this.lastAtlasRevisionKey) {
        this.lastAtlasRevisionKey = nextKey;
        // 检测到连续写入时顺延活跃窗口，保证多模块分批落盘期间始终维持 3.5s 实时生长
        this.liveWatchBurstUntil = Math.max(this.liveWatchBurstUntil, Date.now() + 90_000);
        await this.refreshBusinessFlowsSilently({ fromLiveWatch: true });
      }
    } catch {
      // 忽略瞬时轮询错误，保持界面零打扰
    } finally {
      this.liveWatchInFlight = false;
      this.scheduleLiveWatchPoll();
    }
  }

  /** 释放轮询定时器、可见性监听与画布资源 */
  dispose(): void {
    this.clearLiveWatchTimer();
    window.clearTimeout(this.liveWatchSyncedTimer);
    window.clearTimeout(this.scanPollTimer);
    window.clearTimeout(this.searchTimer);
    this.featureTabObserver?.disconnect();
    document.removeEventListener('visibilitychange', this.handleDocVisibilityChange);
    this.codeCanvas.dispose();
    this.bizMindMap.dispose();
  }
}
