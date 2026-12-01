/** 单个编辑器标签页的完整运行时状态（含草稿内容、光标与滚动位置、LRU 访问序号） */
export interface EditorTabState {
  relPath: string;
  absPath: string;
  savedContent: string;
  draftContent: string;
  hash: string;
  mtimeMs: number;
  size: number;
  dirty: boolean;
  cursorPos: number;
  scrollTop: number;
  lastAccessAt: number;
  /** 记录已提示过的外部冲突文件指纹，避免同一外部修改反复弹出横幅 */
  externalConflictHash?: string;
  /** 用户是否已手动忽略当前外部冲突横幅 */
  externalBannerDismissed?: boolean;
}

/** 打开或刷新磁盘文档时的输入载荷 */
export interface OpenTabPayload {
  relPath: string;
  absPath: string;
  content: string;
  hash: string;
  mtimeMs: number;
  size: number;
  cursorPos?: number;
  scrollTop?: number;
}

/** 单次打开/切换操作返回的结果与被 LRU 淘汰的标签列表 */
export interface OpenTabResult {
  tab: EditorTabState;
  evicted: EditorTabState[];
  created: boolean;
}

/** 编辑器默认最大同时保留标签数 */
export const MAX_TABS = 10;

/**
 * 编辑器多标签页 LRU 管理器：
 * 1. 维护最多 MAX_TABS 个打开文档（展示顺序保持打开顺序，淘汰依据 lastAccessAt LRU）。
 * 2. 超出上限时优先淘汰最久未访问且未修改（dirty === false）的标签页，绝不静默丢弃脏草稿。
 * 3. 支持打开/激活、更新草稿与光标滚动位置、关闭当前/其他/已保存，以及重命名/删除联动。
 */
export class EditorTabsManager {
  readonly maxTabs: number;
  private tabs: EditorTabState[] = [];
  private activeRelPath: string | null = null;
  // 使用单调递增时间戳兜底，避免同一毫秒内连续操作导致 LRU 顺序不确定
  private accessTick = 0;

  constructor(maxTabs = MAX_TABS) {
    this.maxTabs = Math.max(1, maxTabs);
  }

  private nextAccessStamp(): number {
    const now = Date.now();
    this.accessTick = now > this.accessTick ? now : this.accessTick + 1;
    return this.accessTick;
  }

  /** 获取按标签栏展示顺序排列的全部标签只读列表 */
  getTabs(): readonly EditorTabState[] {
    return this.tabs;
  }

  /** 获取当前激活标签 */
  getActiveTab(): EditorTabState | null {
    if (!this.activeRelPath) return null;
    return this.tabs.find((t) => t.relPath === this.activeRelPath) ?? null;
  }

  /** 获取当前激活路径 */
  getActiveRelPath(): string | null {
    return this.activeRelPath;
  }

  /** 按相对路径查找标签 */
  getTab(relPath: string): EditorTabState | undefined {
    return this.tabs.find((t) => t.relPath === relPath);
  }

  /** 判断文件是否已在标签栏打开 */
  hasTab(relPath: string): boolean {
    return this.tabs.some((t) => t.relPath === relPath);
  }

  /** 返回所有存在未保存改动的标签 */
  getDirtyTabs(): EditorTabState[] {
    return this.tabs.filter((t) => t.dirty);
  }

  /** 是否存在任意未保存标签 */
  hasDirtyTabs(): boolean {
    return this.tabs.some((t) => t.dirty);
  }

  /** 淘汰超出上限的干净非激活标签页，返回本次被移除的标签 */
  private evictLruCleanTabs(): EditorTabState[] {
    const evicted: EditorTabState[] = [];
    while (this.tabs.length > this.maxTabs) {
      let candidateIdx = -1;
      let oldestStamp = Infinity;
      for (let i = 0; i < this.tabs.length; i++) {
        const tab = this.tabs[i];
        if (tab.relPath === this.activeRelPath || tab.dirty) continue;
        if (tab.lastAccessAt < oldestStamp) {
          oldestStamp = tab.lastAccessAt;
          candidateIdx = i;
        }
      }
      if (candidateIdx < 0) break;
      const [removed] = this.tabs.splice(candidateIdx, 1);
      evicted.push(removed);
    }
    return evicted;
  }

