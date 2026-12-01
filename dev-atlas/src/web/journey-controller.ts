import type {
  AcknowledgeJourneysResult,
  AtlasRevisionResult,
  BusinessCodeRef,
  BusinessFlow,
  BusinessJourney,
  BusinessJourneyCategory,
  BusinessJourneyEdge,
  BusinessJourneyLane,
  BusinessJourneyLaneKind,
  BusinessJourneyNode,
  BusinessJourneyNodeKind,
  CodeSnippetResult,
  SaveExportedAssetResult,
  WorkspaceGroup,
} from '../shared/protocol.js';
import type { AppBridge } from './bridge.js';
import { type FinderItem, NodeFinder } from './business-node-finder.js';
import { renderHighlightedSnippet } from './highlight.js';
import type { Reference } from './references.js';
import { serializeStandaloneSvg, svgToPngBase64 } from './svg-export.js';
import { SwimlaneCanvas, type SwimlaneLayout } from './swimlane-canvas.js';

export interface JourneyControllerCallbacks {
  onJumpToFeatureFlow: (flowId: string) => void;
  onOpenFileInEditor: (relPath: string, line?: number) => Promise<void>;
  onAttachReference: (item: Reference) => void;
  onOpenExportModal: (title: string, markdown: string) => void;
  onJourneysUpdated: (journeys: BusinessJourney[]) => void;
  showToast: (message: string, kind?: 'info' | 'success' | 'error') => void;
}

type CategoryFilter = 'all' | BusinessJourneyCategory;
type CanvasExportDestination = 'workspace' | 'downloads' | 'desktop';

/** 业务路线实时监听轮询周期与活跃窗口时长（毫秒） */
const LIVE_WATCH_BURST_INTERVAL_MS = 3500;
const LIVE_WATCH_IDLE_INTERVAL_MS = 9000;
const LIVE_WATCH_BURST_DURATION_MS = 5 * 60 * 1000;

/** 拼接业务路线轻量版本指纹串，覆盖路线增删、分类变化及关联功能标脏变动 */
function formatJourneyRevisionKey(rev: AtlasRevisionResult): string {
  return [
    rev.revision,
    rev.journeyStats.total,
    rev.journeyStats.mainFlow,
    rev.journeyStats.entityLifecycle,
    rev.journeyStats.roleJourney,
    rev.journeyStats.stale,
    rev.flowStats.total,
    rev.flowStats.stale ?? 0,
  ].join('|');
}

/** 不支持 CSS Anchor Positioning 时按按钮边缘手动计算并钳制弹窗位置 */
function positionExportPopover(trigger: HTMLElement, popover: HTMLElement): void {
  const btnRect = trigger.getBoundingClientRect();
  const popRect = popover.getBoundingClientRect();
  const left = Math.max(8, Math.min(btnRect.right - popRect.width, window.innerWidth - popRect.width - 8));
  let top = btnRect.bottom + 6;
  if (top + popRect.height > window.innerHeight - 8 && btnRect.top - popRect.height - 6 >= 8) {
    top = btnRect.top - popRect.height - 6;
  } else {
    top = Math.max(8, Math.min(top, window.innerHeight - popRect.height - 8));
  }
  popover.style.left = `${left}px`;
  popover.style.top = `${top}px`;
}

const CATEGORY_LABELS: Record<BusinessJourneyCategory, string> = {
  main_flow: '端到端主流程',
  entity_lifecycle: '实体生命周期',
  role_journey: '角色旅程',
};

const NODE_KIND_LABELS: Record<BusinessJourneyNodeKind, string> = {
  start: '触发起点',
  action: '业务环节',
  decision: '判断分支',
  manual: '人工操作',
  async: '异步任务',
  end: '流程终点',
  error: '异常分支',
};

const LANE_KIND_LABELS: Record<BusinessJourneyLaneKind, string> = {
  actor: '参与角色',
  frontend: '前端交互',
  backend: '后端服务',
  async: '后台异步',
  external: '外部系统',
  data: '数据存储',
};

const EDGE_KIND_LABELS: Record<NonNullable<BusinessJourneyEdge['kind']>, string> = {
  normal: '正常流转',
  branch: '条件分支',
  error: '异常/驳回',
  async: '异步触发',
};

const CONFIDENCE_LABELS: Record<string, { label: string; cls: string }> = {
  verified: { label: '✅ 源码实锤', cls: 'is-fresh' },
  inferred: { label: '💡 合理推断', cls: 'is-info' },
  unconfirmed: { label: '⚠️ 待确认', cls: 'is-stale' },
};

// 默认留空，使新建路线直接作为无泳道分块的整体业务流程
const DEFAULT_LANES_TEMPLATE = '';

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`页面缺少必需元素 #${id}`);
  return node as T;
}

/** 解析代码锚点文本行（支持 `符号名 | 文件路径:行号`） */
function parseCodeRefsText(raw: string): BusinessCodeRef[] {
  const refs: BusinessCodeRef[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const pipeIdx = trimmed.indexOf('|');
    let symbolName = '';
    let locPart = '';
    if (pipeIdx >= 0) {
      symbolName = trimmed.slice(0, pipeIdx).trim();
      locPart = trimmed.slice(pipeIdx + 1).trim();
    } else {
      locPart = trimmed;
      symbolName = locPart.split('/').pop()?.replace(/:\d+$/, '') || '源码锚点';
    }
    const lineMatch = locPart.match(/^(.*):(\d+)$/);
    const filePath = (lineMatch ? lineMatch[1] : locPart).trim();
    const lineNum = lineMatch ? Number(lineMatch[2]) : undefined;
    if (filePath) {
      refs.push({
        symbolName: symbolName || '源码锚点',
        filePath,
        ...(lineNum && lineNum > 0 ? { line: lineNum } : {}),
      });
    }
  }
  return refs;
}

/** 格式化代码锚点为多行可编辑文本 */
function formatCodeRefsText(refs?: BusinessCodeRef[]): string {
  if (!refs || refs.length === 0) return '';
  return refs
    .map((r) => `${r.symbolName} | ${r.filePath}${r.line ? `:${r.line}` : ''}`)
    .join('\n');
}

/** 解析泳道配置多行文本（`泳道名 | 类型 | 职责说明`） */
function parseLanesText(raw: string, existingLanes?: BusinessJourneyLane[]): BusinessJourneyLane[] {
  const validKinds = new Set<BusinessJourneyLaneKind>([
    'actor',
    'frontend',
    'backend',
    'async',
    'external',
    'data',
  ]);
  const existingByLabel = new Map(
    (existingLanes || []).map((l) => [l.label.trim().toLowerCase(), l]),
  );
  const lanes: BusinessJourneyLane[] = [];
  const usedIds = new Set<string>();

  const lines = raw
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);

  lines.forEach((line, idx) => {
    const parts = line.split('|').map((p) => p.trim());
    const label = parts[0] || `泳道 ${idx + 1}`;
    const rawKind = (parts[1] || 'backend') as BusinessJourneyLaneKind;
    const kind: BusinessJourneyLaneKind = validKinds.has(rawKind) ? rawKind : 'backend';
    const description = parts[2] || undefined;

    const matchedExisting = existingByLabel.get(label.toLowerCase());
    let id = matchedExisting?.id || `lane-${idx + 1}`;
    if (usedIds.has(id)) id = `lane-${idx + 1}-${lanes.length + 1}`;
    usedIds.add(id);

    lanes.push({
      id,
      label,
      kind,
      ...(description ? { description } : {}),
    });
  });

  if (lanes.length === 0) {
    lanes.push({ id: 'lane-1', label: '核心流程', kind: 'backend' });
  }
  return lanes;
}

/**
 * 跨角色泳道图「业务路线」控制器：
 * 1. 管理左侧业务路线清单（按主流程 / 实体生命周期 / 角色旅程分类筛选）；
 * 2. 驱动中间 SwimlaneCanvas 横/纵向泳道图渲染与双向联动；
 * 3. 管理右侧详情阅读、功能路线跳转、直挂源码片段预览、以及路线/节点内联编辑。
 */
export class JourneyController {
  private readonly bridge: AppBridge;
  private readonly callbacks: JourneyControllerCallbacks;
  private readonly canvas: SwimlaneCanvas;
  private readonly nodeFinder: NodeFinder;

  private activeRepoPath = '';
  private activeGroup: WorkspaceGroup | null = null;
  private journeys: BusinessJourney[] = [];
  private featureFlows: BusinessFlow[] = [];
  private flowMap = new Map<string, BusinessFlow>();
  private categoryFilter: CategoryFilter = 'all';
  private activeJourneyId: string | null = null;
  private selectedNodeId: string | null = null;
  private finderJourneyId: string | null = null;
  private isEditingNode = false;
  private editingJourneyMetaId: string | null = null;
  private loadSeq = 0;
  private isRefreshingSilently = false;
  /** P2-2 图片导出目标目录 */
  private exportDestination: CanvasExportDestination = 'workspace';
  /** P2-3 业务路线实时生长监听状态与并发保护 */
  private liveWatchTimer: number | undefined;
  private liveWatchSyncedTimer: number | undefined;
  private liveWatchInFlight = false;
  private liveWatchPaused = false;
  private liveWatchBurstUntil = 0;
  private lastAtlasRevisionKey = '';
  private journeyTabObserver?: MutationObserver;
  private readonly handleDocVisibilityChange: () => void;
  private snippetRenderToken = 0;
  private readonly snippetCache = new Map<string, CodeSnippetResult>();
  private pendingFocus: { journeyId: string; nodeId?: string } | null = null;
  private draftLinkedFlowIds = new Set<string>();

  // 关键 DOM 引用
  private readonly viewJourneyEl = el<HTMLElement>('view-journey');
  private readonly workspaceEl = el<HTMLDivElement>('journey-workspace');
  private readonly inspectorEl = el<HTMLElement>('journey-inspector');
  private readonly catFilterBox = el<HTMLDivElement>('journey-category-filter');
  private readonly catButtons = Array.from(
    document.querySelectorAll<HTMLButtonElement>('#journey-category-filter [data-journey-cat]'),
  );
  private readonly searchInput = el<HTMLInputElement>('journey-search-input');
  private readonly listEl = el<HTMLDivElement>('journey-list');

  private readonly graphTitle = el<HTMLElement>('journey-graph-title');
  private readonly graphSub = el<HTMLParagraphElement>('journey-graph-sub');
  private readonly btnLiveWatch = el<HTMLButtonElement>('btn-journey-live-watch');
  private readonly liveWatchLabel = el<HTMLSpanElement>('journey-live-watch-label');
  private readonly btnAiDiscover = el<HTMLButtonElement>('btn-ai-discover-journeys');
  private readonly btnSyncStale = el<HTMLButtonElement>('btn-journey-sync-stale');
  private readonly btnFlowH = el<HTMLButtonElement>('btn-journey-flow-h');
  private readonly btnFlowV = el<HTMLButtonElement>('btn-journey-flow-v');
  private readonly btnHorizontal = el<HTMLButtonElement>('btn-journey-horizontal');
  private readonly btnVertical = el<HTMLButtonElement>('btn-journey-vertical');
  private readonly btnZoomOut = el<HTMLButtonElement>('btn-journey-zoom-out');
  private readonly btnFit = el<HTMLButtonElement>('btn-journey-fit');
  private readonly btnZoomIn = el<HTMLButtonElement>('btn-journey-zoom-in');
  private readonly btnExportImg = el<HTMLButtonElement>('btn-journey-export-img');
  private readonly exportPopover = el<HTMLDivElement>('journey-export-popover') as HTMLDivElement & {
    hidePopover?: () => void;
  };
  private readonly btnExport = el<HTMLButtonElement>('btn-export-journey');
  private readonly btnNew = el<HTMLButtonElement>('btn-new-journey');

