import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  BusinessCodeRef,
  BusinessFlow,
  BusinessJourney,
  CodeCatalog,
  GitAffectedFlowImpact,
  GitAffectedJourneyImpact,
  GitAffectedJourneyNode,
  GitAffectedRouteImpact,
  GitAffectedSymbolImpact,
  GitChangedFileImpact,
  GitChangedRange,
  GitFileChangeStatus,
  GitImpactMode,
  GitImpactResult,
  GraphPayload,
  LinkedBusinessFlowRef,
  RouteSummary,
  SymbolHit,
} from '../shared/protocol.js';
import { joinMemberRelPath, type ResolvedGroupMember } from './workspace-resolver.js';

const execFileAsync = promisify(execFile);

/** Git 命令单次执行超时（毫秒）与标准输出缓冲上限（8 MiB） */
const GIT_EXEC_TIMEOUT_MS = 8000;
const GIT_EXEC_MAX_BUFFER = 8 * 1024 * 1024;

/** 大 diff 性能与并发防护阈值 */
const MAX_CHANGED_FILES_TRACKED = 150;
const MAX_SYMBOL_LOOKUP_FILES = 40;
const MAX_CHANGED_SYMBOLS = 25;
const MAX_HOP2_CALLER_LOOKUPS = 25;
const MAX_CALLERS_PER_SYMBOL = 16;
const FILE_LOOKUP_CONCURRENCY = 6;
const SYMBOL_LOOKUP_CONCURRENCY = 4;

/** 解析后的单条 unified diff hunk 原始行坐标（1-based） */
export interface ParsedDiffHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
}

/** 单文件从 Git diff/status 提取出的完整变更信息 */
export interface ParsedGitFileDiff {
  filePath: string;
  status: GitFileChangeStatus;
  hunks: ParsedDiffHunk[];
  ranges: GitChangedRange[];
}

/** `collectGitChangedRanges` 返回值结构 */
export interface CollectedGitChanges {
  repoPath: string;
  isGitRepo: boolean;
  mode: GitImpactMode;
  baseRef?: string;
  changedFiles: GitChangedFileImpact[];
  warnings: string[];
  truncated: boolean;
}

/** `analyzeGitImpact` 所需最小引擎依赖接口（方便单测隔离，避免强耦合具体实现） */
export interface GitImpactEnginePort {
  getFileSymbols(repoPath: string, filePath: string, includeTests?: boolean): Promise<SymbolHit[]>;
  getSymbolGraph(
    repoPath: string,
    target: { uid?: string; name?: string; filePath?: string },
    options?: { includeTests?: boolean; maxDepth?: number; viewMode?: 'trace' | 'neighborhood'; deferImpact?: boolean },
  ): Promise<GraphPayload>;
  getCodeCatalog(repoPath: string): Promise<CodeCatalog>;
  getRouteCatalog?(repoPath: string): Promise<Pick<CodeCatalog, 'repoPath' | 'routes'>>;
}

/** `analyzeGitImpact` 所需最小业务路线存储接口 */
export interface GitImpactFlowStorePort {
  findFlowsByCodeRefs(
    repoPath: string,
    queries: Array<{ symbolUid?: string; symbolName?: string; filePath?: string }>,
  ): Promise<LinkedBusinessFlowRef[]>;
  listFlows(repoPath: string): Promise<BusinessFlow[]>;
  listJourneys(repoPath: string): Promise<BusinessJourney[]>;
}

export interface AnalyzeGitImpactParams {
  repoPath: string;
  mode?: GitImpactMode;
  baseBranch?: string;
  engine: GitImpactEnginePort;
  flowStore: GitImpactFlowStorePort;
  members?: ResolvedGroupMember[];
  /** 可选覆盖分析上限（用于测试或特殊调优） */
  maxFiles?: number;
  maxSymbols?: number;
}

// ============================================================================
// 通用路径、行区间归一化与重叠判断辅助函数（同步供 flow-store.ts 复用）
// ============================================================================

/** 将相对路径规范化为无前导 `./` 与 `/` 的 POSIX 格式 */
export function normalizeGitRelPath(filePath: string | undefined): string {
  if (!filePath) return '';
  return filePath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').trim();
}

/** 判断两个相对源码路径是否指向同一文件（兼容精确匹配与路径后缀匹配） */
export function isSameGitRelPath(a: string, b: string): boolean {
  const na = normalizeGitRelPath(a);
  const nb = normalizeGitRelPath(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  return na.endsWith(`/${nb}`) || nb.endsWith(`/${na}`);
}

/** 归一化并合并重叠的行区间列表，确保所有起止行号均为合法正整数闭区间 */
export function normalizeLineRanges(ranges: GitChangedRange[]): GitChangedRange[] {
  const valid: GitChangedRange[] = [];
  for (const r of ranges) {
    if (!Number.isFinite(r.startLine) || !Number.isFinite(r.endLine)) continue;
    const rawStart = Math.max(1, Math.floor(r.startLine));
    const rawEnd = Math.max(rawStart, Math.floor(r.endLine));
    valid.push({
      startLine: rawStart,
      endLine: rawEnd,
      ...(typeof r.oldStartLine === 'number' && Number.isFinite(r.oldStartLine)
        ? { oldStartLine: Math.max(0, Math.floor(r.oldStartLine)) }
        : {}),
      ...(typeof r.oldEndLine === 'number' && Number.isFinite(r.oldEndLine)
        ? { oldEndLine: Math.max(0, Math.floor(r.oldEndLine)) }
        : {}),
    });
  }
  if (valid.length <= 1) return valid;

  valid.sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);
  const merged: GitChangedRange[] = [valid[0]];
  for (let i = 1; i < valid.length; i += 1) {
    const prev = merged[merged.length - 1];
    const curr = valid[i];
    if (curr.startLine <= prev.endLine) {
      prev.endLine = Math.max(prev.endLine, curr.endLine);
      if (curr.oldStartLine !== undefined) {
        prev.oldStartLine =
          prev.oldStartLine !== undefined
            ? Math.min(prev.oldStartLine, curr.oldStartLine)
            : curr.oldStartLine;
      }
      if (curr.oldEndLine !== undefined) {
        prev.oldEndLine =
          prev.oldEndLine !== undefined
            ? Math.max(prev.oldEndLine, curr.oldEndLine)
            : curr.oldEndLine;
      }
    } else {
      merged.push(curr);
    }
  }
  return merged;
}

/** 判断两个 1-based 闭区间是否存在交集 */
export function doRangesOverlap(
  a: { startLine: number; endLine: number },
  b: { startLine: number; endLine: number },
): boolean {
  const aStart = Math.min(a.startLine, a.endLine);
  const aEnd = Math.max(a.startLine, a.endLine);
  const bStart = Math.min(b.startLine, b.endLine);
  const bEnd = Math.max(b.startLine, b.endLine);
  return aStart <= bEnd && bStart <= aEnd;
}

/** 判断目标行区间是否与任意改动区间重合 */
export function doesRangeIntersectAny(
  target: { startLine: number; endLine: number },
  ranges: GitChangedRange[],
): boolean {
  for (const r of ranges) {
    if (doRangesOverlap(target, r)) return true;
  }
  return false;
}

/** 根据代码锚点行号构建周围上下文窗口（默认前 10 行到后 40 行） */
export function buildCodeRefWindow(line: number, before = 10, after = 40): GitChangedRange {
  const safeLine = Math.max(1, Math.floor(line));
  return {
    startLine: Math.max(1, safeLine - Math.max(0, before)),
    endLine: safeLine + Math.max(0, after),
  };
}

