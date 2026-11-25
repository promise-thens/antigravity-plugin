import type {
  BusinessCodeRef,
  BusinessFlow,
  BusinessFlowStep,
  CodeBrowseMode,
  CodeCatalog,
  CodeSnippetResult,
  DeleteProjectMode,
  DevAtlasTab,
  GraphNodeData,
  GraphPayload,
  LinkedBusinessFlowRef,
  ProjectBusinessOverview,
  ProjectInfo,
  ProjectModuleNote,
  ScanJob,
  SymbolHit,
} from '../shared/protocol.js';
import { AtlasTreeView } from './atlas-tree.js';
import type { AppBridge } from './bridge.js';
import { GraphCanvas } from './graph-canvas.js';
import { renderHighlightedSnippet } from './highlight.js';
import {
  BusinessMindMap,
  buildBusinessMindMapTree,
  type MindMapNode,
} from './mindmap-canvas.js';
import { StackView } from './stack-view.js';

export type CodeDisplayView = 'vertical' | 'horizontal' | 'stack';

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
  onSwitchTab: (tab: DevAtlasTab) => void;
  onProjectsUpdated: (projects: ProjectInfo[]) => void;
  showToast: (message: string, kind?: 'info' | 'success' | 'error') => void;
}

/**
 * 代码路线 / 业务路线 / 索引管理子控制器：
 * 懒加载管理底层 GitNexus 索引状态与图谱渲染，并通过轻量回调与文件编辑器双向打通。
 */
export class AtlasController {
  private readonly bridge: AppBridge;
  private readonly callbacks: AtlasControllerCallbacks;

  private activeRepoPath = '';
  private projects: ProjectInfo[] = [];
  private projectsLoaded = false;
  private currentMode: CodeBrowseMode = 'processes';
  private codeDisplayView: CodeDisplayView = 'vertical';
  private catalog: CodeCatalog | null = null;
  private symbolSearchHits: SymbolHit[] = [];
  private activeProcessId = '';
  private activeRouteName = '';
  private activeSymbolUid = '';
  private currentCodeGraph: GraphPayload | null = null;
  private selectedCodeNode: GraphNodeData | null = null;
  private businessFlows: BusinessFlow[] = [];
  private projectOverview: ProjectBusinessOverview | null = null;
  private editingFlowMetaId: string | null = null;
  private linkedBizSeq = 0;
  private selectedBizNodeId = 'root';
  private expandedBizNodes = new Set<string>();
  private bizExpandedInitialized = false;
  private allStepsExpanded = false;
  private isEditingBizStep = false;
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
  private readonly canvasZoomControls = el<HTMLDivElement>('canvas-zoom-controls');
  private readonly btnCodeZoomOut = el<HTMLButtonElement>('btn-code-zoom-out');
  private readonly btnCodeFit = el<HTMLButtonElement>('btn-code-fit');
  private readonly btnCodeZoomIn = el<HTMLButtonElement>('btn-code-zoom-in');
  private readonly btnAttachCodeRoute = el<HTMLButtonElement>('btn-attach-code-route');
  private readonly btnDeriveBusiness = el<HTMLButtonElement>('btn-derive-business');
  private readonly codeCanvasStage = el<HTMLDivElement>('code-canvas-stage');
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
  private readonly btnBizToggleSteps = el<HTMLButtonElement>('btn-biz-toggle-steps');
  private readonly btnBizFit = el<HTMLButtonElement>('btn-biz-fit');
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
  private readonly editStepSummary = el<HTMLTextAreaElement>('edit-step-summary');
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

  constructor(bridge: AppBridge, callbacks: AtlasControllerCallbacks) {
    this.bridge = bridge;
    this.callbacks = callbacks;

    this.atlasTree = new AtlasTreeView(this.codeTreeHost);
    this.bizTree = new AtlasTreeView(this.bizList);

    const onDoubleClickNode = (node: GraphNodeData) => {
      const linkedProc = node.meta?.processName;
      if (typeof linkedProc === 'string' && linkedProc) {
        this.currentMode = 'processes';
        this.syncModeButtons();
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
    });

    this.bindEvents();
    this.syncHostCapabilities();
  }

  /** 根据宿主能力更新对话交互按钮显示状态 */
  syncHostCapabilities(): void {
    this.btnAttachCodeRoute.hidden = !this.bridge.canUpdateModelContext();
    this.btnDeriveBusiness.textContent = this.bridge.canSendMessage()
      ? '✨ AI 反推业务路线'
      : '复制反推指令';
    const aiLabel = this.bridge.canSendMessage() ? '✨ AI 梳理业务' : '复制梳理指令';
    this.btnAiDiscoverProject.textContent = aiLabel;
    this.btnEmptyAiDiscover.textContent = aiLabel;
  }

