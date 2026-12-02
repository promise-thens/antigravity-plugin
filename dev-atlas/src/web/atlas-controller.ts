/**
 * Atlas 前端核心协调门面控制器（atlas-controller.ts）
 * 职责：
 * 1. 保持对外的 AtlasController 类与全部 public 方法签名 100% 兼容，供 main.ts / journey-controller.ts 直接调用；
 * 2. 维护跨视图共享的工作区元数据（activeRepoPath / activeGroup / workspaceGroups / recentRoots / activeWorkspaces）；
 * 3. 将四大领域逻辑分别委托给 CodeViewController、FeatureViewController、ProjectsModalController、AtlasContextMenuController；
 * 4. 统一管理共享的 Markdown 导出弹窗与双画布高清 SVG / 2x PNG 导出弹出面板。
 */

import type {
  BusinessFlow,
  BusinessJourney,
  CodeBrowseMode,
  DeleteProjectMode,
  DevAtlasTab,
  ProjectInfo,
  SaveExportedAssetResult,
  WorkspaceGroup,
} from '../shared/protocol.js';
import {
  AtlasContextMenuController,
  copyTextToClipboard,
  el,
  positionPopoverNearTrigger,
  type ResearchAngle,
} from './atlas-context-menu.js';
import type { AppBridge } from './bridge.js';
import type { CanvasExportMeta } from './canvas-viewport.js';
import {
  CodeViewController,
  type CodeDisplayView,
  type SymbolTarget,
} from './code-view-controller.js';
import { FeatureViewController } from './feature-view-controller.js';
import { ProjectsModalController } from './projects-modal.js';
import type { Reference } from './references.js';
import { serializeStandaloneSvg, svgToPngBase64 } from './svg-export.js';

export type { CodeDisplayView, ResearchAngle };

/** 画布导出保存目标目录 */
type CanvasExportDestination = 'workspace' | 'downloads' | 'desktop';

/** AtlasController 对外部主入口提供的事件回调契约 */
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

/**
 * 代码路线 / 功能路线 / 索引管理协调门面控制器：
 * 懒加载管理底层 GitNexus 索引状态与图谱渲染，并通过轻量回调与文件编辑器、业务路线控制器双向打通。
 */
export class AtlasController {
  private readonly bridge: AppBridge;
  private readonly callbacks: AtlasControllerCallbacks;

  private activeRepoPath = '';
  private activeGroup: WorkspaceGroup | null = null;
  private workspaceGroups: WorkspaceGroup[] = [];
  private recentRoots: string[] = [];
  private activeWorkspaces: string[] = [];

  /** P2-2 画布图片导出目标目录偏好（代码图谱与功能导图共用） */
  private exportDestination: CanvasExportDestination = 'workspace';
  private exportPopovers: Array<HTMLDivElement & { hidePopover?: () => void }> = [];

  // 共享 Markdown / 指令导出弹窗 DOM
  private readonly modalExport = el<HTMLDialogElement>('modal-export');
  private readonly modalExportTitle = el<HTMLHeadingElement>('modal-export-title');
  private readonly modalExportText = el<HTMLTextAreaElement>('modal-export-text');
  private readonly btnExportCopy = el<HTMLButtonElement>('btn-export-copy');
  private readonly btnExportClose = el<HTMLButtonElement>('btn-export-close');

  // 四大职责子控制器
  private readonly projectsModal: ProjectsModalController;
  private readonly codeView: CodeViewController;
  private readonly featureView: FeatureViewController;
  private readonly contextMenu: AtlasContextMenuController;