  /** 选出最适合接替激活状态的剩余标签（优先最近访问） */
  private pickNextActive(fallbackIdx: number): EditorTabState | null {
    if (this.tabs.length === 0) return null;
    let best = this.tabs[Math.min(fallbackIdx, this.tabs.length - 1)];
    for (const tab of this.tabs) {
      if (tab.lastAccessAt > best.lastAccessAt) {
        best = tab;
      }
    }
    return best;
  }

  /**
   * 打开新文档或使用磁盘最新内容刷新已打开标签，并设为当前激活标签。
   * 仅当新建或显式从磁盘加载时调用；纯切换已有草稿请直接调用 activate()。
   */
  openOrUpdate(payload: OpenTabPayload): OpenTabResult {
    const stamp = this.nextAccessStamp();
    const existing = this.getTab(payload.relPath);
    if (existing) {
      existing.absPath = payload.absPath;
      existing.savedContent = payload.content;
      existing.draftContent = payload.content;
      existing.hash = payload.hash;
      existing.mtimeMs = payload.mtimeMs;
      existing.size = payload.size;
      existing.dirty = false;
      existing.lastAccessAt = stamp;
      existing.externalConflictHash = undefined;
      existing.externalBannerDismissed = false;
      if (payload.cursorPos !== undefined) existing.cursorPos = payload.cursorPos;
      if (payload.scrollTop !== undefined) existing.scrollTop = payload.scrollTop;
      this.activeRelPath = existing.relPath;
      const evicted = this.evictLruCleanTabs();
      return { tab: existing, evicted, created: false };
    }

    const createdTab: EditorTabState = {
      relPath: payload.relPath,
      absPath: payload.absPath,
      savedContent: payload.content,
      draftContent: payload.content,
      hash: payload.hash,
      mtimeMs: payload.mtimeMs,
      size: payload.size,
      dirty: false,
      cursorPos: payload.cursorPos ?? 0,
      scrollTop: payload.scrollTop ?? 0,
      lastAccessAt: stamp,
    };
    this.tabs.push(createdTab);
    this.activeRelPath = createdTab.relPath;
    const evicted = this.evictLruCleanTabs();
    return { tab: createdTab, evicted, created: true };
  }

  /** 激活已打开的标签页（保留其未保存草稿与光标滚动位置） */
  activate(relPath: string): EditorTabState | null {
    const tab = this.getTab(relPath);
    if (!tab) return null;
    tab.lastAccessAt = this.nextAccessStamp();
    this.activeRelPath = tab.relPath;
    return tab;
  }

  /** 更新指定标签页的草稿文本并实时维护脏状态 */
  updateDraft(relPath: string, draftContent: string): EditorTabState | null {
    const tab = this.getTab(relPath);
    if (!tab) return null;
    tab.draftContent = draftContent;
    tab.dirty = draftContent !== tab.savedContent;
    tab.lastAccessAt = this.nextAccessStamp();
    return tab;
  }

  /** 同步保存标签页的光标偏移与滚动位置 */
  updateViewport(relPath: string, cursorPos: number, scrollTop: number): void {
    const tab = this.getTab(relPath);
    if (!tab) return;
    tab.cursorPos = Math.max(0, cursorPos);
    tab.scrollTop = Math.max(0, scrollTop);
  }

  /** 将文件写盘成功后的新基线同步回对应标签，并清理超出上限的空闲标签 */
  markSaved(
    relPath: string,
    saved: { content: string; hash: string; mtimeMs: number; size: number },
  ): { tab: EditorTabState | null; evicted: EditorTabState[] } {
    const tab = this.getTab(relPath);
    if (!tab) return { tab: null, evicted: [] };
    tab.savedContent = saved.content;
    tab.draftContent = saved.content;
    tab.hash = saved.hash;
    tab.mtimeMs = saved.mtimeMs;
    tab.size = saved.size;
    tab.dirty = false;
    tab.externalConflictHash = undefined;
    tab.externalBannerDismissed = false;
    tab.lastAccessAt = this.nextAccessStamp();
    const evicted = this.evictLruCleanTabs();
    return { tab, evicted };
  }

