import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  BusinessFlow,
  ProjectBusinessOverview,
  WorkspaceGroup,
  WorkspaceGroupFolder,
} from '../shared/protocol.js';

/** 跨宿主共享数据根目录（不绑定任何客户端，Antigravity / Codex / Claude 等共同读写） */
export const DEFAULT_SHARED_DIR = path.join(os.homedir(), '.dev-atlas');

/** 跨进程文件锁超时参数：超过 30 秒视为遗留僵死锁可清理，单次最多等待 15 秒 */
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_TIMEOUT_MS = 15_000;

/** 单个仓库在磁盘上的业务路线文档结构 */
interface StoredRepoFlowsDoc {
  repoPath: string;
  repoName?: string;
  updatedAt?: string;
  overview?: ProjectBusinessOverview;
  flows?: BusinessFlow[];
}

/** 历史目录迁移登记表结构，避免已删除的业务数据在下次启动时重复从旧目录恢复 */
interface MigrationManifest {
  migratedDirs: Record<string, string>;
}

/**
 * 解析跨宿主共享目录路径：
 * 1. 优先读取 CLI 参数 `--shared-dir=...` / `--shared-dir <dir>`；
 * 2. 其次读取环境变量 `DEV_ATLAS_SHARED_DIR`；
 * 3. 默认回落到用户主目录下的 `~/.dev-atlas`（`isCustom = false`）。
 */
export function resolveSharedDir(argv: string[]): { sharedDir: string; isCustom: boolean } {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--shared-dir=')) {
      const value = arg.slice('--shared-dir='.length).trim();
      if (value) return { sharedDir: path.resolve(value), isCustom: true };
    } else if (arg === '--shared-dir' && argv[i + 1]) {
      const value = argv[i + 1].trim();
      if (value) return { sharedDir: path.resolve(value), isCustom: true };
    }
  }
  const envDir = process.env.DEV_ATLAS_SHARED_DIR?.trim();
  if (envDir) {
    return { sharedDir: path.resolve(envDir), isCustom: true };
  }
  return { sharedDir: DEFAULT_SHARED_DIR, isCustom: false };
}

/**
 * 基于 `wx` 排他锁文件的跨进程写锁：
 * 防止 Antigravity、Codex、Claude 或并发子代理同时写同一份共享 JSON 文件导致覆盖丢失。
 */
export async function withFileLock<T>(
  lockPath: string,
  task: () => Promise<T>,
  timeoutMsg = '数据文件锁等待超时，请稍后重试',
): Promise<T> {
  await fs.mkdir(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + LOCK_WAIT_TIMEOUT_MS;

  while (true) {
    let handle: fs.FileHandle | null = null;
    try {
      handle = await fs.open(lockPath, 'wx');
      await handle.writeFile(JSON.stringify({ pid: process.pid, createdAt: Date.now() }), 'utf8');
      await handle.close();
      handle = null;
    } catch (err) {
      if (handle) await handle.close().catch(() => undefined);
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== 'EEXIST') throw err;

      // 检查是否为遗留僵死锁（超过 LOCK_STALE_MS），若是则清理后立即重试
      const st = await fs.stat(lockPath).catch(() => null);
      if (!st) continue;
      if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
        await fs.unlink(lockPath).catch(() => undefined);
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(timeoutMsg);
      }
      await new Promise((resolve) =>
        setTimeout(resolve, 25 + Math.floor(Math.random() * 50)),
      );
      continue;
    }

    try {
      return await task();
    } finally {
      await fs.unlink(lockPath).catch(() => undefined);
    }
  }
}

