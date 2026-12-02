/**
 * 代码路线视图控制器（code-view-controller.ts）
 * 职责：
 * 1. 管理视角二「代码路线」左栏三态浏览（项目文件完整目录树 / 接口路由 / 符号搜索）；
 * 2. 管理中栏立体图谱画布（GraphCanvas）与调用栈步骤卡片时间轴（StackView）双切及缩放；
 * 3. 管理右栏节点详情、上下游影响面、关联业务动作反查与高亮源码片段内联预览；
 * 4. 预留扩展分段挂载接口（CodeBrowseModeExtension），供 Wave 3C 无侵入接入「Git 改动影响雷达」第 4 分段。
 */

import type {
  CodeBrowseMode,
  CodeCatalog,
  CodeSnippetResult,
  DevAtlasTab,
  GraphNodeData,
  GraphPayload,
  LinkedBusinessFlowRef,
  ProjectInfo,
  RouteSummary,
  SearchHit,
  SearchResults,
  SymbolGraphViewMode,
  SymbolHit,
  SymbolImpact,
  TreeEntry,
  WorkspaceGroup,
} from '../shared/protocol.js';
import { el, type AtlasContextTarget } from './atlas-context-menu.js';
import { AtlasTreeView } from './atlas-tree.js';
import type { AppBridge } from './bridge.js';
import type { CanvasExportMeta } from './canvas-viewport.js';
import { GraphCanvas } from './graph-canvas.js';
import { renderHighlightedSnippet, renderInlinePreview } from './highlight.js';
import { createFileIcon, createFolderIcon } from './icons.js';
import { GitImpactPanel } from './git-impact-panel.js';
import type { Reference } from './references.js';
import { StackView } from './stack-view.js';

/** 将文件相对路径统一为 POSIX 正斜杠格式并去除前导斜杠 */
function normalizeRelPath(rawPath?: string): string {
  return (rawPath || '').replace(/\\/g, '/').replace(/^\/+/, '').trim();
}

/** 符号图谱查询目标 */
export type SymbolTarget = {
  uid?: string;
  name?: string;
  filePath?: string;
  previewLine?: number;
};

/** 内部图谱选择状态联合类型 */
type GraphSelection =
  | ({ kind: 'symbol' } & SymbolTarget)
  | { kind: 'route'; route: string }
  | { kind: 'process'; processName: string; processId?: string };

/** 代码路线主画布展示形态 */
export type CodeDisplayView = 'vertical' | 'horizontal' | 'stack';

/**
 * 代码路线左栏分段模式标识：
 * 除现有的 files / routes / symbols 外，预留给 Wave 3C 挂载如 'git'（Git 改动影响雷达）第 4 分段。
 */
export type CodeBrowseSlotMode = CodeBrowseMode | (string & {});

/** 预留给扩展分段（如 Wave 3C Git 改动影响雷达）的左侧目录面板上下文 */
export interface CodeBrowseExtensionContext {
  repoPath: string;
  keyword: string;
  treeHost: HTMLDivElement;
  catalogCountEl: HTMLSpanElement;
  activeGroup: WorkspaceGroup | null;
  currentProject: ProjectInfo | undefined;
  openSymbol: (target: SymbolTarget) => Promise<void>;
  openRoute: (route: string) => Promise<void>;
  openFileInEditor: (relPath: string, line?: number) => Promise<void>;
  jumpToBusinessFlow: (flowId: string, stepId?: string) => void;
  jumpToBusinessJourney: (journeyId: string, nodeId?: string) => void;
  switchBrowseMode: (mode: CodeBrowseSlotMode) => void;
  clearKeyword: () => void;
  attachReference: (item: Reference) => void;
  openExportModal: (title: string, markdown: string) => void;
  showToast: (message: string, kind?: 'info' | 'success' | 'error') => void;
}

/** 扩展分段处理器接口（Wave 3C 可直接通过 registerBrowseModeExtension 注册） */
export interface CodeBrowseModeExtension {
  placeholder: string;
  renderList: (ctx: CodeBrowseExtensionContext) => void | Promise<void>;
  onActivate?: (ctx: CodeBrowseExtensionContext) => void | Promise<void>;
  onReset?: () => void;
}

