import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const execFileAsync = promisify(execFile);
import type {
  FileReadResult,
  FileStatResult,
  FileWriteResult,
  SaveExportedAssetResult,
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
/** 导出 SVG / PNG 文件大小上限：20 MiB */
export const MAX_EXPORT_BYTES = 20 * 1024 * 1024;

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

/**
 * 按当前操作系统在系统文件管理器中定位并显示目标文件或目录：
 * - darwin：调用 Finder `-R` 高亮选中目标
 * - win32：调用 `explorer.exe /select,<absPath>` 打开资源管理器并选中目标
 * - linux：调用 `xdg-open` 打开目标所在父目录
 */
async function revealAbsPath(absPath: string): Promise<void> {
  if (process.platform === 'darwin') {
    await execFileAsync('/usr/bin/open', ['-R', absPath]);
    return;
  }

  if (process.platform === 'win32') {
    try {
      await execFileAsync('explorer.exe', [`/select,${absPath}`]);
    } catch (err) {
      // Windows explorer.exe 拉起现有外壳窗口后也常返回退出码 1，仅其余异常时抛出错误
      const code = (err as { code?: unknown })?.code;
      if (code !== 1) throw err;
    }
    return;
  }

  if (process.platform === 'linux') {
    const parentDir = path.dirname(absPath);
    try {
      await execFileAsync('xdg-open', [parentDir], { timeout: 10_000 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        throw new Error('未找到 xdg-open，请先安装 xdg-utils 后再在文件管理器中定位');
      }
      throw err;
    }
    return;
  }

  throw new Error(`当前系统平台（${process.platform}）暂不支持在文件管理器中定位文件`);
}

/**
 * 向外部命令的 stdin 写入文本或二进制载荷，并在命令退出时返回结果：
 * 针对 Linux 剪贴板守护进程（如 xclip / wl-copy），退出码为 0 时直接按 exit 事件完成以避免管道阻塞。
 */
function writeStdinToCommand(
  command: string,
  args: string[],
  input: string | Buffer,
  options?: { env?: NodeJS.ProcessEnv; ignoreStdout?: boolean },
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env: options?.env ?? process.env,
      stdio: ['pipe', options?.ignoreStdout ? 'ignore' : 'pipe', 'pipe'],
    });

    let stderr = '';
    let settled = false;
    const done = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve();
    };

    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      done(new Error(`执行剪贴板命令超时：${command}`));
    }, 5000);

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', (err) => done(err));
    // Linux 剪贴板工具常 fork 后台进程维持选区，主进程退出码为 0 即表示写入成功
    child.on('exit', (code) => {
      if (options?.ignoreStdout && code === 0) {
        done();
      }
    });
    child.on('close', (code) => {
      if (code === 0) {
        done();
      } else {
        const detail = stderr.trim();
        done(new Error(detail ? `${command} 退出码 ${code}：${detail}` : `${command} 退出码 ${code}`));
      }
    });

    if (!child.stdin) {
      done(new Error(`无法打开命令标准输入：${command}`));
      return;
    }
    child.stdin.on('error', (err) => {
      // 忽略目标进程提前退出引发的 EPIPE，保留真实 error/close 退出信息
      if ((err as NodeJS.ErrnoException)?.code !== 'EPIPE') {
        done(err);
      }
    });
    if (typeof input === 'string') {
      child.stdin.end(input, 'utf8');
    } else {
      child.stdin.end(input);
    }
  });
}

/**
 * 跨平台写入系统剪贴板（嵌入式 Webview 受限，由服务端直接调用本机剪贴板命令）：
 * - darwin：`/usr/bin/pbcopy`（UTF-8）
 * - win32：优先 PowerShell `Set-Clipboard`（经环境变量传递以避免中文/空格转义问题），失败回退 UTF-16LE `clip`
 * - linux：按序探测 `wl-copy`、`xclip -selection clipboard`、`xsel --clipboard --input`
 */