  private readonly stageEl = el<HTMLDivElement>('journey-swimlane-stage');
  private readonly emptyEl = el<HTMLDivElement>('journey-canvas-empty');
  private readonly btnEmptyAi = el<HTMLButtonElement>('btn-empty-ai-journeys');
  private readonly btnEmptyNew = el<HTMLButtonElement>('btn-empty-new-journey');

  private readonly readPane = el<HTMLDivElement>('journey-read-pane');
  private readonly nodeForm = el<HTMLFormElement>('journey-node-form');
  private readonly editTitle = el<HTMLInputElement>('edit-jnode-title');
  private readonly editLane = el<HTMLSelectElement>('edit-jnode-lane');
  private readonly editKind = el<HTMLSelectElement>('edit-jnode-kind');
  private readonly editState = el<HTMLInputElement>('edit-jnode-state');
  private readonly editSummary = el<HTMLTextAreaElement>('edit-jnode-summary');
  private readonly editRules = el<HTMLTextAreaElement>('edit-jnode-rules');
  private readonly editFlowFilter = el<HTMLInputElement>('edit-jnode-flow-filter');
  private readonly editFlowPicker = el<HTMLDivElement>('edit-jnode-flow-picker');
  private readonly editCodeRefs = el<HTMLTextAreaElement>('edit-jnode-coderefs');
  private readonly editEdgesList = el<HTMLDivElement>('edit-jnode-edges-list');
  private readonly btnAddEdge = el<HTMLButtonElement>('btn-jnode-add-edge');
  private readonly btnCancelNodeEdit = el<HTMLButtonElement>('btn-cancel-jnode-edit');

  // 新建/编辑业务路线弹窗
  private readonly modalMeta = el<HTMLDialogElement>('modal-journey-meta');
  private readonly modalMetaTitle = el<HTMLHeadingElement>('modal-journey-meta-title');
  private readonly metaForm = el<HTMLFormElement>('journey-meta-form');
  private readonly metaTitle = el<HTMLInputElement>('jmeta-title');
  private readonly metaCategoryRadios = Array.from(
    document.querySelectorAll<HTMLInputElement>('input[name="jmetaCategory"]'),
  );
  private readonly metaEntity = el<HTMLInputElement>('jmeta-entity');
  private readonly metaTrigger = el<HTMLInputElement>('jmeta-trigger');
  private readonly metaOutcome = el<HTMLInputElement>('jmeta-outcome');
  private readonly metaDesc = el<HTMLTextAreaElement>('jmeta-desc');
  private readonly metaLanes = el<HTMLTextAreaElement>('jmeta-lanes');
  private readonly btnMetaCancel = el<HTMLButtonElement>('btn-jmeta-cancel');
  private readonly btnMetaSubmit = el<HTMLButtonElement>('btn-jmeta-submit');

  constructor(bridge: AppBridge, callbacks: JourneyControllerCallbacks) {
    this.bridge = bridge;
    this.callbacks = callbacks;

    this.canvas = new SwimlaneCanvas(
      this.stageEl,
      {
        onSelectNode: (node) => {
          this.selectedNodeId = node?.id ?? null;
          this.isEditingNode = false;
          this.renderInspector();
        },
        onDoubleClickNode: (node) => {
          this.selectedNodeId = node.id;
          this.isEditingNode = true;
          this.renderInspector();
        },
        onContextMenuNode: (node) => {
          this.attachNodeContext(node);
        },
      },
      'flow-horizontal',
    );

    // 接入通用节点查找器，选中业务环节后联动右侧详情并平滑居中到画布视野
    this.nodeFinder = new NodeFinder({
      idPrefix: 'journey-node',
      placeholder: '查找环节、阶段、状态或功能…',
      ariaLabel: '查找业务路线中的环节节点',
      emptyText: '没有找到匹配的环节',
      unitLabel: '个环节',
      openOnEmpty: true,
      onPick: (item) => {
        this.canvas.selectNode(item.id, true);
        this.canvas.focusNode(item.id);
      },
    });

    // 监听页面可见性与业务路线面板显隐，不可见时立刻停止轮询避免占用请求槽位
    this.handleDocVisibilityChange = () => {
      if (this.isJourneyTabVisible()) {
        this.scheduleLiveWatchPoll();
      } else {
        this.clearLiveWatchTimer();
      }
      this.syncLiveWatchUi();
    };
    document.addEventListener('visibilitychange', this.handleDocVisibilityChange);
    if (typeof MutationObserver !== 'undefined') {
      this.journeyTabObserver = new MutationObserver(() => {
        if (this.isJourneyTabVisible()) {
          this.scheduleLiveWatchPoll();
        } else {
          this.clearLiveWatchTimer();
        }
        this.syncLiveWatchUi();
      });
      this.journeyTabObserver.observe(this.viewJourneyEl, {
        attributes: true,
        attributeFilter: ['hidden'],
      });
    }

    this.bindEvents();
    this.bindExportPopover();
    this.bindLiveWatch();
    this.syncHostCapabilities();
    this.syncLiveWatchUi();
  }

  /** 按当前宿主交互能力同步按钮文案 */
  syncHostCapabilities(): void {
    const label = this.bridge.canSendMessage() ? '✨ AI 串联业务路线' : '复制串联指令';
    this.btnAiDiscover.textContent = label;
    this.btnEmptyAi.textContent = label;
  }

  /** 控制业务路线视图左侧边栏折叠态 */
  setSidebarCollapsed(collapsed: boolean): void {
    this.workspaceEl.classList.toggle('sidebar-collapsed', collapsed);
  }

  /** 同步最新功能路线列表（供节点联动渲染、双向跳转与选择器使用） */
  setFeatureFlows(flows: BusinessFlow[]): void {
    this.featureFlows = flows;
    this.flowMap = new Map(flows.map((f) => [f.id, f]));
    if (this.activeJourney()) {
      this.renderActiveJourney({ preserveViewport: true });
    }
  }

  /** 切换工作区根目录时重置业务路线缓存与视图状态 */
  setActiveRoot(repoPath: string, activeGroup: WorkspaceGroup | null = null): void {
    const sameRoot = this.activeRepoPath === repoPath;
    const sameGroupVer =
      (this.activeGroup?.updatedAt || '') === (activeGroup?.updatedAt || '') &&
      (this.activeGroup?.folders.length || 0) === (activeGroup?.folders.length || 0);
    if (sameRoot && (!activeGroup || sameGroupVer)) return;

    this.activeRepoPath = repoPath;
    this.activeGroup = activeGroup;
    this.journeys = [];
    this.activeJourneyId = null;
    this.selectedNodeId = null;
    this.isEditingNode = false;
    this.editingJourneyMetaId = null;
    this.pendingFocus = null;
    this.snippetCache.clear();
    this.loadSeq += 1;
    // 切换项目后清空实时监听版本号基线，防止跨工作区沿用旧 revision
    this.lastAtlasRevisionKey = '';
    this.liveWatchBurstUntil = 0;
    this.clearLiveWatchTimer();
    this.exportPopover.hidePopover?.();
    this.syncNodeFinder(null);
    this.canvas.render(null);
    this.renderList();
    this.renderInspector();
    this.syncLiveWatchUi();
    if (this.isJourneyTabVisible()) {
      this.scheduleLiveWatchPoll();
    }
  }

  /** 激活「业务路线」Tab 时拉取最新数据并聚焦指定路线或节点 */
  async activate(options?: { journeyId?: string; nodeId?: string }): Promise<void> {
    if (options?.journeyId) {
      this.pendingFocus = { journeyId: options.journeyId, nodeId: options.nodeId };
    }
    this.canvas.fitView();
    await this.loadJourneys();
  }

  /** 外部直接请求定位到指定业务路线与环节 */
  focusJourneyNode(journeyId: string, nodeId?: string): void {
    this.pendingFocus = { journeyId, nodeId };
    if (this.journeys.some((j) => j.id === journeyId)) {
      this.applyPendingFocus();
      this.renderList();
      this.renderActiveJourney({ preserveViewport: false });
      if (nodeId) this.canvas.focusNode(nodeId);
    }
  }

  /** 切回工作台窗口或实时监听命中更新时静默拉取最新业务路线（仅数据确有变更时重绘并锁住视口） */
  async refreshSilently(opts: { fromLiveWatch?: boolean } = {}): Promise<void> {
    if (!this.activeRepoPath || this.isEditingNode || this.isRefreshingSilently) return;
    const targetRepo = this.activeRepoPath;
    const seq = this.loadSeq;
    this.isRefreshingSilently = true;
    try {
      const res = await this.bridge
        .callTool<{ journeys: BusinessJourney[] }>('app_list_business_journeys', {
          repoPath: targetRepo,
        })
        .catch(() => null);
      if (!res || seq !== this.loadSeq || this.isEditingNode) return;
      if (JSON.stringify(this.journeys) === JSON.stringify(res.journeys)) return;

      const prevCount = this.journeys.length;
      const prevListScroll = this.listEl.scrollTop;
      const prevInspectorScroll = this.inspectorEl.scrollTop;
      const prevJourneyId = this.activeJourneyId;
      const prevSelectedId = this.selectedNodeId;

      this.journeys = res.journeys;
      this.callbacks.onJourneysUpdated(this.journeys);
      this.ensureValidSelection();
      this.renderList();
      // 首次从空画布长出路线时自适应居中，其余实时生长场景保持当前视口不动
      this.renderActiveJourney({ preserveViewport: prevCount > 0 });

      this.listEl.scrollTop = prevListScroll;
      if (this.activeJourneyId === prevJourneyId && this.selectedNodeId === prevSelectedId) {
        this.inspectorEl.scrollTop = prevInspectorScroll;
      }
      if (opts.fromLiveWatch) {
        this.flashLiveWatchSynced();
      }
    } finally {
      this.isRefreshingSilently = false;
    }
  }

  private async loadJourneys(): Promise<void> {
    if (!this.activeRepoPath) return;
    const seq = ++this.loadSeq;
    const res = await this.bridge
      .callTool<{ journeys: BusinessJourney[] }>('app_list_business_journeys', {
        repoPath: this.activeRepoPath,
      })
      .catch(() => ({ journeys: [] }));
    if (seq !== this.loadSeq) return;

    this.journeys = res.journeys;
    this.callbacks.onJourneysUpdated(this.journeys);
    this.applyPendingFocus();
    this.ensureValidSelection();
    this.renderList();
    this.renderActiveJourney({ preserveViewport: false });
    if (this.selectedNodeId) {
      this.canvas.focusNode(this.selectedNodeId);
    }
    this.syncLiveWatchUi();
    this.scheduleLiveWatchPoll();
  }