/**
 * 在旧文件坐标下评估某锚点行窗口是否受到 diff hunks 波及，并累计窗口前的行号偏移量：
 * - 若有任意 hunk 落入窗口 [winStart, winEnd] 内，判定为受影响；
 * - 若均未落入，返回该窗口在新文件中应平移的 `lineShift` 偏移，供局部指纹精准对齐校验。
 */
export function evaluateCodeRefWindowAgainstHunks(
  refLine: number,
  hunks: ParsedDiffHunk[],
  before = 10,
  after = 40,
): { impacted: boolean; lineShift: number } {
  const win = buildCodeRefWindow(refLine, before, after);
  let lineShift = 0;

  for (const h of hunks) {
    if (h.oldCount === 0) {
      // 纯新增 hunk：旧文件第 h.oldStart 行之后插入了 h.newCount 行
      if (h.oldStart >= win.startLine && h.oldStart < win.endLine) {
        return { impacted: true, lineShift: 0 };
      }
      if (h.oldStart < win.startLine) {
        lineShift += h.newCount;
      }
    } else {
      const oldEnd = h.oldStart + h.oldCount - 1;
      if (h.oldStart <= win.endLine && oldEnd >= win.startLine) {
        return { impacted: true, lineShift: 0 };
      }
      if (oldEnd < win.startLine) {
        lineShift += h.newCount - h.oldCount;
      }
    }
  }

  return { impacted: false, lineShift };
}

// ============================================================================
// Git 安全命令执行与 Unified Diff / Status 解析
// ============================================================================

/** 校验用户传入的分支或提交引用，阻止标志注入与危险字符 */
export function isSafeGitRef(ref: string): boolean {
  const trimmed = ref.trim();
  if (!trimmed || trimmed.length > 200) return false;
  if (trimmed.startsWith('-')) return false;
  if (trimmed.includes('..') || trimmed.includes('@{')) return false;
  if (trimmed.endsWith('.') || trimmed.endsWith('/') || trimmed.endsWith('.lock')) return false;
  if (/[\s\x00-\x1f~^:?*[\]\\]/.test(trimmed)) return false;
  return true;
}

/** 统一通过 execFile（数组参数、禁用 shell 拼接）执行 Git 命令 */
async function runGit(
  cwd: string,
  args: string[],
): Promise<{ ok: true; stdout: string } | { ok: false; message: string; code?: string | number }> {
  try {
    const { stdout } = await execFileAsync('git', ['-c', 'core.quotepath=false', ...args], {
      cwd,
      timeout: GIT_EXEC_TIMEOUT_MS,
      maxBuffer: GIT_EXEC_MAX_BUFFER,
    });
    return { ok: true, stdout };
  } catch (err) {
    const e = err as { message?: string; stderr?: string; code?: string | number };
    const detail = (e.stderr || e.message || String(err)).trim();
    return { ok: false, message: detail, code: e.code };
  }
}

/** 探测目录所属 Git 仓库根路径及子目录相对前缀；非 Git 目录返回 null */
async function probeGitWorkTree(
  dirPath: string,
): Promise<{ toplevel: string; subPrefix: string } | null> {
  const inside = await runGit(dirPath, ['rev-parse', '--is-inside-work-tree']);
  if (!inside.ok || inside.stdout.trim() !== 'true') {
    return null;
  }
  const topRes = await runGit(dirPath, ['rev-parse', '--show-toplevel']);
  if (!topRes.ok || !topRes.stdout.trim()) {
    return null;
  }
  const [realTop, realDir] = await Promise.all([
    fs.realpath(topRes.stdout.trim()).catch(() => path.resolve(topRes.stdout.trim())),
    fs.realpath(dirPath).catch(() => path.resolve(dirPath)),
  ]);
  const rel = path.relative(realTop, realDir).split(path.sep).join('/');
  const subPrefix = !rel || rel === '.' || rel.startsWith('..') ? '' : rel.replace(/^\/+|\/+$/g, '');
  return { toplevel: realTop, subPrefix };
}

/** 从 `diff --git a/... b/...` 头部安全拆出兜底文件路径 */
function parseDiffHeaderFallbackPaths(headerLine: string): { oldPath?: string; newPath?: string } {
  const rest = headerLine.slice('diff --git '.length);
  if (!rest.startsWith('a/')) return {};
  const mid = rest.indexOf(' b/');
  if (mid < 2) return {};
  const aPart = rest.slice(2, mid);
  const bPart = rest.slice(mid + 3);
  return { oldPath: aPart || undefined, newPath: bPart || undefined };
}

/** 将单个 hunk 转为新文件闭区间及旧文件参考区间 */
function hunkToChangedRange(h: ParsedDiffHunk): GitChangedRange {
  const startLine = Math.max(1, h.newStart);
  const endLine = h.newCount > 0 ? startLine + h.newCount - 1 : startLine;
  const oldStartLine = Math.max(0, h.oldStart);
  const oldEndLine = h.oldCount > 0 ? oldStartLine + h.oldCount - 1 : oldStartLine;
  return {
    startLine,
    endLine,
    oldStartLine,
    oldEndLine,
  };
}

/**
 * 解析 `git diff -U0 --no-color --no-ext-diff` 输出，返回按规范化文件路径索引的变更映射：
 * 精确跟踪每个 hunk 的 `-`/`+` 行剩余计数，避免源码内部出现 `+++`/`---`/`diff --git` 字面量导致误解析。
 */