/** 代码视图控制器向协调门面读取状态与触发跨视图协作的窄接口 */
export interface CodeViewHost {
  getActiveRepoPath: () => string;
  getActiveGroup: () => WorkspaceGroup | null;
  getCurrentProject: () => ProjectInfo | undefined;
  getProjects: () => ProjectInfo[];
  startScan: (repoPath: string, force?: boolean) => Promise<void>;
  onSwitchRoot: (repoPath: string) => Promise<void>;
  onSwitchTab: (tab: DevAtlasTab) => Promise<void>;
  onOpenFileInEditor: (relPath: string, line?: number) => Promise<void>;
  onAttachReference: (item: Reference) => void;
  jumpToBusinessFlow: (flowId: string, stepId?: string) => void;
  jumpToBusinessJourney: (journeyId: string, nodeId?: string) => void;
  enterFeatureLiveWatchBurst: () => void;
  openExportModal: (title: string, markdown: string) => void;
  openContextMenu: (target: AtlasContextTarget, ev: MouseEvent) => void;
  showToast: (message: string, kind?: 'info' | 'success' | 'error') => void;
}

/**
 * 代码路线视图控制器：
 * 统筹代码路线左栏树/路由/符号搜索、画布与步骤卡片渲染以及右栏影响面/业务反查/源码预览。
 */
export class CodeViewController {
  private readonly bridge: AppBridge;
  private readonly host: CodeViewHost;

  private currentMode: CodeBrowseSlotMode = 'files';
  private symbolGraphViewMode: SymbolGraphViewMode = 'trace';
  // 请求序号同时保护图谱、延迟加载的影响面和自动打开的文件入口。
  private graphSelection: GraphSelection | null = null;
  private graphSeq = 0;
  private sourceLocation?: { filePath: string; line?: number };
  private pendingGraph?: { key: string; promise: Promise<void> };
  private codeDisplayView: CodeDisplayView = 'vertical';
  private catalog: Pick<CodeCatalog, 'repoPath' | 'routes'> | null = null;
  private symbolSearchHits: SymbolHit[] = [];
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
  private lastRenderedMode: CodeBrowseSlotMode = 'files';
  private linkedBizSeq = 0;
  private searchTimer: number | undefined;

  // 预留扩展分段注册表（如 Wave 3C 的 Git 改动分段）
  private readonly modeExtensions = new Map<string, CodeBrowseModeExtension>();
  private readonly gitImpactPanel: GitImpactPanel;

  private readonly atlasTree: AtlasTreeView;
  private readonly codeCanvas: GraphCanvas;
  private readonly stackView: StackView;

  // 关键 DOM 引用
  private readonly codeWorkspace = el<HTMLDivElement>('code-workspace');
  private readonly codeSidebar = el<HTMLElement>('code-sidebar');
  private readonly modeButtons = Array.from(
    document.querySelectorAll<HTMLButtonElement>('#view-code .atlas-seg-btn'),
  );
  private readonly codeGitBadge = document.getElementById('code-git-badge') as HTMLSpanElement | null;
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

  private get activeRouteName(): string {
    return this.graphSelection?.kind === 'route' ? this.graphSelection.route : '';
  }

  private get activeSymbolUid(): string {
    return this.graphSelection?.kind === 'symbol' ? this.graphSelection.uid || '' : '';
  }