async function writeClipboardText(value: string): Promise<void> {
  if (process.platform === 'darwin') {
    await writeStdinToCommand('/usr/bin/pbcopy', [], value, {
      env: { ...process.env, LC_ALL: 'en_US.UTF-8' },
    });
    return;
  }

  if (process.platform === 'win32') {
    try {
      await execFileAsync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-STA',
          '-Command',
          'Set-Clipboard -Value $env:DEV_ATLAS_CLIPBOARD',
        ],
        {
          env: { ...process.env, DEV_ATLAS_CLIPBOARD: value },
          timeout: 5000,
        },
      );
      return;
    } catch {
      // PowerShell 不可用或受限时回退带 UTF-16LE BOM 的 clip.exe，防止中文乱码
      await writeStdinToCommand('clip', [], Buffer.from(`\uFEFF${value}`, 'utf16le'));
      return;
    }
  }

  if (process.platform === 'linux') {
    const candidates: Array<{ cmd: string; args: string[] }> = [
      { cmd: 'wl-copy', args: [] },
      { cmd: 'xclip', args: ['-selection', 'clipboard'] },
      { cmd: 'xsel', args: ['--clipboard', '--input'] },
    ];
    let allMissing = true;
    const errors: string[] = [];

    for (const candidate of candidates) {
      try {
        await writeStdinToCommand(candidate.cmd, candidate.args, value, { ignoreStdout: true });
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== 'ENOENT') {
          allMissing = false;
        }
        errors.push(`${candidate.cmd}: ${(err as Error)?.message || String(err)}`);
      }
    }

    if (allMissing) {
      throw new Error(
        '未检测到可用的 Linux 剪贴板工具，请安装以下任一工具后重试：wl-clipboard（wl-copy）、xclip 或 xsel',
      );
    }
    throw new Error(
      `写入 Linux 剪贴板失败（请确认已安装 wl-clipboard / xclip / xsel 且图形会话可用）：${errors.join('；')}`,
    );
  }

  throw new Error(`当前系统平台（${process.platform}）暂不支持写入系统剪贴板`);
}

/** 在系统文件管理器中定位右键点击的文件或文件夹。 */
export async function revealFile(rootPath: string, relPath: string): Promise<void> {
  const { selected } = await resolveTreeEntry(rootPath, relPath);
  await revealAbsPath(selected);
}

/** 直接写入系统剪贴板，嵌入式面板不需要浏览器剪贴板权限。 */
export async function copyEntryPath(rootPath: string, relPath: string, format: 'absolute' | 'relative'): Promise<void> {
  const { root, selected } = await resolveTreeEntry(rootPath, relPath);
  const value = format === 'absolute' ? selected : toPosixRel(path.relative(root, selected));
  await writeClipboardText(value);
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

interface RgMatchCandidate {
  rawPath: string;
  lineNumber: number;
  lineText: string;
}

/** 统一排序检索命中项：文件名直接命中的排在前面，其次目录/文件，再按路径与行号排序 */
function sortSearchHits(hits: SearchHit[], needle: string): SearchHit[] {
  hits.sort((a, b) => {
    const aNameMatch = a.name.toLowerCase().includes(needle) ? 0 : 1;
    const bNameMatch = b.name.toLowerCase().includes(needle) ? 0 : 1;
    if (aNameMatch !== bNameMatch) return aNameMatch - bNameMatch;
    if (a.isDir !== b.isDir) return a.isDir ? 1 : -1;
    const relCmp = a.relPath.localeCompare(b.relPath, undefined, { sensitivity: 'base' });
    if (relCmp !== 0) return relCmp;
    return (a.line ?? 0) - (b.line ?? 0);
  });
  return hits;
}

/** 解析单行 `rg --json` 输出，提取命中路径、行号与去除行尾换行符的文本行 */
function parseRgJsonLine(line: string, matches: RgMatchCandidate[]): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return;
  }
  if (!parsed || typeof parsed !== 'object') return;
  const record = parsed as {
    type?: string;
    data?: {
      path?: { text?: string };
      line_number?: number;
      lines?: { text?: string; bytes?: string };
    };
  };
  if (record.type !== 'match' || !record.data) return;

  const rawPath = record.data.path?.text;
  const lineNumber = record.data.line_number;
  if (!rawPath || typeof lineNumber !== 'number') return;

  let lineText = '';
  if (typeof record.data.lines?.text === 'string') {
    lineText = record.data.lines.text;
  } else if (typeof record.data.lines?.bytes === 'string') {
    lineText = Buffer.from(record.data.lines.bytes, 'base64').toString('utf8');
  }
  // 去掉 rg 保留的行尾换行符，使摘要截取行为与 Node 扫描完全一致
  lineText = lineText.replace(/(?:\r\n|\r|\n)$/, '');
  matches.push({ rawPath, lineNumber, lineText });
}

