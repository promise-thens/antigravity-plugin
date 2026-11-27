import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  MdViewMode,
  PersistedState,
  WorkspaceGroup,
  WorkspaceGroupFolder,
} from '../shared/protocol.js';
import { withFileLock, writeJsonAtomic } from './shared-storage.js';
import {
  buildGroupRef,
  expandUserPath,
  extractGroupId,
  isGroupRef,
} from './workspace-resolver.js';

const MAX_RECENT_ROOTS = 15;

/** 宿主私有偏好与最近项目历史默认值 */
type HostStateFields = Pick<PersistedState, 'lastRoot' | 'recentRoots' | 'mdViewMode' | 'showIgnored'>;

const DEFAULT_HOST_STATE: HostStateFields = {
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
 * 持久化状态管理器（宿主私有偏好 + 跨宿主共享组合项目双层存储）：
 * 1. 宿主私有状态（`lastRoot`、`recentRoots`、`mdViewMode`、`showIgnored` 与 `active-workspace.json`）保存在各自宿主的 `${dataDir}/state.json`，避免不同客户端的工作区历史相互串台；
 * 2. 多文件夹组合项目保存在跨宿主共享目录 `${sharedDir}/groups.json`（带跨进程排他文件锁），确保 Antigravity / Codex / Claude 看到同一套组合项目；
 * 3. 屏蔽插件自身安装目录（excludedRoot），防止其误写入默认项目历史。
 */
export class StateStore {
  private readonly dataDir: string;
  private readonly sharedDir: string;
  private readonly statePath: string;
  private readonly groupsPath: string;
  private readonly activeWorkspacePath: string;
  private readonly excludedRoots: string[];
  private writeQueue: Promise<void> = Promise.resolve();
  private groupWriteQueue: Promise<void> = Promise.resolve();

  constructor(dataDir: string, excludedRoots: string[] = [], sharedDir: string = dataDir) {
    this.dataDir = dataDir;
    this.sharedDir = sharedDir;
    this.statePath = path.join(dataDir, 'state.json');
    this.groupsPath = path.join(sharedDir, 'groups.json');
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

  /** 清洗并过滤多文件夹组合项目列表，自动剔除插件自身目录与无效成员 */
  private sanitizeGroups(rawGroups: unknown): WorkspaceGroup[] {
    if (!Array.isArray(rawGroups)) return [];
    return rawGroups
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
      .filter((g) => g.folders.length > 0);
  }

  /** 当共享 groups.json 尚不存在时，兜底从宿主旧版 state.json 读取组合项目 */
  private async loadLegacyGroupsFromState(): Promise<WorkspaceGroup[]> {
    try {
      const raw = await fs.readFile(this.statePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedState>;
      return this.sanitizeGroups(parsed.workspaceGroups);
    } catch {
      return [];
    }
  }

  /** 读取跨宿主共享的组合项目；groups.json 存在时严格以它为准（包括空数组），仅文件不存在时回退旧 state.json */
  private async loadSharedGroups(): Promise<WorkspaceGroup[]> {
    try {
      const raw = await fs.readFile(this.groupsPath, 'utf8');
      const parsed = JSON.parse(raw) as { workspaceGroups?: unknown } | WorkspaceGroup[];
      const list = Array.isArray(parsed) ? parsed : parsed?.workspaceGroups;
      return this.sanitizeGroups(list);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT') {
        return this.loadLegacyGroupsFromState();
      }
      return [];
    }
  }

  /** 串行队列 + 跨进程文件锁保护的共享组合项目写事务包装 */
  private runLockedGroupWrite<T>(task: () => Promise<T>): Promise<T> {
    const run = this.groupWriteQueue.then(() =>
      withFileLock(`${this.groupsPath}.lock`, task, '组合项目数据文件锁等待超时，请稍后重试'),
    );
    this.groupWriteQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** 读取当前持久化状态（合并宿主私有偏好与共享组合项目），自动剔除插件目录与失效组合引用 */
  async load(): Promise<PersistedState> {
    const [workspaceGroups, stateRaw] = await Promise.all([
      this.loadSharedGroups(),
      fs.readFile(this.statePath, 'utf8').catch(() => ''),
    ]);

    let parsed: Partial<PersistedState> = {};
    if (stateRaw) {
      try {
        parsed = JSON.parse(stateRaw) as Partial<PersistedState>;
      } catch {
        parsed = {};
      }
    }

    const mdViewMode: MdViewMode =
      parsed.mdViewMode === 'edit' ||
      parsed.mdViewMode === 'split' ||
      parsed.mdViewMode === 'preview'
        ? parsed.mdViewMode
        : DEFAULT_HOST_STATE.mdViewMode;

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

  /** 使用串行写入队列 + 原子落盘保存宿主私有状态（绝不覆盖共享 groups.json） */
  private saveHostState(next: HostStateFields): Promise<void> {
    const task = this.writeQueue.then(async () => {
      // 兜底保护：若未经过迁移流程而 groups.json 尚未落盘，先将旧 state.json 里的组合项目同步过去防止丢失
      const groupsExists = await fs
        .access(this.groupsPath)
        .then(() => true)
        .catch(() => false);
      if (!groupsExists) {
        const legacyGroups = await this.loadLegacyGroupsFromState();
        if (legacyGroups.length > 0) {
          await this.runLockedGroupWrite(async () => {
            const stillMissing = await fs
              .access(this.groupsPath)
              .then(() => false)
              .catch(() => true);
            if (stillMissing) {
              await writeJsonAtomic(this.groupsPath, { workspaceGroups: legacyGroups });
            }
          });
        }
      }
      await fs.mkdir(this.dataDir, { recursive: true });
      await writeJsonAtomic(this.statePath, next);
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
    const nextRecent = [rootPath, ...filtered].slice(0, MAX_RECENT_ROOTS);
    await this.saveHostState({
      lastRoot: rootPath,
      recentRoots: nextRecent,
      mdViewMode: state.mdViewMode,
      showIgnored: state.showIgnored,
    });
    return {
      ...state,
      lastRoot: rootPath,
      recentRoots: nextRecent,
    };
  }

  /** 从常用历史中移除指定目录 */
  async removeRecent(rootPath: string): Promise<PersistedState> {
    const state = await this.load();
    const nextRecent = state.recentRoots.filter((item) => item !== rootPath);
    const nextLast = state.lastRoot === rootPath ? (nextRecent[0] ?? '') : state.lastRoot;
    await this.saveHostState({
      lastRoot: nextLast,
      recentRoots: nextRecent,
      mdViewMode: state.mdViewMode,
      showIgnored: state.showIgnored,
    });
    return {
      ...state,
      lastRoot: nextLast,
      recentRoots: nextRecent,
    };
  }

  /** 更新编辑器界面偏好（Markdown 模式 / 是否显示忽略目录） */
  async updatePrefs(patch: { mdViewMode?: MdViewMode; showIgnored?: boolean }): Promise<PersistedState> {
    const state = await this.load();
    const mdViewMode = patch.mdViewMode ?? state.mdViewMode;
    const showIgnored = patch.showIgnored ?? state.showIgnored;
    await this.saveHostState({
      lastRoot: state.lastRoot,
      recentRoots: state.recentRoots,
      mdViewMode,
      showIgnored,
    });
    return {
      ...state,
      mdViewMode,
      showIgnored,
    };
  }

  /** 列出所有已保存的多文件夹组合项目（读取跨宿主共享数据） */
  async listGroups(): Promise<WorkspaceGroup[]> {
    return this.loadSharedGroups();
  }

  /** 按 ID 获取单个组合项目 */
  async getGroup(id: string): Promise<WorkspaceGroup | null> {
    const cleanId = isGroupRef(id) ? extractGroupId(id) : id.trim();
    if (!cleanId) return null;
    const groups = await this.loadSharedGroups();
    return groups.find((g) => g.id === cleanId) ?? null;
  }

  /** 依次按 group:<id>、纯 ID、名称（不区分大小写）查找组合项目 */
  async findGroupByRefOrName(raw: string): Promise<WorkspaceGroup | null> {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const groups = await this.loadSharedGroups();
    if (isGroupRef(trimmed)) {
      const id = extractGroupId(trimmed);
      return groups.find((g) => g.id === id) ?? null;
    }
    const byId = groups.find((g) => g.id === trimmed);
    if (byId) return byId;
    const lower = trimmed.toLowerCase();
    return groups.find((g) => g.name.toLowerCase() === lower) ?? null;
  }

  /** 创建或更新组合项目：校验所有成员目录存在、去重分配别名后写入跨宿主共享 groups.json */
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

    return this.runLockedGroupWrite(async () => {
      const currentGroups = await this.loadSharedGroups();
      const now = new Date().toISOString();
      const targetId = input.id ? (isGroupRef(input.id) ? extractGroupId(input.id) : input.id.trim()) : '';
      const existing = targetId ? currentGroups.find((g) => g.id === targetId) : undefined;

      const saved: WorkspaceGroup = {
        id: existing?.id ?? (targetId || randomUUID().slice(0, 8)),
        name,
        folders: normalizedFolders,
        createdAt: existing?.createdAt || now,
        updatedAt: now,
      };

      const nextGroups = existing
        ? currentGroups.map((g) => (g.id === saved.id ? saved : g))
        : [saved, ...currentGroups];

      await writeJsonAtomic(this.groupsPath, { workspaceGroups: nextGroups });
      return saved;
    });
  }

  /** 删除指定组合项目，并清理当前宿主 recentRoots / lastRoot 中的虚拟引用（不删除成员磁盘索引） */
  async deleteGroup(id: string): Promise<{ deleted: boolean; state: PersistedState }> {
    const cleanId = isGroupRef(id) ? extractGroupId(id) : id.trim();
    const groupRef = buildGroupRef(cleanId);

    const deleted = await this.runLockedGroupWrite(async () => {
      const currentGroups = await this.loadSharedGroups();
      const nextGroups = currentGroups.filter((g) => g.id !== cleanId);
      const changed = nextGroups.length !== currentGroups.length;
      const groupsExists = await fs
        .access(this.groupsPath)
        .then(() => true)
        .catch(() => false);
      // 即使删光成空数组也落盘 groups.json，确保后续读取不会回退到旧版 state.json
      if (changed || !groupsExists) {
        await writeJsonAtomic(this.groupsPath, { workspaceGroups: nextGroups });
      }
      return changed;
    });

    const hostState = await this.load();
    const nextRecent = hostState.recentRoots.filter((r) => r !== groupRef);
    const nextLast = hostState.lastRoot === groupRef ? (nextRecent[0] ?? '') : hostState.lastRoot;
    if (nextRecent.length !== hostState.recentRoots.length || nextLast !== hostState.lastRoot) {
      await this.saveHostState({
        lastRoot: nextLast,
        recentRoots: nextRecent,
        mdViewMode: hostState.mdViewMode,
        showIgnored: hostState.showIgnored,
      });
    }
    return { deleted, state: await this.load() };
  }
}