  /** 目录树重命名文件或文件夹后同步更新已打开标签的路径 */
  renamePath(oldRelPath: string, newRelPath: string, isDir = false): boolean {
    let changed = false;
    for (const tab of this.tabs) {
      if (tab.relPath === oldRelPath) {
        const suffixLen = oldRelPath.length;
        if (tab.absPath.endsWith(oldRelPath)) {
          tab.absPath = tab.absPath.slice(0, tab.absPath.length - suffixLen) + newRelPath;
        }
        tab.relPath = newRelPath;
        if (this.activeRelPath === oldRelPath) {
          this.activeRelPath = newRelPath;
        }
        changed = true;
      } else if (isDir && tab.relPath.startsWith(`${oldRelPath}/`)) {
        const nextRel = `${newRelPath}${tab.relPath.slice(oldRelPath.length)}`;
        if (tab.absPath.endsWith(tab.relPath)) {
          tab.absPath = tab.absPath.slice(0, tab.absPath.length - tab.relPath.length) + nextRel;
        }
        if (this.activeRelPath === tab.relPath) {
          this.activeRelPath = nextRel;
        }
        tab.relPath = nextRel;
        changed = true;
      }
    }
    return changed;
  }

  /** 关闭单个标签页，若关闭的是当前激活页则返回推荐接替的下一个标签 */
  close(relPath: string): { closed: EditorTabState | null; nextActive: EditorTabState | null } {
    const idx = this.tabs.findIndex((t) => t.relPath === relPath);
    if (idx < 0) return { closed: null, nextActive: this.getActiveTab() };
    const [closed] = this.tabs.splice(idx, 1);
    if (this.activeRelPath === relPath) {
      const next = this.pickNextActive(idx);
      this.activeRelPath = next?.relPath ?? null;
      return { closed, nextActive: next };
    }
    return { closed, nextActive: this.getActiveTab() };
  }

  /** 关闭除指定路径外的其他标签页（可选保留脏标签防止误丢修改） */
  closeOthers(
    keepRelPath: string,
    options: { keepDirty?: boolean } = {},
  ): { closed: EditorTabState[]; skippedDirty: EditorTabState[]; nextActive: EditorTabState | null } {
    const keepDirty = options.keepDirty ?? false;
    const closed: EditorTabState[] = [];
    const skippedDirty: EditorTabState[] = [];
    const remaining: EditorTabState[] = [];

    for (const tab of this.tabs) {
      if (tab.relPath === keepRelPath) {
        remaining.push(tab);
      } else if (keepDirty && tab.dirty) {
        skippedDirty.push(tab);
        remaining.push(tab);
      } else {
        closed.push(tab);
      }
    }

    this.tabs = remaining;
    if (this.getTab(keepRelPath)) {
      this.activeRelPath = keepRelPath;
    } else if (!this.getActiveTab()) {
      const next = this.pickNextActive(0);
      this.activeRelPath = next?.relPath ?? null;
    }
    return { closed, skippedDirty, nextActive: this.getActiveTab() };
  }

  /** 一键关闭所有未修改（dirty === false）的标签页 */
  closeSaved(): { closed: EditorTabState[]; nextActive: EditorTabState | null } {
    const closed: EditorTabState[] = [];
    const remaining: EditorTabState[] = [];
    for (const tab of this.tabs) {
      if (tab.dirty) {
        remaining.push(tab);
      } else {
        closed.push(tab);
      }
    }
    this.tabs = remaining;
    if (!this.getActiveTab()) {
      const next = this.pickNextActive(0);
      this.activeRelPath = next?.relPath ?? null;
    }
    return { closed, nextActive: this.getActiveTab() };
  }

  /** 删除文件或目录时同步移除受影响的打开标签 */
  closeByPrefix(relPath: string, isDir: boolean): { closed: EditorTabState[]; nextActive: EditorTabState | null } {
    const closed: EditorTabState[] = [];
    const remaining: EditorTabState[] = [];
    for (const tab of this.tabs) {
      const match = tab.relPath === relPath || (isDir && tab.relPath.startsWith(`${relPath}/`));
      if (match) {
        closed.push(tab);
      } else {
        remaining.push(tab);
      }
    }
    this.tabs = remaining;
    if (!this.getActiveTab()) {
      const next = this.pickNextActive(0);
      this.activeRelPath = next?.relPath ?? null;
    }
    return { closed, nextActive: this.getActiveTab() };
  }

  /** 切换工作区根目录时清空全部标签状态 */
  clear(): void {
    this.tabs = [];
    this.activeRelPath = null;
  }
}
