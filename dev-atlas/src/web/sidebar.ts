import type { SearchHit, SearchResults, TreeEntry } from '../shared/protocol.js';
import {
  createActionIcon,
  createChevronIcon,
  createFileIcon,
  createFolderIcon,
} from './icons.js';

/** 文件树操作回调接口 */
export interface SidebarCallbacks {
  onListDir: (relPath: string) => Promise<TreeEntry[]>;
  onSearchFiles: (query: string) => Promise<SearchResults>;
  onOpenFile: (relPath: string, line?: number) => void;
  onCreateItem: (kind: 'file' | 'dir', parentRelPath: string) => void;
  onRenameItem: (relPath: string, isDir: boolean) => void;
  onDeleteItem: (relPath: string, isDir: boolean) => void;
}

/**
 * 左侧文件目录树与搜索视图控制器：
 * 支持懒加载折叠、快速过滤搜索、行内 SVG 操作按钮以及当前打开文件高亮。
 */
export class SidebarTree {
  private expandedDirs = new Set<string>();
  private dirCache = new Map<string, TreeEntry[]>();
  private activeRelPath = '';
  private searchQuery = '';
  private searchHits: SearchHit[] = [];
  private searchNotice = '';
  private searchVersion = 0;
  private searchTimer: number | undefined;