  constructor(bridge: AppBridge, callbacks: AtlasControllerCallbacks) {
    this.bridge = bridge;
    this.callbacks = callbacks;

    this.projectsModal = new ProjectsModalController(bridge, {
      getActiveRepoPath: () => this.activeRepoPath,
      getWorkspaceGroups: () => this.workspaceGroups,
      setWorkspaceGroups: (groups) => {
        this.workspaceGroups = groups;
      },
      getRecentRoots: () => this.recentRoots,
      getActiveWorkspaces: () => this.activeWorkspaces,
      onProjectsUpdated: (projects) => this.callbacks.onProjectsUpdated(projects),
      onGroupsUpdated: (groups, switchToRoot) =>
        this.callbacks.onGroupsUpdated(groups, switchToRoot),
      onSwitchRoot: (repoPath) => this.callbacks.onSwitchRoot(repoPath),
      onSwitchTab: (tab) => this.callbacks.onSwitchTab(tab),
      onActiveProjectScanCompleted: async () => {
        await this.codeView.refreshAfterScanComplete();
      },
      onActiveProjectDeleted: (mode: DeleteProjectMode) => {
        this.codeView.resetAfterProjectDelete();
        if (mode === 'all') {
          this.featureView.resetAfterFullProjectDelete();
        }
      },
      showToast: (msg, kind) => this.callbacks.showToast(msg, kind),
    });

    this.contextMenu = new AtlasContextMenuController(bridge, {
      getActiveRepoPath: () => this.activeRepoPath,
      getCurrentCodeGraph: () => this.codeView.getCurrentCodeGraph(),
      getBusinessFlows: () => this.featureView.getBusinessFlows(),
      getProjectOverview: () => this.featureView.getProjectOverview(),
      flowsUnderDomain: (domainPath) => this.featureView.flowsUnderDomain(domainPath),
      dispatchDeepenTarget: (target) => this.featureView.dispatchDeepenTarget(target),
      openExportModal: (title, markdown) => this.openExportModal(title, markdown),
      onOpenFileInEditor: (relPath, line) => this.callbacks.onOpenFileInEditor(relPath, line),
      onAttachReference: (item) => this.callbacks.onAttachReference(item),
      showToast: (msg, kind) => this.callbacks.showToast(msg, kind),
    });

    this.codeView = new CodeViewController(bridge, {
      getActiveRepoPath: () => this.activeRepoPath,
      getActiveGroup: () => this.activeGroup,
      getCurrentProject: () => this.projectsModal.currentProject(),
      getProjects: () => this.projectsModal.getCachedProjects(),
      startScan: (repoPath, force) => this.projectsModal.startScan(repoPath, force),
      onSwitchRoot: (repoPath) => this.callbacks.onSwitchRoot(repoPath),
      onSwitchTab: (tab) => this.callbacks.onSwitchTab(tab),
      onOpenFileInEditor: (relPath, line) => this.callbacks.onOpenFileInEditor(relPath, line),
      onAttachReference: (item) => this.callbacks.onAttachReference(item),
      jumpToBusinessFlow: (flowId, stepId) => this.jumpToBusinessFlow(flowId, stepId),
      jumpToBusinessJourney: (journeyId, nodeId) =>
        this.callbacks.onJumpToBusinessJourney?.(journeyId, nodeId),
      enterFeatureLiveWatchBurst: () => this.featureView.enterLiveWatchBurst(),
      openExportModal: (title, markdown) => this.openExportModal(title, markdown),
      openContextMenu: (target, ev) => this.contextMenu.open(target, ev),
      showToast: (msg, kind) => this.callbacks.showToast(msg, kind),
    });

    this.featureView = new FeatureViewController(bridge, {
      getActiveRepoPath: () => this.activeRepoPath,
      getActiveGroup: () => this.activeGroup,
      refreshProjects: () => this.refreshProjects(),
      onFlowsUpdated: (flows) => this.callbacks.onFlowsUpdated?.(flows),
      onSwitchTab: (tab) => this.callbacks.onSwitchTab(tab),
      onOpenFileInEditor: (relPath, line) => this.callbacks.onOpenFileInEditor(relPath, line),
      onJumpToBusinessJourney: (journeyId, nodeId) =>
        this.callbacks.onJumpToBusinessJourney?.(journeyId, nodeId),
      openSymbolInCodeTab: (target) => this.codeView.switchToSymbolsAndOpen(target),
      openExportModal: (title, markdown) => this.openExportModal(title, markdown),
      openContextMenu: (target, ev) => this.contextMenu.open(target, ev),
      showToast: (msg, kind) => this.callbacks.showToast(msg, kind),
    });

    this.bindExportModal();
    this.bindExportPopovers();
    this.syncHostCapabilities();
  }

  /** 根据宿主能力更新对话交互按钮显示状态 */
  syncHostCapabilities(): void {
    this.codeView.syncHostCapabilities();
    this.featureView.syncHostCapabilities();
  }

  /** 同步更新后的业务路线集合（用于功能详情卡反向显示所属业务路线） */
  setBusinessJourneys(journeys: BusinessJourney[]): void {
    this.featureView.setBusinessJourneys(journeys);
  }

  /** 供外部控制器复用统一的 Markdown / 指令导出弹窗 */
  openExportModal(title: string, markdown: string): void {
    this.modalExportTitle.textContent = title;
    this.modalExportText.value = markdown;
    this.modalExport.showModal();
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
    this.codeView.resetForRootChange();
    this.featureView.resetForRootChange();
    this.projectsModal.updateIndexStatusPill();
  }

  /** 按当前活跃 Tab 控制代码/功能工作区的侧边栏展开/收起 */
  setSidebarCollapsed(collapsed: boolean, tab: DevAtlasTab): void {
    if (tab === 'code') {
      this.codeView.setSidebarCollapsed(collapsed);
    } else if (tab === 'feature') {
      this.featureView.setSidebarCollapsed(collapsed);
    }
  }

