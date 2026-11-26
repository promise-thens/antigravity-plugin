import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  FileReadResult,
  FileStatResult,
  FileWriteResult,
  SearchHit,
  SearchResults,
  TreeEntry,
} from '../shared/protocol.js';
import {
  joinMemberRelPath,
  type ResolvedGroupMember,
  splitGroupRelPath,
} from './workspace-resolver.js';

/** 默认过滤的常见噪音目录与系统元数据文件 */
export const DEFAULT_IGNORED_NAMES = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.next',
  '.nuxt',
  '.cache',
  '__pycache__',
  '.DS_Store',
  '.venv',
  'venv',
  'target',
  '.turbo',
  '.idea',
  'coverage',
]);

/** 单文件安全读取大小上限：2 MiB，避免超大文件卡死单页视图 */
export const MAX_FILE_BYTES = 2 * 1024 * 1024;

const SEARCH_MAX_HITS = 200;
const SEARCH_MAX_VISITED = 8000;
const SEARCH_MAX_DEPTH = 12;

/** 将路径统一转换为 POSIX `/` 风格，作为前后端通信的相对路径 */
function toPosixRel(relPath: string): string {
  if (!relPath || relPath === '.') return '';
  return relPath.split(path.sep).join('/');
}

/** 展开 `~/` 开头的路径并校验其为存在的目录，返回真实绝对路径 */
export async function resolveRootDir(rawRoot: string): Promise<string> {
  const trimmed = rawRoot.trim();
  if (!trimmed) {
    throw new Error('项目根目录不能为空');
  }
  const expanded = trimmed.startsWith('~/') || trimmed === '~'
    ? path.join(os.homedir(), trimmed.slice(1))
    : trimmed;
  const resolved = path.resolve(expanded);
  const stat = await fs.stat(resolved).catch(() => null);
  if (!stat || !stat.isDirectory()) {
    throw new Error(`目标路径不是有效目录：${resolved}`);
  }
  return fs.realpath(resolved);
}

