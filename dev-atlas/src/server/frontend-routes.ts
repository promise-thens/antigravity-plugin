import fs from 'node:fs/promises';
import path from 'node:path';
import { parser as htmlParser } from '@lezer/html';
import { parser as jsParser } from '@lezer/javascript';
import type { FrontendPageGroup, RouteSummary } from '../shared/protocol.js';

const MAX_API_ROUTES = 800;
const MAX_API_FILE_BYTES = 300 * 1024;
const MAX_CALLER_RESULTS = 15;

export const SKIP_DIR_NAMES = new Set([
  'node_modules',
  '.git',
  '.gitnexus',
  'dist',
  'build',
  'public',
  'static',
  'cdn',
  'vendor',
  'vendors',
  'coverage',
  'target',
  'out',
  '.idea',
  '.vscode',
  '__pycache__',
  '.next',
  '.nuxt',
]);

const CODE_EXTS = new Set(['.js', '.ts', '.jsx', '.tsx', '.mjs', '.cjs', '.vue']);
const FRONTEND_VIEW_EXTS = new Set(['.vue', '.jsx', '.tsx']);
const FRONTEND_PKG_HINTS = [
  'vue',
  'react',
  'react-dom',
  'vite',
  '@vue/cli-service',
  'axios',
  'svelte',
  '@angular/core',
  'next',
  'nuxt',
  'umi',
  'antd',
  'element-plus',
  'element-ui',
];

const PREFERRED_API_DIRS = [
  'src/api',
  'src/apis',
  'src/services',
  'src/service',
  'src/requests',
  'src/request',
  'api',
  'services',
];

const SUBPROJECT_SKIP_SRC_NAMES = new Set([
  'src',
  'app',
  'pages',
  'views',
  'components',
  'assets',
  'utils',
  'styles',
  'types',
  'hooks',
  'store',
  'stores',
  'router',
  'routes',
  'api',
  'apis',
  'services',
  'test',
  'tests',
  '__tests__',
]);

// 常见前端请求实例标识符白名单，避免误抓 Map.get / URLSearchParams.get 等非接口调用
const DEFAULT_HTTP_CLIENTS = [
  'request',
  'axios',
  'http',
  'service',
  'api',
  'client',
  'httpClient',
  'apiClient',
  'defHttp',
  'req',
  'ajax',
  'alova',
  '$http',
  '$axios',
  'instance',
  'server',
];

// Jeecg 等企业 Vue 脚手架常见的函数式请求方法名映射
const ACTION_FN_METHODS: Record<string, string> = {
  getAction: 'GET',
  postAction: 'POST',
  putAction: 'PUT',
  deleteAction: 'DELETE',
  downFile: 'GET',
};

// 模块内独立 API 文件命名特征（如 src/views/report/reportApi.ts 或 src/modules/order/api/index.ts）
const MODULE_API_FILE_RE =
  /(?:^|\/)(?:api|apis|services?|requests?)\/|(?:api|service|request)\.[jt]sx?$/i;

/** 判断文件名是否为压缩或打包产物 */
function isMinifiedFileName(fileName: string): boolean {
  return (
    /\.min\.(js|mjs|cjs)$/i.test(fileName) ||
    /-v\d{6,}\.js$/i.test(fileName) ||
    /\.bundle\.js$/i.test(fileName)
  );
}

/** 快速检查目录是否存在 */
async function isDirectory(dirPath: string): Promise<boolean> {
  return fs
    .stat(dirPath)
    .then((s) => s.isDirectory())
    .catch(() => false);
}

/** 快速检查文件是否存在 */
async function isFile(filePath: string): Promise<boolean> {
  return fs
    .stat(filePath)
    .then((s) => s.isFile())
    .catch(() => false);
}

/** 转义正则特殊字符 */
function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 在 JS/TS 文本中以引号、模板字符串和注释感知的方式查找配对结束括号下标：
 * 用于安全读取嵌套对象字面量（如 vite proxy 块、axios 配置对象）和调用实参列表。
 */
function findMatchingDelimiter(
  text: string,
  openIdx: number,
  openChar: '{' | '(',
  closeChar: '}' | ')',
  maxLen = 6000,
): number {
  if (text[openIdx] !== openChar) return -1;
  const limit = Math.min(text.length, openIdx + maxLen);
  const stack: string[] = [openChar];
  let inQuote: "'" | '"' | null = null;
  let inTemplate = false;

  for (let i = openIdx + 1; i < limit; i += 1) {
    const ch = text[i];
    const next = text[i + 1];

    if (inQuote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === inQuote) inQuote = null;
      continue;
    }

    if (inTemplate) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === '$' && next === '{') {
        stack.push('${');
        inTemplate = false;
        i += 1;
        continue;
      }
      if (ch === '`') inTemplate = false;
      continue;
    }

    if (ch === '/' && next === '/') {
      const nl = text.indexOf('\n', i + 2);
      if (nl === -1) return -1;
      i = nl;
      continue;
    }
    if (ch === '/' && next === '*') {
      const endComment = text.indexOf('*/', i + 2);
      if (endComment === -1) return -1;
      i = endComment + 1;
      continue;
    }

    if (ch === "'" || ch === '"') {
      inQuote = ch;
      continue;
    }
    if (ch === '`') {
      inTemplate = true;
      continue;
    }

    if (ch === '{' || ch === '(' || ch === '[') {
      stack.push(ch);
      continue;
    }

    if (ch === '}' || ch === ')' || ch === ']') {
      const top = stack[stack.length - 1];
      const matches =
        (ch === '}' && (top === '{' || top === '${')) ||
        (ch === ')' && top === '(') ||
        (ch === ']' && top === '[');
      if (matches) {
        const popped = stack.pop();
        if (stack.length === 0 && ch === closeChar) {
          return i;
        }
        if (popped === '${') {
          inTemplate = true;
        }
      }
    }
  }

  return -1;
}

/** 提取从 `{` 开始的完整大括号代码块内容（不含外层花括号） */
function extractBracedBlock(text: string, openBraceIdx: number, maxLen = 6000): string | null {
  const closeIdx = findMatchingDelimiter(text, openBraceIdx, '{', '}', maxLen);
  if (closeIdx < 0) return null;
  return text.slice(openBraceIdx + 1, closeIdx);
}

