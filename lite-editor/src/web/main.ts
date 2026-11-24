import type {
  FileReadResult,
  FileStatResult,
  FileWriteResult,
  MdViewMode,
  OpenWorkspaceResult,
  SearchHit,
  TreeEntry,
} from '../shared/protocol.js';
import { AppBridge } from './bridge.js';
import { CodeEditor, type SelectionRect } from './editor.js';
import { createActionIcon, createFileIcon, createFolderIcon } from './icons.js';
import { renderMarkdownPreview, toggleNthTaskInSource } from './markdown.js';
import { SidebarTree } from './sidebar.js';

/** 当前打开的文件上下文状态 */
interface OpenFileState {
  relPath: string;
  absPath: string;
  baseHash: string;
  baseMtimeMs: number;
  savedContent: string;
  dirty: boolean;
  isMarkdown: boolean;
  editable: boolean;
  langLabel: string;
}

function isMarkdownPath(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  return lower.endsWith('.md') || lower.endsWith('.markdown') || lower.endsWith('.mdx');
}

function getFileExtension(relPath: string): string {
  const idx = relPath.lastIndexOf('.');
  return idx >= 0 ? relPath.slice(idx + 1).toLowerCase() : '';
}

/** 获取必需的 DOM 元素，缺失时显式报错 */
function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`页面缺少必需元素 #${id}`);
  return node as T;
}

/**
 * Lite Editor 前端主控制器：
 * 协调桥接层、可拖拽侧边栏、CodeMirror 6 编辑器、Markdown 实时预览与外部冲突检测。
 */
