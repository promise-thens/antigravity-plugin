import fs from 'node:fs/promises';
import path from 'node:path';
import type { BackgroundEntry, RouteSummary } from '../shared/protocol.js';
import { SKIP_DIR_NAMES } from './frontend-routes.js';
import { normalizeApiPath } from './fullstack-routes.js';

/** 仓库高密度元数据文件类别（对齐 Roadmap P3-4 约定，后续在 3C 同步至 protocol.ts） */
export type MetadataFileKind = 'openapi' | 'schema' | 'sql' | 'mapper' | 'router';

/** 仓库高密度元数据文件索引条目 */
export interface MetadataFileEntry {
  /** 相对于项目根目录的 POSIX 路径（组合项目带 `<alias>/` 前缀） */
  path: string;
  /** 元数据文件分类 */
  kind: MetadataFileKind;
  /** 面向 AI 与用户的简短类别说明 */
  label?: string;
}

/** 组合项目成员精简信息（与 ResolvedGroupMember 结构兼容） */
export interface MetadataScanMember {
  alias: string;
  realPath: string;
  exists: boolean;
}

const MAX_ADAPTER_FILES = 1500;
const MAX_ADAPTER_FILE_BYTES = 512 * 1024;
const MAX_METADATA_FILES = 80;
const MAX_META_WALK_DIRS = 2500;

/** 元数据与多栈扫描统一跳过的噪音/虚拟环境目录 */
const ADAPTER_SKIP_DIRS = new Set([
  ...SKIP_DIR_NAMES,
  'venv',
  '.venv',
  'env',
  '.tox',
  '.pytest_cache',
  '.mypy_cache',
  '__mocks__',
  'coverage',
  '.turbo',
  '.cache',
]);

/** NestJS 方法装饰器到 HTTP 动词的映射表 */
const NEST_HTTP_DECORATORS: Record<string, string> = {
  Get: 'GET',
  Post: 'POST',
  Put: 'PUT',
  Delete: 'DELETE',
  Patch: 'PATCH',
  All: 'ALL',
  Head: 'HEAD',
  Options: 'OPTIONS',
};

/** NestJS 后台任务装饰器映射表 */
const NEST_BG_DECORATORS: Record<string, BackgroundEntry['kind']> = {
  Cron: 'cron',
  EventPattern: 'event',
  MessagePattern: 'event',
};

/** Go Gin / Echo 路由注册方法到 HTTP 动词映射表 */
const GO_HTTP_METHODS: Record<string, string> = {
  GET: 'GET',
  POST: 'POST',
  PUT: 'PUT',
  DELETE: 'DELETE',
  PATCH: 'PATCH',
  HEAD: 'HEAD',
  OPTIONS: 'OPTIONS',
  Any: 'ALL',
};

const JS_TS_CONTROL_WORDS = new Set([
  'if',
  'for',
  'while',
  'switch',
  'catch',
  'return',
  'constructor',
  'typeof',
  'sizeof',
]);

/** 将本地路径统一转为 POSIX `/` 分隔格式 */
function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

/** 根据字符偏移计算 1-based 行号 */
function lineAt(content: string, offset: number): number {
  let line = 1;
  const limit = Math.min(offset, content.length);
  for (let i = 0; i < limit; i += 1) {
    if (content.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

/** 拼接路由前缀与子路径（保持单斜杠分隔，兼容空段） */
function joinRoutePaths(prefix: string, subPath: string): string {
  const a = prefix.trim().replace(/\/+$/, '');
  const b = subPath.trim().replace(/^\/+/, '');
  if (!a && !b) return '/';
  if (!a) return b.startsWith('/') ? b : `/${b}`;
  if (!b) return a.startsWith('/') ? a : `/${a}`;
  const joined = `${a}/${b}`.replace(/\/+/g, '/');
  return joined.startsWith('/') ? joined : `/${joined}`;
}

/**
 * 归一化多栈路由路径为统一配对格式：
 * 1. 先处理 Next.js/Nuxt 的 `[[...slug]]` / `[...slug]` / `[id]` 与 Flask 的 `<int:id>` / `<id>`；
 * 2. 再委托 `normalizeApiPath` 统一 `${id}`、`{id}`、`:id` 为 `{param}` 并清理斜杠。
 */
function normalizeMultiStackPath(rawPath: string): string {
  const preNormalized = rawPath
    .replace(/\[\[\.\.\.[^\]]+\]\]/g, '{param}')
    .replace(/\[\.\.\.[^\]]+\]/g, '{param}')
    .replace(/\[[^\]/]+\]/g, '{param}')
    .replace(/<(?:[A-Za-z_]\w*:)?[A-Za-z_]\w*>/g, '{param}');
  return normalizeApiPath(preNormalized);
}

/** 将 Next.js / Nuxt 文件系统路由片段中的动态参数段转为易读且可归一化的 `{name}` 形式 */
function formatFileRouteSegment(segment: string): string {
  const optionalCatchAll = segment.match(/^\[\[\.\.\.([^\]]+)\]\]$/);
  if (optionalCatchAll) return `{${optionalCatchAll[1].trim() || 'param'}}`;
  const catchAll = segment.match(/^\[\.\.\.([^\]]+)\]$/);
  if (catchAll) return `{${catchAll[1].trim() || 'param'}}`;
  const single = segment.match(/^\[([^\]]+)\]$/);
  if (single) return `{${single[1].trim() || 'param'}}`;
  return segment;
}

/**
 * 剥离源码注释并保持字符偏移与行号完全不变（用空格替换注释正文，保留 `\n`）：
 * 感知字符串/模板字符串/Python 三引号字面量，防止误删 URL 中的 `//` 或 `#`。
 */