/** 按顶层分隔符（如 `,` 或 `+`）安全切分 JS/TS 表达式，忽略引号、模板字符串和内嵌括号内的符号 */
function splitTopLevel(expr: string, delimiter: ',' | '+'): string[] {
  const parts: string[] = [];
  const stack: string[] = [];
  let inQuote: "'" | '"' | null = null;
  let inTemplate = false;
  let start = 0;

  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i];
    const next = expr[i + 1];

    if (inQuote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === inQuote) inQuote = null;
      continue;
    }

    if (inTemplate) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === '$' && next === '{') {
        stack.push('${');
        inTemplate = false;
        i += 1;
        continue;
      }
      if (ch === '`') inTemplate = false;
      continue;
    }

    if (ch === '/' && next === '/') {
      const nl = expr.indexOf('\n', i + 2);
      if (nl === -1) break;
      i = nl;
      continue;
    }
    if (ch === '/' && next === '*') {
      const endComment = expr.indexOf('*/', i + 2);
      if (endComment === -1) break;
      i = endComment + 1;
      continue;
    }

    if (ch === "'" || ch === '"') {
      inQuote = ch;
      continue;
    }
    if (ch === '`') {
      inTemplate = true;
      continue;
    }

    if (ch === '{' || ch === '(' || ch === '[') {
      stack.push(ch);
      continue;
    }
    if (ch === '}' || ch === ')' || ch === ']') {
      const popped = stack.pop();
      if (popped === '${') inTemplate = true;
      continue;
    }

    if (stack.length === 0 && ch === delimiter) {
      parts.push(expr.slice(start, i));
      start = i + 1;
    }
  }

  parts.push(expr.slice(start));
  return parts;
}

/** 跳过空白与可选 TypeScript 泛型参数 `<...>`，定位函数调用左括号 `(` */
function findCallOpenParen(content: string, startIdx: number): number {
  let i = startIdx;
  const limit = Math.min(content.length, startIdx + 240);
  while (i < limit && /\s/.test(content[i])) i += 1;

  if (content[i] === '<') {
    let depth = 0;
    while (i < limit) {
      if (content[i] === '<') depth += 1;
      else if (content[i] === '>') {
        depth -= 1;
        if (depth === 0) {
          i += 1;
          break;
        }
      }
      i += 1;
    }
    while (i < limit && /\s/.test(content[i])) i += 1;
  }

  return content[i] === '(' ? i : -1;
}

/** 提取函数调用括号内的顶层实参列表 */
function extractCallArgs(content: string, openParenIdx: number, maxLen = 1500): string[] {
  const closeIdx = findMatchingDelimiter(content, openParenIdx, '(', ')', maxLen);
  if (closeIdx < 0) return [];
  const inner = content.slice(openParenIdx + 1, closeIdx);
  return splitTopLevel(inner, ',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/** 从对象字面量内部提取指定顶层属性的原始值表达式 */
function extractObjectPropExpr(block: string, propName: string): string | null {
  const segments = splitTopLevel(block, ',');
  const propRe = new RegExp(`^(?:['"])${escapeRegExp(propName)}\\1\\s*:|^${escapeRegExp(propName)}\\s*:`);
  for (const seg of segments) {
    // 剥离属性前导注释，再判断属性名是否匹配
    const cleaned = seg.replace(/^(?:\s|\/\/[^\n]*|\/\*[\s\S]*?\*\/)+/, '').trim();
    if (!cleaned) continue;
    const match = cleaned.match(propRe);
    if (!match) continue;
    // 去除末尾单行/块注释
    const rawVal = cleaned
      .slice(match[0].length)
      .replace(/\/\/[^\n]*$/, '')
      .trim();
    if (rawVal) return rawVal;
  }
  return null;
}

/** 递归收集指定目录下的前端源码文件，自动跳过构建产物、测试文件与第三方目录 */
async function collectSourceFiles(
  rootDir: string,
  startDir: string,
  excludeRoots: Set<string> = new Set(),
): Promise<string[]> {
  const results: string[] = [];
  const queue: string[] = [startDir];

  while (queue.length > 0) {
    const dir = queue.shift()!;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIP_DIR_NAMES.has(entry.name) || entry.name.startsWith('.')) continue;
        const nextDir = path.join(dir, entry.name);
        if (excludeRoots.has(nextDir)) continue;
        queue.push(nextDir);
        continue;
      }
      if (!entry.isFile()) continue;
      if (isMinifiedFileName(entry.name)) continue;
      if (!CODE_EXTS.has(path.extname(entry.name).toLowerCase())) continue;
      if (/\.(test|spec)\.[a-z0-9]+$/i.test(entry.name)) continue;
      // 大小限制在真正读取时检查，目录枚举无需逐个访问文件元数据。
      results.push(path.join(dir, entry.name));
    }
  }

  return results.sort((a, b) =>
    path.relative(rootDir, a).localeCompare(path.relative(rootDir, b)),
  );
}

/** 分批读取候选源码，保持原排序和命中上限；每批最多同时持有八个小文件。 */
async function* readSourceBatches(files: string[]) {
  const batchSize = 8;
  for (let i = 0; i < files.length; i += batchSize) {
    const batch = await Promise.all(files.slice(i, i + batchSize).map(async absFile => {
      try {
        const stat = await fs.stat(absFile);
        if (!stat.isFile() || stat.size > MAX_API_FILE_BYTES) return null;
        const content = await fs.readFile(absFile, 'utf8');
        return { absFile, content };
      } catch {
        return null;
      }
    }));
    for (const entry of batch) {
      if (entry) yield entry;
    }
  }
}

/** 判断指定目录的 `src/` 下是否包含前端视图文件或约定 API 目录 */
async function hasFrontendSrcSignals(dirPath: string): Promise<boolean> {
  const srcDir = path.join(dirPath, 'src');
  if (!(await isDirectory(srcDir))) return false;

  for (const rel of PREFERRED_API_DIRS) {
    if (rel.startsWith('src/') && (await isDirectory(path.join(dirPath, rel)))) {
      return true;
    }
  }

  // 浅层扫描最多 2 层 src 目录寻找 .vue/.jsx/.tsx 或 api 目录，避免误把纯后端 src 当作前端
  const queue: Array<{ dir: string; depth: number }> = [{ dir: srcDir, depth: 0 }];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    let entries;
    try {
      entries = await fs.readdir(cur.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isFile() && FRONTEND_VIEW_EXTS.has(path.extname(entry.name).toLowerCase())) {
        return true;
      }
      if (
        entry.isDirectory() &&
        cur.depth < 2 &&
        !SKIP_DIR_NAMES.has(entry.name) &&
        !entry.name.startsWith('.')
      ) {
        if (entry.name === 'main' && (await isDirectory(path.join(cur.dir, 'main', 'java')))) {
          continue;
        }
        queue.push({ dir: path.join(cur.dir, entry.name), depth: cur.depth + 1 });
      }
    }
  }
  return false;
}

/** 读取并判断目录的 package.json 是否声明了前端依赖 */
async function hasFrontendPackageJson(dirPath: string): Promise<boolean> {
  const pkgPath = path.join(dirPath, 'package.json');
  if (!(await isFile(pkgPath))) return false;
  try {
    const raw = await fs.readFile(pkgPath, 'utf8');
    const pkg = JSON.parse(raw) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const allDeps = {
      ...(pkg.dependencies ?? {}),
      ...(pkg.devDependencies ?? {}),
    };
    return FRONTEND_PKG_HINTS.some((dep) => dep in allDeps);
  } catch {
    return false;
  }
}

/**
 * 自动探测项目中所有前端根路径（兼容根目录直放 src，以及最多 3 层嵌套的任意命名子目录）：
 * 1. 检查根目录及深度 1~3 层的子目录（跳过构建目录、源码内部目录与 Java 模块目录）；
 * 2. 命中前端 package.json 依赖后不再继续向下钻取，否则继续探查下一层；
 * 3. 若根目录下存在 src/ 且无独立后端标记阻塞，也保留根目录以完全兼容老单仓结构。
 */