  /** 切换当前项目根目录时重置目录树与图谱缓存 */
  setActiveRoot(repoPath: string): void {
    if (this.activeRepoPath === repoPath) return;
    this.activeRepoPath = repoPath;
    this.catalog = null;
    this.symbolSearchHits = [];
    this.activeProcessId = '';
    this.activeRouteName = '';
    this.activeSymbolUid = '';
    this.currentCodeGraph = null;
    this.selectedCodeNode = null;
    this.businessFlows = [];
    this.projectOverview = null;
    this.editingFlowMetaId = null;
    this.selectedBizNodeId = 'root';
    this.expandedBizNodes.clear();
    this.bizExpandedInitialized = false;
    this.allStepsExpanded = false;
    this.isEditingBizStep = false;
    this.currentMindMapRoot = null;
    this.pendingBizJump = null;
    this.codeLinkedBizBox.hidden = true;
    this.atlasTree.resetExpanded();
    this.bizTree.resetExpanded();
    this.codeCanvas.render(null);
    this.stackView.render(null);
    this.bizMindMap.render(null);
    this.syncToggleStepsButton();
    this.updateIndexStatusPill();
  }

  /** 按当前活跃 Tab 控制代码/业务工作区的侧边栏展开/收起 */
  setSidebarCollapsed(collapsed: boolean, tab: DevAtlasTab): void {
    if (tab === 'code') {
      this.codeWorkspace.classList.toggle('sidebar-collapsed', collapsed);
    } else if (tab === 'business') {
      this.bizWorkspace.classList.toggle('sidebar-collapsed', collapsed);
    }
  }

  /** 确保已拉取项目与索引列表（懒加载，不拖慢首屏文件编辑启动） */
  async ensureProjectsLoaded(): Promise<ProjectInfo[]> {
    if (this.projectsLoaded) return this.projects;
    return this.refreshProjects();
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

  /** 切换到「代码路线」或「业务路线」或响应工具定位请求时激活加载 */
  async activateForTab(
    tab: DevAtlasTab,
    options?: { mode?: CodeBrowseMode; target?: string },
  ): Promise<void> {
    if (tab === 'editor') return;

    await this.ensureProjectsLoaded();
    if (options?.mode) {
      this.currentMode = options.mode;
      this.syncModeButtons();
    }

    if (tab === 'code') {
      if (this.codeDisplayView !== 'stack') this.codeCanvas.fitView();
      await this.loadCodeCatalogIfNeeded();
      if (options?.target) {
        if (this.currentMode === 'routes') await this.openRouteGraph(options.target);
        else if (this.currentMode === 'symbols') await this.openSymbolGraph({ name: options.target });
        else await this.openProcessGraph(options.target);
      }
    } else if (tab === 'business') {
      this.bizMindMap.fitView();
      await this.loadBusinessFlows();
    }
  }

  /** 从文件编辑器一键跳转到该文件相关的代码路线 */
  async inspectFileInCodeTab(relPath: string): Promise<void> {
    const fileName = relPath.split('/').pop() || relPath;
    this.codeSearchInput.value = fileName;
    this.callbacks.onSwitchTab('code');
    await this.ensureProjectsLoaded();
    await this.loadCodeCatalogIfNeeded();

    const proj = this.currentProject();
    if (!proj?.indexed || !this.catalog) return;

    const matchProc = this.catalog.processes.find(
      (p) => (!this.chkHideVendor.checked || !p.isVendor) && (p.entryFile || '').includes(relPath),
    );
    if (matchProc) {
      this.currentMode = 'processes';
      this.syncModeButtons();
      this.renderCodeList();
      await this.openProcessGraph(matchProc.name, matchProc.id);
      return;
    }

    const matchRoute = this.catalog.routes.find((r) => r.handler.includes(relPath));
    if (matchRoute) {
      this.currentMode = 'routes';
      this.syncModeButtons();
      this.renderCodeList();
      await this.openRouteGraph(matchRoute.route);
      return;
    }

    this.currentMode = 'symbols';
    this.syncModeButtons();
    const res = await this.bridge
      .callTool<{ hits: SymbolHit[] }>('app_search_symbols', {
        repoPath: this.activeRepoPath,
        query: relPath,
        includeTests: this.chkIncludeTests.checked,
      })
      .catch(() => ({ hits: [] }));
    this.symbolSearchHits = res.hits;
    this.renderCodeList();
    if (res.hits[0]) {
      await this.openSymbolGraph({
        uid: res.hits[0].uid,
        name: res.hits[0].name,
        filePath: res.hits[0].filePath,
      });
    }
  }

  /** 打开「项目与索引管理」弹窗 */
  async openProjectsModal(): Promise<void> {
    this.customRepoInput.value = this.activeRepoPath || '';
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
      this.btnIndexStatus.textContent = '未建索引 · 点击扫描';
      this.btnIndexStatus.className = 'index-pill is-unindexed';
      return;
    }
    const badge = freshnessLabel(proj);
    this.btnIndexStatus.textContent = badge.text;
    this.btnIndexStatus.className = `index-pill ${badge.cls}`;
    this.btnIndexStatus.title = proj.freshnessHint || proj.repoPath;
  }