/**
 * 优先调用本机 `rg`（ripgrep）执行全仓全文检索：
 * - 固定字符串大小写不敏感匹配，单文件上限 2 MiB、单文件/全局最多 200 条命中、5 秒超时
 * - 当本机缺少 `rg` 或执行失败时返回 `null`，由调用方回退到轻量 Node 扫描
 */
async function searchContentWithRipgrep(
  realRoot: string,
  trimmedQuery: string,
  needle: string,
  showIgnored: boolean,
): Promise<SearchResults | null> {
  const rgArgs = [
    '--json',
    '--line-number',
    '--ignore-case',
    '--fixed-strings',
    '--max-filesize',
    String(MAX_FILE_BYTES),
    '--max-count',
    String(SEARCH_MAX_HITS),
  ];

  if (showIgnored) {
    rgArgs.push('--no-ignore', '--hidden');
  } else {
    for (const ignored of DEFAULT_IGNORED_NAMES) {
      rgArgs.push('--glob', `!${ignored}`);
    }
  }
  // 使用 `--` 隔断选项解析，避免 `-` 开头的查询字符串被当作 rg 参数
  rgArgs.push('--', trimmedQuery, '.');

  const rawRun = await new Promise<{
    code: number | null;
    timedOut: boolean;
    stoppedForLimit: boolean;
    spawnFailed: boolean;
    matches: RgMatchCandidate[];
  }>((resolve) => {
    const matches: RgMatchCandidate[] = [];
    let stdoutBuf = '';
    let stoppedForLimit = false;
    let timedOut = false;
    let settled = false;

    const finish = (code: number | null, spawnFailed: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (stdoutBuf.trim()) {
        parseRgJsonLine(stdoutBuf, matches);
      }
      resolve({ code, timedOut, stoppedForLimit, spawnFailed, matches });
    };

    // 使用 spawn 真正流式读取 stdout，避免 execFile 即使无回调仍应用默认 1 MiB maxBuffer 强杀子进程
    const child = spawn('rg', rgArgs, {
      cwd: realRoot,
      stdio: ['ignore', 'pipe', 'ignore'],
    });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, 5000);

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdoutBuf += chunk;
      let nl = stdoutBuf.indexOf('\n');
      while (nl !== -1) {
        const line = stdoutBuf.slice(0, nl);
        stdoutBuf = stdoutBuf.slice(nl + 1);
        if (line.trim()) {
          parseRgJsonLine(line, matches);
          // 预留少量余量，防止少数记录被路径防逃逸校验过滤后条数不足
          if (matches.length >= SEARCH_MAX_HITS + 32 && !stoppedForLimit) {
            stoppedForLimit = true;
            child.kill('SIGTERM');
          }
        }
        nl = stdoutBuf.indexOf('\n');
      }
    });

    child.on('error', () => {
      finish(null, true);
    });
    child.on('close', (code) => {
      finish(code, false);
    });
  });

  if (rawRun.spawnFailed) {
    return null;
  }

  // rg 退出码 1 表示正常扫描结束且无命中，直接返回空集无需再跑 Node 扫描
  if (rawRun.code === 1 && !rawRun.timedOut && !rawRun.stoppedForLimit && rawRun.matches.length === 0) {
    return { hits: [], truncated: false };
  }

  // 非正常退出（如被异常信号强杀 code=null 或执行报错）且非超时/主动限流时，回退 Node 扫描避免静默返回残缺结果
  if (rawRun.code !== 0 && !rawRun.timedOut && !rawRun.stoppedForLimit) {
    return null;
  }

  // 对命中文件路径逐一做词法与 realpath 双重校验，严防符号链接逃逸根目录
  const pathSafeCache = new Map<string, boolean>();
  const hits: SearchHit[] = [];
  let totalValid = 0;

  for (const item of rawRun.matches) {
    const absPath = path.resolve(realRoot, item.rawPath);
    if (!isInsideRoot(realRoot, absPath)) continue;

    let isSafe = pathSafeCache.get(absPath);
    if (isSafe === undefined) {
      const realFile = await fs.realpath(absPath).catch(() => null);
      isSafe = Boolean(realFile && isInsideRoot(realRoot, realFile));
      pathSafeCache.set(absPath, isSafe);
    }
    if (!isSafe) continue;

    const relPath = toPosixRel(path.relative(realRoot, absPath));
    if (!relPath) continue;

    totalValid += 1;
    if (hits.length >= SEARCH_MAX_HITS) continue;

    const at = item.lineText.toLowerCase().indexOf(needle);
    const start = at >= 0 ? Math.max(0, at - 32) : 0;
    hits.push({
      name: path.basename(relPath),
      relPath,
      isDir: false,
      line: item.lineNumber,
      excerpt: (start ? '…' : '') + item.lineText.slice(start, start + 180),
    });
  }

  const truncated =
    rawRun.timedOut ||
    rawRun.stoppedForLimit ||
    totalValid > SEARCH_MAX_HITS ||
    hits.length >= SEARCH_MAX_HITS;

  return {
    hits: sortSearchHits(hits, needle),
    truncated,
  };
}

