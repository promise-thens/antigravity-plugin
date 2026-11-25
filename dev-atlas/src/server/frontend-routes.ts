import fs from 'node:fs/promises';
import path from 'node:path';
import type { RouteSummary } from '../shared/protocol.js';

const MAX_API_ROUTES = 400;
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
      const fullPath = path.join(dir, entry.name);
      const st = await fs.stat(fullPath).catch(() => null);
      if (!st || st.size > MAX_API_FILE_BYTES) continue;
      results.push(fullPath);
    }
  }

  return results.sort((a, b) =>
    path.relative(rootDir, a).localeCompare(path.relative(rootDir, b)),
  );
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
 * 自动探测项目中所有前端根路径（兼容根目录直放 src，以及任意命名的如 UI/、web-ui/、frontend/ 等子目录）：
 * 1. 检查根目录及深度 1~2 层的子目录（跳过构建目录与源码内部子目录如 src/views）；
 * 2. 命中前端 package.json 依赖、前端视图源码信号或约定接口目录即纳入；
 * 3. 若根目录下存在 src/ 且无独立后端标记阻塞，也保留根目录以完全兼容老单仓结构。
 */
export async function discoverFrontendRoots(repoPath: string): Promise<string[]> {
  const realRoot = await fs.realpath(path.resolve(repoPath)).catch(() => path.resolve(repoPath));
  const candidates: string[] = [realRoot];

  // 收集 1~2 层候选子目录，跳过常见源码内部目录和构建/隐藏目录
  let level1: string[] = [];
  try {
    const entries = await fs.readdir(realRoot, { withFileTypes: true });
    level1 = entries
      .filter(
        (e) =>
          e.isDirectory() &&
          !SKIP_DIR_NAMES.has(e.name) &&
          !SUBPROJECT_SKIP_SRC_NAMES.has(e.name) &&
          !e.name.startsWith('.'),
      )
      .map((e) => path.join(realRoot, e.name));
  } catch {
    level1 = [];
  }
  candidates.push(...level1);

  for (const dir1 of level1) {
    try {
      const entries = await fs.readdir(dir1, { withFileTypes: true });
      for (const e of entries) {
        if (
          e.isDirectory() &&
          !SKIP_DIR_NAMES.has(e.name) &&
          !SUBPROJECT_SKIP_SRC_NAMES.has(e.name) &&
          !e.name.startsWith('.')
        ) {
          candidates.push(path.join(dir1, e.name));
        }
      }
    } catch {
      continue;
    }
  }

  const matched: string[] = [];
  for (const dir of candidates) {
    if (await hasFrontendPackageJson(dir)) {
      matched.push(dir);
      continue;
    }
    if (await hasFrontendSrcSignals(dir)) {
      matched.push(dir);
      continue;
    }
    // 根目录存在 src/ 时保底纳入，兼容纯 API 封装无视图文件的轻前端测试/单仓项目
    if (dir === realRoot && (await isDirectory(path.join(realRoot, 'src')))) {
      const isPureJava = await isDirectory(path.join(realRoot, 'src', 'main', 'java'));
      if (!isPureJava) {
        matched.push(dir);
      }
    }
  }

  return Array.from(new Set(matched)).sort();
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
export async function detectFrontendProxyPrefixes(repoPath: string): Promise<string[]> {
  const feRoots = await discoverFrontendRoots(repoPath);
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
  ];

  for (const feRoot of feRoots) {
    for (const cfg of configFiles) {
      const full = path.join(feRoot, cfg);
      const text = await fs.readFile(full, 'utf8').catch(() => '');
      if (!text) continue;
      // 匹配 proxy: { '/api': { ... } } 或 '^/api': ...
      const proxyBlockMatch = text.match(/\bproxy\s*:\s*\{([\s\S]{1,1600}?)\}/);
      if (proxyBlockMatch) {
        const keyRe = /(['"])(\^?\/[A-Za-z0-9_/-]+)\1\s*:/g;
        let m: RegExpExecArray | null;
        while ((m = keyRe.exec(proxyBlockMatch[1])) !== null) {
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
      const envRe =
        /(?:VITE|VUE_APP|REACT_APP|NEXT_PUBLIC)_[A-Z0-9_]*(?:API|BASE|PREFIX)[A-Z0-9_]*\s*=\s*['"]?(\/[A-Za-z0-9_/-]+)['"]?/g;
      let m: RegExpExecArray | null;
      while ((m = envRe.exec(text)) !== null) {
        const norm = normalizePrefix(m[1]);
        if (norm) prefixes.add(norm);
      }
    }

    for (const reqFile of requestFiles) {
      const text = await fs.readFile(path.join(feRoot, reqFile), 'utf8').catch(() => '');
      if (!text) continue;
      const baseRe = /\bbaseURL\s*:\s*(['"])(\/[A-Za-z0-9_/-]+)\1/g;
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

/** 向上回溯最多 12 行，提取包含当前请求调用的外层导出或局部函数名 */
function extractEnclosingFnName(lines: string[], callLineIdx: number): string | undefined {
  const minIdx = Math.max(0, callLineIdx - 12);
  for (let i = callLineIdx; i >= minIdx; i -= 1) {
    const line = lines[i];
    // export function foo(...) / function foo(...)
    const fnMatch = line.match(
      /\b(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/,
    );
    if (fnMatch) return fnMatch[1];
    // export const foo = (...) => / const foo = function(...)
    const varMatch = line.match(
      /\b(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/,
    );
    if (varMatch) return varMatch[1];
    const varFnMatch = line.match(
      /\b(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?function\b/,
    );
    if (varFnMatch) return varFnMatch[1];
    // 对象方法简写：fetchInfo(query) { 或 fetchInfo: (query) =>
    const objMethodMatch = line.match(/^\s*(?:async\s+)?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/);
    if (
      objMethodMatch &&
      !['if', 'for', 'while', 'switch', 'catch', 'return'].includes(objMethodMatch[1])
    ) {
      return objMethodMatch[1];
    }
    const objArrowMatch = line.match(
      /^\s*([A-Za-z_$][\w$]*)\s*:\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/,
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
  if (url.startsWith('/') || url.startsWith('http://') || url.startsWith('https://')) return true;
  if (url.includes('/') && !url.startsWith('./') && !url.startsWith('../')) return true;
  if (/^\$\{[^}]+\}\//.test(url)) return true;
  return false;
}

/** 从单个源码文件文本中提取前端 API 请求定义 */
function parseApiRoutesFromText(relPath: string, content: string): RouteSummary[] {
  const found: RouteSummary[] = [];
  const lines = content.split(/\r?\n/);
  const dedup = new Set<string>();

  const pushRoute = (method: string, rawUrl: string, offset: number) => {
    const url = normalizeUrl(rawUrl);
    if (!looksLikeApiUrl(url)) return;
    const upperMethod = method.toUpperCase();
    const line = lineNumberAt(content, offset);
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

  // 模式 1：对象配置式调用 request({ ... }) / axios({ ... }) / http({ ... }) / service({ ... })
  const objCallRe =
    /\b(?:request|axios|http|service|api|client|httpClient|apiClient)\s*\(\s*\{([\s\S]{1,700}?)\}\s*\)/g;
  let match: RegExpExecArray | null;
  while ((match = objCallRe.exec(content)) !== null) {
    const block = match[1];
    const urlMatch = block.match(/\burl\s*:\s*(['"`])((?:\\.|(?!\1).)+)\1/);
    if (!urlMatch) continue;
    const methodMatch = block.match(/\bmethod\s*:\s*(['"`])([a-zA-Z]+)\1/);
    const method = methodMatch ? methodMatch[2] : 'GET';
    pushRoute(method, urlMatch[2], match.index);
  }

  // 模式 2：快捷方法调用 axios.get('/...') / request.post('/...') / http.delete(`/...`)
  const shortCallRe =
    /\b(?:request|axios|http|service|api|client|httpClient|apiClient)\.(get|post|put|delete|patch|head|options)\s*(?:<[^>]+>)?\s*\(\s*(['"`])((?:\\.|(?!\2).)+)\2/gi;
  while ((match = shortCallRe.exec(content)) !== null) {
    pushRoute(match[1], match[3], match.index);
  }

  // 模式 3：原生 fetch('/api/...') 或 fetch(`/api/...`, { method: 'POST' })
  const fetchCallRe =
    /\bfetch\s*\(\s*(['"`])((?:\\.|(?!\1).)+)\1(?:\s*,\s*\{([\s\S]{0,300}?)\})?/g;
  while ((match = fetchCallRe.exec(content)) !== null) {
    const opts = match[3] || '';
    const methodMatch = opts.match(/\bmethod\s*:\s*(['"`])([a-zA-Z]+)\1/);
    const method = methodMatch ? methodMatch[2] : 'GET';
    pushRoute(method, match[2], match.index);
  }

  return found;
}

/**
 * 提取纯前端或全栈任意子目录结构中定义的前端 API 请求列表：
 * 1. 先通过 `discoverFrontendRoots` 探测所有前端子项目根目录（如 UI/、web-ui/ 或仓库根目录）；
 * 2. 对每个前端根目录优先扫描 `src/api`、`src/services` 等约定目录，未命中时回退扫描该前端根下的 `src/`；
 * 3. 输出标准化 `RouteSummary`（`handler` 为相对于主仓库根的 POSIX 路径，`framework: 'frontend_api'`）。
 */
export async function extractFrontendApiRoutes(repoPath: string): Promise<RouteSummary[]> {
  const realRoot = await fs.realpath(path.resolve(repoPath)).catch(() => path.resolve(repoPath));
  const feRoots = await discoverFrontendRoots(realRoot);
  const excludeOtherRoots = new Set(feRoots.filter((r) => r !== realRoot));

  const candidateFiles: string[] = [];
  const seenFiles = new Set<string>();

  for (const feRoot of feRoots) {
    const feFiles: string[] = [];
    for (const relDir of PREFERRED_API_DIRS) {
      const absDir = path.join(feRoot, relDir);
      if (!(await isDirectory(absDir))) continue;
      const files = await collectSourceFiles(realRoot, absDir, excludeOtherRoots);
      for (const f of files) {
        if (!seenFiles.has(f)) {
          seenFiles.add(f);
          feFiles.push(f);
        }
      }
    }

    // 该前端目录下没有约定接口目录时，回退扫描其 src/ 目录
    if (feFiles.length === 0) {
      const srcDir = path.join(feRoot, 'src');
      const fallbackDir = (await isDirectory(srcDir)) ? srcDir : feRoot !== realRoot ? feRoot : '';
      if (fallbackDir) {
        const files = await collectSourceFiles(realRoot, fallbackDir, excludeOtherRoots);
        for (const f of files) {
          if (!seenFiles.has(f)) {
            seenFiles.add(f);
            feFiles.push(f);
          }
        }
      }
    }

    candidateFiles.push(...feFiles);
  }

  const routes: RouteSummary[] = [];
  for (const absFile of candidateFiles) {
    if (routes.length >= MAX_API_ROUTES) break;
    const content = await fs.readFile(absFile, 'utf8').catch(() => '');
    if (!content) continue;
    const relPosix = path.relative(realRoot, absFile).split(path.sep).join('/');
    const parsed = parseApiRoutesFromText(relPosix, content);
    for (const item of parsed) {
      routes.push(item);
      if (routes.length >= MAX_API_ROUTES) break;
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
  const escapedFn = fnName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const escapedBase = apiBase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const importHintRe = new RegExp(
    `(?:import|require)[\\s\\S]{0,400}(?:['"\`][^'"\`]*\\b${escapedBase}\\b[^'"\`]*['"\`]|\\b${escapedFn}\\b)`,
  );
  // 匹配实际调用 `fnName(`，排除 `function fnName(` 声明本身
  const callRe = new RegExp(`(?<!function\\s+)\\b${escapedFn}\\s*\\(`, 'm');
  const callers: Array<{ name: string; filePath: string; line: number }> = [];

  for (const absFile of files) {
    if (callers.length >= MAX_CALLER_RESULTS) break;
    const relPosix = path.relative(realRoot, absFile).split(path.sep).join('/');
    if (relPosix === apiRelPath) continue;

    const content = await fs.readFile(absFile, 'utf8').catch(() => '');
    if (!content || !content.includes(fnName)) continue;

    // 确认文件中显式导入了目标 API 模块或函数，且确实存在调用点
    if (!importHintRe.test(content)) continue;
    const callMatch = callRe.exec(content);
    if (!callMatch) continue;

    callers.push({
      name: path.basename(relPosix),
      filePath: relPosix,
      line: lineNumberAt(content, callMatch.index),
    });
  }

  return callers;
}