  private applyPendingFocus(): void {
    if (!this.pendingFocus) return;
    const focus = this.pendingFocus;
    this.pendingFocus = null;
    const matched = this.journeys.find((j) => j.id === focus.journeyId);
    if (!matched) return;
    this.activeJourneyId = matched.id;
    this.isEditingNode = false;
    if (focus.nodeId && matched.nodes.some((n) => n.id === focus.nodeId)) {
      this.selectedNodeId = focus.nodeId;
    } else {
      this.selectedNodeId = null;
    }
  }

  private ensureValidSelection(): void {
    if (this.journeys.length === 0) {
      this.activeJourneyId = null;
      this.selectedNodeId = null;
      return;
    }
    const current = this.journeys.find((j) => j.id === this.activeJourneyId);
    if (!current) {
      this.activeJourneyId = this.journeys[0].id;
      this.selectedNodeId = null;
      this.isEditingNode = false;
      return;
    }
    if (this.selectedNodeId && !current.nodes.some((n) => n.id === this.selectedNodeId)) {
      this.selectedNodeId = null;
      this.isEditingNode = false;
    }
  }

  private activeJourney(): BusinessJourney | null {
    return this.journeys.find((j) => j.id === this.activeJourneyId) ?? null;
  }

  private filteredJourneys(): BusinessJourney[] {
    const kw = this.searchInput.value.trim().toLowerCase();
    return this.journeys.filter((j) => {
      if (this.categoryFilter !== 'all' && j.category !== this.categoryFilter) return false;
      if (!kw) return true;
      return (
        j.title.toLowerCase().includes(kw) ||
        j.description.toLowerCase().includes(kw) ||
        (j.entityName || '').toLowerCase().includes(kw) ||
        j.lanes.some((l) => l.label.toLowerCase().includes(kw)) ||
        j.nodes.some(
          (n) =>
            n.title.toLowerCase().includes(kw) ||
            n.summary.toLowerCase().includes(kw) ||
            (n.stateChange || '').toLowerCase().includes(kw),
        )
      );
    });
  }

  private renderList(): void {
    const staleJourneys = this.journeys.filter((j) => j.stale);
    this.btnSyncStale.hidden = staleJourneys.length === 0;
    if (staleJourneys.length > 0) {
      this.btnSyncStale.textContent = `🔄 同步变更 (${staleJourneys.length})`;
    }

    // 仅存在单一视角分类（如全部为主流程）时隐藏分类筛选栏，减少视觉噪音
    const distinctCats = new Set(this.journeys.map((j) => j.category));
    const showCatFilter = distinctCats.size > 1;
    this.catFilterBox.hidden = !showCatFilter;
    if (!showCatFilter && this.categoryFilter !== 'all') {
      this.categoryFilter = 'all';
      this.catButtons.forEach((b) =>
        b.setAttribute('aria-pressed', String(b.dataset.journeyCat === 'all')),
      );
    }

    const filtered = this.filteredJourneys();
    this.listEl.replaceChildren();

    if (filtered.length === 0) {
      // 复用选择器空提示样式渲染无匹配路线时的居中提示
      const empty = document.createElement('div');
      empty.className = 'journey-picker-empty';
      empty.textContent =
        this.journeys.length === 0
          ? '尚未梳理整体业务路线'
          : '没有匹配当前筛选条件的业务路线';
      this.listEl.appendChild(empty);
      return;
    }

    for (const j of filtered) {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = `journey-list-item${j.id === this.activeJourneyId ? ' active' : ''}`;

      const head = document.createElement('div');
      head.className = 'journey-item-head';
      const title = document.createElement('span');
      title.className = 'journey-item-title';
      title.textContent = j.title;
      head.appendChild(title);

      if (j.stale) {
        const dot = document.createElement('span');
        dot.className = 'journey-stale-pill';
        dot.textContent = '变更';
        dot.title = j.staleReason || '关联功能或直挂源码已变动';
        head.appendChild(dot);
      }
      item.appendChild(head);

      const meta = document.createElement('div');
      meta.className = 'journey-item-meta';
      const catSpan = document.createElement('span');
      catSpan.className = `journey-cat-badge cat-${j.category}`;
      catSpan.textContent = CATEGORY_LABELS[j.category];
      meta.appendChild(catSpan);

      if (j.entityName) {
        const entSpan = document.createElement('span');
        entSpan.className = 'journey-meta-chip';
        entSpan.textContent = j.entityName;
        meta.appendChild(entSpan);
      }

      const countSpan = document.createElement('span');
      countSpan.className = 'journey-meta-count';
      // 单泳道整体流程下只展示环节数；存在多条泳道时再附加角色/泳道数
      countSpan.textContent =
        j.lanes.length > 1 ? `${j.nodes.length}环节 · ${j.lanes.length}角色` : `${j.nodes.length}环节`;
      meta.appendChild(countSpan);

      item.appendChild(meta);
      item.addEventListener('click', () => {
        this.activeJourneyId = j.id;
        this.selectedNodeId = null;
        this.isEditingNode = false;
        this.renderList();
        this.renderActiveJourney({ preserveViewport: false });
      });
      this.listEl.appendChild(item);
    }
  }

  private renderActiveJourney(opts: { preserveViewport: boolean }): void {
    const journey = this.activeJourney();
    if (!journey) {
      this.emptyEl.hidden = false;
      this.graphTitle.textContent = '业务路线（整体业务流程）';
      this.graphSub.textContent = '从前置准备、发起上报、计划派单到执行验收的端到端整体流程';
      this.syncNodeFinder(null);
      this.canvas.render(null);
      this.renderInspector();
      return;
    }

    this.emptyEl.hidden = true;
    this.graphTitle.textContent = journey.title;
    const catText = CATEGORY_LABELS[journey.category];
    const entityText = journey.entityName ? ` · 核心实体：${journey.entityName}` : '';
    const laneText = journey.lanes.length > 1 ? ` · ${journey.lanes.length} 条泳道` : '';
    this.graphSub.textContent = `${catText}${entityText}${laneText} · ${journey.nodes.length} 个环节`;

    this.syncNodeFinder(journey);
    // 重绘前先抓取当前缩放/平移快照，并在渲染后显式恢复，彻底避免热刷新视口跳变
    const viewportSnap = opts.preserveViewport ? this.canvas.getViewportSnapshot() : null;
    this.canvas.render(
      journey,
      this.flowMap,
      this.selectedNodeId,
      opts.preserveViewport,
    );
    if (viewportSnap) {
      this.canvas.restoreViewportSnapshot(viewportSnap);
    }
    this.renderInspector();
  }

  /**
   * 同步业务路线节点查找器索引：
   * 合并节点标题、所属泳道、业务阶段(stage)、状态变化(stateChange)与关联功能卡片名称，
   * 支持按任意业务关键词秒级命中目标环节。
   */
  private syncNodeFinder(journey: BusinessJourney | null): void {
    if (!journey || journey.nodes.length === 0) {
      this.finderJourneyId = null;
      this.nodeFinder.setItems([], { visible: false, resetQuery: true });
      return;
    }

    const journeyChanged = this.finderJourneyId !== journey.id;
    this.finderJourneyId = journey.id;

    const laneLabelMap = new Map(journey.lanes.map((l) => [l.id, l.label]));
    const isDefaultSingleLane =
      journey.lanes.length === 1 && journey.lanes[0]?.label === '核心流程';

    const items: FinderItem[] = journey.nodes.map((node, idx) => {
      const laneLabel = laneLabelMap.get(node.laneId) || node.laneId;
      const stage = node.stage?.trim() || '';
      const stateChange = node.stateChange?.trim() || '';
      const linkedFlowTitles = (node.linkedFlowIds || [])
        .map((fid) => this.flowMap.get(fid)?.title?.trim() || '')
        .filter(Boolean);
      const kindLabel = node.nodeKind ? NODE_KIND_LABELS[node.nodeKind] : '业务环节';

      const contextParts = [`环节 ${idx + 1}`];
      if (laneLabel && (!isDefaultSingleLane || journey.lanes.length > 1)) {
        contextParts.push(laneLabel);
      }
      if (stateChange) {
        contextParts.push(`状态：${stateChange}`);
      }
      if (linkedFlowTitles.length > 0) {
        contextParts.push(`功能：${linkedFlowTitles.join('、')}`);
      }

      // 将多维语义字段拼入 searchText，保证搜阶段、状态、泳道或功能卡均能命中
      const searchParts = [
        node.title,
        laneLabel,
        stage,
        stateChange,
        ...linkedFlowTitles,
      ].filter(Boolean);

      return {
        id: node.id,
        title: node.title,
        badge: stage || kindLabel,
        context: contextParts.join(' · '),
        searchText: searchParts.join(' '),
      };
    });

    this.nodeFinder.setItems(items, {
      visible: true,
      resetQuery: journeyChanged,
    });
  }

  private setLayout(layout: SwimlaneLayout): void {
    this.btnFlowH.setAttribute('aria-pressed', String(layout === 'flow-horizontal'));
    this.btnFlowV.setAttribute('aria-pressed', String(layout === 'flow-vertical'));
    this.btnHorizontal.setAttribute('aria-pressed', String(layout === 'horizontal'));
    this.btnVertical.setAttribute('aria-pressed', String(layout === 'vertical'));
    this.canvas.setLayout(layout);
  }

  private renderInspector(): void {
    const journey = this.activeJourney();
    this.readPane.replaceChildren();

    if (!journey) {
      this.readPane.hidden = false;
      this.nodeForm.hidden = true;
      const card = document.createElement('div');
      card.className = 'biz-read-card';
      card.innerHTML =
        '<div class="biz-read-crumb">跨角色业务路线</div><h3 class="biz-read-title">选择或新建一条业务主线</h3><p class="biz-read-desc">这里把分散在各个模块的「功能路线」按角色/端泳道串成端到端主流程、实体生命周期或角色旅程。</p>';
      this.readPane.appendChild(card);
      return;
    }

    const selectedNode = this.selectedNodeId
      ? (journey.nodes.find((n) => n.id === this.selectedNodeId) ?? null)
      : null;

    if (this.isEditingNode && selectedNode) {
      this.readPane.hidden = true;
      this.nodeForm.hidden = false;
      this.populateNodeEditForm(journey, selectedNode);
      return;
    }

    this.readPane.hidden = false;
    this.nodeForm.hidden = true;

    if (!selectedNode) {
      this.renderJourneyOverviewCard(journey);
      return;
    }

    this.renderJourneyNodeCard(journey, selectedNode);
  }