  constructor(
    private readonly container: HTMLElement,
    private readonly searchInput: HTMLInputElement,
    private readonly callbacks: SidebarCallbacks,
  ) {
    this.searchInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.isComposing) {
        this.container.querySelector<HTMLElement>('.tree-row')?.click();
      }
    });
    this.searchInput.addEventListener('input', () => {
      this.searchVersion++;
      this.searchQuery = this.searchInput.value.trim();
      this.searchHits = [];
      this.searchNotice = '搜索中…';
      this.render();
      if (this.searchTimer !== undefined) {
        window.clearTimeout(this.searchTimer);
      }
      this.searchTimer = window.setTimeout(() => {
        void this.applySearch(this.searchInput.value);
      }, 200);
    });
  }

  /** 切换项目根目录时重置目录缓存与展开状态 */
  async resetAndLoadRoot(): Promise<void> {
    this.searchVersion++;
    window.clearTimeout(this.searchTimer);
    this.expandedDirs.clear();
    this.dirCache.clear();
    this.searchQuery = '';
    this.searchHits = [];
    this.searchInput.value = '';
    await this.loadDir('');
    this.render();
  }

  /** 刷新已展开的目录树（保留当前展开层级） */
  async refresh(): Promise<void> {
    if (this.searchQuery.trim()) {
      await this.applySearch(this.searchQuery);
      return;
    }
    this.dirCache.clear();
    const dirsToLoad = ['', ...this.expandedDirs];
    for (const dir of dirsToLoad) {
      try {
        await this.loadDir(dir);
      } catch {
        this.expandedDirs.delete(dir);
      }
    }
    this.render();
  }

  /** 外部打开某个文件时高亮并自动展开其所有祖先目录 */
  async highlightFile(relPath: string): Promise<void> {
    this.activeRelPath = relPath;
    if (!relPath) {
      this.render();
      return;
    }

    const parts = relPath.split('/');
    let prefix = '';
    for (let i = 0; i < parts.length - 1; i += 1) {
      prefix = prefix ? `${prefix}/${parts[i]}` : parts[i];
      if (!this.expandedDirs.has(prefix)) {
        this.expandedDirs.add(prefix);
        if (!this.dirCache.has(prefix)) {
          await this.loadDir(prefix).catch(() => undefined);
        }
      }
    }
    this.render();
  }

  /** 清除或更新当前文件高亮 */
  setActiveRelPath(relPath: string): void {
    this.activeRelPath = relPath;
    this.render();
  }

  private async loadDir(relPath: string): Promise<void> {
    const entries = await this.callbacks.onListDir(relPath);
    this.dirCache.set(relPath, entries);
  }

  private async applySearch(rawQuery: string): Promise<void> {
    this.searchQuery = rawQuery.trim();
    if (!this.searchQuery) {
      this.searchHits = [];
      this.render();
      return;
    }
    const version = ++this.searchVersion;
    try {
      const result = await this.callbacks.onSearchFiles(this.searchQuery);
      if (version !== this.searchVersion) return;
      this.searchHits = result.hits;
      this.searchNotice = result.truncated ? '已达扫描上限，仅展示部分结果' : '';
    } catch (err) {
      if (version !== this.searchVersion) return;
      this.searchHits = [];
      this.searchNotice = err instanceof Error ? err.message : '搜索失败';
    }
    this.render();
  }

  private async toggleDir(relPath: string): Promise<void> {
    if (this.expandedDirs.has(relPath)) {
      this.expandedDirs.delete(relPath);
      this.render();
      return;
    }
    this.expandedDirs.add(relPath);
    if (!this.dirCache.has(relPath)) {
      await this.loadDir(relPath);
    }
    this.render();
  }

  private render(): void {
    this.container.textContent = '';

    if (this.searchQuery) {
      if (this.searchNotice) this.renderEmpty(this.searchNotice);
      if (this.searchHits.length === 0) {
        if (!this.searchNotice) this.renderEmpty('没有匹配结果');
        return;
      }
      const frag = document.createDocumentFragment();
      for (const hit of this.searchHits) {
        frag.appendChild(this.createSearchRow(hit));
      }
      this.container.appendChild(frag);
      return;
    }

    const rootEntries = this.dirCache.get('') || [];
    if (rootEntries.length === 0) {
      this.renderEmpty('当前目录为空，可点击右上角图标新建文件');
      return;
    }

    const frag = document.createDocumentFragment();
    this.appendDirEntries(frag, '', 0);
    this.container.appendChild(frag);
  }

  private renderEmpty(message: string): void {
    const div = document.createElement('div');
    div.className = 'tree-empty';
    div.textContent = message;
    this.container.appendChild(div);
  }

  private appendDirEntries(frag: DocumentFragment, dirRelPath: string, depth: number): void {
    const entries = this.dirCache.get(dirRelPath) || [];
    for (const entry of entries) {
      frag.appendChild(this.createTreeRow(entry, depth));
      if (entry.isDir && this.expandedDirs.has(entry.relPath)) {
        this.appendDirEntries(frag, entry.relPath, depth + 1);
      }
    }
  }

  private createTreeRow(entry: TreeEntry, depth: number): HTMLElement {
    const row = document.createElement('div');
    row.className = 'tree-row';
    if (!entry.isDir && entry.relPath === this.activeRelPath) {
      row.classList.add('active');
    }
    row.style.paddingLeft = `${8 + depth * 14}px`;
    row.tabIndex = 0;
    row.title = entry.relPath;
    // 右键操作使用被点中的条目路径，与编辑器当前文档独立。
    row.dataset.entryPath = entry.relPath;
    if (entry.isDir) row.dataset.directory = '';

    const chevron = document.createElement('span');
    chevron.className = 'tree-chevron';
    const isExpanded = entry.isDir && this.expandedDirs.has(entry.relPath);
    if (entry.isDir) {
      chevron.appendChild(createChevronIcon(isExpanded));
    }

    const icon = document.createElement('span');
    icon.className = 'tree-icon';
    icon.appendChild(
      entry.isDir ? createFolderIcon(isExpanded) : createFileIcon(entry.name),
    );

    const label = document.createElement('span');
    label.className = 'tree-label';
    label.textContent = entry.name;

    const actions = this.createActionButtons(entry.relPath, entry.isDir);
    row.append(chevron, icon, label, actions);

    const handleActivate = () => {
      if (entry.isDir) {
        void this.toggleDir(entry.relPath);
      } else {
        this.callbacks.onOpenFile(entry.relPath);
      }
    };

    row.addEventListener('click', handleActivate);
    row.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        handleActivate();
      }
    });

    return row;
  }

  private createSearchRow(hit: SearchHit): HTMLElement {
    const row = document.createElement('div');
    row.className = 'tree-row';
    if (!hit.isDir && hit.relPath === this.activeRelPath) {
      row.classList.add('active');
    }
    row.tabIndex = 0;
    row.title = hit.relPath;
    row.dataset.entryPath = hit.relPath;
    if (hit.isDir) row.dataset.directory = '';

    const icon = document.createElement('span');
    icon.className = 'tree-icon';
    icon.appendChild(hit.isDir ? createFolderIcon(false) : createFileIcon(hit.name));

    const label = document.createElement('span');
    label.className = 'tree-label';
    label.textContent = hit.name;

    const parent = hit.relPath.includes('/') ? hit.relPath.slice(0, hit.relPath.lastIndexOf('/')) : '.';
    const subpath = document.createElement('span');
    subpath.className = 'tree-subpath';
    subpath.textContent = parent;

    if (hit.line !== undefined) {
      row.classList.add('content-hit');
      label.textContent = hit.relPath + ':' + hit.line;
      subpath.textContent = hit.excerpt ?? '';
      row.title = label.textContent + '\n' + subpath.textContent;
      row.append(icon, label, subpath);
    } else {
      row.append(icon, label, subpath, this.createActionButtons(hit.relPath, hit.isDir));
    }

    const handleActivate = async () => {
      if (hit.isDir) {
        this.searchQuery = '';
        this.searchInput.value = '';
        this.expandedDirs.add(hit.relPath);
        await this.loadDir(hit.relPath).catch(() => undefined);
        this.render();
      } else {
        this.callbacks.onOpenFile(hit.relPath, hit.line);
      }
    };

    row.addEventListener('click', () => {
      void handleActivate();
    });
    row.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        void handleActivate();
      }
    });

    return row;
  }

  private createActionButtons(relPath: string, isDir: boolean): HTMLElement {
    const actions = document.createElement('span');
    actions.className = 'tree-row-actions';

    if (isDir) {
      const addFileBtn = document.createElement('button');
      addFileBtn.type = 'button';
      addFileBtn.className = 'tree-act-btn';
      addFileBtn.title = '在此文件夹下新建文件';
      addFileBtn.setAttribute('aria-label', `在 ${relPath} 下新建文件`);
      addFileBtn.appendChild(createActionIcon('addFile'));
      addFileBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.callbacks.onCreateItem('file', relPath);
      });

      const addDirBtn = document.createElement('button');
      addDirBtn.type = 'button';
      addDirBtn.className = 'tree-act-btn';
      addDirBtn.title = '在此文件夹下新建子文件夹';
      addDirBtn.setAttribute('aria-label', `在 ${relPath} 下新建文件夹`);
      addDirBtn.appendChild(createActionIcon('addDir'));
      addDirBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.callbacks.onCreateItem('dir', relPath);
      });

      actions.append(addFileBtn, addDirBtn);
    }

    const renameBtn = document.createElement('button');
    renameBtn.type = 'button';
    renameBtn.className = 'tree-act-btn';
    renameBtn.title = '重命名';
    renameBtn.setAttribute('aria-label', `重命名 ${relPath}`);
    renameBtn.appendChild(createActionIcon('rename'));
    renameBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.callbacks.onRenameItem(relPath, isDir);
    });

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'tree-act-btn danger';
    delBtn.title = '删除';
    delBtn.setAttribute('aria-label', `删除 ${relPath}`);
    delBtn.appendChild(createActionIcon('delete'));
    delBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.callbacks.onDeleteItem(relPath, isDir);
    });

    actions.append(renameBtn, delBtn);
    return actions;
  }
}