async function bootstrap(): Promise<void> {
  const bridge = new AppBridge();

  const workspaceEl = el<HTMLDivElement>('workspace');
  const sidebarResizer = el<HTMLDivElement>('sidebar-resizer');
  const btnToggleSidebar = el<HTMLButtonElement>('btn-toggle-sidebar');
  const rootForm = el<HTMLFormElement>('root-form');
  const rootInput = el<HTMLInputElement>('root-input');
  const recentPopover = el<HTMLDivElement>('recent-popover');
  const recentPopoverBody = el<HTMLDivElement>('recent-popover-body');

  const searchInput = el<HTMLInputElement>('search-input');
  const treeContainer = el<HTMLDivElement>('tree-container');
  const btnNewFile = el<HTMLButtonElement>('btn-new-file');
  const btnNewDir = el<HTMLButtonElement>('btn-new-dir');
  const btnRefreshTree = el<HTMLButtonElement>('btn-refresh-tree');
  const btnToggleIgnored = el<HTMLButtonElement>('btn-toggle-ignored');

  const fileIconSlot = el<HTMLSpanElement>('file-icon');
  const fileTitleEl = el<HTMLSpanElement>('file-title');
  const dirtyDotEl = el<HTMLSpanElement>('dirty-dot');
  const btnAttachFileIcon = el<HTMLButtonElement>('btn-attach-file-icon');
  const mdModeGroup = el<HTMLDivElement>('md-mode-group');
  const attachedContextPill = el<HTMLDivElement>('attached-context-pill');
  const btnClearContext = el<HTMLButtonElement>('btn-clear-context');
  const btnSave = el<HTMLButtonElement>('btn-save');
  const selectionPill = el<HTMLDivElement>('selection-pill');
  const btnFloatQuote = el<HTMLButtonElement>('btn-float-quote');
  const btnFloatFile = el<HTMLButtonElement>('btn-float-file');

  const externalBanner = el<HTMLDivElement>('external-banner');
  const externalBannerText = externalBanner.querySelector('.external-banner-text') as HTMLSpanElement;
  const btnBannerReload = el<HTMLButtonElement>('btn-banner-reload');
  const btnBannerDismiss = el<HTMLButtonElement>('btn-banner-dismiss');

  const emptyState = el<HTMLDivElement>('empty-state');
  const emptyTitle = emptyState.querySelector('h2') as HTMLHeadingElement;
  const emptyDesc = emptyState.querySelector('p') as HTMLParagraphElement;
  const btnEmptyNewMd = el<HTMLButtonElement>('btn-empty-new-md');
  const btnEmptyNewFile = el<HTMLButtonElement>('btn-empty-new-file');
  const editorStage = el<HTMLDivElement>('editor-stage');
  const cmHost = el<HTMLElement>('cm-host');
  const previewHost = el<HTMLElement>('preview-host');
  const statusLeft = el<HTMLSpanElement>('status-left');
  const statusLang = el<HTMLSpanElement>('status-lang');
  const statusRight = el<HTMLSpanElement>('status-right');
  const toastContainer = el<HTMLDivElement>('toast-container');

  // 原生 <dialog> 引用
  const modalPrompt = el<HTMLDialogElement>('modal-prompt');
  const modalPromptTitle = el<HTMLHeadingElement>('modal-prompt-title');
  const modalPromptDesc = el<HTMLParagraphElement>('modal-prompt-desc');
  const modalPromptInput = el<HTMLInputElement>('modal-prompt-input');
  const modalPromptCancel = el<HTMLButtonElement>('modal-prompt-cancel');

  const modalDelete = el<HTMLDialogElement>('modal-delete');
  const modalDeleteDesc = el<HTMLParagraphElement>('modal-delete-desc');

  const modalUnsaved = el<HTMLDialogElement>('modal-unsaved');
  const modalUnsavedDesc = el<HTMLParagraphElement>('modal-unsaved-desc');

  const modalConflict = el<HTMLDialogElement>('modal-conflict');

  // 应用状态
  let currentRoot = '';
  let activeWorkspaces: string[] = [];
  let recentRoots: string[] = [];
  let mdViewMode: MdViewMode = 'split';
  let showIgnored = false;
  let currentFile: OpenFileState | null = null;
  let previewTimer: number | undefined;
  let lastStatCheckAt = 0;
  let bootedFromToolResult = false;
  let isPointerSelecting = false;
  let activeSelectionSource: 'editor' | 'preview' | null = null;
  let previewSelectionText = '';

  /** 同步「显示/隐藏忽略目录」按钮的 SVG 图标 */
  function syncIgnoredButtonIcon(): void {
    btnToggleIgnored.textContent = '';
    btnToggleIgnored.appendChild(createActionIcon(showIgnored ? 'eye' : 'eyeOff'));
    btnToggleIgnored.setAttribute('aria-pressed', String(showIgnored));
  }
  syncIgnoredButtonIcon();

  /** 侧边栏拖拽调宽 */
  sidebarResizer.addEventListener('pointerdown', (startEvent) => {
    startEvent.preventDefault();
    sidebarResizer.classList.add('dragging');
    sidebarResizer.setPointerCapture(startEvent.pointerId);

    const onMove = (moveEvent: PointerEvent) => {
      const clamped = Math.max(180, Math.min(440, moveEvent.clientX));
      document.documentElement.style.setProperty('--sidebar-width', `${clamped}px`);
    };

    const onEnd = () => {
      sidebarResizer.classList.remove('dragging');
      sidebarResizer.removeEventListener('pointermove', onMove);
      sidebarResizer.removeEventListener('pointerup', onEnd);
      sidebarResizer.removeEventListener('pointercancel', onEnd);
    };

    sidebarResizer.addEventListener('pointermove', onMove);
    sidebarResizer.addEventListener('pointerup', onEnd);
    sidebarResizer.addEventListener('pointercancel', onEnd);
  });

  /** 显示短时 Toast 消息 */
  function showToast(message: string, kind: 'info' | 'success' | 'error' = 'info'): void {
    const toast = document.createElement('div');
    toast.className = `toast ${kind}`;
    toast.textContent = message;
    toastContainer.appendChild(toast);
    window.setTimeout(() => {
      toast.remove();
    }, 2600);
  }

  /** 通用原生 <dialog> 调用封装：读取 returnValue 后立刻清零，避免旧状态残留 */
  function runModal(dialog: HTMLDialogElement): Promise<string> {
    return new Promise((resolve) => {
      const onClose = () => {
        const value = dialog.returnValue || '';
        dialog.returnValue = '';
        resolve(value);
      };
      dialog.addEventListener('close', onClose, { once: true });
      dialog.showModal();
    });
  }

  modalPromptCancel.addEventListener('click', () => {
    modalPrompt.close('cancel');
  });

  /** 弹出文本输入对话框（用于新建文件、新建文件夹、重命名） */
  async function askInputDialog(opts: {
    title: string;
    desc: string;
    initialValue?: string;
    placeholder?: string;
  }): Promise<string | null> {
    modalPromptTitle.textContent = opts.title;
    modalPromptDesc.textContent = opts.desc;
    modalPromptInput.value = opts.initialValue ?? '';
    modalPromptInput.placeholder = opts.placeholder ?? '';
    modalPrompt.returnValue = '';
    const res = await runModal(modalPrompt);
    if (res !== 'confirm') return null;
    return modalPromptInput.value.trim();
  }

  /** 渲染文件面包屑标题与文件类型图标 */
  function renderFileBreadcrumb(relPath: string): void {
    fileTitleEl.textContent = '';
    fileIconSlot.textContent = '';
    if (!relPath) {
      fileIconSlot.hidden = true;
      fileTitleEl.textContent = '未打开文件';
      fileTitleEl.removeAttribute('title');
      return;
    }

    const baseName = relPath.split('/').pop() || relPath;
    const dirPart = relPath.includes('/') ? relPath.slice(0, relPath.lastIndexOf('/') + 1) : '';
    fileIconSlot.appendChild(createFileIcon(baseName));
    fileIconSlot.hidden = false;

    if (dirPart) {
      const dirSpan = document.createElement('span');
      dirSpan.className = 'crumb-dir';
      dirSpan.textContent = dirPart;
      fileTitleEl.appendChild(dirSpan);
    }
    const nameSpan = document.createElement('span');
    nameSpan.className = 'crumb-file';
    nameSpan.textContent = baseName;
    fileTitleEl.appendChild(nameSpan);
  }

  /** 更新未保存红点、保存按钮、快捷附带文件图标和底部状态栏 */
  function syncEditorChrome(): void {
    if (!currentFile) {
      renderFileBreadcrumb('');
      dirtyDotEl.hidden = true;
      btnAttachFileIcon.hidden = true;
      btnSave.disabled = true;
      mdModeGroup.hidden = true;
      statusLang.hidden = true;
      statusRight.textContent = '';
      return;
    }

    renderFileBreadcrumb(currentFile.relPath);
    fileTitleEl.title = currentFile.absPath;
    dirtyDotEl.hidden = !currentFile.dirty;
    btnAttachFileIcon.hidden = !bridge.canUpdateModelContext();
    btnSave.disabled = !currentFile.editable || !currentFile.dirty;
    mdModeGroup.hidden = !(currentFile.editable && currentFile.isMarkdown);

    if (currentFile.editable) {
      const cursor = editor.getCursorSummary();
      statusLang.textContent = currentFile.langLabel;
      statusLang.hidden = false;
      statusRight.textContent = `第 ${cursor.line} 行 ${cursor.col} 列 · 共 ${cursor.lines} 行`;
    } else {
      statusLang.textContent = currentFile.langLabel;
      statusLang.hidden = false;
      statusRight.textContent = '只读';
    }
  }

  /** 更新 Markdown 编辑 / 分屏 / 预览 布局 */
  function syncMarkdownLayout(): void {
    const buttons = mdModeGroup.querySelectorAll<HTMLButtonElement>('[data-md-mode]');
    buttons.forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.mdMode === mdViewMode);
    });

    if (!currentFile || !currentFile.editable) {
      editorStage.hidden = true;
      emptyState.hidden = false;
      return;
    }

    emptyState.hidden = true;
    editorStage.hidden = false;

    const layout: MdViewMode = currentFile.isMarkdown ? mdViewMode : 'edit';
    editorStage.dataset.layout = layout;
    cmHost.hidden = layout === 'preview';
    previewHost.hidden = layout === 'edit';

    if (currentFile.isMarkdown && layout !== 'edit') {
      renderPreviewNow();
    }
  }

  /** 渲染 Markdown 预览区域，并在勾选任务列表时反向同步编辑器内容 */
  function renderPreviewNow(): void {
    if (!currentFile?.isMarkdown || !currentFile.editable) return;
    renderMarkdownPreview(previewHost, editor.getValue(), {
      onToggleTask: (taskIdx, checked) => {
        const next = toggleNthTaskInSource(editor.getValue(), taskIdx, checked);
        if (next === null || !currentFile) return;
        editor.replaceContent(next);
        currentFile.dirty = next !== currentFile.savedContent;
        syncEditorChrome();
        renderPreviewNow();
      },
      onOpenLink: (url) => {
        void bridge.openExternalLink(url).then((ok) => {
          if (!ok) showToast(`当前视图不支持外链打开：${url}`, 'info');
        });
      },
    });
  }

  function schedulePreviewRender(): void {
    if (!currentFile?.isMarkdown || !currentFile.editable || mdViewMode === 'edit') return;
    if (previewTimer !== undefined) window.clearTimeout(previewTimer);
    previewTimer = window.setTimeout(() => renderPreviewNow(), 120);
  }

  /** 判断浮动选区胶囊当前是否处于打开状态 */
  function isSelectionPillOpen(): boolean {
    return selectionPill.matches(':popover-open') || selectionPill.classList.contains(':popover-open');
  }

  /** 收起选区浮动胶囊 */
  function hideSelectionPill(): void {
    if (!isSelectionPillOpen()) return;
    try {
      selectionPill.hidePopover();
    } catch {
      selectionPill.classList.remove(':popover-open');
    }
  }

  /** 在选区附近定位并展示浮动操作胶囊（贴合 Antigravity 原生样式，溢出时自动翻转） */
  function showSelectionPill(rect: SelectionRect): void {
    if (!currentFile || !bridge.canUpdateModelContext()) {
      hideSelectionPill();
      return;
    }
    try {
      if (!isSelectionPillOpen()) {
        selectionPill.showPopover();
      }
    } catch {
      selectionPill.classList.add(':popover-open');
    }

    const pillRect = selectionPill.getBoundingClientRect();
    const gap = 8;
    const margin = 10;
    const fitsBelow = rect.bottom + gap + pillRect.height <= window.innerHeight - margin;
    const top = fitsBelow
      ? rect.bottom + gap
      : Math.max(margin, rect.top - gap - pillRect.height);

    const desiredLeft = rect.anchorX - pillRect.width * 0.65;
    const left = Math.max(
      margin,
      Math.min(desiredLeft, window.innerWidth - pillRect.width - margin),
    );
    selectionPill.style.top = `${Math.round(top)}px`;
    selectionPill.style.left = `${Math.round(left)}px`;
  }

  /** 读取 Markdown 预览区中的非空文本选区与视口位置 */
  function getPreviewSelection(): { text: string; rect: SelectionRect } | null {
    if (previewHost.hidden) return null;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
    const text = sel.toString().trim();
    if (!text) return null;

    const range = sel.getRangeAt(0);
    if (!previewHost.contains(range.commonAncestorContainer)) return null;

    const hostRect = previewHost.getBoundingClientRect();
    const fullRect = range.getBoundingClientRect();
    if (fullRect.bottom < hostRect.top || fullRect.top > hostRect.bottom) return null;

    const clientRects = range.getClientRects();
    const lastRect = clientRects.length > 0 ? clientRects[clientRects.length - 1] : fullRect;
    return {
      text,
      rect: {
        top: Math.max(fullRect.top, hostRect.top),
        bottom: Math.min(lastRect.bottom || fullRect.bottom, hostRect.bottom),
        left: fullRect.left,
        right: fullRect.right,
        anchorX: lastRect.right || fullRect.right,
      },
    };
  }

  /** 按当前编辑器或预览区选区状态刷新浮动胶囊位置 */
  function refreshFloatingPill(): void {
    if (isPointerSelecting || !currentFile || !bridge.canUpdateModelContext()) {
      hideSelectionPill();
      return;
    }

    if (!cmHost.hidden) {
      const sel = editor.getSelectionInfo();
      if (sel.hasSelection && sel.text.trim()) {
        const rect = editor.getSelectionRect();
        if (rect) {
          activeSelectionSource = 'editor';
          previewSelectionText = '';
          showSelectionPill(rect);
          return;
        }
      }
    }

    const previewSel = getPreviewSelection();
    if (previewSel) {
      activeSelectionSource = 'preview';
      previewSelectionText = previewSel.text;
      showSelectionPill(previewSel.rect);
      return;
    }

    activeSelectionSource = null;
    previewSelectionText = '';
    hideSelectionPill();
  }

  /** 将当前选中的代码或文本片段引用到当前对话（⌘L） */
  function attachSelectionToChat(): void {
    if (!currentFile || !bridge.canUpdateModelContext()) return;
    let contextText = '';

    if (activeSelectionSource === 'editor' || editor.getSelectionInfo().hasSelection) {
      const sel = editor.getSelectionInfo();
      if (sel.hasSelection && sel.text.trim()) {
        contextText = `来自 Lite Editor 的选中片段：\`${currentFile.absPath}\`（第 ${sel.startLine}-${sel.endLine} 行）\n\`\`\`${getFileExtension(currentFile.relPath)}\n${sel.text}\n\`\`\``;
      }
    }

    if (!contextText) {
      const text = previewSelectionText || getPreviewSelection()?.text || '';
      if (text) {
        contextText = `来自 Lite Editor 的选中片段：\`${currentFile.absPath}\`\n\`\`\`markdown\n${text}\n\`\`\``;
      }
    }

    if (!contextText) {
      showToast('请先选中一段代码或文本', 'info');
      return;
    }

    hideSelectionPill();
    void bridge
      .attachModelContext(contextText)
      .then(() => {
        attachedContextPill.hidden = false;
        showToast('已引用选中片段到当前对话', 'success');
      })
      .catch((err) => {
        showToast(err instanceof Error ? err.message : String(err), 'error');
      });
  }

  /** 将当前打开的文件路径附给当前对话（⌘⇧L） */
  function attachCurrentFileToChat(): void {
    if (!currentFile || !bridge.canUpdateModelContext()) return;
    hideSelectionPill();
    const contextText = `当前在 Lite Editor 查看的文件：\`${currentFile.absPath}\``;
    void bridge
      .attachModelContext(contextText)
      .then(() => {
        attachedContextPill.hidden = false;
        showToast('已将当前文件路径附给当前对话', 'success');
      })
      .catch((err) => {
        showToast(err instanceof Error ? err.message : String(err), 'error');
      });
  }

  // 遵循 toolbar 规范：仅当原生 focusgroup 不受支持时启用方向键与漫游 tabindex 兜底
  if (!('focusGroup' in HTMLElement.prototype)) {
    const pillItems = Array.from(selectionPill.querySelectorAll<HTMLButtonElement>('.pill-btn'));
    pillItems.forEach((b, i) => {
      b.tabIndex = i === 0 ? 0 : -1;
    });
    selectionPill.addEventListener('focusin', (e) => {
      const target = e.target as HTMLButtonElement;
      if (pillItems.includes(target)) {
        pillItems.forEach((b) => {
          b.tabIndex = b === target ? 0 : -1;
        });
      }
    });
    selectionPill.addEventListener('keydown', (e) => {
      const currentIdx = pillItems.indexOf(document.activeElement as HTMLButtonElement);
      if (currentIdx < 0) return;
      const rtl = getComputedStyle(selectionPill).direction === 'rtl';
      let nextIdx = -1;
      if (e.key === 'ArrowRight') nextIdx = (currentIdx + (rtl ? -1 : 1) + pillItems.length) % pillItems.length;
      else if (e.key === 'ArrowLeft') nextIdx = (currentIdx + (rtl ? 1 : -1) + pillItems.length) % pillItems.length;
      else if (e.key === 'Home') nextIdx = 0;
      else if (e.key === 'End') nextIdx = pillItems.length - 1;
      if (nextIdx >= 0) {
        e.preventDefault();
        pillItems[nextIdx]?.focus();
      }
    });
  }

  // 初始化 CodeMirror 6 编辑器实例
  const editor = new CodeEditor(cmHost, {
    onChange: (value) => {
      if (!currentFile || !currentFile.editable) return;
      currentFile.dirty = value !== currentFile.savedContent;
      syncEditorChrome();
      schedulePreviewRender();
    },
    onSave: () => {
      void saveCurrentFile(false);
    },
    onSelectionChange: () => {
      syncEditorChrome();
      refreshFloatingPill();
    },
    onQuoteSelection: () => {
      attachSelectionToChat();
    },
    onAttachFile: () => {
      attachCurrentFileToChat();
    },
    onScroll: () => {
      hideSelectionPill();
    },
  });

  // 拖拽划词过程中先隐藏胶囊，松手后再稳定弹出；点击胶囊按钮时不打断选区
  cmHost.addEventListener('pointerdown', () => {
    isPointerSelecting = true;
    hideSelectionPill();
  });
  previewHost.addEventListener('pointerdown', () => {
    isPointerSelecting = true;
    hideSelectionPill();
  });
  window.addEventListener('pointerup', () => {
    if (isPointerSelecting) {
      isPointerSelecting = false;
      window.requestAnimationFrame(() => refreshFloatingPill());
    }
  });
  window.addEventListener('pointerdown', (e) => {
    const target = e.target as Node | null;
    if (
      target &&
      (selectionPill.contains(target) || cmHost.contains(target) || previewHost.contains(target))
    ) {
      return;
    }
    hideSelectionPill();
  });
  document.addEventListener('selectionchange', () => {
    if (!isPointerSelecting && !previewHost.hidden) {
      refreshFloatingPill();
    }
  });
  previewHost.addEventListener('scroll', () => hideSelectionPill(), { passive: true });
  selectionPill.addEventListener('mousedown', (e) => e.preventDefault());

  // 全局快捷键：Cmd+S 保存、Cmd+L 引用选区、Cmd+Shift+L 附文件、Esc 收起浮动胶囊
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      hideSelectionPill();
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      if (currentFile?.editable && currentFile.dirty) {
        void saveCurrentFile(false);
      }
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'l') {
      if (!currentFile || !bridge.canUpdateModelContext()) return;
      if (e.shiftKey) {
        e.preventDefault();
        attachCurrentFileToChat();
      } else if (editor.getSelectionInfo().hasSelection || Boolean(getPreviewSelection())) {
        e.preventDefault();
        attachSelectionToChat();
      }
    }
  });

  /** 离开或覆盖未保存文件前弹出确认框 */
  async function ensureCanDiscardOrSave(reasonText: string): Promise<boolean> {
    if (!currentFile?.dirty) return true;
    modalUnsavedDesc.textContent = `「${currentFile.relPath}」有尚未保存的修改。${reasonText}`;
    modalUnsaved.returnValue = '';
    const choice = await runModal(modalUnsaved);
    if (choice === 'discard') return true;
    if (choice === 'save') {
      return saveCurrentFile(false);
    }
    return false;
  }

  /** 读取并展示单个文件 */
  async function openFile(relPath: string, skipUnsavedPrompt = false): Promise<void> {
    if (!currentRoot) return;
    if (!skipUnsavedPrompt && currentFile?.relPath !== relPath) {
      const ok = await ensureCanDiscardOrSave('切换文件前是否先保存？');
      if (!ok) return;
    }
    hideSelectionPill();

    try {
      const res = await bridge.callTool<FileReadResult>('app_read_file', {
        rootPath: currentRoot,
        relPath,
      });

      externalBanner.hidden = true;

      if (res.tooLarge || res.isBinary) {
        currentFile = {
          relPath: res.relPath,
          absPath: res.absPath,
          baseHash: res.hash,
          baseMtimeMs: res.mtimeMs,
          savedContent: '',
          dirty: false,
          isMarkdown: false,
          editable: false,
          langLabel: res.tooLarge ? '超大文件' : '二进制',
        };
        emptyTitle.textContent = res.tooLarge ? '文件超过 2 MiB 安全上限' : '检测到二进制文件';
        emptyDesc.textContent = res.tooLarge
          ? `${res.relPath} 体积过大，为保持界面轻快未载入文本内容。`
          : `${res.relPath} 包含二进制内容，不支持作为纯文本编辑。`;
        syncEditorChrome();
        syncMarkdownLayout();
        await sidebar.highlightFile(res.relPath);
        statusLeft.textContent = res.absPath;
        return;
      }

      const langLabel = editor.setDocument(res.content, res.relPath);
      currentFile = {
        relPath: res.relPath,
        absPath: res.absPath,
        baseHash: res.hash,
        baseMtimeMs: res.mtimeMs,
        savedContent: res.content,
        dirty: false,
        isMarkdown: isMarkdownPath(res.relPath),
        editable: true,
        langLabel,
      };

      syncEditorChrome();
      syncMarkdownLayout();
      await sidebar.highlightFile(res.relPath);
      statusLeft.textContent = res.absPath;
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'error');
    }
  }

  /** 应用磁盘上的最新文本内容到当前编辑器 */
  function applyDiskReload(content: string, hash: string, mtimeMs: number): void {
    if (!currentFile) return;
    editor.setDocument(content, currentFile.relPath);
    currentFile.savedContent = content;
    currentFile.baseHash = hash;
    currentFile.baseMtimeMs = mtimeMs;
    currentFile.dirty = false;
    externalBanner.hidden = true;
    syncEditorChrome();
    syncMarkdownLayout();
  }

  /** 保存当前打开的文件（内置 SHA-256 冲突检测） */
  async function saveCurrentFile(force: boolean): Promise<boolean> {
    if (!currentFile || !currentFile.editable) return false;
    const content = editor.getValue();

    try {
      const res = await bridge.callTool<FileWriteResult>('app_write_file', {
        rootPath: currentRoot,
        relPath: currentFile.relPath,
        content,
        expectedHash: currentFile.baseHash || undefined,
        force,
      });

      if (res.conflict) {
        modalConflict.returnValue = '';
        const action = await runModal(modalConflict);
        if (action === 'reload') {
          if (res.diskContent !== undefined) {
            applyDiskReload(
              res.diskContent,
              res.diskHash ?? '',
              res.diskMtimeMs ?? Date.now(),
            );
            showToast('已重新加载磁盘最新版本', 'success');
          } else {
            await openFile(currentFile.relPath, true);
          }
          return false;
        }
        if (action === 'overwrite') {
          return saveCurrentFile(true);
        }
        return false;
      }

      currentFile.savedContent = content;
      currentFile.baseHash = res.hash ?? '';
      currentFile.baseMtimeMs = res.mtimeMs ?? Date.now();
      currentFile.dirty = false;
      externalBanner.hidden = true;
      syncEditorChrome();
      showToast(`已保存 ${currentFile.relPath}`, 'success');
      return true;
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'error');
      return false;
    }
  }

  /** 窗口获焦时轻量检查当前文件是否被外部 Agent 修改 */
  async function checkExternalModification(): Promise<void> {
    if (!currentFile || !currentFile.editable || !currentRoot) return;
    const now = Date.now();
    if (now - lastStatCheckAt < 1500) return;
    lastStatCheckAt = now;

    try {
      const st = await bridge.callTool<FileStatResult>('app_stat_file', {
        rootPath: currentRoot,
        relPath: currentFile.relPath,
      });
      if (!st.exists) {
        externalBannerText.textContent = '磁盘上的该文件已被外部删除或移动，按 ⌘S 可重新写入。';
        externalBanner.hidden = false;
        return;
      }
      if (st.hash && currentFile.baseHash && st.hash !== currentFile.baseHash) {
        externalBannerText.textContent = '检测到磁盘文件已被外部（如 AI Agent）修改，当前内容可能已过期。';
        externalBanner.hidden = false;
      }
    } catch {
      // 探测失败静默忽略，避免打扰编辑
    }
  }

  window.addEventListener('focus', () => {
    void checkExternalModification();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      void checkExternalModification();
    }
  });

  /** 渲染「当前工作区 + 常用项目目录」弹出列表 */
  function renderRecentPopover(): void {
    recentPopoverBody.textContent = '';

    const activeSet = new Set(activeWorkspaces);
    if (activeWorkspaces.length > 0) {
      const header = document.createElement('div');
      header.className = 'recent-section-title';
      header.textContent = '当前工作区';
      const ul = document.createElement('ul');
      ul.className = 'recent-list';

      for (const dir of activeWorkspaces) {
        const li = document.createElement('li');
        li.className = 'recent-item';

        const pickBtn = document.createElement('button');
        pickBtn.type = 'button';
        pickBtn.className = 'recent-pick';
        pickBtn.title = dir;

        const dot = document.createElement('span');
        dot.className = 'active-dot';
        const span = document.createElement('span');
        span.className = 'recent-pick-path';
        span.textContent = dir;
        const badge = document.createElement('span');
        badge.className = 'recent-badge';
        badge.textContent = dir === currentRoot ? '使用中' : '当前项目';

        pickBtn.append(dot, span, badge);
        pickBtn.addEventListener('click', () => {
          recentPopover.hidePopover();
          void switchRoot(dir);
        });
        li.appendChild(pickBtn);
        ul.appendChild(li);
      }
      recentPopoverBody.append(header, ul);
    }

    const otherRecents = recentRoots.filter((dir) => !activeSet.has(dir));
    const recHeader = document.createElement('div');
    recHeader.className = 'recent-section-title';
    recHeader.textContent = '常用目录';
    recentPopoverBody.appendChild(recHeader);

    if (otherRecents.length === 0) {
      if (activeWorkspaces.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'recent-empty';
        empty.textContent = '暂无常用目录记录';
        recentPopoverBody.appendChild(empty);
      }
      return;
    }

    const ul = document.createElement('ul');
    ul.className = 'recent-list';

    for (const dir of otherRecents) {
      const li = document.createElement('li');
      li.className = 'recent-item';

      const pickBtn = document.createElement('button');
      pickBtn.type = 'button';
      pickBtn.className = 'recent-pick';
      pickBtn.title = dir;
      const folderEl = createFolderIcon(false);
      const span = document.createElement('span');
      span.className = 'recent-pick-path';
      span.textContent = dir;
      pickBtn.append(folderEl, span);
      pickBtn.addEventListener('click', () => {
        recentPopover.hidePopover();
        void switchRoot(dir);
      });

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'recent-remove';
      removeBtn.title = '从常用列表移除';
      removeBtn.setAttribute('aria-label', `移除 ${dir}`);
      removeBtn.appendChild(createActionIcon('delete'));
      removeBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        try {
          const res = await bridge.callTool<{ recentRoots: string[] }>('app_remove_recent', {
            rootPath: dir,
          });
          recentRoots = res.recentRoots;
          renderRecentPopover();
        } catch (err) {
          showToast(err instanceof Error ? err.message : String(err), 'error');
        }
      });

      li.append(pickBtn, removeBtn);
      ul.appendChild(li);
    }

    recentPopoverBody.appendChild(ul);
  }

  recentPopover.addEventListener('beforetoggle', (e) => {
    const toggleEv = e as ToggleEvent;
    if (toggleEv.newState === 'open') {
      renderRecentPopover();
      const pill = rootInput.closest('.root-pill') as HTMLElement | null;
      const rect = (pill ?? rootInput).getBoundingClientRect();
      recentPopover.style.position = 'fixed';
      recentPopover.style.top = `${Math.round(rect.bottom + 4)}px`;
      recentPopover.style.left = `${Math.round(rect.left)}px`;
      recentPopover.style.width = `${Math.max(280, Math.round(rect.width))}px`;
    }
  });

  /** 应用工作区初始化或切换结果 */
  async function applyWorkspaceState(ws: OpenWorkspaceResult): Promise<void> {
    hideSelectionPill();
    currentRoot = ws.rootPath;
    activeWorkspaces = ws.activeWorkspaces ?? activeWorkspaces;
    recentRoots = ws.recentRoots;
    mdViewMode = ws.mdViewMode;
    showIgnored = ws.showIgnored;
    rootInput.value = ws.rootPath;
    syncIgnoredButtonIcon();
    statusLeft.textContent = ws.rootPath;

    currentFile = null;
    externalBanner.hidden = true;
    emptyTitle.textContent = 'Lite Editor 工作台';
    emptyDesc.textContent = '从左侧点选任意文件即可高亮编辑，.md 支持实时分屏与任务勾选。';
    syncEditorChrome();
    syncMarkdownLayout();

    await sidebar.resetAndLoadRoot();
    if (ws.filePath) {
      await openFile(ws.filePath, true);
    }
  }

  /** 切换项目根目录（会写入 ${PLUGIN_DATA} 历史记录） */
  async function switchRoot(rawPath: string): Promise<void> {
    const target = rawPath.trim();
    if (!target) return;
    const ok = await ensureCanDiscardOrSave('切换项目目录前是否先保存当前文件？');
    if (!ok) return;

    try {
      const ws = await bridge.callTool<OpenWorkspaceResult>('app_set_root', { rootPath: target });
      await applyWorkspaceState(ws);
      showToast('已切换项目目录', 'success');
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'error');
    }
  }

  /** 快速新建文件（供工具栏按钮和空状态按钮共用） */
  async function promptCreateRootFile(placeholder: string): Promise<void> {
    if (!currentRoot) return;
    const name = await askInputDialog({
      title: '新建文件',
      desc: '输入相对项目根目录的路径（自动创建缺失父目录）',
      placeholder,
    });
    if (!name) return;
    try {
      const res = await bridge.callTool<{ ok: true; relPath: string }>('app_fs_mutate', {
        rootPath: currentRoot,
        action: 'create_file',
        targetRelPath: name,
      });
      await sidebar.refresh();
      await openFile(res.relPath);
      editor.focus();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'error');
    }
  }

  // 初始化左侧目录树
  const sidebar = new SidebarTree(treeContainer, searchInput, {
    onListDir: async (relPath) => {
      const res = await bridge.callTool<{ entries: TreeEntry[] }>('app_list_dir', {
        rootPath: currentRoot,
        relPath,
        showIgnored,
      });
      return res.entries;
    },
    onSearchFiles: async (query) => {
      const res = await bridge.callTool<{ hits: SearchHit[] }>('app_search_files', {
        rootPath: currentRoot,
        query,
        showIgnored,
      });
      return res.hits;
    },
    onOpenFile: (relPath) => {
      void openFile(relPath);
    },
    onCreateItem: async (kind, parentRelPath) => {
      if (!currentRoot) return;
      const name = await askInputDialog({
        title: kind === 'file' ? '新建文件' : '新建文件夹',
        desc: parentRelPath ? `将创建在目录 ${parentRelPath}/ 下` : '将创建在项目根目录下',
        placeholder: kind === 'file' ? '例如 notes/todo.md' : '例如 docs',
      });
      if (!name) return;
      const targetRel = parentRelPath ? `${parentRelPath}/${name}` : name;
      try {
        const res = await bridge.callTool<{ ok: true; relPath: string }>('app_fs_mutate', {
          rootPath: currentRoot,
          action: kind === 'file' ? 'create_file' : 'create_dir',
          targetRelPath: targetRel,
        });
        await sidebar.refresh();
        if (kind === 'file') {
          await openFile(res.relPath);
          editor.focus();
        }
        showToast(`已创建 ${res.relPath}`, 'success');
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), 'error');
      }
    },
    onRenameItem: async (relPath) => {
      if (!currentRoot) return;
      const baseName = relPath.split('/').pop() || relPath;
      const parent = relPath.includes('/') ? relPath.slice(0, relPath.lastIndexOf('/')) : '';
      const nextName = await askInputDialog({
        title: '重命名',
        desc: `当前路径：${relPath}（也可直接输入含 / 的相对路径移动位置）`,
        initialValue: baseName,
      });
      if (!nextName || nextName === baseName) return;
      const newRelPath = nextName.includes('/')
        ? nextName
        : (parent ? `${parent}/${nextName}` : nextName);
      try {
        const res = await bridge.callTool<{ ok: true; relPath: string }>('app_fs_mutate', {
          rootPath: currentRoot,
          action: 'rename',
          targetRelPath: relPath,
          newRelPath,
        });
        if (currentFile?.relPath === relPath) {
          currentFile.relPath = res.relPath;
          currentFile.isMarkdown = isMarkdownPath(res.relPath);
          syncEditorChrome();
          syncMarkdownLayout();
          sidebar.setActiveRelPath(res.relPath);
        }
        await sidebar.refresh();
        showToast(`已重命名为 ${res.relPath}`, 'success');
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), 'error');
      }
    },
    onDeleteItem: async (relPath, isDir) => {
      if (!currentRoot) return;
      modalDeleteDesc.textContent = isDir
        ? `确定永久删除文件夹「${relPath}」及其中的全部文件吗？此操作不可撤销。`
        : `确定永久删除文件「${relPath}」吗？此操作不可撤销。`;
      modalDelete.returnValue = '';
      const res = await runModal(modalDelete);
      if (res !== 'delete') return;

      try {
        await bridge.callTool('app_fs_mutate', {
          rootPath: currentRoot,
          action: 'delete',
          targetRelPath: relPath,
        });
        if (
          currentFile &&
          (currentFile.relPath === relPath ||
            (isDir && currentFile.relPath.startsWith(`${relPath}/`)))
        ) {
          currentFile = null;
          externalBanner.hidden = true;
          emptyTitle.textContent = '文件已删除';
          emptyDesc.textContent = '从左侧目录树选择其他文件继续编辑。';
          syncEditorChrome();
          syncMarkdownLayout();
          sidebar.setActiveRelPath('');
        }
        await sidebar.refresh();
        showToast(`已删除 ${relPath}`, 'success');
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), 'error');
      }
    },
  });

  // 顶栏与工具按钮事件绑定
  btnToggleSidebar.addEventListener('click', () => {
    const collapsed = workspaceEl.classList.toggle('sidebar-collapsed');
    btnToggleSidebar.setAttribute('aria-expanded', String(!collapsed));
  });

  rootForm.addEventListener('submit', (e) => {
    e.preventDefault();
    void switchRoot(rootInput.value);
  });

  btnNewFile.addEventListener('click', () => {
    void promptCreateRootFile('例如 docs/notes.md');
  });

  btnEmptyNewMd.addEventListener('click', () => {
    void promptCreateRootFile('notes.md');
  });

  btnEmptyNewFile.addEventListener('click', () => {
    void promptCreateRootFile('例如 src/index.ts');
  });

  btnNewDir.addEventListener('click', () => {
    void (async () => {
      if (!currentRoot) return;
      const name = await askInputDialog({
        title: '新建文件夹',
        desc: '输入相对项目根目录的文件夹名称',
        placeholder: '例如 src/utils',
      });
      if (!name) return;
      try {
        const res = await bridge.callTool<{ ok: true; relPath: string }>('app_fs_mutate', {
          rootPath: currentRoot,
          action: 'create_dir',
          targetRelPath: name,
        });
        await sidebar.refresh();
        showToast(`已创建文件夹 ${res.relPath}`, 'success');
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), 'error');
      }
    })();
  });

  btnRefreshTree.addEventListener('click', () => {
    void sidebar.refresh().then(() => showToast('目录树已刷新', 'info'));
  });

  btnToggleIgnored.addEventListener('click', () => {
    showIgnored = !showIgnored;
    syncIgnoredButtonIcon();
    void bridge.callTool('app_update_prefs', { showIgnored }).catch(() => undefined);
    void sidebar.refresh();
  });

  mdModeGroup.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-md-mode]');
    const nextMode = btn?.dataset.mdMode as MdViewMode | undefined;
    if (!nextMode || nextMode === mdViewMode) return;
    hideSelectionPill();
    mdViewMode = nextMode;
    syncMarkdownLayout();
    void bridge.callTool('app_update_prefs', { mdViewMode }).catch(() => undefined);
  });

  btnSave.addEventListener('click', () => {
    void saveCurrentFile(false);
  });

  btnBannerReload.addEventListener('click', () => {
    if (!currentFile) return;
    void openFile(currentFile.relPath, false);
  });

  btnBannerDismiss.addEventListener('click', () => {
    externalBanner.hidden = true;
  });

  btnAttachFileIcon.addEventListener('click', () => {
    attachCurrentFileToChat();
  });

  btnFloatQuote.addEventListener('click', () => {
    attachSelectionToChat();
  });

  btnFloatFile.addEventListener('click', () => {
    attachCurrentFileToChat();
  });

  btnClearContext.addEventListener('click', () => {
    if (!bridge.canUpdateModelContext()) return;
    void bridge
      .clearModelContext()
      .then(() => {
        attachedContextPill.hidden = true;
        showToast('已清除附加的对话上下文', 'info');
      })
      .catch(() => undefined);
  });

  // 连接 Antigravity MCP Apps 宿主
  await bridge.connect((ws) => {
    bootedFromToolResult = true;
    void applyWorkspaceState(ws);
  });

  // 初始隐藏附带状态胶囊与文件图标按钮（打开文件且宿主支持时再显现）
  attachedContextPill.hidden = true;
  btnAttachFileIcon.hidden = true;

  // 若宿主暂未立即派发 ontoolresult，则主动向服务端拉取持久化的默认目录恢复界面
  if (!bootedFromToolResult) {
    try {
      const ws = await bridge.callTool<OpenWorkspaceResult>('app_get_state');
      if (!bootedFromToolResult) {
        await applyWorkspaceState(ws);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'error');
    }
  }
}

void bootstrap().catch((err) => {
  console.error('Lite Editor 初始化失败:', err);
});