  /** 渲染路线总览检查卡（未选中具体节点时显示） */
  private renderJourneyOverviewCard(journey: BusinessJourney): void {
    const card = document.createElement('div');
    card.className = 'biz-read-card';

    const head = document.createElement('div');
    head.className = 'biz-read-head';
    const titleBox = document.createElement('div');
    const crumb = document.createElement('div');
    crumb.className = 'biz-read-crumb';
    crumb.textContent = CATEGORY_LABELS[journey.category];
    const title = document.createElement('h3');
    title.className = 'biz-read-title';
    title.textContent = journey.title;
    titleBox.append(crumb, title);

    const actions = document.createElement('div');
    actions.className = 'biz-read-actions';

    const addNodeBtn = document.createElement('button');
    addNodeBtn.type = 'button';
    addNodeBtn.className = 'btn-xs btn-primary';
    addNodeBtn.textContent = '+ 添加环节';
    addNodeBtn.addEventListener('click', () => void this.addNewNodeToJourney(journey));

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'btn-xs';
    editBtn.textContent = '编辑';
    editBtn.addEventListener('click', () => this.openJourneyMetaModal(journey));

    const exportBtn = document.createElement('button');
    exportBtn.type = 'button';
    exportBtn.className = 'btn-xs';
    exportBtn.textContent = '导出';
    exportBtn.addEventListener('click', () => void this.exportJourney(journey.id));

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'btn-xs btn-text-danger';
    delBtn.textContent = '删除';
    delBtn.addEventListener('click', () => void this.deleteJourney(journey.id));

    actions.append(addNodeBtn, editBtn, exportBtn, delBtn);
    head.append(titleBox, actions);
    card.appendChild(head);

    const badgeRow = document.createElement('div');
    badgeRow.className = 'biz-badge-row';
    if (journey.entityName) {
      badgeRow.appendChild(this.createBadge(`核心实体：${journey.entityName}`, 'is-info'));
    }
    if (journey.lanes.length > 1) {
      badgeRow.appendChild(this.createBadge(`${journey.lanes.length} 条泳道`));
    }
    badgeRow.appendChild(this.createBadge(`${journey.nodes.length} 个环节`));
    if (journey.stale) {
      badgeRow.appendChild(this.createBadge('⚠️ 关联内容已变动', 'is-stale'));
    }
    card.appendChild(badgeRow);

    const desc = document.createElement('p');
    desc.className = 'biz-read-desc';
    desc.textContent = journey.description;
    card.appendChild(desc);

    if (journey.trigger || journey.outcome) {
      const metaList = document.createElement('div');
      metaList.className = 'journey-kv-box';
      if (journey.trigger) {
        const row = document.createElement('div');
        row.className = 'journey-kv-row';
        row.innerHTML = `<strong>触发起点：</strong>`;
        const val = document.createElement('span');
        val.textContent = journey.trigger;
        row.appendChild(val);
        metaList.appendChild(row);
      }
      if (journey.outcome) {
        const row = document.createElement('div');
        row.className = 'journey-kv-row';
        row.innerHTML = `<strong>预期终态：</strong>`;
        const val = document.createElement('span');
        val.textContent = journey.outcome;
        row.appendChild(val);
        metaList.appendChild(row);
      }
      card.appendChild(metaList);
    }

    if (journey.stale) {
      const banner = document.createElement('div');
      banner.className = 'biz-stale-banner';
      const msg = document.createElement('div');
      msg.className = 'biz-stale-msg';
      msg.textContent = journey.staleReason || '关联功能或直挂源码有更新，建议核对。';
      const btns = document.createElement('div');
      btns.className = 'biz-stale-actions';

      const syncBtn = document.createElement('button');
      syncBtn.type = 'button';
      syncBtn.className = 'btn-xs btn-primary';
      syncBtn.textContent = '✨ AI 增量同步';
      syncBtn.addEventListener('click', () => void this.dispatchSyncJourneys([journey]));
      btns.appendChild(syncBtn);

      if (journey.changedFiles && journey.changedFiles.length > 0) {
        const ackBtn = document.createElement('button');
        ackBtn.type = 'button';
        ackBtn.className = 'btn-xs btn-secondary';
        ackBtn.textContent = '刷新直挂指纹';
        ackBtn.addEventListener('click', () => void this.acknowledgeJourneyClean(journey.id));
        btns.appendChild(ackBtn);
      }
      banner.append(msg, btns);
      card.appendChild(banner);
    }

    // 泳道列表（仅在划分了多条泳道或非默认名称时展示，单默认通道下省去冗余占位）
    const isDefaultSingleLane =
      journey.lanes.length === 1 && journey.lanes[0].label === '核心流程';
    if (!isDefaultSingleLane) {
      const laneSec = document.createElement('div');
      laneSec.className = 'biz-read-section';
      const lTitle = document.createElement('div');
      lTitle.className = 'inspector-section-title';
      lTitle.textContent = `参与角色 / 泳道（${journey.lanes.length}）`;
      laneSec.appendChild(lTitle);
      const laneList = document.createElement('div');
      laneList.className = 'journey-lane-chips';
      for (const lane of journey.lanes) {
        const chip = document.createElement('div');
        chip.className = `journey-lane-chip lane-kind-${lane.kind || 'backend'}`;
        const nameSpan = document.createElement('strong');
        nameSpan.textContent = lane.label;
        const kindSpan = document.createElement('span');
        kindSpan.textContent = lane.kind ? LANE_KIND_LABELS[lane.kind] : '业务泳道';
        chip.append(nameSpan, kindSpan);
        if (lane.description) chip.title = lane.description;
        laneList.appendChild(chip);
      }
      laneSec.appendChild(laneList);
      card.appendChild(laneSec);
    }

    // 环节快速目录
    const nodeSec = document.createElement('div');
    nodeSec.className = 'biz-read-section';
    const nTitle = document.createElement('div');
    nTitle.className = 'inspector-section-title';
    nTitle.textContent = `业务环节清单（${journey.nodes.length}）`;
    nodeSec.appendChild(nTitle);

    const laneLabelMap = new Map(journey.lanes.map((l) => [l.id, l.label]));
    const changedSet = new Set(journey.changedNodeIds || []);
    journey.nodes.forEach((n, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'biz-step-summary-item';

      const t = document.createElement('div');
      t.className = 'biz-step-summary-title';
      t.textContent = `${idx + 1}. ${n.title}`;
      const d = document.createElement('div');
      d.className = 'biz-step-summary-desc';
      d.textContent = n.summary;
      btn.append(t, d);

      const tags = document.createElement('div');
      tags.className = 'biz-mini-tags';
      const addTag = (txt: string, cls = '') => {
        const s = document.createElement('span');
        s.className = `biz-mini-tag${cls ? ` ${cls}` : ''}`;
        s.textContent = txt;
        tags.appendChild(s);
      };
      addTag(laneLabelMap.get(n.laneId) || n.laneId);
      if (n.stateChange) addTag(n.stateChange);
      if (n.linkedFlowIds?.length) addTag(`🔗 ${n.linkedFlowIds.length} 功能`);
      if (changedSet.has(n.id)) addTag('变更', 'is-warn');
      btn.appendChild(tags);

      btn.addEventListener('click', () => {
        this.canvas.selectNode(n.id, true);
        this.canvas.focusNode(n.id);
      });
      nodeSec.appendChild(btn);
    });

    card.appendChild(nodeSec);
    this.readPane.appendChild(card);
  }