export function parseUnifiedDiffOutput(diffText: string): Map<string, ParsedGitFileDiff> {
  const files = new Map<string, ParsedGitFileDiff>();
  if (!diffText) return files;

  interface CurrentChunk {
    oldPath?: string;
    newPath?: string;
    isNew: boolean;
    isDeleted: boolean;
    hunks: ParsedDiffHunk[];
  }

  let current: CurrentChunk | null = null;
  let remainingOld = 0;
  let remainingNew = 0;

  const flushCurrent = () => {
    if (!current) return;
    const rawPath = current.isDeleted
      ? current.oldPath || current.newPath
      : current.newPath || current.oldPath;
    const filePath = normalizeGitRelPath(rawPath);
    if (!filePath) {
      current = null;
      return;
    }
    const status: GitFileChangeStatus = current.isDeleted
      ? 'deleted'
      : current.isNew
        ? 'added'
        : 'modified';
    const ranges = normalizeLineRanges(current.hunks.map(hunkToChangedRange));

    const existing = files.get(filePath);
    if (existing) {
      existing.hunks.push(...current.hunks);
      existing.ranges = normalizeLineRanges([...existing.ranges, ...ranges]);
      if (status !== 'modified') existing.status = status;
    } else {
      files.set(filePath, {
        filePath,
        status,
        hunks: [...current.hunks],
        ranges,
      });
    }
    current = null;
  };

  const lines = diffText.split(/\r?\n/);
  for (const line of lines) {
    if (remainingOld > 0 || remainingNew > 0) {
      if (line.startsWith('\\')) {
        continue;
      }
      if (line.startsWith('-') && remainingOld > 0) {
        remainingOld -= 1;
        continue;
      }
      if (line.startsWith('+') && remainingNew > 0) {
        remainingNew -= 1;
        continue;
      }
      if (line.startsWith(' ')) {
        if (remainingOld > 0) remainingOld -= 1;
        if (remainingNew > 0) remainingNew -= 1;
        continue;
      }
      // 容错复位：若遇到非预期内容行，允许后续头部重新对齐
      remainingOld = 0;
      remainingNew = 0;
    }

    if (line.startsWith('diff --git ')) {
      flushCurrent();
      const fallback = parseDiffHeaderFallbackPaths(line);
      current = {
        oldPath: fallback.oldPath,
        newPath: fallback.newPath,
        isNew: false,
        isDeleted: false,
        hunks: [],
      };
      continue;
    }

    if (!current) continue;

    if (line.startsWith('new file mode ')) {
      current.isNew = true;
    } else if (line.startsWith('deleted file mode ')) {
      current.isDeleted = true;
    } else if (line.startsWith('rename from ')) {
      current.oldPath = line.slice('rename from '.length);
    } else if (line.startsWith('rename to ')) {
      current.newPath = line.slice('rename to '.length);
    } else if (line === '--- /dev/null') {
      current.isNew = true;
    } else if (line.startsWith('--- a/')) {
      current.oldPath = line.slice('--- a/'.length);
    } else if (line === '+++ /dev/null') {
      current.isDeleted = true;
    } else if (line.startsWith('+++ b/')) {
      current.newPath = line.slice('+++ b/'.length);
    } else if (line.startsWith('Binary files ')) {
      const m = line.match(/^Binary files (?:a\/(.+)|\/dev\/null) and (?:b\/(.+)|\/dev\/null) differ$/);
      if (m) {
        if (m[1]) current.oldPath = m[1];
        else current.isNew = true;
        if (m[2]) current.newPath = m[2];
        else current.isDeleted = true;
      }
    } else if (line.startsWith('@@ ')) {
      const m = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
      if (m) {
        const oldStart = Number.parseInt(m[1], 10);
        const oldCount = m[2] !== undefined ? Number.parseInt(m[2], 10) : 1;
        const newStart = Number.parseInt(m[3], 10);
        const newCount = m[4] !== undefined ? Number.parseInt(m[4], 10) : 1;
        current.hunks.push({ oldStart, oldCount, newStart, newCount });
        remainingOld = oldCount;
        remainingNew = newCount;
      }
    }
  }

  flushCurrent();
  return files;
}

/** 合并两份 diff 映射（用于无 HEAD 时合并 --cached 与未暂存区改动） */
function mergeFileDiffMaps(
  base: Map<string, ParsedGitFileDiff>,
  extra: Map<string, ParsedGitFileDiff>,
): Map<string, ParsedGitFileDiff> {
  for (const [key, item] of extra.entries()) {
    const prev = base.get(key);
    if (!prev) {
      base.set(key, item);
      continue;
    }
    prev.hunks.push(...item.hunks);
    prev.ranges = normalizeLineRanges([...prev.ranges, ...item.ranges]);
    if (item.status === 'deleted' || prev.status === 'added') {
      prev.status = item.status === 'deleted' ? 'deleted' : prev.status;
    }
  }
  return base;
}

/** 从 `git status --porcelain=v1 -z -uall` 剥离仓库子目录前缀 */
function stripSubPrefix(rawPath: string, subPrefix: string): string | null {
  const norm = normalizeGitRelPath(rawPath);
  if (!norm) return null;
  if (!subPrefix) return norm;
  const prefix = `${subPrefix}/`;
  if (norm === subPrefix) return '';
  if (!norm.startsWith(prefix)) return null;
  return norm.slice(prefix.length);
}

/** 统计未跟踪文本文件的行数范围（大文件或二进制文件安全返回空区间） */
async function probeUntrackedFileRange(absPath: string): Promise<GitChangedRange[]> {
  try {
    const st = await fs.stat(absPath);
    if (!st.isFile() || st.size === 0 || st.size > 512 * 1024) return [];
    const buf = await fs.readFile(absPath);
    const checkLen = Math.min(buf.length, 4096);
    for (let i = 0; i < checkLen; i += 1) {
      if (buf[i] === 0) return [];
    }
    const text = buf.toString('utf8');
    const lines = text.split(/\r?\n/);
    const total = lines.length > 1 && lines[lines.length - 1] === '' ? lines.length - 1 : lines.length;
    return total > 0 ? [{ startLine: 1, endLine: total }] : [];
  } catch {
    return [];
  }
}

/**
 * 轻量采集单个仓库（或组合项目单个成员目录）的 `git diff -U0` 文件改动与 hunk 列表：
 * 主要供 `flow-store.ts` 标脏去噪复用。
 * - 默认对比 `HEAD` 与当前工作区；
 * - 若传入 `baseCommit` 且目标文件相对 `HEAD` 无改动（例如保存路线后又提交了新 commit），再按 `baseCommit` 补查；
 * - 绝不将 `HEAD` 与 `baseCommit` 的 hunk 叠加合并，防止同一工作区改动被重复计算行偏移。
 */
export async function collectRepoDiffHunks(
  dirPath: string,
  baseCommit?: string,
): Promise<{
  headDiffs: Map<string, ParsedGitFileDiff>;
  baseDiffs: Map<string, ParsedGitFileDiff> | null;
} | null> {
  const workTree = await probeGitWorkTree(dirPath);
  if (!workTree) return null;

  const relArgs = workTree.subPrefix ? ['--relative'] : [];
  const pathScope = workTree.subPrefix ? ['--', '.'] : [];

  const hasHead = (await runGit(dirPath, ['rev-parse', '--verify', 'HEAD'])).ok;
  let headDiffs = new Map<string, ParsedGitFileDiff>();

  if (hasHead) {
    const res = await runGit(dirPath, [
      'diff',
      '--no-color',
      '--no-ext-diff',
      '-U0',
      ...relArgs,
      'HEAD',
      ...pathScope,
    ]);
    if (res.ok) {
      headDiffs = parseUnifiedDiffOutput(res.stdout);
    }
  } else {
    const [cachedRes, unstagedRes] = await Promise.all([
      runGit(dirPath, ['diff', '--no-color', '--no-ext-diff', '-U0', '--cached', ...relArgs, ...pathScope]),
      runGit(dirPath, ['diff', '--no-color', '--no-ext-diff', '-U0', ...relArgs, ...pathScope]),
    ]);
    if (cachedRes.ok) mergeFileDiffMaps(headDiffs, parseUnifiedDiffOutput(cachedRes.stdout));
    if (unstagedRes.ok) mergeFileDiffMaps(headDiffs, parseUnifiedDiffOutput(unstagedRes.stdout));
  }

  let baseDiffs: Map<string, ParsedGitFileDiff> | null = null;
  if (baseCommit && isSafeGitRef(baseCommit)) {
    const headSha = hasHead ? await runGit(dirPath, ['rev-parse', 'HEAD']) : null;
    const verifiedBase = await runGit(dirPath, ['rev-parse', '--verify', `${baseCommit}^{commit}`]);
    if (
      verifiedBase.ok &&
      (!headSha || !headSha.ok || verifiedBase.stdout.trim() !== headSha.stdout.trim())
    ) {
      const baseRes = await runGit(dirPath, [
        'diff',
        '--no-color',
        '--no-ext-diff',
        '-U0',
        ...relArgs,
        verifiedBase.stdout.trim(),
        ...pathScope,
      ]);
      if (baseRes.ok) {
        baseDiffs = parseUnifiedDiffOutput(baseRes.stdout);
      }
    }
  }

  return { headDiffs, baseDiffs };
}