  constructor(bridge: AppBridge, host: CodeViewHost) {
    this.bridge = bridge;
    this.host = host;

    this.atlasTree = new AtlasTreeView(this.codeTreeHost);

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
          this.host.openContextMenu({ source: 'code-graph', node }, ev);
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
        this.host.openContextMenu({ source: 'code-stack', node }, ev);
      },
    });

    this.gitImpactPanel = new GitImpactPanel({
      bridge: this.bridge,
      badgeEl: this.codeGitBadge,
      getActiveRepoPath: () => this.host.getActiveRepoPath(),
      isGitModeActive: () => this.currentMode === 'git',
    });
    this.registerBrowseModeExtension('git', this.gitImpactPanel);

    this.bindEvents();
    this.syncModeButtons();
  }

  /**
   * 预留扩展点：供后续 Wave 3C 在代码路线左栏挂载 Git 改动影响雷达等自定义分段
   */
  registerBrowseModeExtension(mode: string, ext: CodeBrowseModeExtension): void {
    this.modeExtensions.set(mode, ext);
  }

  /** 为导出面板提供画布 SVG 元素与世界包围盒信息 */
  getExportTarget(): {
    triggerBtn: HTMLButtonElement;
    popoverEl: HTMLDivElement & { hidePopover?: () => void };
    getCanvas: () => { svgEl: SVGSVGElement; meta: CanvasExportMeta };
  } {
    return {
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
    };
  }

  /** 返回当前画布展示的代码路线图谱（供右键上下文菜单读取） */
  getCurrentCodeGraph(): GraphPayload | null {
    return this.currentCodeGraph;
  }

  /** 根据宿主能力更新对话交互按钮显示状态 */
  syncHostCapabilities(): void {
    this.btnAttachCodeRoute.hidden = !this.bridge.canUpdateModelContext();
    this.btnDeriveBusiness.textContent = this.bridge.canSendMessage()
      ? '✨ AI 反推功能路线'
      : '复制反推指令';
    this.gitImpactPanel.syncHostCapabilities();
  }

  /** 控制代码路线侧边栏折叠状态 */
  setSidebarCollapsed(collapsed: boolean): void {
    this.codeWorkspace.classList.toggle('sidebar-collapsed', collapsed);
  }

  /** 应用外部激活时传入的浏览子模式参数 */
  applyModeOption(mode: CodeBrowseMode): void {
    // 历史调用传入 'processes' 时统一映射为「项目文件」，保持三栏简洁心智
    this.currentMode = mode === 'processes' ? 'files' : mode;
    this.syncModeButtons();
  }

  /** 切换工作区根目录时清空目录树、符号与图谱缓存 */
  resetForRootChange(): void {
    this.catalog = null;
    this.symbolSearchHits = [];
    this.resetGraphSelection();
    this.symbolScopeToggle.hidden = true;
    this.resetFileTreeState();
    this.catalogRouteByFile.clear();
    this.catalogEntryCountByDir.clear();
    this.codeLinkedBizBox.hidden = true;
    this.atlasTree.resetExpanded();
    this.codeCanvas.render(null);
    this.stackView.render(null);
    this.codeExportPopover.hidePopover?.();
    for (const ext of this.modeExtensions.values()) {
      ext.onReset?.();
    }
  }

  /** 当前项目索引或全量资产被删除后刷新空态引导 */
  resetAfterProjectDelete(): void {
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
  }

  /** 当前项目后台扫描完成后刷新目录、路由与已展开文件的符号列表 */
  async refreshAfterScanComplete(): Promise<void> {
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
    void this.gitImpactPanel.refreshAfterScan();
  }

  /** 切换到「代码路线」或响应工具定位请求时激活加载 */
  async activate(options?: { mode?: CodeBrowseMode; target?: string }): Promise<void> {
    const activeRepoPath = this.host.getActiveRepoPath();
    if (this.codeDisplayView !== 'stack') this.codeCanvas.fitView();
    if (this.currentMode === 'files' && activeRepoPath) {
      void this.ensureFileDirLoaded('');
    }
    // 先加载目录与路由索引，避免与 Git 影响面雷达并发争抢 MAX_IN_FLIGHT = 3 槽位
    await this.loadCodeCatalogIfNeeded(!options?.target);
    const ext = this.modeExtensions.get(this.currentMode);
    if (ext?.onActivate) {
      await ext.onActivate(this.buildExtensionContext());
    } else if (activeRepoPath) {
      this.gitImpactPanel.scheduleBadgeWarmup(activeRepoPath);
    }
    if (options?.target && (options.mode as string) !== 'git') {
      if (options.mode === 'routes') await this.openRouteGraph(options.target);
      else if (options.mode === 'processes') await this.openProcessGraph(options.target);
      else await this.openSymbolGraph({ name: options.target });
    }
  }

  /** 从文件编辑器一键跳转到「项目文件」目录树定位并打开该文件的路由或首个实时执行流 */
  async inspectFileInCodeTab(relPath: string): Promise<void> {
    const norm = normalizeRelPath(relPath);
    this.currentMode = 'files';
    this.syncModeButtons();
    this.codeSearchInput.value = '';
    this.fileSearchHits = [];
    this.fileSearchTruncated = false;
    const repoPath = this.host.getActiveRepoPath();
    const selectionSeq = this.graphSeq;
    // 切换视图本身会加载项目和目录，直接等它完成，避免并发读取两份目录。
    await this.host.onSwitchTab('code');
    if (
      !norm ||
      !repoPath ||
      repoPath !== this.host.getActiveRepoPath() ||
      selectionSeq !== this.graphSeq
    ) {
      return;
    }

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

    const proj = this.host.getCurrentProject();
    if (proj?.indexed) {
      await this.ensureFileSymbolsLoaded(norm);
      if (
        repoPath === this.host.getActiveRepoPath() &&
        selectionSeq === this.graphSeq &&
        this.activeFileRelPath === norm
      ) {
        this.openFirstEntryInFile(norm);
      }
    }
  }

  /** 从功能路线详情卡片直接切换至符号模式并展开指定符号图谱 */
  switchToSymbolsAndOpen(target: SymbolTarget): void {
    this.currentMode = 'symbols';
    this.syncModeButtons();
    void this.openSymbolGraph(target);
  }

  openProcessGraph(processName: string, processId?: string): Promise<void> {
    return this.loadCodeGraph({ kind: 'process', processName, processId });
  }

  openRouteGraph(route: string): Promise<void> {
    return this.loadCodeGraph({ kind: 'route', route });
  }

  openSymbolGraph(target: SymbolTarget): Promise<void> {
    return this.loadCodeGraph({ ...target, kind: 'symbol' });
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

  /** 构造预留扩展分段使用的只读/导航上下文 */
  private buildExtensionContext(): CodeBrowseExtensionContext {
    return {
      repoPath: this.host.getActiveRepoPath(),
      keyword: this.codeSearchInput.value.trim(),
      treeHost: this.codeTreeHost,
      catalogCountEl: this.codeCatalogCount,
      activeGroup: this.host.getActiveGroup(),
      currentProject: this.host.getCurrentProject(),
      openSymbol: (target) => this.openSymbolGraph(target),
      openRoute: (route) => this.openRouteGraph(route),
      openFileInEditor: (relPath, line) => this.host.onOpenFileInEditor(relPath, line),
      jumpToBusinessFlow: (flowId, stepId) => this.host.jumpToBusinessFlow(flowId, stepId),
      jumpToBusinessJourney: (journeyId, nodeId) =>
        this.host.jumpToBusinessJourney(journeyId, nodeId),
      switchBrowseMode: (mode) => {
        this.currentMode = mode;
        this.syncModeButtons();
        if (mode === 'files') {
          void this.ensureFileDirLoaded('');
        }
        const ext = this.modeExtensions.get(mode);
        if (ext?.onActivate) {
          void ext.onActivate(this.buildExtensionContext());
        }
        this.renderCodeList();
      },
      clearKeyword: () => {
        this.codeSearchInput.value = '';
        this.renderCodeList();
      },
      attachReference: (item) => this.host.onAttachReference(item),
      openExportModal: (title, markdown) => this.host.openExportModal(title, markdown),
      showToast: (message, kind) => this.host.showToast(message, kind),
    };
  }

  private async loadCodeCatalogIfNeeded(openDefault = true): Promise<void> {
    const activeRepoPath = this.host.getActiveRepoPath();
    const proj = this.host.getCurrentProject();
    if (!activeRepoPath || !proj?.indexed) {
      this.catalog = null;
      this.rebuildCatalogFileIndex();
      this.renderCodeList();
      this.renderUnindexedGuide();
      return;
    }
    if (!this.catalog || this.catalog.repoPath !== proj.repoPath) {
      const catalog = await this.bridge
        .callTool<Pick<CodeCatalog, 'repoPath' | 'routes'>>('app_get_code_catalog', {
          repoPath: proj.repoPath,
          routesOnly: true,
        })
        .catch(() => null);
      if (proj.repoPath !== this.host.getCurrentProject()?.repoPath) return;
      this.catalog = catalog;
      this.rebuildCatalogFileIndex();
    }
    this.renderCodeList();
    if (openDefault && this.catalog && !this.graphSelection) {
      if (this.currentMode === 'routes' && this.catalog.routes.length > 0) {
        await this.openRouteGraph(this.catalog.routes[0].route);
      } else if (this.currentMode === 'files' || this.currentMode === 'git') {
        if (this.currentMode === 'files') {
          void this.ensureFileDirLoaded('');
        }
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

    if (this.currentMode === 'git') {
      this.codeGraphTitle.textContent = `${proj.name} · Git 改动影响面雷达`;
      this.codeGraphSub.textContent =
        '从左侧点击受波及符号、Callers 或接口路由，即可在右侧画布展开调用图并居中定位';
      this.codeEmptyTitle.textContent = 'Git 影响面雷达已就绪';
      this.codeEmptyDesc.textContent =
        '点击左侧改动文件可直接跳编辑器首行；点击受波及符号、1~2 跳调用方或接口路由，可在此实时追踪调用关系。';
    } else {
      this.codeGraphTitle.textContent = `${proj.name} · 代码图谱已就绪`;
      this.codeGraphSub.textContent =
        '从左侧「项目文件」展开任意文件并选择函数，即可实时追踪多步执行流';
      this.codeEmptyTitle.textContent = '已就绪 · 请从左侧选择项目文件与函数';
      this.codeEmptyDesc.textContent =
        '展开任意源码文件后，点击「函数 / 符号执行流」中的任意定义，将基于真实调用关系按需追踪完整多步调用链；也可切换「接口路由」查看跨端调用。';
    }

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

    const proj = this.host.getCurrentProject();
    const targetPath = proj?.repoPath || this.host.getActiveRepoPath();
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
        void this.host.startScan(targetPath, false);
      });
      this.codeEmptyActions.appendChild(scanBtn);
    }

    const otherIndexed = this.host
      .getProjects()
      .filter((p) => !p.isGroup && p.indexed && p.repoPath !== targetPath);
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
          void this.host.onSwitchRoot(item.repoPath);
        });
        wrap.appendChild(chip);
      }
      this.codeEmptyActions.appendChild(wrap);
    }
  }

  /** 同步代码浏览子模式（项目文件 / 接口路由 / 符号搜索 / 预留扩展）的激活态样式与搜索提示 */
  private syncModeButtons(): void {
    this.modeButtons.forEach((btn) => {
      const isActive = btn.dataset.mode === this.currentMode;
      btn.classList.toggle('active', isActive);
      btn.setAttribute('aria-selected', String(isActive));
      btn.tabIndex = isActive ? 0 : -1;
    });
    this.codeSidebar.classList.toggle('is-git-mode', this.currentMode === 'git');
    const extPlaceholder = this.modeExtensions.get(this.currentMode)?.placeholder;
    const placeholderMap: Partial<Record<CodeBrowseMode, string>> = {
      files: '搜索项目内任意文件名或目录路径…',
      routes: '过滤接口 URL、控制器路径或函数名…',
      symbols: '输入函数名、类名或文件路径搜索符号…',
    };
    this.codeSearchInput.placeholder =
      extPlaceholder ||
      placeholderMap[this.currentMode as CodeBrowseMode] ||
      placeholderMap.files!;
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
    const repoPath = this.host.getActiveRepoPath();
    if (!repoPath) return;
    const norm = normalizeRelPath(relPath);
    if (this.fileDirCache.has(norm)) return;
    const pending = this.fileDirLoading.get(norm);
    if (pending) return pending;

    const request = this.bridge
      .callTool<{ entries: TreeEntry[] }>('app_list_dir', {
        rootPath: repoPath,
        relPath: norm,
        showIgnored: false,
      })
      .then(
        (res) => res.entries || [],
        () => [],
      )
      .then((entries) => {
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
    const repoPath = this.host.getActiveRepoPath();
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
      if (seq !== this.fileSearchSeq || this.host.getActiveRepoPath() !== repoPath) return;
      this.fileSearchHits = res.hits || [];
      this.fileSearchTruncated = Boolean(res.truncated);
    } catch {
      if (seq !== this.fileSearchSeq || this.host.getActiveRepoPath() !== repoPath) return;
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
    const activeRepoPath = this.host.getActiveRepoPath();
    if (!norm || !this.host.getCurrentProject()?.indexed || this.fileSymbolsCache.has(norm)) return;
    const pending = this.fileSymbolsLoading.get(norm);
    if (pending) return pending;

    const request = this.bridge
      .callTool<{ hits: SymbolHit[] }>('app_get_file_symbols', {
        repoPath: activeRepoPath,
        filePath: norm,
        includeTests: this.chkIncludeTests.checked,
      })
      .then(
        (res) => res.hits || [],
        () => [],
      )
      .then((hits) => {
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
    const fileSymbols = () =>
      this.fileSymbolsCache
        .get(norm)
        ?.filter((s) => s.kind !== 'Route' || !routes.some((r) => r.route.includes(s.name)));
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
          void this.host.onOpenFileInEditor(norm);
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
          void this.host.onOpenFileInEditor(norm);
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
            .forEach((nodeEl) => nodeEl.classList.remove('is-selected'));
          summary.classList.add('is-selected');
          populateFileBody();
          if (routes.length > 0) {
            this.openFirstEntryInFile(norm);
          } else if (isIndexed) {
            const seq = this.graphSeq;
            void this.ensureFileSymbolsLoaded(norm).then(() => {
              if (
                seq === this.graphSeq &&
                this.currentMode === 'files' &&
                this.activeFileRelPath === norm &&
                this.expandedFiles.has(norm)
              ) {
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
    if (!this.host.getActiveRepoPath()) {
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

  /** 渲染左栏真正的嵌套目录树、接口路由或符号搜索列表 */
  private renderCodeList(): void {
    // 同一浏览模式下重绘（如点击条目更新高亮）保留当前滚动条位置
    const sameMode = this.lastRenderedMode === this.currentMode;
    const prevScrollTop = sameMode ? this.codeTreeHost.scrollTop : 0;
    this.lastRenderedMode = this.currentMode;

    const kw = this.codeSearchInput.value.trim().toLowerCase();
    const proj = this.host.getCurrentProject();

    // 若命中已注册的自定义扩展分段（如 3C Git 改动分段），则委托扩展管理持久化根容器与渲染
    const ext = this.modeExtensions.get(this.currentMode);
    if (ext) {
      void Promise.resolve(ext.renderList(this.buildExtensionContext())).then(() => {
        if (sameMode && prevScrollTop > 0) this.codeTreeHost.scrollTop = prevScrollTop;
      });
      return;
    }

    this.codeTreeHost.textContent = '';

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
      this.host.showToast('存在同名符号，请在左侧选择具体定义', 'info');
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
    const initialRefs =
      graph.sourceKind === 'symbol' && initialNode?.role === 'center'
        ? graph.summary?.linkedBusinessFlows ?? []
        : undefined;
    void this.renderCodeInspector(initialNode, initialRefs, true);
    this.renderCodeImpact(graph);
  }

  /** 文件符号的原始索引行号从 0 起算，源码读取接口和图谱中心节点从 1 起算。 */
  private openFileSymbol(hit: SymbolHit): Promise<void> {
    return this.openSymbolGraph({
      uid: hit.uid,
      name: hit.name,
      filePath: hit.filePath,
      previewLine: hit.startLine !== undefined ? hit.startLine + 1 : undefined,
    });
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
      : this.activeSymbolUid
        ? `[data-symbol-uid="${CSS.escape(this.activeSymbolUid)}"]`
        : '';
    if (!selector) return;
    const targets = this.codeTreeHost.querySelectorAll(selector);
    for (const item of targets) item.classList.add('is-selected');
    // 从外部入口定位到尚未展开的接口时，沿用接口目录的自动展开逻辑。
    if (this.currentMode === 'routes' && this.activeRouteName && !targets.length) this.renderCodeList();
  }

  /** 文件自动打开和手动连点同一入口时，只合并在途查询，完成后再次点击仍读取最新数据。 */
  private loadCodeGraph(selection: GraphSelection): Promise<void> {
    const target =
      selection.kind === 'symbol'
        ? [selection.uid, selection.name, selection.filePath]
        : selection.kind === 'route'
          ? [selection.route]
          : [selection.processId, selection.processName];
    const key = JSON.stringify([
      this.host.getActiveRepoPath(),
      selection.kind,
      target,
      this.chkIncludeTests.checked,
      this.symbolGraphViewMode,
    ]);
    if (this.pendingGraph?.key === key) return this.pendingGraph.promise;
    const promise = this.fetchAndRenderCodeGraph(selection).finally(() => {
      if (this.pendingGraph?.promise === promise) this.pendingGraph = undefined;
    });
    this.pendingGraph = { key, promise };
    return promise;
  }

  /** 图谱和补充详情共享本次选择的序号，只允许最新点击更新界面。 */
  private async fetchAndRenderCodeGraph(selection: GraphSelection): Promise<void> {
    const repoPath = this.host.getActiveRepoPath();
    if (!repoPath) return;
    const seq = ++this.graphSeq;
    const isCurrent = () => seq === this.graphSeq;
    const includeTests = this.chkIncludeTests.checked;
    const viewMode = this.symbolGraphViewMode;
    const maxDepth = viewMode === 'trace' ? 5 : 2;
    this.graphSelection = selection;
    this.highlightGraphSelection();
    const label =
      selection.kind === 'route'
        ? selection.route
        : selection.kind === 'process'
          ? selection.processName
          : selection.name || selection.uid || '符号';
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
        const graphRequest = this.bridge.callTool<GraphPayload>(
          'app_get_symbol_graph',
          {
            uid,
            name,
            filePath,
            repoPath,
            includeTests,
            viewMode,
            maxDepth,
            deferImpact: true,
          },
          isCurrent,
        );
        // 已精确定位的函数可并行读取源码；图谱回来后会再核对中心节点位置。
        if (uid && filePath && previewLine) void this.renderCodeSource(filePath, previewLine);
        graph = await graphRequest;
      } else if (selection.kind === 'route') {
        graph = await this.bridge.callTool<GraphPayload>(
          'app_get_route_graph',
          {
            repoPath,
            route: selection.route,
          },
          isCurrent,
        );
      } else {
        graph = await this.bridge.callTool<GraphPayload>(
          'app_get_process_graph',
          {
            repoPath,
            processName: selection.processName,
            processId: selection.processId,
            includeTests,
          },
          isCurrent,
        );
      }
      if (seq !== this.graphSeq) return;
      this.codeGraphLoading.hidden = true;
      this.applyCodeGraph(graph);
      const center = graph.nodes.find((node) => node.role === 'center');
      if (selection.kind === 'symbol' && center?.symbolUid) {
        // 图谱先上屏，影响面独立查询，较慢的上游分析不会挡住画布和源码。
        this.renderCodeImpact(graph, true);
        const impact = await this.bridge
          .callTool<SymbolImpact>(
            'app_get_symbol_impact',
            { repoPath, uid: center.symbolUid, name: center.label, includeTests, maxDepth },
            isCurrent,
          )
          .catch(() => ({}));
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
    const activeRepoPath = this.host.getActiveRepoPath();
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

    if (!node.filePath || !activeRepoPath) {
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
    const methodRange =
      node.role === 'consumer' && node.startLine && node.endLine
        ? { startLine: node.startLine, endLine: node.endLine }
        : undefined;
    if (
      reuseSource &&
      !methodRange &&
      this.sourceLocation?.filePath === node.filePath &&
      this.sourceLocation.line === targetLine
    ) {
      return;
    }
    await this.renderCodeSource(node.filePath, targetLine, node.previewLines, methodRange);
  }

  /** 只接受当前选中位置的回包，避免切换函数后旧源码覆盖新内容。 */
  private async renderCodeSource(
    filePath: string,
    line?: number,
    previewLines?: string[],
    methodRange?: { startLine: number; endLine: number },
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
      const snippet = await this.bridge.callTool<CodeSnippetResult>(
        'app_read_code_snippet',
        {
          repoPath: this.host.getActiveRepoPath(),
          filePath,
          ...(line ? { targetLine: line } : {}),
        },
        isCurrent,
      );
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
  private async renderLinkedBusinessFlows(
    node: GraphNodeData,
    knownRefs?: LinkedBusinessFlowRef[],
  ): Promise<void> {
    const seq = ++this.linkedBizSeq;
    const activeRepoPath = this.host.getActiveRepoPath();
    if (!activeRepoPath || (!node.symbolUid && !node.filePath)) {
      this.codeLinkedBizBox.hidden = true;
      return;
    }

    const refs =
      knownRefs ??
      (await this.bridge
        .callTool<{ refs: LinkedBusinessFlowRef[] }>(
          'app_find_business_by_code',
          {
            repoPath: activeRepoPath,
            ...(node.symbolUid ? { symbolUid: node.symbolUid } : {}),
            ...(node.role !== 'route' && node.label ? { symbolName: node.label } : {}),
            ...(node.filePath ? { filePath: node.filePath } : {}),
          },
          () => seq === this.linkedBizSeq,
        )
        .then(
          (res) => res.refs || [],
          () => [],
        ));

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
        this.host.jumpToBusinessFlow(ref.flowId, ref.stepId);
      });
      this.codeLinkedBizList.appendChild(btn);
    }
  }

  /** 绑定代码视图内部的画布切换、搜索过滤、缩放及反推业务事件 */
  private bindEvents(): void {
    this.btnViewVertical.addEventListener('click', () => this.setCodeDisplayView('vertical'));
    this.btnViewHorizontal.addEventListener('click', () => this.setCodeDisplayView('horizontal'));
    this.btnViewStack.addEventListener('click', () => this.setCodeDisplayView('stack'));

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

    const activateBrowseButton = (btn: HTMLButtonElement) => {
      this.currentMode = (btn.dataset.mode as CodeBrowseSlotMode) || 'files';
      this.syncModeButtons();
      if (this.currentMode === 'files') {
        const q = this.codeSearchInput.value.trim();
        if (q) {
          void this.searchProjectFiles(q);
        } else {
          void this.ensureFileDirLoaded('');
        }
      }
      const ext = this.modeExtensions.get(this.currentMode);
      if (ext?.onActivate) {
        void ext.onActivate(this.buildExtensionContext());
      }
      this.renderCodeList();
      if (
        this.currentMode === 'routes' &&
        this.catalog?.routes.length &&
        this.currentCodeGraph?.sourceKind !== 'route'
      ) {
        void this.openRouteGraph(this.catalog.routes[0].route);
      }
    };

    this.modeButtons.forEach((btn, idx) => {
      btn.addEventListener('click', () => activateBrowseButton(btn));
      // 遵循 ARIA tablist 键盘交互：左右方向键、Home/End 切换左侧分段维度
      btn.addEventListener('keydown', (ev) => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(ev.key)) return;
        ev.preventDefault();
        let nextIdx = idx;
        if (ev.key === 'ArrowRight') nextIdx = (idx + 1) % this.modeButtons.length;
        else if (ev.key === 'ArrowLeft')
          nextIdx = (idx - 1 + this.modeButtons.length) % this.modeButtons.length;
        else if (ev.key === 'Home') nextIdx = 0;
        else if (ev.key === 'End') nextIdx = this.modeButtons.length - 1;
        const nextBtn = this.modeButtons[nextIdx];
        nextBtn.focus();
        activateBrowseButton(nextBtn);
      });
    });

    this.chkHideVendor.addEventListener('change', () => this.renderCodeList());

    this.codeSearchInput.addEventListener('input', () => {
      if (this.currentMode === 'routes' || this.modeExtensions.has(this.currentMode)) {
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
        const activeRepoPath = this.host.getActiveRepoPath();
        if (!activeRepoPath || !q) {
          this.symbolSearchHits = [];
          this.renderCodeList();
          return;
        }
        try {
          const res = await this.bridge.callTool<{ hits: SymbolHit[] }>('app_search_symbols', {
            repoPath: activeRepoPath,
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
      void this.host.onOpenFileInEditor(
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
      const context = `[Dev Atlas 代码路线参考]\n项目：${this.host.getActiveRepoPath()}\n入口：${this.currentCodeGraph.sourceKind}:${this.currentCodeGraph.sourceRef}\n标题：${this.currentCodeGraph.title}\n\n调用节点：\n${stepsText}`;
      this.host.onAttachReference({
        label: `代码路线: ${this.currentCodeGraph.title}`,
        text: `${this.currentCodeGraph.sourceKind}:${this.currentCodeGraph.sourceRef}`,
        context,
      });
    });

    this.btnDeriveBusiness.addEventListener('click', async () => {
      const activeRepoPath = this.host.getActiveRepoPath();
      if (!this.currentCodeGraph || !activeRepoPath) {
        this.host.showToast('请先在左侧选择一条代码路线或接口路由', 'error');
        return;
      }
      const activeGroup = this.host.getActiveGroup();
      const groupHint = activeGroup
        ? `（多文件夹组合「${activeGroup.name}」，成员：${activeGroup.folders.map((f) => `${f.alias}=${f.path}`).join('，')}）`
        : '';
      const prompt = [
        `请用 Dev Atlas 为项目 \`${activeRepoPath}\`${groupHint} 反推并保存一条业务动作卡片：`,
        `1. 调用 \`atlas_inspect_route\` 读取 \`repoPath: "${activeRepoPath}"\`、\`sourceKind: "${this.currentCodeGraph.sourceKind}"\`、\`target: "${this.currentCodeGraph.sourceRef}"\` 的完整调用链与源码片段；`,
        '2. 追通前后端两端实现与核心计算：后端必须通过 `dataSources` 写清查哪张表/字典、关键字段与筛选口径，前端必须通过 `inputs`/`outputs`/`formula`/`uiEffect` 写清用什么字段计算得出页面或 Canvas 展示（严禁写渲染框架 API 废话），禁止“请求业务接口”等空壳步骤名；',
        '3. 调用 `atlas_save_business_flow` 保存（传入同一 `repoPath`，`codeRefs.filePath` 保留成员前缀），务必填清 `domainPath`、`actor`、`triggerKind`、`entryLabel`、`lane`、每步真实的 `codeRefs`，以及 `confidence`（`verified`/`inferred`/`unconfirmed`）与 `evidenceNote`（严禁脑补，前后端字段差异或缺失校验标 `unconfirmed`）。',
      ].join('\n');

      if (this.bridge.canSendMessage()) {
        const sent = await this.bridge.sendMessage(prompt);
        if (sent) {
          this.host.enterFeatureLiveWatchBurst();
          this.host.showToast('已发送功能路线反推指令，生成后在「功能路线」查看', 'success');
          return;
        }
      }

      this.host.enterFeatureLiveWatchBurst();
      this.host.openExportModal('当前为独立全屏视图：复制下方指令发给对话即可反推', prompt);
    });
  }

  /** 清理搜索防抖定时器、雷达面板与画布实例 */
  dispose(): void {
    window.clearTimeout(this.searchTimer);
    this.searchTimer = undefined;
    this.gitImpactPanel.dispose();
    this.codeCanvas.dispose();
  }
}