  /** 渲染单个业务环节的详情卡（含状态变化、关联功能卡跳转、直挂源码与上下游导航） */
  private renderJourneyNodeCard(journey: BusinessJourney, node: BusinessJourneyNode): void {
    const token = ++this.snippetRenderToken;
    const lane = journey.lanes.find((l) => l.id === node.laneId);
    const isStale = Boolean(journey.changedNodeIds?.includes(node.id));
    const card = document.createElement('div');
    card.className = 'biz-read-card';

    const head = document.createElement('div');
    head.className = 'biz-read-head';
    const titleBox = document.createElement('div');
    const crumb = document.createElement('div');
    crumb.className = 'biz-read-crumb';
    crumb.textContent = `${journey.title} · ${lane?.label || node.laneId}`;
    const title = document.createElement('h3');
    title.className = 'biz-read-title';
    title.textContent = node.title;
    titleBox.append(crumb, title);

    const actions = document.createElement('div');
    actions.className = 'biz-read-actions';

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'btn-xs';
    editBtn.textContent = '编辑';
    editBtn.addEventListener('click', () => {
      this.isEditingNode = true;
      this.renderInspector();
    });

    const attachBtn = document.createElement('button');
    attachBtn.type = 'button';
    attachBtn.className = 'btn-xs';
    attachBtn.textContent = '附带对话';
    attachBtn.addEventListener('click', () => this.attachNodeContext(node));

    actions.append(editBtn, attachBtn);
    if (journey.nodes.length > 1) {
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn-xs btn-text-danger';
      delBtn.textContent = '删除';
      delBtn.addEventListener('click', () => void this.deleteNodeFromJourney(journey, node.id));
      actions.appendChild(delBtn);
    }
    head.append(titleBox, actions);
    card.appendChild(head);

    const badgeRow = document.createElement('div');
    badgeRow.className = 'biz-badge-row';
    const kindLabel = node.nodeKind ? NODE_KIND_LABELS[node.nodeKind] : '业务环节';
    badgeRow.appendChild(this.createBadge(kindLabel, 'is-info'));
    if (node.stage) badgeRow.appendChild(this.createBadge(`阶段：${node.stage}`));
    if (node.confidence && CONFIDENCE_LABELS[node.confidence]) {
      const meta = CONFIDENCE_LABELS[node.confidence];
      badgeRow.appendChild(this.createBadge(meta.label, meta.cls));
    }
    if (isStale) {
      badgeRow.appendChild(this.createBadge('⚠️ 受源码变更影响', 'is-stale'));
    }
    card.appendChild(badgeRow);

    const desc = document.createElement('p');
    desc.className = 'biz-read-desc';
    desc.textContent = node.summary;
    card.appendChild(desc);

    if (node.stateChange) {
      const stateSec = document.createElement('div');
      stateSec.className = 'biz-read-section';
      const stTitle = document.createElement('div');
      stTitle.className = 'inspector-section-title';
      stTitle.textContent = '状态变化';
      const stBox = document.createElement('div');
      stBox.className = 'journey-state-box';
      stBox.textContent = node.stateChange;
      stateSec.append(stTitle, stBox);
      card.appendChild(stateSec);
    }

    if (node.rules && node.rules.length > 0) {
      const rSec = document.createElement('div');
      rSec.className = 'biz-detail-block';
      const rTitle = document.createElement('div');
      rTitle.className = 'inspector-section-title';
      rTitle.textContent = '流转规则与约束';
      const ul = document.createElement('ul');
      ul.className = 'biz-rules-list';
      for (const rule of node.rules) {
        const li = document.createElement('li');
        li.textContent = rule;
        ul.appendChild(li);
      }
      rSec.append(rTitle, ul);
      card.appendChild(rSec);
    }

    if (node.evidenceNote) {
      // 使用已定义的阅读备注样式块展示证据说明
      const note = document.createElement('div');
      note.className = 'biz-read-note';
      note.textContent = `证据备注：${node.evidenceNote}`;
      card.appendChild(note);
    }

    // 关联的功能路线卡片（点击直达功能路线视图定位）
    if (node.linkedFlowIds && node.linkedFlowIds.length > 0) {
      const linkSec = document.createElement('div');
      linkSec.className = 'biz-read-section';
      const lTitle = document.createElement('div');
      lTitle.className = 'inspector-section-title';
      lTitle.textContent = `关联功能路线（${node.linkedFlowIds.length}）`;
      linkSec.appendChild(lTitle);

      for (const fid of node.linkedFlowIds) {
        const flow = this.flowMap.get(fid);
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'journey-linked-flow-btn';
        if (flow) {
          const domainStr = flow.domainPath?.length ? flow.domainPath.join(' / ') : '未分组功能';
          const top = document.createElement('div');
          top.className = 'journey-linked-flow-top';
          const nameEl = document.createElement('strong');
          nameEl.textContent = flow.title;
          const jumpEl = document.createElement('span');
          jumpEl.className = 'journey-linked-jump';
          jumpEl.textContent = '查看功能 →';
          top.append(nameEl, jumpEl);

          const sub = document.createElement('div');
          sub.className = 'journey-linked-flow-sub';
          const status = flow.stale ? '⚠️ 源码已变 · ' : '';
          sub.textContent = `${status}${domainStr} · ${flow.steps.length} 步`;
          btn.append(top, sub);
          btn.addEventListener('click', () => this.callbacks.onJumpToFeatureFlow(flow.id));
        } else {
          btn.classList.add('is-missing');
          btn.textContent = `⚠️ 关联功能卡片缺失 (${fid})`;
          btn.disabled = true;
        }
        linkSec.appendChild(btn);
      }
      card.appendChild(linkSec);
    }

    // 直挂源码锚点与内联代码预览
    if (node.codeRefs && node.codeRefs.length > 0) {
      const codeSec = document.createElement('div');
      codeSec.className = 'biz-read-section';
      const cTitle = document.createElement('div');
      cTitle.className = 'inspector-section-title';
      cTitle.textContent = `直挂源码锚点（${node.codeRefs.length}）`;
      codeSec.appendChild(cTitle);
      for (const ref of node.codeRefs) {
        codeSec.appendChild(this.createCodeRefCard(ref, token));
      }
      card.appendChild(codeSec);
    }

    // 上下游流转跳转
    const incoming = journey.edges.filter((e) => e.to === node.id);
    const outgoing = journey.edges.filter((e) => e.from === node.id);
    if (incoming.length > 0 || outgoing.length > 0) {
      const navSec = document.createElement('div');
      navSec.className = 'biz-read-section';
      const nTitle = document.createElement('div');
      nTitle.className = 'inspector-section-title';
      nTitle.textContent = '上下游流转';
      navSec.appendChild(nTitle);

      const navList = document.createElement('div');
      navList.className = 'journey-nav-list';
      const nodeMap = new Map(journey.nodes.map((n) => [n.id, n]));

      for (const edge of incoming) {
        const src = nodeMap.get(edge.from);
        if (!src) continue;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'journey-nav-btn';
        btn.textContent = `← 来自：${src.title}${edge.label ? `（${edge.label}）` : ''}`;
        btn.addEventListener('click', () => {
          this.canvas.selectNode(src.id, true);
          this.canvas.focusNode(src.id);
        });
        navList.appendChild(btn);
      }
      for (const edge of outgoing) {
        const dst = nodeMap.get(edge.to);
        if (!dst) continue;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `journey-nav-btn${edge.kind === 'error' ? ' is-error' : ''}`;
        btn.textContent = `→ 流向：${dst.title}${edge.label ? `（${edge.label}）` : ''}`;
        btn.addEventListener('click', () => {
          this.canvas.selectNode(dst.id, true);
          this.canvas.focusNode(dst.id);
        });
        navList.appendChild(btn);
      }

      navSec.appendChild(navList);
      card.appendChild(navSec);
    }

    this.readPane.appendChild(card);
  }

  /** 创建与功能路线一致的状态胶囊徽章 */
  private createBadge(text: string, extraCls = ''): HTMLSpanElement {
    const span = document.createElement('span');
    span.className = `status-badge${extraCls ? ` ${extraCls}` : ''}`;
    span.textContent = text;
    return span;
  }

  /** 构建直挂源码锚点卡片：复用统一的单行截断标题、按钮组和内联代码滚动视口 */
  private createCodeRefCard(ref: BusinessCodeRef, renderToken: number): HTMLElement {
    const card = document.createElement('div');
    card.className = 'biz-code-card';

    const topRow = document.createElement('div');
    topRow.className = 'biz-code-top';
    const info = document.createElement('div');
    info.className = 'biz-code-info';
    // 符号名使用单行省略样式并保留 tooltip 完整文本
    const nameEl = document.createElement('div');
    nameEl.className = 'biz-code-symbol';
    nameEl.textContent = ref.symbolName;
    nameEl.title = ref.symbolName;
    // 文件路径与行号使用等宽截断副标题并保留 tooltip
    const locText = `${ref.filePath}${ref.line ? `:${ref.line}` : ''}`;
    const locEl = document.createElement('div');
    locEl.className = 'list-item-sub';
    locEl.textContent = locText;
    locEl.title = locText;
    info.append(nameEl, locEl);

    // 包裹按钮容器防止右侧按钮被长路径文本挤压变形
    const btns = document.createElement('div');
    btns.className = 'biz-code-btns';
    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'btn-xs btn-primary';
    openBtn.textContent = '打开源码';
    openBtn.addEventListener('click', () => {
      void this.callbacks.onOpenFileInEditor(ref.filePath, ref.line);
    });
    btns.appendChild(openBtn);
    topRow.append(info, btns);
    card.appendChild(topRow);

    // 外层分割边框 + 内层固定最大高度的独立滚动代码容器
    const snippetBox = document.createElement('div');
    snippetBox.className = 'biz-code-snippet-box';
    const snippetBody = document.createElement('div');
    snippetBody.className = 'biz-code-snippet-body';
    const loadingEl = document.createElement('div');
    loadingEl.className = 'snippet-placeholder';
    loadingEl.textContent = '正在加载源码片段…';
    snippetBody.appendChild(loadingEl);
    snippetBox.appendChild(snippetBody);
    card.appendChild(snippetBox);

    const cacheKey = `${this.activeRepoPath}::${ref.filePath}:${ref.line || 0}`;
    const cached = this.snippetCache.get(cacheKey);
    if (cached) {
      renderHighlightedSnippet(snippetBody, cached);
    } else if (this.activeRepoPath) {
      void this.bridge
        .callTool<CodeSnippetResult>('app_read_code_snippet', {
          repoPath: this.activeRepoPath,
          filePath: ref.filePath,
          ...(ref.line ? { targetLine: ref.line } : {}),
        })
        .then((snippet) => {
          this.snippetCache.set(cacheKey, snippet);
          if (renderToken === this.snippetRenderToken && snippetBody.isConnected) {
            renderHighlightedSnippet(snippetBody, snippet);
          }
        })
        .catch(() => {
          if (renderToken === this.snippetRenderToken && snippetBody.isConnected) {
            snippetBody.textContent = '';
            const emptyEl = document.createElement('div');
            emptyEl.className = 'snippet-placeholder';
            emptyEl.textContent = '无法加载该片段，点击上方「打开源码」查看';
            snippetBody.appendChild(emptyEl);
          }
        });
    }

    return card;
  }

  /** 填充右侧节点编辑表单（含关联功能路线多选与下游出边编辑） */
  private populateNodeEditForm(journey: BusinessJourney, node: BusinessJourneyNode): void {
    this.editTitle.value = node.title;
    this.editKind.value = node.nodeKind || 'action';
    this.editState.value = node.stateChange || '';
    this.editSummary.value = node.summary;
    this.editRules.value = (node.rules || []).join('\n');
    this.editCodeRefs.value = formatCodeRefsText(node.codeRefs);

    this.editLane.replaceChildren();
    for (const lane of journey.lanes) {
      const opt = document.createElement('option');
      opt.value = lane.id;
      opt.textContent = lane.label;
      this.editLane.appendChild(opt);
    }
    this.editLane.value = node.laneId;

    this.draftLinkedFlowIds = new Set(node.linkedFlowIds || []);
    this.editFlowFilter.value = '';
    this.renderFlowPickerList();

    this.editEdgesList.replaceChildren();
    const outgoing = journey.edges.filter((e) => e.from === node.id);
    for (const edge of outgoing) {
      this.appendEdgeEditorRow(journey, node.id, edge);
    }
  }

  private renderFlowPickerList(): void {
    const kw = this.editFlowFilter.value.trim().toLowerCase();
    this.editFlowPicker.replaceChildren();

    const matched = this.featureFlows.filter((f) => {
      if (!kw) return true;
      const domain = (f.domainPath || []).join('/');
      return (
        f.title.toLowerCase().includes(kw) ||
        domain.toLowerCase().includes(kw) ||
        f.description.toLowerCase().includes(kw)
      );
    });

    if (matched.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'journey-picker-empty';
      empty.textContent =
        this.featureFlows.length === 0
          ? '当前项目暂无已梳理的「功能路线」卡片，可直接挂源码锚点'
          : '没有匹配的功能路线';
      this.editFlowPicker.appendChild(empty);
      return;
    }

    for (const flow of matched.slice(0, 60)) {
      const label = document.createElement('label');
      label.className = 'journey-flow-pick-row';
      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.checked = this.draftLinkedFlowIds.has(flow.id);
      chk.addEventListener('change', () => {
        if (chk.checked) this.draftLinkedFlowIds.add(flow.id);
        else this.draftLinkedFlowIds.delete(flow.id);
      });
      const textWrap = document.createElement('span');
      textWrap.className = 'journey-flow-pick-text';
      const domainStr = flow.domainPath?.length ? `${flow.domainPath.join('/')} · ` : '';
      textWrap.textContent = `${domainStr}${flow.title}`;
      label.append(chk, textWrap);
      this.editFlowPicker.appendChild(label);
    }
  }

  private appendEdgeEditorRow(
    journey: BusinessJourney,
    sourceNodeId: string,
    edge?: BusinessJourneyEdge,
  ): void {
    const row = document.createElement('div');
    row.className = 'journey-edge-edit-row';

    const targetSelect = document.createElement('select');
    targetSelect.className = 'journey-edge-target';
    for (const n of journey.nodes) {
      if (n.id === sourceNodeId) continue;
      const opt = document.createElement('option');
      opt.value = n.id;
      opt.textContent = n.title;
      targetSelect.appendChild(opt);
    }
    if (edge?.to) targetSelect.value = edge.to;

    const labelInput = document.createElement('input');
    labelInput.type = 'text';
    labelInput.className = 'journey-edge-label';
    labelInput.placeholder = '流转条件（可选）';
    labelInput.value = edge?.label || '';

    const kindSelect = document.createElement('select');
    kindSelect.className = 'journey-edge-kind';
    for (const [k, txt] of Object.entries(EDGE_KIND_LABELS)) {
      const opt = document.createElement('option');
      opt.value = k;
      opt.textContent = txt;
      kindSelect.appendChild(opt);
    }
    kindSelect.value = edge?.kind || 'normal';

    const rmBtn = document.createElement('button');
    rmBtn.type = 'button';
    rmBtn.className = 'btn-xs btn-text-danger';
    rmBtn.textContent = '×';
    rmBtn.title = '移除此连线';
    rmBtn.addEventListener('click', () => row.remove());

    row.append(targetSelect, labelInput, kindSelect, rmBtn);
    this.editEdgesList.appendChild(row);
  }