/** 针对单个成员或单仓目录采集指定 mode 下的改动文件与精准行区间 */
async function collectSingleTargetChanges(
  dirPath: string,
  alias: string,
  mode: GitImpactMode,
  baseBranch?: string,
): Promise<{
  isGitRepo: boolean;
  baseRef?: string;
  items: GitChangedFileImpact[];
  warnings: string[];
}> {
  const warnings: string[] = [];
  const workTree = await probeGitWorkTree(dirPath);
  if (!workTree) {
    warnings.push(
      alias
        ? `成员目录非 Git 仓库，已跳过：${alias}`
        : '当前目录不是 Git 仓库，无法采集 Git 改动',
    );
    return { isGitRepo: false, items: [], warnings };
  }

  const relArgs = workTree.subPrefix ? ['--relative'] : [];
  const pathScope = workTree.subPrefix ? ['--', '.'] : [];
  const prefixLabel = alias ? `[${alias}] ` : '';

  const headRes = await runGit(dirPath, ['rev-parse', '--verify', 'HEAD']);
  const hasHead = headRes.ok;
  let diffMap = new Map<string, ParsedGitFileDiff>();
  let resolvedBaseRef: string | undefined;

  if (mode === 'working') {
    if (hasHead) {
      const diffRes = await runGit(dirPath, [
        'diff',
        '--no-color',
        '--no-ext-diff',
        '-U0',
        ...relArgs,
        'HEAD',
        ...pathScope,
      ]);
      if (!diffRes.ok) {
        warnings.push(`${prefixLabel}执行 git diff HEAD 失败：${diffRes.message}`);
      } else {
        diffMap = parseUnifiedDiffOutput(diffRes.stdout);
      }
    } else {
      const [cachedRes, unstagedRes] = await Promise.all([
        runGit(dirPath, ['diff', '--no-color', '--no-ext-diff', '-U0', '--cached', ...relArgs, ...pathScope]),
        runGit(dirPath, ['diff', '--no-color', '--no-ext-diff', '-U0', ...relArgs, ...pathScope]),
      ]);
      if (cachedRes.ok) mergeFileDiffMaps(diffMap, parseUnifiedDiffOutput(cachedRes.stdout));
      if (unstagedRes.ok) mergeFileDiffMaps(diffMap, parseUnifiedDiffOutput(unstagedRes.stdout));
    }

    // 补充 git status --porcelain 中的未跟踪/新增/删除/重命名文件
    const statusRes = await runGit(dirPath, [
      'status',
      '--porcelain=v1',
      '-z',
      '-uall',
      ...pathScope,
    ]);
    if (statusRes.ok && statusRes.stdout) {
      const tokens = statusRes.stdout.split('\0');
      for (let i = 0; i < tokens.length; i += 1) {
        const entry = tokens[i];
        if (!entry || entry.length < 4) continue;
        const xy = entry.slice(0, 2);
        const rawPath = entry.slice(3);
        // 重命名或复制条目在 -z 模式下紧随一个原路径 token，需跳过以免误当作独立文件
        if (xy.includes('R') || xy.includes('C')) {
          i += 1;
        }
        const stripped = stripSubPrefix(rawPath, workTree.subPrefix);
        if (!stripped) continue;

        if (xy === '??') {
          if (!diffMap.has(stripped)) {
            const absTarget = path.resolve(dirPath, stripped);
            const ranges = await probeUntrackedFileRange(absTarget);
            diffMap.set(stripped, {
              filePath: stripped,
              status: 'untracked',
              hunks: [],
              ranges,
            });
          }
        } else if (xy.includes('D')) {
          if (!diffMap.has(stripped)) {
            diffMap.set(stripped, {
              filePath: stripped,
              status: 'deleted',
              hunks: [],
              ranges: [],
            });
          }
        } else if (xy.includes('A')) {
          if (!diffMap.has(stripped)) {
            diffMap.set(stripped, {
              filePath: stripped,
              status: 'added',
              hunks: [],
              ranges: [],
            });
          }
        } else if (!diffMap.has(stripped)) {
          diffMap.set(stripped, {
            filePath: stripped,
            status: 'modified',
            hunks: [],
            ranges: [],
          });
        }
      }
    }
  } else if (mode === 'last_commit') {
    if (!hasHead) {
      warnings.push(`${prefixLabel}当前仓库尚无提交记录，无法对比最近一次提交`);
      return { isGitRepo: true, items: [], warnings };
    }
    const parentRes = await runGit(dirPath, ['rev-parse', '--verify', 'HEAD~1']);
    if (!parentRes.ok) {
      warnings.push(`${prefixLabel}当前仓库仅包含单个初始提交（无 HEAD~1），最近提交对比结果为空`);
      return { isGitRepo: true, items: [], warnings };
    }
    const diffRes = await runGit(dirPath, [
      'diff',
      '--no-color',
      '--no-ext-diff',
      '-U0',
      ...relArgs,
      'HEAD~1..HEAD',
      ...pathScope,
    ]);
    if (!diffRes.ok) {
      warnings.push(`${prefixLabel}执行 git diff HEAD~1..HEAD 失败：${diffRes.message}`);
    } else {
      diffMap = parseUnifiedDiffOutput(diffRes.stdout);
    }
  } else if (mode === 'base_branch') {
    if (!hasHead) {
      warnings.push(`${prefixLabel}当前仓库尚无提交记录，无法对比基准分支`);
      return { isGitRepo: true, items: [], warnings };
    }

    const cleanBase = baseBranch?.trim();
    if (cleanBase) {
      if (!isSafeGitRef(cleanBase)) {
        throw new Error(`非法的基准分支名称：${cleanBase}`);
      }
      const candidates = [cleanBase, ...(cleanBase.includes('/') ? [] : [`origin/${cleanBase}`])];
      for (const cand of candidates) {
        const check = await runGit(dirPath, ['rev-parse', '--verify', `${cand}^{commit}`]);
        if (check.ok) {
          resolvedBaseRef = cand;
          break;
        }
      }
      if (!resolvedBaseRef) {
        warnings.push(`${prefixLabel}未找到基准分支 ${cleanBase}，已跳过`);
        return { isGitRepo: true, items: [], warnings };
      }
    } else {
      for (const cand of ['main', 'master', 'origin/main', 'origin/master']) {
        const check = await runGit(dirPath, ['rev-parse', '--verify', `${cand}^{commit}`]);
        if (check.ok) {
          resolvedBaseRef = cand;
          break;
        }
      }
      if (!resolvedBaseRef) {
        warnings.push(`${prefixLabel}未自动探测到 main 或 master 基准分支，请手动指定 baseBranch`);
        return { isGitRepo: true, items: [], warnings };
      }
    }

    const diffRes = await runGit(dirPath, [
      'diff',
      '--no-color',
      '--no-ext-diff',
      '-U0',
      ...relArgs,
      `${resolvedBaseRef}...HEAD`,
      ...pathScope,
    ]);
    if (!diffRes.ok) {
      warnings.push(`${prefixLabel}执行 git diff ${resolvedBaseRef}...HEAD 失败：${diffRes.message}`);
    } else {
      diffMap = parseUnifiedDiffOutput(diffRes.stdout);
    }
  }

  const items: GitChangedFileImpact[] = Array.from(diffMap.values())
    .sort((a, b) => a.filePath.localeCompare(b.filePath))
    .map((entry) => ({
      filePath: alias ? joinMemberRelPath(alias, entry.filePath) : entry.filePath,
      status: entry.status,
      ranges: entry.ranges,
      ...(alias ? { memberAlias: alias } : {}),
    }));

  return { isGitRepo: true, baseRef: resolvedBaseRef, items, warnings };
}

