/**
 * 功能路线视图控制器（feature-view-controller.ts）
 * 职责：
 * 1. 管理视角三「功能路线」左侧功能目录树（AtlasTreeView）与节点查找器（BusinessNodeFinder）；
 * 2. 管理功能思维导图（BusinessMindMap）渲染、展开层级切换与全局覆盖率进度条；
 * 3. 管理右侧纯阅读卡、内联源码预览、极简步骤编辑表单、新建功能与项目业务概览弹窗；
 * 4. 管理功能手册导出、AI 梳理/断点续挖/增量同步派发及 P2-3 实时生长轮询（Live Watch）。
 */

import type {
  AtlasRevisionResult,
  BusinessCodeRef,
  BusinessFlow,
  BusinessFlowStep,
  BusinessJourney,
  CodeSnippetResult,
  DevAtlasTab,
  ProjectBusinessOverview,
  ProjectInfo,
  ProjectModuleNote,
  WorkspaceGroup,
} from '../shared/protocol.js';
import {
  computeFlowProgress,
  copyTextToClipboard,
  el,
  isFlowOutline,
  positionPopoverNearTrigger,
  type AtlasContextTarget,
} from './atlas-context-menu.js';
import { AtlasTreeView } from './atlas-tree.js';
import type { AppBridge } from './bridge.js';
import { BusinessNodeFinder } from './business-node-finder.js';
import type { CanvasExportMeta } from './canvas-viewport.js';
import type { SymbolTarget } from './code-view-controller.js';
import { renderHighlightedSnippet } from './highlight.js';
import {
  BusinessMindMap,
  buildBusinessMindMapTree,
  type MindMapNode,
} from './mindmap-canvas.js';

/** 业务思维导图支持的四个预设展开层级 */
type BizExpandLevel = 'top-domains' | 'sub-domains' | 'flows' | 'steps';

/** 顶栏视图层级按钮展示态（包含节点手动局部展开时的自定义态） */
type BizExpandLevelDisplay = BizExpandLevel | 'custom';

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

/** 功能路线视图控制器向协调门面读取状态与触发跨视图协作的窄接口 */
export interface FeatureViewHost {
  getActiveRepoPath: () => string;
  getActiveGroup: () => WorkspaceGroup | null;
  refreshProjects: () => Promise<ProjectInfo[]>;
  onFlowsUpdated?: (flows: BusinessFlow[]) => void;
  onSwitchTab: (tab: DevAtlasTab) => Promise<void>;
  onOpenFileInEditor: (relPath: string, line?: number) => Promise<void>;
  onJumpToBusinessJourney?: (journeyId: string, nodeId?: string) => void;
  openSymbolInCodeTab: (target: SymbolTarget) => void;
  openExportModal: (title: string, markdown: string) => void;
  openContextMenu: (target: AtlasContextTarget, ev: MouseEvent) => void;
  showToast: (message: string, kind?: 'info' | 'success' | 'error') => void;
}

/**
 * 功能路线视图控制器：
 * 负责功能目录树、思维导图、覆盖率进度条、纯阅读卡、步骤编辑器及 AI 梳理/实时生长轮询。
 */
export class FeatureViewController {
  private readonly bridge: AppBridge;
  private readonly host: FeatureViewHost;

  private businessFlows: BusinessFlow[] = [];
  private businessJourneys: BusinessJourney[] = [];
  private bizFlowsLoadedForRepo = '';
  private businessLoadSeq = 0;
  private projectOverview: ProjectBusinessOverview | null = null;
  private editingFlowMetaId: string | null = null;
  private bizSnippetRenderToken = 0;
  private readonly bizSnippetCache = new Map<string, CodeSnippetResult>();
  private selectedBizNodeId = 'root';
  private expandedBizNodes = new Set<string>();
  private bizExpandedInitialized = false;
  private isEditingBizStep = false;
  /** 防止切回工作台触发并发静默刷新 */
  private isRefreshingBizFlows = false;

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