export async function discoverFrontendRoots(repoPath: string): Promise<string[]> {
  const realRoot = await fs.realpath(path.resolve(repoPath)).catch(() => path.resolve(repoPath));
  const matched: string[] = [];

  const inspectDir = async (dir: string): Promise<{ hitPkg: boolean; hitFe: boolean }> => {
    if (await hasFrontendPackageJson(dir)) return { hitPkg: true, hitFe: true };
    if (await hasFrontendSrcSignals(dir)) return { hitPkg: false, hitFe: true };
    // 根目录存在 src/ 时保底纳入，兼容纯 API 封装无视图文件的轻前端测试/单仓项目
    if (dir === realRoot && (await isDirectory(path.join(realRoot, 'src')))) {
      const isPureJava = await isDirectory(path.join(realRoot, 'src', 'main', 'java'));
      if (!isPureJava) return { hitPkg: false, hitFe: true };
    }
    return { hitPkg: false, hitFe: false };
  };

  const listCandidateChildren = async (parentDir: string): Promise<string[]> => {
    try {
      const entries = await fs.readdir(parentDir, { withFileTypes: true });
      const children: string[] = [];
      for (const e of entries) {
        if (
          !e.isDirectory() ||
          SKIP_DIR_NAMES.has(e.name) ||
          SUBPROJECT_SKIP_SRC_NAMES.has(e.name) ||
          e.name.startsWith('.')
        ) {
          continue;
        }
        const child = path.join(parentDir, e.name);
        if (await isDirectory(path.join(child, 'src', 'main', 'java'))) continue;
        children.push(child);
      }
      return children;
    } catch {
      return [];
    }
  };

  if ((await inspectDir(realRoot)).hitFe) {
    matched.push(realRoot);
  }

  const level1 = await listCandidateChildren(realRoot);
  for (const d1 of level1) {
    const r1 = await inspectDir(d1);
    if (r1.hitFe) matched.push(d1);
    if (r1.hitPkg) continue;

    const level2 = await listCandidateChildren(d1);
    for (const d2 of level2) {
      const r2 = await inspectDir(d2);
      if (r2.hitFe) matched.push(d2);
      if (r2.hitPkg) continue;

      const level3 = await listCandidateChildren(d2);
      for (const d3 of level3) {
        const r3 = await inspectDir(d3);
        if (r3.hitFe) matched.push(d3);
      }
    }
  }

  return Array.from(new Set(matched)).sort();
}

const PAGE_SKIP_DIRS = new Set([
  ...SKIP_DIR_NAMES,
  'components',
  'component',
  'assets',
  'styles',
  'style',
  'hooks',
  'utils',
  'util',
  'types',
  'api',
  'apis',
  'services',
  'service',
  'store',
  'stores',
  'router',
  'routes',
  'test',
  'tests',
  '__tests__',
]);

const PAGE_CANDIDATE_DIRS = ['src/views', 'src/pages', 'src/app', 'pages', 'views'];

/**
 * 浅层探测各前端子目录下的页面模块与文件清单（深度 <= 3），
 * 用于与后端接口交叉核对纯前端交互/可视化页面，防止遗漏无独立接口的前端页面。
 */