/**
 * 采集单仓或 `group:<id>` 多文件夹组合项目在指定模式下的 Git 改动文件及精准行区间：
 * - 非 Git 成员或单提交仓库均优雅降级并附带 `warnings`，绝不抛出阻塞异常；
 * - 组合项目自动拼接 `<alias>/` 虚拟前缀并记录 `memberAlias`。
 */
export async function collectGitChangedRanges(
  repoPath: string,
  mode: GitImpactMode = 'working',
  baseBranch?: string,
  members?: ResolvedGroupMember[],
): Promise<CollectedGitChanges> {
  const warnings: string[] = [];
  const allItems: GitChangedFileImpact[] = [];
  let gitRepoCount = 0;
  let resolvedBaseRef: string | undefined;

  const targets =
    members && members.length > 0
      ? members.map((m) => ({ alias: m.alias, dirPath: m.realPath, exists: m.exists, rawPath: m.rawPath }))
      : [{ alias: '', dirPath: repoPath, exists: true, rawPath: repoPath }];

  for (const target of targets) {
    if (!target.exists) {
      warnings.push(`成员目录不存在，已跳过：${target.alias}（${target.rawPath}）`);
      continue;
    }
    const res = await collectSingleTargetChanges(target.dirPath, target.alias, mode, baseBranch);
    if (res.isGitRepo) gitRepoCount += 1;
    if (res.baseRef && !resolvedBaseRef) resolvedBaseRef = res.baseRef;
    warnings.push(...res.warnings);
    allItems.push(...res.items);
  }

  let truncated = false;
  let changedFiles = allItems;
  if (allItems.length > MAX_CHANGED_FILES_TRACKED) {
    changedFiles = allItems.slice(0, MAX_CHANGED_FILES_TRACKED);
    truncated = true;
    warnings.push(
      `本次改动文件共 ${allItems.length} 个，已按上限截取前 ${MAX_CHANGED_FILES_TRACKED} 个文件进行分析`,
    );
  }

  return {
    repoPath,
    isGitRepo: gitRepoCount > 0,
    mode,
    ...(resolvedBaseRef ? { baseRef: resolvedBaseRef } : {}),
    changedFiles,
    warnings,
    truncated,
  };
}

// ============================================================================
// 三层双向 Git 改动影响面分析引擎（文件/符号/调用链 → 功能路线 → 业务主线）
// ============================================================================

/** 受限并发任务池，避免大 diff 时瞬时触发过多图谱查询 */
async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= items.length) break;
      results[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
  return results;
}

/** 从邻域图提取 1 跳直接上游调用方节点（role === 'caller'） */
function extractCallerNodes(graph: GraphPayload | null): Array<{
  uid?: string;
  name: string;
  kind?: string;
  filePath?: string;
  startLine?: number;
}> {
  if (!graph || !Array.isArray(graph.nodes)) return [];
  const callers: Array<{
    uid?: string;
    name: string;
    kind?: string;
    filePath?: string;
    startLine?: number;
  }> = [];
  for (const node of graph.nodes) {
    if (node.role !== 'caller') continue;
    const name = node.label?.trim();
    if (!name) continue;
    callers.push({
      ...(node.symbolUid ? { uid: node.symbolUid } : {}),
      name,
      ...(node.kind ? { kind: node.kind } : {}),
      ...(node.filePath ? { filePath: normalizeGitRelPath(node.filePath) } : {}),
      ...(typeof node.startLine === 'number' && node.startLine > 0 ? { startLine: node.startLine } : {}),
    });
  }
  return callers;
}

/** 构造用于跨层匹配的「文件路径::小写符号名」复合键 */
function buildFileSymbolKey(filePath: string | undefined, symbolName: string | undefined): string {
  const fp = normalizeGitRelPath(filePath);
  const sym = symbolName?.trim().toLowerCase();
  if (!fp || !sym) return '';
  return `${fp}::${sym}`;
}

/** 构造兼容后缀匹配（不依赖精确路径前缀）的符号名判定函数 */
function matchesFileAndSymbol(
  fileA: string | undefined,
  nameA: string | undefined,
  fileB: string | undefined,
  nameB: string | undefined,
): boolean {
  const na = nameA?.trim().toLowerCase();
  const nb = nameB?.trim().toLowerCase();
  if (!na || !nb || na !== nb) return false;
  if (!fileA || !fileB) return false;
  return isSameGitRelPath(fileA, fileB);
}

/** 检查单个 `codeRef` 是否被改动文件与精准行区间命中（兼容无行号回退） */
function isCodeRefDirectlyHit(
  ref: BusinessCodeRef,
  changedFileByPath: Map<string, GitChangedFileImpact>,
): GitChangedFileImpact | null {
  const normRefFile = normalizeGitRelPath(ref.filePath);
  if (!normRefFile) return null;

  let matchedFile = changedFileByPath.get(normRefFile) ?? null;
  if (!matchedFile) {
    for (const candidate of changedFileByPath.values()) {
      if (isSameGitRelPath(candidate.filePath, normRefFile)) {
        matchedFile = candidate;
        break;
      }
    }
  }
  if (!matchedFile) return null;

  if (matchedFile.status === 'deleted' || matchedFile.status === 'added' || matchedFile.status === 'untracked') {
    return matchedFile;
  }
  if (matchedFile.ranges.length === 0) {
    return matchedFile;
  }
  if (typeof ref.line === 'number' && ref.line > 0) {
    const win = buildCodeRefWindow(ref.line);
    return doesRangeIntersectAny(win, matchedFile.ranges) ? matchedFile : null;
  }
  // 缺少行号时保守按同文件命中
  return matchedFile;
}

/**
 * 执行三层双向 Git 改动影响面分析：
 * 1. 第一层（文件 / 符号 / 1~2 跳上游调用方 / 接口路由）；
 * 2. 第二层（受波及的功能路线卡片与具体步骤）；
 * 3. 第三层（沿 linkedFlowIds 与直挂 codeRefs 向上冒泡至整体业务主线与环节节点）。
 */