/** 原子写入 JSON 文件：先写同目录随机临时文件再 rename 覆盖，避免半截文件损坏 */
export async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}`;
  await fs.writeFile(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  await fs.rename(tmpPath, filePath);
}

/** 比较两个 ISO 时间字符串，返回是否应当用候选值替换已有值（候选时间更新时为 true） */
function isIncomingNewer(incomingTime?: string, existingTime?: string): boolean {
  const inMs = incomingTime ? Date.parse(incomingTime) : Number.NaN;
  const exMs = existingTime ? Date.parse(existingTime) : Number.NaN;
  if (!Number.isNaN(inMs) && !Number.isNaN(exMs)) {
    return inMs > exMs;
  }
  if (!Number.isNaN(inMs) && Number.isNaN(exMs)) return true;
  if (Number.isNaN(inMs) && !Number.isNaN(exMs)) return false;
  return (incomingTime || '').localeCompare(existingTime || '') > 0;
}

/** 选取两个时间戳中较新的一个 */
function pickNewerTimestamp(a?: string, b?: string): string {
  if (!a) return b || '';
  if (!b) return a;
  return isIncomingNewer(b, a) ? b : a;
}

/** 判断两个路径是否为同一磁盘位置（兼容软链接） */
async function resolveComparablePath(dir: string): Promise<string> {
  const abs = path.resolve(dir);
  return fs.realpath(abs).catch(() => abs);
}

/** 快速检查旧数据目录中是否存在可迁移的 flows 目录或 state.json */
async function hasLegacyPayload(dir: string): Promise<boolean> {
  const [hasFlows, hasState] = await Promise.all([
    fs
      .stat(path.join(dir, 'flows'))
      .then((s) => s.isDirectory())
      .catch(() => false),
    fs
      .stat(path.join(dir, 'state.json'))
      .then((s) => s.isFile())
      .catch(() => false),
  ]);
  return hasFlows || hasState;
}

/** 读取已迁移旧目录清单；文件缺失或损坏时返回空映射 */
async function readMigrationManifest(manifestPath: string): Promise<MigrationManifest> {
  try {
    const raw = await fs.readFile(manifestPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<MigrationManifest>;
    if (parsed.migratedDirs && typeof parsed.migratedDirs === 'object') {
      const migratedDirs: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed.migratedDirs)) {
        if (typeof v === 'string') migratedDirs[k] = v;
      }
      return { migratedDirs };
    }
  } catch {
    // 忽略不存在或损坏的迁移登记文件，视作尚未迁移
  }
  return { migratedDirs: {} };
}

/** 合并两份同仓库的业务路线文档，保留较新的概览与全部业务路线（同 ID 取更新版） */
function mergeRepoFlowsDocs(
  existing: StoredRepoFlowsDoc,
  incoming: StoredRepoFlowsDoc,
): StoredRepoFlowsDoc {
  let overview = existing.overview;
  if (incoming.overview && typeof incoming.overview.summary === 'string') {
    if (!overview || isIncomingNewer(incoming.overview.updatedAt, overview.updatedAt)) {
      overview = incoming.overview;
    }
  }

  const flowMap = new Map<string, BusinessFlow>();
  for (const flow of Array.isArray(existing.flows) ? existing.flows : []) {
    if (flow && typeof flow.id === 'string' && flow.id) {
      flowMap.set(flow.id, flow);
    }
  }
  for (const flow of Array.isArray(incoming.flows) ? incoming.flows : []) {
    if (!flow || typeof flow.id !== 'string' || !flow.id) continue;
    const prev = flowMap.get(flow.id);
    if (!prev) {
      flowMap.set(flow.id, flow);
      continue;
    }
    const incomingNewer = isIncomingNewer(flow.updatedAt, prev.updatedAt);
    const sameTimeButMoreDetailed =
      (flow.updatedAt || '') === (prev.updatedAt || '') &&
      (flow.steps?.length || 0) > (prev.steps?.length || 0);
    if (incomingNewer || sameTimeButMoreDetailed) {
      flowMap.set(flow.id, flow);
    }
  }

  return {
    repoPath: existing.repoPath || incoming.repoPath,
    repoName: existing.repoName || incoming.repoName || path.basename(existing.repoPath || incoming.repoPath),
    updatedAt: pickNewerTimestamp(existing.updatedAt, incoming.updatedAt),
    ...(overview ? { overview } : {}),
    flows: Array.from(flowMap.values()),
  };
}

/** 从单个旧数据目录无损合并业务路线文件到共享 `flows/` 目录 */
async function migrateLegacyFlowsFromDir(sharedDir: string, legacyDir: string): Promise<void> {
  const srcFlowsDir = path.join(legacyDir, 'flows');
  const entries = await fs.readdir(srcFlowsDir, { withFileTypes: true }).catch(() => null);
  if (!entries) return;

  const targetFlowsDir = path.join(sharedDir, 'flows');
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const file = entry.name;
    if (!file.endsWith('.json') || file.endsWith('.lock') || file.includes('.tmp.')) continue;

    let incoming: StoredRepoFlowsDoc;
    try {
      const raw = await fs.readFile(path.join(srcFlowsDir, file), 'utf8');
      const parsed = JSON.parse(raw) as Partial<StoredRepoFlowsDoc>;
      if (typeof parsed.repoPath !== 'string' || !parsed.repoPath.trim()) continue;
      const hasFlows = Array.isArray(parsed.flows) && parsed.flows.length > 0;
      const hasOverview = Boolean(parsed.overview && typeof parsed.overview.summary === 'string');
      if (!hasFlows && !hasOverview) continue;
      incoming = {
        repoPath: parsed.repoPath,
        repoName: typeof parsed.repoName === 'string' ? parsed.repoName : path.basename(parsed.repoPath),
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
        ...(hasOverview ? { overview: parsed.overview } : {}),
        flows: Array.isArray(parsed.flows) ? parsed.flows : [],
      };
    } catch {
      continue;
    }

    const targetFile = path.join(targetFlowsDir, file);
    await withFileLock(
      `${targetFile}.lock`,
      async () => {
        try {
          const existingRaw = await fs.readFile(targetFile, 'utf8');
          const existing = JSON.parse(existingRaw) as StoredRepoFlowsDoc;
          const merged = mergeRepoFlowsDocs(existing, incoming);
          await writeJsonAtomic(targetFile, merged);
        } catch {
          await writeJsonAtomic(targetFile, incoming);
        }
      },
      '迁移业务路线数据文件锁等待超时，请稍后重试',
    );
  }
}

/** 校验并过滤旧 state.json 中的多文件夹组合项目条目 */
function extractValidGroups(rawGroups: unknown): WorkspaceGroup[] {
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
          f.alias.trim().length > 0,
      ),
      createdAt: typeof g.createdAt === 'string' ? g.createdAt : '',
      updatedAt: typeof g.updatedAt === 'string' ? g.updatedAt : '',
    }))
    .filter((g) => g.folders.length > 0);
}

/** 从旧目录的 `state.json` 提取并合并多文件夹组合项目到共享 `groups.json` */
async function migrateLegacyGroupsFromDir(sharedDir: string, legacyDir: string): Promise<void> {
  const legacyStatePath = path.join(legacyDir, 'state.json');
  let incomingGroups: WorkspaceGroup[] = [];
  try {
    const raw = await fs.readFile(legacyStatePath, 'utf8');
    const parsed = JSON.parse(raw) as { workspaceGroups?: unknown };
    incomingGroups = extractValidGroups(parsed.workspaceGroups);
  } catch {
    return;
  }
  if (incomingGroups.length === 0) return;

  const targetGroupsPath = path.join(sharedDir, 'groups.json');
  await withFileLock(
    `${targetGroupsPath}.lock`,
    async () => {
      let existingGroups: WorkspaceGroup[] = [];
      try {
        const raw = await fs.readFile(targetGroupsPath, 'utf8');
        const parsed = JSON.parse(raw) as { workspaceGroups?: unknown } | WorkspaceGroup[];
        existingGroups = extractValidGroups(
          Array.isArray(parsed) ? parsed : parsed?.workspaceGroups,
        );
      } catch {
        existingGroups = [];
      }

      const groupMap = new Map<string, WorkspaceGroup>();
      for (const grp of existingGroups) {
        groupMap.set(grp.id, grp);
      }
      for (const grp of incomingGroups) {
        const prev = groupMap.get(grp.id);
        if (!prev || isIncomingNewer(grp.updatedAt, prev.updatedAt)) {
          groupMap.set(grp.id, grp);
        }
      }
      await writeJsonAtomic(targetGroupsPath, {
        workspaceGroups: Array.from(groupMap.values()),
      });
    },
    '迁移组合项目数据文件锁等待超时，请稍后重试',
  );
}

/**
 * 一次性无损迁移旧宿主数据目录中的业务路线与组合项目到跨宿主共享目录 `sharedDir`：
 * - 仅执行“只读旧目录 + 合并写入共享目录”，绝不删除或改写原宿主旧文件；
 * - 迁移完成后写入 `.migrated-sources.json` 清单，防止后续被用户删除的数据在重启时重复恢复。
 */
export async function migrateLegacySharedData(
  sharedDir: string,
  legacyDirs: string[],
): Promise<void> {
  const resolvedShared = path.resolve(sharedDir);
  const comparableShared = await resolveComparablePath(resolvedShared);

  // 去重并剔除指向共享目录自身的候选路径，仅保留磁盘上实际存在旧数据的目录
  const uniqueCandidates: string[] = [];
  const seenComparable = new Set<string>([comparableShared]);
  for (const rawDir of legacyDirs) {
    if (!rawDir || !rawDir.trim()) continue;
    const absDir = path.resolve(rawDir);
    const compDir = await resolveComparablePath(absDir);
    if (seenComparable.has(compDir)) continue;
    seenComparable.add(compDir);
    if (await hasLegacyPayload(absDir)) {
      uniqueCandidates.push(absDir);
    }
  }
  if (uniqueCandidates.length === 0) return;

  const manifestPath = path.join(resolvedShared, '.migrated-sources.json');
  const initialManifest = await readMigrationManifest(manifestPath);
  const pendingBeforeLock = uniqueCandidates.filter((dir) => !initialManifest.migratedDirs[dir]);
  if (pendingBeforeLock.length === 0) return;

  await withFileLock(
    path.join(resolvedShared, '.migrate.lock'),
    async () => {
      const manifest = await readMigrationManifest(manifestPath);
      const pending = uniqueCandidates.filter((dir) => !manifest.migratedDirs[dir]);
      if (pending.length === 0) return;

      for (const legacyDir of pending) {
        await migrateLegacyFlowsFromDir(resolvedShared, legacyDir);
        await migrateLegacyGroupsFromDir(resolvedShared, legacyDir);
        manifest.migratedDirs[legacyDir] = new Date().toISOString();
      }
      await writeJsonAtomic(manifestPath, manifest);
    },
    '迁移共享数据锁等待超时，请稍后重试',
  );
}