export async function discoverFrontendPages(
  repoPath: string,
  roots?: string[],
): Promise<FrontendPageGroup[]> {
  const realRoot = await fs.realpath(path.resolve(repoPath)).catch(() => path.resolve(repoPath));
  const feRoots = roots ?? (await discoverFrontendRoots(realRoot));
  const excludeOtherRoots = new Set(feRoots.filter((r) => r !== realRoot));
  const grouped = new Map<string, Set<string>>();

  for (const feRoot of feRoots) {
    for (const relCandidate of PAGE_CANDIDATE_DIRS) {
      const startDir = path.join(feRoot, relCandidate);
      if (!(await isDirectory(startDir))) continue;

      const queue: Array<{ dir: string; depth: number }> = [{ dir: startDir, depth: 0 }];
      while (queue.length > 0 && grouped.size < 120) {
        const cur = queue.shift()!;
        let entries;
        try {
          entries = await fs.readdir(cur.dir, { withFileTypes: true });
        } catch {
          continue;
        }

        const dirRel = path.relative(realRoot, cur.dir).split(path.sep).join('/') || '.';
        for (const entry of entries) {
          if (entry.name.startsWith('.')) continue;
          const full = path.join(cur.dir, entry.name);
          if (entry.isDirectory()) {
            if (cur.depth >= 3) continue;
            if (PAGE_SKIP_DIRS.has(entry.name.toLowerCase())) continue;
            if (excludeOtherRoots.has(full)) continue;
            queue.push({ dir: full, depth: cur.depth + 1 });
          } else if (entry.isFile()) {
            const lower = entry.name.toLowerCase();
            if (isMinifiedFileName(entry.name)) continue;
            if (lower.endsWith('.d.ts') || /\.(test|spec)\.[a-z0-9]+$/i.test(lower)) continue;
            if (!CODE_EXTS.has(path.extname(lower))) continue;
            let set = grouped.get(dirRel);
            if (!set) {
              if (grouped.size >= 120) break;
              set = new Set<string>();
              grouped.set(dirRel, set);
            }
            set.add(entry.name);
          }
        }
      }
    }
  }

  return Array.from(grouped.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .slice(0, 120)
    .map(([dir, files]) => ({
      dir,
      files: Array.from(files).sort().slice(0, 20),
    }));
}

/** 规范化检测到的前端代理/baseURL 前缀（统一以 / 开头且无尾斜杠） */
function normalizePrefix(raw: string): string | null {
  const cleaned = raw.trim().replace(/^\^/, '').replace(/\/+$/, '');
  if (!cleaned || cleaned === '/' || /^https?:\/\//i.test(cleaned)) return null;
  return cleaned.startsWith('/') ? cleaned : `/${cleaned}`;
}

/**
 * 探测前端配置中常见的接口前缀与开发代理前缀（vite.config / vue.config / .env / request 封装）：
 * 用于跨端配对时剥离如 `/api`、`/prod-api` 等代理转发前缀。
 */
export async function detectFrontendProxyPrefixes(repoPath: string, roots?: string[]): Promise<string[]> {
  const feRoots = roots ?? await discoverFrontendRoots(repoPath);
  const prefixes = new Set<string>();

  const configFiles = [
    'vite.config.ts',
    'vite.config.js',
    'vite.config.mjs',
    'vite.config.cjs',
    'vue.config.js',
    'vue.config.ts',
    'vue.config.cjs',
  ];
  const envFiles = ['.env', '.env.development', '.env.production', '.env.local'];
  const requestFiles = [
    'src/utils/request.ts',
    'src/utils/request.js',
    'src/utils/http.ts',
    'src/utils/http.js',
    'src/api/request.ts',
    'src/api/request.js',
    'src/api/index.ts',
    'src/api/index.js',
    'src/router/axios.ts',
    'src/router/axios.js',
    'src/utils/axios.ts',
    'src/utils/axios.js',
    'src/utils/http/index.ts',
    'src/utils/http/index.js',
    'src/utils/http/axios/index.ts',
    'src/utils/http/axios/index.js',
    'src/config/axios/index.ts',
    'src/config/axios/index.js',
  ];

  for (const feRoot of feRoots) {
    for (const cfg of configFiles) {
      const full = path.join(feRoot, cfg);
      const text = await fs.readFile(full, 'utf8').catch(() => '');
      if (!text) continue;

      // 使用引号/括号感知的区块提取完整 proxy: { ... }，覆盖多代理规则与 pathRewrite
      const proxyHeaderRe = /\bproxy\s*:\s*\{/g;
      let pm: RegExpExecArray | null;
      while ((pm = proxyHeaderRe.exec(text)) !== null) {
        const openIdx = pm.index + pm[0].length - 1;
        const block = extractBracedBlock(text, openIdx, 8000);
        if (!block) continue;
        const keyRe = /(['"])(\^?\/[A-Za-z0-9_/-]+)\1\s*:/g;
        let m: RegExpExecArray | null;
        while ((m = keyRe.exec(block)) !== null) {
          const norm = normalizePrefix(m[2]);
          if (norm) prefixes.add(norm);
        }
      }

      // 独立匹配 pathRewrite: { '^/prod-api': '' }
      const rewriteBlockRe = /\bpathRewrite\s*:\s*\{/g;
      let rbm: RegExpExecArray | null;
      while ((rbm = rewriteBlockRe.exec(text)) !== null) {
        const openIdx = rbm.index + rbm[0].length - 1;
        const block = extractBracedBlock(text, openIdx, 2000);
        if (!block) continue;
        const keyRe = /(['"])(\^?\/[A-Za-z0-9_/-]+)\1\s*:/g;
        let m: RegExpExecArray | null;
        while ((m = keyRe.exec(block)) !== null) {
          const norm = normalizePrefix(m[2]);
          if (norm) prefixes.add(norm);
        }
      }

      // 匹配 path.replace(/^\/api/, '') 里的前缀
      const rewriteRe = /\.replace\(\s*\/\^?\\\/([A-Za-z0-9_/-]+)\//g;
      let rm: RegExpExecArray | null;
      while ((rm = rewriteRe.exec(text)) !== null) {
        const norm = normalizePrefix(`/${rm[1]}`);
        if (norm) prefixes.add(norm);
      }
    }

    for (const envName of envFiles) {
      const text = await fs.readFile(path.join(feRoot, envName), 'utf8').catch(() => '');
      if (!text) continue;
      // 兼容直写前缀（/prod-api）与带协议域名的完整地址（http://localhost:8080/prod-api）
      const envRe =
        /(?:VITE|VUE_APP|REACT_APP|NEXT_PUBLIC)_[A-Z0-9_]*(?:API|BASE|PREFIX)[A-Z0-9_]*\s*=\s*['"]?(?:https?:\/\/[^/\s'"#]+)?(\/[A-Za-z0-9_/-]+)['"]?/g;
      let m: RegExpExecArray | null;
      while ((m = envRe.exec(text)) !== null) {
        const norm = normalizePrefix(m[1]);
        if (norm) prefixes.add(norm);
      }
    }

    for (const reqFile of requestFiles) {
      const text = await fs.readFile(path.join(feRoot, reqFile), 'utf8').catch(() => '');
      if (!text) continue;
      const baseRe = /\bbaseURL\s*[:=]\s*(['"])(?:https?:\/\/[^/'"]+)?(\/[A-Za-z0-9_/-]+)\1/g;
      let m: RegExpExecArray | null;
      while ((m = baseRe.exec(text)) !== null) {
        const norm = normalizePrefix(m[2]);
        if (norm) prefixes.add(norm);
      }
    }
  }

  return Array.from(prefixes).sort((a, b) => b.length - a.length);
}

/** 根据字符偏移计算 1-based 行号 */
function lineNumberAt(content: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < content.length; i += 1) {
    if (content.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

/** 从当前文件定位索引中只有名称的调用方，返回方法范围和方法内首次调用目标 API 的行号。 */
export function locateFrontendCaller(content: string, filePath: string, caller: string, apiName: string) {
  const ext = path.extname(filePath).toLowerCase();
  if (!CODE_EXTS.has(ext)) return undefined;
  // Vue 只解析顶层 script，保留原文件偏移，模板事件和注释里的同名文本不会参与匹配。
  const scripts = ext === '.vue'
    ? htmlParser.parse(content).topNode.getChildren('Element').flatMap(element => element.getChildren('ScriptText'))
    : [{ from: 0, to: content.length }];
  const parser = jsParser.configure({ dialect: ['.tsx', '.jsx', '.vue'].includes(ext) ? 'ts jsx' : 'ts' });
  const matches: Array<{ startLine: number; endLine: number; callLine?: number }> = [];
  for (const script of scripts) {
    const code = content.slice(script.from, script.to);
    const sourceLine = (offset: number) => lineNumberAt(content, script.from + offset);
    parser.parse(code).iterate({ enter(ref) {
      if (!['Property', 'MethodDeclaration', 'FunctionDeclaration', 'VariableDefinition'].includes(ref.name)) return;
      const node = ref.node;
      const name = ref.name === 'VariableDefinition' ? node
        : node.getChild('PropertyDefinition') ?? node.getChild('VariableDefinition');
      if (!name || code.slice(name.from, name.to) !== caller) return;

      // 方法简写、function 声明及赋给属性或变量的箭头函数都以自己的函数体为搜索边界。
      let body = node.getChild('Block') ?? node.getChild('ArrowFunction') ?? node.getChild('FunctionExpression');
      if (ref.name === 'VariableDefinition') {
        let next = node.nextSibling;
        if (next?.name === 'TypeAnnotation') next = next.nextSibling;
        const value = next?.name === 'Equals' ? next.nextSibling : null;
        if (value && ['ArrowFunction', 'FunctionExpression'].includes(value.name)) body = value;
      }
      if (!body) return;
      let callLine: number | undefined;
      body.cursor().iterate(call => {
        if (callLine !== undefined) return false;
        if (call.name !== 'CallExpression') return;
        let callee = call.node.firstChild;
        if (callee?.name === 'InstantiationExpression') callee = callee.firstChild;
        if (callee?.name === 'MemberExpression') callee = callee.getChild('PropertyName');
        if (callee && code.slice(callee.from, callee.to) === apiName) callLine = sourceLine(callee.from);
      });
      matches.push({ startLine: sourceLine(name.from), endLine: sourceLine(body.to - 1), callLine });
    } });
  }
  // 多个同名方法时只接受能唯一确认的调用点，避免选中另一个方法。
  if (matches.length === 1) return matches[0];
  const callers = matches.filter(match => match.callLine !== undefined);
  return callers.length === 1 ? callers[0] : undefined;
}

/** 向上回溯最多 18 行，提取包含当前请求调用的外层导出或局部函数名（兼容 TS 类型标注与多行参数） */
function extractEnclosingFnName(lines: string[], callLineIdx: number): string | undefined {
  const minIdx = Math.max(0, callLineIdx - 18);
  for (let i = callLineIdx; i >= minIdx; i -= 1) {
    const line = lines[i];
    // export function foo(...) / export async function foo<T>(...): Promise<R>
    const fnMatch = line.match(
      /\b(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\(/,
    );
    if (fnMatch) return fnMatch[1];

    // export const foo: Type = (...) => / const foo = async (...): Promise<T> => / const foo = function
    const varMatch = line.match(
      /\b(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)(?:\s*:\s*[^=]+)?\s*=\s*(?:async\s*)?(?:<[^=]+?>\s*)?(?:\([^)]*\)(?:\s*:\s*[^=>{]+)?\s*=>|[A-Za-z_$][\w$]*\s*=>|function\b)/,
    );
    if (varMatch) return varMatch[1];

    // 多行参数箭头函数声明头：export const foo = async (\n ... \n): Promise<T> => {
    const multiArrowHead = line.match(
      /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)(?:\s*:\s*[^=]+)?\s*=\s*(?:async\s*)?(?:<[^(\n]+>\s*)?\(/,
    );
    if (multiArrowHead) {
      const lookEnd = Math.min(callLineIdx, i + 6);
      const headSlice = lines.slice(i, lookEnd + 1).join('\n');
      if (/=>/.test(headSlice)) return multiArrowHead[1];
    }

    // 对象方法简写（含可选 TS 返回类型）：fetchInfo(query): Promise<any> { 或 fetchInfo: (query) =>
    const objMethodMatch = line.match(
      /^\s*(?:async\s+)?([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\([^)]*\)(?:\s*:\s*[^{\n]+)?\s*\{/,
    );
    if (
      objMethodMatch &&
      !['if', 'for', 'while', 'switch', 'catch', 'return', 'constructor'].includes(
        objMethodMatch[1],
      )
    ) {
      return objMethodMatch[1];
    }
    const objArrowMatch = line.match(
      /^\s*([A-Za-z_$][\w$]*)\s*:\s*(?:async\s*)?(?:\([^)]*\)(?:\s*:\s*[^=>{]+)?\s*=>|[A-Za-z_$][\w$]*\s*=>)/,
    );
    if (objArrowMatch) return objArrowMatch[1];
  }
  return undefined;
}

/** 清理模板字符串或拼接 URL 中的空白，保留 `${param}` 占位符 */
function normalizeUrl(rawUrl: string): string {
  const cleaned = rawUrl.trim().replace(/\s+/g, '');
  if (!cleaned) return '';
  return cleaned;
}

/** 判断提取到的 URL 是否像真实的 HTTP/API 路径 */
function looksLikeApiUrl(url: string): boolean {
  if (!url || url.length < 2) return false;
  // 过滤示例代码或注释中的省略占位符（如 '/...'、'...'、'/…'）
  if (/^\/?(?:\.{2,}|…)$/.test(url)) return false;
  if (url.startsWith('/') || url.startsWith('http://') || url.startsWith('https://')) return true;
  if (url.includes('/') && !url.startsWith('./') && !url.startsWith('../')) return true;
  if (/^\$\{[^}]+\}\//.test(url)) return true;
  return false;
}

/**
 * 剥离 JS/TS 源码中的单行与块级注释，同时以空格等长替换非换行字符：
 * 1. 准确跳过字符串、模板字符串（含 `${...}` 插值）与正则字面量中的 `//` / `/*`；
 * 2. 完整保留 `\r` 与 `\n`，确保剥离注释后所有字符偏移和 1-based 行号完全不变。
 */
function stripJsCommentsPreserveLines(content: string): string {
  const out: string[] = [];
  const stack: string[] = [];
  let inQuote: "'" | '"' | null = null;
  let inTemplate = false;
  let inRegex = false;
  let inRegexClass = false;
  let canStartRegex = true;

  for (let i = 0; i < content.length; i += 1) {
    const ch = content[i];
    const next = content[i + 1];

    if (inQuote) {
      out.push(ch);
      if (ch === '\\' && i + 1 < content.length) {
        out.push(content[i + 1]);
        i += 1;
        continue;
      }
      if (ch === inQuote) {
        inQuote = null;
        canStartRegex = false;
      }
      continue;
    }

    if (inTemplate) {
      if (ch === '\\' && i + 1 < content.length) {
        out.push(ch, content[i + 1]);
        i += 1;
        continue;
      }
      if (ch === '$' && next === '{') {
        out.push('${');
        stack.push('${');
        inTemplate = false;
        canStartRegex = true;
        i += 1;
        continue;
      }
      out.push(ch);
      if (ch === '`') {
        inTemplate = false;
        canStartRegex = false;
      }
      continue;
    }

    if (inRegex) {
      out.push(ch);
      if (ch === '\\' && i + 1 < content.length) {
        out.push(content[i + 1]);
        i += 1;
        continue;
      }
      if (ch === '[') {
        inRegexClass = true;
        continue;
      }
      if (ch === ']' && inRegexClass) {
        inRegexClass = false;
        continue;
      }
      if (ch === '/' && !inRegexClass) {
        inRegex = false;
        canStartRegex = false;
      }
      if (ch === '\n' || ch === '\r') {
        inRegex = false;
        inRegexClass = false;
        canStartRegex = true;
      }
      continue;
    }

    // 单行注释：保留换行符，其余替换为空格
    if (ch === '/' && next === '/') {
      out.push(' ', ' ');
      i += 2;
      while (i < content.length && content[i] !== '\n' && content[i] !== '\r') {
        out.push(' ');
        i += 1;
      }
      if (i < content.length) {
        out.push(content[i]);
      }
      continue;
    }

    // 块级注释：保留其中的换行与回车，其余替换为空格
    if (ch === '/' && next === '*') {
      out.push(' ', ' ');
      i += 2;
      while (i < content.length) {
        const c = content[i];
        if (c === '*' && content[i + 1] === '/') {
          out.push(' ', ' ');
          i += 1;
          break;
        }
        out.push(c === '\n' || c === '\r' ? c : ' ');
        i += 1;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      inQuote = ch;
      out.push(ch);
      continue;
    }

    if (ch === '`') {
      inTemplate = true;
      out.push(ch);
      continue;
    }

    if (ch === '/' && canStartRegex) {
      inRegex = true;
      inRegexClass = false;
      out.push(ch);
      continue;
    }

    if (ch === '{' || ch === '(' || ch === '[') {
      stack.push(ch);
      canStartRegex = true;
      out.push(ch);
      continue;
    }

    if (ch === '}' || ch === ')' || ch === ']') {
      const popped = stack.pop();
      if (popped === '${') {
        inTemplate = true;
      }
      canStartRegex = ch === '}';
      out.push(ch);
      continue;
    }

    out.push(ch);
    if (!/\s/.test(ch)) {
      if (/[=,:;!?&|^~+\-*%<>]/.test(ch)) {
        canStartRegex = true;
      } else if (/[A-Za-z0-9_$]/.test(ch)) {
        // return / typeof / yield 等关键字后允许直接跟正则字面量
        const tail = content.slice(Math.max(0, i - 10), i + 1);
        canStartRegex =
          /(?:^|[^A-Za-z0-9_$])(?:return|throw|case|typeof|void|delete|in|of|yield|await|else|do)$/.test(
            tail,
          );
      } else {
        canStartRegex = false;
      }
    }
  }

  return out.join('');
}

/** 收集同文件内的字符串常量与枚举/常量对象映射（如 `const BASE = '/api'`、`enum Api { List = '/...' }`） */
function collectLocalUrlConstants(content: string): {
  constMap: Map<string, string>;
  memberMap: Map<string, string>;
} {
  const constMap = new Map<string, string>();
  const memberMap = new Map<string, string>();

  // 1. 提取单行字符串常量声明（按出现顺序支持前面常量被后续常量引用）
  const scalarRe =
    /\b(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)(?:\s*:\s*string)?\s*=\s*([^\n;]+)/g;
  let sm: RegExpExecArray | null;
  while ((sm = scalarRe.exec(content)) !== null) {
    const varName = sm[1];
    const rhs = sm[2].replace(/\/\/[^\n]*$/, '').trim();
    if (!rhs || rhs.startsWith('{') || rhs.startsWith('(') || rhs.startsWith('[')) continue;
    const resolved = resolveJsUrlExpr(rhs, constMap, memberMap);
    if (resolved && looksLikeApiUrl(resolved)) {
      constMap.set(varName, resolved);
    }
  }

  // 2. 提取 TypeScript enum 与常量对象（如 enum Api { List = '/...' } / const Api = { List: '/...' }）
  const enumHeaderRe = /\b(?:export\s+)?enum\s+([A-Za-z_$][\w$]*)\s*\{/g;
  let em: RegExpExecArray | null;
  while ((em = enumHeaderRe.exec(content)) !== null) {
    const enumName = em[1];
    const body = extractBracedBlock(content, em.index + em[0].length - 1, 6000);
    if (!body) continue;
    for (const seg of splitTopLevel(body, ',')) {
      const cleaned = seg.replace(/^(?:\s|\/\/[^\n]*|\/\*[\s\S]*?\*\/)+/, '').trim();
      const kv = cleaned.match(/^([A-Za-z_$][\w$]*)\s*=\s*([\s\S]+)$/);
      if (!kv) continue;
      const val = resolveJsUrlExpr(kv[2].replace(/\/\/[^\n]*$/, '').trim(), constMap, memberMap);
      if (val) memberMap.set(`${enumName}.${kv[1]}`, val);
    }
  }

  const objHeaderRe =
    /\b(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)(?:\s*:\s*[^=]+)?\s*=\s*\{/g;
  let om: RegExpExecArray | null;
  while ((om = objHeaderRe.exec(content)) !== null) {
    const objName = om[1];
    const body = extractBracedBlock(content, om.index + om[0].length - 1, 6000);
    if (!body) continue;
    for (const seg of splitTopLevel(body, ',')) {
      const cleaned = seg.replace(/^(?:\s|\/\/[^\n]*|\/\*[\s\S]*?\*\/)+/, '').trim();
      const kv = cleaned.match(/^(?:['"]?)([A-Za-z_$][\w$]*)(?:['"]?)\s*:\s*([\s\S]+)$/);
      if (!kv) continue;
      const val = resolveJsUrlExpr(kv[2].replace(/\/\/[^\n]*$/, '').trim(), constMap, memberMap);
      if (val) memberMap.set(`${objName}.${kv[1]}`, val);
    }
  }

  return { constMap, memberMap };
}

/**
 * 解析 JS/TS 请求路径表达式（兼容字面量、模板字符串、本地常量/枚举引用及 `+` 字符串拼接）：
 * 对模板字符串中未知的动态插值（如 `${id}`）必须原样保留，仅替换已解析出的常量引用。
 */
function resolveJsUrlExpr(
  rawExpr: string,
  constMap: Map<string, string>,
  memberMap: Map<string, string>,
): string {
  const expr = rawExpr.replace(/\s+as\s+[A-Za-z_$][\w$<>\[\]\s|&]*$/, '').trim();
  if (!expr) return '';

  const parts = splitTopLevel(expr, '+');
  if (parts.length === 1) {
    const single = parts[0].trim();
    const quoteMatch = single.match(/^(['"])((?:\\.|(?!\1)[\s\S])*)\1$/);
    if (quoteMatch) return quoteMatch[2];

    const tplMatch = single.match(/^`((?:\\.|[^`])*)`$/);
    if (tplMatch) {
      return tplMatch[1].replace(/\$\{([^}]+)\}/g, (full, inner) => {
        const key = String(inner).trim();
        if (constMap.has(key)) return constMap.get(key)!;
        if (memberMap.has(key)) return memberMap.get(key)!;
        return full;
      });
    }

    if (/^[A-Za-z_$][\w$]*$/.test(single)) {
      return constMap.get(single) ?? '';
    }
    const memMatch = single.match(/^([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)$/);
    if (memMatch) {
      return memberMap.get(`${memMatch[1]}.${memMatch[2]}`) ?? '';
    }
    return '';
  }

  // 多段 `+` 拼接：至少有一段能解析出静态片段/已知常量，未知变量段统一占位为 ${param}
  let hasStaticAnchor = false;
  let combined = '';
  for (const part of parts) {
    const p = part.trim();
    if (!p) continue;
    const resolvedPart = resolveJsUrlExpr(p, constMap, memberMap);
    if (resolvedPart) {
      hasStaticAnchor = true;
      combined += resolvedPart;
    } else {
      combined += '${param}';
    }
  }

  return hasStaticAnchor ? combined : '';
}

/** 收集当前文件内所有 HTTP 请求客户端标识符（内置白名单 + 导入自请求相关模块的名称） */
function collectKnownHttpClients(content: string): string[] {
  const clients = new Set<string>(DEFAULT_HTTP_CLIENTS);

  const importRe =
    /\bimport\s+([\s\S]{1,220}?)\s+from\s+(['"])([^'"]+)\2/g;
  let im: RegExpExecArray | null;
  while ((im = importRe.exec(content)) !== null) {
    const spec = im[3];
    if (!/(?:request|axios|http|fetch|service|ajax|alova)/i.test(spec)) continue;
    const clause = im[1].trim();
    const defMatch = clause.match(/^([A-Za-z_$][\w$]*)(?:\s*,|$)/);
    if (defMatch && defMatch[1] !== 'type') clients.add(defMatch[1]);
    const namedMatch = clause.match(/\{([^}]+)\}/);
    if (namedMatch) {
      for (const item of namedMatch[1].split(',')) {
        const aliasMatch = item.trim().match(/(?:[A-Za-z_$][\w$]*\s+as\s+)?([A-Za-z_$][\w$]*)$/);
        if (aliasMatch && !ACTION_FN_METHODS[aliasMatch[1]] && aliasMatch[1] !== 'httpAction') {
          clients.add(aliasMatch[1]);
        }
      }
    }
  }

  const reqRe =
    /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\s*\(\s*(['"])([^'"]+)\2\s*\)/g;
  let rm: RegExpExecArray | null;
  while ((rm = reqRe.exec(content)) !== null) {
    if (/(?:request|axios|http|fetch|service|ajax|alova)/i.test(rm[3])) {
      clients.add(rm[1]);
    }
  }

  return Array.from(clients).sort((a, b) => b.length - a.length);
}

/** 从单个源码文件文本中提取前端 API 请求定义 */
function parseApiRoutesFromText(relPath: string, content: string): RouteSummary[] {
  // 先剥离 JS/TS 注释（等长空格替换），防止注释里的示例代码（如 axios.post('/...')）被误判为接口路由
  const code = stripJsCommentsPreserveLines(content);
  const found: RouteSummary[] = [];
  const lines = code.split(/\r?\n/);
  const dedup = new Set<string>();
  const { constMap, memberMap } = collectLocalUrlConstants(code);
  const clientAlternation = collectKnownHttpClients(code).map(escapeRegExp).join('|');

  const pushRoute = (method: string, rawUrl: string, offset: number) => {
    const url = normalizeUrl(rawUrl);
    if (!looksLikeApiUrl(url)) return;
    const upperMethod = method.toUpperCase();
    const line = lineNumberAt(code, offset);
    const fnName = extractEnclosingFnName(lines, line - 1);
    const routeLabel = `${upperMethod} ${url}`;
    const key = `${routeLabel}|${relPath}|${fnName || line}`;
    if (dedup.has(key)) return;
    dedup.add(key);
    found.push({
      route: routeLabel,
      handler: relPath,
      middleware: [],
      consumers: [],
      flows: [],
      routeKind: 'frontend_api',
      framework: 'frontend_api',
      method: upperMethod,
      ...(fnName ? { fnName } : {}),
      line,
    });
  };

  let match: RegExpExecArray | null;

  // 模式 1：对象配置式调用 client({ url: ... }) / client.request({ ... }) / this.$http({ ... })
  const objCallRe = new RegExp(
    `(?:this\\.(?=\\$)|(?<![A-Za-z0-9_$.]))(?:${clientAlternation})(?:\\.request)?\\s*(?:<[^()\\n]{1,160}>)?\\s*\\(\\s*\\{`,
    'g',
  );
  while ((match = objCallRe.exec(code)) !== null) {
    const openBraceIdx = match.index + match[0].length - 1;
    const block = extractBracedBlock(code, openBraceIdx, 4000);
    if (!block) continue;
    const urlExpr = extractObjectPropExpr(block, 'url');
    if (!urlExpr) continue;
    const resolvedUrl = resolveJsUrlExpr(urlExpr, constMap, memberMap);
    if (!resolvedUrl) continue;
    const methodExpr = extractObjectPropExpr(block, 'method');
    const methodLit = methodExpr?.match(/^(['"`])([a-zA-Z]+)\1$/)?.[2];
    pushRoute(methodLit || 'GET', resolvedUrl, match.index);
  }

  // 模式 2：方法快捷式（兼容 Vben/芋道对象首参 `defHttp.get({ url: Api.List })` 与传统 `axios.post('/...')`）
  const shortCallRe = new RegExp(
    `(?:this\\.(?=\\$)|(?<![A-Za-z0-9_$.]))(?:${clientAlternation})\\.(get|post|put|delete|patch|head|options|download|upload)\\b`,
    'gi',
  );
  while ((match = shortCallRe.exec(code)) !== null) {
    const openParenIdx = findCallOpenParen(code, match.index + match[0].length);
    if (openParenIdx < 0) continue;
    const args = extractCallArgs(code, openParenIdx, 2500);
    if (args.length === 0) continue;

    const rawVerb = match[1].toLowerCase();
    let method =
      rawVerb === 'download' ? 'GET' : rawVerb === 'upload' ? 'POST' : rawVerb.toUpperCase();
    let rawUrl = '';

    if (args[0].startsWith('{')) {
      const innerObj = extractBracedBlock(args[0], 0, 2500);
      if (!innerObj) continue;
      const urlExpr = extractObjectPropExpr(innerObj, 'url');
      if (!urlExpr) continue;
      rawUrl = resolveJsUrlExpr(urlExpr, constMap, memberMap);
      const methodExpr = extractObjectPropExpr(innerObj, 'method');
      const methodLit = methodExpr?.match(/^(['"`])([a-zA-Z]+)\1$/)?.[2];
      if (methodLit) method = methodLit.toUpperCase();
    } else {
      rawUrl = resolveJsUrlExpr(args[0], constMap, memberMap);
    }

    if (rawUrl) pushRoute(method, rawUrl, match.index);
  }

  // 模式 3：函数式请求封装（Jeecg 等：getAction / postAction / putAction / deleteAction / downFile / httpAction）
  const actionFnRe =
    /(?<![A-Za-z0-9_$.])(getAction|postAction|putAction|deleteAction|downFile|httpAction)\b/g;
  while ((match = actionFnRe.exec(code)) !== null) {
    const fn = match[1];
    const openParenIdx = findCallOpenParen(code, match.index + match[0].length);
    if (openParenIdx < 0) continue;
    const args = extractCallArgs(code, openParenIdx, 2000);
    if (args.length === 0) continue;

    let method = ACTION_FN_METHODS[fn] || 'POST';
    if (fn === 'httpAction' && args.length >= 3) {
      const mLit = args[2].match(/^(['"`])([a-zA-Z]+)\1$/)?.[2];
      if (mLit) method = mLit.toUpperCase();
    }

    let rawUrl = '';
    if (args[0].startsWith('{')) {
      const innerObj = extractBracedBlock(args[0], 0, 2000);
      if (!innerObj) continue;
      const urlExpr = extractObjectPropExpr(innerObj, 'url');
      if (urlExpr) rawUrl = resolveJsUrlExpr(urlExpr, constMap, memberMap);
    } else {
      rawUrl = resolveJsUrlExpr(args[0], constMap, memberMap);
    }

    if (rawUrl) pushRoute(method, rawUrl, match.index);
  }

  // 模式 4：原生 fetch(urlExpr, { method })
  const fetchCallRe = /(?<![A-Za-z0-9_$.])fetch\s*\(/g;
  while ((match = fetchCallRe.exec(code)) !== null) {
    const openParenIdx = match.index + match[0].length - 1;
    const args = extractCallArgs(code, openParenIdx, 1500);
    if (args.length === 0) continue;
    const rawUrl = resolveJsUrlExpr(args[0], constMap, memberMap);
    if (!rawUrl) continue;

    let method = 'GET';
    if (args[1]?.startsWith('{')) {
      const optsObj = extractBracedBlock(args[1], 0, 1500);
      const methodExpr = optsObj ? extractObjectPropExpr(optsObj, 'method') : null;
      const methodLit = methodExpr?.match(/^(['"`])([a-zA-Z]+)\1$/)?.[2];
      if (methodLit) method = methodLit.toUpperCase();
    }
    pushRoute(method, rawUrl, match.index);
  }

  return found;
}

/**
 * 提取纯前端或全栈任意子目录结构中定义的前端 API 请求列表：
 * 1. 先通过 `discoverFrontendRoots` 探测所有前端子项目根目录；
 * 2. 优先扫描 `src/api`、`src/services` 及模块内的 `*Api.ts`/`api/` 文件；
 * 3. 若某个前端根目录从优先文件中未提取到任何路由，则回退扫描其 `src/` 下全部源码文件。
 */
export async function extractFrontendApiRoutes(repoPath: string, roots?: string[]): Promise<RouteSummary[]> {
  const realRoot = await fs.realpath(path.resolve(repoPath)).catch(() => path.resolve(repoPath));
  const feRoots = roots ?? await discoverFrontendRoots(realRoot);
  const excludeOtherRoots = new Set(feRoots.filter((r) => r !== realRoot));

  const routes: RouteSummary[] = [];
  const seenFiles = new Set<string>();

  for (const feRoot of feRoots) {
    if (routes.length >= MAX_API_ROUTES) break;
    const priorityFiles: string[] = [];

    for (const relDir of PREFERRED_API_DIRS) {
      const absDir = path.join(feRoot, relDir);
      if (!(await isDirectory(absDir))) continue;
      const files = await collectSourceFiles(realRoot, absDir, excludeOtherRoots);
      for (const f of files) {
        if (!seenFiles.has(f)) {
          seenFiles.add(f);
          priorityFiles.push(f);
        }
      }
    }

    // 补充扫描 src/ 下模块内部按 api 目录或 *Api.ts 命名的文件（如 src/views/report/reportApi.ts）
    const srcDir = path.join(feRoot, 'src');
    let allSrcFiles: string[] | null = null;
    if (await isDirectory(srcDir)) {
      allSrcFiles = await collectSourceFiles(realRoot, srcDir, excludeOtherRoots);
      for (const f of allSrcFiles) {
        if (seenFiles.has(f)) continue;
        const relToFe = path.relative(feRoot, f).split(path.sep).join('/');
        if (MODULE_API_FILE_RE.test(relToFe)) {
          seenFiles.add(f);
          priorityFiles.push(f);
        }
      }
    }

    let extractedForRoot = 0;
    const parseAndCollect = async (absFiles: string[]) => {
      for await (const { absFile, content } of readSourceBatches(absFiles)) {
        if (!content) continue;
        const relPosix = path.relative(realRoot, absFile).split(path.sep).join('/');
        const parsed = parseApiRoutesFromText(relPosix, content);
        for (const item of parsed) {
          routes.push(item);
          extractedForRoot += 1;
          if (routes.length >= MAX_API_ROUTES) return;
        }
      }
    };

    await parseAndCollect(priorityFiles);

    // 若优先接口文件中未提取到任何路由，则回退扫描该前端根下的全部源码（如请求直写在 .vue 页面内）
    if (extractedForRoot === 0 && routes.length < MAX_API_ROUTES) {
      const fallbackFiles =
        allSrcFiles ??
        (feRoot !== realRoot
          ? await collectSourceFiles(realRoot, feRoot, excludeOtherRoots)
          : []);
      const remaining = fallbackFiles.filter((f) => {
        if (seenFiles.has(f)) return false;
        seenFiles.add(f);
        return true;
      });
      await parseAndCollect(remaining);
    }
  }

  return routes;
}

/** 根据 API 文件相对路径推断所属的前端源码扫描目录（兼容任意子目录命名如 UI/src/...） */
async function resolveFrontendSearchDir(
  realRoot: string,
  apiRelPath: string,
): Promise<string | null> {
  const norm = apiRelPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const srcIdx = norm.indexOf('/src/');
  if (srcIdx > 0) {
    const subSrc = path.join(realRoot, norm.slice(0, srcIdx), 'src');
    if (await isDirectory(subSrc)) return subSrc;
  }
  if (norm.startsWith('src/')) {
    const rootSrc = path.join(realRoot, 'src');
    if (await isDirectory(rootSrc)) return rootSrc;
  }

  // 匹配包含该文件的最具体前端根目录
  const feRoots = (await discoverFrontendRoots(realRoot)).sort((a, b) => b.length - a.length);
  const absApi = path.resolve(realRoot, norm);
  for (const feRoot of feRoots) {
    const rel = path.relative(feRoot, absApi);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      const feSrc = path.join(feRoot, 'src');
      if (await isDirectory(feSrc)) return feSrc;
      return feRoot;
    }
  }

  const fallbackSrc = path.join(realRoot, 'src');
  return (await isDirectory(fallbackSrc)) ? fallbackSrc : null;
}

/**
 * 为指定前端 API 封装函数查找调用方页面/组件（弥补 Tree-sitter 对 Vue SFC `<script>` 解析不足）：
 * 根据 `apiRelPath` 自动定位所属前端子目录的 `src/`，检索引用并调用了该函数名的页面/组件与行号。
 */
export async function findFrontendApiCallers(
  repoPath: string,
  fnName: string,
  apiRelPath: string,
): Promise<Array<{ name: string; filePath: string; line: number }>> {
  if (!fnName) return [];
  const realRoot = await fs.realpath(path.resolve(repoPath)).catch(() => path.resolve(repoPath));
  const searchDir = await resolveFrontendSearchDir(realRoot, apiRelPath);
  if (!searchDir) return [];

  const files = await collectSourceFiles(realRoot, searchDir);
  const apiBase = path.basename(apiRelPath, path.extname(apiRelPath));
  const escapedFn = escapeRegExp(fnName);
  const escapedBase = escapeRegExp(apiBase);
  const importHintRe = new RegExp(
    `(?:import|require)[\\s\\S]{0,400}(?:['"\`][^'"\`]*\\b${escapedBase}\\b[^'"\`]*['"\`]|\\b${escapedFn}\\b)`,
  );
  // 匹配实际调用 `fnName(`，排除 `function fnName(` 声明本身
  const callRe = new RegExp(`(?<!function\\s+)\\b${escapedFn}\\s*\\(`, 'm');
  const callers: Array<{ name: string; filePath: string; line: number }> = [];

  const candidates = files.filter(file => path.relative(realRoot, file).split(path.sep).join('/') !== apiRelPath);
  for await (const { absFile, content } of readSourceBatches(candidates)) {
    if (!content.includes(fnName)) continue;
    const relPosix = path.relative(realRoot, absFile).split(path.sep).join('/');

    // 确认文件中显式导入了目标 API 模块或函数，且确实存在调用点
    if (!importHintRe.test(content)) continue;
    const callMatch = callRe.exec(content);
    if (!callMatch) continue;

    callers.push({
      name: path.basename(relPosix),
      filePath: relPosix,
      line: lineNumberAt(content, callMatch.index),
    });
    if (callers.length >= MAX_CALLER_RESULTS) break;
  }

  return callers;
}
