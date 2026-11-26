import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  MdViewMode,
  PersistedState,
  WorkspaceGroup,
  WorkspaceGroupFolder,
} from '../shared/protocol.js';
import {
  buildGroupRef,
  expandUserPath,
  extractGroupId,
  isGroupRef,
} from './workspace-resolver.js';

const MAX_RECENT_ROOTS = 15;

const DEFAULT_STATE: PersistedState = {
  lastRoot: '',
  recentRoots: [],
  workspaceGroups: [],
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

  /** 判断某路径是否属于应排除的插件自身目录（组合虚拟标识 group:* 放行） */
  isExcludedRoot(candidate: string): boolean {
    if (!candidate || isGroupRef(candidate)) return false;
    const resolved = path.resolve(candidate);
    return this.excludedRoots.some(
      (excluded) => resolved === excluded || resolved.startsWith(`${excluded}${path.sep}`),
    );
  }

  /** 读取当前持久化状态；若文件不存在或损坏则返回默认值，并自动剔除插件目录与无效组合项 */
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

      const workspaceGroups: WorkspaceGroup[] = Array.isArray(parsed.workspaceGroups)
        ? parsed.workspaceGroups
            .filter(
              (g): g is WorkspaceGroup =>
                Boolean(g) &&
                typeof g.id === 'string' &&
                g.id.trim().length > 0 &&
                typeof g.name === 'string' &&
                g.name.trim().length > 0 &&
                Array.isArray(g.folders) &&
                g.folders.length > 0,
            )
            .map((g) => ({
              id: g.id.trim(),
              name: g.name.trim(),
              folders: g.folders.filter(
                (f): f is WorkspaceGroupFolder =>
                  Boolean(f) &&
                  typeof f.path === 'string' &&
                  f.path.trim().length > 0 &&
                  typeof f.alias === 'string' &&
                  f.alias.trim().length > 0 &&
                  !this.isExcludedRoot(f.path),
              ),
              createdAt: typeof g.createdAt === 'string' ? g.createdAt : '',
              updatedAt: typeof g.updatedAt === 'string' ? g.updatedAt : '',
            }))
            .filter((g) => g.folders.length > 0)
        : [];

      const validGroupRefs = new Set(workspaceGroups.map((g) => buildGroupRef(g.id)));
      const isValidRootEntry = (item: unknown): item is string =>
        typeof item === 'string' &&
        item.length > 0 &&
        !this.isExcludedRoot(item) &&
        (!isGroupRef(item) || validGroupRefs.has(item));

      const recentRoots = Array.isArray(parsed.recentRoots)
        ? parsed.recentRoots.filter(isValidRootEntry)
        : [];

      const rawLast = typeof parsed.lastRoot === 'string' ? parsed.lastRoot : '';
      const lastRoot = isValidRootEntry(rawLast) ? rawLast : (recentRoots[0] ?? '');

      return {
        lastRoot,
        recentRoots: recentRoots.slice(0, MAX_RECENT_ROOTS),
        workspaceGroups,
        mdViewMode,
        showIgnored: Boolean(parsed.showIgnored),
      };
    } catch {
      return { ...DEFAULT_STATE, recentRoots: [], workspaceGroups: [] };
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

  /** 列出所有已保存的多文件夹组合项目 */
  async listGroups(): Promise<WorkspaceGroup[]> {
    const state = await this.load();
    return state.workspaceGroups;
  }

  /** 按 ID 获取单个组合项目 */
  async getGroup(id: string): Promise<WorkspaceGroup | null> {
    const cleanId = isGroupRef(id) ? extractGroupId(id) : id.trim();
    if (!cleanId) return null;
    const state = await this.load();
    return state.workspaceGroups.find((g) => g.id === cleanId) ?? null;
  }

  /** 依次按 group:<id>、纯 ID、名称（不区分大小写）查找组合项目 */
  async findGroupByRefOrName(raw: string): Promise<WorkspaceGroup | null> {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const state = await this.load();
    if (isGroupRef(trimmed)) {
      const id = extractGroupId(trimmed);
      return state.workspaceGroups.find((g) => g.id === id) ?? null;
    }
    const byId = state.workspaceGroups.find((g) => g.id === trimmed);
    if (byId) return byId;
    const lower = trimmed.toLowerCase();
    return state.workspaceGroups.find((g) => g.name.toLowerCase() === lower) ?? null;
  }

  /** 创建或更新组合项目：校验所有成员目录存在、去重并自动分配唯一安全别名 */
  async saveGroup(input: {
    id?: string;
    name: string;
    folders: Array<{ path: string; alias?: string }>;
  }): Promise<WorkspaceGroup> {
    const name = input.name.trim();
    if (!name) {
      throw new Error('组合项目名称不能为空');
    }
    if (!Array.isArray(input.folders) || input.folders.length === 0) {
      throw new Error('请至少选择一个成员文件夹');
    }

    const usedAliases = new Set<string>();
    const seenPaths = new Set<string>();
    const normalizedFolders: WorkspaceGroupFolder[] = [];

    for (const item of input.folders) {
      const expanded = expandUserPath(item.path || '');
      if (!expanded) continue;
      const st = await fs.stat(expanded).catch(() => null);
      if (!st || !st.isDirectory()) {
        throw new Error(`成员文件夹不存在或不是目录：${item.path}`);
      }
      const real = await fs.realpath(expanded);
      if (this.isExcludedRoot(real)) {
        throw new Error(`不能把 Dev Atlas 插件自身目录加入组合：${real}`);
      }
      if (seenPaths.has(real)) continue;
      seenPaths.add(real);

      // 清洗别名：剔除路径分隔符并拦截 . / ..，重名时追加 -2 / -3
      let baseAlias = (item.alias || '')
        .trim()
        .replace(/[\\/]+/g, '-')
        .replace(/^\.+$/, '');
      if (!baseAlias) {
        baseAlias = path.basename(real) || 'folder';
      }
      let finalAlias = baseAlias;
      let suffix = 2;
      while (usedAliases.has(finalAlias)) {
        finalAlias = `${baseAlias}-${suffix}`;
        suffix += 1;
      }
      usedAliases.add(finalAlias);
      normalizedFolders.push({ path: real, alias: finalAlias });
    }

    if (normalizedFolders.length === 0) {
      throw new Error('没有有效的成员文件夹可用于保存组合');
    }

    const state = await this.load();
    const now = new Date().toISOString();
    const targetId = input.id ? (isGroupRef(input.id) ? extractGroupId(input.id) : input.id.trim()) : '';
    const existing = targetId ? state.workspaceGroups.find((g) => g.id === targetId) : undefined;

    const saved: WorkspaceGroup = {
      id: existing?.id ?? (targetId || randomUUID().slice(0, 8)),
      name,
      folders: normalizedFolders,
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };

    const nextGroups = existing
      ? state.workspaceGroups.map((g) => (g.id === saved.id ? saved : g))
      : [saved, ...state.workspaceGroups];

    await this.save({
      ...state,
      workspaceGroups: nextGroups,
    });
    return saved;
  }

  /** 删除指定组合项目，并清理 recentRoots / lastRoot 中的虚拟引用（不删除成员磁盘索引） */
  async deleteGroup(id: string): Promise<{ deleted: boolean; state: PersistedState }> {
    const cleanId = isGroupRef(id) ? extractGroupId(id) : id.trim();
    const groupRef = buildGroupRef(cleanId);
    const state = await this.load();
    const nextGroups = state.workspaceGroups.filter((g) => g.id !== cleanId);
    const deleted = nextGroups.length !== state.workspaceGroups.length;
    const nextRecent = state.recentRoots.filter((r) => r !== groupRef);
    const nextLast = state.lastRoot === groupRef ? (nextRecent[0] ?? '') : state.lastRoot;
    const nextState: PersistedState = {
      ...state,
      lastRoot: nextLast,
      recentRoots: nextRecent,
      workspaceGroups: nextGroups,
    };
    if (deleted || nextRecent.length !== state.recentRoots.length || nextLast !== state.lastRoot) {
      await this.save(nextState);
    }
    return { deleted, state: nextState };
  }
}
