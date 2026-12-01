import './styles.css';
import type {
  CodeBrowseMode,
  DevAtlasTab,
  FileReadResult,
  FileStatResult,
  FileWriteResult,
  MdViewMode,
  OpenWorkspaceResult,
  SearchResults,
  TreeEntry,
  WorkspaceGroup,
} from '../shared/protocol.js';
import { AtlasController } from './atlas-controller.js';
import { AppBridge } from './bridge.js';
import { renderConflict } from './conflict.js';
import { EditorTabsManager, type EditorTabState } from './editor-tabs.js';
import { CodeEditor } from './editor.js';
import { JourneyController } from './journey-controller.js';
import {
  renderMarkdownPreview,
  resolveDocumentLink,
  toggleNthTaskInSource,
} from './markdown.js';
import { type Reference, ReferenceList } from './references.js';
import { SidebarTree } from './sidebar.js';

interface HistoryEntry {
  relPath: string;
  cursor?: number;
  top?: number;
}

/** 提取相对路径末级文件名 */
function fileNameOfPath(relPath: string): string {
  const clean = relPath.replace(/[\\/]+$/, '');
  const idx = clean.lastIndexOf('/');
  return idx >= 0 ? clean.slice(idx + 1) || clean : clean;
}

/** 提取相对路径所在父目录（用于区分重名文件与 group:<id> 成员路径） */
function parentDirOfPath(relPath: string): string {
  const idx = relPath.lastIndexOf('/');
  if (idx <= 0) return '';
  const dir = relPath.slice(0, idx);
  return dir.length > 22 ? `…${dir.slice(-21)}` : dir;
}

/** 根据文件后缀判断是否为 Markdown 文档 */
function isMarkdownFile(relPath: string): boolean {
  return /\.(?:md|markdown|mdx)$/i.test(relPath);
}

/** 提取目录末级名称作为顶栏展示名 */
function basenameOf(dirPath: string): string {
  const clean = dirPath.replace(/[\\/]+$/, '');
  if (!clean) return '工作区';
  const idx = clean.lastIndexOf('/');
  return idx >= 0 ? clean.slice(idx + 1) || clean : clean;
}

/** 从完整路径截取简洁项目标识 */
function parentPreviewOf(dirPath: string): string {
  return dirPath.replace(/^\/Users\/[^/]+/, '~');
}

/** 轻量模态 Toast 提示 */
function showToast(
  message: string,
  level: boolean | 'info' | 'success' | 'error' = 'info',
): void {
  const container = document.getElementById('toast-container');
  if (!container) return;
  const isError = level === true || level === 'error';
  const el = document.createElement('div');
  el.className = `toast${isError ? ' error' : level === 'success' ? ' success' : ''}`;
  el.textContent = message;
  container.appendChild(el);
  window.setTimeout(() => {
    el.remove();
  }, isError ? 4200 : 2600);
}