  private readonly bizTree: AtlasTreeView;
  private readonly bizMindMap: BusinessMindMap;
  private readonly bizNodeFinder: BusinessNodeFinder;

  // 关键 DOM 引用
  private readonly bizWorkspace = el<HTMLDivElement>('biz-workspace');
  private readonly viewBusinessEl = el<HTMLElement>('view-business');
  private readonly bizInspectorEl = el<HTMLElement>('biz-inspector');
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

  // 新建/编辑业务功能弹窗 DOM
  private readonly modalNewFlow = el<HTMLDialogElement>('modal-new-flow');
  private readonly modalNewFlowTitle = el<HTMLHeadingElement>('modal-new-flow-title');
  private readonly newFlowForm = el<HTMLFormElement>('new-flow-form');
  private readonly newFlowTitle = el<HTMLInputElement>('new-flow-title');
  private readonly newFlowDomain = el<HTMLInputElement>('new-flow-domain');
  private readonly newFlowEntry = el<HTMLInputElement>('new-flow-entry');
  private readonly newFlowDesc = el<HTMLTextAreaElement>('new-flow-desc');
  private readonly btnNewFlowCancel = el<HTMLButtonElement>('btn-new-flow-cancel');
  private readonly btnNewFlowSubmit = el<HTMLButtonElement>('btn-new-flow-submit');

  // 项目业务概览弹窗 DOM
  private readonly modalProjectOverview = el<HTMLDialogElement>('modal-project-overview');
  private readonly projectOverviewForm = el<HTMLFormElement>('project-overview-form');
  private readonly ovSummary = el<HTMLInputElement>('ov-summary');
  private readonly ovProblem = el<HTMLTextAreaElement>('ov-problem');
  private readonly ovActors = el<HTMLInputElement>('ov-actors');
  private readonly ovModules = el<HTMLTextAreaElement>('ov-modules');
  private readonly btnOverviewCancel = el<HTMLButtonElement>('btn-overview-cancel');

  constructor(bridge: AppBridge, host: FeatureViewHost) {
    this.bridge = bridge;
    this.host = host;

    this.bizTree = new AtlasTreeView(this.bizList);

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
        this.host.openContextMenu({ source: 'biz-mindmap', node }, ev);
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
        this.host.showToast('已清除左侧目录筛选，显示目标节点');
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
    this.bindLiveWatch();
    this.syncLiveWatchUi();
  }

  /** 为导出面板提供功能思维导图 SVG 元素与世界包围盒信息 */
  getExportTarget(): {
    triggerBtn: HTMLButtonElement;
    popoverEl: HTMLDivElement & { hidePopover?: () => void };
    getCanvas: () => { svgEl: SVGSVGElement; meta: CanvasExportMeta };
  } {
    return {
      triggerBtn: this.btnBizExportImg,
      popoverEl: this.bizExportPopover,
      getCanvas: () => ({
        svgEl: this.bizMindMap.getSvgElement(),
        meta: this.bizMindMap.getExportMeta(),
      }),
    };
  }

  /** 返回当前内存中的功能路线列表（供右键菜单与外部状态检查） */
  getBusinessFlows(): BusinessFlow[] {
    return this.businessFlows;
  }

  /** 返回当前项目的业务概览信息 */
  getProjectOverview(): ProjectBusinessOverview | null {
    return this.projectOverview;
  }

