import fs from 'node:fs/promises';
import path from 'node:path';
import type { MdViewMode, PersistedState } from '../shared/protocol.js';

const MAX_RECENT_ROOTS = 15;

const DEFAULT_STATE: PersistedState = {
  lastRoot: '',
  recentRoots: [],
  mdViewMode: 'split',
  showIgnored: false,
};

/** 活跃工作区追踪文件内容（由 hooks.json -> track-workspace.sh 写入） */
export interface ActiveWorkspaceSnapshot {
  workspacePath: string;
  workspacePaths: string[];
  byConversation: Record<string, string>;
  knownWorkspaces: string[];
  updatedAt: number;
}

/**
 * 持久化状态管理器：将常用项目路径与编辑器偏好保存到 ${PLUGIN_DATA}/state.json。
 * 因为 MCP App 的 iframe 每次关闭都会清空浏览器存储，状态必须落在服务端磁盘上；
 * 同时屏蔽插件自身安装目录（excludedRoot），防止其误写入默认项目历史。
 */
export class StateStore {
  private readonly dataDir: string;
  private readonly statePath: string;
  private readonly activeWorkspacePath: string;
  private readonly excludedRoots: string[];
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(dataDir: string, excludedRoots: string[] = []) {
    this.dataDir = dataDir;
    this.statePath = path.join(dataDir, 'state.json');
    this.activeWorkspacePath = path.join(dataDir, 'active-workspace.json');
    this.excludedRoots = excludedRoots
      .filter(Boolean)
      .map((item) => path.resolve(item));
  }

  /** 判断某路径是否属于应排除的插件自身目录 */
  isExcludedRoot(candidate: string): boolean {
    if (!candidate) return false;
    const resolved = path.resolve(candidate);
    return this.excludedRoots.some(
      (excluded) => resolved === excluded || resolved.startsWith(`${excluded}${path.sep}`),
    );
  }

  /** 读取当前持久化状态；若文件不存在或损坏则返回默认值，并自动剔除插件目录 */
  async load(): Promise<PersistedState> {
    try {
      const raw = await fs.readFile(this.statePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedState>;
      const mdViewMode: MdViewMode =
        parsed.mdViewMode === 'edit' ||
        parsed.mdViewMode === 'split' ||
        parsed.mdViewMode === 'preview'
          ? parsed.mdViewMode
          : DEFAULT_STATE.mdViewMode;

      const recentRoots = Array.isArray(parsed.recentRoots)
        ? parsed.recentRoots.filter(
            (item): item is string =>
              typeof item === 'string' && item.length > 0 && !this.isExcludedRoot(item),
          )
        : [];

      const rawLast = typeof parsed.lastRoot === 'string' ? parsed.lastRoot : '';
      const lastRoot = rawLast && !this.isExcludedRoot(rawLast) ? rawLast : (recentRoots[0] ?? '');

      return {
        lastRoot,
        recentRoots: recentRoots.slice(0, MAX_RECENT_ROOTS),
        mdViewMode,
        showIgnored: Boolean(parsed.showIgnored),
      };
    } catch {
      return { ...DEFAULT_STATE, recentRoots: [] };
    }
  }

  /** 读取生命周期钩子写入的当前 Antigravity 活跃工作区快照 */
  async loadActiveWorkspace(): Promise<ActiveWorkspaceSnapshot | null> {
    try {
      const raw = await fs.readFile(this.activeWorkspacePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<ActiveWorkspaceSnapshot>;
      const workspacePaths = Array.isArray(parsed.workspacePaths)
        ? parsed.workspacePaths.filter(
            (item): item is string =>
              typeof item === 'string' && item.length > 0 && !this.isExcludedRoot(item),
          )
        : [];
      const byConversation: Record<string, string> = {};
      if (parsed.byConversation && typeof parsed.byConversation === 'object') {
        for (const [k, v] of Object.entries(parsed.byConversation)) {
          if (typeof v === 'string' && v.length > 0 && !this.isExcludedRoot(v)) {
            byConversation[k] = v;
          }
        }
      }

      const knownWorkspaces = Array.isArray(parsed.knownWorkspaces)
        ? parsed.knownWorkspaces.filter(
            (item): item is string =>
              typeof item === 'string' && item.length > 0 && !this.isExcludedRoot(item),
          )
        : [];

      const primary =
        typeof parsed.workspacePath === 'string' &&
        parsed.workspacePath.length > 0 &&
        !this.isExcludedRoot(parsed.workspacePath)
          ? parsed.workspacePath
          : (workspacePaths[0] ?? '');

      if (!primary && workspacePaths.length === 0 && knownWorkspaces.length === 0) return null;
      return {
        workspacePath: primary,
        workspacePaths: primary && !workspacePaths.includes(primary)
          ? [primary, ...workspacePaths]
          : workspacePaths,
        byConversation,
        knownWorkspaces,
        updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0,
      };
    } catch {
      return null;
    }
  }

  /** 使用串行写入队列 + 临时文件重命名原子落盘，防止并发调用把 JSON 写坏 */
  private save(next: PersistedState): Promise<void> {
    const task = this.writeQueue.then(async () => {
      await fs.mkdir(this.dataDir, { recursive: true });
      const tmpPath = `${this.statePath}.tmp.${process.pid}.${Date.now()}`;
      await fs.writeFile(tmpPath, JSON.stringify(next, null, 2), 'utf8');
      await fs.rename(tmpPath, this.statePath);
    });
    // 吞掉上一轮队列异常以免阻塞后续写入，但仍向当前调用方抛出错误
    this.writeQueue = task.catch(() => undefined);
    return task;
  }

  /** 记录最近打开的项目根目录：去重并置顶（拒绝把插件自身安装目录写入历史） */
  async recordRoot(rootPath: string): Promise<PersistedState> {
    const state = await this.load();
    if (this.isExcludedRoot(rootPath)) {
      return state;
    }
    const filtered = state.recentRoots.filter((item) => item !== rootPath);
    const next: PersistedState = {
      ...state,
      lastRoot: rootPath,
      recentRoots: [rootPath, ...filtered].slice(0, MAX_RECENT_ROOTS),
    };
    await this.save(next);
    return next;
  }

  /** 从常用历史中移除指定目录 */
  async removeRecent(rootPath: string): Promise<PersistedState> {
    const state = await this.load();
    const nextRecent = state.recentRoots.filter((item) => item !== rootPath);
    const nextLast = state.lastRoot === rootPath ? (nextRecent[0] ?? '') : state.lastRoot;
    const next: PersistedState = {
      ...state,
      lastRoot: nextLast,
      recentRoots: nextRecent,
    };
    await this.save(next);
    return next;
  }

  /** 更新编辑器界面偏好（Markdown 模式 / 是否显示忽略目录） */
  async updatePrefs(patch: { mdViewMode?: MdViewMode; showIgnored?: boolean }): Promise<PersistedState> {
    const state = await this.load();
    const next: PersistedState = {
      ...state,
      mdViewMode: patch.mdViewMode ?? state.mdViewMode,
      showIgnored: patch.showIgnored ?? state.showIgnored,
    };
    await this.save(next);
    return next;
  }
}