/** 计算给定字节内容的 SHA-256 十六进制摘要 */
function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/** 检测前 8 KiB 是否包含 NUL 字节，粗略识别二进制文件 */
function looksLikeBinary(buf: Buffer): boolean {
  const checkLen = Math.min(buf.length, 8192);
  for (let i = 0; i < checkLen; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

/** 检查目标路径是否在根目录下（防 `..` 穿越与符号链接逃逸） */
function isInsideRoot(realRoot: string, targetPath: string): boolean {
  return targetPath === realRoot || targetPath.startsWith(realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep);
}

/**
 * 在指定项目根目录内安全解析相对路径。
 * 即使目标尚不存在（如新建文件），也会向上回溯到最近存在的祖先目录做 realpath 校验。
 */
export async function resolveSafePath(
  rootPath: string,
  relPath: string,
): Promise<{ realRoot: string; targetPath: string; relPath: string }> {
  const realRoot = await resolveRootDir(rootPath);
  const cleaned = relPath.trim().replace(/^\/+/, '');
  const candidate = cleaned ? path.resolve(realRoot, cleaned) : realRoot;

  if (!isInsideRoot(realRoot, candidate)) {
    throw new Error(`禁止访问项目根目录之外的路径：${relPath}`);
  }

  // 向上寻找最近存在的祖先目录做 realpath 校验，阻止符号链接逃逸
  let probe = candidate;
  const missingSegments: string[] = [];
  while (true) {
    try {
      const realProbe = await fs.realpath(probe);
      if (!isInsideRoot(realRoot, realProbe)) {
        throw new Error(`符号链接指向了项目根目录之外：${relPath}`);
      }
      const finalPath = missingSegments.length > 0
        ? path.join(realProbe, ...missingSegments.reverse())
        : realProbe;
      return {
        realRoot,
        targetPath: finalPath,
        relPath: toPosixRel(path.relative(realRoot, finalPath)),
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT') throw err;
      const parent = path.dirname(probe);
      if (parent === probe) {
        throw new Error(`无法解析路径：${relPath}`);
      }
      missingSegments.push(path.basename(probe));
      probe = parent;
    }
  }
}

/** 校验文件或文件夹仍在项目内，同时保留用户在目录树看到的链接路径。 */
async function resolveTreeEntry(rootPath: string, relPath: string) {
  const root = await resolveRootDir(rootPath);
  const selected = path.resolve(root, relPath);
  if (selected === root || path.isAbsolute(relPath) || !isInsideRoot(root, selected)) {
    throw new Error('请选择项目内的文件或文件夹');
  }
  const actual = await fs.realpath(selected);
  if (!isInsideRoot(root, actual)) throw new Error('链接指向了项目目录之外');
  const stat = await fs.stat(actual);
  if (!stat.isFile() && !stat.isDirectory()) throw new Error('请选择文件或文件夹');
  return { root, selected };
}

/** 在 Finder 的父窗口里选中右键点击的文件或文件夹。 */
export async function revealFile(rootPath: string, relPath: string): Promise<void> {
  if (process.platform !== 'darwin') throw new Error('此功能需要 macOS Finder');
  const { selected } = await resolveTreeEntry(rootPath, relPath);
  await promisify(execFile)('/usr/bin/open', ['-R', selected]);
}

/** 直接写入 macOS 剪贴板，嵌入式面板不需要浏览器剪贴板权限。 */
export async function copyEntryPath(rootPath: string, relPath: string, format: 'absolute' | 'relative'): Promise<void> {
  if (process.platform !== 'darwin') throw new Error('此功能需要 macOS 剪贴板');
  const { root, selected } = await resolveTreeEntry(rootPath, relPath);
  const value = format === 'absolute' ? selected : toPosixRel(path.relative(root, selected));
  await new Promise<void>((resolve, reject) => {
    const child = execFile('/usr/bin/pbcopy', { env: { ...process.env, LC_ALL: 'en_US.UTF-8' } },
      error => error ? reject(error) : resolve());
    // 以 UTF-8 原样传入标准输入，保留空格和中文，末尾不添加换行。
    child.stdin!.on('error', reject).end(value, 'utf8');
  });
}

/** 列出单个目录下的直属子节点（目录优先，按名称不区分大小写排序） */
export async function listDir(
  rootPath: string,
  relPath = '',
  showIgnored = false,
): Promise<TreeEntry[]> {
  const { realRoot, targetPath } = await resolveSafePath(rootPath, relPath);
  const targetStat = await fs.stat(targetPath);
  if (!targetStat.isDirectory()) {
    throw new Error(`目标不是目录：${relPath || '.'}`);
  }

  const dirents = await fs.readdir(targetPath, { withFileTypes: true });
  const entries: TreeEntry[] = [];

  for (const dirent of dirents) {
    if (!showIgnored && DEFAULT_IGNORED_NAMES.has(dirent.name)) {
      continue;
    }

    const fullPath = path.join(targetPath, dirent.name);
    let isDir = dirent.isDirectory();
    let size = 0;
    let mtimeMs = 0;

    try {
      // 对符号链接或普通文件获取实时 stat；遇到坏链接安全跳过
      const st = await fs.stat(fullPath);
      if (dirent.isSymbolicLink()) {
        // 确保目录符号链接不指向根目录外
        const linkReal = await fs.realpath(fullPath);
        if (!isInsideRoot(realRoot, linkReal)) continue;
      }
      isDir = st.isDirectory();
      size = isDir ? 0 : st.size;
      mtimeMs = st.mtimeMs;
    } catch {
      continue;
    }

    entries.push({
      name: dirent.name,
      relPath: toPosixRel(path.relative(realRoot, fullPath)),
      isDir,
      size,
      mtimeMs,
    });
  }

  entries.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  });

  return entries;
}

/** 在项目内按路径或文本内容做受限广度优先搜索，默认保留路径搜索行为。 */
export async function searchFiles(
  rootPath: string,
  query: string,
  showIgnored = false,
  mode: 'path' | 'content' = 'path',
): Promise<SearchResults> {
  const needle = query.trim().toLowerCase();
  if (!needle) return { hits: [], truncated: false };

  const realRoot = await resolveRootDir(rootPath);
  const hits: SearchHit[] = [];
  const queue: Array<{ dir: string; depth: number }> = [{ dir: realRoot, depth: 0 }];
  let visited = 0;
  let bytesScanned = 0;
  let truncated = false;
  // 每次查询限制扫描量，避免在大型项目里长期占用磁盘。
  const byteBudget = 64 * 1024 * 1024;
  const deadline = Date.now() + 5000;

  while (queue.length > 0 && hits.length < SEARCH_MAX_HITS && visited < SEARCH_MAX_VISITED) {
    const current = queue.shift()!;

    let dirents;
    try {
      dirents = await fs.readdir(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const dirent of dirents) {
      if (mode === 'content' && Date.now() >= deadline) return { hits, truncated: true };
      if (visited >= SEARCH_MAX_VISITED || hits.length >= SEARCH_MAX_HITS) break;
      if (!showIgnored && DEFAULT_IGNORED_NAMES.has(dirent.name)) continue;

      visited += 1;
      const fullPath = path.join(current.dir, dirent.name);
      let isDir = dirent.isDirectory();

      if (dirent.isSymbolicLink()) {
        // 全文搜索跳过链接，防止循环目录重复扫描和重复命中。
        if (mode === 'content') continue;
        try {
          const linkReal = await fs.realpath(fullPath);
          if (!isInsideRoot(realRoot, linkReal)) continue;
          const st = await fs.stat(fullPath);
          isDir = st.isDirectory();
        } catch {
          continue;
        }
      }

      const rel = toPosixRel(path.relative(realRoot, fullPath));
      if (mode === 'content' && dirent.isFile()) {
        try {
          const size = (await fs.stat(fullPath)).size;
          if (size > MAX_FILE_BYTES) continue;
          if (bytesScanned + size > byteBudget) return { hits, truncated: true };
          bytesScanned += size;
          const file = await readFileSafe(realRoot, rel);
          if (file.isBinary || file.tooLarge) continue;
          const lines = file.content.split(/\r\n|[\n\r]/);
          for (const [index, line] of lines.entries()) {
            const at = line.toLowerCase().indexOf(needle);
            if (at < 0) continue;
            const start = Math.max(0, at - 32);
            hits.push({ name: dirent.name, relPath: rel, isDir: false, line: index + 1,
              excerpt: (start ? '…' : '') + line.slice(start, start + 180) });
            if (hits.length >= SEARCH_MAX_HITS) break;
          }
        } catch {
          // 单个文件无权限或在搜索时被移走，不影响其他结果。
        }
      } else if (mode === 'path' && rel.toLowerCase().includes(needle)) {
        hits.push({ name: dirent.name, relPath: rel, isDir });
      }

      if (isDir && current.depth + 1 <= SEARCH_MAX_DEPTH) {
        queue.push({ dir: fullPath, depth: current.depth + 1 });
      } else if (isDir) {
        truncated = true;
      }
    }
  }

  // 文件名直接命中的排在前面，再按路径长度和字典序排序
  hits.sort((a, b) => {
    const aNameMatch = a.name.toLowerCase().includes(needle) ? 0 : 1;
    const bNameMatch = b.name.toLowerCase().includes(needle) ? 0 : 1;
    if (aNameMatch !== bNameMatch) return aNameMatch - bNameMatch;
    if (a.isDir !== b.isDir) return a.isDir ? 1 : -1;
    return a.relPath.localeCompare(b.relPath, undefined, { sensitivity: 'base' });
  });

  return { hits, truncated: truncated || visited >= SEARCH_MAX_VISITED || hits.length >= SEARCH_MAX_HITS };
}

/** 读取文件内容并计算 SHA-256 摘要，用于后续外部修改冲突检测 */
export async function readFileSafe(rootPath: string, relPath: string): Promise<FileReadResult> {
  const { targetPath, relPath: normRel } = await resolveSafePath(rootPath, relPath);
  const st = await fs.stat(targetPath);
  if (!st.isFile()) {
    throw new Error(`目标不是普通文件：${normRel}`);
  }

  if (st.size > MAX_FILE_BYTES) {
    return {
      relPath: normRel,
      absPath: targetPath,
      content: '',
      hash: '',
      mtimeMs: st.mtimeMs,
      size: st.size,
      isBinary: false,
      tooLarge: true,
    };
  }

  const buf = await fs.readFile(targetPath);
  const hash = sha256Hex(buf);
  const isBinary = looksLikeBinary(buf);

  return {
    relPath: normRel,
    absPath: targetPath,
    content: isBinary ? '' : buf.toString('utf8'),
    hash,
    mtimeMs: st.mtimeMs,
    size: st.size,
    isBinary,
    tooLarge: false,
  };
}

/** 轻量检查磁盘文件状态，供窗口重新获焦时检测 Agent 外部改动 */
export async function statFileSafe(rootPath: string, relPath: string): Promise<FileStatResult> {
  const { targetPath, relPath: normRel } = await resolveSafePath(rootPath, relPath);
  let st;
  try {
    st = await fs.stat(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { exists: false, relPath: normRel };
    }
    throw err;
  }

  if (!st.isFile()) {
    return { exists: false, relPath: normRel };
  }

  if (st.size > MAX_FILE_BYTES) {
    return { exists: true, relPath: normRel, mtimeMs: st.mtimeMs, size: st.size };
  }

  const buf = await fs.readFile(targetPath);
  return {
    exists: true,
    relPath: normRel,
    hash: sha256Hex(buf),
    mtimeMs: st.mtimeMs,
    size: st.size,
  };
}

/**
 * 写入文件内容；保存前默认比对 expectedHash 与磁盘当前内容哈希，
 * 若不一致则拒绝写入并返回磁盘最新内容，防止静默覆盖 Agent 的修改。
 */
export async function writeFileSafe(
  rootPath: string,
  relPath: string,
  content: string,
  expectedHash?: string,
  force = false,
): Promise<FileWriteResult> {
  const { targetPath, relPath: normRel } = await resolveSafePath(rootPath, relPath);
  const existingStat = await fs.stat(targetPath).catch(() => null);

  if (existingStat && !existingStat.isFile()) {
    throw new Error(`目标不是可写文件：${normRel}`);
  }

  if (existingStat && expectedHash && !force) {
    const diskBuf = await fs.readFile(targetPath);
    const diskHash = sha256Hex(diskBuf);
    if (diskHash !== expectedHash) {
      const diskBinary = looksLikeBinary(diskBuf);
      const diskTooLarge = diskBuf.length > MAX_FILE_BYTES;
      return {
        saved: false,
        conflict: true,
        relPath: normRel,
        diskHash,
        diskMtimeMs: existingStat.mtimeMs,
        diskContent: !diskBinary && !diskTooLarge ? diskBuf.toString('utf8') : undefined,
      };
    }
  }

  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  const nextBuf = Buffer.from(content, 'utf8');
  await fs.writeFile(targetPath, nextBuf);
  const afterStat = await fs.stat(targetPath);

  return {
    saved: true,
    conflict: false,
    relPath: normRel,
    hash: sha256Hex(nextBuf),
    mtimeMs: afterStat.mtimeMs,
    size: afterStat.size,
  };
}

/** 执行目录树变更：新建文件、新建文件夹、重命名或删除 */
export async function mutateFs(
  rootPath: string,
  action: 'create_file' | 'create_dir' | 'rename' | 'delete',
  targetRelPath: string,
  newRelPath?: string,
): Promise<{ ok: true; relPath: string }> {
  const target = await resolveSafePath(rootPath, targetRelPath);
  if (!target.relPath) {
    throw new Error('不能对项目根目录本身执行此操作');
  }

  if (action === 'create_file') {
    await fs.mkdir(path.dirname(target.targetPath), { recursive: true });
    // 使用 wx 独占创建标志，避免误覆盖已存在文件
    const handle = await fs.open(target.targetPath, 'wx');
    await handle.close();
    return { ok: true, relPath: target.relPath };
  }

  if (action === 'create_dir') {
    const exists = await fs.stat(target.targetPath).catch(() => null);
    if (exists) {
      throw new Error(`目标已存在：${target.relPath}`);
    }
    await fs.mkdir(target.targetPath, { recursive: true });
    return { ok: true, relPath: target.relPath };
  }

  if (action === 'rename') {
    if (!newRelPath?.trim()) {
      throw new Error('重命名缺少目标路径 newRelPath');
    }
    const dest = await resolveSafePath(rootPath, newRelPath);
    if (!dest.relPath) {
      throw new Error('目标路径不能是根目录');
    }
    if (dest.targetPath === target.targetPath) {
      return { ok: true, relPath: dest.relPath };
    }
    const destExists = await fs.stat(dest.targetPath).catch(() => null);
    if (destExists) {
      throw new Error(`目标名称已存在：${dest.relPath}`);
    }
    await fs.mkdir(path.dirname(dest.targetPath), { recursive: true });
    await fs.rename(target.targetPath, dest.targetPath);
    return { ok: true, relPath: dest.relPath };
  }

  // delete
  await fs.rm(target.targetPath, { recursive: true, force: false });
  return { ok: true, relPath: target.relPath };
}

// ============================================================================
// 组合项目（多文件夹）文件系统代理方法：
// 顶层按成员别名映射为虚拟根目录，内部读写与 CRUD 透传给对应真实成员目录。
// ============================================================================

/** 在组合项目中列出目录内容：空路径返回全部存在的成员别名目录，子路径路由到对应成员 */
export async function listDirForGroup(
  members: ResolvedGroupMember[],
  relPath = '',
  showIgnored = false,
): Promise<TreeEntry[]> {
  const cleaned = relPath.replace(/\\/g, '/').replace(/^\/+/, '').trim();
  if (!cleaned) {
    const topEntries: TreeEntry[] = [];
    for (const member of members) {
      if (!member.exists) continue;
      const st = await fs.stat(member.realPath).catch(() => null);
      topEntries.push({
        name: member.alias,
        relPath: member.alias,
        isDir: true,
        size: 0,
        mtimeMs: st?.mtimeMs ?? 0,
      });
    }
    return topEntries;
  }

  const { member, innerRelPath } = splitGroupRelPath(members, cleaned);
  const entries = await listDir(member.realPath, innerRelPath, showIgnored);
  return entries.map((entry) => ({
    ...entry,
    relPath: joinMemberRelPath(member.alias, entry.relPath),
  }));
}

/** 并发检索组合项目所有成员文件夹的路径或文本内容，并将命中路径加上 <alias>/ 前缀后统一排序 */
export async function searchFilesForGroup(
  members: ResolvedGroupMember[],
  query: string,
  showIgnored = false,
  mode: 'path' | 'content' = 'path',
): Promise<SearchResults> {
  const needle = query.trim().toLowerCase();
  if (!needle) return { hits: [], truncated: false };

  const existing = members.filter((m) => m.exists);
  const perMemberResults = await Promise.all(
    existing.map(async (member) => {
      const res = await searchFiles(member.realPath, query, showIgnored, mode).catch(() => ({
        hits: [] as SearchHit[],
        truncated: false,
      }));
      return { member, res };
    }),
  );

  const mergedHits: SearchHit[] = [];
  let truncated = false;
  for (const { member, res } of perMemberResults) {
    if (res.truncated) truncated = true;
    for (const hit of res.hits) {
      mergedHits.push({
        ...hit,
        relPath: joinMemberRelPath(member.alias, hit.relPath),
      });
    }
  }

  mergedHits.sort((a, b) => {
    const aNameMatch = a.name.toLowerCase().includes(needle) ? 0 : 1;
    const bNameMatch = b.name.toLowerCase().includes(needle) ? 0 : 1;
    if (aNameMatch !== bNameMatch) return aNameMatch - bNameMatch;
    if (a.isDir !== b.isDir) return a.isDir ? 1 : -1;
    return a.relPath.localeCompare(b.relPath, undefined, { sensitivity: 'base' });
  });

  if (mergedHits.length > SEARCH_MAX_HITS) {
    truncated = true;
  }
  return {
    hits: mergedHits.slice(0, SEARCH_MAX_HITS),
    truncated,
  };
}

/** 在组合项目中安全读取对应成员文件夹内的文件 */
export async function readFileForGroup(
  members: ResolvedGroupMember[],
  relPath: string,
): Promise<FileReadResult> {
  const { member, innerRelPath } = splitGroupRelPath(members, relPath);
  if (!innerRelPath) {
    throw new Error(`目标是组合项目成员文件夹而非文件：${member.alias}`);
  }
  const file = await readFileSafe(member.realPath, innerRelPath);
  return {
    ...file,
    relPath: joinMemberRelPath(member.alias, file.relPath),
  };
}

/** 在组合项目中轻量检查对应成员文件的状态 */
export async function statFileForGroup(
  members: ResolvedGroupMember[],
  relPath: string,
): Promise<FileStatResult> {
  const { member, innerRelPath } = splitGroupRelPath(members, relPath);
  if (!innerRelPath) {
    return { exists: false, relPath: member.alias };
  }
  const stat = await statFileSafe(member.realPath, innerRelPath);
  return {
    ...stat,
    relPath: joinMemberRelPath(member.alias, stat.relPath),
  };
}

/** 在组合项目中带哈希冲突检测地写入对应成员文件 */
export async function writeFileForGroup(
  members: ResolvedGroupMember[],
  relPath: string,
  content: string,
  expectedHash?: string,
  force = false,
): Promise<FileWriteResult> {
  const { member, innerRelPath } = splitGroupRelPath(members, relPath);
  if (!innerRelPath) {
    throw new Error(`不能把成员文件夹当成文件写入：${member.alias}`);
  }
  const res = await writeFileSafe(member.realPath, innerRelPath, content, expectedHash, force);
  return {
    ...res,
    relPath: joinMemberRelPath(member.alias, res.relPath),
  };
}

/** 在组合项目中执行文件/文件夹 CRUD，拦截直接删除/重命名顶层成员与跨成员移动 */
export async function mutateFsForGroup(
  members: ResolvedGroupMember[],
  action: 'create_file' | 'create_dir' | 'rename' | 'delete',
  targetRelPath: string,
  newRelPath?: string,
): Promise<{ ok: true; relPath: string }> {
  const { member, innerRelPath } = splitGroupRelPath(members, targetRelPath);
  if (!innerRelPath) {
    throw new Error('不能直接删除或重命名组合项目的顶层成员文件夹，请通过「项目管理 → 编辑组合」调整成员目录');
  }

  let innerNewPath: string | undefined;
  if (action === 'rename') {
    if (!newRelPath?.trim()) {
      throw new Error('重命名缺少目标路径 newRelPath');
    }
    const dest = splitGroupRelPath(members, newRelPath);
    if (dest.member.alias !== member.alias) {
      throw new Error('不支持跨不同成员文件夹移动，请在同一成员目录内重命名');
    }
    if (!dest.innerRelPath) {
      throw new Error('目标路径不能是顶层成员文件夹本身');
    }
    innerNewPath = dest.innerRelPath;
  }

  const res = await mutateFs(member.realPath, action, innerRelPath, innerNewPath);
  return {
    ok: true,
    relPath: joinMemberRelPath(member.alias, res.relPath),
  };
}

/** 在 macOS Finder 中定位组合项目中的成员文件夹或内部条目 */
export async function revealFileForGroup(
  members: ResolvedGroupMember[],
  relPath: string,
): Promise<void> {
  if (process.platform !== 'darwin') throw new Error('此功能需要 macOS Finder');
  const { member, innerRelPath } = splitGroupRelPath(members, relPath);
  if (!innerRelPath) {
    await promisify(execFile)('/usr/bin/open', ['-R', member.realPath]);
    return;
  }
  await revealFile(member.realPath, innerRelPath);
}

/** 在组合项目中复制相对路径（含 <alias>/ 前缀）或真实磁盘绝对路径到 macOS 剪贴板 */
export async function copyEntryPathForGroup(
  members: ResolvedGroupMember[],
  relPath: string,
  format: 'absolute' | 'relative',
): Promise<void> {
  if (process.platform !== 'darwin') throw new Error('此功能需要 macOS 剪贴板');
  const { member, innerRelPath } = splitGroupRelPath(members, relPath);
  if (!innerRelPath) {
    const value = format === 'absolute' ? member.realPath : member.alias;
    await new Promise<void>((resolve, reject) => {
      const child = execFile(
        '/usr/bin/pbcopy',
        { env: { ...process.env, LC_ALL: 'en_US.UTF-8' } },
        (error) => (error ? reject(error) : resolve()),
      );
      child.stdin!.on('error', reject).end(value, 'utf8');
    });
    return;
  }
  if (format === 'absolute') {
    await copyEntryPath(member.realPath, innerRelPath, 'absolute');
    return;
  }
  const safe = await resolveSafePath(member.realPath, innerRelPath);
  const value = joinMemberRelPath(member.alias, safe.relPath);
  await new Promise<void>((resolve, reject) => {
    const child = execFile(
      '/usr/bin/pbcopy',
      { env: { ...process.env, LC_ALL: 'en_US.UTF-8' } },
      (error) => (error ? reject(error) : resolve()),
    );
    child.stdin!.on('error', reject).end(value, 'utf8');
  });
}
