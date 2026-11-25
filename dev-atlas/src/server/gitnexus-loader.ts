import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** GitNexus 底层 `repo-manager` 模块导出的关键接口 */
export interface GitNexusRepoManager {
  canonicalizePath: (p: string) => string;
  getStoragePath: (repoPath: string) => string;
  getStoragePaths: (repoPath: string) => {
    storagePath: string;
    lbugPath: string;
    metaPath: string;
  };
  readRegistry: () => Promise<
    Array<{
      name: string;
      path: string;
      storagePath: string;
      indexedAt: string;
      lastCommit: string;
      remoteUrl?: string;
      stats?: {
        files?: number;
        nodes?: number;
        edges?: number;
        communities?: number;
        processes?: number;
        embeddings?: number;
      };
    }>
  >;
  unregisterRepo: (repoPath: string) => Promise<void>;
  loadMeta: (storagePath: string) => Promise<{ lastCommit?: string } | null>;
}

/** GitNexus `LocalBackend` 实例接口 */
export interface GitNexusBackend {
  init: () => Promise<boolean>;
  dispose: () => Promise<void>;
  disconnect: () => Promise<void>;
  listRepos: () => Promise<
    Array<{
      name: string;
      path: string;
      indexedAt: string;
      lastCommit: string;
      remoteUrl?: string;
      stats?: Record<string, number>;
      staleness?: { commitsBehind: number; hint?: string };
    }>
  >;
  callTool: (method: string, params?: Record<string, unknown>) => Promise<any>;
  executeCypher: (
    repoName: string,
    query: string,
    params?: Record<string, unknown>,
  ) => Promise<any>;
  queryProcesses: (repoName?: string, limit?: number) => Promise<{ processes: any[] }>;
  queryClusters: (repoName?: string, limit?: number) => Promise<{ clusters: any[] }>;
  queryProcessDetail: (name: string, repoName?: string) => Promise<any>;
}

/** 已解析并校验的 GitNexus 运行时模块集合 */
export interface LoadedGitNexus {
  rootDir: string;
  cliEntryPath: string;
  repoManager: GitNexusRepoManager;
  createBackend: () => GitNexusBackend;
}

let cachedPromise: Promise<LoadedGitNexus> | null = null;

/** 判断目录是否为完整可用的 gitnexus 包根目录 */
function isValidGitNexusRoot(dir: string): boolean {
  if (!dir) return false;
  const required = [
    path.join(dir, 'dist', 'mcp', 'local', 'local-backend.js'),
    path.join(dir, 'dist', 'storage', 'repo-manager.js'),
    path.join(dir, 'dist', 'cli', 'index.js'),
  ];
  return required.every((item) => fs.existsSync(item));
}

/**
 * 按优先级探测 gitnexus 安装目录：
 * 1. CODE_ATLAS_GITNEXUS_DIR 环境变量显式指定；
 * 2. 从当前模块目录向上查找本地 node_modules/gitnexus（插件内嵌优先）；
 * 3. 当前 Node 可执行文件旁边的全局 node_modules/gitnexus；
 * 4. 常见 nvm v22+ / Homebrew 全局目录兜底。
 */
export function resolveGitNexusRootDir(): string {
  const candidates: string[] = [];

  if (process.env.DEV_ATLAS_GITNEXUS_DIR?.trim()) {
    candidates.push(path.resolve(process.env.DEV_ATLAS_GITNEXUS_DIR.trim()));
  }
  if (process.env.CODE_ATLAS_GITNEXUS_DIR?.trim()) {
    candidates.push(path.resolve(process.env.CODE_ATLAS_GITNEXUS_DIR.trim()));
  }

  let cursor = __dirname;
  for (let i = 0; i < 6; i += 1) {
    candidates.push(path.join(cursor, 'node_modules', 'gitnexus'));
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }

  // 与当前 node 进程同前缀的全局模块目录
  candidates.push(path.resolve(path.dirname(process.execPath), '../lib/node_modules/gitnexus'));

  // 兜底查找 nvm 中安装的 Node >= 22 全局 gitnexus
  const nvmDir = path.join(os.homedir(), '.nvm', 'versions', 'node');
  try {
    const versions = fs.readdirSync(nvmDir).sort().reverse();
    for (const ver of versions) {
      candidates.push(path.join(nvmDir, ver, 'lib', 'node_modules', 'gitnexus'));
    }
  } catch {
    // 无 nvm 目录时跳过
  }

  candidates.push('/opt/homebrew/lib/node_modules/gitnexus');
  candidates.push('/usr/local/lib/node_modules/gitnexus');

  for (const dir of candidates) {
    try {
      const real = fs.realpathSync(dir);
      if (isValidGitNexusRoot(real)) {
        return real;
      }
    } catch {
      continue;
    }
  }

  throw new Error(
    '未找到可用的 gitnexus 引擎依赖，请在插件目录安装 gitnexus 或设置 CODE_ATLAS_GITNEXUS_DIR。',
  );
}

/**
 * 懒加载 GitNexus 底层引擎模块：
 * 通过动态 ESM import 加载，避免 esbuild 静态打包原生 C++ 模块（@ladybugdb/core / tree-sitter）。
 */
export async function loadGitNexus(): Promise<LoadedGitNexus> {
  if (cachedPromise) return cachedPromise;

  cachedPromise = (async () => {
    const rootDir = resolveGitNexusRootDir();
    const backendUrl = pathToFileURL(
      path.join(rootDir, 'dist', 'mcp', 'local', 'local-backend.js'),
    ).href;
    const repoManagerUrl = pathToFileURL(
      path.join(rootDir, 'dist', 'storage', 'repo-manager.js'),
    ).href;
    const cliEntryPath = path.join(rootDir, 'dist', 'cli', 'index.js');

    const [backendMod, repoManagerMod] = await Promise.all([
      import(backendUrl),
      import(repoManagerUrl),
    ]);

    const LocalBackendCtor = backendMod.LocalBackend as new () => GitNexusBackend;
    if (typeof LocalBackendCtor !== 'function') {
      throw new Error(`无效的 GitNexus LocalBackend 导出：${backendUrl}`);
    }

    return {
      rootDir,
      cliEntryPath,
      repoManager: repoManagerMod as GitNexusRepoManager,
      createBackend: () => new LocalBackendCtor(),
    };
  })();

  return cachedPromise;
}