  private async loadCodeCatalogIfNeeded(): Promise<void> {
    const proj = this.currentProject();
    if (!this.activeRepoPath || !proj?.indexed) {
      this.catalog = null;
      this.renderCodeList();
      this.renderUnindexedGuide();
      return;
    }
    if (!this.catalog || this.catalog.repoPath !== proj.repoPath) {
      this.catalog = await this.bridge
        .callTool<CodeCatalog>('app_get_code_catalog', { repoPath: proj.repoPath })
        .catch(() => null);
    }
    this.renderCodeList();
    if (this.catalog && !this.currentCodeGraph) {
      const visibleProcs = this.chkHideVendor.checked
        ? this.catalog.processes.filter((p) => !p.isVendor)
        : this.catalog.processes;
      const firstProc = visibleProcs[0] ?? this.catalog.processes[0];
      if (this.currentMode === 'processes' && firstProc) {
        await this.openProcessGraph(firstProc.name, firstProc.id);
      } else if (this.currentMode === 'routes' && this.catalog.routes.length > 0) {
        await this.openRouteGraph(this.catalog.routes[0].route);
      }
    }
  }

  /** 当当前对话项目尚未扫描索引时，提供一键扫描与已索引项目快捷跳转芯片 */
  private renderUnindexedGuide(): void {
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

    const otherIndexed = this.projects.filter((p) => p.indexed && p.repoPath !== targetPath);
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

  /** 从当前仓库路径提取可读项目名 */
  private currentRepoName(): string {
    const clean = this.activeRepoPath.replace(/[\\/]+$/, '');
    return clean.split('/').pop() || clean || '当前项目';
  }

  private async loadBusinessFlows(): Promise<void> {
    if (!this.activeRepoPath) return;
    const res = await this.bridge
      .callTool<{ overview?: ProjectBusinessOverview | null; flows: BusinessFlow[] }>(
        'app_list_business_flows',
        { repoPath: this.activeRepoPath },
      )
      .catch(() => ({ overview: null, flows: [] }));
    this.projectOverview = res.overview ?? null;
    this.businessFlows = res.flows;

    // 初次进入或全清后，默认展开全部业务模块层，具体步骤保持收起以保证思维导图第一眼清爽
    if (!this.bizExpandedInitialized) {
      for (const flow of this.businessFlows) {
        this.ensureDomainExpanded(flow.domainPath || []);
      }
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
  }

  /** 从代码视图一键跳转到业务思维导图中的对应业务功能或步骤 */
  private jumpToBusinessFlow(flowId: string, stepId?: string): void {
    this.pendingBizJump = { flowId, stepId };
    this.isEditingBizStep = false;
    this.callbacks.onSwitchTab('business');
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

  private syncModeButtons(): void {
    this.modeButtons.forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.mode === this.currentMode);
    });
  }