async function bootstrap(): Promise<void> {
  const bridge = new AppBridge();

  // 当前工作区与 UI 状态
  let rootPath = '';
  let activeWorkspaces: string[] = [];
  let recentRoots: string[] = [];
  let workspaceGroups: WorkspaceGroup[] = [];
  let activeGroup: WorkspaceGroup | null = null;
  let activeTab: DevAtlasTab = 'editor';
  const sidebarCollapsedByTab: Record<DevAtlasTab, boolean> = {
    editor: false,
    code: false,
    feature: false,
    business: false,
  };
  let mdViewMode: MdViewMode = 'split';
  let showIgnored = false;
  let searchMode: 'path' | 'content' = 'path';
  const editorTabs = new EditorTabsManager();
  const getCurrentTab = (): EditorTabState | null => editorTabs.getActiveTab();
  let mdRenderTimer: number | undefined;

  // 编辑器前进/后退历史栈
  const history: HistoryEntry[] = [];
  let historyIndex = -1;

  // 核心 DOM 引用
  const workspaceEl = document.getElementById('workspace')!;
  const workspaceNameEl = document.getElementById('workspace-name')!;
  const workspaceGroupBadgeEl = document.getElementById('workspace-group-badge')!;
  const recentPopover = document.getElementById('recent-popover') as HTMLElement & {
    hidePopover?: () => void;
    matches?: (selector: string) => boolean;
  };
  const recentPopoverBody = document.getElementById('recent-popover-body')!;
  const breadcrumbEl = document.getElementById('breadcrumb')!;
  const dirtyDotEl = document.getElementById('dirty-dot')!;
  const mdModeGroupEl = document.getElementById('md-mode-group')!;
  const btnInspectRouteEl = document.getElementById('btn-inspect-file-route') as HTMLButtonElement;
  const btnAttachFileEl = document.getElementById('btn-attach-file') as HTMLButtonElement;
  const btnSaveFileEl = document.getElementById('btn-save-file') as HTMLButtonElement;
  const btnNavBackEl = document.getElementById('btn-nav-back') as HTMLButtonElement;
  const btnNavForwardEl = document.getElementById('btn-nav-forward') as HTMLButtonElement;
  const externalBannerEl = document.getElementById('external-banner')!;
  const externalBannerTextEl = document.getElementById('external-banner-text')!;
  const emptyStateEl = document.getElementById('empty-state')!;
  const editorStageEl = document.getElementById('editor-stage')!;
  const cmHostEl = document.getElementById('cm-host')!;
  const splitResizerEl = document.getElementById('split-resizer')!;
  const mdPreviewEl = document.getElementById('md-preview')!;
  const statusLangEl = document.getElementById('status-lang')!;
  const statusCursorEl = document.getElementById('status-cursor')!;
  const statusLinesEl = document.getElementById('status-lines')!;
  const statusMessageEl = document.getElementById('status-message')!;
  const selectionPillEl = document.getElementById('selection-pill') as HTMLButtonElement;
  const searchInputEl = document.getElementById('search-input') as HTMLInputElement;
  const searchModeBtnEl = document.getElementById('btn-search-mode') as HTMLButtonElement;
  const clearSearchBtnEl = document.getElementById('btn-clear-search') as HTMLButtonElement;
  const contextMenuEl = document.getElementById('file-context-menu')!;
  const editorPaneEl = document.querySelector<HTMLElement>('.editor-pane');
  const editorToolbarEl = document.querySelector<HTMLElement>('.editor-toolbar');

  // 兼容 Wave 2B：优先挂载到 app.html 静态声明的 #editor-tabs；尚未声明时在 .editor-toolbar 前自动创建占位宿主
  const existingTabsHostEl = document.getElementById('editor-tabs');
  const hasStaticTabsHost = Boolean(existingTabsHostEl);
  const editorTabsEl = (() => {
    if (existingTabsHostEl) return existingTabsHostEl;
    const host = document.createElement('div');
    host.id = 'editor-tabs';
    host.className = 'editor-tabs';
    host.setAttribute('role', 'tablist');
    host.setAttribute('aria-label', '已打开文件标签页');
    host.hidden = true;
    // 无外部 CSS 时提供紧凑兜底横排布局，待 2B 在 app.html/styles.css 正式接管后不会触发此分支
    host.style.display = 'flex';
    host.style.alignItems = 'center';
    host.style.gap = '4px';
    host.style.padding = '4px 8px 0';
    host.style.overflowX = 'auto';
    host.style.background = 'var(--bg-chrome)';
    host.style.borderBottom = '1px solid var(--border-subtle)';
    host.style.flexShrink = '0';
    if (editorPaneEl && editorToolbarEl) {
      editorPaneEl.insertBefore(host, editorToolbarEl);
    } else {
      editorPaneEl?.prepend(host);
    }
    return host;
  })();

  // 标签页右键菜单（复用现有 .context-menu 浅/深色卡片样式，支持由 2B 在 app.html 预置或动态补齐）
  const tabContextMenuEl = (() => {
    const existing = document.getElementById('editor-tab-context-menu');
    if (existing) return existing;
    const menu = document.createElement('div');
    menu.id = 'editor-tab-context-menu';
    menu.className = 'context-menu editor-tab-context-menu';
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', '标签页右键菜单');
    menu.hidden = true;

    const actions: Array<{ action: string; label: string }> = [
      { action: 'close-current', label: '关闭当前' },
      { action: 'close-others', label: '关闭其他' },
      { action: 'close-saved', label: '关闭已保存' },
    ];
    for (const item of actions) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.setAttribute('role', 'menuitem');
      btn.dataset.tabAction = item.action;
      btn.textContent = item.label;
      menu.appendChild(btn);
    }
    (editorPaneEl ?? document.body).appendChild(menu);
    return menu;
  })();

  // 上下文引用清单管理器
  const references = new ReferenceList(bridge, (msg) => showToast(msg, true));
  document.getElementById('context-close')?.addEventListener('click', () => {
    (document.getElementById('context-dialog') as HTMLDialogElement).close();
  });
  document.getElementById('context-cancel')?.addEventListener('click', () => {
    (document.getElementById('context-dialog') as HTMLDialogElement).close();
  });

  // ============================================================================
  // 通用弹窗辅助函数（新建/重命名、确认删除、未保存拦截）
  // ============================================================================

  function openPromptModal(opts: {
    title: string;
    desc: string;
    initialValue?: string;
    validate?: (val: string) => string | null;
  }): Promise<string | null> {
    const dialog = document.getElementById('modal-prompt') as HTMLDialogElement;
    const titleEl = document.getElementById('modal-prompt-title')!;
    const descEl = document.getElementById('modal-prompt-desc')!;
    const inputEl = document.getElementById('modal-prompt-input') as HTMLInputElement;
    const errEl = document.getElementById('modal-prompt-error')!;
    const cancelBtn = document.getElementById('modal-prompt-cancel')!;
    const formEl = dialog.querySelector('form')!;

    titleEl.textContent = opts.title;
    descEl.textContent = opts.desc;
    inputEl.value = opts.initialValue ?? '';
    errEl.hidden = true;
    errEl.textContent = '';

    return new Promise((resolve) => {
      let settled = false;
      const finish = (val: string | null) => {
        if (settled) return;
        settled = true;
        formEl.onsubmit = null;
        cancelBtn.onclick = null;
        dialog.oncancel = null;
        if (dialog.open) dialog.close();
        resolve(val);
      };

      formEl.onsubmit = (e) => {
        e.preventDefault();
        const trimmed = inputEl.value.trim();
        const msg = opts.validate ? opts.validate(trimmed) : trimmed ? null : '名称不能为空';
        if (msg) {
          errEl.textContent = msg;
          errEl.hidden = false;
          inputEl.focus();
          return;
        }
        finish(trimmed);
      };
      cancelBtn.onclick = () => finish(null);
      dialog.oncancel = (e) => {
        e.preventDefault();
        finish(null);
      };

      dialog.showModal();
      inputEl.focus();
      inputEl.select();
    });
  }

  function openDeleteConfirm(relPath: string, isDir: boolean): Promise<boolean> {
    const dialog = document.getElementById('modal-delete') as HTMLDialogElement;
    const descEl = document.getElementById('modal-delete-desc')!;
    const cancelBtn = document.getElementById('modal-delete-cancel')!;
    const formEl = dialog.querySelector('form')!;

    descEl.textContent = `确认永久删除${isDir ? '目录及其所有内容' : '文件'}「${relPath}」吗？此操作无法撤销。`;

    return new Promise((resolve) => {
      let settled = false;
      const finish = (confirmed: boolean) => {
        if (settled) return;
        settled = true;
        formEl.onsubmit = null;
        cancelBtn.onclick = null;
        dialog.oncancel = null;
        if (dialog.open) dialog.close();
        resolve(confirmed);
      };
      formEl.onsubmit = (e) => {
        e.preventDefault();
        finish(true);
      };
      cancelBtn.onclick = () => finish(false);
      dialog.oncancel = (e) => {
        e.preventDefault();
        finish(false);
      };
      dialog.showModal();
    });
  }

  function confirmLeaveDirtyForTab(
    tab: EditorTabState | null,
    customDesc?: string,
  ): Promise<'save' | 'discard' | 'cancel'> {
    if (!tab?.dirty) return Promise.resolve('discard');
    const dialog = document.getElementById('modal-unsaved') as HTMLDialogElement;
    const descEl = document.getElementById('modal-unsaved-desc')!;
    const cancelBtn = document.getElementById('modal-unsaved-cancel')!;
    const discardBtn = document.getElementById('modal-unsaved-discard')!;
    const saveBtn = document.getElementById('modal-unsaved-save')!;

    descEl.textContent = customDesc ?? `文件「${tab.relPath}」还有尚未保存的修改，关闭前如何处理？`;

    return new Promise((resolve) => {
      let settled = false;
      const finish = (choice: 'save' | 'discard' | 'cancel') => {
        if (settled) return;
        settled = true;
        cancelBtn.onclick = null;
        discardBtn.onclick = null;
        saveBtn.onclick = null;
        dialog.oncancel = null;
        if (dialog.open) dialog.close();
        resolve(choice);
      };
      cancelBtn.onclick = () => finish('cancel');
      discardBtn.onclick = () => finish('discard');
      saveBtn.onclick = () => finish('save');
      dialog.oncancel = (e) => {
        e.preventDefault();
        finish('cancel');
      };
      dialog.showModal();
    });
  }

  // ============================================================================
  // 视角切换与侧边栏折叠控制
  // ============================================================================

  function syncSidebarCollapseUi(): void {
    const collapsed = sidebarCollapsedByTab[activeTab];
    workspaceEl.classList.toggle('sidebar-collapsed', activeTab === 'editor' && collapsed);
    atlas.setSidebarCollapsed(collapsed, activeTab);
    if (activeTab === 'business') {
      journey.setSidebarCollapsed(collapsed);
    }
  }

  async function switchWorkspaceTab(
    tab: DevAtlasTab,
    atlasOptions?: { mode?: CodeBrowseMode; target?: string; journeyId?: string; nodeId?: string },
  ): Promise<void> {
    if (activeTab === 'editor' && tab !== 'editor') {
      const current = getCurrentTab();
      if (current) {
        editorTabs.updateViewport(current.relPath, editor.getCursorPos(), editor.getScrollTop());
      }
    }
    activeTab = tab;
    document.querySelectorAll<HTMLButtonElement>('#workspace-mode-group .mode-tab').forEach((btn) => {
      const isSelected = btn.dataset.tab === tab;
      btn.classList.toggle('active', isSelected);
      btn.setAttribute('aria-selected', String(isSelected));
      btn.toggleAttribute('focusgroupstart', isSelected);
      // 手动漫游 tabindex，保证不支持 focusgroup 的 WebView 下也支持方向键切 Tab
      btn.tabIndex = isSelected ? 0 : -1;
    });
    document.querySelectorAll<HTMLElement>('.view-panel').forEach((panel) => {
      const match = panel.dataset.tabPanel === tab;
      panel.hidden = !match;
      panel.classList.toggle('active', match);
    });

    syncSidebarCollapseUi();
    hideSelectionPill();
    // 切换工作台标签时顺手收起画布、大纲及标签页右键菜单，避免浮层残留
    tabContextMenuEl.hidden = true;
    atlas.hideContextMenu();

    if (tab === 'code' || tab === 'feature') {
      await atlas.activateForTab(tab, atlasOptions);
      if (tab === 'feature') {
        void journey.refreshSilently();
      }
    } else if (tab === 'business') {
      await Promise.all([
        atlas.ensureBusinessFlowsLoaded(),
        journey.activate({
          journeyId: atlasOptions?.journeyId,
          nodeId: atlasOptions?.nodeId,
        }),
      ]);
    } else if (getCurrentTab()) {
      editor.focus();
      void checkExternalModification();
    }
  }

  const modeTabs = Array.from(
    document.querySelectorAll<HTMLButtonElement>('#workspace-mode-group .mode-tab'),
  );
  modeTabs.forEach((btn, idx) => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.tab as DevAtlasTab;
      if (tab) void switchWorkspaceTab(tab);
    });
    // 无 focusgroup 原生支持环境下提供键盘左右/Home/End 切换视角（仅移动焦点不强切大视图，按回车/空格激活或跟随点击）
    btn.addEventListener('keydown', (ev) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(ev.key)) return;
      ev.preventDefault();
      let nextIdx = idx;
      if (ev.key === 'ArrowRight') nextIdx = (idx + 1) % modeTabs.length;
      else if (ev.key === 'ArrowLeft') nextIdx = (idx - 1 + modeTabs.length) % modeTabs.length;
      else if (ev.key === 'Home') nextIdx = 0;
      else if (ev.key === 'End') nextIdx = modeTabs.length - 1;
      const nextBtn = modeTabs[nextIdx];
      nextBtn.focus();
      const tab = nextBtn.dataset.tab as DevAtlasTab;
      if (tab) void switchWorkspaceTab(tab);
    });
  });

  document.getElementById('btn-toggle-sidebar')?.addEventListener('click', () => {
    sidebarCollapsedByTab[activeTab] = !sidebarCollapsedByTab[activeTab];
    syncSidebarCollapseUi();
  });

  // ============================================================================
  // CodeMirror 编辑器、Markdown 双栏预览与选区浮动胶囊
  // ============================================================================

  function setStatusMessage(msg: string): void {
    statusMessageEl.textContent = msg;
    if (msg) {
      window.setTimeout(() => {
        if (statusMessageEl.textContent === msg) {
          statusMessageEl.textContent = '';
        }
      }, 3200);
    }
  }

  function hideSelectionPill(): void {
    selectionPillEl.hidden = true;
  }

  function updateSelectionPill(): void {
    if (!getCurrentTab() || activeTab !== 'editor' || mdViewMode === 'preview') {
      hideSelectionPill();
      return;
    }
    if (!bridge.canUpdateModelContext()) {
      hideSelectionPill();
      return;
    }
    const sel = editor.getSelectionInfo();
    if (!sel.hasSelection || !sel.text.trim()) {
      hideSelectionPill();
      return;
    }
    const rect = editor.getSelectionRect();
    if (!rect) {
      hideSelectionPill();
      return;
    }
    selectionPillEl.hidden = false;
    // 以编辑器宿主可视区域为边界夹紧浮动胶囊，避免选区在行首时左侧裁切或压到侧边栏
    const hostRect = cmHostEl.getBoundingClientRect();
    const pillW = selectionPillEl.offsetWidth || 160;
    const pillH = selectionPillEl.offsetHeight || 30;
    const minLeft = Math.max(12, hostRect.left + 12);
    const maxLeft = Math.max(
      minLeft,
      Math.min(window.innerWidth - pillW - 12, hostRect.right - pillW - 12),
    );
    const left = Math.max(minLeft, Math.min(maxLeft, rect.anchorX - pillW / 2));

    const minTop = Math.max(52, hostRect.top + 8);
    const maxTop = Math.max(
      minTop,
      Math.min(window.innerHeight - pillH - 12, hostRect.bottom - pillH - 8),
    );
    const preferBottom = rect.bottom + pillH + 12 < Math.min(window.innerHeight, hostRect.bottom);
    const rawTop = preferBottom ? rect.bottom + 6 : rect.top - pillH - 6;
    const top = Math.max(minTop, Math.min(maxTop, rawTop));
    selectionPillEl.style.left = `${left}px`;
    selectionPillEl.style.top = `${top}px`;
  }

  function attachReferenceItem(item: Reference): void {
    if (!bridge.canUpdateModelContext()) {
      showToast('当前视图不支持附带到对话，请从具体对话内打开 Dev Atlas', true);
      return;
    }
    references.add(item, true);
    showToast(`已附带「${item.label}」到下次对话`);
  }

  function quoteCurrentSelection(): void {
    const active = getCurrentTab();
    if (!active) return;
    const sel = editor.getSelectionInfo();
    if (!sel.hasSelection || !sel.text.trim()) return;
    const lineLabel = sel.startLine === sel.endLine ? `L${sel.startLine}` : `L${sel.startLine}-L${sel.endLine}`;
    const label = `${active.relPath}:${lineLabel}`;
    const context = `文件 \`${active.absPath}\`（${lineLabel}）：\n\`\`\`\n${sel.text}\n\`\`\``;
    attachReferenceItem({ label, text: sel.text, context });
    hideSelectionPill();
  }

  function attachCurrentFile(): void {
    const active = getCurrentTab();
    if (!active) return;
    const content = editor.getValue();
    const preview = content.length > 4000 ? `${content.slice(0, 4000)}\n...(已截断)` : content;
    attachReferenceItem({
      label: active.relPath,
      text: preview,
      context: `完整文件 \`${active.absPath}\`：\n\`\`\`\n${content}\n\`\`\``,
    });
  }

  selectionPillEl.addEventListener('click', quoteCurrentSelection);

  const editor = new CodeEditor(cmHostEl, {
    onChange: (nextValue) => {
      const active = getCurrentTab();
      if (!active) return;
      const wasDirty = active.dirty;
      editorTabs.updateDraft(active.relPath, nextValue);
      dirtyDotEl.hidden = !active.dirty;
      if (wasDirty !== active.dirty) {
        syncActiveTabDirtyBadge();
      }
      if (isMarkdownFile(active.relPath) && mdViewMode !== 'edit') {
        scheduleMarkdownPreview();
      }
    },
    onSave: () => {
      void saveCurrentFile(false);
    },
    onSelectionChange: () => {
      const active = getCurrentTab();
      if (active) {
        editorTabs.updateViewport(active.relPath, editor.getCursorPos(), editor.getScrollTop());
      }
      const summary = editor.getCursorSummary();
      statusCursorEl.textContent = `行 ${summary.line}, 列 ${summary.col}`;
      statusLinesEl.textContent = `${summary.lines} 行`;
      updateSelectionPill();
    },
    onQuoteSelection: quoteCurrentSelection,
    onAttachFile: attachCurrentFile,
    onScroll: () => {
      const active = getCurrentTab();
      if (active) {
        editorTabs.updateViewport(active.relPath, editor.getCursorPos(), editor.getScrollTop());
      }
      updateSelectionPill();
    },
  });

  function renderBreadcrumb(relPath: string): void {
    breadcrumbEl.textContent = '';
    if (!relPath) {
      const span = document.createElement('span');
      span.className = 'breadcrumb-placeholder';
      span.textContent = '未打开文件';
      breadcrumbEl.appendChild(span);
      return;
    }
    const parts = relPath.split('/').filter(Boolean);
    parts.forEach((seg, idx) => {
      if (idx > 0) {
        const sep = document.createElement('span');
        sep.className = 'breadcrumb-sep';
        sep.textContent = '/';
        breadcrumbEl.appendChild(sep);
      }
      const el = document.createElement('span');
      el.className = 'breadcrumb-seg';
      el.textContent = seg;
      breadcrumbEl.appendChild(el);
    });
  }

  function renderMarkdownNow(): void {
    const active = getCurrentTab();
    if (!active || !isMarkdownFile(active.relPath) || mdViewMode === 'edit') return;
    const source = editor.getValue();
    renderMarkdownPreview(mdPreviewEl, source, {
      onToggleTask: (taskIdx, checked) => {
        const updated = toggleNthTaskInSource(editor.getValue(), taskIdx, checked);
        if (updated !== null) {
          editor.replaceContent(updated);
          renderMarkdownNow();
        }
      },
      onOpenLink: (url) => {
        void bridge.openExternalLink(url).then((ok) => {
          if (!ok) showToast(`无法在当前宿主中打开外部链接：${url}`, true);
        });
      },
      onProjectLink: (href) => {
        const current = getCurrentTab();
        if (!current) return;
        try {
          const target = resolveDocumentLink(current.relPath, href);
          void openFile(target.path).then((opened) => {
            if (opened && target.anchor) {
              const heading = mdPreviewEl.querySelector<HTMLElement>(
                `[data-anchor="${CSS.escape(target.anchor)}"]`,
              );
              heading?.scrollIntoView({ behavior: 'smooth', block: 'start' });
            }
          });
        } catch (err) {
          showToast(err instanceof Error ? err.message : String(err), true);
        }
      },
    });
  }

  function scheduleMarkdownPreview(): void {
    window.clearTimeout(mdRenderTimer);
    mdRenderTimer = window.setTimeout(renderMarkdownNow, 120);
  }

  function applyMdLayout(): void {
    const active = getCurrentTab();
    const isMd = Boolean(active && isMarkdownFile(active.relPath));
    mdModeGroupEl.hidden = !isMd;
    document.querySelectorAll<HTMLButtonElement>('#md-mode-group .seg-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.mdMode === mdViewMode);
    });
    if (!isMd || mdViewMode === 'edit') {
      cmHostEl.hidden = false;
      splitResizerEl.hidden = true;
      mdPreviewEl.hidden = true;
    } else if (mdViewMode === 'split') {
      cmHostEl.hidden = false;
      splitResizerEl.hidden = false;
      mdPreviewEl.hidden = false;
      renderMarkdownNow();
    } else {
      cmHostEl.hidden = true;
      splitResizerEl.hidden = true;
      mdPreviewEl.hidden = false;
      renderMarkdownNow();
    }
  }

  async function setMdViewMode(mode: MdViewMode): Promise<void> {
    mdViewMode = mode;
    applyMdLayout();
    await bridge.callTool('app_update_prefs', { mdViewMode: mode }).catch(() => undefined);
  }

  document.querySelectorAll<HTMLButtonElement>('#md-mode-group .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.mdMode as MdViewMode;
      if (mode) void setMdViewMode(mode);
    });
  });

  // ============================================================================
  // 编辑器多标签页、文件读写、导航历史与外部修改冲突处理
  // ============================================================================

  let tabContextTargetPath = '';

  function hideTabContextMenu(): void {
    tabContextMenuEl.hidden = true;
    tabContextTargetPath = '';
  }

  /** 将当前激活标签的编辑器光标与滚动位置回写进 LRU 状态 */
  function snapshotActiveTabViewport(): void {
    const active = getCurrentTab();
    if (!active) return;
    editorTabs.updateViewport(active.relPath, editor.getCursorPos(), editor.getScrollTop());
  }

  /** 仅同步当前激活标签的脏状态圆点与样式，避免每次按键重建整条标签栏 */
  function syncActiveTabDirtyBadge(): void {
    const active = getCurrentTab();
    if (!active) return;
    for (const item of editorTabsEl.querySelectorAll<HTMLElement>('.editor-tab')) {
      if (item.dataset.relPath !== active.relPath) continue;
      item.classList.toggle('is-dirty', active.dirty);
      const dot = item.querySelector<HTMLElement>('.editor-tab-dirty');
      if (dot) dot.hidden = !active.dirty;
      break;
    }
  }

  /** 渲染多标签页横栏到 #editor-tabs（兼容 Wave 2B 静态样式及无 CSS 时的占位兜底） */
  function renderEditorTabs(): void {
    const tabs = editorTabs.getTabs();
    const activePath = editorTabs.getActiveRelPath();
    if (tabs.length === 0) {
      editorTabsEl.hidden = true;
      editorTabsEl.replaceChildren();
      hideTabContextMenu();
      return;
    }
    editorTabsEl.hidden = false;

    // 统计重名文件数量，对同文件名（如组合项目各子目录同名文件）追加父目录区分提示
    const nameCounts = new Map<string, number>();
    for (const tab of tabs) {
      const name = fileNameOfPath(tab.relPath);
      nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
    }

    const frag = document.createDocumentFragment();
    let activeWrapper: HTMLElement | null = null;

    for (const tab of tabs) {
      const isActive = tab.relPath === activePath;
      const fileName = fileNameOfPath(tab.relPath);
      const hasDupName = (nameCounts.get(fileName) ?? 0) > 1;
      const parentDir = hasDupName ? parentDirOfPath(tab.relPath) : '';

      const item = document.createElement('div');
      item.className = `editor-tab${isActive ? ' is-active' : ''}${tab.dirty ? ' is-dirty' : ''}`;
      item.setAttribute('role', 'presentation');
      item.dataset.relPath = tab.relPath;
      item.title = tab.absPath && tab.absPath !== tab.relPath ? `${tab.relPath}\n${tab.absPath}` : tab.relPath;

      const mainBtn = document.createElement('button');
      mainBtn.type = 'button';
      mainBtn.className = 'editor-tab-main';
      mainBtn.setAttribute('role', 'tab');
      mainBtn.setAttribute('aria-selected', String(isActive));
      mainBtn.tabIndex = isActive ? 0 : -1;
      mainBtn.title = tab.relPath;

      const nameSpan = document.createElement('span');
      nameSpan.className = 'editor-tab-name';
      nameSpan.textContent = fileName;
      mainBtn.appendChild(nameSpan);

      if (parentDir) {
        const dirSpan = document.createElement('span');
        dirSpan.className = 'editor-tab-dir';
        dirSpan.textContent = parentDir;
        mainBtn.appendChild(dirSpan);
      }

      const dirtySpan = document.createElement('span');
      dirtySpan.className = 'editor-tab-dirty';
      dirtySpan.setAttribute('aria-hidden', 'true');
      dirtySpan.hidden = !tab.dirty;
      mainBtn.appendChild(dirtySpan);

      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'editor-tab-close';
      closeBtn.setAttribute('aria-label', `关闭 ${fileName}`);
      closeBtn.title = '关闭标签页 (中键)';
      closeBtn.textContent = '×';

      if (!hasStaticTabsHost) {
        item.style.display = 'inline-flex';
        item.style.alignItems = 'center';
        item.style.flexShrink = '0';
        item.style.maxWidth = '210px';
        item.style.borderRadius = '6px 6px 0 0';
        item.style.border = '1px solid var(--border-subtle)';
        item.style.borderBottom = isActive ? '2px solid var(--fg-accent)' : '1px solid transparent';
        item.style.background = isActive ? 'var(--bg-editor)' : 'var(--bg-subtle)';
        mainBtn.style.display = 'inline-flex';
        mainBtn.style.alignItems = 'center';
        mainBtn.style.gap = '6px';
        mainBtn.style.border = 'none';
        mainBtn.style.background = 'transparent';
        mainBtn.style.color = isActive ? 'var(--fg-primary)' : 'var(--fg-secondary)';
        mainBtn.style.fontSize = '12px';
        mainBtn.style.fontWeight = isActive ? '600' : '400';
        mainBtn.style.padding = '4px 4px 4px 10px';
        mainBtn.style.cursor = 'pointer';
        mainBtn.style.minWidth = '0';
        nameSpan.style.overflow = 'hidden';
        nameSpan.style.textOverflow = 'ellipsis';
        nameSpan.style.whiteSpace = 'nowrap';
        dirtySpan.style.width = '7px';
        dirtySpan.style.height = '7px';
        dirtySpan.style.borderRadius = '50%';
        dirtySpan.style.background = 'var(--fg-warning)';
        dirtySpan.style.flexShrink = '0';
        closeBtn.style.border = 'none';
        closeBtn.style.background = 'transparent';
        closeBtn.style.color = 'var(--fg-muted)';
        closeBtn.style.cursor = 'pointer';
        closeBtn.style.padding = '2px 7px 2px 3px';
        closeBtn.style.fontSize = '13px';
        closeBtn.style.lineHeight = '1';
      }

      item.append(mainBtn, closeBtn);
      frag.appendChild(item);
      if (isActive) activeWrapper = item;
    }

    editorTabsEl.replaceChildren(frag);
    activeWrapper?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  /** 所有标签页均关闭时恢复空工作台状态 */
  function showEmptyEditorState(): void {
    emptyStateEl.hidden = false;
    editorStageEl.hidden = true;
    btnInspectRouteEl.hidden = true;
    btnAttachFileEl.hidden = true;
    btnSaveFileEl.hidden = true;
    mdModeGroupEl.hidden = true;
    externalBannerEl.hidden = true;
    dirtyDotEl.hidden = true;
    hideSelectionPill();
    editor.clearDocument();
    statusLangEl.textContent = '纯文本';
    statusCursorEl.textContent = '行 1, 列 1';
    statusLinesEl.textContent = '0 行';
    renderBreadcrumb('');
    sidebar.setActiveRelPath('');
    renderEditorTabs();
  }

  /** 将指定标签页内容、光标、滚动位置与 Markdown 预览同步挂载到编辑器区 */
  async function activateTabInEditor(
    tab: EditorTabState,
    opts?: { jumpLine?: number; restorePos?: { cursor: number; top: number } },
  ): Promise<void> {
    emptyStateEl.hidden = true;
    editorStageEl.hidden = false;
    btnInspectRouteEl.hidden = false;
    btnAttachFileEl.hidden = false;
    btnSaveFileEl.hidden = false;
    dirtyDotEl.hidden = !tab.dirty;

    if (tab.externalConflictHash && !tab.externalBannerDismissed && tab.dirty) {
      externalBannerTextEl.textContent = `「${tab.relPath}」在磁盘上已被外部修改，且当前编辑器有未保存改动。`;
      externalBannerEl.hidden = false;
    } else {
      externalBannerEl.hidden = true;
    }

    const langLabel = editor.setDocument(tab.draftContent, tab.relPath);
    statusLangEl.textContent = langLabel;

    renderBreadcrumb(tab.relPath);
    applyMdLayout();

    if (opts?.jumpLine) {
      editor.jumpToLine(opts.jumpLine);
    } else if (opts?.restorePos) {
      editor.restoreViewport(opts.restorePos.cursor, opts.restorePos.top);
    } else {
      editor.restoreViewport(tab.cursorPos, tab.scrollTop);
    }

    editorTabs.updateViewport(tab.relPath, editor.getCursorPos(), editor.getScrollTop());
    const summary = editor.getCursorSummary();
    statusCursorEl.textContent = `行 ${summary.line}, 列 ${summary.col}`;
    statusLinesEl.textContent = `${summary.lines} 行`;

    renderEditorTabs();
    await sidebar.highlightFile(tab.relPath);
  }

  function updateNavButtons(): void {
    btnNavBackEl.disabled = historyIndex <= 0;
    btnNavForwardEl.disabled = historyIndex < 0 || historyIndex >= history.length - 1;
  }

  function pushHistory(relPath: string): void {
    if (historyIndex >= 0 && history[historyIndex]) {
      history[historyIndex] = {
        ...history[historyIndex],
        ...editor.getReadingPosition(),
      };
    }
    if (historyIndex >= 0 && history[historyIndex]?.relPath === relPath) {
      updateNavButtons();
      return;
    }
    history.splice(historyIndex + 1);
    history.push({ relPath });
    historyIndex = history.length - 1;
    updateNavButtons();
  }

  async function openFile(
    relPath: string,
    opts?: {
      skipHistory?: boolean;
      restorePos?: { cursor: number; top: number };
      jumpLine?: number;
      forceReload?: boolean;
    },
  ): Promise<boolean> {
    if (!rootPath || !relPath) return false;
    hideTabContextMenu();

    // 已打开的标签页之间秒切草稿与光标滚动位置，不再因存在未保存修改而弹窗拦截
    const existingTab = !opts?.forceReload ? editorTabs.getTab(relPath) : undefined;
    if (existingTab) {
      const current = getCurrentTab();
      if (!opts?.skipHistory) {
        pushHistory(existingTab.relPath);
      }
      if (current?.relPath !== existingTab.relPath) {
        snapshotActiveTabViewport();
        editorTabs.activate(existingTab.relPath);
        await activateTabInEditor(existingTab, {
          jumpLine: opts?.jumpLine,
          restorePos: opts?.restorePos,
        });
        setStatusMessage(`已切换至 ${existingTab.relPath}`);
        void checkExternalModification();
      } else {
        if (opts?.jumpLine) {
          editor.jumpToLine(opts.jumpLine);
        } else if (opts?.restorePos) {
          editor.restoreViewport(opts.restorePos.cursor, opts.restorePos.top);
        }
        editor.focus();
      }
      return true;
    }

    try {
      const res = await bridge.callTool<FileReadResult>('app_read_file', {
        rootPath,
        relPath,
      });
      if (res.isBinary) {
        showToast('当前文件为二进制文件，暂不支持在文本编辑器中打开', true);
        return false;
      }
      if (res.tooLarge) {
        showToast('文件超过大小限制，无法完整加载到浏览器面板', true);
        return false;
      }

      snapshotActiveTabViewport();
      if (!opts?.skipHistory) {
        pushHistory(res.relPath);
      }

      const { tab, evicted } = editorTabs.openOrUpdate({
        relPath: res.relPath,
        absPath: res.absPath,
        content: res.content,
        hash: res.hash,
        mtimeMs: res.mtimeMs,
        size: res.size,
      });

      await activateTabInEditor(tab, {
        jumpLine: opts?.jumpLine,
        restorePos: opts?.restorePos,
      });

      if (evicted.length > 0) {
        setStatusMessage(`已加载 ${res.relPath}（已自动回收 ${evicted.length} 个较久未用标签）`);
      } else {
        setStatusMessage(`已加载 ${res.relPath}`);
      }
      return true;
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
      return false;
    }
  }

  /** 保存指定标签页内容到磁盘（支持当前激活标签与非激活脏标签） */
  async function saveTab(tab: EditorTabState | null, force: boolean): Promise<boolean> {
    if (!tab || !rootPath) return false;
    const isActive = getCurrentTab()?.relPath === tab.relPath;
    const content = isActive ? editor.getValue() : tab.draftContent;
    try {
      const res = await bridge.callTool<FileWriteResult>('app_write_file', {
        rootPath,
        relPath: tab.relPath,
        content,
        expectedHash: force ? undefined : tab.hash,
        force,
      });

      if (res.conflict) {
        if (!isActive) {
          snapshotActiveTabViewport();
          editorTabs.activate(tab.relPath);
          await activateTabInEditor(tab);
        }
        showConflictModal(res.diskContent, tab);
        return false;
      }

      if (res.saved && res.hash) {
        editorTabs.markSaved(tab.relPath, {
          content,
          hash: res.hash,
          mtimeMs: res.mtimeMs ?? Date.now(),
          size: res.size ?? content.length,
        });
        if (getCurrentTab()?.relPath === tab.relPath) {
          externalBannerEl.hidden = true;
          dirtyDotEl.hidden = true;
        }
        renderEditorTabs();
        setStatusMessage(`已保存 ${tab.relPath}`);
        return true;
      }
      return false;
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
      return false;
    }
  }

  async function saveCurrentFile(force: boolean): Promise<boolean> {
    return saveTab(getCurrentTab(), force);
  }

  /** 关闭单个标签页（仅当该标签存在未保存改动时才弹窗确认） */
  async function closeTab(relPath: string): Promise<boolean> {
    const tab = editorTabs.getTab(relPath);
    if (!tab) return false;
    if (tab.dirty) {
      const action = await confirmLeaveDirtyForTab(tab);
      if (action === 'cancel') return false;
      if (action === 'save') {
        const saved = await saveTab(tab, false);
        if (!saved) return false;
      }
    }

    snapshotActiveTabViewport();
    const prevActivePath = getCurrentTab()?.relPath;
    const { closed, nextActive } = editorTabs.close(relPath);
    if (!closed) return false;

    if (prevActivePath === relPath) {
      if (nextActive) {
        await activateTabInEditor(nextActive);
        void checkExternalModification();
      } else {
        showEmptyEditorState();
      }
    } else {
      renderEditorTabs();
    }
    return true;
  }

  /** 关闭除指定路径外的其他标签页（先关干净页，脏页逐个弹窗确认避免误丢改动） */
  async function closeOtherTabs(keepRelPath: string): Promise<void> {
    if (!editorTabs.hasTab(keepRelPath)) return;
    snapshotActiveTabViewport();
    const { skippedDirty } = editorTabs.closeOthers(keepRelPath, { keepDirty: true });

    for (const dirtyTab of skippedDirty) {
      const action = await confirmLeaveDirtyForTab(dirtyTab);
      if (action === 'cancel') {
        break;
      }
      if (action === 'save') {
        const saved = await saveTab(dirtyTab, false);
        if (!saved) break;
      }
      editorTabs.close(dirtyTab.relPath);
    }

    const target = editorTabs.activate(keepRelPath) ?? getCurrentTab();
    if (target) {
      await activateTabInEditor(target);
      void checkExternalModification();
    } else {
      showEmptyEditorState();
    }
  }

  /** 关闭所有未修改（dirty === false）的标签页 */
  async function closeSavedTabs(): Promise<void> {
    snapshotActiveTabViewport();
    const prevActivePath = getCurrentTab()?.relPath;
    const { closed, nextActive } = editorTabs.closeSaved();
    if (closed.length === 0) {
      showToast('没有可关闭的已保存标签页');
      return;
    }
    if (prevActivePath && !editorTabs.hasTab(prevActivePath)) {
      if (nextActive) {
        await activateTabInEditor(nextActive);
        void checkExternalModification();
      } else {
        showEmptyEditorState();
      }
    } else {
      renderEditorTabs();
    }
    setStatusMessage(`已关闭 ${closed.length} 个已保存标签页`);
  }

  // 标签栏点击、中键关闭、方向键切换与右键菜单绑定
  editorTabsEl.addEventListener('click', (e) => {
    const closeBtn = (e.target as HTMLElement).closest<HTMLElement>('.editor-tab-close');
    const tabItem = (e.target as HTMLElement).closest<HTMLElement>('.editor-tab[data-rel-path]');
    if (!tabItem) return;
    const relPath = tabItem.dataset.relPath || '';
    if (!relPath) return;
    if (closeBtn) {
      e.stopPropagation();
      void closeTab(relPath);
      return;
    }
    void openFile(relPath);
  });

  editorTabsEl.addEventListener('mousedown', (e) => {
    if (e.button === 1 && (e.target as HTMLElement).closest('.editor-tab[data-rel-path]')) {
      e.preventDefault();
    }
  });

  editorTabsEl.addEventListener('auxclick', (e) => {
    if (e.button !== 1) return;
    const tabItem = (e.target as HTMLElement).closest<HTMLElement>('.editor-tab[data-rel-path]');
    const relPath = tabItem?.dataset.relPath;
    if (!relPath) return;
    e.preventDefault();
    void closeTab(relPath);
  });

  editorTabsEl.addEventListener('keydown', (e) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
    const mainBtn = (e.target as HTMLElement).closest<HTMLButtonElement>('.editor-tab-main');
    if (!mainBtn) return;
    const allBtns = Array.from(editorTabsEl.querySelectorAll<HTMLButtonElement>('.editor-tab-main'));
    const idx = allBtns.indexOf(mainBtn);
    if (idx < 0 || allBtns.length === 0) return;
    e.preventDefault();
    let nextIdx = idx;
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % allBtns.length;
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + allBtns.length) % allBtns.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = allBtns.length - 1;
    const nextBtn = allBtns[nextIdx];
    const nextPath = nextBtn.closest<HTMLElement>('.editor-tab[data-rel-path]')?.dataset.relPath;
    if (nextPath) {
      void openFile(nextPath).then(() => {
        const focusedBtn = editorTabsEl.querySelector<HTMLButtonElement>(
          `.editor-tab[data-rel-path="${CSS.escape(nextPath)}"] .editor-tab-main`,
        );
        focusedBtn?.focus();
      });
    }
  });

  editorTabsEl.addEventListener('contextmenu', (e) => {
    const tabItem = (e.target as HTMLElement).closest<HTMLElement>('.editor-tab[data-rel-path]');
    if (!tabItem) return;
    const relPath = tabItem.dataset.relPath || '';
    if (!relPath) return;
    e.preventDefault();
    tabContextTargetPath = relPath;

    const tabs = editorTabs.getTabs();
    const closeOthersBtn = tabContextMenuEl.querySelector<HTMLButtonElement>('[data-tab-action="close-others"]');
    const closeSavedBtn = tabContextMenuEl.querySelector<HTMLButtonElement>('[data-tab-action="close-saved"]');
    if (closeOthersBtn) closeOthersBtn.disabled = tabs.length <= 1;
    if (closeSavedBtn) closeSavedBtn.disabled = !tabs.some((t) => !t.dirty);

    tabContextMenuEl.hidden = false;
    const menuW = tabContextMenuEl.offsetWidth || 168;
    const menuH = tabContextMenuEl.offsetHeight || 116;
    tabContextMenuEl.style.left = `${Math.max(8, Math.min(window.innerWidth - menuW - 8, e.clientX))}px`;
    tabContextMenuEl.style.top = `${Math.max(8, Math.min(window.innerHeight - menuH - 8, e.clientY))}px`;
  });

  document.addEventListener('click', (e) => {
    if (!tabContextMenuEl.hidden && !(e.target as HTMLElement).closest('#editor-tab-context-menu')) {
      hideTabContextMenu();
    }
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !tabContextMenuEl.hidden) {
      hideTabContextMenu();
    }
  });

  tabContextMenuEl.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-tab-action]');
    if (!btn || btn.disabled) return;
    const action = btn.dataset.tabAction;
    const targetPath = tabContextTargetPath;
    hideTabContextMenu();
    if (action === 'close-current' && targetPath) {
      void closeTab(targetPath);
    } else if (action === 'close-others' && targetPath) {
      void closeOtherTabs(targetPath);
    } else if (action === 'close-saved') {
      void closeSavedTabs();
    }
  });

  function showConflictModal(diskContent?: string, targetTab?: EditorTabState | null): void {
    const active = targetTab ?? getCurrentTab();
    if (!active) return;
    const dialog = document.getElementById('modal-conflict') as HTMLDialogElement;
    const descEl = document.getElementById('modal-conflict-desc')!;
    const diffHost = document.getElementById('modal-conflict-diff')!;
    const currentDraft = getCurrentTab()?.relPath === active.relPath ? editor.getValue() : active.draftContent;

    descEl.textContent = `「${active.relPath}」在打开后被外部修改，请对比你的修改与磁盘最新版本。`;
    renderConflict(diffHost, active.savedContent, currentDraft, diskContent);

    const closeBtn = document.getElementById('modal-conflict-close')!;
    const keepBtn = document.getElementById('modal-conflict-keep')!;
    const overwriteBtn = document.getElementById('modal-conflict-overwrite')!;
    const reloadBtn = document.getElementById('modal-conflict-reload')!;

    closeBtn.onclick = () => dialog.close();
    keepBtn.onclick = () => dialog.close();
    overwriteBtn.onclick = () => {
      dialog.close();
      void saveTab(active, true);
    };
    reloadBtn.onclick = () => {
      dialog.close();
      void openFile(active.relPath, { skipHistory: true, forceReload: true });
    };
    dialog.showModal();
  }

  /** 仅对当前激活标签页执行轻量 app_stat_file 外部冲突检查（切回标签或窗口获焦时触发） */
  async function checkExternalModification(): Promise<void> {
    const active = getCurrentTab();
    if (!active || !rootPath || activeTab !== 'editor') return;
    const checkedPath = active.relPath;
    try {
      const stat = await bridge.callTool<FileStatResult>('app_stat_file', {
        rootPath,
        relPath: checkedPath,
      });
      // 若异步请求返回时用户已切走标签，放弃本次过期结果
      const latestActive = getCurrentTab();
      if (!latestActive || latestActive.relPath !== checkedPath) return;

      if (!stat.exists) {
        externalBannerTextEl.textContent = `文件「${latestActive.relPath}」在磁盘上已被外部删除或移动。`;
        externalBannerEl.hidden = false;
        return;
      }
      if (stat.hash && stat.hash !== latestActive.hash) {
        if (!latestActive.dirty) {
          await openFile(latestActive.relPath, {
            skipHistory: true,
            forceReload: true,
            restorePos: { cursor: editor.getCursorPos(), top: editor.getScrollTop() },
          });
          setStatusMessage('检测到外部改动，已自动热重载');
        } else if (stat.hash !== latestActive.externalConflictHash || !latestActive.externalBannerDismissed) {
          latestActive.externalConflictHash = stat.hash;
          latestActive.externalBannerDismissed = false;
          externalBannerTextEl.textContent = `「${latestActive.relPath}」在磁盘上已被外部修改，且当前编辑器有未保存改动。`;
          externalBannerEl.hidden = false;
        }
      }
    } catch {
      // 忽略瞬时 stat 错误
    }
  }

  document.getElementById('btn-external-reload')?.addEventListener('click', () => {
    const active = getCurrentTab();
    if (!active) return;
    void openFile(active.relPath, { skipHistory: true, forceReload: true });
  });
  document.getElementById('btn-external-diff')?.addEventListener('click', async () => {
    const active = getCurrentTab();
    if (!active) return;
    try {
      const disk = await bridge.callTool<FileReadResult>('app_read_file', {
        rootPath,
        relPath: active.relPath,
      });
      showConflictModal(disk.isBinary || disk.tooLarge ? undefined : disk.content, active);
    } catch {
      showConflictModal(undefined, active);
    }
  });
  document.getElementById('btn-external-dismiss')?.addEventListener('click', () => {
    const active = getCurrentTab();
    if (active) active.externalBannerDismissed = true;
    externalBannerEl.hidden = true;
  });

  /** 切回工作台窗口时同步检查外部文件修改，并在功能/业务路线页静默刷新路线指纹状态 */
  const handleWindowReturn = () => {
    void checkExternalModification();
    if (activeTab === 'feature') {
      void atlas.refreshBusinessFlowsSilently();
    } else if (activeTab === 'business') {
      void journey.refreshSilently();
    }
  };
  window.addEventListener('focus', handleWindowReturn);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') handleWindowReturn();
  });

  // ============================================================================
  // 左侧目录树（SidebarTree）与右键 CRUD 操作
  // ============================================================================

  async function createEntry(kind: 'file' | 'dir', parentRelPath: string): Promise<void> {
    const label = kind === 'file' ? '新建文件' : '新建文件夹';
    const defaultPrefix =
      !parentRelPath && activeGroup && activeGroup.folders.length > 0
        ? `${activeGroup.folders[0].alias}/`
        : '';
    const baseTip = parentRelPath
      ? `位置：${parentRelPath}/`
      : activeGroup
        ? `组合项目请指定成员文件夹前缀（如 ${activeGroup.folders.map((f) => `${f.alias}/`).join(' 或 ')}）`
        : '位置：工作区根目录';
    const name = await openPromptModal({
      title: label,
      desc: baseTip,
      ...(defaultPrefix ? { initialValue: defaultPrefix } : {}),
    });
    if (!name) return;
    const targetRelPath = parentRelPath ? `${parentRelPath}/${name}` : name;
    try {
      await bridge.callTool('app_fs_mutate', {
        rootPath,
        action: kind === 'file' ? 'create_file' : 'create_dir',
        targetRelPath,
      });
      await sidebar.refresh();
      if (kind === 'file') {
        await openFile(targetRelPath);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  async function renameEntry(relPath: string, isDir = false): Promise<void> {
    const newRelPath = await openPromptModal({
      title: '重命名 / 移动',
      desc: `当前路径：${relPath}`,
      initialValue: relPath,
    });
    if (!newRelPath || newRelPath === relPath) return;
    try {
      await bridge.callTool('app_fs_mutate', {
        rootPath,
        action: 'rename',
        targetRelPath: relPath,
        newRelPath,
      });
      if (editorTabs.renamePath(relPath, newRelPath, isDir)) {
        for (const entry of history) {
          if (entry.relPath === relPath) {
            entry.relPath = newRelPath;
          } else if (isDir && entry.relPath.startsWith(`${relPath}/`)) {
            entry.relPath = `${newRelPath}${entry.relPath.slice(relPath.length)}`;
          }
        }
        const active = getCurrentTab();
        if (active) {
          snapshotActiveTabViewport();
          await activateTabInEditor(active);
        } else {
          renderEditorTabs();
        }
      }
      await sidebar.refresh();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  async function deleteEntry(relPath: string, isDir: boolean): Promise<void> {
    const ok = await openDeleteConfirm(relPath, isDir);
    if (!ok) return;
    try {
      await bridge.callTool('app_fs_mutate', {
        rootPath,
        action: 'delete',
        targetRelPath: relPath,
      });
      const prevActive = getCurrentTab()?.relPath;
      const { closed, nextActive } = editorTabs.closeByPrefix(relPath, isDir);
      if (closed.length > 0) {
        if (prevActive && !editorTabs.hasTab(prevActive)) {
          if (nextActive) {
            await activateTabInEditor(nextActive);
            void checkExternalModification();
          } else {
            showEmptyEditorState();
          }
        } else {
          renderEditorTabs();
        }
      }
      await sidebar.refresh();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  const sidebar = new SidebarTree(document.getElementById('tree-container')!, searchInputEl, {
    // 服务端 app_list_dir 返回 { relPath, entries }，需解包出数组交给目录树
    onListDir: async (relPath) => {
      const res = await bridge.callTool<{ relPath: string; entries: TreeEntry[] }>(
        'app_list_dir',
        {
          rootPath,
          relPath,
          showIgnored,
        },
      );
      return Array.isArray(res?.entries) ? res.entries : [];
    },
    onSearchFiles: (query) =>
      bridge.callTool<SearchResults>('app_search_files', {
        rootPath,
        query,
        mode: searchMode,
        showIgnored,
      }),
    onOpenFile: (relPath, line) => {
      void openFile(relPath, { jumpLine: line });
    },
    onCreateItem: (kind, parentRelPath) => {
      void createEntry(kind, parentRelPath);
    },
    onRenameItem: (relPath, isDir) => {
      void renameEntry(relPath, isDir);
    },
    onDeleteItem: (relPath, isDir) => {
      void deleteEntry(relPath, isDir);
    },
  });

  // 侧边栏头部按钮与搜索模式切换
  document.getElementById('btn-new-file')?.addEventListener('click', () => {
    void createEntry('file', '');
  });
  document.getElementById('btn-new-folder')?.addEventListener('click', () => {
    void createEntry('dir', '');
  });
  document.getElementById('btn-collapse-all')?.addEventListener('click', () => {
    void sidebar.resetAndLoadRoot();
  });
  document.getElementById('btn-refresh-tree')?.addEventListener('click', () => {
    void sidebar.refresh();
  });

  searchModeBtnEl.addEventListener('click', () => {
    searchMode = searchMode === 'path' ? 'content' : 'path';
    searchModeBtnEl.textContent = searchMode === 'path' ? '文件' : '全文';
    if (searchInputEl.value.trim()) {
      searchInputEl.dispatchEvent(new Event('input'));
    }
  });

  searchInputEl.addEventListener('input', () => {
    clearSearchBtnEl.hidden = !searchInputEl.value.trim();
  });

  clearSearchBtnEl.addEventListener('click', () => {
    searchInputEl.value = '';
    clearSearchBtnEl.hidden = true;
    searchInputEl.dispatchEvent(new Event('input'));
  });

  // 目录树右键菜单
  let contextTarget: { relPath: string; isDir: boolean } | null = null;
  document.getElementById('tree-container')?.addEventListener('contextmenu', (e) => {
    const row = (e.target as HTMLElement).closest<HTMLElement>('.tree-row[data-entry-path]');
    if (!row) return;
    e.preventDefault();
    contextTarget = {
      relPath: row.dataset.entryPath || '',
      isDir: row.hasAttribute('data-directory'),
    };
    const routeBtn = contextMenuEl.querySelector<HTMLButtonElement>('[data-action="inspect-route"]');
    if (routeBtn) routeBtn.hidden = contextTarget.isDir;
    contextMenuEl.hidden = false;
    contextMenuEl.style.left = `${Math.min(window.innerWidth - 190, e.clientX)}px`;
    contextMenuEl.style.top = `${Math.min(window.innerHeight - 240, e.clientY)}px`;
  });

  document.addEventListener('click', (e) => {
    if (!contextMenuEl.hidden && !(e.target as HTMLElement).closest('#file-context-menu')) {
      contextMenuEl.hidden = true;
    }
  });

  contextMenuEl.addEventListener('click', async (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-action]');
    if (!btn || !contextTarget) return;
    const { relPath, isDir } = contextTarget;
    const action = btn.dataset.action;
    contextMenuEl.hidden = true;

    if (action === 'inspect-route') {
      await atlas.inspectFileInCodeTab(relPath);
    } else if (action === 'new-file') {
      const parent = isDir ? relPath : relPath.includes('/') ? relPath.slice(0, relPath.lastIndexOf('/')) : '';
      await createEntry('file', parent);
    } else if (action === 'new-folder') {
      const parent = isDir ? relPath : relPath.includes('/') ? relPath.slice(0, relPath.lastIndexOf('/')) : '';
      await createEntry('dir', parent);
    } else if (action === 'rename') {
      await renameEntry(relPath, isDir);
    } else if (action === 'copy-path') {
      // 优先走服务端 app_copy_path，在受限 webview 剪贴板不可用时也能稳定复制
      const copied = await bridge
        .callTool('app_copy_path', { rootPath, relPath, format: 'relative' })
        .then(() => true)
        .catch(() => false);
      if (!copied) {
        await navigator.clipboard?.writeText(relPath).catch(() => undefined);
      }
      showToast(`已复制路径：${relPath}`);
    } else if (action === 'attach-file') {
      if (isDir) {
        attachReferenceItem({
          label: `${relPath}/`,
          text: `${rootPath}/${relPath}`,
          context: `目录路径：\`${rootPath}/${relPath}\``,
        });
      } else {
        const res = await bridge
          .callTool<FileReadResult>('app_read_file', { rootPath, relPath })
          .catch(() => null);
        if (res && !res.isBinary && !res.tooLarge) {
          attachReferenceItem({
            label: res.relPath,
            text: res.content.slice(0, 1200),
            context: `文件 \`${res.absPath}\`：\n\`\`\`\n${res.content}\n\`\`\``,
          });
        }
      }
    } else if (action === 'delete') {
      await deleteEntry(relPath, isDir);
    }
  });

  // 工具栏导航、保存、附带文件 & 一键查看此文件路线
  btnNavBackEl.addEventListener('click', () => {
    if (historyIndex <= 0) return;
    history[historyIndex] = { ...history[historyIndex], ...editor.getReadingPosition() };
    historyIndex -= 1;
    const entry = history[historyIndex];
    updateNavButtons();
    void openFile(entry.relPath, {
      skipHistory: true,
      restorePos: entry.cursor !== undefined ? { cursor: entry.cursor, top: entry.top ?? 0 } : undefined,
    });
  });

  btnNavForwardEl.addEventListener('click', () => {
    if (historyIndex >= history.length - 1) return;
    history[historyIndex] = { ...history[historyIndex], ...editor.getReadingPosition() };
    historyIndex += 1;
    const entry = history[historyIndex];
    updateNavButtons();
    void openFile(entry.relPath, {
      skipHistory: true,
      restorePos: entry.cursor !== undefined ? { cursor: entry.cursor, top: entry.top ?? 0 } : undefined,
    });
  });

  btnSaveFileEl.addEventListener('click', () => void saveCurrentFile(false));
  btnAttachFileEl.addEventListener('click', attachCurrentFile);
  btnInspectRouteEl.addEventListener('click', () => {
    const active = getCurrentTab();
    if (!active) return;
    void atlas.inspectFileInCodeTab(active.relPath);
  });

  // ============================================================================
  // 拖拽调整侧边栏、双栏与图谱检查器宽度
  // ============================================================================

  function bindHorizontalResizer(
    handleId: string,
    targetId: string,
    side: 'left' | 'right',
    minW: number,
    maxW: number,
  ): void {
    const handle = document.getElementById(handleId);
    const target = document.getElementById(targetId);
    if (!handle || !target) return;
    handle.addEventListener('pointerdown', (ev) => {
      ev.preventDefault();
      const startX = ev.clientX;
      const startW = target.getBoundingClientRect().width;
      handle.setPointerCapture(ev.pointerId);
      const onMove = (moveEv: PointerEvent) => {
        const delta = side === 'left' ? moveEv.clientX - startX : startX - moveEv.clientX;
        const nextW = Math.max(minW, Math.min(maxW, startW + delta));
        target.style.width = `${nextW}px`;
      };
      const onUp = () => {
        handle.removeEventListener('pointermove', onMove);
        handle.removeEventListener('pointerup', onUp);
      };
      handle.addEventListener('pointermove', onMove);
      handle.addEventListener('pointerup', onUp);
    });
  }

  bindHorizontalResizer('sidebar-resizer', 'sidebar', 'left', 180, 480);
  bindHorizontalResizer('resizer-left', 'code-sidebar', 'left', 210, 480);
  bindHorizontalResizer('resizer-right', 'code-inspector', 'right', 250, 560);
  bindHorizontalResizer('journey-resizer-left', 'journey-sidebar', 'left', 210, 480);
  bindHorizontalResizer('split-resizer', 'cm-host', 'left', 200, 900);

  // ============================================================================
  // 图谱控制器与跨角色业务路线控制器双向集成
  // ============================================================================

  const openFileInEditorFromAtlas = async (relPath: string, line?: number): Promise<void> => {
    await switchWorkspaceTab('editor');
    const ok = await openFile(relPath, { jumpLine: line });
    if (ok && isMarkdownFile(relPath) && mdViewMode === 'preview') {
      await setMdViewMode('split');
    }
    if (ok && line) {
      editor.jumpToLine(line);
    }
  };

  let journey!: JourneyController;

  const atlas = new AtlasController(bridge, {
    onOpenFileInEditor: openFileInEditorFromAtlas,
    onSwitchRoot: async (nextRoot) => {
      await switchRoot(nextRoot);
    },
    onSwitchTab: switchWorkspaceTab,
    onProjectsUpdated: () => {
      renderRecentPopover();
    },
    // 将图谱节点“附带到下条对话”动作接入顶部 ReferenceList 胶囊列表
    onAttachReference: (item) => {
      attachReferenceItem(item);
    },
    onFlowsUpdated: (flows) => {
      journey?.setFeatureFlows(flows);
    },
    onJumpToBusinessJourney: (journeyId, nodeId) => {
      void switchWorkspaceTab('business', { journeyId, nodeId });
    },
    onGroupsUpdated: (nextGroups, switchToRoot) => {
      workspaceGroups = nextGroups;
      if (activeGroup) {
        activeGroup = nextGroups.find((g) => g.id === activeGroup!.id) ?? null;
      }
      if (switchToRoot !== undefined) {
        if (switchToRoot) {
          void switchRoot(switchToRoot, true);
        } else {
          const fallback = activeWorkspaces[0] || recentRoots[0] || '';
          if (fallback) void switchRoot(fallback, true);
        }
      } else {
        if (activeGroup) {
          workspaceNameEl.textContent = activeGroup.name;
          workspaceGroupBadgeEl.hidden = false;
          workspaceGroupBadgeEl.textContent = `${activeGroup.folders.length} 目录`;
        }
        renderRecentPopover();
      }
    },
    showToast: (msg, kind) => showToast(msg, kind),
  });

  journey = new JourneyController(bridge, {
    onJumpToFeatureFlow: (flowId) => {
      atlas.jumpToBusinessFlow(flowId);
    },
    onOpenFileInEditor: openFileInEditorFromAtlas,
    onAttachReference: (item) => {
      attachReferenceItem(item);
    },
    onOpenExportModal: (title, markdown) => {
      atlas.openExportModal(title, markdown);
    },
    onJourneysUpdated: (journeys) => {
      atlas.setBusinessJourneys(journeys);
    },
    showToast: (msg, kind) => showToast(msg, kind),
  });

  document.getElementById('btn-open-projects')?.addEventListener('click', () => {
    void atlas.openProjectsModal();
  });
  document.getElementById('btn-rescan')?.addEventListener('click', () => {
    if (rootPath) void atlas.startScan(rootPath, true);
  });

  // ============================================================================
  // 顶栏项目切换器 Popover（整合当前工作区、已索引项目与常用目录）
  // ============================================================================

  function renderRecentPopover(): void {
    recentPopoverBody.textContent = '';
    const indexedByPath = new Map(atlas.getCachedProjects().map((p) => [p.repoPath, p]));

    const appendSection = (title: string) => {
      const h = document.createElement('div');
      h.className = 'popover-section-title';
      h.textContent = title;
      recentPopoverBody.appendChild(h);
    };

    const appendRow = (
      dirPath: string,
      opts: { tagText?: string; tagIndexed?: boolean; removable?: boolean } = {},
    ) => {
      const row = document.createElement('div');
      row.className = `popover-item${dirPath === rootPath ? ' is-active' : ''}`;

      const mainBtn = document.createElement('button');
      mainBtn.type = 'button';
      mainBtn.className = 'popover-item-main';
      mainBtn.style.border = 'none';
      mainBtn.style.background = 'transparent';
      mainBtn.style.textAlign = 'left';
      mainBtn.style.padding = '0';
      mainBtn.style.cursor = 'pointer';

      const nameRow = document.createElement('div');
      nameRow.className = 'popover-item-name';
      const titleSpan = document.createElement('span');
      titleSpan.textContent = basenameOf(dirPath);
      nameRow.appendChild(titleSpan);

      if (opts.tagText) {
        const tag = document.createElement('span');
        tag.className = `popover-tag${opts.tagIndexed ? ' indexed' : ''}`;
        tag.textContent = opts.tagText;
        nameRow.appendChild(tag);
      }

      const pathDiv = document.createElement('div');
      pathDiv.className = 'popover-item-path';
      pathDiv.textContent = parentPreviewOf(dirPath);
      mainBtn.append(nameRow, pathDiv);

      mainBtn.addEventListener('click', () => {
        recentPopover.hidePopover?.();
        void switchRoot(dirPath);
      });

      row.appendChild(mainBtn);

      if (opts.removable && dirPath !== rootPath) {
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'popover-remove-btn';
        delBtn.title = '从常用目录移除';
        delBtn.textContent = '×';
        delBtn.addEventListener('click', async (ev) => {
          ev.stopPropagation();
          const res = await bridge
            .callTool<{ recentRoots: string[] }>('app_remove_recent', { rootPath: dirPath })
            .catch(() => null);
          if (res) {
            recentRoots = res.recentRoots;
            renderRecentPopover();
          }
        });
        row.appendChild(delBtn);
      }

      recentPopoverBody.appendChild(row);
    };

    // 0. 多文件夹组合项目（置顶，方便随时一键切换或编辑成员目录）
    if (workspaceGroups.length > 0) {
      appendSection('组合项目（多文件夹）');
      for (const grp of workspaceGroups) {
        const groupRef = `group:${grp.id}`;
        const proj = indexedByPath.get(groupRef);
        const row = document.createElement('div');
        row.className = `popover-item${groupRef === rootPath ? ' is-active' : ''}`;

        const mainBtn = document.createElement('button');
        mainBtn.type = 'button';
        mainBtn.className = 'popover-item-main';
        mainBtn.style.border = 'none';
        mainBtn.style.background = 'transparent';
        mainBtn.style.textAlign = 'left';
        mainBtn.style.padding = '0';
        mainBtn.style.cursor = 'pointer';

        const nameRow = document.createElement('div');
        nameRow.className = 'popover-item-name';
        const titleSpan = document.createElement('span');
        titleSpan.textContent = grp.name;
        const countTag = document.createElement('span');
        countTag.className = `popover-tag${proj?.indexed ? ' indexed' : ''}`;
        countTag.textContent = proj
          ? `${grp.folders.length} 目录 · ${proj.indexedMemberCount ?? 0}/${grp.folders.length} 已索引`
          : `${grp.folders.length} 目录`;
        nameRow.append(titleSpan, countTag);

        const pathDiv = document.createElement('div');
        pathDiv.className = 'popover-item-path';
        pathDiv.textContent = grp.folders.map((f) => f.alias).join(' + ');
        mainBtn.append(nameRow, pathDiv);
        mainBtn.addEventListener('click', () => {
          recentPopover.hidePopover?.();
          void switchRoot(groupRef);
        });

        const editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.className = 'popover-edit-btn';
        editBtn.title = '编辑组合文件夹';
        editBtn.textContent = '✎';
        editBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          recentPopover.hidePopover?.();
          atlas.openWorkspaceGroupModal(grp);
        });

        row.append(mainBtn, editBtn);
        recentPopoverBody.appendChild(row);
      }
    }

    // 1. 当前工作区
    const activeSet = new Set(
      activeWorkspaces.length ? activeWorkspaces : rootPath && !rootPath.startsWith('group:') ? [rootPath] : [],
    );
    if (activeSet.size > 0) {
      appendSection('当前对话工作区');
      for (const wp of activeSet) {
        const proj = indexedByPath.get(wp);
        appendRow(wp, {
          tagText: proj?.indexed ? `已索引 · ${proj.stats?.nodes ?? 0} 符号` : '未索引',
          tagIndexed: Boolean(proj?.indexed),
        });
      }
    }

    // 2. 已建立索引的项目
    const indexedOthers = atlas
      .getCachedProjects()
      .filter((p) => !p.isGroup && !activeSet.has(p.repoPath) && p.indexed);
    if (indexedOthers.length > 0) {
      appendSection('已建立索引项目');
      for (const proj of indexedOthers) {
        appendRow(proj.repoPath, {
          tagText: `${proj.stats?.processes ?? 0} 流程`,
          tagIndexed: true,
        });
      }
    }

    // 3. 常用历史目录
    const indexedPaths = new Set(atlas.getCachedProjects().map((p) => p.repoPath));
    const recentOthers = recentRoots.filter(
      (r) => !r.startsWith('group:') && !activeSet.has(r) && !indexedPaths.has(r),
    );
    if (recentOthers.length > 0) {
      appendSection('常用目录');
      for (const r of recentOthers) {
        appendRow(r, { removable: true });
      }
    }

    const divider = document.createElement('div');
    divider.className = 'popover-divider';
    recentPopoverBody.appendChild(divider);

    const footerWrap = document.createElement('div');
    footerWrap.className = 'popover-footer-actions';

    const newGroupBtn = document.createElement('button');
    newGroupBtn.type = 'button';
    newGroupBtn.className = 'popover-footer-btn';
    newGroupBtn.textContent = '＋ 组合多文件夹联合检索…';
    newGroupBtn.addEventListener('click', () => {
      recentPopover.hidePopover?.();
      atlas.openWorkspaceGroupModal();
    });

    const manageBtn = document.createElement('button');
    manageBtn.type = 'button';
    manageBtn.className = 'popover-footer-btn';
    manageBtn.textContent = '⚙ 管理项目与索引…';
    manageBtn.addEventListener('click', () => {
      recentPopover.hidePopover?.();
      void atlas.openProjectsModal();
    });

    footerWrap.append(newGroupBtn, manageBtn);
    recentPopoverBody.appendChild(footerWrap);
  }

  recentPopover.addEventListener('toggle', (ev) => {
    const toggleEv = ev as ToggleEvent;
    if (toggleEv.newState === 'open') {
      const btnRect = document.getElementById('btn-workspace')!.getBoundingClientRect();
      recentPopover.style.top = `${btnRect.bottom + 6}px`;
      recentPopover.style.left = `${Math.max(8, btnRect.left)}px`;
      renderRecentPopover();
      void atlas.ensureProjectsLoaded().then(() => renderRecentPopover());
    }
  });

  // ============================================================================
  // 工作区切换与应用初始化
  // ============================================================================

  async function applyWorkspaceState(
    payload: OpenWorkspaceResult,
    opts?: { keepTab?: boolean },
  ): Promise<void> {
    rootPath = payload.rootPath;
    activeWorkspaces = payload.activeWorkspaces ?? [];
    recentRoots = payload.recentRoots ?? [];
    if (Array.isArray(payload.workspaceGroups)) {
      workspaceGroups = payload.workspaceGroups;
    }
    activeGroup =
      payload.activeGroup ??
      (rootPath.startsWith('group:')
        ? (workspaceGroups.find((g) => `group:${g.id}` === rootPath) ?? null)
        : null);
    mdViewMode = payload.mdViewMode ?? mdViewMode;
    showIgnored = payload.showIgnored ?? showIgnored;

    if (activeGroup) {
      workspaceNameEl.textContent = activeGroup.name;
      workspaceNameEl.title = `${activeGroup.name}\n${activeGroup.folders.map((f) => `${f.alias}: ${f.path}`).join('\n')}`;
      workspaceGroupBadgeEl.hidden = false;
      workspaceGroupBadgeEl.textContent = `${activeGroup.folders.length} 目录`;
    } else {
      workspaceNameEl.textContent = basenameOf(rootPath);
      workspaceNameEl.title = rootPath;
      workspaceGroupBadgeEl.hidden = true;
      workspaceGroupBadgeEl.textContent = '';
    }

    // 切项目时清空全部已打开标签页与导航历史，并同步通知图谱控制器与目录树
    editorTabs.clear();
    history.length = 0;
    historyIndex = -1;
    updateNavButtons();
    showEmptyEditorState();

    atlas.setWorkspaceMeta({ workspaceGroups, recentRoots, activeWorkspaces });
    atlas.setActiveRoot(rootPath, activeGroup);
    journey.setActiveRoot(rootPath, activeGroup);
    await sidebar.resetAndLoadRoot().catch((err) => {
      showToast(`加载文件树失败：${err instanceof Error ? err.message : String(err)}`, true);
    });
    renderRecentPopover();

    if (payload.filePath) {
      await openFile(payload.filePath);
    }

    if (!opts?.keepTab && payload.initialTab) {
      await switchWorkspaceTab(payload.initialTab, {
        mode: payload.initialMode,
        target: payload.initialTarget,
      });
    } else if (activeTab === 'code' || activeTab === 'feature') {
      await atlas.activateForTab(activeTab, {
        mode: payload.initialMode,
        target: payload.initialTarget,
      });
    } else if (activeTab === 'business') {
      await Promise.all([atlas.ensureBusinessFlowsLoaded(), journey.activate()]);
    }
  }

  async function switchRoot(nextRoot: string, forceReload = false): Promise<void> {
    if (!nextRoot || (nextRoot === rootPath && !forceReload)) return;
    // 切换工作区根目录前检查全部未保存标签页（切换已打开文件不再弹窗打断）
    for (const dirtyTab of editorTabs.getDirtyTabs()) {
      const choice = await confirmLeaveDirtyForTab(
        dirtyTab,
        `文件「${dirtyTab.relPath}」还有尚未保存的修改，切换工作区前如何处理？`,
      );
      if (choice === 'cancel') return;
      if (choice === 'save') {
        const saved = await saveTab(dirtyTab, false);
        if (!saved) return;
      }
    }
    try {
      const nextState = await bridge.callTool<OpenWorkspaceResult>('app_set_root', {
        rootPath: nextRoot,
      });
      await applyWorkspaceState(nextState, { keepTab: true });
      const label = nextState.activeGroup ? nextState.activeGroup.name : basenameOf(nextState.rootPath);
      showToast(`已切换工作区至 ${label}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  // 全局快捷键支持（⌘B 切换侧边栏、⌘S 保存、⌘P / ⌘⇧F 搜索）
  window.addEventListener('keydown', (e) => {
    const mod = e.metaKey || e.ctrlKey;
    if (!mod) return;
    const key = e.key.toLowerCase();
    if (key === 'b') {
      e.preventDefault();
      sidebarCollapsedByTab[activeTab] = !sidebarCollapsedByTab[activeTab];
      syncSidebarCollapseUi();
    } else if (key === 's' && activeTab === 'editor') {
      e.preventDefault();
      void saveCurrentFile(false);
    } else if (key === 'p' && activeTab === 'editor') {
      e.preventDefault();
      searchMode = 'path';
      searchModeBtnEl.textContent = '文件';
      searchInputEl.focus();
      searchInputEl.select();
    } else if (key === 'f' && e.shiftKey && activeTab === 'editor') {
      e.preventDefault();
      searchMode = 'content';
      searchModeBtnEl.textContent = '全文';
      searchInputEl.focus();
      searchInputEl.select();
    }
  });

  // 1. 先连接 MCP Apps 宿主，监听 open_dev_atlas 推送结果
  await bridge.connect((pushedWorkspace) => {
    void applyWorkspaceState(pushedWorkspace);
  });

  atlas.syncHostCapabilities();
  journey.syncHostCapabilities();

  // 2. 拉取初始工作区并快速落地到默认界面
  const initialState = await bridge.callTool<OpenWorkspaceResult>('app_get_state', {});
  await applyWorkspaceState(initialState);
  void atlas.ensureProjectsLoaded();
}

void bootstrap().catch((err) => {
  showToast(`Dev Atlas 初始化失败：${err instanceof Error ? err.message : String(err)}`, true);
});