  /** 根据宿主能力更新 AI 梳理按钮文案 */
  syncHostCapabilities(): void {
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

  /** 控制功能路线侧边栏折叠状态 */
  setSidebarCollapsed(collapsed: boolean): void {
    this.bizWorkspace.classList.toggle('sidebar-collapsed', collapsed);
  }

  /** 切换工作区根目录时重置功能路线缓存、展开状态与实时生长基线 */
  resetForRootChange(): void {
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
    this.bizTree.resetExpanded();
    this.bizMindMap.render(null);
    this.bizLevelPopover.hidePopover?.();
    this.bizExportPopover.hidePopover?.();
    // 切换工作区时重置实时生长基线与活跃窗口，避免跨项目误比对版本号
    this.lastAtlasRevisionKey = '';
    this.liveWatchBurstUntil = 0;
    this.clearLiveWatchTimer();
    this.syncExpandLevelControl();
    this.syncBusinessCoverageUi();
    this.syncLiveWatchUi();
    if (this.isFeatureTabVisible()) {
      this.scheduleLiveWatchPoll();
    }
  }

  /** 当当前项目被彻底删除（含业务资产）时清空功能路线导图 */
  resetAfterFullProjectDelete(): void {
    this.businessJourneys = [];
    this.commitBusinessFlows([]);
    this.projectOverview = null;
    this.expandedBizNodes.clear();
    this.bizExpandedInitialized = false;
    this.selectedBizNodeId = 'root';
    this.isEditingBizStep = false;
    this.rebuildAndRenderMindMap({ preserveViewport: false });
  }

  /** 激活「功能路线」页签并加载当前项目功能思维导图 */
  async activate(): Promise<void> {
    this.bizMindMap.fitView();
    await this.loadBusinessFlows();
  }

  /** 确保已为当前项目加载过功能路线列表（供业务路线 Tab 联动选择器复用） */
  async ensureLoaded(): Promise<BusinessFlow[]> {
    const activeRepoPath = this.host.getActiveRepoPath();
    if (activeRepoPath && this.bizFlowsLoadedForRepo !== activeRepoPath) {
      await this.loadBusinessFlows();
    }
    return this.businessFlows;
  }

  /** 切回工作台或实时监听命中更新时静默刷新功能路线，仅在数据确有变动时重绘并锁住视口与阅读位置 */
  async refreshSilently(opts: { fromLiveWatch?: boolean } = {}): Promise<void> {
    const activeRepoPath = this.host.getActiveRepoPath();
    if (!activeRepoPath || this.isEditingBizStep || this.isRefreshingBizFlows) return;
    const targetRepo = activeRepoPath;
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
    void this.host.onSwitchTab('feature');
  }

  /** 触发 AI 梳理/续挖/同步后立即切入 3.5 秒高频实时生长窗口 */
  enterLiveWatchBurst(durationMs = LIVE_WATCH_BURST_DURATION_MS): void {
    this.liveWatchPaused = false;
    this.liveWatchBurstUntil = Math.max(this.liveWatchBurstUntil, Date.now() + durationMs);
    this.syncLiveWatchUi();
    if (this.isFeatureTabVisible()) {
      this.scheduleLiveWatchPoll();
    }
  }

  /** 收集指定业务域路径下的所有业务功能 */
  flowsUnderDomain(domainPath: string[]): BusinessFlow[] {
    const prefix = domainPath.join('/');
    return this.businessFlows.filter((f) => {
      const segs =
        Array.isArray(f.domainPath) && f.domainPath.length > 0 ? f.domainPath : ['未分组业务'];
      const full = segs.join('/');
      return full === prefix || full.startsWith(`${prefix}/`);
    });
  }

  /** 响应右键菜单中的「AI 补全/深挖」操作 */
  async dispatchDeepenTarget(target: AtlasContextTarget): Promise<void> {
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

  /** 更新内存中的功能路线并同步通知联动视图 */
  private commitBusinessFlows(flows: BusinessFlow[]): void {
    this.businessFlows = flows;
    this.host.onFlowsUpdated?.(flows);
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
    const activeGroup = this.host.getActiveGroup();
    if (activeGroup) return activeGroup.name;
    const clean = this.host.getActiveRepoPath().replace(/[\\/]+$/, '');
    return clean.split('/').pop() || clean || '当前项目';
  }

  private async loadBusinessFlows(): Promise<void> {
    const activeRepoPath = this.host.getActiveRepoPath();
    if (!activeRepoPath) return;
    const targetRepo = activeRepoPath;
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

  /** 打开编辑项目业务概览弹窗 */
  private openOverviewModal(): void {
    if (!this.host.getActiveRepoPath()) {
      this.host.showToast('请先选择或打开一个项目', 'error');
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
          Array.isArray(f.domainPath) && f.domainPath.length > 0 ? f.domainPath : ['未分组业务'];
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
        Array.isArray(flow.domainPath) && flow.domainPath.length > 0 ? flow.domainPath : ['未分组业务'];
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
    stats: ReturnType<FeatureViewController['collectBizHierarchyStats']>,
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

  /** 统一派发 AI 指令，并在不支持直接发消息的独立视图中自动弹窗复制兜底 */
  private async sendAiPromptOrCopy(
    prompt: string,
    toastMsg: string,
    fallbackModalTitle: string,
  ): Promise<void> {
    this.enterLiveWatchBurst();
    if (this.bridge.canSendMessage()) {
      try {
        const sent = await this.bridge.sendMessage(prompt);
        if (sent) {
          this.host.showToast(toastMsg, 'success');
          return;
        }
      } catch {
        // 发送失败时降级到剪贴板+弹窗，确保不丢失生成好的指令
      }
    }
    await copyTextToClipboard(
      prompt,
      '当前宿主不支持直接发送消息，已复制任务指令',
      this.host.showToast,
    );
    this.host.openExportModal(fallbackModalTitle, prompt);
  }

  /** 派发全自动「断点续挖」任务：从意外中断处领取全部残余待挖模块直至 100% 完成（支持并发上限 3 / 自动降级串行） */
  private async dispatchDeepenNextBatch(includeAudit = false): Promise<void> {
    const activeRepoPath = this.host.getActiveRepoPath();
    if (!activeRepoPath) return;
    const outlineFlows = this.businessFlows.filter(isFlowOutline);
    if (outlineFlows.length === 0) {
      const prompt = [
        `请用 Dev Atlas 对项目 \`${activeRepoPath}\` 做一次全仓漏项核查与补齐：`,
        `1. 调用 \`atlas_project_overview(repoPath="${activeRepoPath}", includeRouteDetails=false)\` 对照 \`moduleBuckets\` 中的 \`uncoveredEntries\` 与 \`frontendPages\`；`,
        '2. 若发现遗漏模块或纯前端功能页面，先用 `atlas_save_business_outlines` 补全登记，再通过 `atlas_get_module_workpack` 领取并按 `clusteredFiles` 读源码，调用 `atlas_save_business_flows` 批量升级为 `detailed`（已深挖路线绝不重复覆盖）；',
        `3. 完成后调用 \`open_dev_atlas(rootPath="${activeRepoPath}", tab="feature")\` 并汇报核查对账结果。`,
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
      `请用 Dev Atlas 对项目 \`${activeRepoPath}\` 执行全自动「断点续挖」（上次梳理意外中断，当前共残留 ${outlineFlows.length} 条未完成骨架，分布：${domainSummary}），必须全部续挖至 \`outline === 0\`：`,
      ...(includeAudit
        ? [
            `1. 先调用 \`atlas_project_overview(repoPath="${activeRepoPath}", includeRouteDetails=false)\` 与 \`atlas_list_business_flows(repoPath="${activeRepoPath}", compact=true)\` 核对 \`moduleBuckets\` 与 \`frontendPages\` 是否有漏登项；若有漏项先用 \`atlas_save_business_outlines\` 补齐，并读取已保存 \`overview\` 形成简短「全局共识卡」；`,
          ]
        : [
            `1. 先调用 \`atlas_get_module_workpack(repoPath="${activeRepoPath}")\` 读取全部剩余 \`pendingDomains\` 与已保存 \`overview\`（作为「全局共识卡」）；`,
          ]),
      '2. 支持子代理编排的宿主，按模块派发干净上下文子代理（**每批并发上限 3 个**，遇到限流或单线程宿主自动降级为逐模块串行循环）；',
      '3. 每个模块按 `atlas_get_module_workpack` 提供的 `clusteredFiles` 聚类读透原汁原味源码，结合 `atlas_inspect_route` 补齐步骤、`dataSources`、`inputs`、`outputs`、`formula`、`rules`、`uiEffect`、`codeRefs` 与 `confidence`，务必携带原 `id` 批量调用 `atlas_save_business_flows` 升级落盘；',
      `4. 全部完成后调用 \`atlas_list_business_flows(repoPath="${activeRepoPath}", compact=true)\` 核验 \`stats.outline === 0\`，执行跨模块缝合验收，最后调用 \`open_dev_atlas(rootPath="${activeRepoPath}", tab="feature")\` 并输出完整【模块覆盖对账表】。`,
    ].join('\n');

    await this.sendAiPromptOrCopy(
      prompt,
      `已派发「断点续挖」任务（共 ${outlineFlows.length} 项待补全至 100%）`,
      'AI 全自动断点续挖指令',
    );
  }

  /** 派发单模块全量补全与源码深挖任务（按 clusteredFiles 聚类读源码并批量落盘） */
  private async dispatchDeepenDomain(domainPath: string[]): Promise<void> {
    const activeRepoPath = this.host.getActiveRepoPath();
    if (!activeRepoPath) return;
    const domainStr = domainPath.join('/');
    const domainFlows = this.flowsUnderDomain(domainPath);
    const pending = domainFlows.filter(isFlowOutline);
    const done = domainFlows.filter((f) => !isFlowOutline(f));

    const prompt = [
      `请用 Dev Atlas 为项目 \`${activeRepoPath}\` 彻底补全并深挖业务模块「${domainStr}」：`,
      `当前模块进度：已深挖 ${done.length} 条，待深挖 ${pending.length} 条。`,
      '',
      '执行步骤：',
      `1. 先调用 \`atlas_project_overview(repoPath="${activeRepoPath}", moduleFilter="${domainPath[domainPath.length - 1] || domainStr}")\` 与 \`atlas_get_module_workpack(repoPath="${activeRepoPath}", domain="${domainStr}", detailLevel="all")\` 核查本模块是否还有遗漏的路由、前端页面或后台任务；若有漏项先调 \`atlas_save_business_outlines\` 补齐骨架；`,
      `2. 再调用 \`atlas_get_module_workpack(repoPath="${activeRepoPath}", domain="${domainStr}")\` 领取待深挖条目，优先按 \`clusteredFiles\` 聚类一次性通读共享源码并结合 \`atlas_inspect_route\` 核实跨端调用，写清 \`dataSources\`、\`inputs\`、\`outputs\`、\`formula\`、\`rules\`、\`uiEffect\`、\`codeRefs\` 与 \`confidence\`；`,
      '3. 务必携带原有 `id` 调用 `atlas_save_business_flows` 批量升级为 `detailed`（若 `hasMoreInDomain` 为 true 则继续领下一批直至本模块 `outline` 清零）；',
      `4. 全部完成后调用 \`open_dev_atlas(rootPath="${activeRepoPath}", tab="feature")\` 并汇报本模块最终完成率。`,
    ].join('\n');

    await this.sendAiPromptOrCopy(
      prompt,
      `已派发「${domainStr}」模块全量补全与深挖任务`,
      `模块深挖指令 · ${domainStr}`,
    );
  }

  /** 派发单条待深挖骨架的源码深挖任务（携带原 id 升级为 detailed） */
  private async dispatchDeepenFlow(flow: BusinessFlow): Promise<void> {
    const activeRepoPath = this.host.getActiveRepoPath();
    if (!activeRepoPath) return;
    const domainStr = (flow.domainPath || ['未分组业务']).join('/');
    const refHint = (flow.entryRefs || [])
      .map((r) => `${r.filePath}${r.line ? `:${r.line}` : ''} (${r.symbolName})`)
      .join('、');

    const prompt = [
      `请用 Dev Atlas 为项目 \`${activeRepoPath}\` 深挖以下待细化功能卡片并升级为已深挖（detailed）：`,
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

  /** 派发局部增量同步任务：只核对源码已变更的业务条目与步骤，严禁全仓重生成 */
  private async dispatchIncrementalSync(targetFlows: BusinessFlow[]): Promise<void> {
    const activeRepoPath = this.host.getActiveRepoPath();
    if (!activeRepoPath || targetFlows.length === 0) return;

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
      `请对项目 \`${activeRepoPath}\` 中源码已变更的 ${targetFlows.length} 条业务路线执行「局部增量同步」（严禁全仓重生成或覆盖无关业务）：`,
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
        this.enterLiveWatchBurst();
        this.host.showToast(
          `已派发 ${targetFlows.length} 条业务的局部增量同步任务`,
          'success',
        );
        return;
      }
    }

    this.enterLiveWatchBurst();
    this.host.openExportModal('复制下方局部增量同步指令发给对话即可更新', prompt);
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
      this.host.showToast('已刷新源码指纹，标记为最新', 'success');
    } catch (err) {
      this.host.showToast(err instanceof Error ? err.message : String(err), 'error');
    }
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
      void this.host.onOpenFileInEditor(ref.filePath, ref.line);
    });

    const graphBtn = document.createElement('button');
    graphBtn.type = 'button';
    graphBtn.className = 'btn btn-ghost btn-xs';
    graphBtn.textContent = '代码图';
    graphBtn.addEventListener('click', () => {
      void this.host.onSwitchTab('code');
      this.host.openSymbolInCodeTab({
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
      const activeRepoPath = this.host.getActiveRepoPath();
      if (loaded || !activeRepoPath || !ref.filePath) return;
      const cacheKey = `${activeRepoPath}::${ref.filePath}::${ref.line || 0}`;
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
          repoPath: activeRepoPath,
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
      repoPath: this.host.getActiveRepoPath(),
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
            { repoPath: this.host.getActiveRepoPath(), flowId: flow.id },
          );
          this.host.openExportModal(`导出文档 · ${res.title}`, res.markdown);
        } catch (err) {
          this.host.showToast(err instanceof Error ? err.message : String(err), 'error');
        }
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn-xs btn-text-danger';
      delBtn.textContent = '删除';
      delBtn.addEventListener('click', async () => {
        try {
          await this.bridge.callTool('app_delete_business_flow', {
            repoPath: this.host.getActiveRepoPath(),
            flowId: flow.id,
          });
          this.commitBusinessFlows(this.businessFlows.filter((f) => f.id !== flow.id));
          this.expandedBizNodes.delete(`flow:${flow.id}`);
          this.selectedBizNodeId = 'root';
          this.rebuildAndRenderMindMap({ preserveViewport: false });
          await this.host.refreshProjects();
          this.host.showToast('已删除该条业务', 'info');
        } catch (err) {
          this.host.showToast(err instanceof Error ? err.message : String(err), 'error');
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
      const referencingNodes: Array<{
        journey: BusinessJourney;
        nodeTitle: string;
        nodeId: string;
      }> = [];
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
            this.host.onJumpToBusinessJourney?.(item.journey.id, item.nodeId);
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

  /** 绑定功能路线工具栏、视图层级下拉、AI 梳理、步骤编辑表单、弹窗与大纲右键事件 */
  private bindEvents(): void {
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
      positionPopoverNearTrigger(this.btnBizExpandLevel, this.bizLevelPopover, false);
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

    const triggerAiDiscover = async () => {
      const activeRepoPath = this.host.getActiveRepoPath();
      if (!activeRepoPath) {
        this.host.showToast('请先选择或打开一个项目', 'error');
        return;
      }
      const activeGroup = this.host.getActiveGroup();
      const groupHint = activeGroup
        ? `（多文件夹组合「${activeGroup.name}」，成员：${activeGroup.folders.map((f) => `${f.alias} -> ${f.path}`).join('；')}）`
        : '';
      // 派发「总—分—总」100% 全自动业务梳理指令：全仓骨架 -> 干净模块子代理聚类读源码批量落盘 -> 跨模块缝合终审
      const prompt = [
        `请用 Dev Atlas 为项目 \`${activeRepoPath}\`${groupHint} 执行「总—分—总」100% 全自动业务逻辑树梳理（必须全量挖通至 \`outline === 0\`，严禁只挖 1~2 个模块停手或靠摘要臆测）：`,
        '',
        '【阶段 1（总）：全局测绘 + 100% 骨架落盘 + 全局共识卡】',
        `1. 先调用 \`atlas_project_overview(repoPath="${activeRepoPath}", includeRouteDetails=false)\` 获取未截断的 \`moduleBuckets\`、\`frontendPages\` 与 \`inventoryStats\`，结合前端路由/菜单与公共约定文件，调用 \`atlas_save_project_overview\` 保存项目定位、角色与模块分工；`,
        '2. 规划统一稳定的 `domainPath`，分批调用 `atlas_save_business_outlines`（每批 20~40 条）将全仓接口、纯前端交互页面与 `backgroundEntries` 100% 登记为 `outline` 骨架，并复核覆盖率确保不漏业务模块；',
        '3. 提炼不超过 300 字的「全局共识卡」（统一术语词表、核心实体/表命名、全局鉴权与网关前缀、已知跨模块事件线索），供各模块深挖共用；',
        '',
        '【阶段 2（分）：干净上下文按模块自动深挖（并发上限 3，遇限流或单线程降级串行）】',
        `4. 调用 \`atlas_get_module_workpack(repoPath="${activeRepoPath}")\` 获取待挖域队列 \`pendingDomains\`；支持子代理编排的宿主每批最多并发 3 个干净上下文模块子代理（遇限流或单线程宿主自动降级为无状态逐模块串行循环）；`,
        '5. 每个模块通过 `atlas_get_module_workpack` 取得待挖 `flows` 与 `clusteredFiles`，优先按 `clusteredFiles` 聚类一次通读共享源码并结合 `atlas_inspect_route` 实锤每一步的 `dataSources`、`inputs`、`outputs`、`formula`、`rules`、`uiEffect`、`codeRefs` 与 `confidence`，携带原 `id` 批量调用 `atlas_save_business_flows` 升级落盘，仅向主控回传 3 行精炼战报（完成数、跨模块边、`unconfirmed` 缺口）；',
        '',
        '【阶段 3（总）：跨模块缝合与 100% 终审验收】',
        `6. 调用 \`atlas_list_business_flows(repoPath="${activeRepoPath}", compact=true)\` 核验 \`stats.outline === 0\`（有残余则补跑），结合各模块跨模块边与缺口清单完成去重缝合；`,
        `7. 最后调用 \`open_dev_atlas(rootPath="${activeRepoPath}", tab="feature")\` 展示，并输出完整【模块覆盖对账表】（\`outline\` 全部清零）与【跨模块联动及待确认风险汇总】。`,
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
      const activeRepoPath = this.host.getActiveRepoPath();
      if (!activeRepoPath) return;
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
            repoPath: activeRepoPath,
            summary: this.ovSummary.value.trim(),
            problemSolved: this.ovProblem.value.trim(),
            actors,
            modules,
          },
        );
        this.projectOverview = res.overview;
        this.modalProjectOverview.close();
        this.rebuildAndRenderMindMap({ preserveViewport: true });
        this.host.showToast('项目业务概览已保存', 'success');
      } catch (err) {
        this.host.showToast(err instanceof Error ? err.message : String(err), 'error');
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
        this.host.showToast('步骤说明已保存', 'success');
      } catch (err) {
        this.host.showToast(err instanceof Error ? err.message : String(err), 'error');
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
        this.host.showToast(err instanceof Error ? err.message : String(err), 'error');
      }
    });

    const openNewFlowModal = () => {
      if (!this.host.getActiveRepoPath()) {
        this.host.showToast('请先选择或打开一个项目', 'error');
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
      const activeRepoPath = this.host.getActiveRepoPath();
      if (!activeRepoPath) return;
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
          this.host.showToast('业务信息已更新', 'success');
        } else {
          const res = await this.bridge.callTool<{ flow: BusinessFlow }>('app_save_business_flow', {
            repoPath: activeRepoPath,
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
          await this.host.refreshProjects();
          this.host.showToast('已创建业务功能', 'success');
        }
      } catch (err) {
        this.host.showToast(err instanceof Error ? err.message : String(err), 'error');
      }
    });

    this.btnExportBizTree.addEventListener('click', async () => {
      const activeRepoPath = this.host.getActiveRepoPath();
      if (!activeRepoPath) {
        this.host.showToast('请先选择或打开一个项目', 'error');
        return;
      }
      try {
        const res = await this.bridge.callTool<{ markdown: string; repoName: string }>(
          'app_export_business_tree_md',
          { repoPath: activeRepoPath },
        );
        this.host.openExportModal(`导出项目业务逻辑树手册 · ${res.repoName}`, res.markdown);
      } catch (err) {
        this.host.showToast(err instanceof Error ? err.message : String(err), 'error');
      }
    });

    this.bizSearchInput.addEventListener('input', () => {
      this.rebuildAndRenderMindMap({ preserveViewport: false });
    });

    // 绑定左侧业务大纲树节点的右键菜单触发（支持已折叠的业务域或流程节点）
    this.bizList.addEventListener('contextmenu', (ev) => {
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
        this.host.openContextMenu(target, ev);
      }
    });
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

  /** 同步功能路线标题旁的实时监听微状态胶囊文案与呼吸样式 */
  private syncLiveWatchUi(syncedJustNow = false): void {
    if (!this.host.getActiveRepoPath()) {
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
    if (!this.host.getActiveRepoPath() || this.liveWatchPaused || !this.isFeatureTabVisible()) {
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
    const activeRepoPath = this.host.getActiveRepoPath();
    if (!activeRepoPath || this.liveWatchPaused || !this.isFeatureTabVisible()) {
      this.syncLiveWatchUi();
      return;
    }
    if (this.liveWatchInFlight || this.isRefreshingBizFlows || this.isEditingBizStep) {
      this.scheduleLiveWatchPoll();
      return;
    }

    const targetRepo = activeRepoPath;
    this.liveWatchInFlight = true;
    try {
      const rev = await this.bridge.callTool<AtlasRevisionResult>('app_get_atlas_revision', {
        repoPath: targetRepo,
      });
      if (targetRepo !== this.host.getActiveRepoPath()) return;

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
          await this.refreshSilently({ fromLiveWatch: true });
        }
      } else if (nextKey !== this.lastAtlasRevisionKey) {
        this.lastAtlasRevisionKey = nextKey;
        // 检测到连续写入时顺延活跃窗口，保证多模块分批落盘期间始终维持 3.5s 实时生长
        this.liveWatchBurstUntil = Math.max(this.liveWatchBurstUntil, Date.now() + 90_000);
        await this.refreshSilently({ fromLiveWatch: true });
      }
    } catch {
      // 忽略瞬时轮询错误，保持界面零打扰
    } finally {
      this.liveWatchInFlight = false;
      this.scheduleLiveWatchPoll();
    }
  }

  /** 清理轮询定时器、可见性监听与功能思维导图资源 */
  dispose(): void {
    this.clearLiveWatchTimer();
    window.clearTimeout(this.liveWatchSyncedTimer);
    this.featureTabObserver?.disconnect();
    document.removeEventListener('visibilitychange', this.handleDocVisibilityChange);
    this.bizMindMap.dispose();
  }
}