function stripCommentsPreserveLines(content: string, lang: 'c_like' | 'py'): string {
  const chars = content.split('');
  const len = chars.length;
  let i = 0;

  const blank = (from: number, to: number) => {
    for (let k = from; k < to; k += 1) {
      if (chars[k] !== '\n' && chars[k] !== '\r') {
        chars[k] = ' ';
      }
    }
  };

  while (i < len) {
    const ch = chars[i];
    const next = chars[i + 1];

    if (lang === 'py') {
      // Python 三引号文档字符串与多行字符串：置空内容并保留换行符，避免 docstring 中的示例代码被误提取
      if (
        (ch === '"' && next === '"' && chars[i + 2] === '"') ||
        (ch === "'" && next === "'" && chars[i + 2] === "'")
      ) {
        const start = i;
        const quote = ch;
        i += 3;
        while (i < len) {
          if (chars[i] === '\\') {
            i += 2;
            continue;
          }
          if (chars[i] === quote && chars[i + 1] === quote && chars[i + 2] === quote) {
            i += 3;
            break;
          }
          i += 1;
        }
        blank(start, i);
        continue;
      }
      if (ch === "'" || ch === '"') {
        const quote = ch;
        i += 1;
        while (i < len) {
          if (chars[i] === '\\') {
            i += 2;
            continue;
          }
          if (chars[i] === quote || chars[i] === '\n') {
            i += 1;
            break;
          }
          i += 1;
        }
        continue;
      }
      if (ch === '#') {
        const start = i;
        while (i < len && chars[i] !== '\n') i += 1;
        blank(start, i);
        continue;
      }
      i += 1;
      continue;
    }

    // JS / TS / Go 字符串与注释
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      i += 1;
      while (i < len) {
        if (chars[i] === '\\' && quote !== '`') {
          i += 2;
          continue;
        }
        if (quote === '`' && chars[i] === '\\') {
          i += 2;
          continue;
        }
        if (chars[i] === quote) {
          i += 1;
          break;
        }
        if ((quote === "'" || quote === '"') && chars[i] === '\n') {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    if (ch === '/' && next === '/') {
      const start = i;
      while (i < len && chars[i] !== '\n') i += 1;
      blank(start, i);
      continue;
    }

    if (ch === '/' && next === '*') {
      const start = i;
      i += 2;
      while (i < len && !(chars[i] === '*' && chars[i + 1] === '/')) i += 1;
      if (i < len) i += 2;
      blank(start, i);
      continue;
    }

    i += 1;
  }

  return chars.join('');
}

/**
 * 读取以 `openParenIdx` 开始的配对括号内部文本（支持嵌套括号、字符串与多行参数）：
 * 返回 `{ args, endIdx }`，`endIdx` 指向右括号后一位。
 */
function readBalancedParenArgs(
  content: string,
  openParenIdx: number,
  lang: 'c_like' | 'py' = 'c_like',
  maxLen = 1600,
): { args: string; endIdx: number } | null {
  if (content[openParenIdx] !== '(') return null;
  const limit = Math.min(content.length, openParenIdx + maxLen);
  let depth = 1;
  let inQuote: "'" | '"' | '`' | '"""' | "'''" | null = null;

  for (let i = openParenIdx + 1; i < limit; i += 1) {
    const ch = content[i];

    if (inQuote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (inQuote === '"""' || inQuote === "'''") {
        if (content.slice(i, i + 3) === inQuote) {
          inQuote = null;
          i += 2;
        }
        continue;
      }
      if (ch === inQuote) inQuote = null;
      continue;
    }

    if (lang === 'py' && (content.startsWith('"""', i) || content.startsWith("'''", i))) {
      inQuote = content.slice(i, i + 3) as '"""' | "'''";
      i += 2;
      continue;
    }

    if (ch === "'" || ch === '"' || (lang === 'c_like' && ch === '`')) {
      inQuote = ch;
      continue;
    }

    if (ch === '(') {
      depth += 1;
      continue;
    }
    if (ch === ')') {
      depth -= 1;
      if (depth === 0) {
        return {
          args: content.slice(openParenIdx + 1, i),
          endIdx: i + 1,
        };
      }
    }
  }
  return null;
}

/** 跳过可选空白，读取紧邻在标识符/装饰器后面的 `( ... )` 参数块 */
function readOptionalCallArgs(
  content: string,
  afterNameIdx: number,
  lang: 'c_like' | 'py' = 'c_like',
): { args: string | undefined; endIdx: number } {
  let i = afterNameIdx;
  while (i < content.length && /[ \t\r\n]/.test(content[i])) i += 1;
  if (content[i] !== '(') return { args: undefined, endIdx: afterNameIdx };
  const parsed = readBalancedParenArgs(content, i, lang);
  if (!parsed) return { args: undefined, endIdx: i + 1 };
  return { args: parsed.args, endIdx: parsed.endIdx };
}

/** 按顶层逗号切分函数实参或数组元素，忽略引号、嵌套括号与大括号 */
function splitTopLevelArgs(text: string): string[] {
  const parts: string[] = [];
  const stack: string[] = [];
  let inQuote: "'" | '"' | '`' | null = null;
  let start = 0;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      inQuote = ch;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      stack.push(ch);
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      stack.pop();
      continue;
    }
    if (stack.length === 0 && ch === ',') {
      parts.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = text.slice(start).trim();
  if (tail || parts.length > 0) parts.push(tail);
  return parts.filter(Boolean);
}

/** 从字面量表达式提取单个或多个字符串（兼容 `'a'` 与 `['a', 'b']`） */
function extractStringLiterals(expr: string): string[] {
  const trimmed = expr.trim();
  if (!trimmed) return [];
  const single = trimmed.match(/^(['"`])((?:\\.|(?!\1).)*)\1$/);
  if (single) return [single[2]];

  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const items = splitTopLevelArgs(trimmed.slice(1, -1));
    const results: string[] = [];
    for (const item of items) {
      const m = item.match(/^(['"`])((?:\\.|(?!\1).)*)\1$/);
      if (m) results.push(m[2]);
    }
    return results;
  }
  return [];
}

// ============================================================================
// 1. NestJS 装饰器路由 & 后台任务适配器
// ============================================================================

/** 解析 NestJS `@Controller(...)` 或 `@Get(...)` 的路径字符串列表 */
function parseNestDecoratorPaths(rawArgs: string | undefined): string[] {
  if (!rawArgs || !rawArgs.trim()) return [''];
  const trimmed = rawArgs.trim();

  // 兼容 @Controller({ path: 'orders', version: '1' }) 对象写法
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    const pathProp = trimmed.match(/\bpath\s*:\s*(\[[^\]]*\]|['"`][^'"`]*['"`])/);
    if (!pathProp) return [''];
    const extracted = extractStringLiterals(pathProp[1]);
    return extracted.length > 0 ? extracted : [''];
  }

  const firstArg = splitTopLevelArgs(trimmed)[0];
  if (!firstArg) return [''];
  const extracted = extractStringLiterals(firstArg);
  return extracted.length > 0 ? extracted : [''];
}

/** 从 NestJS 装饰器结束位置向下跳过其余装饰器，提取目标类方法名 */
function findNextTsMethodName(cleanContent: string, afterDecoratorIdx: number): string | undefined {
  let idx = afterDecoratorIdx;
  const maxScanEnd = Math.min(cleanContent.length, afterDecoratorIdx + 2000);

  while (idx < maxScanEnd) {
    while (idx < maxScanEnd && /\s/.test(cleanContent[idx])) idx += 1;
    if (idx >= maxScanEnd) return undefined;

    // 跳过同方法上的其他装饰器（如 @UseGuards(...) / @ApiOperation({...})）
    if (cleanContent[idx] === '@') {
      idx += 1;
      while (idx < maxScanEnd && /[A-Za-z0-9_$.]/.test(cleanContent[idx])) idx += 1;
      const opt = readOptionalCallArgs(cleanContent, idx, 'c_like');
      idx = opt.endIdx;
      continue;
    }

    const tail = cleanContent.slice(idx, maxScanEnd);
    if (/^(?:export\s+)?(?:abstract\s+)?class\b/.test(tail)) return undefined;

    const methodMatch = tail.match(
      /^(?:(?:public|private|protected|async|static|override|readonly)\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^>\n]*>)?\s*\(/,
    );
    if (methodMatch && !JS_TS_CONTROL_WORDS.has(methodMatch[1])) {
      return methodMatch[1];
    }
    return undefined;
  }

  return undefined;
}

/** 从单个 TS/JS 文件中提取 NestJS `@Controller` 接口与 `@Cron/@EventPattern/@MessagePattern` 后台任务 */
function extractNestJsFromFile(
  relPosix: string,
  content: string,
): { routes: RouteSummary[]; backgroundEntries: BackgroundEntry[] } {
  const hasNestSignal =
    content.includes('@Controller') ||
    content.includes('@Cron') ||
    content.includes('@EventPattern') ||
    content.includes('@MessagePattern');
  if (!hasNestSignal) return { routes: [], backgroundEntries: [] };

  const clean = stripCommentsPreserveLines(content, 'c_like');
  const routes: RouteSummary[] = [];
  const backgroundEntries: BackgroundEntry[] = [];
  const seenRoutes = new Set<string>();

  // 1. 提取所有 @Controller 作用域区间
  const ctrlRe = /@Controller\b/g;
  const ctrlBlocks: Array<{
    prefixes: string[];
    bodyStart: number;
    bodyEnd: number;
  }> = [];
  const ctrlHits: Array<{ index: number; endIdx: number; prefixes: string[] }> = [];

  let cm: RegExpExecArray | null;
  while ((cm = ctrlRe.exec(clean)) !== null) {
    const { args, endIdx } = readOptionalCallArgs(clean, cm.index + cm[0].length, 'c_like');
    ctrlHits.push({
      index: cm.index,
      endIdx,
      prefixes: parseNestDecoratorPaths(args),
    });
  }

  for (let i = 0; i < ctrlHits.length; i += 1) {
    const cur = ctrlHits[i];
    const nextStart = i + 1 < ctrlHits.length ? ctrlHits[i + 1].index : clean.length;
    const slice = clean.slice(cur.endIdx, nextStart);
    const classMatch = /\bclass\s+[A-Za-z_$][\w$]*/.exec(slice);
    if (!classMatch) continue;
    ctrlBlocks.push({
      prefixes: cur.prefixes,
      bodyStart: cur.endIdx + classMatch.index,
      bodyEnd: nextStart,
    });
  }

  // 2. 遍历每个 Controller 类体中的 HTTP 方法装饰器
  const httpRe = /@(Get|Post|Put|Delete|Patch|All|Head|Options)\b/g;
  for (const block of ctrlBlocks) {
    const section = clean.slice(block.bodyStart, block.bodyEnd);
    httpRe.lastIndex = 0;
    let hm: RegExpExecArray | null;
    while ((hm = httpRe.exec(section)) !== null) {
      const decName = hm[1];
      const httpMethod = NEST_HTTP_DECORATORS[decName];
      if (!httpMethod) continue;

      const absOffset = block.bodyStart + hm.index;
      const line = lineAt(content, absOffset);
      const { args, endIdx } = readOptionalCallArgs(clean, absOffset + hm[0].length, 'c_like');
      const subPaths = parseNestDecoratorPaths(args);
      const fnName = findNextTsMethodName(clean, endIdx);

      for (const prefix of block.prefixes) {
        for (const subPath of subPaths) {
          const fullPath = joinRoutePaths(prefix, subPath);
          const routeLabel = `${httpMethod} ${fullPath}`;
          const dedupeKey = `${routeLabel}|${relPosix}|${line}`;
          if (seenRoutes.has(dedupeKey)) continue;
          seenRoutes.add(dedupeKey);

          routes.push({
            route: routeLabel,
            handler: relPosix,
            middleware: [],
            consumers: [],
            flows: [],
            routeKind: 'backend_route',
            framework: 'nestjs',
            method: httpMethod,
            ...(fnName ? { fnName } : {}),
            line,
            normalizedPath: normalizeMultiStackPath(fullPath),
          });
        }
      }
    }
  }

  // 3. 提取 NestJS 定时任务与微服务事件监听入口
  const bgRe = /@(Cron|EventPattern|MessagePattern)\b/g;
  let bm: RegExpExecArray | null;
  while ((bm = bgRe.exec(clean)) !== null) {
    const decName = bm[1];
    const kind = NEST_BG_DECORATORS[decName];
    if (!kind) continue;

    const line = lineAt(content, bm.index);
    const { args, endIdx } = readOptionalCallArgs(clean, bm.index + bm[0].length, 'c_like');
    const fnName = findNextTsMethodName(clean, endIdx);
    const rawTrigger = args?.trim();
    const firstLit = rawTrigger ? extractStringLiterals(splitTopLevelArgs(rawTrigger)[0] || '')[0] : '';

    backgroundEntries.push({
      kind,
      name: fnName || `${path.basename(relPosix)}:${line}`,
      trigger: firstLit ? `@${decName}("${firstLit}")` : rawTrigger ? `@${decName}(${rawTrigger})` : `@${decName}`,
      filePath: relPosix,
      line,
      framework: 'nestjs',
    });
  }

  return { routes, backgroundEntries };
}

// ============================================================================
// 2. Next.js App Router & Nuxt Server Routes 文件约定路由器
// ============================================================================

const NEXT_ROUTE_FILE_RE = /(?:^|\/)(?:src\/)?app\/(.+)\/route\.(?:ts|tsx|js|mjs|cjs)$/i;
const NUXT_ROUTE_FILE_RE = /(?:^|\/)(?:src\/)?server\/(api|routes)\/(.+)\.(?:ts|js|mjs|cjs)$/i;
const NEXT_HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS']);

/** 将 Next.js App Router 的 `app/api/.../route.ts` 与导出函数映射为路由条目 */
function extractNextAppRouteFromFile(relPosix: string, content: string): RouteSummary[] {
  const fileMatch = relPosix.match(NEXT_ROUTE_FILE_RE);
  if (!fileMatch) return [];

  // 剥离 Next.js Route Group `(group)` 目录，并校验首段必须为 `api`
  const segments = fileMatch[1]
    .split('/')
    .filter((seg) => Boolean(seg) && !/^\([^)]+\)$/.test(seg));
  if (segments.length === 0 || segments[0].toLowerCase() !== 'api') return [];

  const routePath = `/${segments.map(formatFileRouteSegment).join('/')}`;
  const normalizedPath = normalizeMultiStackPath(routePath);
  const clean = stripCommentsPreserveLines(content, 'c_like');

  const hits: Array<{ method: string; fnName: string; line: number }> = [];
  const seen = new Set<string>();
  const pushHit = (method: string, fnName: string, offset: number) => {
    const upper = method.toUpperCase();
    if (!NEXT_HTTP_METHODS.has(upper)) return;
    if (seen.has(upper)) return;
    seen.add(upper);
    hits.push({ method: upper, fnName, line: lineAt(content, offset) });
  };

  // export async function GET(...) / export function POST(...)
  const fnExportRe = /\bexport\s+(?:async\s+)?function\s+(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)\b/g;
  let m: RegExpExecArray | null;
  while ((m = fnExportRe.exec(clean)) !== null) {
    pushHit(m[1], m[1], m.index);
  }

  // export const GET = ... / export let POST = ...
  const varExportRe = /\bexport\s+(?:const|let|var)\s+(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)\b\s*=/g;
  while ((m = varExportRe.exec(clean)) !== null) {
    pushHit(m[1], m[1], m.index);
  }

  // export { GET, handler as POST }
  const namedExportRe = /\bexport\s*\{([^}]+)\}/g;
  while ((m = namedExportRe.exec(clean)) !== null) {
    const specs = m[1].split(',');
    for (const spec of specs) {
      const aliasMatch = spec
        .trim()
        .match(/^(?:([A-Za-z_$][\w$]*)\s+as\s+)?(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)$/);
      if (aliasMatch) {
        pushHit(aliasMatch[2], aliasMatch[1] || aliasMatch[2], m.index);
      }
    }
  }

  return hits.map((h) => ({
    route: `${h.method} ${routePath}`,
    handler: relPosix,
    middleware: [],
    consumers: [],
    flows: [],
    routeKind: 'backend_route',
    framework: 'nextjs',
    method: h.method,
    fnName: h.fnName,
    line: h.line,
    normalizedPath,
  }));
}

/** 将 Nuxt 3 `server/api/**` 与 `server/routes/**` 文件映射为路由条目 */
function extractNuxtServerRouteFromFile(relPosix: string, content: string): RouteSummary[] {
  const fileMatch = relPosix.match(NUXT_ROUTE_FILE_RE);
  if (!fileMatch) return [];

  // 确认包含默认导出或 Nitro 事件处理器，跳过 server/api 下的辅助类型/工具模块
  const clean = stripCommentsPreserveLines(content, 'c_like');
  const exportDefaultMatch =
    /\bexport\s+default\b/.exec(clean) ||
    /\b(?:defineEventHandler|eventHandler)\s*\(/.exec(clean);
  if (!exportDefaultMatch) return [];

  const scope = fileMatch[1].toLowerCase(); // 'api' | 'routes'
  let rawSubPath = fileMatch[2];
  let method = 'ALL';

  // 提取 Nuxt 方法后缀（如 orders/[id].get.ts -> method=GET, subPath=orders/[id]）
  const suffixMatch = rawSubPath.match(/\.(get|post|put|delete|patch|head|options)$/i);
  if (suffixMatch) {
    method = suffixMatch[1].toUpperCase();
    rawSubPath = rawSubPath.slice(0, -suffixMatch[0].length);
  }

  const segs = rawSubPath.split('/').filter(Boolean);
  if (segs.length > 0 && segs[segs.length - 1] === 'index') {
    segs.pop();
  }

  const urlSegs = scope === 'api' ? ['api', ...segs] : segs;
  const routePath = urlSegs.length > 0 ? `/${urlSegs.map(formatFileRouteSegment).join('/')}` : '/';
  const normalizedPath = normalizeMultiStackPath(routePath);
  const line = lineAt(content, exportDefaultMatch.index);

  // 尝试提取具名导出函数或变量名，否则标记为 default
  let fnName = 'default';
  const namedFn = clean.match(/\bexport\s+default\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/);
  const namedId = clean.match(/\bexport\s+default\s+([A-Za-z_$][\w$]*)\s*(?:;|$)/m);
  if (namedFn) {
    fnName = namedFn[1];
  } else if (namedId && namedId[1] !== 'defineEventHandler' && namedId[1] !== 'eventHandler') {
    fnName = namedId[1];
  }

  return [
    {
      route: `${method} ${routePath}`,
      handler: relPosix,
      middleware: [],
      consumers: [],
      flows: [],
      routeKind: 'backend_route',
      framework: 'nuxt',
      method,
      fnName,
      line,
      normalizedPath,
    },
  ];
}

// ============================================================================
// 3. Python FastAPI / Flask + Celery / APScheduler 适配器
// ============================================================================

interface PyRouterInfo {
  kind: 'fastapi' | 'flask';
  prefix: string;
}

interface PyMountEdge {
  targetFile: string;
  targetVar?: string;
  prefix: string;
}

/** 从函数实参字符串中提取指定关键字参数或首个位置参数的字符串值；未匹配到字符串字面量时返回 undefined（保留显式 "" 空串） */
function parsePyKeywordOrFirstString(
  rawArgs: string | undefined,
  keywordNames: string[],
  allowPositional = true,
): string | undefined {
  if (!rawArgs) return undefined;
  const args = splitTopLevelArgs(rawArgs);
  for (const arg of args) {
    for (const kw of keywordNames) {
      const m = arg.match(new RegExp(`^${kw}\\s*=\\s*([\\s\\S]+)$`));
      if (m) {
        const lits = extractStringLiterals(m[1]);
        if (lits[0] !== undefined) return lits[0];
      }
    }
  }
  if (allowPositional && args[0] && !/^[A-Za-z_]\w*\s*=/.test(args[0])) {
    const lits = extractStringLiterals(args[0]);
    if (lits[0] !== undefined) return lits[0];
  }
  return undefined;
}

/** 从 `@bp.route(..., methods=[...])` 或 `@router.api_route(...)` 解析 HTTP 方法列表 */
function parsePyRouteMethods(methodAttr: string, rawArgs: string | undefined): string[] {
  const lower = methodAttr.toLowerCase();
  if (lower !== 'route' && lower !== 'api_route') {
    return [lower.toUpperCase()];
  }
  if (rawArgs) {
    const args = splitTopLevelArgs(rawArgs);
    for (const arg of args) {
      const mm = arg.match(/^methods\s*=\s*([[({][\s\S]*[\])}])$/);
      if (!mm) continue;
      const inner = mm[1].slice(1, -1);
      const parsed = splitTopLevelArgs(inner)
        .flatMap((x) => extractStringLiterals(x))
        .map((m) => m.trim().toUpperCase())
        .filter(Boolean);
      if (parsed.length > 0) return Array.from(new Set(parsed));
    }
  }
  return lower === 'route' ? ['GET'] : ['ALL'];
}

/** 跳过其余装饰器行，提取 Python 目标函数名 */
function findNextPyDefName(cleanContent: string, afterDecoratorIdx: number): string | undefined {
  const tail = cleanContent.slice(afterDecoratorIdx, Math.min(cleanContent.length, afterDecoratorIdx + 1200));
  for (const rawLine of tail.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('@')) continue;
    const defMatch = trimmed.match(/^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/);
    if (defMatch) return defMatch[1];
    // 跳过跨行装饰器内部续行，直到遇到 class 或其他顶层语句为止
    if (/^class\s+/.test(trimmed)) return undefined;
  }
  return undefined;
}

/** 将 Python 导入模块（相对或点分隔绝对路径）解析为仓库内匹配的 `.py` 文件 */
function resolvePyImportFile(
  fromRelPosix: string,
  moduleSpec: string,
  pyFileSet: Set<string>,
  allPyFiles: string[],
): string | null {
  const trimmed = moduleSpec.trim();
  if (!trimmed) return null;

  // 处理相对导入（`.`、`..routers.orders`）
  const dotMatch = trimmed.match(/^(\.+)(.*)$/);
  if (dotMatch) {
    const levels = dotMatch[1].length;
    const rest = dotMatch[2].replace(/\./g, '/');
    let baseDir = path.posix.dirname(fromRelPosix);
    for (let i = 1; i < levels; i += 1) {
      baseDir = path.posix.dirname(baseDir);
    }
    const prefix = baseDir === '.' ? rest : rest ? `${baseDir}/${rest}` : baseDir;
    for (const cand of [`${prefix}.py`, `${prefix}/__init__.py`]) {
      if (pyFileSet.has(cand)) return cand;
    }
    return null;
  }

  // 处理包内绝对导入（如 `app.api.orders`）
  const slashMod = trimmed.replace(/\./g, '/');
  for (const cand of [`${slashMod}.py`, `${slashMod}/__init__.py`]) {
    if (pyFileSet.has(cand)) return cand;
  }
  const suffixPy = `/${slashMod}.py`;
  const suffixInit = `/${slashMod}/__init__.py`;
  for (const f of allPyFiles) {
    if (f.endsWith(suffixPy) || f.endsWith(suffixInit)) return f;
  }
  return null;
}

/** 提取整个仓库的 Python（FastAPI / Flask + Celery / APScheduler）路由与后台任务 */
async function extractPythonEntries(
  realRoot: string,
  pyAbsFiles: string[],
): Promise<{ routes: RouteSummary[]; backgroundEntries: BackgroundEntry[] }> {
  if (pyAbsFiles.length === 0) return { routes: [], backgroundEntries: [] };

  const fileContents = new Map<string, { content: string; clean: string }>();
  const pyFiles: string[] = [];

  for (const absFile of pyAbsFiles) {
    const content = await fs.readFile(absFile, 'utf8').catch(() => '');
    if (!content) continue;
    const relPosix = toPosix(path.relative(realRoot, absFile));
    pyFiles.push(relPosix);
    fileContents.set(relPosix, {
      content,
      clean: stripCommentsPreserveLines(content, 'py'),
    });
  }

  const pyFileSet = new Set(pyFiles);
  // 每个文件内声明的局部路由器变量与本地前缀（如 router = APIRouter(prefix="/orders")）
  const localRoutersByFile = new Map<string, Map<string, PyRouterInfo>>();
  // 模块挂载图（支持多级 include_router / register_blueprint）
  const mountEdgesFrom = new Map<string, PyMountEdge[]>();

  // Pass 1：解析局部 APIRouter/Blueprint 定义及文件间 include_router / register_blueprint 挂载
  for (const relPosix of pyFiles) {
    const { clean } = fileContents.get(relPosix)!;
    const localMap = new Map<string, PyRouterInfo>();
    localRoutersByFile.set(relPosix, localMap);

    // 1a. 本地路由器声明
    const declRe = /^([A-Za-z_]\w*)\s*=\s*(APIRouter|Blueprint|FastAPI|Flask)\s*\(/gm;
    let dm: RegExpExecArray | null;
    while ((dm = declRe.exec(clean)) !== null) {
      const varName = dm[1];
      const ctor = dm[2];
      const openIdx = dm.index + dm[0].length - 1;
      const parsed = readBalancedParenArgs(clean, openIdx, 'py');
      const kind: 'fastapi' | 'flask' =
        ctor === 'Blueprint' || ctor === 'Flask' ? 'flask' : 'fastapi';
      const prefix =
        ctor === 'APIRouter'
          ? (parsePyKeywordOrFirstString(parsed?.args, ['prefix'], true) ?? '')
          : ctor === 'Blueprint'
            ? (parsePyKeywordOrFirstString(parsed?.args, ['url_prefix'], false) ?? '')
            : '';
      localMap.set(varName, { kind, prefix });
    }

    // 1b. 解析 Python 本地导入表（支持单行与 `from pkg import (\n a,\n b\n)` 跨行导入）
    const importedSymbols = new Map<string, { file: string; symbol?: string }>();
    const fromImportRe = /^[ \t]*from\s+([.\w]+)\s+import\s+/gm;
    let fim: RegExpExecArray | null;
    while ((fim = fromImportRe.exec(clean)) !== null) {
      const mod = fim[1];
      const afterImportIdx = fim.index + fim[0].length;
      let namesRaw = '';
      if (clean[afterImportIdx] === '(') {
        const paren = readBalancedParenArgs(clean, afterImportIdx, 'py');
        namesRaw = paren ? paren.args : '';
      } else {
        const lineEnd = clean.indexOf('\n', afterImportIdx);
        namesRaw = clean.slice(afterImportIdx, lineEnd === -1 ? clean.length : lineEnd);
      }
      const baseFile = resolvePyImportFile(relPosix, mod, pyFileSet, pyFiles);
      for (const piece of namesRaw.split(',')) {
        const spec = piece.trim().match(/^([A-Za-z_]\w*)(?:\s+as\s+([A-Za-z_]\w*))?$/);
        if (!spec) continue;
        const origName = spec[1];
        const aliasName = spec[2] || origName;
        if (baseFile) {
          importedSymbols.set(aliasName, { file: baseFile, symbol: origName });
        } else {
          // 兼容 `from app.routers import orders`（orders 本身是子模块文件）
          const subMod = mod.endsWith('.') ? `${mod}${origName}` : `${mod}.${origName}`;
          const subFile = resolvePyImportFile(relPosix, subMod, pyFileSet, pyFiles);
          if (subFile) importedSymbols.set(aliasName, { file: subFile });
        }
      }
    }

    const importModRe = /^[ \t]*import\s+([A-Za-z_][\w.]*)(?:\s+as\s+([A-Za-z_]\w*))?/gm;
    let imm: RegExpExecArray | null;
    while ((imm = importModRe.exec(clean)) !== null) {
      const mod = imm[1];
      const aliasName = imm[2] || mod.split('.')[0];
      const targetFile = resolvePyImportFile(relPosix, mod, pyFileSet, pyFiles);
      if (targetFile) importedSymbols.set(aliasName, { file: targetFile });
    }

    // 1c. 解析 include_router(..., prefix=...) 与 register_blueprint(..., url_prefix=...)
    const mountRe = /\b([A-Za-z_]\w*)\.(include_router|register_blueprint)\s*\(/g;
    let mm: RegExpExecArray | null;
    while ((mm = mountRe.exec(clean)) !== null) {
      const hostVar = mm[1];
      const method = mm[2];
      const openIdx = mm.index + mm[0].length - 1;
      const parsed = readBalancedParenArgs(clean, openIdx, 'py');
      if (!parsed) continue;
      const args = splitTopLevelArgs(parsed.args);
      const targetExpr = args[0]?.trim();
      if (!targetExpr) continue;

      const prefix =
        method === 'include_router'
          ? (parsePyKeywordOrFirstString(parsed.args, ['prefix'], false) ?? '')
          : (parsePyKeywordOrFirstString(parsed.args, ['url_prefix'], false) ?? '');

      // 解析目标表达式如 `orders.router` 或 `orders_bp`
      let targetFile: string | undefined;
      let targetVar: string | undefined;
      const attrMatch = targetExpr.match(/^([A-Za-z_]\w*)\.([A-Za-z_]\w*)$/);
      if (attrMatch) {
        const hit = importedSymbols.get(attrMatch[1]);
        if (hit) {
          targetFile = hit.file;
          targetVar = attrMatch[2];
        }
      } else if (/^[A-Za-z_]\w*$/.test(targetExpr)) {
        const hit = importedSymbols.get(targetExpr);
        if (hit) {
          targetFile = hit.file;
          targetVar = hit.symbol;
        } else if (localMap.has(targetExpr)) {
          targetFile = relPosix;
          targetVar = targetExpr;
        }
      }

      if (!targetFile) continue;
      const hostKey = `${relPosix}::${hostVar}`;
      const list = mountEdgesFrom.get(hostKey) ?? [];
      list.push({ targetFile, targetVar, prefix });
      mountEdgesFrom.set(hostKey, list);
    }
  }

  // 多轮展开文件/路由器外部挂载前缀（支持 `main.app -> api_router -> orders.router` 多级级联，最多 4 跳防环）
  const mountPrefixesByKey = new Map<string, Set<string>>();
  const inboundCount = new Map<string, number>();
  for (const edges of mountEdgesFrom.values()) {
    for (const e of edges) {
      const key = `${e.targetFile}::${e.targetVar || '*'}`;
      inboundCount.set(key, (inboundCount.get(key) ?? 0) + 1);
    }
  }

  const queue: Array<{ key: string; prefix: string; depth: number }> = [];
  for (const hostKey of mountEdgesFrom.keys()) {
    if ((inboundCount.get(hostKey) ?? 0) === 0) {
      queue.push({ key: hostKey, prefix: '', depth: 0 });
    }
  }
  const visitedStates = new Set<string>();
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (cur.depth >= 4) continue;
    const edges = mountEdgesFrom.get(cur.key) ?? [];
    for (const edge of edges) {
      const targetLocalPrefix =
        (edge.targetVar ? localRoutersByFile.get(edge.targetFile)?.get(edge.targetVar)?.prefix : '') || '';
      const mountOnly = edge.prefix ? joinRoutePaths(cur.prefix, edge.prefix) : cur.prefix;
      const targetKey = `${edge.targetFile}::${edge.targetVar || '*'}`;
      const set = mountPrefixesByKey.get(targetKey) ?? new Set<string>();
      set.add(mountOnly);
      mountPrefixesByKey.set(targetKey, set);

      const nextCarry = joinRoutePaths(mountOnly, targetLocalPrefix);
      const stateSig = `${targetKey}|${nextCarry}`;
      if (!visitedStates.has(stateSig)) {
        visitedStates.add(stateSig);
        queue.push({ key: targetKey, prefix: nextCarry, depth: cur.depth + 1 });
      }
    }
  }

  const routes: RouteSummary[] = [];
  const backgroundEntries: BackgroundEntry[] = [];
  const seenRoutes = new Set<string>();

  // Pass 2：提取每个 Python 文件的 HTTP 路由与后台任务
  for (const relPosix of pyFiles) {
    const { content, clean } = fileContents.get(relPosix)!;
    const localMap = localRoutersByFile.get(relPosix)!;
    const fileHasFastApi = /\bfastapi\b|\bAPIRouter\b|\bFastAPI\b/.test(clean);
    const fileHasFlask = /\bflask\b|\bBlueprint\b|\bFlask\b/.test(clean);

    // 2a. 提取路由装饰器
    const routeDecRe =
      /^[ \t]*@([A-Za-z_]\w*)\.(get|post|put|delete|patch|options|head|api_route|route)\s*\(/gm;
    let rm: RegExpExecArray | null;
    while ((rm = routeDecRe.exec(clean)) !== null) {
      const varName = rm[1];
      const attr = rm[2];
      // 只有文件具备 FastAPI/Flask 信号，或者变量已识别为 Router/Blueprint/app/router/bp 时才提取，防止误伤第三方库装饰器
      const routerInfo = localMap.get(varName);
      if (
        !routerInfo &&
        !fileHasFastApi &&
        !fileHasFlask &&
        !/^(?:app|router|bp|blueprint)$/i.test(varName)
      ) {
        continue;
      }

      const openIdx = rm.index + rm[0].length - 1;
      const parsed = readBalancedParenArgs(clean, openIdx, 'py');
      if (!parsed) continue;

      const subPath = parsePyKeywordOrFirstString(parsed.args, ['path', 'rule'], true);
      if (subPath === undefined) continue;

      const methods = parsePyRouteMethods(attr, parsed.args);
      const fnName = findNextPyDefName(clean, parsed.endIdx);
      const line = lineAt(content, rm.index);
      const framework: 'fastapi' | 'flask' =
        routerInfo?.kind ??
        (fileHasFastApi ? 'fastapi' : fileHasFlask ? 'flask' : attr === 'route' ? 'flask' : 'fastapi');

      const mountSet = new Set<string>([
        ...(mountPrefixesByKey.get(`${relPosix}::${varName}`) ?? []),
        ...(mountPrefixesByKey.get(`${relPosix}::*`) ?? []),
      ]);
      const mountList = mountSet.size > 0 ? Array.from(mountSet) : [''];
      const localPrefix = routerInfo?.prefix || '';

      for (const mountPrefix of mountList) {
        const combinedPrefix = joinRoutePaths(mountPrefix, localPrefix);
        const fullPath = joinRoutePaths(combinedPrefix, subPath);
        const normalizedPath = normalizeMultiStackPath(fullPath);

        for (const method of methods) {
          const routeLabel = `${method} ${fullPath}`;
          const key = `${routeLabel}|${relPosix}|${line}`;
          if (seenRoutes.has(key)) continue;
          seenRoutes.add(key);

          routes.push({
            route: routeLabel,
            handler: relPosix,
            middleware: [],
            consumers: [],
            flows: [],
            routeKind: 'backend_route',
            framework,
            method,
            ...(fnName ? { fnName } : {}),
            line,
            normalizedPath,
          });
        }
      }
    }

    // 2b. 提取 Celery 后台任务（@shared_task / @celery.task / @app.task）
    const hasCeleryHint = /\bcelery\b|\bshared_task\b/.test(clean);
    if (hasCeleryHint) {
      const celeryRe =
        /^[ \t]*@(shared_task|[A-Za-z_]*celery[A-Za-z_]*\.task|(?:app|worker)\.task)\b/gm;
      let cm: RegExpExecArray | null;
      while ((cm = celeryRe.exec(clean)) !== null) {
        const { args, endIdx } = readOptionalCallArgs(clean, cm.index + cm[0].length, 'py');
        const fnName = findNextPyDefName(clean, endIdx);
        const line = lineAt(content, cm.index);
        const taskName = parsePyKeywordOrFirstString(args, ['name'], false);
        backgroundEntries.push({
          kind: 'event',
          name: fnName || taskName || `${path.basename(relPosix)}:${line}`,
          trigger: taskName ? `@${cm[1]}(name="${taskName}")` : `@${cm[1]}`,
          filePath: relPosix,
          line,
          framework: 'celery',
        });
      }
    }

    // 2c. 提取 APScheduler 定时任务（@scheduler.scheduled_job 与 scheduler.add_job）
    const apschedDecRe = /^[ \t]*@([A-Za-z_]*scheduler[A-Za-z_]*|[A-Za-z_]+)\.scheduled_job\s*\(/gm;
    let am: RegExpExecArray | null;
    while ((am = apschedDecRe.exec(clean)) !== null) {
      const openIdx = am.index + am[0].length - 1;
      const parsed = readBalancedParenArgs(clean, openIdx, 'py');
      const fnName = findNextPyDefName(clean, parsed?.endIdx ?? openIdx + 1);
      const line = lineAt(content, am.index);
      const triggerArgs = parsed?.args.trim();
      backgroundEntries.push({
        kind: 'cron',
        name: fnName || `${path.basename(relPosix)}:${line}`,
        trigger: triggerArgs ? `@${am[1]}.scheduled_job(${triggerArgs})` : `@${am[1]}.scheduled_job`,
        filePath: relPosix,
        line,
        framework: 'apscheduler',
      });
    }

    const apschedAddRe = /\b([A-Za-z_]*scheduler[A-Za-z_]*)\.add_job\s*\(/g;
    let adm: RegExpExecArray | null;
    while ((adm = apschedAddRe.exec(clean)) !== null) {
      const openIdx = adm.index + adm[0].length - 1;
      const parsed = readBalancedParenArgs(clean, openIdx, 'py');
      if (!parsed) continue;
      const args = splitTopLevelArgs(parsed.args);
      const fnExpr = args[0]?.trim() || '';
      const fnId = /^[A-Za-z_][\w.]*$/.test(fnExpr) ? fnExpr : '';
      const line = lineAt(content, adm.index);
      const triggerHint = args[1] ? `${args[1]}` : 'add_job';
      backgroundEntries.push({
        kind: 'cron',
        name: fnId || `${path.basename(relPosix)}:${line}`,
        trigger: `${adm[1]}.add_job(${triggerHint})`,
        filePath: relPosix,
        line,
        framework: 'apscheduler',
      });
    }
  }

  return { routes, backgroundEntries };
}

// ============================================================================
// 4. Go Gin / Echo + robfig/cron 适配器
// ============================================================================

/** 从 `firstOpenIdx` 开始顺序消费连续的 `.Group(...)` 链式调用，返回累积前缀及结束下标 */
function consumeGoGroupChain(
  clean: string,
  firstOpenIdx: number,
  initialPrefix: string,
): { prefix: string; endIdx: number } | null {
  const firstParsed = readBalancedParenArgs(clean, firstOpenIdx, 'c_like');
  if (!firstParsed) return null;

  let acc = initialPrefix;
  const firstLit = extractStringLiterals(splitTopLevelArgs(firstParsed.args)[0] || '')[0];
  if (firstLit !== undefined) acc = joinRoutePaths(acc, firstLit);

  let cursor = firstParsed.endIdx;
  while (cursor < clean.length) {
    const rest = clean.slice(cursor);
    const nextGroup = rest.match(/^\s*\.\s*Group\s*\(/);
    if (!nextGroup) break;
    const openIdx = cursor + nextGroup[0].length - 1;
    const parsed = readBalancedParenArgs(clean, openIdx, 'c_like');
    if (!parsed) break;
    const lit = extractStringLiterals(splitTopLevelArgs(parsed.args)[0] || '')[0];
    if (lit !== undefined) acc = joinRoutePaths(acc, lit);
    cursor = parsed.endIdx;
  }

  return { prefix: acc, endIdx: cursor };
}

/** 从 Go 路由注册参数列表尾部提取处理器函数名（跳过匿名函数与中间件） */
function extractGoHandlerName(args: string[]): string | undefined {
  for (let i = args.length - 1; i >= 1; i -= 1) {
    const part = args[i].trim();
    if (!part || /^func\s*\(/.test(part)) continue;
    const match = part.match(/^([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)$/);
    if (match) return match[1];
  }
  return undefined;
}

/** 从单个 `.go` 文件中提取 Gin / Echo 路由（含多层嵌套 `Group` 与多行链式调用）及 `robfig/cron` `AddFunc` */
function extractGoFromFile(
  relPosix: string,
  content: string,
): { routes: RouteSummary[]; backgroundEntries: BackgroundEntry[] } {
  const hasWebSignal =
    content.includes('gin-gonic/gin') ||
    content.includes('labstack/echo') ||
    content.includes('*gin.') ||
    content.includes('*echo.') ||
    (content.includes('.Group(') && /\.(?:GET|POST|PUT|DELETE|PATCH|Any)\s*\(/.test(content));
  const hasCronSignal = content.includes('.AddFunc(') && /cron/i.test(content);
  if (!hasWebSignal && !hasCronSignal) {
    return { routes: [], backgroundEntries: [] };
  }

  const clean = stripCommentsPreserveLines(content, 'c_like');
  const routes: RouteSummary[] = [];
  const backgroundEntries: BackgroundEntry[] = [];
  const seenRoutes = new Set<string>();

  if (hasWebSignal) {
    const framework: 'gin' | 'echo' =
      content.includes('labstack/echo') ||
      content.includes('*echo.') ||
      content.includes('echo.Context')
        ? 'echo'
        : 'gin';

    const groupPrefixes = new Map<string, string>();
    const pushGoRoute = (
      basePrefix: string,
      methodKey: string,
      openIdx: number,
      lineOffset: number,
    ): number => {
      const httpMethod = GO_HTTP_METHODS[methodKey];
      const parsed = readBalancedParenArgs(clean, openIdx, 'c_like');
      if (!parsed) return openIdx + 1;
      if (!httpMethod) return parsed.endIdx;

      const args = splitTopLevelArgs(parsed.args);
      // Gin / Echo 注册路由至少需要 (path, handler) 两个实参
      if (args.length < 2) return parsed.endIdx;

      const subPaths = extractStringLiterals(args[0]);
      if (subPaths.length === 0) return parsed.endIdx;

      const fullPath = joinRoutePaths(basePrefix, subPaths[0]);
      const fnName = extractGoHandlerName(args);
      const line = lineAt(content, lineOffset);
      const routeLabel = `${httpMethod} ${fullPath}`;
      const dedupeKey = `${routeLabel}|${relPosix}|${line}`;
      if (!seenRoutes.has(dedupeKey)) {
        seenRoutes.add(dedupeKey);
        routes.push({
          route: routeLabel,
          handler: relPosix,
          middleware: [],
          consumers: [],
          flows: [],
          routeKind: 'backend_route',
          framework,
          method: httpMethod,
          ...(fnName ? { fnName } : {}),
          line,
          normalizedPath: normalizeMultiStackPath(fullPath),
        });
      }
      return parsed.endIdx;
    };

    // 按源码出现顺序扫描：1) `v1 := api.Group(...)` 赋值；2) 链式 `r.Group(...).GET(...)`；3) 直接 `v1.GET(...)`
    const tokenRe =
      /(?:\b([A-Za-z_]\w*)\s*:?=\s*([A-Za-z_]\w*)\s*\.\s*Group\s*\()|(?:\b([A-Za-z_]\w*)\s*\.\s*Group\s*\()|(?:\b([A-Za-z_]\w*)\s*\.\s*(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS|Any)\s*\()/g;

    let tm: RegExpExecArray | null;
    while ((tm = tokenRe.exec(clean)) !== null) {
      if (tm[1]) {
        // 路由组绑定：`v1 := api.Group("/v1")` 或 `v1 := r.Group("/api").Group("/v1")`
        const lhsVar = tm[1];
        const parentVar = tm[2];
        const openIdx = tm.index + tm[0].length - 1;
        const chain = consumeGoGroupChain(clean, openIdx, groupPrefixes.get(parentVar) ?? '');
        if (chain) {
          groupPrefixes.set(lhsVar, chain.prefix);
          tokenRe.lastIndex = chain.endIdx;
        }
        continue;
      }

      if (tm[3]) {
        // 链式未赋值：`r.Group("/api").Group("/v1").GET("/ping", handler)`
        const baseVar = tm[3];
        const openIdx = tm.index + tm[0].length - 1;
        const chain = consumeGoGroupChain(clean, openIdx, groupPrefixes.get(baseVar) ?? '');
        if (chain) {
          const tail = clean.slice(chain.endIdx);
          const nextMethod = tail.match(
            /^\s*\.\s*(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS|Any)\s*\(/,
          );
          if (nextMethod) {
            const methodOpenIdx = chain.endIdx + nextMethod[0].length - 1;
            const endIdx = pushGoRoute(chain.prefix, nextMethod[1], methodOpenIdx, tm.index);
            tokenRe.lastIndex = endIdx;
          } else {
            tokenRe.lastIndex = chain.endIdx;
          }
        }
        continue;
      }

      // 直接路由注册：`v1.GET("/orders/:id", handler)`
      const baseVar = tm[4];
      const methodKey = tm[5];
      const openIdx = tm.index + tm[0].length - 1;
      const endIdx = pushGoRoute(groupPrefixes.get(baseVar) ?? '', methodKey, openIdx, tm.index);
      tokenRe.lastIndex = endIdx;
    }
  }

  // 提取 robfig/cron 的 AddFunc(spec, cmd) 定时任务
  if (hasCronSignal) {
    const cronRe = /\b([A-Za-z_]\w*)\s*\.\s*AddFunc\s*\(/g;
    let cm: RegExpExecArray | null;
    while ((cm = cronRe.exec(clean)) !== null) {
      const openIdx = cm.index + cm[0].length - 1;
      const parsed = readBalancedParenArgs(clean, openIdx, 'c_like');
      if (!parsed) continue;
      const args = splitTopLevelArgs(parsed.args);
      if (args.length < 2) continue;

      const specLit = extractStringLiterals(args[0])[0];
      if (!specLit) continue;

      const line = lineAt(content, cm.index);
      const fnExpr = args[1].trim();
      const fnMatch = fnExpr.match(/^([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)$/);
      const fnName = fnMatch ? fnMatch[1] : undefined;

      backgroundEntries.push({
        kind: 'cron',
        name: fnName || `${path.basename(relPosix)}:${line}`,
        trigger: specLit,
        filePath: relPosix,
        line,
        framework: 'robfig/cron',
      });
    }
  }

  return { routes, backgroundEntries };
}

// ============================================================================
// 5. 多技术栈统一入口：一次目录遍历完成全部适配器提取
// ============================================================================

/** 受限收集仓库中用于多技术栈提取的 JS/TS、Python 与 Go 源码文件 */
async function collectMultiStackSourceFiles(realRoot: string): Promise<{
  jsTsFiles: string[];
  pyFiles: string[];
  goFiles: string[];
}> {
  const jsTsFiles: string[] = [];
  const pyFiles: string[] = [];
  const goFiles: string[] = [];
  const queue: string[] = [realRoot];
  let totalCollected = 0;

  while (queue.length > 0 && totalCollected < MAX_ADAPTER_FILES) {
    const dir = queue.shift()!;
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (totalCollected >= MAX_ADAPTER_FILES) break;
      if (entry.isDirectory()) {
        if (ADAPTER_SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
        const full = path.join(dir, entry.name);
        const relPosix = toPosix(path.relative(realRoot, full));
        if (/(^|\/)(__tests__|tests?|spec)(\/|$)/i.test(relPosix)) continue;
        queue.push(full);
        continue;
      }
      if (!entry.isFile()) continue;

      const name = entry.name;
      const lower = name.toLowerCase();
      const full = path.join(dir, name);

      if (/\.(?:ts|tsx|js|jsx|mjs|cjs)$/i.test(lower)) {
        if (
          /\.d\.ts$/i.test(lower) ||
          /\.(?:test|spec|min|bundle)\.[a-z0-9]+$/i.test(lower)
        ) {
          continue;
        }
        const st = await fs.stat(full).catch(() => null);
        if (!st || st.size > MAX_ADAPTER_FILE_BYTES) continue;
        jsTsFiles.push(full);
        totalCollected += 1;
      } else if (lower.endsWith('.py')) {
        if (/^test_.*\.py$|_test\.py$/i.test(lower)) continue;
        const st = await fs.stat(full).catch(() => null);
        if (!st || st.size > MAX_ADAPTER_FILE_BYTES) continue;
        pyFiles.push(full);
        totalCollected += 1;
      } else if (lower.endsWith('.go')) {
        if (/_test\.go$/i.test(lower)) continue;
        const st = await fs.stat(full).catch(() => null);
        if (!st || st.size > MAX_ADAPTER_FILE_BYTES) continue;
        goFiles.push(full);
        totalCollected += 1;
      }
    }
  }

  jsTsFiles.sort();
  pyFiles.sort();
  goFiles.sort();
  return { jsTsFiles, pyFiles, goFiles };
}

/**
 * 提取 NestJS、Next.js App Router、Nuxt Server Routes、Python FastAPI/Flask 与 Go Gin/Echo
 * 的标准化后端路由及后台定时任务/消息队列入口，无缝对接现有三层跨端配对引擎。
 */
export async function extractMultiStackEntries(
  repoPath: string,
): Promise<{ routes: RouteSummary[]; backgroundEntries: BackgroundEntry[] }> {
  const realRoot = await fs.realpath(path.resolve(repoPath)).catch(() => path.resolve(repoPath));
  const { jsTsFiles, pyFiles, goFiles } = await collectMultiStackSourceFiles(realRoot);

  const routes: RouteSummary[] = [];
  const backgroundEntries: BackgroundEntry[] = [];

  // 1. JS/TS 栈（NestJS / Next.js App Router / Nuxt Server Routes）
  const batchSize = 16;
  for (let i = 0; i < jsTsFiles.length; i += batchSize) {
    const batch = await Promise.all(
      jsTsFiles.slice(i, i + batchSize).map(async (absFile) => {
        const content = await fs.readFile(absFile, 'utf8').catch(() => '');
        return { relPosix: toPosix(path.relative(realRoot, absFile)), content };
      }),
    );
    for (const { relPosix, content } of batch) {
      if (!content) continue;
      const nextRoutes = extractNextAppRouteFromFile(relPosix, content);
      if (nextRoutes.length > 0) routes.push(...nextRoutes);

      const nuxtRoutes = extractNuxtServerRouteFromFile(relPosix, content);
      if (nuxtRoutes.length > 0) routes.push(...nuxtRoutes);

      const nestRes = extractNestJsFromFile(relPosix, content);
      if (nestRes.routes.length > 0) routes.push(...nestRes.routes);
      if (nestRes.backgroundEntries.length > 0) {
        backgroundEntries.push(...nestRes.backgroundEntries);
      }
    }
  }

  // 2. Python 栈（FastAPI / Flask / Celery / APScheduler）
  if (pyFiles.length > 0) {
    const pyRes = await extractPythonEntries(realRoot, pyFiles);
    routes.push(...pyRes.routes);
    backgroundEntries.push(...pyRes.backgroundEntries);
  }

  // 3. Go 栈（Gin / Echo / robfig/cron）
  for (let i = 0; i < goFiles.length; i += batchSize) {
    const batch = await Promise.all(
      goFiles.slice(i, i + batchSize).map(async (absFile) => {
        const content = await fs.readFile(absFile, 'utf8').catch(() => '');
        return { relPosix: toPosix(path.relative(realRoot, absFile)), content };
      }),
    );
    for (const { relPosix, content } of batch) {
      if (!content) continue;
      const goRes = extractGoFromFile(relPosix, content);
      if (goRes.routes.length > 0) routes.push(...goRes.routes);
      if (goRes.backgroundEntries.length > 0) {
        backgroundEntries.push(...goRes.backgroundEntries);
      }
    }
  }

  return { routes, backgroundEntries };
}

// ============================================================================
// 6. 仓库高密度元数据文件嗅探（供 AI 概览零全量读盘直奔契约/模型/路由表）
// ============================================================================

interface RankedMetadataCandidate {
  entry: MetadataFileEntry;
  /** 同类内部优先级（数字越小越靠前，例如 schema/ddl SQL 优先于普通 SQL） */
  innerRank: number;
}

const META_KIND_ORDER: Record<MetadataFileKind, number> = {
  router: 0,
  openapi: 1,
  schema: 2,
  mapper: 3,
  sql: 4,
};

/** 仅依据相对 POSIX 路径匹配高密度元数据文件（不读取文件内容） */
function classifyMetadataPath(relPosix: string): RankedMetadataCandidate | null {
  const norm = relPosix.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!norm) return null;
  const fileName = path.posix.basename(norm);

  // 1. 前端路由与菜单配置
  if (
    /(?:^|\/)src\/router\/.+\.(?:ts|tsx|js|jsx|mjs|cjs|json)$/i.test(norm) ||
    /^(?:routes|router)\.(?:ts|tsx|js|jsx|mjs|cjs)$/i.test(fileName) ||
    /^menu[A-Za-z0-9_.-]*\.(?:ts|tsx|js|jsx|mjs|cjs|json)$/i.test(fileName)
  ) {
    return {
      entry: { path: norm, kind: 'router', label: '前端路由 / 菜单配置' },
      innerRank: /(?:^|\/)src\/router\/index\./i.test(norm) ? 0 : 1,
    };
  }

  // 2. OpenAPI / Swagger / Protobuf 接口契约
  if (/^(?:openapi|swagger)(?:[-_.][A-Za-z0-9_.-]+)?\.(?:ya?ml|json)$/i.test(fileName)) {
    return {
      entry: { path: norm, kind: 'openapi', label: 'OpenAPI / Swagger 契约' },
      innerRank: 0,
    };
  }
  if (/\.proto$/i.test(fileName)) {
    return {
      entry: { path: norm, kind: 'openapi', label: 'Protobuf 契约' },
      innerRank: 1,
    };
  }

  // 3. Prisma / GraphQL 数据模型
  if (/(?:^|\/)prisma\/schema\.prisma$/i.test(norm) || /\.prisma$/i.test(fileName)) {
    return {
      entry: { path: norm, kind: 'schema', label: 'Prisma 数据模型' },
      innerRank: 0,
    };
  }
  if (/\.graphqls?$/i.test(fileName) || /\.gql$/i.test(fileName)) {
    return {
      entry: { path: norm, kind: 'schema', label: 'GraphQL Schema' },
      innerRank: /schema\.graphqls?$/i.test(fileName) ? 0 : 1,
    };
  }

  // 4. MyBatis Mapper / Dao XML
  if (/(?:Mapper|Dao)\.xml$/i.test(fileName)) {
    return {
      entry: { path: norm, kind: 'mapper', label: 'MyBatis Mapper XML' },
      innerRank: 0,
    };
  }

  // 5. SQL（优先 schema / ddl / migration 目录或文件名）
  if (/\.sql$/i.test(fileName)) {
    let innerRank = 3;
    if (/(?:^|\/|[_-])(?:schema|ddl|init|table|tables|create)(?:$|\/|[_.-])/i.test(norm)) {
      innerRank = 0;
    } else if (/(?:^|\/)(?:migrations?|migrate|flyway|liquibase|sql)(?:\/|$)/i.test(norm)) {
      innerRank = 1;
    } else if (/migration/i.test(norm)) {
      innerRank = 2;
    }
    return {
      entry: { path: norm, kind: 'sql', label: 'SQL Schema / 迁移脚本' },
      innerRank,
    };
  }

  return null;
}

/** 扫描单个物理目录内的高密度元数据文件（仅列路径，跳过噪音目录与测试目录） */
async function scanDirMetadataCandidates(
  rootDir: string,
  aliasPrefix = '',
): Promise<RankedMetadataCandidate[]> {
  const realRoot = await fs.realpath(path.resolve(rootDir)).catch(() => path.resolve(rootDir));
  const candidates: RankedMetadataCandidate[] = [];
  const queue: string[] = [realRoot];
  let walkedDirs = 0;

  while (queue.length > 0 && walkedDirs < MAX_META_WALK_DIRS) {
    const dir = queue.shift()!;
    walkedDirs += 1;
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);

    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (ADAPTER_SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
        const full = path.join(dir, entry.name);
        const relPosix = toPosix(path.relative(realRoot, full));
        if (/(^|\/)(__tests__|tests?|spec)(\/|$)/i.test(relPosix)) continue;
        queue.push(full);
        continue;
      }
      if (!entry.isFile()) continue;
      const relPosix = toPosix(path.relative(realRoot, path.join(dir, entry.name)));
      const matched = classifyMetadataPath(relPosix);
      if (!matched) continue;
      if (aliasPrefix) {
        matched.entry.path = `${aliasPrefix}/${matched.entry.path}`;
      }
      candidates.push(matched);
    }
  }

  return candidates;
}

/**
 * 嗅探单仓或 `group:<id>` 组合项目中的高密度元数据文件清单（仅列路径不读全量内容，上限 80 条、排序稳定）：
 * 通过按类别配额与 SQL 优先级排序，防止大量 SQL 迁移文件把前端路由/OpenAPI/Schema 挤出上限。
 */
export async function discoverProjectMetadataFiles(
  repoPath: string,
  members?: MetadataScanMember[],
): Promise<MetadataFileEntry[]> {
  let allCandidates: RankedMetadataCandidate[] = [];

  if (members && members.length > 0) {
    const perMember = await Promise.all(
      members
        .filter((m) => m.exists)
        .map((m) => scanDirMetadataCandidates(m.realPath, m.alias).catch(() => [])),
    );
    allCandidates = perMember.flat();
  } else {
    allCandidates = await scanDirMetadataCandidates(repoPath).catch(() => []);
  }

  // 按 path 去重，防止别名/符号链接重复
  const uniqueMap = new Map<string, RankedMetadataCandidate>();
  for (const item of allCandidates) {
    if (!uniqueMap.has(item.entry.path)) {
      uniqueMap.set(item.entry.path, item);
    }
  }

  const compareStable = (a: RankedMetadataCandidate, b: RankedMetadataCandidate): number => {
    const ko = META_KIND_ORDER[a.entry.kind] - META_KIND_ORDER[b.entry.kind];
    if (ko !== 0) return ko;
    if (a.innerRank !== b.innerRank) return a.innerRank - b.innerRank;
    return a.entry.path.localeCompare(b.entry.path, 'en');
  };

  const unique = Array.from(uniqueMap.values()).sort(compareStable);
  if (unique.length <= MAX_METADATA_FILES) {
    return unique.map((u) => u.entry);
  }

  // 若总命中超出 80 条：分桶保障 router/openapi/schema/mapper 不被海量 sql 挤出，再按稳定顺序回填余量
  const quotas: Record<MetadataFileKind, number> = {
    router: 20,
    openapi: 15,
    schema: 15,
    mapper: 20,
    sql: 10,
  };
  const selected = new Set<string>();
  const picked: RankedMetadataCandidate[] = [];

  for (const kind of ['router', 'openapi', 'schema', 'mapper', 'sql'] as MetadataFileKind[]) {
    let count = 0;
    for (const item of unique) {
      if (item.entry.kind !== kind) continue;
      if (count >= quotas[kind]) break;
      selected.add(item.entry.path);
      picked.push(item);
      count += 1;
    }
  }

  for (const item of unique) {
    if (picked.length >= MAX_METADATA_FILES) break;
    if (selected.has(item.entry.path)) continue;
    selected.add(item.entry.path);
    picked.push(item);
  }

  return picked.sort(compareStable).map((u) => u.entry);
}