  private openJourneyMetaModal(existing?: BusinessJourney): void {
    if (!this.activeRepoPath) {
      this.callbacks.showToast('请先选择或打开一个项目', 'error');
      return;
    }
    this.editingJourneyMetaId = existing?.id ?? null;
    this.modalMetaTitle.textContent = existing ? '编辑业务路线与泳道' : '新建跨角色业务路线';
    this.btnMetaSubmit.textContent = existing ? '保存修改' : '创建业务路线';

    this.metaTitle.value = existing?.title || '';
    const targetCat: BusinessJourneyCategory = existing?.category || 'main_flow';
    for (const radio of this.metaCategoryRadios) {
      radio.checked = radio.value === targetCat;
    }
    this.metaEntity.value = existing?.entityName || '';
    this.metaTrigger.value = existing?.trigger || '';
    this.metaOutcome.value = existing?.outcome || '';
    this.metaDesc.value = existing?.description || '';
    this.metaLanes.value = existing
      ? existing.lanes.length === 1 && existing.lanes[0].label === '核心流程'
        ? ''
        : existing.lanes
            .map(
              (l) => `${l.label} | ${l.kind || 'backend'}${l.description ? ` | ${l.description}` : ''}`,
            )
            .join('\n')
      : DEFAULT_LANES_TEMPLATE;

    this.modalMeta.showModal();
  }

  private async persistJourney(
    journey: BusinessJourney,
    overrides: Partial<{
      title: string;
      description: string;
      category: BusinessJourneyCategory;
      entityName?: string;
      trigger?: string;
      outcome?: string;
      lanes: BusinessJourneyLane[];
      nodes: BusinessJourneyNode[];
      edges: BusinessJourneyEdge[];
    }> = {},
  ): Promise<BusinessJourney> {
    const res = await this.bridge.callTool<{ journey: BusinessJourney }>(
      'app_save_business_journey',
      {
        id: journey.id,
        repoPath: this.activeRepoPath,
        title: overrides.title ?? journey.title,
        description: overrides.description ?? journey.description,
        category: overrides.category ?? journey.category,
        ...(overrides.entityName !== undefined
          ? overrides.entityName
            ? { entityName: overrides.entityName }
            : {}
          : journey.entityName
            ? { entityName: journey.entityName }
            : {}),
        ...(overrides.trigger !== undefined
          ? overrides.trigger
            ? { trigger: overrides.trigger }
            : {}
          : journey.trigger
            ? { trigger: journey.trigger }
            : {}),
        ...(overrides.outcome !== undefined
          ? overrides.outcome
            ? { outcome: overrides.outcome }
            : {}
          : journey.outcome
            ? { outcome: journey.outcome }
            : {}),
        tags: journey.tags,
        lanes: overrides.lanes ?? journey.lanes,
        nodes: overrides.nodes ?? journey.nodes,
        edges: overrides.edges ?? journey.edges,
      },
    );
    this.journeys = this.journeys.some((j) => j.id === res.journey.id)
      ? this.journeys.map((j) => (j.id === res.journey.id ? res.journey : j))
      : [res.journey, ...this.journeys];
    this.callbacks.onJourneysUpdated(this.journeys);
    return res.journey;
  }

  private async addNewNodeToJourney(journey: BusinessJourney): Promise<void> {
    const newId = `node-${Date.now().toString(36)}`;
    const newNode: BusinessJourneyNode = {
      id: newId,
      laneId: journey.lanes[0]?.id || 'lane-1',
      title: `环节 ${journey.nodes.length + 1}`,
      summary: '请补充该业务环节的处理说明、关联功能卡片或代码锚点',
      nodeKind: 'action',
    };
    const nextNodes = [...journey.nodes, newNode];
    const nextEdges = [...journey.edges];
    const prevLast = journey.nodes[journey.nodes.length - 1];
    if (prevLast) {
      nextEdges.push({ from: prevLast.id, to: newId, kind: 'normal' });
    }
    try {
      await this.persistJourney(journey, { nodes: nextNodes, edges: nextEdges });
      this.selectedNodeId = newId;
      this.isEditingNode = true;
      this.renderList();
      this.renderActiveJourney({ preserveViewport: true });
      this.canvas.focusNode(newId);
    } catch (err) {
      this.callbacks.showToast(err instanceof Error ? err.message : String(err), 'error');
    }
  }

  private async deleteNodeFromJourney(journey: BusinessJourney, nodeId: string): Promise<void> {
    const nextNodes = journey.nodes.filter((n) => n.id !== nodeId);
    if (nextNodes.length === 0) return;
    const nextEdges = journey.edges.filter((e) => e.from !== nodeId && e.to !== nodeId);
    try {
      await this.persistJourney(journey, { nodes: nextNodes, edges: nextEdges });
      this.selectedNodeId = null;
      this.isEditingNode = false;
      this.renderList();
      this.renderActiveJourney({ preserveViewport: true });
      this.callbacks.showToast('已删除该环节', 'info');
    } catch (err) {
      this.callbacks.showToast(err instanceof Error ? err.message : String(err), 'error');
    }
  }

  private async deleteJourney(journeyId: string): Promise<void> {
    try {
      await this.bridge.callTool('app_delete_business_journey', {
        repoPath: this.activeRepoPath,
        journeyId,
      });
      this.journeys = this.journeys.filter((j) => j.id !== journeyId);
      this.callbacks.onJourneysUpdated(this.journeys);
      this.selectedNodeId = null;
      this.isEditingNode = false;
      this.ensureValidSelection();
      this.renderList();
      this.renderActiveJourney({ preserveViewport: false });
      this.callbacks.showToast('已删除该条业务路线', 'info');
    } catch (err) {
      this.callbacks.showToast(err instanceof Error ? err.message : String(err), 'error');
    }
  }

  private async exportJourney(journeyId: string): Promise<void> {
    try {
      const res = await this.bridge.callTool<{ markdown: string; title: string }>(
        'app_export_business_journey_md',
        { repoPath: this.activeRepoPath, journeyId },
      );
      this.callbacks.onOpenExportModal(`导出业务路线 · ${res.title}`, res.markdown);
    } catch (err) {
      this.callbacks.showToast(err instanceof Error ? err.message : String(err), 'error');
    }
  }

  private async acknowledgeJourneyClean(journeyId: string): Promise<void> {
    try {
      const res = await this.bridge.callTool<AcknowledgeJourneysResult>(
        'app_ack_business_journeys',
        { repoPath: this.activeRepoPath, journeyIds: [journeyId] },
      );
      const item = res.acknowledged[0];
      await this.loadJourneys();
      if (item && item.stillStaleFlowIds.length > 0) {
        this.callbacks.showToast(
          '已刷新直挂源码指纹，但关联的功能路线仍有变更待同步',
          'info',
        );
      } else {
        this.callbacks.showToast('已刷新直挂源码指纹', 'success');
      }
    } catch (err) {
      this.callbacks.showToast(err instanceof Error ? err.message : String(err), 'error');
    }
  }

  private attachNodeContext(node: BusinessJourneyNode): void {
    const journey = this.activeJourney();
    if (!journey) return;
    const laneLabel = journey.lanes.find((l) => l.id === node.laneId)?.label || node.laneId;
    const flowTitles = (node.linkedFlowIds || [])
      .map((fid) => this.flowMap.get(fid)?.title)
      .filter(Boolean);
    const contextLines = [
      `[Dev Atlas 业务路线环节]`,
      `项目：${this.activeRepoPath}`,
      `路线：${journey.title} (${CATEGORY_LABELS[journey.category]})`,
      `泳道：${laneLabel}`,
      `环节：${node.title}`,
      ...(node.stateChange ? [`状态变化：${node.stateChange}`] : []),
      `说明：${node.summary}`,
      ...(flowTitles.length > 0 ? [`关联功能：${flowTitles.join('、')}`] : []),
    ];
    this.callbacks.onAttachReference({
      label: `业务环节: ${node.title}`,
      text: node.summary,
      context: contextLines.join('\n'),
    });
  }

  /** 派发 AI 串联生成端到端「整体业务路线」指令（强制整链连通，禁止碎片切块） */
  private async triggerAiDiscoverJourneys(): Promise<void> {
    if (!this.activeRepoPath) {
      this.callbacks.showToast('请先选择或打开一个项目', 'error');
      return;
    }
    const groupHint = this.activeGroup
      ? `（多文件夹组合「${this.activeGroup.name}」，成员：${this.activeGroup.folders.map((f) => `${f.alias} -> ${f.path}`).join('；')}）`
      : '';
    const hasFlows = this.featureFlows.length > 0;
    const hasOldJourneys = this.journeys.length > 0;
    const prompt = [
      `请用 Dev Atlas 为项目 \`${this.activeRepoPath}\`${groupHint} 梳理并保存端到端「整体业务路线」（不要切分成零散小块）：`,
      '',
      ...(hasFlows
        ? [
            `1. 当前项目已沉淀 ${this.featureFlows.length} 条功能路线，请先调用 \`atlas_list_business_flows(repoPath="${this.activeRepoPath}", compact=true)\` 与 \`atlas_project_overview(repoPath="${this.activeRepoPath}", includeRouteDetails=false)\` 读取全仓功能清单、菜单结构与前置依赖关系；`,
          ]
        : [
            `1. 先调用 \`atlas_project_overview(repoPath="${this.activeRepoPath}", includeRouteDetails=false)\` 与前端路由/菜单及核心入口（\`atlas_inspect_route\`），弄清系统核心业务脉络与菜单先后依赖；`,
          ]),
      '2. **核心串联铁律（整体优先、禁止分块）**：',
      '   - 必须从「系统怎么从头用到尾」梳理完整整体流程：**前置基础配置**（如机构/人员/队伍/预案/物资/建档）→ **业务发起/上报** → **处理计划/派单** → **作业/执行分流** → **验收/结算/归档闭环**；',
      '   - **跨菜单打通**：只要上下游存在基础数据依赖或单据/状态衔接，哪怕分属不同一级或二级菜单（例如「设备故障管理」与「作业管理」），必须串进**同一条完整整体流程**，严禁按菜单、微服务或角色拆成 8~10 条碎卡片；',
      '   - **数量克制**：单主线系统默认输出 **1 条完整全局业务流程**；确实存在互不重叠的独立大业务板块时，最多输出 **1~4 条整体大流程**（统一使用 `category: "main_flow"`），不要为凑分类拆分实体生命周期或角色旅程；',
      '   - **粒度反代码化**：每个节点代表一个菜单级/业务操作级大环节（如「故障上报」「故障处理计划」「委内/自主/委外作业工单」「故障验收」），严禁把单个接口内部的 `if/else` 校验或字段公式塞进业务路线（实现细节放在「功能路线」，通过 `linkedFlowIds` 挂载）；纯查询/列表菜单（如「故障查询」「工单查询」）不要打断主干，挂进对应操作环节即可；',
      '   - 用 `stage` 标出业务阶段（如「前置准备」「上报受理」「计划派单」「现场作业」「验收闭环」），`lanes` 与 `laneId` 可省略（系统自动归为统一整体流程；仅当确需切换泳道视角时再按业务阶段或角色选填）。',
      ...(hasOldJourneys
        ? [
            `3. 先调用 \`atlas_list_business_journeys(repoPath="${this.activeRepoPath}", compact=true)\` 检查旧的碎片化路线，确认后调用 \`atlas_save_business_journeys(repoPath="${this.activeRepoPath}", replaceExisting=true, journeys=[...])\` **一次性替换为整链业务流程**，完成后调用 \`open_dev_atlas(rootPath="${this.activeRepoPath}", tab="business")\` 展示。`,
          ]
        : [
            `3. 调用 \`atlas_save_business_journeys(repoPath="${this.activeRepoPath}", journeys=[...])\` 保存整体业务路线，完成后调用 \`open_dev_atlas(rootPath="${this.activeRepoPath}", tab="business")\` 展示。`,
          ]),
    ].join('\n');

    await this.sendOrCopyPrompt(
      prompt,
      '已派发 AI 整体业务流程串联指令',
      '复制下方指令发给对话即可生成整体业务流程',
    );
  }