  /** 确保已拉取项目与索引列表（懒加载，不拖慢首屏文件编辑启动） */
  async ensureProjectsLoaded(): Promise<ProjectInfo[]> {
    return this.projectsModal.ensureProjectsLoaded();
  }

  getCachedProjects(): ProjectInfo[] {
    return this.projectsModal.getCachedProjects();
  }

  /** 刷新全部项目与索引状态 */
  async refreshProjects(): Promise<ProjectInfo[]> {
    return this.projectsModal.refreshProjects();
  }

  /** 切换到「代码路线」或「功能路线」或响应工具定位请求时激活加载 */
  async activateForTab(
    tab: DevAtlasTab,
    options?: { mode?: CodeBrowseMode; target?: string },
  ): Promise<void> {
    if (tab === 'editor' || tab === 'business') return;

    await this.ensureProjectsLoaded();
    if (options?.mode) {
      this.codeView.applyModeOption(options.mode);
    }

    if (tab === 'code') {
      await this.codeView.activate(options);
    } else if (tab === 'feature') {
      await this.featureView.activate();
    }
  }

  /** 确保已为当前项目加载过功能路线列表（供业务路线 Tab 联动选择器复用） */
  async ensureBusinessFlowsLoaded(): Promise<BusinessFlow[]> {
    return this.featureView.ensureLoaded();
  }

  /** 从文件编辑器一键跳转到「项目文件」目录树定位并打开该文件的路由或首个实时执行流 */
  async inspectFileInCodeTab(relPath: string): Promise<void> {
    return this.codeView.inspectFileInCodeTab(relPath);
  }

  /** 打开「项目与索引管理」弹窗 */
  async openProjectsModal(): Promise<void> {
    return this.projectsModal.openProjectsModal();
  }

  /** 切回工作台或实时监听命中更新时静默刷新功能路线 */
  async refreshBusinessFlowsSilently(opts: { fromLiveWatch?: boolean } = {}): Promise<void> {
    return this.featureView.refreshSilently(opts);
  }

  /** 从代码视图或业务路线一键跳转到功能思维导图中的对应功能卡片或步骤 */
  jumpToBusinessFlow(flowId: string, stepId?: string): void {
    this.featureView.jumpToBusinessFlow(flowId, stepId);
  }

  openProcessGraph(processName: string, processId?: string): Promise<void> {
    return this.codeView.openProcessGraph(processName, processId);
  }

  openRouteGraph(route: string): Promise<void> {
    return this.codeView.openRouteGraph(route);
  }

  openSymbolGraph(target: SymbolTarget): Promise<void> {
    return this.codeView.openSymbolGraph(target);
  }

  /** 启动后台扫描任务并轮询进度 */
  async startScan(repoPath: string, force = false): Promise<void> {
    return this.projectsModal.startScan(repoPath, force);
  }

  /** 打开「组合多文件夹」创建或编辑弹窗 */
  openWorkspaceGroupModal(group?: WorkspaceGroup): void {
    this.projectsModal.openWorkspaceGroupModal(group);
  }

  /** 收起节点右键上下文菜单并清空暂存目标 */
  hideContextMenu(): void {
    this.contextMenu.hide();
  }

  /** 绑定共享导出弹窗的复制与关闭按钮 */
  private bindExportModal(): void {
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

  /** 为代码路线与功能思维导图统一绑定高清 SVG / 2x PNG 导出弹出面板（避免两套重复实现） */
  private bindExportPopovers(): void {
    const codeTarget = this.codeView.getExportTarget();
    const featureTarget = this.featureView.getExportTarget();
    this.exportPopovers = [codeTarget.popoverEl, featureTarget.popoverEl];
    this.setupCanvasExportPopover(codeTarget);
    this.setupCanvasExportPopover(featureTarget);
  }

  /** 同步全部导出弹出面板中的保存目录选中态，保持跨画布偏好一致 */
  private syncExportDestinationButtons(): void {
    for (const pop of this.exportPopovers) {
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
            const copied = await copyTextToClipboard(
              svgText,
              `已复制高清 SVG（${width}×${height}）到剪贴板`,
              this.callbacks.showToast,
            );
            if (!copied) {
              this.callbacks.showToast(
                '当前环境限制剪贴板写入，请点击「保存 SVG 矢量图」',
                'info',
              );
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

  /** 释放全部子控制器的定时器、事件监听与画布资源 */
  dispose(): void {
    this.codeView.dispose();
    this.featureView.dispose();
    this.projectsModal.dispose();
    this.contextMenu.dispose();
  }
}