  private setCodeDisplayView(view: CodeDisplayView): void {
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
      this.codeCanvas.fitView();
    } else if (this.currentCodeGraph) {
      this.stackView.render(this.currentCodeGraph, this.selectedCodeNode?.id ?? null);
    }
  }

  /** 渲染左栏真正的嵌套目录树或符号搜索列表 */
  private renderCodeList(): void {
    this.codeTreeHost.textContent = '';
    const kw = this.codeSearchInput.value.trim().toLowerCase();
    const proj = this.currentProject();

    if (!proj || !proj.indexed || !this.catalog) {
      this.codeCatalogCount.textContent = '0 项';
      const empty = document.createElement('div');
      empty.className = 'meta-kv';
      empty.style.padding = '10px';
      empty.textContent = proj && !proj.indexed ? '当前项目尚未建立代码索引' : '暂无索引数据';
      this.codeTreeHost.appendChild(empty);
      return;
    }

    if (this.currentMode === 'processes') {
      const hideVendor = this.chkHideVendor.checked;
      const filtered = this.catalog.processes.filter(
        (p) =>
          (!hideVendor || !p.isVendor) &&
          (!kw ||
            p.label.toLowerCase().includes(kw) ||
            p.name.toLowerCase().includes(kw) ||
            (p.entryFile || '').toLowerCase().includes(kw)),
      );
      this.codeCatalogCount.textContent = `${filtered.length} 条`;
      if (filtered.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'meta-kv';
        empty.style.padding = '10px';
        empty.textContent = hideVendor
          ? '未匹配到业务执行流（可尝试取消勾选「隐藏第三方/静态资源」）'
          : '未搜索到匹配的执行流';
        this.codeTreeHost.appendChild(empty);
        return;
      }

      this.atlasTree.renderProcesses(filtered, this.activeProcessId, Boolean(kw), (proc) => {
        void this.openProcessGraph(proc.name, proc.id);
      });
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
      this.codeCatalogCount.textContent = `${filtered.length} 条`;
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

      this.atlasTree.renderRoutes(filtered, this.activeRouteName, Boolean(kw), (route) => {
        void this.openRouteGraph(route.route);
      });
      return;
    }

    // 符号搜索模式
    const visibleHits = this.chkHideVendor.checked
      ? this.symbolSearchHits.filter((h) => !h.isVendor)
      : this.symbolSearchHits;
    this.codeCatalogCount.textContent = `${visibleHits.length} 个`;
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
  }

  private applyCodeGraph(graph: GraphPayload): void {
    this.currentCodeGraph = graph;
    this.codeGraphTitle.textContent = graph.title;
    this.codeGraphSub.textContent = graph.subtitle || '';

    if (graph.summary?.ambiguousCandidates && graph.summary.ambiguousCandidates.length > 0) {
      this.symbolSearchHits = graph.summary.ambiguousCandidates;
      this.currentMode = 'symbols';
      this.syncModeButtons();
      this.renderCodeList();
      this.codeCanvasEmpty.hidden = false;
      this.codeCanvas.render(null);
      this.stackView.render(null);
      this.callbacks.showToast('存在同名符号，请在左侧选择具体定义', 'info');
      return;
    }

    this.codeCanvasEmpty.hidden = graph.nodes.length > 0;
    const initialNode = graph.nodes.find((n) => n.role === 'center') ?? graph.nodes[0] ?? null;

    this.codeCanvas.render(graph, initialNode?.id ?? null);
    this.stackView.render(graph, initialNode?.id ?? null);

    this.selectedCodeNode = initialNode;
    void this.renderCodeInspector(initialNode);
    this.renderCodeImpact(graph);
  }

  async openProcessGraph(processName: string, processId?: string): Promise<void> {
    if (!this.activeRepoPath) return;
    this.activeProcessId = processId || '';
    this.activeRouteName = '';
    this.activeSymbolUid = '';
    this.renderCodeList();
    try {
      const graph = await this.bridge.callTool<GraphPayload>('app_get_process_graph', {
        repoPath: this.activeRepoPath,
        processName,
        ...(processId ? { processId } : {}),
        includeTests: this.chkIncludeTests.checked,
      });
      this.applyCodeGraph(graph);
    } catch (err) {
      this.callbacks.showToast(err instanceof Error ? err.message : String(err), 'error');
    }
  }

  async openRouteGraph(route: string): Promise<void> {
    if (!this.activeRepoPath) return;
    this.activeRouteName = route;
    this.activeProcessId = '';
    this.activeSymbolUid = '';
    this.renderCodeList();
    try {
      const graph = await this.bridge.callTool<GraphPayload>('app_get_route_graph', {
        repoPath: this.activeRepoPath,
        route,
      });
      this.applyCodeGraph(graph);
    } catch (err) {
      this.callbacks.showToast(err instanceof Error ? err.message : String(err), 'error');
    }
  }

  async openSymbolGraph(target: {
    uid?: string;
    name?: string;
    filePath?: string;
  }): Promise<void> {
    if (!this.activeRepoPath) return;
    this.activeProcessId = '';
    this.activeRouteName = '';
    if (target.uid) this.activeSymbolUid = target.uid;
    this.renderCodeList();
    try {
      const graph = await this.bridge.callTool<GraphPayload>('app_get_symbol_graph', {
        repoPath: this.activeRepoPath,
        ...(target.uid ? { uid: target.uid } : {}),
        ...(target.name ? { name: target.name } : {}),
        ...(target.filePath ? { filePath: target.filePath } : {}),
        includeTests: this.chkIncludeTests.checked,
      });
      this.applyCodeGraph(graph);
    } catch (err) {
      this.callbacks.showToast(err instanceof Error ? err.message : String(err), 'error');
    }
  }

  private renderCodeImpact(graph: GraphPayload): void {
    const s = graph.summary;
    if (!s || (!s.risk && s.impactedCount === undefined && !s.linkedFlows?.length)) {
      this.codeImpactBox.hidden = true;
      return;
    }
    this.codeImpactBox.hidden = false;
    const parts: string[] = [];
    if (s.risk) parts.push(`上游变更风险：${s.risk}`);
    if (typeof s.impactedCount === 'number') parts.push(`影响节点数：${s.impactedCount}`);
    if (s.middleware?.length) parts.push(`中间件：${s.middleware.join(' → ')}`);
    if (s.linkedFlows?.length) parts.push(`所属执行流：${s.linkedFlows.join('、')}`);
    this.codeImpactBody.textContent = parts.join(' ｜ ');
  }

  private async renderCodeInspector(node: GraphNodeData | null): Promise<void> {
    if (!node) {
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
    void this.renderLinkedBusinessFlows(node);

    if (!node.filePath || !this.activeRepoPath) {
      this.codeSnippetTitle.textContent = '源码片段';
      this.codeSnippetView.textContent = '';
      const placeholder = document.createElement('div');
      placeholder.className = 'snippet-placeholder';
      placeholder.textContent = '该节点暂无可直接读取的源码路径。';
      this.codeSnippetView.appendChild(placeholder);
      return;
    }

    this.codeSnippetTitle.textContent = `源码 · ${node.filePath}`;
    this.codeSnippetView.textContent = '';
    const loading = document.createElement('div');
    loading.className = 'snippet-placeholder';
    loading.textContent = '正在加载源码…';
    this.codeSnippetView.appendChild(loading);

    try {
      const snippet = await this.bridge.callTool<CodeSnippetResult>('app_read_code_snippet', {
        repoPath: this.activeRepoPath,
        filePath: node.filePath,
        ...(node.startLine ? { targetLine: node.startLine } : {}),
      });
      renderHighlightedSnippet(this.codeSnippetView, snippet);
    } catch (err) {
      this.codeSnippetView.textContent = '';
      const errDiv = document.createElement('div');
      errDiv.className = 'snippet-placeholder';
      errDiv.textContent = `读取失败：${err instanceof Error ? err.message : String(err)}`;
      this.codeSnippetView.appendChild(errDiv);
    }
  }

  /** 反查当前选中代码节点关联的所有业务动作，并提供一键直达业务树 */
  private async renderLinkedBusinessFlows(node: GraphNodeData): Promise<void> {
    const seq = ++this.linkedBizSeq;
    if (!this.activeRepoPath || (!node.symbolUid && !node.filePath)) {
      this.codeLinkedBizBox.hidden = true;
      return;
    }

    const res = await this.bridge
      .callTool<{ refs: LinkedBusinessFlowRef[] }>('app_find_business_by_code', {
        repoPath: this.activeRepoPath,
        ...(node.symbolUid ? { symbolUid: node.symbolUid } : {}),
        ...(node.role !== 'route' && node.label ? { symbolName: node.label } : {}),
        ...(node.filePath ? { filePath: node.filePath } : {}),
      })
      .catch(() => ({ refs: [] }));

    if (seq !== this.linkedBizSeq) return;

    const merged = new Map<string, LinkedBusinessFlowRef>();
    for (const ref of res.refs || []) {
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
            s.summary.toLowerCase().includes(kw),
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

    this.bizGraphTitle.textContent = `${repoName} · 业务思维导图`;
    if (isEmptyRepo) {
      this.bizGraphSub.textContent = '点击「✨ AI 梳理业务」生成项目业务思维导图';
      this.bizCanvasEmpty.hidden = false;
      this.currentMindMapRoot = null;
      this.bizMindMap.render(null);
      this.renderBusinessOutline(filtered, hasKeyword);
      this.renderBusinessReadPane();
      this.syncToggleStepsButton();
      return;
    }

    this.bizCanvasEmpty.hidden = true;
    this.bizGraphSub.textContent =
      this.projectOverview?.summary ||
      `${filtered.length} 个业务功能 · 点击节点 + 号展开步骤`;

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

    this.bizMindMap.render(tree, this.selectedBizNodeId, Boolean(opts.preserveViewport));
    if (opts.focusNodeId) {
      this.bizMindMap.focusNode(opts.focusNodeId);
    }

    this.renderBusinessOutline(filtered, hasKeyword);
    this.renderBusinessReadPane();
    this.syncToggleStepsButton();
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

  /** 同步顶栏「展开步骤 / 收起步骤」按钮状态 */
  private syncToggleStepsButton(): void {
    const totalFlows = this.businessFlows.length;
    const anyExpanded = this.businessFlows.some((f) => this.expandedBizNodes.has(`flow:${f.id}`));
    this.allStepsExpanded = totalFlows > 0 && anyExpanded;
    this.btnBizToggleSteps.disabled = totalFlows === 0;
    this.btnBizToggleSteps.textContent = this.allStepsExpanded ? '收起步骤' : '展开步骤';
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

  /** 构造简洁统一的源码跳转卡片（打开源码 / 代码图） */
  private createBizCodeRefCard(ref: BusinessCodeRef): HTMLElement {
    const card = document.createElement('div');
    card.className = 'biz-code-card';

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

    btns.append(openBtn, graphBtn);
    card.append(info, btns);
    return card;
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
    if (this.isEditingBizStep) {
      const node = this.findNodeInMindMap(this.currentMindMapRoot, this.selectedBizNodeId);
      if (node?.kind === 'step' && node.step && node.flow) {
        this.bizReadPane.hidden = true;
        this.bizStepForm.hidden = false;
        this.editStepTitle.value = node.step.title;
        this.editStepSummary.value = node.step.summary;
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
      this.bizReadPane.appendChild(card);
      return;
    }

    // 2. 业务模块节点：展示该模块下的业务功能清单，点击直跳
    if (node.kind === 'domain') {
      const card = document.createElement('div');
      card.className = 'biz-read-card';
      const domainPath = node.domainPath || [node.title];
      const domainFlows = this.flowsUnderDomain(domainPath);

      const crumb = document.createElement('div');
      crumb.className = 'biz-read-crumb';
      crumb.textContent = `业务模块 · ${domainPath.join(' / ')}`;
      const title = document.createElement('h3');
      title.className = 'biz-read-title';
      title.textContent = `${node.title}（${domainFlows.length} 项业务）`;
      card.append(crumb, title);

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
          this.businessFlows = this.businessFlows.filter((f) => f.id !== flow.id);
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

      const desc = document.createElement('p');
      desc.className = 'biz-read-desc';
      desc.textContent = flow.description;
      card.appendChild(desc);

      const metaParts: string[] = [];
      if (flow.entryLabel) metaParts.push(`入口：${flow.entryLabel}`);
      if (flow.actor) metaParts.push(`发起方：${flow.actor}`);
      if (metaParts.length > 0) {
        const meta = document.createElement('div');
        meta.className = 'biz-read-meta';
        meta.textContent = metaParts.join(' · ');
        card.appendChild(meta);
      }

      if (flow.stale) {
        const staleNote = document.createElement('div');
        staleNote.className = 'biz-read-note';
        staleNote.textContent = '提示：相关源码近期有变动，建议核对步骤是否仍准确。';
        card.appendChild(staleNote);
      }

      // 执行步骤列表（点击直接展开并在导图选中步骤）
      if (flow.steps.length > 0) {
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

      // 汇总当前业务涉及的核心源码入口（去重）
      const uniqueRefs = new Map<string, BusinessCodeRef>();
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
          codeSec.appendChild(this.createBizCodeRefCard(ref));
        }
        card.appendChild(codeSec);
      }

      this.bizReadPane.appendChild(card);
      return;
    }

    // 4. 具体执行步骤节点：人话说明置前，关联源码紧跟其后，一键跳转编辑器/代码图
    if (node.kind === 'step' && node.step && node.flow) {
      const flow = node.flow;
      const step = node.step;
      const stepNum = (node.stepIndex ?? 0) + 1;
      const card = document.createElement('div');
      card.className = 'biz-read-card';

      const head = document.createElement('div');
      head.className = 'biz-read-head';
      const titleBox = document.createElement('div');
      const crumb = document.createElement('div');
      crumb.className = 'biz-read-crumb';
      crumb.textContent = `${flow.title} · 第 ${stepNum} 步`;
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

      const desc = document.createElement('p');
      desc.className = 'biz-read-desc';
      desc.textContent = step.summary;
      card.appendChild(desc);

      if (step.condition) {
        const cond = document.createElement('div');
        cond.className = 'biz-read-meta';
        cond.textContent = `触发条件：${step.condition}`;
        card.appendChild(cond);
      }

      if (step.isErrorPath) {
        const errMeta = document.createElement('div');
        errMeta.className = 'biz-read-meta';
        errMeta.textContent = '分支说明：异常 / 失败处理分支';
        card.appendChild(errMeta);
      }

      if (step.evidenceNote) {
        const note = document.createElement('div');
        note.className = 'biz-read-note';
        note.textContent = `补充说明：${step.evidenceNote}`;
        card.appendChild(note);
      }

      // 关联源码直接置顶清晰呈现
      const codeSec = document.createElement('div');
      codeSec.className = 'biz-read-section';
      const cTitle = document.createElement('div');
      cTitle.className = 'inspector-section-title';
      cTitle.textContent = '关联源码';
      codeSec.appendChild(cTitle);

      if (step.codeRefs && step.codeRefs.length > 0) {
        for (const ref of step.codeRefs) {
          codeSec.appendChild(this.createBizCodeRefCard(ref));
        }
      } else {
        const noRef = document.createElement('div');
        noRef.className = 'meta-kv';
        noRef.textContent = '这一步暂无绑定的源码文件。';
        codeSec.appendChild(noRef);
      }
      card.appendChild(codeSec);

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
            await this.loadCodeCatalogIfNeeded();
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

  private renderProjectsGrid(): void {
    this.projectGrid.textContent = '';
    if (this.projects.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'card-box';
      empty.textContent = '暂无已扫描或活跃的项目，可在上方输入本地目录路径立即扫描。';
      this.projectGrid.appendChild(empty);
      return;
    }

    for (const proj of this.projects) {
      const card = document.createElement('div');
      card.className = `project-card${proj.repoPath === this.activeRepoPath ? ' is-active-repo' : ''}`;

      const badge = freshnessLabel(proj);
      const head = document.createElement('div');
      head.className = 'project-card-head';

      const titleWrap = document.createElement('div');
      titleWrap.style.minWidth = '0';
      const nameEl = document.createElement('div');
      nameEl.className = 'project-name';
      nameEl.textContent = `${proj.name}${proj.isActiveWorkspace ? ' · 当前工作区' : ''}`;
      const pathEl = document.createElement('div');
      pathEl.className = 'project-path';
      pathEl.textContent = proj.repoPath;
      titleWrap.append(nameEl, pathEl);

      const badgeEl = document.createElement('span');
      badgeEl.className = `status-badge ${badge.cls}`;
      badgeEl.textContent = badge.text;
      if (proj.freshnessHint) badgeEl.title = proj.freshnessHint;

      head.append(titleWrap, badgeEl);
      card.appendChild(head);

      const statsEl = document.createElement('div');
      statsEl.className = 'project-stats';
      const items = [
        `索引体积: ${proj.indexed ? formatBytes(proj.indexSizeBytes) : '无'}`,
        `业务路线: ${proj.businessFlowCount} 条`,
      ];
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
      btnOpen.textContent = proj.repoPath === this.activeRepoPath ? '查看路线' : '切换至此项目';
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

      if (proj.existsOnDisk) {
        const btnScan = document.createElement('button');
        btnScan.type = 'button';
        btnScan.className = 'btn btn-secondary btn-sm';
        btnScan.textContent = proj.indexed ? '增量重扫' : '立即扫描';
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

      if (proj.indexed || proj.businessFlowCount > 0) {
        const btnDel = document.createElement('button');
        btnDel.type = 'button';
        btnDel.className = 'btn btn-danger btn-sm';
        btnDel.textContent = '删除/清理';
        btnDel.addEventListener('click', () => {
          this.pendingDeleteProject = proj;
          this.modalAtlasDeleteDesc.textContent = `项目：${proj.name}（${proj.repoPath}），索引占用 ${formatBytes(proj.indexSizeBytes)}，已沉淀 ${proj.businessFlowCount} 条业务路线。`;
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
    this.btnBizToggleSteps.addEventListener('click', () => {
      if (this.businessFlows.length === 0) return;
      if (this.allStepsExpanded) {
        for (const f of this.businessFlows) {
          this.expandedBizNodes.delete(`flow:${f.id}`);
        }
        if (this.selectedBizNodeId.startsWith('step:')) {
          const flowId = this.selectedBizNodeId.split(':')[1] || '';
          this.selectedBizNodeId = flowId ? `flow:${flowId}` : 'root';
        }
      } else {
        for (const f of this.businessFlows) {
          this.ensureDomainExpanded(f.domainPath || []);
          this.expandedBizNodes.add(`flow:${f.id}`);
        }
      }
      this.isEditingBizStep = false;
      this.rebuildAndRenderMindMap({ preserveViewport: false });
    });

    this.modeButtons.forEach((btn) => {
      btn.addEventListener('click', () => {
        this.currentMode = (btn.dataset.mode as CodeBrowseMode) || 'processes';
        this.syncModeButtons();
        this.renderCodeList();
        if (
          this.currentMode === 'routes' &&
          this.catalog?.routes.length &&
          this.currentCodeGraph?.sourceKind !== 'route'
        ) {
          void this.openRouteGraph(this.catalog.routes[0].route);
        } else if (
          this.currentMode === 'processes' &&
          this.catalog?.processes.length &&
          this.currentCodeGraph?.sourceKind !== 'process'
        ) {
          const visibleProcs = this.chkHideVendor.checked
            ? this.catalog.processes.filter((p) => !p.isVendor)
            : this.catalog.processes;
          const firstProc = visibleProcs[0] ?? this.catalog.processes[0];
          if (firstProc) void this.openProcessGraph(firstProc.name, firstProc.id);
        }
      });
    });

    this.chkHideVendor.addEventListener('change', () => this.renderCodeList());

    this.codeSearchInput.addEventListener('input', () => {
      if (this.currentMode !== 'symbols') {
        this.renderCodeList();
        return;
      }
      window.clearTimeout(this.searchTimer);
      this.searchTimer = window.setTimeout(async () => {
        const q = this.codeSearchInput.value.trim();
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
      if (!this.currentCodeGraph) return;
      if (this.currentCodeGraph.sourceKind === 'process') {
        void this.openProcessGraph(
          this.currentCodeGraph.sourceRef,
          this.activeProcessId || undefined,
        );
      } else if (this.currentCodeGraph.sourceKind === 'symbol') {
        void this.openSymbolGraph({ uid: this.currentCodeGraph.sourceRef });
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
      this.currentMode = 'symbols';
      this.syncModeButtons();
      void this.openSymbolGraph({
        uid: this.selectedCodeNode.symbolUid,
        name: this.selectedCodeNode.label,
        filePath: this.selectedCodeNode.filePath,
      });
    });

    this.btnAttachCodeRoute.addEventListener('click', async () => {
      if (!this.currentCodeGraph || !this.bridge.canUpdateModelContext()) return;
      const stepsText = this.currentCodeGraph.nodes
        .map(
          (n, idx) =>
            `${idx + 1}. ${n.label} (${n.kind || n.role})${n.filePath ? ` - ${n.filePath}${n.startLine ? `:${n.startLine}` : ''}` : ''}`,
        )
        .join('\n');
      await this.bridge.attachModelContext(
        `[Dev Atlas 代码路线参考]\n项目：${this.activeRepoPath}\n入口：${this.currentCodeGraph.sourceKind}:${this.currentCodeGraph.sourceRef}\n标题：${this.currentCodeGraph.title}\n\n调用节点：\n${stepsText}`,
      );
      this.callbacks.showToast('已将当前代码路线附带到下一条消息', 'success');
    });

    this.btnDeriveBusiness.addEventListener('click', async () => {
      if (!this.currentCodeGraph || !this.activeRepoPath) {
        this.callbacks.showToast('请先在左侧选择一条代码路线或接口路由', 'error');
        return;
      }
      const prompt = [
        `请用 Dev Atlas 为项目 \`${this.activeRepoPath}\` 反推并保存一条业务动作卡片：`,
        `1. 调用 \`atlas_inspect_route\` 读取 \`sourceKind: "${this.currentCodeGraph.sourceKind}"\`、\`target: "${this.currentCodeGraph.sourceRef}"\` 的完整调用链与源码片段；`,
        '2. 若是前端或后端接口，追踪前后端两端实现并提炼成产品与新人都能秒懂的步骤（过滤日志/格式化等噪音记入 `collapsedNoise`）；',
        '3. 调用 `atlas_save_business_flow` 保存，务必填清 `domainPath`（业务树分类）、`actor`（发起人）、`triggerKind`、`entryLabel`（入口）、每步的真实 `codeRefs`，以及 `confidence`（`verified`/`inferred`/`unconfirmed`）与 `evidenceNote`（严禁脑补未在源码中见到的校验或异步消费，缺口必须标 `unconfirmed`）。',
      ].join('\n');

      if (this.bridge.canSendMessage()) {
        const sent = await this.bridge.sendMessage(prompt);
        if (sent) {
          this.callbacks.showToast('已发送业务路线反推指令，生成后在「业务路线」查看', 'success');
          return;
        }
      }

      this.modalExportTitle.textContent = '当前为独立全屏视图：复制下方指令发给对话即可反推';
      this.modalExportText.value = prompt;
      this.modalExport.showModal();
    });

    const triggerAiDiscover = async () => {
      if (!this.activeRepoPath) {
        this.callbacks.showToast('请先选择或打开一个项目', 'error');
        return;
      }
      const prompt = [
        `请用 Dev Atlas 帮助新接手的开发快速梳理项目 \`${this.activeRepoPath}\` 的业务全貌与前后端代码链路：`,
        '1. 先调用 `atlas_project_overview` 获取自动识别的前后端子目录、已配对/未配对接口以及定时任务/事件入口；',
        '2. 结合主要入口源码与文档，调用 `atlas_save_project_overview` 写清项目一句话定位、解决什么问题、主要角色与各子目录模块分工；',
        '3. 针对核心业务动作（包括前端界面操作与后端定时任务/事件暗线），调用 `atlas_inspect_route` 逐条追通真实代码链路并用 `atlas_save_business_flow` 沉淀进业务思维导图；',
        '4. 每条业务填好 `domainPath`、`actor`、`triggerKind`、`entryLabel` 与源码 `codeRefs`，没找到代码依据的细节直接用大白话写在步骤说明里，最后打开 `open_dev_atlas(tab="business")` 展示。',
      ].join('\n');

      if (this.bridge.canSendMessage()) {
        const sent = await this.bridge.sendMessage(prompt);
        if (sent) {
          this.callbacks.showToast('已派发 AI 全仓梳理任务，完成后将更新思维导图', 'success');
          return;
        }
      }

      this.modalExportTitle.textContent = '复制下方指令发给对话即可梳理全仓业务思维导图';
      this.modalExportText.value = prompt;
      this.modalExport.showModal();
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

      const updatedSteps: BusinessFlowStep[] = flow.steps.map((s) =>
        s.id === targetStepId
          ? {
              ...s,
              title: this.editStepTitle.value.trim() || s.title,
              summary: this.editStepSummary.value.trim() || s.summary,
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
        this.businessFlows = this.businessFlows.map((f) => (f.id === res.flow.id ? res.flow : f));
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
        this.businessFlows = this.businessFlows.map((f) => (f.id === res.flow.id ? res.flow : f));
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
          this.businessFlows = this.businessFlows.map((f) => (f.id === res.flow.id ? res.flow : f));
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
          this.businessFlows = [res.flow, ...this.businessFlows];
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

    // 索引管家弹窗表单与两档删除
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
          this.currentCodeGraph = null;
          this.codeCanvas.render(null);
          this.stackView.render(null);
          this.renderCodeList();
          this.renderUnindexedGuide();
          if (mode === 'all') {
            this.businessFlows = [];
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
            ? `已清理 ${target.name} 的代码索引（业务路线已保留）`
            : `已彻底删除 ${target.name} 的索引与业务路线`,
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
  }
}
