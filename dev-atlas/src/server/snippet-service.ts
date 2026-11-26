import fs from 'node:fs/promises';
import path from 'node:path';
import type { CodeSnippetResult } from '../shared/protocol.js';
import {
  joinMemberRelPath,
  type ResolvedGroupMember,
  resolveMemberAbsFile,
  splitGroupRelPath,
} from './workspace-resolver.js';

const MAX_SNIPPET_LINES = 180;

/** 根据文件后缀推断基础语言标签 */
function detectLanguage(relPath: string): string {
  const ext = path.extname(relPath).toLowerCase();
  const map: Record<string, string> = {
    '.ts': 'typescript',
    '.tsx': 'tsx',
    '.mts': 'typescript',
    '.cts': 'typescript',
    '.js': 'javascript',
    '.jsx': 'jsx',
    '.mjs': 'javascript',
    '.cjs': 'javascript',
    '.vue': 'vue',
    '.py': 'python',
    '.go': 'go',
    '.java': 'java',
    '.kt': 'kotlin',
    '.rs': 'rust',
    '.rb': 'ruby',
    '.php': 'php',
    '.cs': 'csharp',
    '.cpp': 'cpp',
    '.cc': 'cpp',
    '.c': 'c',
    '.h': 'c',
    '.swift': 'swift',
    '.dart': 'dart',
    '.sql': 'sql',
    '.json': 'json',
    '.md': 'markdown',
    '.yaml': 'yaml',
    '.yml': 'yaml',
  };
  return map[ext] || 'text';
}

/**
 * 安全校验并读取项目内的源码片段：
 * 1. 严格使用 realpath 校验目标文件处于项目根目录内部，拦截 `..` 与符号链接越界读取；
 * 2. 若未指定行号范围，默认截取文件前段或以 targetLine 为中心的上下文窗口，控制单次载荷体积。
 */
export async function readCodeSnippet(
  repoPath: string,
  rawFilePath: string,
  options?: {
    targetLine?: number;
    startLine?: number;
    endLine?: number;
    contextLines?: number;
  },
): Promise<CodeSnippetResult> {
  const realRoot = await fs.realpath(path.resolve(repoPath));
  const candidate = path.isAbsolute(rawFilePath)
    ? path.resolve(rawFilePath)
    : path.resolve(realRoot, rawFilePath);

  // 先检查词法路径，再检查 realpath，确保符号链接也不会逃逸项目目录
  const lexicalRel = path.relative(realRoot, candidate);
  if (!lexicalRel || lexicalRel.startsWith('..') || path.isAbsolute(lexicalRel)) {
    throw new Error(`安全拦截：文件路径越界（${rawFilePath}）`);
  }

  const realTarget = await fs.realpath(candidate);
  const safeRel = path.relative(realRoot, realTarget);
  if (!safeRel || safeRel.startsWith('..') || path.isAbsolute(safeRel)) {
    throw new Error(`安全拦截：禁止读取项目根目录之外的文件（${rawFilePath}）`);
  }

  const stat = await fs.stat(realTarget);
  if (!stat.isFile()) {
    throw new Error(`目标不是可读取的文本文件：${safeRel}`);
  }
  if (stat.size > 2 * 1024 * 1024) {
    throw new Error(`文件过大（超过 2 MB），暂不支持片段预览：${safeRel}`);
  }

  const raw = await fs.readFile(realTarget, 'utf8');
  if (raw.includes('\u0000')) {
    throw new Error(`检测到二进制文件，暂不支持预览：${safeRel}`);
  }

  const lines = raw.split(/\r?\n/);
  const totalLines = lines.length;

  let startLine = 1;
  let endLine = Math.min(totalLines, MAX_SNIPPET_LINES);

  if (typeof options?.startLine === 'number' && options.startLine > 0) {
    startLine = Math.min(totalLines, Math.trunc(options.startLine));
    const requestedEnd =
      typeof options.endLine === 'number' && options.endLine >= startLine
        ? Math.trunc(options.endLine)
        : startLine + 80;
    endLine = Math.min(totalLines, requestedEnd, startLine + MAX_SNIPPET_LINES - 1);
  } else if (typeof options?.targetLine === 'number' && options.targetLine > 0) {
    const center = Math.min(totalLines, Math.trunc(options.targetLine));
    const radius = Math.max(10, Math.min(80, options.contextLines ?? 35));
    startLine = Math.max(1, center - radius);
    endLine = Math.min(totalLines, center + radius, startLine + MAX_SNIPPET_LINES - 1);
  }

  const slice = lines.slice(startLine - 1, endLine).join('\n');
  const relPosix = safeRel.split(path.sep).join('/');

  return {
    repoPath: realRoot,
    relPath: relPosix,
    absPath: realTarget,
    startLine,
    endLine,
    totalLines,
    ...(typeof options?.targetLine === 'number' && options.targetLine > 0
      ? { highlightLine: Math.min(totalLines, Math.trunc(options.targetLine)) }
      : {}),
    content: slice,
    language: detectLanguage(relPosix),
  };
}

/**
 * 在组合项目（多文件夹）内安全读取带 `<alias>/` 前缀的源码片段，
 * 保留真实磁盘 `absPath`，并将返回的 `repoPath` 保持为组合标识、`relPath` 保留成员前缀。
 */
export async function readCodeSnippetInGroup(
  groupRef: string,
  members: ResolvedGroupMember[],
  rawFilePath: string,
  options?: {
    targetLine?: number;
    startLine?: number;
    endLine?: number;
    contextLines?: number;
  },
): Promise<CodeSnippetResult> {
  // 优先按 <alias>/<innerPath> 拆分；若传入了成员内绝对路径则用 resolveMemberAbsFile 自动匹配
  let member: ResolvedGroupMember;
  let innerRelPath: string;
  if (path.isAbsolute(rawFilePath.trim())) {
    const matched = await resolveMemberAbsFile(members, rawFilePath);
    if (!matched) {
      throw new Error(`安全拦截：文件路径不属于组合项目任何成员目录（${rawFilePath}）`);
    }
    member = matched.member;
    innerRelPath = path.relative(member.realPath, matched.absPath).split(path.sep).join('/');
  } else {
    const split = splitGroupRelPath(members, rawFilePath);
    if (!split.innerRelPath) {
      throw new Error(`目标不是可读取的文本文件：${split.member.alias}`);
    }
    member = split.member;
    innerRelPath = split.innerRelPath;
  }

  const snippet = await readCodeSnippet(member.realPath, innerRelPath, options);
  return {
    ...snippet,
    repoPath: groupRef,
    relPath: joinMemberRelPath(member.alias, snippet.relPath),
  };
}