/** 在项目内按路径或文本内容做受限检索，内容模式优先使用本机 `rg` 并支持无 SHA-256 的轻量 Node 回退。 */
export async function searchFiles(
  rootPath: string,
  query: string,
  showIgnored = false,
  mode: 'path' | 'content' = 'path',
): Promise<SearchResults> {
  const trimmedQuery = query.trim();
  const needle = trimmedQuery.toLowerCase();
  if (!needle) return { hits: [], truncated: false };

  const realRoot = await resolveRootDir(rootPath);

  if (mode === 'content') {
    const rgResult = await searchContentWithRipgrep(realRoot, trimmedQuery, needle, showIgnored);
    if (rgResult !== null) {
      return rgResult;
    }
  }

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
      if (mode === 'content' && Date.now() >= deadline) {
        return { hits: sortSearchHits(hits, needle), truncated: true };
      }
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
          const st = await fs.stat(fullPath);
          if (!st.isFile() || st.size > MAX_FILE_BYTES) continue;
          if (bytesScanned + st.size > byteBudget) {
            return { hits: sortSearchHits(hits, needle), truncated: true };
          }
          bytesScanned += st.size;
          // 轻量 Node 回退路径仅做前 8 KiB 二进制判断与 UTF-8 解码，跳过 readFileSafe 与 SHA-256 计算
          const buf = await fs.readFile(fullPath);
          if (looksLikeBinary(buf)) continue;
          const content = buf.toString('utf8');
          const lines = content.split(/\r\n|[\n\r]/);
          for (const [index, line] of lines.entries()) {
            const at = line.toLowerCase().indexOf(needle);
            if (at < 0) continue;
            const start = Math.max(0, at - 32);
            hits.push({
              name: dirent.name,
              relPath: rel,
              isDir: false,
              line: index + 1,
              excerpt: (start ? '…' : '') + line.slice(start, start + 180),
            });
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

  return {
    hits: sortSearchHits(hits, needle),
    truncated: truncated || visited >= SEARCH_MAX_VISITED || hits.length >= SEARCH_MAX_HITS,
  };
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

/** 导出画布资产落盘的入参选项 */
export interface SaveExportedAssetInput {
  format: 'svg' | 'png';
  content: string;
  destination?: 'workspace' | 'downloads' | 'desktop';
  relPath?: string;
  fileName?: string;
}

/** 生成用于避免导出文件重名覆盖的紧凑时间戳（YYYYMMDD-HHmmss） */
function buildExportTimestamp(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

/** 校验导出文件扩展名必须为 .svg 或 .png 且与目标格式一致 */
function validateExportExtension(ext: string, format: 'svg' | 'png'): void {
  const lower = ext.toLowerCase();
  if (lower !== '.svg' && lower !== '.png') {
    throw new Error(`导出文件扩展名必须为 .svg 或 .png，不允许：${ext || '无扩展名'}`);
  }
  if (lower !== `.${format}`) {
    throw new Error(`导出文件扩展名 ${lower} 与导出格式 ${format} 不一致`);
  }
}

/** 将用户提供的文件名安全清洗为无路径成分的标准文件名 */
function sanitizeExportFileName(
  rawName: string | undefined,
  format: 'svg' | 'png',
): { stem: string; ext: '.svg' | '.png'; fileName: string } {
  const base = path.posix.basename((rawName || '').replace(/\\/g, '/').trim());
  const cleaned = base.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim();
  const ext = path.posix.extname(cleaned);
  if (ext) {
    validateExportExtension(ext, format);
  }
  const rawStem = ext ? cleaned.slice(0, -ext.length) : cleaned;
  const safeStem =
    rawStem.replace(/^\.+|\.+$/g, '').trim() || `atlas-export-${buildExportTimestamp()}`;
  const targetExt: '.svg' | '.png' = format === 'png' ? '.png' : '.svg';
  return {
    stem: safeStem,
    ext: targetExt,
    fileName: `${safeStem}${targetExt}`,
  };
}

/** 解码并校验 SVG 文本或 PNG Base64 载荷，严格限制 20 MiB 上限 */
function decodeExportBuffer(format: 'svg' | 'png', content: string): Buffer {
  if (typeof content !== 'string' || !content.trim()) {
    throw new Error('导出内容不能为空');
  }
  if (format === 'svg') {
    const buf = Buffer.from(content, 'utf8');
    if (buf.length === 0) {
      throw new Error('导出 SVG 内容不能为空');
    }
    if (buf.length > MAX_EXPORT_BYTES) {
      throw new Error('导出 SVG 内容超过 20 MiB 上限');
    }
    return buf;
  }

  // 自动剥离可选 data:image/png;base64, 前缀并去除空白换行
  const rawBase64 = content.trim().replace(/^data:image\/png;base64,/i, '').replace(/\s+/g, '');
  if (!rawBase64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(rawBase64)) {
    throw new Error('PNG 内容必须为有效的 Base64 编码或 data:image/png;base64,...');
  }
  const estimatedBytes = Math.floor((rawBase64.length * 3) / 4);
  if (estimatedBytes > MAX_EXPORT_BYTES + 3) {
    throw new Error('导出 PNG 内容超过 20 MiB 上限');
  }
  const buf = Buffer.from(rawBase64, 'base64');
  if (buf.length === 0 || buf.length > MAX_EXPORT_BYTES) {
    throw new Error('导出 PNG 内容无效或超过 20 MiB 上限');
  }
  return buf;
}

/** 校验工作区导出相对路径，阻止绝对路径、.. 目录穿越与非法扩展名 */
function resolveWorkspaceExportRelPath(
  relPath: string | undefined,
  fileName: string | undefined,
  format: 'svg' | 'png',
): string {
  const raw = relPath?.trim();
  if (!raw) {
    const safe = sanitizeExportFileName(fileName, format);
    return `docs/exports/${safe.fileName}`;
  }
  const posix = raw.replace(/\\/g, '/');
  if (
    path.isAbsolute(raw) ||
    posix.startsWith('/') ||
    /^[a-zA-Z]:/.test(posix) ||
    posix.split('/').some((seg) => seg === '..')
  ) {
    throw new Error(`禁止使用绝对路径或越界导出路径：${relPath}`);
  }
  if (posix.endsWith('/')) {
    throw new Error('导出路径必须包含具体文件名');
  }
  validateExportExtension(path.posix.extname(posix), format);
  return posix.replace(/^\.\//, '');
}

/**
 * 将前端序列化的 SVG 或 PNG 安全写入本地工作区或用户 Downloads / Desktop 目录：
 * - workspace：强制校验相对路径不穿越工作区且扩展名匹配 .svg/.png；
 * - downloads / desktop：仅取安全清洗后的文件名并在重名时自动追加时间戳/序号，避免静默覆盖。
 */
export async function saveExportedAsset(
  rootPath: string,
  input: SaveExportedAssetInput,
): Promise<SaveExportedAssetResult> {
  const buf = decodeExportBuffer(input.format, input.content);
  const destination = input.destination ?? 'workspace';

  if (destination === 'downloads' || destination === 'desktop') {
    const { stem, ext } = sanitizeExportFileName(input.fileName || input.relPath, input.format);
    const targetDir = path.join(os.homedir(), destination === 'downloads' ? 'Downloads' : 'Desktop');
    await fs.mkdir(targetDir, { recursive: true });
    const realDir = await fs.realpath(targetDir);

    const stamp = buildExportTimestamp();
    const candidates = [`${stem}${ext}`, `${stem}-${stamp}${ext}`];
    for (let i = 1; i <= 99; i += 1) {
      candidates.push(`${stem}-${stamp}-${i}${ext}`);
    }

    for (const fileName of candidates) {
      const candidatePath = path.join(realDir, fileName);
      if (!isInsideRoot(realDir, candidatePath)) {
        throw new Error(`导出路径越界：${fileName}`);
      }
      try {
        // 使用 wx 独占创建写入：防止重名静默覆盖且拒绝跟随已有符号链接
        await fs.writeFile(candidatePath, buf, { flag: 'wx' });
        return {
          absPath: candidatePath,
          size: buf.length,
          format: input.format,
        };
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
          continue;
        }
        throw err;
      }
    }
    throw new Error('导出目录同名文件过多，请更换文件名后重试');
  }

  const normRel = resolveWorkspaceExportRelPath(input.relPath, input.fileName, input.format);
  const safe = await resolveSafePath(rootPath, normRel);
  const existing = await fs.lstat(safe.targetPath).catch(() => null);
  if (existing?.isDirectory()) {
    throw new Error(`导出目标不能是目录：${safe.relPath}`);
  }
  if (existing?.isSymbolicLink()) {
    throw new Error(`拒绝覆盖符号链接目标：${safe.relPath}`);
  }

  await fs.mkdir(path.dirname(safe.targetPath), { recursive: true });
  const realParent = await fs.realpath(path.dirname(safe.targetPath));
  if (!isInsideRoot(safe.realRoot, realParent)) {
    throw new Error(`导出父目录超出工作区范围：${safe.relPath}`);
  }

  await fs.writeFile(safe.targetPath, buf);
  return {
    absPath: safe.targetPath,
    relPath: safe.relPath,
    size: buf.length,
    format: input.format,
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

  sortSearchHits(mergedHits, needle);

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

/** 在系统文件管理器中定位组合项目中的成员文件夹或内部条目 */
export async function revealFileForGroup(
  members: ResolvedGroupMember[],
  relPath: string,
): Promise<void> {
  const { member, innerRelPath } = splitGroupRelPath(members, relPath);
  if (!innerRelPath) {
    await revealAbsPath(member.realPath);
    return;
  }
  await revealFile(member.realPath, innerRelPath);
}

/** 在组合项目中复制相对路径（含 <alias>/ 前缀）或真实磁盘绝对路径到系统剪贴板 */
export async function copyEntryPathForGroup(
  members: ResolvedGroupMember[],
  relPath: string,
  format: 'absolute' | 'relative',
): Promise<void> {
  const { member, innerRelPath } = splitGroupRelPath(members, relPath);
  if (!innerRelPath) {
    const value = format === 'absolute' ? member.realPath : member.alias;
    await writeClipboardText(value);
    return;
  }
  if (format === 'absolute') {
    await copyEntryPath(member.realPath, innerRelPath, 'absolute');
    return;
  }
  const safe = await resolveSafePath(member.realPath, innerRelPath);
  const value = joinMemberRelPath(member.alias, safe.relPath);
  await writeClipboardText(value);
}

/**
 * 在组合项目中导出 SVG / PNG 资产：
 * - downloads / desktop 模式直接写入用户目录；
 * - workspace 模式支持显式 `<alias>/...` 前缀定位成员目录，未指定前缀或未传 relPath 时默认写入首个可用成员。
 */
export async function saveExportedAssetForGroup(
  members: ResolvedGroupMember[],
  input: SaveExportedAssetInput,
): Promise<SaveExportedAssetResult> {
  const destination = input.destination ?? 'workspace';
  if (destination === 'downloads' || destination === 'desktop') {
    return saveExportedAsset('', input);
  }

  const existingMembers = members.filter((m) => m.exists);
  if (existingMembers.length === 0) {
    throw new Error('当前组合项目中不存在可用的成员目录');
  }

  const validatedRel = resolveWorkspaceExportRelPath(input.relPath, input.fileName, input.format);
  if (input.relPath?.trim()) {
    const slashIdx = validatedRel.indexOf('/');
    const firstSeg = slashIdx >= 0 ? validatedRel.slice(0, slashIdx) : validatedRel;
    if (members.some((m) => m.alias === firstSeg)) {
      const { member, innerRelPath } = splitGroupRelPath(members, validatedRel);
      if (!innerRelPath) {
        throw new Error(`导出路径不能只写成员文件夹名：${member.alias}`);
      }
      const res = await saveExportedAsset(member.realPath, {
        ...input,
        destination: 'workspace',
        relPath: innerRelPath,
      });
      return {
        ...res,
        relPath: joinMemberRelPath(member.alias, res.relPath || innerRelPath),
      };
    }
  }

  // 未指定成员别名时写入首个有效成员文件夹，并补齐 <alias>/ 前缀返回给前端
  const defaultMember = existingMembers[0];
  const res = await saveExportedAsset(defaultMember.realPath, {
    ...input,
    destination: 'workspace',
    relPath: validatedRel,
  });
  return {
    ...res,
    relPath: joinMemberRelPath(defaultMember.alias, res.relPath || validatedRel),
  };
}