  /** 派发 AI 增量同步受变更影响的业务路线 */
  private async dispatchSyncJourneys(targetJourneys: BusinessJourney[]): Promise<void> {
    if (!this.activeRepoPath || targetJourneys.length === 0) return;
    const lines = targetJourneys.map(
      (j, idx) =>
        `${idx + 1}. id: "${j.id}"｜「${j.title}」｜原因：${j.staleReason || '关联内容有变更'}`,
    );
    const prompt = [
      `请对项目 \`${this.activeRepoPath}\` 中受变更影响的 ${targetJourneys.length} 条「业务路线」执行局部增量核对：`,
      ...lines,
      '',
      '执行要求：',
      '1. 先调用 `atlas_list_business_journeys` 读取明细；若 `staleFlowIds` 非空，请同步检查对应功能路线（`atlas_list_business_flows`）并按需更新受影响功能卡与业务环节状态跃迁；',
      '2. 若流转逻辑或关联关系确有变化，务必携带原 `id` 调用 `atlas_save_business_journey` 原地修订；',
      '3. 若仅直挂源码调整且业务流转未变，在确认关联功能均为最新后调用 `atlas_ack_business_journeys` 刷新指纹。',
    ].join('\n');

    await this.sendOrCopyPrompt(
      prompt,
      `已派发 ${targetJourneys.length} 条业务路线增量核对任务`,
      '复制下方增量核对指令发给对话即可同步业务路线',
    );
  }

  private async sendOrCopyPrompt(
    prompt: string,
    toastMsg: string,
    fallbackTitle: string,
  ): Promise<void> {
    this.enterLiveWatchBurst();
    if (this.bridge.canSendMessage()) {
      const sent = await this.bridge.sendMessage(prompt);
      if (sent) {
        this.callbacks.showToast(toastMsg, 'success');
        return;
      }
    }
    this.callbacks.onOpenExportModal(fallbackTitle, prompt);
  }