export async function analyzeGitImpact(params: AnalyzeGitImpactParams): Promise<GitImpactResult> {
  const {
    repoPath,
    mode = 'working',
    baseBranch,
    engine,
    flowStore,
    members,
    maxFiles = MAX_SYMBOL_LOOKUP_FILES,
    maxSymbols = MAX_CHANGED_SYMBOLS,
  } = params;

  const collected = await collectGitChangedRanges(repoPath, mode, baseBranch, members);
  const warnings = [...collected.warnings];
  let truncated = collected.truncated;

  if (!collected.isGitRepo || collected.changedFiles.length === 0) {
    return {
      repoPath,
      isGitRepo: collected.isGitRepo,
      mode: collected.mode,
      ...(collected.baseRef ? { baseRef: collected.baseRef } : {}),
      summary: {
        changedFiles: collected.changedFiles.length,
        affectedSymbols: 0,
        affectedRoutes: 0,
        affectedFlows: 0,
        affectedJourneys: 0,
      },
      changedFiles: collected.changedFiles,
      affectedSymbols: [],
      affectedRoutes: [],
      affectedFlows: [],
      affectedJourneys: [],
      ...(warnings.length > 0 ? { warnings } : {}),
      ...(truncated ? { truncated } : {}),
    };
  }

  const changedFileByPath = new Map<string, GitChangedFileImpact>();
  for (const cf of collected.changedFiles) {
    changedFileByPath.set(cf.filePath, cf);
  }

  // --------------------------------------------------------------------------
  // 第一层：文件符号定位、1~2 跳上游调用链追踪与受波及路由匹配
  // --------------------------------------------------------------------------
  const filesForSymbolLookup = collected.changedFiles
    .filter((f) => f.status !== 'untracked')
    .slice(0, maxFiles);
  if (collected.changedFiles.length > maxFiles) {
    truncated = true;
    warnings.push(`符号分析仅扫描前 ${maxFiles} 个改动文件，其余文件按路径直接匹配路由与功能路线`);
  }

  // 并行拉取代码路由目录与各改动文件内符号列表（未建索引时优雅降级）
  const [catalog, fileSymbolLists] = await Promise.all([
    engine
      .getCodeCatalog(repoPath)
      .catch(async () => (engine.getRouteCatalog ? engine.getRouteCatalog(repoPath).catch(() => null) : null)),
    mapWithConcurrency(filesForSymbolLookup, FILE_LOOKUP_CONCURRENCY, async (cf) => {
      const hits = await engine.getFileSymbols(repoPath, cf.filePath, false).catch(() => null);
      return { cf, hits };
    }),
  ]);

  const rawChangedSymbols: Array<{ sym: SymbolHit; cf: GitChangedFileImpact }> = [];
  const seenSymbolUid = new Set<string>();
  let unindexedHintAdded = false;

  for (const { cf, hits } of fileSymbolLists) {
    if (hits === null) {
      if (!unindexedHintAdded) {
        unindexedHintAdded = true;
        warnings.push('项目代码图谱索引不可用或尚未建立，符号与调用链分析已降级跳过');
      }
      continue;
    }
    if (hits.length === 0) continue;

    const matchedInFile: SymbolHit[] = [];
    for (const sym of hits) {
      if (cf.status === 'deleted') {
        matchedInFile.push(sym);
        continue;
      }
      if (typeof sym.startLine === 'number' && sym.startLine > 0) {
        const endLine =
          typeof sym.endLine === 'number' && sym.endLine >= sym.startLine
            ? sym.endLine
            : sym.startLine;
        if (cf.ranges.length === 0 || doesRangeIntersectAny({ startLine: sym.startLine, endLine }, cf.ranges)) {
          matchedInFile.push(sym);
        }
      } else if (sym.kind === 'Route') {
        // Route 节点在部分索引中不带 startLine，保留供路由层交叉核对
        matchedInFile.push(sym);
      }
    }

    // 若同文件内已精确命中 Function/Method，过滤掉外层包裹的 Class/Interface，避免拉出全类无关调用方
    const hasSpecificCallable = matchedInFile.some(
      (s) => s.kind === 'Function' || s.kind === 'Method',
    );
    const refined = hasSpecificCallable
      ? matchedInFile.filter((s) => s.kind !== 'Class' && s.kind !== 'Interface')
      : matchedInFile;

    for (const sym of refined) {
      if (seenSymbolUid.has(sym.uid)) continue;
      seenSymbolUid.add(sym.uid);
      rawChangedSymbols.push({ sym, cf });
    }
  }

  let symbolsToExpand = rawChangedSymbols;
  if (rawChangedSymbols.length > maxSymbols) {
    symbolsToExpand = rawChangedSymbols.slice(0, maxSymbols);
    truncated = true;
    warnings.push(`直接改动符号共 ${rawChangedSymbols.length} 个，已截取前 ${maxSymbols} 个展开上游调用链`);
  }

  // 缓存单跳 neighborhood 查询，避免多符号共享调用方时重复查图谱
  const neighborhoodCache = new Map<string, Promise<GraphPayload | null>>();
  const fetchNeighborhood = (target: { uid?: string; name?: string; filePath?: string }) => {
    const cacheKey = target.uid || buildFileSymbolKey(target.filePath, target.name);
    if (!cacheKey) return Promise.resolve(null);
    let pending = neighborhoodCache.get(cacheKey);
    if (!pending) {
      pending = engine
        .getSymbolGraph(repoPath, target, {
          viewMode: 'neighborhood',
          includeTests: false,
          deferImpact: true,
        })
        .catch(() => null);
      neighborhoodCache.set(cacheKey, pending);
    }
    return pending;
  };

  // 第 1 跳上游调用方查询
  const hop1Results = await mapWithConcurrency(
    symbolsToExpand,
    SYMBOL_LOOKUP_CONCURRENCY,
    async ({ sym, cf }) => {
      const graph = await fetchNeighborhood({
        uid: sym.uid,
        name: sym.name,
        filePath: sym.filePath,
      });
      const hop1Callers = extractCallerNodes(graph);
      return { sym, cf, hop1Callers };
    },
  );

  // 收集去重后的第 1 跳调用方，继续向外追第 2 跳（严格限额保护）
  const hop2Targets: Array<{ uid: string; name: string; filePath?: string }> = [];
  const seenHop2Uid = new Set<string>();
  for (const item of hop1Results) {
    for (const c of item.hop1Callers.slice(0, 5)) {
      if (!c.uid || seenSymbolUid.has(c.uid) || seenHop2Uid.has(c.uid)) continue;
      seenHop2Uid.add(c.uid);
      hop2Targets.push({ uid: c.uid, name: c.name, filePath: c.filePath });
      if (hop2Targets.length >= MAX_HOP2_CALLER_LOOKUPS) break;
    }
    if (hop2Targets.length >= MAX_HOP2_CALLER_LOOKUPS) break;
  }

  const hop2CallerMap = new Map<
    string,
    Array<{ uid?: string; name: string; kind?: string; filePath?: string; startLine?: number }>
  >();
  await mapWithConcurrency(hop2Targets, SYMBOL_LOOKUP_CONCURRENCY, async (target) => {
    const graph = await fetchNeighborhood(target);
    hop2CallerMap.set(target.uid, extractCallerNodes(graph));
  });

  // 汇总每个改动符号及其 1~2 跳上游调用方，并建立用于路由与业务层反查的索引集合
  const affectedSymbols: GitAffectedSymbolImpact[] = [];
  const allImpactedCallers: Array<{
    uid?: string;
    name: string;
    filePath?: string;
    sourceSymbolName: string;
  }> = [];
  const affectedSymbolUidSet = new Set<string>();
  const callerUidSet = new Set<string>();

  for (const { sym, cf, hop1Callers } of hop1Results) {
    affectedSymbolUidSet.add(sym.uid);
    if (!cf.affectedSymbolUids) cf.affectedSymbolUids = [];
    cf.affectedSymbolUids.push(sym.uid);

    const callers: GitAffectedSymbolImpact['callers'] = [];
    const seenCallerKey = new Set<string>();

    for (const c1 of hop1Callers) {
      const k1 = c1.uid || buildFileSymbolKey(c1.filePath, c1.name) || c1.name;
      if (seenCallerKey.has(k1)) continue;
      seenCallerKey.add(k1);
      callers.push({ ...c1, hop: 1 });
      if (c1.uid) callerUidSet.add(c1.uid);
      allImpactedCallers.push({
        uid: c1.uid,
        name: c1.name,
        filePath: c1.filePath,
        sourceSymbolName: sym.name,
      });

      if (c1.uid && callers.length < MAX_CALLERS_PER_SYMBOL) {
        for (const c2 of hop2CallerMap.get(c1.uid) || []) {
          const k2 = c2.uid || buildFileSymbolKey(c2.filePath, c2.name) || c2.name;
          if (seenCallerKey.has(k2) || k2 === sym.uid) continue;
          seenCallerKey.add(k2);
          callers.push({ ...c2, hop: 2 });
          if (c2.uid) callerUidSet.add(c2.uid);
          allImpactedCallers.push({
            uid: c2.uid,
            name: c2.name,
            filePath: c2.filePath,
            sourceSymbolName: sym.name,
          });
          if (callers.length >= MAX_CALLERS_PER_SYMBOL) break;
        }
      }
      if (callers.length >= MAX_CALLERS_PER_SYMBOL) break;
    }

    affectedSymbols.push({
      uid: sym.uid,
      name: sym.name,
      kind: sym.kind,
      filePath: normalizeGitRelPath(sym.filePath),
      ...(sym.startLine ? { startLine: sym.startLine } : {}),
      ...(sym.endLine ? { endLine: sym.endLine } : {}),
      reason:
        cf.status === 'deleted'
          ? '所属源码文件被删除'
          : cf.status === 'added'
            ? '所属源码文件为本次新增'
            : '函数/符号行区间直接命中本次改动',
      callers,
    });
  }

  // 匹配受波及的接口路由（直接处理文件改动 + 上游调用链传导向路由 handler/consumers）
  const affectedRoutes: GitAffectedRouteImpact[] = [];
  const routes: RouteSummary[] = catalog?.routes || [];
  const routeKeysBySymbol = new Map<string, Set<string>>();
  const recordRouteForSymbol = (symKey: string, routeName: string) => {
    if (!symKey) return;
    let set = routeKeysBySymbol.get(symKey);
    if (!set) {
      set = new Set<string>();
      routeKeysBySymbol.set(symKey, set);
    }
    set.add(routeName);
  };

  for (const route of routes) {
    const handlerPath = normalizeGitRelPath(route.handler);
    const reasonSet = new Set<string>();
    const matchedSymbolNames = new Set<string>();

    // 1. 直接对比路由处理文件与改动区间/改动符号
    const directCf = changedFileByPath.get(handlerPath);
    if (directCf) {
      const fnInAffected = route.fnName
        ? affectedSymbols.find((s) => matchesFileAndSymbol(s.filePath, s.name, handlerPath, route.fnName))
        : undefined;
      if (fnInAffected) {
        reasonSet.add(`路由处理器 ${fnInAffected.name} 直接命中改动区间`);
        matchedSymbolNames.add(fnInAffected.name);
        recordRouteForSymbol(fnInAffected.uid, route.route);
      } else if (
        directCf.status === 'deleted' ||
        directCf.status === 'added' ||
        directCf.ranges.length === 0
      ) {
        reasonSet.add(`路由所在文件 ${handlerPath} 发生${directCf.status === 'deleted' ? '删除' : '新增/变更'}`);
      } else if (typeof route.line === 'number' && route.line > 0) {
        const routeWindow: GitChangedRange = {
          startLine: Math.max(1, route.line - 2),
          endLine: route.line + 25,
        };
        if (doesRangeIntersectAny(routeWindow, directCf.ranges)) {
          reasonSet.add(`路由定义行附近（${handlerPath}:${route.line}）直接被修改`);
        }
      } else if (!route.fnName) {
        reasonSet.add(`路由定义文件 ${handlerPath} 被修改`);
      }
    }

    // 2. 通过 1~2 跳上游调用链匹配路由处理器或前端 API 消费方
    for (const c of allImpactedCallers) {
      if (route.fnName && matchesFileAndSymbol(c.filePath, c.name, handlerPath, route.fnName)) {
        reasonSet.add(`上游调用链命中路由入口 ${route.fnName}（因 ${c.sourceSymbolName} 改动）`);
        matchedSymbolNames.add(c.sourceSymbolName);
      }
      for (const consumer of route.consumers || []) {
        if (matchesFileAndSymbol(c.filePath, c.name, consumer.filePath, consumer.name)) {
          reasonSet.add(`消费方组件/函数 ${consumer.name} 受改动调用链波及`);
          matchedSymbolNames.add(c.sourceSymbolName);
        }
      }
    }

    // 3. 若改动符号本身就是路由消费方（例如页面/表单直接调用 frontend_api）
    for (const s of affectedSymbols) {
      for (const consumer of route.consumers || []) {
        if (matchesFileAndSymbol(s.filePath, s.name, consumer.filePath, consumer.name)) {
          reasonSet.add(`调用方 ${s.name} 直接命中改动区间`);
          matchedSymbolNames.add(s.name);
          recordRouteForSymbol(s.uid, route.route);
        }
      }
    }

    if (reasonSet.size > 0) {
      affectedRoutes.push({
        route: route.route,
        handler: handlerPath,
        ...(route.method ? { method: route.method } : {}),
        ...(route.fnName ? { fnName: route.fnName } : {}),
        ...(route.line ? { line: route.line } : {}),
        ...(route.routeKind ? { routeKind: route.routeKind } : {}),
        ...(route.framework ? { framework: route.framework } : {}),
        ...(route.pairedBackendRoute ? { pairedBackendRoute: route.pairedBackendRoute } : {}),
        ...(route.pairedFrontendApis?.length ? { pairedFrontendApis: route.pairedFrontendApis } : {}),
        reasons: Array.from(reasonSet),
        ...(matchedSymbolNames.size > 0 ? { matchedSymbols: Array.from(matchedSymbolNames) } : {}),
      });
    }
  }

  for (const sym of affectedSymbols) {
    const routeSet = routeKeysBySymbol.get(sym.uid);
    if (routeSet && routeSet.size > 0) {
      sym.impactedRoutes = Array.from(routeSet);
    }
  }

  // --------------------------------------------------------------------------
  // 第二层：结合 flowStore.findFlowsByCodeRefs 与精确文件/行区间匹配功能路线
  // --------------------------------------------------------------------------
  const codeRefQueries: Array<{ symbolUid?: string; symbolName?: string; filePath?: string }> = [];
  const seenQueryKey = new Set<string>();
  const pushQuery = (q: { symbolUid?: string; symbolName?: string; filePath?: string }) => {
    const key = `${q.symbolUid || ''}|${q.symbolName || ''}|${q.filePath || ''}`;
    if (seenQueryKey.has(key)) return;
    seenQueryKey.add(key);
    codeRefQueries.push(q);
  };
  for (const sym of affectedSymbols) {
    pushQuery({ symbolUid: sym.uid, symbolName: sym.name, filePath: sym.filePath });
  }
  for (const caller of allImpactedCallers) {
    pushQuery({ symbolUid: caller.uid, symbolName: caller.name, filePath: caller.filePath });
  }

  const [refHits, allFlows, allJourneys] = await Promise.all([
    codeRefQueries.length > 0
      ? flowStore.findFlowsByCodeRefs(repoPath, codeRefQueries).catch(() => [])
      : Promise.resolve([]),
    flowStore.listFlows(repoPath).catch(() => []),
    flowStore.listJourneys(repoPath).catch(() => []),
  ]);

  const refHitByFlowId = new Map<string, LinkedBusinessFlowRef[]>();
  for (const hit of refHits) {
    const arr = refHitByFlowId.get(hit.flowId) ?? [];
    arr.push(hit);
    refHitByFlowId.set(hit.flowId, arr);
  }

  // 判断单个 codeRef 是否通过符号、上游调用方或直接文件/行区间受波及
  const matchCodeRefImpact = (ref: BusinessCodeRef): { filePath?: string; reason?: string } | null => {
    if (ref.symbolUid && (affectedSymbolUidSet.has(ref.symbolUid) || callerUidSet.has(ref.symbolUid))) {
      return {
        filePath: normalizeGitRelPath(ref.filePath),
        reason: `符号 ${ref.symbolName} 命中本次改动或上游调用链`,
      };
    }
    for (const s of affectedSymbols) {
      if (matchesFileAndSymbol(s.filePath, s.name, ref.filePath, ref.symbolName)) {
        return {
          filePath: s.filePath,
          reason: `改动符号 ${s.name} 直接关联步骤锚点`,
        };
      }
    }
    for (const c of allImpactedCallers) {
      if (matchesFileAndSymbol(c.filePath, c.name, ref.filePath, ref.symbolName)) {
        return {
          filePath: normalizeGitRelPath(ref.filePath),
          reason: `上游调用方 ${c.name}（因 ${c.sourceSymbolName} 改动）波及步骤锚点`,
        };
      }
    }
    const directCf = isCodeRefDirectlyHit(ref, changedFileByPath);
    if (directCf) {
      return {
        filePath: directCf.filePath,
        reason: `步骤锚点文件 ${directCf.filePath}${ref.line ? `:${ref.line}` : ''} 命中改动行区间`,
      };
    }
    return null;
  };

  const affectedFlows: GitAffectedFlowImpact[] = [];
  const affectedFlowById = new Map<string, GitAffectedFlowImpact>();

  for (const flow of allFlows) {
    const matchedStepIdSet = new Set<string>();
    const matchedStepTitles: string[] = [];
    const matchedFileSet = new Set<string>();
    const reasonSet = new Set<string>();

    // 1. 纳入 findFlowsByCodeRefs 命中的步骤/骨架
    for (const hit of refHitByFlowId.get(flow.id) || []) {
      if (hit.stepId) {
        if (!matchedStepIdSet.has(hit.stepId)) {
          matchedStepIdSet.add(hit.stepId);
          if (hit.stepTitle) matchedStepTitles.push(hit.stepTitle);
        }
        reasonSet.add(`步骤「${hit.stepTitle}」关联受波及符号`);
      } else {
        reasonSet.add('骨架入口锚点关联受波及符号');
      }
    }

    // 2. 逐步骤核对 codeRefs 的精准文件与行区间
    for (const step of flow.steps) {
      let stepMatched = false;
      for (const ref of step.codeRefs || []) {
        const hit = matchCodeRefImpact(ref);
        if (!hit) continue;
        stepMatched = true;
        if (hit.filePath) matchedFileSet.add(hit.filePath);
        if (hit.reason) reasonSet.add(hit.reason);
      }
      if (stepMatched && !matchedStepIdSet.has(step.id)) {
        matchedStepIdSet.add(step.id);
        matchedStepTitles.push(step.title);
      }
    }

    // 3. 核对骨架入口 entryRefs
    for (const ref of flow.entryRefs || []) {
      const hit = matchCodeRefImpact(ref);
      if (!hit) continue;
      if (hit.filePath) matchedFileSet.add(hit.filePath);
      if (hit.reason) reasonSet.add(hit.reason);
    }

    if (reasonSet.size > 0) {
      const domainPath =
        Array.isArray(flow.domainPath) && flow.domainPath.length > 0
          ? flow.domainPath
          : ['未分组业务'];
      const flowImpact: GitAffectedFlowImpact = {
        flowId: flow.id,
        title: flow.title,
        domainPath,
        detailLevel:
          flow.detailLevel ?? (flow.steps.length === 0 ? 'outline' : 'detailed'),
        ...(flow.triggerKind ? { triggerKind: flow.triggerKind } : {}),
        matchedStepIds: Array.from(matchedStepIdSet),
        ...(matchedStepTitles.length > 0 ? { matchedStepTitles } : {}),
        matchedFiles: Array.from(matchedFileSet),
        reasons: Array.from(reasonSet),
      };
      affectedFlows.push(flowImpact);
      affectedFlowById.set(flow.id, flowImpact);

      for (const fp of flowImpact.matchedFiles) {
        const cf = changedFileByPath.get(fp);
        if (cf) {
          if (!cf.affectedFlowIds) cf.affectedFlowIds = [];
          if (!cf.affectedFlowIds.includes(flow.id)) cf.affectedFlowIds.push(flow.id);
        }
      }
    }
  }

  // --------------------------------------------------------------------------
  // 第三层：沿 linkedFlowIds 与节点直挂 codeRefs 向上冒泡至整体业务路线
  // --------------------------------------------------------------------------
  const affectedJourneys: GitAffectedJourneyImpact[] = [];

  for (const journey of allJourneys) {
    const matchedNodeIds: string[] = [];
    const matchedNodes: GitAffectedJourneyNode[] = [];
    const linkedFlowIdSet = new Set<string>();
    const reasonSet = new Set<string>();

    for (const node of journey.nodes) {
      const nodeLinkedFlows: string[] = [];
      const nodeMatchedFiles = new Set<string>();

      for (const fid of node.linkedFlowIds || []) {
        const affectedFlow = affectedFlowById.get(fid);
        if (affectedFlow) {
          nodeLinkedFlows.push(fid);
          linkedFlowIdSet.add(fid);
          reasonSet.add(`节点「${node.title}」关联的功能「${affectedFlow.title}」受本次改动影响`);
        }
      }

      for (const ref of node.codeRefs || []) {
        const hit = matchCodeRefImpact(ref);
        if (!hit) continue;
        if (hit.filePath) nodeMatchedFiles.add(hit.filePath);
        reasonSet.add(`节点「${node.title}」直挂源码受改动波及（${hit.reason || ref.filePath}）`);
      }

      if (nodeLinkedFlows.length > 0 || nodeMatchedFiles.size > 0) {
        matchedNodeIds.push(node.id);
        matchedNodes.push({
          nodeId: node.id,
          title: node.title,
          laneId: node.laneId,
          ...(nodeLinkedFlows.length > 0 ? { linkedFlowIds: nodeLinkedFlows } : {}),
          ...(nodeMatchedFiles.size > 0 ? { matchedFiles: Array.from(nodeMatchedFiles) } : {}),
        });
      }
    }

    if (matchedNodeIds.length > 0) {
      affectedJourneys.push({
        journeyId: journey.id,
        title: journey.title,
        category: journey.category,
        ...(journey.entityName ? { entityName: journey.entityName } : {}),
        matchedNodeIds,
        matchedNodes,
        linkedFlowIds: Array.from(linkedFlowIdSet),
        reasons: Array.from(reasonSet),
      });
    }
  }

  return {
    repoPath,
    isGitRepo: true,
    mode: collected.mode,
    ...(collected.baseRef ? { baseRef: collected.baseRef } : {}),
    summary: {
      changedFiles: collected.changedFiles.length,
      affectedSymbols: affectedSymbols.length,
      affectedRoutes: affectedRoutes.length,
      affectedFlows: affectedFlows.length,
      affectedJourneys: affectedJourneys.length,
    },
    changedFiles: collected.changedFiles,
    affectedSymbols,
    affectedRoutes,
    affectedFlows,
    affectedJourneys,
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(truncated ? { truncated } : {}),
  };
}