  private bindEvents(): void {
    this.catButtons.forEach((btn) => {
      btn.addEventListener('click', () => {
        const cat = (btn.dataset.journeyCat || 'all') as CategoryFilter;
        this.categoryFilter = cat;
        this.catButtons.forEach((b) =>
          b.setAttribute('aria-pressed', String(b.dataset.journeyCat === cat)),
        );
        this.renderList();
      });
    });

    this.searchInput.addEventListener('input', () => this.renderList());

    this.btnFlowH.addEventListener('click', () => this.setLayout('flow-horizontal'));
    this.btnFlowV.addEventListener('click', () => this.setLayout('flow-vertical'));
    this.btnHorizontal.addEventListener('click', () => this.setLayout('horizontal'));
    this.btnVertical.addEventListener('click', () => this.setLayout('vertical'));
    this.btnZoomIn.addEventListener('click', () => this.canvas.zoomBy(1.2));
    this.btnZoomOut.addEventListener('click', () => this.canvas.zoomBy(0.82));
    this.btnFit.addEventListener('click', () => this.canvas.fitView());

    this.btnAiDiscover.addEventListener('click', () => void this.triggerAiDiscoverJourneys());
    this.btnEmptyAi.addEventListener('click', () => void this.triggerAiDiscoverJourneys());

    this.btnSyncStale.addEventListener('click', () => {
      const staleList = this.journeys.filter((j) => j.stale);
      void this.dispatchSyncJourneys(staleList);
    });

    this.btnExport.addEventListener('click', () => {
      const journey = this.activeJourney();
      if (!journey) {
        this.callbacks.showToast('请先选择一条业务路线', 'error');
        return;
      }
      void this.exportJourney(journey.id);
    });

    this.btnNew.addEventListener('click', () => this.openJourneyMetaModal());
    this.btnEmptyNew.addEventListener('click', () => this.openJourneyMetaModal());

    this.btnMetaCancel.addEventListener('click', () => this.modalMeta.close());
    this.metaForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (!this.activeRepoPath) return;
      const existing = this.editingJourneyMetaId
        ? this.journeys.find((j) => j.id === this.editingJourneyMetaId)
        : undefined;
      const checkedRadio = this.metaCategoryRadios.find((r) => r.checked);
      const category = (checkedRadio?.value || 'main_flow') as BusinessJourneyCategory;
      const lanes = parseLanesText(this.metaLanes.value, existing?.lanes);
      const laneIds = new Set(lanes.map((l) => l.id));

      const nextNodes: BusinessJourneyNode[] = existing
        ? existing.nodes.map((n) => ({
            ...n,
            laneId: laneIds.has(n.laneId) ? n.laneId : lanes[0].id,
          }))
        : [
            {
              id: 'node-1',
              laneId: lanes[0].id,
              title: '发起业务',
              summary: '请补充起始环节说明并关联功能卡片',
              nodeKind: 'start',
            },
            ...(lanes.length > 1
              ? [
                  {
                    id: 'node-2',
                    laneId: lanes[Math.min(2, lanes.length - 1)].id,
                    title: '核心处理与流转',
                    summary: '请补充后端处理规则与状态变化',
                    nodeKind: 'action' as const,
                  },
                ]
              : []),
          ];

      const nextEdges: BusinessJourneyEdge[] = existing
        ? existing.edges
        : nextNodes.length > 1
          ? [{ from: nextNodes[0].id, to: nextNodes[1].id, kind: 'normal' }]
          : [];

      try {
        const res = await this.bridge.callTool<{ journey: BusinessJourney }>(
          'app_save_business_journey',
          {
            ...(existing ? { id: existing.id } : {}),
            repoPath: this.activeRepoPath,
            title: this.metaTitle.value.trim(),
            description: this.metaDesc.value.trim() || '端到端跨角色业务路线',
            category,
            ...(this.metaEntity.value.trim() ? { entityName: this.metaEntity.value.trim() } : {}),
            ...(this.metaTrigger.value.trim() ? { trigger: this.metaTrigger.value.trim() } : {}),
            ...(this.metaOutcome.value.trim() ? { outcome: this.metaOutcome.value.trim() } : {}),
            lanes,
            nodes: nextNodes,
            edges: nextEdges,
          },
        );
        this.journeys = existing
          ? this.journeys.map((j) => (j.id === res.journey.id ? res.journey : j))
          : [res.journey, ...this.journeys];
        this.activeJourneyId = res.journey.id;
        this.selectedNodeId = null;
        this.isEditingNode = false;
        this.modalMeta.close();
        this.callbacks.onJourneysUpdated(this.journeys);
        this.renderList();
        this.renderActiveJourney({ preserveViewport: false });
        this.callbacks.showToast(
          existing ? '业务路线设置已更新' : '已创建整体业务路线',
          'success',
        );
      } catch (err) {
        this.callbacks.showToast(err instanceof Error ? err.message : String(err), 'error');
      }
    });

    this.editFlowFilter.addEventListener('input', () => this.renderFlowPickerList());

    this.btnAddEdge.addEventListener('click', () => {
      const journey = this.activeJourney();
      if (!journey || !this.selectedNodeId) return;
      if (journey.nodes.length < 2) {
        this.callbacks.showToast('当前路线只有一个环节，先添加新环节后再连线', 'info');
        return;
      }
      this.appendEdgeEditorRow(journey, this.selectedNodeId);
    });

    this.btnCancelNodeEdit.addEventListener('click', () => {
      this.isEditingNode = false;
      this.renderInspector();
    });

    this.nodeForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const journey = this.activeJourney();
      if (!journey || !this.selectedNodeId) return;
      const targetId = this.selectedNodeId;

      const rules = this.editRules.value
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      const linkedFlowIds = Array.from(this.draftLinkedFlowIds);
      const codeRefs = parseCodeRefsText(this.editCodeRefs.value);

      const nextNodes = journey.nodes.map((n) =>
        n.id === targetId
          ? {
              ...n,
              title: this.editTitle.value.trim() || n.title,
              laneId: this.editLane.value || n.laneId,
              nodeKind: (this.editKind.value || 'action') as BusinessJourneyNodeKind,
              stateChange: this.editState.value.trim() || undefined,
              summary: this.editSummary.value.trim() || n.summary,
              rules: rules.length > 0 ? rules : undefined,
              linkedFlowIds: linkedFlowIds.length > 0 ? linkedFlowIds : undefined,
              codeRefs: codeRefs.length > 0 ? codeRefs : undefined,
            }
          : n,
      );

      const editedOutgoing: BusinessJourneyEdge[] = [];
      this.editEdgesList.querySelectorAll('.journey-edge-edit-row').forEach((row) => {
        const to = (row.querySelector('.journey-edge-target') as HTMLSelectElement | null)?.value;
        const label = (
          row.querySelector('.journey-edge-label') as HTMLInputElement | null
        )?.value.trim();
        const kind = ((row.querySelector('.journey-edge-kind') as HTMLSelectElement | null)?.value ||
          'normal') as BusinessJourneyEdge['kind'];
        if (to) {
          editedOutgoing.push({
            from: targetId,
            to,
            ...(label ? { label } : {}),
            kind,
          });
        }
      });

      const preservedOtherEdges = journey.edges.filter((e) => e.from !== targetId);
      const nextEdges = [...preservedOtherEdges, ...editedOutgoing];

      try {
        await this.persistJourney(journey, { nodes: nextNodes, edges: nextEdges });
        this.isEditingNode = false;
        this.renderList();
        this.renderActiveJourney({ preserveViewport: true });
        this.callbacks.showToast('业务环节已保存', 'success');
      } catch (err) {
        this.callbacks.showToast(err instanceof Error ? err.message : String(err), 'error');
      }
    });
  }

  /** 绑定业务路线画布「导出图片」弹出面板（支持复制 SVG / 保存 SVG / 导出 2x PNG + CSP 降级） */
  private bindExportPopover(): void {
    const metaHintEl = this.exportPopover.querySelector<HTMLElement>('[data-export-meta]');
    const actionBtns = Array.from(
      this.exportPopover.querySelectorAll<HTMLButtonElement>('[data-export-action]'),
    );
    const destBtns = Array.from(
      this.exportPopover.querySelectorAll<HTMLButtonElement>('[data-export-dest]'),
    );
    let isExporting = false;

    const syncDestButtons = () => {
      for (const btn of destBtns) {
        btn.setAttribute('aria-pressed', String(btn.dataset.exportDest === this.exportDestination));
      }
    };

    const refreshPopoverState = () => {
      const meta = this.canvas.getExportMeta();
      if (metaHintEl) {
        metaHintEl.textContent = meta.hasContent
          ? `${Math.ceil(meta.worldW)}×${Math.ceil(meta.worldH)} px · 还原当前主题配色`
          : '当前暂无可导出的业务路线图';
      }
      for (const btn of actionBtns) {
        btn.disabled = isExporting || !meta.hasContent;
      }
      syncDestButtons();
    };

    this.exportPopover.addEventListener('toggle', (ev) => {
      const isOpen = (ev as ToggleEvent).newState === 'open';
      this.btnExportImg.setAttribute('aria-expanded', String(isOpen));
      if (!isOpen) return;
      refreshPopoverState();
      if (!CSS.supports('position-area: block-end')) {
        positionExportPopover(this.btnExportImg, this.exportPopover);
      }
    });

    for (const destBtn of destBtns) {
      destBtn.addEventListener('click', () => {
        const nextDest = destBtn.dataset.exportDest as CanvasExportDestination | undefined;
        if (!nextDest) return;
        this.exportDestination = nextDest;
        syncDestButtons();
      });
    }

    for (const actionBtn of actionBtns) {
      actionBtn.addEventListener('click', async () => {
        if (isExporting) return;
        const action = actionBtn.dataset.exportAction;
        if (!action) return;

        const meta = this.canvas.getExportMeta();
        if (!meta.hasContent) {
          this.callbacks.showToast('请先选择或创建包含环节的业务路线', 'info');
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
          const { svgText, width, height } = serializeStandaloneSvg(this.canvas.getSvgElement(), {
            title: meta.title,
            fallbackWidth: meta.worldW,
            fallbackHeight: meta.worldH,
          });

          if (action === 'copy-svg') {
            const copied = await this.copySvgText(svgText);
            if (copied) {
              this.callbacks.showToast(`已复制高清 SVG（${width}×${height}）到剪贴板`, 'success');
              this.exportPopover.hidePopover?.();
            } else {
              this.callbacks.showToast('当前环境限制剪贴板写入，请点击「保存 SVG 矢量图」', 'info');
            }
            return;
          }

          if (action === 'save-svg') {
            const displayPath = await this.persistExportedAsset('svg', svgText, meta.suggestedFileName);
            this.callbacks.showToast(`已保存高清 SVG：${displayPath}`, 'success');
            this.exportPopover.hidePopover?.();
            return;
          }

          if (action === 'save-png') {
            const pngDataUrl = await svgToPngBase64(svgText, width, height, 2);
            if (!pngDataUrl) {
              // 受严格 CSP 或 canvas taint 限制时，温和切换为矢量 SVG 落盘绝不报错
              const fallbackPath = await this.persistExportedAsset('svg', svgText, meta.suggestedFileName);
              this.callbacks.showToast(
                `当前环境限制浏览器位图转码，已为您切换为矢量 SVG 导出：${fallbackPath}`,
                'info',
              );
              this.exportPopover.hidePopover?.();
              return;
            }
            const displayPath = await this.persistExportedAsset(
              'png',
              pngDataUrl,
              meta.suggestedFileName,
            );
            this.callbacks.showToast(`已导出 2x 高清 PNG：${displayPath}`, 'success');
            this.exportPopover.hidePopover?.();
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

  /** 安全写入剪贴板，兼容 iframe 权限受限场景 */
  private async copySvgText(svgText: string): Promise<boolean> {
    try {
      await navigator.clipboard.writeText(svgText);
      return true;
    } catch {
      try {
        const ta = document.createElement('textarea');
        ta.value = svgText;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        ta.remove();
        return ok;
      } catch {
        return false;
      }
    }
  }

  /** 调用后端 app_save_exported_asset 落盘并返回路径展示字符串 */
  private async persistExportedAsset(
    format: 'svg' | 'png',
    content: string,
    fileName: string,
  ): Promise<string> {
    const result = await this.bridge.callTool<SaveExportedAssetResult>('app_save_exported_asset', {
      ...(this.activeRepoPath ? { rootPath: this.activeRepoPath } : {}),
      format,
      content,
      destination: this.exportDestination,
      fileName,
    });
    return result.relPath ? `${result.relPath}（${result.absPath}）` : result.absPath;
  }

  /** 绑定业务路线标题旁的实时监听开关（手动暂停 / 恢复） */
  private bindLiveWatch(): void {
    this.btnLiveWatch.addEventListener('click', () => {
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

  /** 判断业务路线页签与当前窗口是否均处于可见激活状态 */
  private isJourneyTabVisible(): boolean {
    return !this.viewJourneyEl.hidden && document.visibilityState === 'visible';
  }

  /** 触发 AI 串联/核对后立即进入 3.5 秒高频实时刷新窗口 */
  private enterLiveWatchBurst(durationMs = LIVE_WATCH_BURST_DURATION_MS): void {
    this.liveWatchPaused = false;
    this.liveWatchBurstUntil = Math.max(this.liveWatchBurstUntil, Date.now() + durationMs);
    this.syncLiveWatchUi();
    if (this.isJourneyTabVisible()) {
      this.scheduleLiveWatchPoll();
    }
  }

  /** 同步实时监听胶囊文案与视觉状态 */
  private syncLiveWatchUi(syncedJustNow = false): void {
    if (!this.activeRepoPath) {
      this.btnLiveWatch.hidden = true;
      return;
    }
    this.btnLiveWatch.hidden = false;
    const inBurst = !this.liveWatchPaused && Date.now() < this.liveWatchBurstUntil;
    this.btnLiveWatch.classList.toggle('is-paused', this.liveWatchPaused);
    this.btnLiveWatch.classList.toggle('is-active-burst', inBurst);
    if (syncedJustNow) {
      this.btnLiveWatch.classList.add('is-synced');
    }

    if (this.liveWatchPaused) {
      this.liveWatchLabel.textContent = '监听已暂停';
      this.btnLiveWatch.title = '自动实时同步已暂停，点击恢复检测 AI 串联写入';
      this.btnLiveWatch.setAttribute('aria-label', '实时监听已暂停，点击恢复自动同步');
    } else if (syncedJustNow) {
      this.liveWatchLabel.textContent = '已同步更新';
      this.btnLiveWatch.title = '检测到业务路线已更新并静默重绘（点击可暂停）';
      this.btnLiveWatch.setAttribute('aria-label', '已自动同步更新，点击暂停实时监听');
    } else if (inBurst) {
      this.liveWatchLabel.textContent = '自动同步中';
      this.btnLiveWatch.title = 'AI 串联活跃窗口：每 3.5 秒无感刷新业务路线（点击可暂停）';
      this.btnLiveWatch.setAttribute('aria-label', '自动同步中，点击暂停实时监听');
    } else {
      this.liveWatchLabel.textContent = '实时监听';
      this.btnLiveWatch.title = '正在轻量监听业务路线变更，点击可暂停自动刷新';
      this.btnLiveWatch.setAttribute('aria-label', '实时监听中，点击暂停自动同步');
    }
  }

  /** 热刷新成功时短暂闪烁已同步标识 */
  private flashLiveWatchSynced(): void {
    window.clearTimeout(this.liveWatchSyncedTimer);
    this.syncLiveWatchUi(true);
    this.liveWatchSyncedTimer = window.setTimeout(() => {
      this.btnLiveWatch.classList.remove('is-synced');
      this.syncLiveWatchUi(false);
    }, 1800);
  }

  private clearLiveWatchTimer(): void {
    if (this.liveWatchTimer !== undefined) {
      window.clearTimeout(this.liveWatchTimer);
      this.liveWatchTimer = undefined;
    }
  }

  private scheduleLiveWatchPoll(): void {
    this.clearLiveWatchTimer();
    this.syncLiveWatchUi();
    if (!this.activeRepoPath || this.liveWatchPaused || !this.isJourneyTabVisible()) {
      return;
    }
    const inBurst = Date.now() < this.liveWatchBurstUntil;
    const delayMs = inBurst ? LIVE_WATCH_BURST_INTERVAL_MS : LIVE_WATCH_IDLE_INTERVAL_MS;
    this.liveWatchTimer = window.setTimeout(() => {
      void this.runLiveWatchTick();
    }, delayMs);
  }

  /** 单轮轻量 revision 检查：发现变化时静默拉取最新路线并锁住视口位置 */
  private async runLiveWatchTick(): Promise<void> {
    this.liveWatchTimer = undefined;
    if (!this.activeRepoPath || this.liveWatchPaused || !this.isJourneyTabVisible()) {
      this.syncLiveWatchUi();
      return;
    }
    if (this.liveWatchInFlight || this.isRefreshingSilently || this.isEditingNode) {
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

      const nextKey = formatJourneyRevisionKey(rev);
      if (this.lastAtlasRevisionKey === '') {
        const curStale = this.journeys.filter((j) => j.stale).length;
        const statsChanged =
          rev.journeyStats.total !== this.journeys.length || rev.journeyStats.stale !== curStale;
        this.lastAtlasRevisionKey = nextKey;
        if (statsChanged || (Date.now() < this.liveWatchBurstUntil && rev.revision !== 'empty')) {
          await this.refreshSilently({ fromLiveWatch: true });
        }
      } else if (nextKey !== this.lastAtlasRevisionKey) {
        this.lastAtlasRevisionKey = nextKey;
        this.liveWatchBurstUntil = Math.max(this.liveWatchBurstUntil, Date.now() + 90_000);
        await this.refreshSilently({ fromLiveWatch: true });
      }
    } catch {
      // 忽略瞬时轮询错误
    } finally {
      this.liveWatchInFlight = false;
      this.scheduleLiveWatchPoll();
    }
  }

  /** 释放监听与画布资源 */
  dispose(): void {
    this.clearLiveWatchTimer();
    window.clearTimeout(this.liveWatchSyncedTimer);
    this.journeyTabObserver?.disconnect();
    document.removeEventListener('visibilitychange', this.handleDocVisibilityChange);
    this.canvas.dispose();
  }
}
