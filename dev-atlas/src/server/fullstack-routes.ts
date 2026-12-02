import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  BackgroundEntry,
  CrossEndRoutePair,
  DetectedSubproject,
  RouteSummary,
} from '../shared/protocol.js';
import {
  SKIP_DIR_NAMES,
  detectFrontendProxyPrefixes,
} from './frontend-routes.js';

const MAX_BACKEND_FILES = 1500;
const MAX_JAVA_FILES = 3000;
const MAX_JAVA_WALK = 20000;
const MAX_BACKEND_FILE_BYTES = 512 * 1024;
const MAX_CONFIG_FILES = 120;
const MAX_CONFIG_FILE_BYTES = 128 * 1024;
const DEFAULT_STRIP_PREFIXES = [
  '/api/v1',
  '/api',
  '/v1',
  '/prod-api',
  '/dev-api',
  '/admin-api',
  '/app-api',
];

// 优先纳入扫描队列的 Java 入口类文件命名特征，避免被大量 DTO/Entity 挤出数量上限
const PRIORITY_JAVA_RE =
  /(?:Controller|Resource|Endpoint|Api|Action|Web|Job|Task|Schedule|Handler|Listener|Consumer|Mq|Event|Callback|Webhook|Application|Starter)/i;

const SUBPROJECT_SKIP_DIRS = new Set([
  'src',
  'app',
  'pages',
  'views',
  'components',
  'assets',
  'styles',
  'utils',
  'routes',
  'controllers',
  'services',
  'test',
  'tests',
  '__tests__',
]);

const FRONTEND_DEP_LABELS: Record<string, string> = {
  vue: 'Vue',
  react: 'React',
  vite: 'Vite',
  next: 'Next.js',
  nuxt: 'Nuxt',
  '@angular/core': 'Angular',
  svelte: 'Svelte',
};

const BACKEND_DEP_LABELS: Record<string, string> = {
  express: 'Node Express',
  '@nestjs/core': 'NestJS',
  koa: 'Koa',
  fastify: 'Fastify',
  hono: 'Hono',
};

/** 快速判断路径是否为目录 */
async function isDir(p: string): Promise<boolean> {
  return fs
    .stat(p)
    .then((s) => s.isDirectory())
    .catch(() => false);
}

/** 快速判断路径是否为文件 */
async function isFile(p: string): Promise<boolean> {
  return fs
    .stat(p)
    .then((s) => s.isFile())
    .catch(() => false);
}

/** 将相对或绝对路径片段统一转为 POSIX 风格 */
function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

/** 根据字符偏移计算 1-based 行号 */
function lineAt(content: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < content.length; i += 1) {
    if (content.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

/** 判断指定行是否为注释行（用于过滤注释里的伪注解） */
function isCommentLine(lines: string[], lineNumber: number): boolean {
  const trimmed = (lines[lineNumber - 1] ?? '').trim();
  return trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*');
}

/**
 * 归一化 API 路径以便跨端配对：
 * 1. 剥离协议域名（如 `http://localhost:8080`）、开头的模板变量前缀（如 `${BASE_URL}/...`）、Query 与 Hash；
 * 2. 将 `${id}`、`:id`、`{id}`、`{id:\d+}` 统一替换为 `{param}`；
 * 3. 合并重复斜杠，统一以 `/` 开头且非根路径去除尾部 `/`。
 */
export function normalizeApiPath(rawUrl: string): string {
  let s = rawUrl.trim();
  if (!s) return '/';

  // 剥离查询参数与锚点
  s = s.split(/[?#]/)[0] || '';
  // 剥离协议与域名
  s = s.replace(/^https?:\/\/[^/]+/i, '');
  // 剥离路径开头的模板变量基础地址（如 ${baseUrl}/orders）
  s = s.replace(/^\$\{[^}]+\}(?=\/)/, '');

  // 将前后端各种动态路径参数占位符统一压成 {param}
  s = s.replace(/\$\{[^}]+\}/g, '{param}');
  s = s.replace(/\{[^}]+\}/g, '{param}');
  s = s.replace(/:([A-Za-z_][\w]*)/g, '{param}');

  s = s.replace(/\/+/g, '/');
  if (!s.startsWith('/')) s = `/${s}`;
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  return s;
}

/** 拼接路由前缀与子路径（保持单斜杠分隔，不丢失参数占位） */
function joinRoutePaths(prefix: string, subPath: string): string {
  const a = prefix.trim().replace(/\/+$/, '');
  const b = subPath.trim().replace(/^\/+/, '');
  if (!a && !b) return '/';
  if (!a) return b.startsWith('/') ? b : `/${b}`;
  if (!b) return a.startsWith('/') ? a : `/${a}`;
  const joined = `${a}/${b}`.replace(/\/+/g, '/');
  return joined.startsWith('/') ? joined : `/${joined}`;
}

/** 解析路由字符串 `"METHOD /path"` 中的 HTTP 方法与路径部分 */
function splitRouteLabel(route: string, fallbackMethod?: string): { method: string; rawPath: string } {
  const m = route.trim().match(/^([A-Za-z]+)\s+(.+)$/);
  if (m) {
    return { method: m[1].toUpperCase(), rawPath: m[2].trim() };
  }
  return {
    method: (fallbackMethod || 'GET').toUpperCase(),
    rawPath: route.trim(),
  };
}

/** 判断指定目录列表下是否存在任意一个子目录 */
async function hasAnySubdir(baseDir: string, relDirs: string[]): Promise<boolean> {
  const checks = await Promise.all(
    relDirs.map((rel) => isDir(path.join(baseDir, ...rel.split('/')))),
  );
  return checks.some(Boolean);
}

/** 探测 Next.js 项目是否包含 API 路由目录（兼容 `app/api`、`src/app/api`、`pages/api` 及 `(group)/api`） */
async function hasNextApiDir(dirPath: string): Promise<boolean> {
  if (await hasAnySubdir(dirPath, ['app/api', 'src/app/api', 'pages/api'])) {
    return true;
  }
  const appRoots = [path.join(dirPath, 'app'), path.join(dirPath, 'src', 'app')];
  for (const appRoot of appRoots) {
    const queue: Array<{ dir: string; depth: number }> = [{ dir: appRoot, depth: 0 }];
    while (queue.length > 0) {
      const { dir, depth } = queue.shift()!;
      const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (entry.name.toLowerCase() === 'api') return true;
        // 仅向 `(route-group)` 目录内部浅查最多 2 层，兼容 `src/app/(dashboard)/api/...`
        if (depth < 2 && /^\([^)]+\)$/.test(entry.name)) {
          queue.push({ dir: path.join(dir, entry.name), depth: depth + 1 });
        }
      }
    }
  }
  return false;
}

/** 安全读取用于识别技术栈的小型配置文件（超过大小上限或不存在返回空串） */
async function readSmallText(filePath: string, maxBytes = MAX_CONFIG_FILE_BYTES): Promise<string> {
  const st = await fs.stat(filePath).catch(() => null);
  if (!st || !st.isFile() || st.size > maxBytes) return '';
  return fs.readFile(filePath, 'utf8').catch(() => '');
}

/** 轻量探测目录中的 Python（FastAPI/Flask）与 Go（Gin/Echo）后端框架 */
async function inspectPythonAndGo(dirPath: string): Promise<{
  isBackend: boolean;
  frameworks: string[];
}> {
  const [pyproject, requirements, goMod] = await Promise.all([
    readSmallText(path.join(dirPath, 'pyproject.toml')),
    readSmallText(path.join(dirPath, 'requirements.txt')),
    readSmallText(path.join(dirPath, 'go.mod')),
  ]);

  const frameworks: string[] = [];
  let isBackend = false;
  const pyText = `${pyproject}\n${requirements}`;

  if (/\bfastapi\b/i.test(pyText)) {
    isBackend = true;
    frameworks.push('Python FastAPI');
  }
  if (/\bflask\b/i.test(pyText)) {
    isBackend = true;
    frameworks.push('Python Flask');
  }
  if (/github\.com\/gin-gonic\/gin\b/i.test(goMod)) {
    isBackend = true;
    frameworks.push('Go Gin');
  }
  if (/github\.com\/labstack\/echo\b/i.test(goMod)) {
    isBackend = true;
    frameworks.push('Go Echo');
  }

  return { isBackend, frameworks };
}

/** 轻量读取目录的 package.json 依赖并识别前后端与 Next.js/Nuxt 全栈框架 */
async function inspectNodePackage(dirPath: string): Promise<{
  isFrontend: boolean;
  isBackend: boolean;
  frameworks: string[];
}> {
  const pkgPath = path.join(dirPath, 'package.json');
  if (!(await isFile(pkgPath))) {
    return { isFrontend: false, isBackend: false, frameworks: [] };
  }
  try {
    const raw = await fs.readFile(pkgPath, 'utf8');
    const pkg = JSON.parse(raw) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
    const frameworks: string[] = [];
    let isFrontend = false;
    let isBackend = false;

    for (const [dep, label] of Object.entries(FRONTEND_DEP_LABELS)) {
      if (dep in deps) {
        isFrontend = true;
        frameworks.push(label);
      }
    }
    if ('axios' in deps && !isFrontend && !isBackend) {
      isFrontend = true;
      frameworks.push('Axios');
    }
    for (const [dep, label] of Object.entries(BACKEND_DEP_LABELS)) {
      if (dep in deps) {
        isBackend = true;
        frameworks.push(label);
      }
    }
    if (!('@nestjs/core' in deps) && '@nestjs/common' in deps) {
      isBackend = true;
      frameworks.push('NestJS');
    }

    // Next.js / Nuxt 项目若包含 App Router API（含 Route Group）或 Server Routes 目录，识别为 fullstack 全栈后端
    if ('next' in deps && (await hasNextApiDir(dirPath))) {
      isBackend = true;
    }
    if (
      'nuxt' in deps &&
      (await hasAnySubdir(dirPath, ['server/api', 'server/routes', 'src/server/api', 'src/server/routes']))
    ) {
      isBackend = true;
    }

    return { isFrontend, isBackend, frameworks };
  } catch {
    return { isFrontend: false, isBackend: false, frameworks: [] };
  }
}

/** 判断指定目录中是否存在 Spring / XXL-JOB 特征 */
async function hasSpringIndicators(dirPath: string): Promise<boolean> {
  const buildHintRe = /spring-boot|springframework|spring-web|spring-cloud|spring-mvc|xxl-job/i;
  const pom = await fs.readFile(path.join(dirPath, 'pom.xml'), 'utf8').catch(() => '');
  if (buildHintRe.test(pom)) return true;
  const gradle = await fs.readFile(path.join(dirPath, 'build.gradle'), 'utf8').catch(() => '');
  if (buildHintRe.test(gradle)) return true;
  const gradleKts = await fs.readFile(path.join(dirPath, 'build.gradle.kts'), 'utf8').catch(() => '');
  if (buildHintRe.test(gradleKts)) return true;

  // 若构建文件未显式写出或缺少构建文件，再浅查最多 60 个 Java 文件（优先 Controller / Job / Application）
  const javaDir = path.join(dirPath, 'src', 'main', 'java');
  if (!(await isDir(javaDir))) return false;
  const queue = [javaDir];
  const priorityCandidates: string[] = [];
  const normalCandidates: string[] = [];

  while (queue.length > 0 && priorityCandidates.length + normalCandidates.length < 300) {
    const cur = queue.shift()!;
    const entries = await fs.readdir(cur, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      if (e.isDirectory()) {
        queue.push(path.join(cur, e.name));
      } else if (e.isFile() && e.name.endsWith('.java')) {
        const full = path.join(cur, e.name);
        if (/(?:Controller|Application|Job|Config)/i.test(e.name)) {
          priorityCandidates.push(full);
        } else {
          normalCandidates.push(full);
        }
      }
    }
  }

  const samples = [...priorityCandidates, ...normalCandidates].slice(0, 60);
  const javaSpringRe =
    /@(?:RestController|Controller|SpringBootApplication|RequestMapping|Scheduled|XxlJob|JobHandler|FeignClient|Service|Component|Configuration)\b|\bextends\s+(?:IJobHandler|QuartzJobBean)\b/;
  for (const full of samples) {
    const text = await fs.readFile(full, 'utf8').catch(() => '');
    if (javaSpringRe.test(text)) return true;
  }
  return false;
}

/**
 * 扫描仓库根目录与 1~3 层子目录，自动识别前端、多模块 Java/Spring、Node/Express 等子模块与技术栈：
 * 遇到已包含 `src/main/java` 的叶子 Java 模块时不再向其内部深挖，而对父级聚合模块目录继续探查至第 3 层。
 */
export async function detectSubprojects(repoPath: string): Promise<DetectedSubproject[]> {
  const realRoot = await fs.realpath(path.resolve(repoPath)).catch(() => path.resolve(repoPath));

  const listSubdirs = async (parentDir: string): Promise<string[]> => {
    const entries = await fs.readdir(parentDir, { withFileTypes: true }).catch(() => []);
    return entries
      .filter(
        (e) =>
          e.isDirectory() &&
          !SKIP_DIR_NAMES.has(e.name) &&
          !SUBPROJECT_SKIP_DIRS.has(e.name) &&
          !e.name.startsWith('.'),
      )
      .map((e) => path.join(parentDir, e.name));
  };

  const candidateDirs: string[] = [realRoot];
  const level1 = await listSubdirs(realRoot);
  candidateDirs.push(...level1);

  for (const d1 of level1) {
    // 叶子 Java 模块或前端模块内部不再向下展开子目录
    if (await isDir(path.join(d1, 'src', 'main', 'java'))) continue;
    const level2 = await listSubdirs(d1);
    candidateDirs.push(...level2);

    for (const d2 of level2) {
      if (await isDir(path.join(d2, 'src', 'main', 'java'))) continue;
      const level3 = await listSubdirs(d2);
      candidateDirs.push(...level3);
    }
  }

  const results: DetectedSubproject[] = [];

  for (const dir of candidateDirs) {
    const rel = toPosix(path.relative(realRoot, dir)) || '.';
    const [hasPom, hasGradle, hasGradleKts, hasMainJava, nodePkg, pyGo] = await Promise.all([
      isFile(path.join(dir, 'pom.xml')),
      isFile(path.join(dir, 'build.gradle')),
      isFile(path.join(dir, 'build.gradle.kts')),
      isDir(path.join(dir, 'src', 'main', 'java')),
      inspectNodePackage(dir),
      inspectPythonAndGo(dir),
    ]);

    const hasJava = hasPom || hasGradle || hasGradleKts || hasMainJava;
    const frameworks = [...nodePkg.frameworks, ...pyGo.frameworks];
    let isFrontend = nodePkg.isFrontend;
    let isBackend = nodePkg.isBackend || pyGo.isBackend;

    if (hasJava) {
      isBackend = true;
      const spring = await hasSpringIndicators(dir);
      frameworks.push(spring ? 'Java Spring' : 'Java');
    }

    // 兼容无 package.json 但存在 src/views 或 src/api 的纯前端目录（排除 Java/Python/Go 后端源码结构如 FastAPI src/api）
    if (!isFrontend && !hasJava && !pyGo.isBackend && (await isDir(path.join(dir, 'src')))) {
      const hasApiOrViews =
        (await isDir(path.join(dir, 'src', 'api'))) ||
        (await isDir(path.join(dir, 'src', 'views')));
      if (hasApiOrViews) {
        isFrontend = true;
        if (frameworks.length === 0) frameworks.push('Frontend JS/TS');
      }
    }

    if (!isFrontend && !isBackend) continue;

    const role: DetectedSubproject['role'] =
      isFrontend && isBackend ? 'fullstack' : isFrontend ? 'frontend' : 'backend';

    const proxyPrefixes =
      role === 'frontend' || role === 'fullstack'
        ? await detectFrontendProxyPrefixes(dir).catch(() => [])
        : [];

    results.push({
      dir: rel,
      role,
      frameworks: Array.from(new Set(frameworks)),
      ...(proxyPrefixes.length > 0 ? { proxyPrefixes } : {}),
    });
  }

  return results;
}

/** 递归收集满足扩展名条件的 JS/TS 源码文件 */
async function collectFilesByExt(
  realRoot: string,
  exts: Set<string>,
  options: { skipJavaTest?: boolean; skipJsTest?: boolean } = {},
): Promise<string[]> {
  const results: string[] = [];
  const queue: string[] = [realRoot];

  while (queue.length > 0 && results.length < MAX_BACKEND_FILES) {
    const dir = queue.shift()!;
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIP_DIR_NAMES.has(entry.name) || entry.name.startsWith('.')) continue;
        const full = path.join(dir, entry.name);
        const relPosix = toPosix(path.relative(realRoot, full));
        if (options.skipJavaTest && /(^|\/)src\/test(\/|$)/i.test(relPosix)) continue;
        if (options.skipJsTest && /(^|\/)(__tests__|tests?|spec)(\/|$)/i.test(relPosix)) continue;
        queue.push(full);
        continue;
      }
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (!exts.has(ext)) continue;
      if (
        options.skipJsTest &&
        (/\.(test|spec|min|bundle)\.[a-z0-9]+$/i.test(entry.name) ||
          /-v\d{6,}\.js$/i.test(entry.name))
      ) {
        continue;
      }
      if (options.skipJavaTest && /Test\.java$/i.test(entry.name)) continue;

      const full = path.join(dir, entry.name);
      const st = await fs.stat(full).catch(() => null);
      if (!st || st.size > MAX_BACKEND_FILE_BYTES) continue;
      results.push(full);
      if (results.length >= MAX_BACKEND_FILES) break;
    }
  }

  return results.sort();
}

/**
 * 优先级分桶收集 Java 源码文件：
 * 遍历阶段不逐个 stat 以提升大型多模块项目遍历速度，并将 Controller / Job / Listener / Handler
 * 等核心入口文件优先排在前面，防止被海量 Entity/DTO/VO 挤出 `MAX_JAVA_FILES` 上限。
 */
async function collectJavaFiles(realRoot: string): Promise<string[]> {
  const priorityBucket: string[] = [];
  const normalBucket: string[] = [];
  const queue: string[] = [realRoot];
  let walked = 0;

  while (queue.length > 0 && walked < MAX_JAVA_WALK) {
    const dir = queue.shift()!;
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (walked >= MAX_JAVA_WALK) break;
      if (entry.isDirectory()) {
        if (SKIP_DIR_NAMES.has(entry.name) || entry.name.startsWith('.')) continue;
        const full = path.join(dir, entry.name);
        const relPosix = toPosix(path.relative(realRoot, full));
        if (/(^|\/)src\/test(\/|$)/i.test(relPosix)) continue;
        queue.push(full);
        continue;
      }
      if (!entry.isFile()) continue;
      if (!entry.name.endsWith('.java') || /Test\.java$/i.test(entry.name)) continue;

      walked += 1;
      const full = path.join(dir, entry.name);
      const relPosix = toPosix(path.relative(realRoot, full));
      if (PRIORITY_JAVA_RE.test(relPosix)) {
        priorityBucket.push(full);
      } else {
        normalBucket.push(full);
      }
    }
  }

  priorityBucket.sort();
  normalBucket.sort();
  return [...priorityBucket, ...normalBucket].slice(0, MAX_JAVA_FILES);
}

/** 规范化后端上下文/服务名前缀，过滤占位符与无效根路径 */
function normalizeBackendPrefix(raw: string): string | null {
  const cleaned = raw.trim().replace(/^['"]|['"]$/g, '').replace(/\/+$/, '');
  if (!cleaned || cleaned === '/' || cleaned.includes('${') || /\s/.test(cleaned)) return null;
  if (/^https?:\/\//i.test(cleaned)) return null;
  const prefixed = cleaned.startsWith('/') ? cleaned : `/${cleaned}`;
  return prefixed.length >= 2 ? prefixed : null;
}

/** 从轻量 YAML 文本中提取 `server.servlet.context-path` 与 `spring.application.name` */
function parseYamlPrefixes(text: string): string[] {
  const found: string[] = [];
  const stack: Array<{ indent: number; key: string }> = [];

  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed === '---' || trimmed === '...') continue;

    const indent = rawLine.length - rawLine.trimStart().length;
    const kvMatch = trimmed.match(/^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
    if (!kvMatch) continue;

    const key = kvMatch[1];
    let valPart = kvMatch[2].trim();
    // 剥离非引号包裹的行尾注释
    if (valPart && !valPart.startsWith("'") && !valPart.startsWith('"')) {
      valPart = valPart.replace(/\s+#.*$/, '').trim();
    }

    while (stack.length > 0 && stack[stack.length - 1].indent >= indent) {
      stack.pop();
    }

    if (!valPart) {
      stack.push({ indent, key });
      continue;
    }

    const fullPath = [...stack.map((s) => s.key), key].join('.');
    if (
      fullPath === 'server.servlet.context-path' ||
      key === 'server.servlet.context-path' ||
      fullPath === 'spring.application.name' ||
      key === 'spring.application.name'
    ) {
      const norm = normalizeBackendPrefix(valPart);
      if (norm) found.push(norm);
    }
  }

  return found;
}

/**
 * 探测 Spring Boot / Spring Cloud 后端配置前缀（`server.servlet.context-path` 与 `spring.application.name`）：
 * 扫描 `application*.yml/yaml/properties` 与 `bootstrap*.yml/yaml`，辅助多模块微服务跨端配对。
 */
export async function detectBackendContextPrefixes(repoPath: string): Promise<string[]> {
  const realRoot = await fs.realpath(path.resolve(repoPath)).catch(() => path.resolve(repoPath));
  const cfgRe = /^(?:application|bootstrap)(?:-[A-Za-z0-9_.-]+)?\.(?:yml|yaml|properties)$/i;
  const configFiles: string[] = [];
  const queue: string[] = [realRoot];

  while (queue.length > 0 && configFiles.length < MAX_CONFIG_FILES) {
    const dir = queue.shift()!;
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIP_DIR_NAMES.has(entry.name) || entry.name.startsWith('.')) continue;
        const full = path.join(dir, entry.name);
        const relPosix = toPosix(path.relative(realRoot, full));
        if (/(^|\/)src\/test(\/|$)/i.test(relPosix)) continue;
        queue.push(full);
        continue;
      }
      if (!entry.isFile() || !cfgRe.test(entry.name)) continue;
      configFiles.push(path.join(dir, entry.name));
      if (configFiles.length >= MAX_CONFIG_FILES) break;
    }
  }

  const prefixes = new Set<string>();
  for (const absFile of configFiles) {
    const st = await fs.stat(absFile).catch(() => null);
    if (!st || st.size > MAX_CONFIG_FILE_BYTES) continue;
    const text = await fs.readFile(absFile, 'utf8').catch(() => '');
    if (!text) continue;

    if (absFile.endsWith('.properties')) {
      const propRe =
        /^[ \t]*(?:server\.servlet\.context-path|spring\.application\.name)\s*[=:]\s*([^\r\n#]+)/gm;
      let m: RegExpExecArray | null;
      while ((m = propRe.exec(text)) !== null) {
        const norm = normalizeBackendPrefix(m[1]);
        if (norm) prefixes.add(norm);
      }
    } else {
      for (const p of parseYamlPrefixes(text)) {
        prefixes.add(p);
      }
    }
  }

  return Array.from(prefixes).sort((a, b) => b.length - a.length);
}

/** 在 Java 源码中以括号配对方式安全提取注解 `( ... )` 内部参数（兼容嵌套括号与多行参数） */
function readJavaParenArgs(content: string, openParenIdx: number, maxLen = 900): string | null {
  if (content[openParenIdx] !== '(') return null;
  const limit = Math.min(content.length, openParenIdx + maxLen);
  let depth = 1;
  let inQuote: '"' | "'" | null = null;

  for (let i = openParenIdx + 1; i < limit; i += 1) {
    const ch = content[i];
    if (inQuote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      continue;
    }
    if (ch === '(') {
      depth += 1;
      continue;
    }
    if (ch === ')') {
      depth -= 1;
      if (depth === 0) return content.slice(openParenIdx + 1, i);
    }
  }
  return null;
}

/** 扫描并读取紧跟在注解名后面的可选 `( ... )` 参数块 */
function readOptionalAnnotationArgs(
  content: string,
  afterNameIdx: number,
): { rawArgs: string | undefined; endIdx: number } {
  let i = afterNameIdx;
  while (i < content.length && /[ \t\r\n]/.test(content[i])) i += 1;
  if (content[i] !== '(') return { rawArgs: undefined, endIdx: afterNameIdx };
  const args = readJavaParenArgs(content, i);
  if (args === null) return { rawArgs: undefined, endIdx: i + 1 };
  return { rawArgs: args, endIdx: i + args.length + 2 };
}

/** 收集 Java 文件内声明的 `static final String` 路径常量，用于拼接 `@RequestMapping(API_PREFIX)` */
function collectJavaStringConstants(content: string): Map<string, string> {
  const constMap = new Map<string, string>();
  const constRe =
    /\b(?:static\s+final|final\s+static)\s+String\s+([A-Za-z_]\w*)\s*=\s*"([^"\r\n]*)"/g;
  let m: RegExpExecArray | null;
  while ((m = constRe.exec(content)) !== null) {
    constMap.set(m[1], m[2]);
  }
  return constMap;
}

/** 按顶层逗号切分 Java 注解参数或数组元素 */
function splitJavaTopLevel(text: string, sep: ',' | '+'): string[] {
  const parts: string[] = [];
  let parenDepth = 0;
  let braceDepth = 0;
  let inString = false;
  let start = 0;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '(') parenDepth += 1;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === '{') braceDepth += 1;
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
    else if (parenDepth === 0 && braceDepth === 0 && ch === sep) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

/** 解析 Java 路径表达式（支持 `"..."` 字面量、`API_PREFIX` 常量引用及 `API_PREFIX + "/list"` 拼接） */
function resolveJavaPathExpr(rawExpr: string, constMap: Map<string, string>): string {
  let expr = rawExpr.trim();
  if (!expr) return '';
  if (expr.startsWith('{') && expr.endsWith('}')) {
    const firstItem = splitJavaTopLevel(expr.slice(1, -1), ',')[0];
    expr = firstItem ? firstItem.trim() : '';
  }
  if (!expr) return '';

  let hasResolvedPiece = false;
  let result = '';
  for (const piece of splitJavaTopLevel(expr, '+')) {
    const p = piece.trim();
    if (!p) continue;
    const strLit = p.match(/^"([^"]*)"$/);
    if (strLit) {
      result += strLit[1];
      hasResolvedPiece = true;
      continue;
    }
    if (/^[A-Za-z_]\w*$/.test(p) && constMap.has(p)) {
      result += constMap.get(p)!;
      hasResolvedPiece = true;
    }
  }
  return hasResolvedPiece ? result.trim() : '';
}

/** 从 Spring `@*Mapping(...)` 参数文本中解析首个路径字符串（兼容常量与 `+` 拼接） */
function parseSpringMappingPath(
  rawArgs: string | undefined,
  constMap: Map<string, string> = new Map(),
): string {
  if (!rawArgs) return '';
  const args = splitJavaTopLevel(rawArgs, ',');
  for (const arg of args) {
    const trimmed = arg.trim();
    if (!trimmed) continue;
    const named = trimmed.match(/^(?:value|path)\s*=\s*([\s\S]+)$/);
    if (named) {
      return resolveJavaPathExpr(named[1], constMap);
    }
  }
  const firstPositional = args[0]?.trim();
  if (firstPositional && !/^[A-Za-z_]\w*\s*=/.test(firstPositional)) {
    return resolveJavaPathExpr(firstPositional, constMap);
  }
  return '';
}

/** 从 `@*Mapping` 参数中解析 HTTP 方法（未限制或指定多个 method 的 `@RequestMapping` 统一返回 `'ALL'`） */
function parseSpringRequestMethod(annotationType: string, rawArgs: string | undefined): string {
  const lower = annotationType.toLowerCase();
  if (lower === 'getmapping') return 'GET';
  if (lower === 'postmapping') return 'POST';
  if (lower === 'putmapping') return 'PUT';
  if (lower === 'deletemapping') return 'DELETE';
  if (lower === 'patchmapping') return 'PATCH';
  if (rawArgs) {
    const methods = new Set<string>();
    const re = /RequestMethod\.(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(rawArgs)) !== null) {
      methods.add(m[1].toUpperCase());
    }
    if (methods.size === 1) {
      return Array.from(methods)[0];
    }
  }
  return 'ALL';
}

/** 从注解所在行向下跳过其他注解与注释，提取紧邻的 Java 方法名 */
function findNextJavaMethodName(lines: string[], startLineIdx: number): string | undefined {
  const limit = Math.min(lines.length, startLineIdx + 16);
  for (let i = startLineIdx + 1; i < limit; i += 1) {
    const line = lines[i].trim();
    if (!line || line.startsWith('//') || line.startsWith('/*') || line.startsWith('*')) continue;
    if (line.startsWith('@')) continue;
    if (/\b(?:class|interface|enum|record)\s+/.test(line)) return undefined;
    const match = line.match(
      /^(?:public|protected|private|static|final|synchronized|default|abstract|\s)*[\w<>\[\], ?.@]+\s+([A-Za-z_]\w*)\s*\(/,
    );
    if (match && !['if', 'for', 'while', 'switch', 'catch', 'return'].includes(match[1])) {
      return match[1];
    }
  }
  return undefined;
}

/**
 * 提取 Java Spring 项目的后端 REST 路由与后台暗线入口：
 * 1. 精准定位行首类声明（避开 Javadoc 中的 `class` 干扰）并解析 `@RequestMapping(API_PREFIX)` 常量；
 * 2. 区分方法级与未限定 HTTP 动词的 `@RequestMapping`（映射为 `ALL`）；
 * 3. 捕获 `@Scheduled`、XXL-JOB（`@XxlJob` / `@JobHandler` / `IJobHandler`）、Quartz 与常见 MQ/事件监听入口。
 */
export async function extractJavaSpringEntries(
  repoPath: string,
): Promise<{ routes: RouteSummary[]; backgroundEntries: BackgroundEntry[] }> {
  const realRoot = await fs.realpath(path.resolve(repoPath)).catch(() => path.resolve(repoPath));
  const javaFiles = await collectJavaFiles(realRoot);

  const routes: RouteSummary[] = [];
  const backgroundEntries: BackgroundEntry[] = [];

  for (const absFile of javaFiles) {
    const st = await fs.stat(absFile).catch(() => null);
    if (!st || st.size > MAX_BACKEND_FILE_BYTES) continue;
    const content = await fs.readFile(absFile, 'utf8').catch(() => '');
    if (!content) continue;

    const relPosix = toPosix(path.relative(realRoot, absFile));
    const baseFileName = path.basename(relPosix, '.java');
    const lines = content.split(/\r?\n/);
    const constMap = collectJavaStringConstants(content);

    // 精准匹配真正行首的 Java 类声明，避免顶部 Javadoc 注释里出现的 "class" 导致类级前缀错位
    const classDeclMatch =
      /^[ \t]*(?:(?:public|protected|private|abstract|final|static|sealed|non-sealed)\s+)*class\s+([A-Za-z_]\w*)/m.exec(
        content,
      );
    const classDeclIdx = classDeclMatch ? classDeclMatch.index : content.length;
    const className = classDeclMatch ? classDeclMatch[1] : baseFileName;

    // 1. 若当前类是 Spring Controller，则提取类级前缀与全部接口映射方法
    if (/@(?:RestController|Controller)\b/.test(content)) {
      let classBasePath = '';
      // 剥离类声明前的注释后再取最后一个类级 @RequestMapping，避免注释示例干扰
      const beforeClassClean = content
        .slice(0, classDeclIdx)
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/[^\n]*/g, '');
      const classReqRe = /@RequestMapping\b/g;
      let lastClassReq: RegExpExecArray | null = null;
      let crm: RegExpExecArray | null;
      while ((crm = classReqRe.exec(beforeClassClean)) !== null) {
        lastClassReq = crm;
      }
      if (lastClassReq) {
        const { rawArgs } = readOptionalAnnotationArgs(
          beforeClassClean,
          lastClassReq.index + lastClassReq[0].length,
        );
        classBasePath = parseSpringMappingPath(rawArgs, constMap);
      }

      const methodSection = content.slice(classDeclIdx);
      const mappingRe =
        /@(GetMapping|PostMapping|PutMapping|DeleteMapping|PatchMapping|RequestMapping)\b/g;
      let m: RegExpExecArray | null;
      while ((m = mappingRe.exec(methodSection)) !== null) {
        const absOffset = classDeclIdx + m.index;
        const line = lineAt(content, absOffset);
        if (isCommentLine(lines, line)) continue;

        const annType = m[1];
        const { rawArgs } = readOptionalAnnotationArgs(
          methodSection,
          m.index + m[0].length,
        );
        const method = parseSpringRequestMethod(annType, rawArgs);
        const subPath = parseSpringMappingPath(rawArgs, constMap);
        const fullPath = joinRoutePaths(classBasePath, subPath);
        const fnName = findNextJavaMethodName(lines, line - 1);
        const normalizedPath = normalizeApiPath(fullPath);

        routes.push({
          route: `${method} ${fullPath}`,
          handler: relPosix,
          middleware: [],
          consumers: [],
          flows: [],
          routeKind: 'backend_route',
          framework: 'spring',
          method,
          ...(fnName ? { fnName } : {}),
          line,
          normalizedPath,
        });
      }
    }

    // 2. 扫描 Spring @Scheduled 定时任务入口
    const scheduledRe = /@Scheduled\b/g;
    let sm: RegExpExecArray | null;
    while ((sm = scheduledRe.exec(content)) !== null) {
      const line = lineAt(content, sm.index);
      if (isCommentLine(lines, line)) continue;
      const { rawArgs } = readOptionalAnnotationArgs(content, sm.index + sm[0].length);
      const fnName = findNextJavaMethodName(lines, line - 1) || className;
      backgroundEntries.push({
        kind: 'cron',
        name: fnName,
        trigger: rawArgs?.trim() || '@Scheduled',
        filePath: relPosix,
        line,
        framework: 'spring',
      });
    }

    // 3. 扫描 XXL-JOB 方法级处理器（@XxlJob）
    const xxlJobRe = /@XxlJob\b/g;
    let xm: RegExpExecArray | null;
    while ((xm = xxlJobRe.exec(content)) !== null) {
      const line = lineAt(content, xm.index);
      if (isCommentLine(lines, line)) continue;
      const { rawArgs } = readOptionalAnnotationArgs(content, xm.index + xm[0].length);
      const jobName = parseSpringMappingPath(rawArgs, constMap);
      const fnName = findNextJavaMethodName(lines, line - 1);
      backgroundEntries.push({
        kind: 'cron',
        name: fnName || jobName || className,
        trigger: jobName ? `@XxlJob("${jobName}")` : '@XxlJob',
        filePath: relPosix,
        line,
        framework: 'xxl-job',
      });
    }

    // 4. 扫描 XXL-JOB 类级处理器（@JobHandler 与 extends IJobHandler，同文件去重合并）
    const jobHandlerMatch = /@JobHandler\b/.exec(content);
    const iJobMatch = /\bextends\s+(?:[A-Za-z_][\w.]*\.)?IJobHandler\b/.exec(content);
    const validJobHandler =
      jobHandlerMatch && !isCommentLine(lines, lineAt(content, jobHandlerMatch.index))
        ? jobHandlerMatch
        : null;
    const validIJob =
      iJobMatch && !isCommentLine(lines, lineAt(content, iJobMatch.index)) ? iJobMatch : null;

    if (validJobHandler || validIJob) {
      let jobName = '';
      if (validJobHandler) {
        const { rawArgs } = readOptionalAnnotationArgs(
          content,
          validJobHandler.index + validJobHandler[0].length,
        );
        jobName = parseSpringMappingPath(rawArgs, constMap);
      }
      const line = lineAt(content, (validJobHandler ?? validIJob)!.index);
      backgroundEntries.push({
        kind: 'cron',
        name: className || jobName || baseFileName,
        trigger: jobName ? `@JobHandler("${jobName}")` : 'extends IJobHandler',
        filePath: relPosix,
        line,
        framework: 'xxl-job',
      });
    }

    // 5. 扫描 Quartz 定时任务（QuartzJobBean 或 org.quartz.Job）
    const quartzBeanMatch = /\bextends\s+(?:[A-Za-z_][\w.]*\.)?QuartzJobBean\b/.exec(content);
    const quartzJobMatch =
      /\borg\.quartz\./.test(content) && /\bimplements\s+[^{]*\bJob\b/.exec(content);
    const qzHit = quartzBeanMatch || quartzJobMatch || null;
    if (qzHit && !isCommentLine(lines, lineAt(content, qzHit.index))) {
      const line = lineAt(content, qzHit.index);
      backgroundEntries.push({
        kind: 'cron',
        name: className || baseFileName,
        trigger: quartzBeanMatch ? 'extends QuartzJobBean' : 'implements Quartz Job',
        filePath: relPosix,
        line,
        framework: 'quartz',
      });
    }

    // 6. 扫描事件监听与消息队列消费入口（注解 + RocketMQListener 接口）
    const eventRe =
      /@(TransactionalEventListener|EventListener|KafkaListener|RabbitListener|RocketMQMessageListener|JmsListener|StreamListener|SqsListener|PulsarListener|RedisMessageListener)\b/g;
    let em: RegExpExecArray | null;
    let hasEventAnnotation = false;
    while ((em = eventRe.exec(content)) !== null) {
      const line = lineAt(content, em.index);
      if (isCommentLine(lines, line)) continue;
      hasEventAnnotation = true;
      const annName = em[1];
      const { rawArgs } = readOptionalAnnotationArgs(content, em.index + em[0].length);
      const args = rawArgs?.trim();
      const fnName = findNextJavaMethodName(lines, line - 1) || className;
      backgroundEntries.push({
        kind: 'event',
        name: fnName,
        trigger: args ? `@${annName}(${args})` : `@${annName}`,
        filePath: relPosix,
        line,
        framework: 'spring',
      });
    }

    if (!hasEventAnnotation) {
      const rocketIfMatch = /\bimplements\s+[^{]*\bRocketMQListener\s*</.exec(content);
      if (rocketIfMatch && !isCommentLine(lines, lineAt(content, rocketIfMatch.index))) {
        const line = lineAt(content, rocketIfMatch.index);
        backgroundEntries.push({
          kind: 'event',
          name: className || baseFileName,
          trigger: 'implements RocketMQListener',
          filePath: relPosix,
          line,
          framework: 'spring',
        });
      }
    }
  }

  return { routes, backgroundEntries };
}

/** 尝试将 JS/TS 相对模块导入解析为仓库内存在的 POSIX 路径 */
async function resolveLocalJsModule(
  realRoot: string,
  fromFileAbs: string,
  specifier: string,
): Promise<string | null> {
  if (!specifier.startsWith('.')) return null;
  const baseAbs = path.resolve(path.dirname(fromFileAbs), specifier);
  const candidates = [
    baseAbs,
    `${baseAbs}.js`,
    `${baseAbs}.ts`,
    `${baseAbs}.mjs`,
    `${baseAbs}.cjs`,
    path.join(baseAbs, 'index.js'),
    path.join(baseAbs, 'index.ts'),
    baseAbs.replace(/\.js$/i, '.ts'),
  ];
  for (const cand of candidates) {
    if (await isFile(cand)) {
      return toPosix(path.relative(realRoot, cand));
    }
  }
  return null;
}

/** 从 Express 路由注册语句的尾部参数中提取处理函数名 */
function extractExpressHandlerName(tailArgs: string): string | undefined {
  // 截断至右括号或内联函数体开始处
  const head = tailArgs.split(/[{;]/)[0] || '';
  const cleaned = head.replace(/\)\s*$/, '').trim();
  if (!cleaned) return undefined;
  const parts = cleaned
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const part = parts[i];
    if (/^(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/.test(part)) continue;
    if (/^(?:async\s+)?function\b/.test(part)) continue;
    const idMatch = part.match(/([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)$/);
    if (idMatch) return idMatch[1];
  }
  return undefined;
}

/**
 * 提取 Node / Express 后端路由（含 `app.use('/prefix', router)` 挂载前缀解析）与定时任务/消费者入口：
 * 自动跳过仅声明了前端依赖且无后端框架依赖的纯前端子目录。
 */
export async function extractExpressEntries(
  repoPath: string,
): Promise<{ routes: RouteSummary[]; backgroundEntries: BackgroundEntry[] }> {
  const realRoot = await fs.realpath(path.resolve(repoPath)).catch(() => path.resolve(repoPath));
  const subprojects = await detectSubprojects(realRoot);
  const frontendOnlyDirs = new Set(
    subprojects
      .filter((s) => s.role === 'frontend' && s.dir !== '.')
      .map((s) => path.resolve(realRoot, s.dir)),
  );

  const jsFilesAll = await collectFilesByExt(realRoot, new Set(['.js', '.ts', '.mjs', '.cjs']), {
    skipJsTest: true,
  });

  // 过滤纯前端子目录内的源码，避免与前端 API 提取互相干扰
  const jsFiles = jsFilesAll.filter((abs) => {
    for (const feDir of frontendOnlyDirs) {
      const rel = path.relative(feDir, abs);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return false;
    }
    return true;
  });

  // 1. 解析各入口文件中 `app.use('/prefix', subRouter)` 挂载关系
  const mountPrefixesByFile = new Map<string, Set<string>>();
  for (const absFile of jsFiles) {
    const content = await fs.readFile(absFile, 'utf8').catch(() => '');
    if (!content || !content.includes('.use(')) continue;

    const varToRelFile = new Map<string, string>();
    const importRe =
      /\bimport\s+(?:([A-Za-z_$][\w$]*)|\{\s*default\s+as\s+([A-Za-z_$][\w$]*)|\{\s*([A-Za-z_$][\w$]*)\s*\})\s+from\s+(['"])([^'"]+)\4/g;
    let im: RegExpExecArray | null;
    while ((im = importRe.exec(content)) !== null) {
      const varName = im[1] || im[2] || im[3];
      const resolved = await resolveLocalJsModule(realRoot, absFile, im[5]);
      if (varName && resolved) varToRelFile.set(varName, resolved);
    }

    const reqRe = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\s*\(\s*(['"])([^'"]+)\2\s*\)/g;
    let rm: RegExpExecArray | null;
    while ((rm = reqRe.exec(content)) !== null) {
      const resolved = await resolveLocalJsModule(realRoot, absFile, rm[3]);
      if (resolved) varToRelFile.set(rm[1], resolved);
    }

    const useRe = /\b[A-Za-z_$][\w$]*\.use\s*\(\s*(['"`])([^'"`]+)\1\s*,([^;\n]{1,180})/g;
    let um: RegExpExecArray | null;
    while ((um = useRe.exec(content)) !== null) {
      const prefix = um[2].trim();
      const tail = um[3];
      const tokens = tail.match(/\b[A-Za-z_$][\w$]*\b/g) || [];
      for (const tok of tokens) {
        const targetRel = varToRelFile.get(tok);
        if (!targetRel) continue;
        const set = mountPrefixesByFile.get(targetRel) ?? new Set<string>();
        set.add(prefix);
        mountPrefixesByFile.set(targetRel, set);
      }
    }
  }

  const routes: RouteSummary[] = [];
  const backgroundEntries: BackgroundEntry[] = [];
  const seenRoutes = new Set<string>();

  for (const absFile of jsFiles) {
    const content = await fs.readFile(absFile, 'utf8').catch(() => '');
    if (!content) continue;
    const relPosix = toPosix(path.relative(realRoot, absFile));
    const prefixes = Array.from(mountPrefixesByFile.get(relPosix) ?? []);
    const mountList = prefixes.length > 0 ? prefixes : [''];

    // 2. 提取 app.get / router.post 等 Express 路由定义
    const routeRe =
      /\b(?:app|router|[A-Za-z_$][\w$]*Router)\.(get|post|put|delete|patch|all)\s*\(\s*(['"`])((?:\\.|(?!\2).)+)\2\s*,?([^\n]{0,200})/gi;
    let m: RegExpExecArray | null;
    while ((m = routeRe.exec(content)) !== null) {
      const method = m[1].toUpperCase();
      const subPath = m[3].trim();
      if (!subPath.startsWith('/')) continue;
      const line = lineAt(content, m.index);
      const fnName = extractExpressHandlerName(m[4]);

      for (const prefix of mountList) {
        const fullPath = joinRoutePaths(prefix, subPath);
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
          framework: 'express',
          method,
          ...(fnName ? { fnName } : {}),
          line,
          normalizedPath: normalizeApiPath(fullPath),
        });
      }
    }

    // 3. 提取 Node 定时任务（node-cron / node-schedule / cron）
    const cronRe =
      /\b(?:cron\.schedule|schedule\.scheduleJob|scheduleJob|new\s+CronJob)\s*\(\s*(['"`])([^'"`]+)\1/g;
    let cm: RegExpExecArray | null;
    while ((cm = cronRe.exec(content)) !== null) {
      const line = lineAt(content, cm.index);
      backgroundEntries.push({
        kind: 'cron',
        name: `${path.basename(relPosix)}:${line}`,
        trigger: cm[2].trim(),
        filePath: relPosix,
        line,
        framework: 'express_node',
      });
    }

    // 4. 提取 Node 队列/消息消费者（Bull / RabbitMQ / BullMQ）
    const consumerRe =
      /\b(?:channel\.consume|queue\.process|new\s+Worker)\s*\(\s*(['"`])([^'"`]+)\1/g;
    let qm: RegExpExecArray | null;
    while ((qm = consumerRe.exec(content)) !== null) {
      const line = lineAt(content, qm.index);
      backgroundEntries.push({
        kind: 'event',
        name: qm[2].trim(),
        trigger: qm[0].split('(')[0].trim(),
        filePath: relPosix,
        line,
        framework: 'express_node',
      });
    }
  }

  return { routes, backgroundEntries };
}

/** 剥离候选代理前缀（如 `/api` + `/orders` -> `/orders`） */
function stripCandidatePrefix(normPath: string, prefix: string): string | null {
  if (!prefix || prefix === '/') return null;
  if (normPath === prefix) return '/';
  if (normPath.startsWith(`${prefix}/`)) {
    const rest = normPath.slice(prefix.length);
    return rest.startsWith('/') ? rest : `/${rest}`;
  }
  return null;
}

/** 判断前后端 HTTP 方法是否匹配（支持精确相等或 `ALL` 通配） */
function methodsMatch(feMethod: string, beMethod: string, allowWildcard: boolean): boolean {
  if (beMethod === feMethod) return true;
  if (allowWildcard && (beMethod === 'ALL' || feMethod === 'ALL')) return true;
  return false;
}

/** 按路径边界判断长路径是否在头部多出 1~2 个未知前缀段后与短路径完全一致 */
function isStrictSuffixWithPrefixOffset(longerSegs: string[], shorterSegs: string[]): boolean {
  const diff = longerSegs.length - shorterSegs.length;
  if (diff < 1 || diff > 2) return false;
  // 短路径至少包含 2 个段且包含至少 1 个非动态参数的静态段，防止单段通用路径误配
  if (shorterSegs.length < 2 || !shorterSegs.some((seg) => seg !== '{param}')) return false;
  for (let i = 0; i < shorterSegs.length; i += 1) {
    if (longerSegs[diff + i] !== shorterSegs[i]) return false;
  }
  return true;
}

/**
 * 将前端 API 路由与后端路由按三层策略自动配对：
 * 1. Tier 1 精确匹配：HTTP 方法 + 归一化路径完全一致；
 * 2. Tier 2 已知前缀剥离：支持单层或双层剥离（如先剥 `/prod-api` 再剥 `/czgs-report`）后匹配；
 * 3. Tier 3 唯一后缀兜底：对于未知网关前缀（多出 1~2 段路径），仅当唯一命中 1 条后端路由时才配对。
 */
export function pairFrontendAndBackendRoutes(
  frontendRoutesInput: RouteSummary[],
  backendRoutesInput: RouteSummary[],
  proxyPrefixes: string[] = [],
  backendPrefixes: string[] = [],
): {
  paired: CrossEndRoutePair[];
  frontendOnly: CrossEndRoutePair[];
  backendOnly: CrossEndRoutePair[];
  frontendRoutes: RouteSummary[];
  backendRoutes: RouteSummary[];
} {
  const frontendRoutes = frontendRoutesInput.map((r) => {
    const parsed = splitRouteLabel(r.route, r.method);
    return {
      ...r,
      method: parsed.method,
      normalizedPath: r.normalizedPath || normalizeApiPath(parsed.rawPath),
      pairedFrontendApis: r.pairedFrontendApis ? [...r.pairedFrontendApis] : undefined,
    };
  });

  const backendRoutes = backendRoutesInput.map((r) => {
    const parsed = splitRouteLabel(r.route, r.method);
    return {
      ...r,
      method: parsed.method,
      normalizedPath: r.normalizedPath || normalizeApiPath(parsed.rawPath),
      pairedFrontendApis: r.pairedFrontendApis ? [...r.pairedFrontendApis] : [],
    };
  });

  const stripCandidates = Array.from(
    new Set([...proxyPrefixes, ...backendPrefixes, ...DEFAULT_STRIP_PREFIXES]),
  ).sort((a, b) => b.length - a.length);

  const backendSegsList = backendRoutes.map((be) =>
    (be.normalizedPath || '/').split('/').filter(Boolean),
  );
  const matchedBackendIndices = new Set<number>();
  const paired: CrossEndRoutePair[] = [];
  const frontendOnly: CrossEndRoutePair[] = [];

  for (const fe of frontendRoutes) {
    const feMethod = (fe.method || 'GET').toUpperCase();
    const feNorm = fe.normalizedPath || '/';
    const feSegs = feNorm.split('/').filter(Boolean);

    let matchedIdx = -1;
    let matchKind: CrossEndRoutePair['matchKind'] = 'exact';

    // Tier 1：精确匹配（优先精确 HTTP 方法，其次允许 ALL 通配）
    for (const allowWildcard of [false, true]) {
      for (let i = 0; i < backendRoutes.length; i += 1) {
        const be = backendRoutes[i];
        const beMethod = (be.method || 'GET').toUpperCase();
        if (!methodsMatch(feMethod, beMethod, allowWildcard)) continue;
        if (be.normalizedPath === feNorm) {
          matchedIdx = i;
          matchKind = 'exact';
          break;
        }
      }
      if (matchedIdx >= 0) break;
    }

    // Tier 2a：单层已知前缀剥离（或两端各自剥离不同前缀后对齐）
    if (matchedIdx < 0) {
      outerSingle: for (const allowWildcard of [false, true]) {
        for (const prefix of stripCandidates) {
          const feStripped = stripCandidatePrefix(feNorm, prefix);
          for (let i = 0; i < backendRoutes.length; i += 1) {
            const be = backendRoutes[i];
            const beMethod = (be.method || 'GET').toUpperCase();
            if (!methodsMatch(feMethod, beMethod, allowWildcard)) continue;
            const beNorm = be.normalizedPath || '/';
            const beStripped = stripCandidatePrefix(beNorm, prefix);
            if ((feStripped && feStripped === beNorm) || (beStripped && beStripped === feNorm)) {
              matchedIdx = i;
              matchKind = 'suffix_prefix_stripped';
              break outerSingle;
            }
          }
        }
      }
    }

    // Tier 2b：前端连续剥离 2 层已知前缀（如 /prod-api + /czgs-report）或前端后端分别剥离各自前缀
    if (matchedIdx < 0) {
      outerDouble: for (const allowWildcard of [false, true]) {
        for (const p1 of stripCandidates) {
          const fe1 = stripCandidatePrefix(feNorm, p1);
          if (!fe1) continue;
          for (const p2 of stripCandidates) {
            if (p2 === p1) continue;
            const fe2 = stripCandidatePrefix(fe1, p2);
            for (let i = 0; i < backendRoutes.length; i += 1) {
              const be = backendRoutes[i];
              const beMethod = (be.method || 'GET').toUpperCase();
              if (!methodsMatch(feMethod, beMethod, allowWildcard)) continue;
              const beNorm = be.normalizedPath || '/';
              const be2 = stripCandidatePrefix(beNorm, p2);
              if ((fe2 && fe2 === beNorm) || (be2 && fe1 === be2)) {
                matchedIdx = i;
                matchKind = 'suffix_prefix_stripped';
                break outerDouble;
              }
            }
          }
        }
      }
    }

    // Tier 3：未知网关前缀唯一后缀兜底（多出 1~2 段前缀且仅命中唯一后端路由时才配对）
    if (matchedIdx < 0) {
      const exactHits: number[] = [];
      const wildcardHits: number[] = [];
      for (let i = 0; i < backendRoutes.length; i += 1) {
        const be = backendRoutes[i];
        const beMethod = (be.method || 'GET').toUpperCase();
        const beSegs = backendSegsList[i];
        const suffixMatched =
          isStrictSuffixWithPrefixOffset(feSegs, beSegs) ||
          isStrictSuffixWithPrefixOffset(beSegs, feSegs);
        if (!suffixMatched) continue;
        if (beMethod === feMethod) {
          exactHits.push(i);
        } else if (beMethod === 'ALL' || feMethod === 'ALL') {
          wildcardHits.push(i);
        }
      }
      if (exactHits.length === 1) {
        matchedIdx = exactHits[0];
        matchKind = 'suffix_prefix_stripped';
      } else if (exactHits.length === 0 && wildcardHits.length === 1) {
        matchedIdx = wildcardHits[0];
        matchKind = 'suffix_prefix_stripped';
      }
    }

    if (matchedIdx >= 0) {
      const be = backendRoutes[matchedIdx];
      matchedBackendIndices.add(matchedIdx);
      fe.pairedBackendRoute = be.route;
      fe.pairedBackendHandler = be.handler;
      be.pairedFrontendApis = be.pairedFrontendApis || [];
      be.pairedFrontendApis.push({
        route: fe.route,
        handler: fe.handler,
        ...(fe.fnName ? { fnName: fe.fnName } : {}),
        ...(fe.line ? { line: fe.line } : {}),
      });

      paired.push({
        method: feMethod,
        normalizedPath: be.normalizedPath || feNorm,
        frontend: {
          route: fe.route,
          filePath: fe.handler,
          ...(fe.fnName ? { fnName: fe.fnName } : {}),
          ...(fe.line ? { line: fe.line } : {}),
          callers: [],
        },
        backend: {
          route: be.route,
          filePath: be.handler,
          ...(be.fnName ? { fnName: be.fnName } : {}),
          ...(be.line ? { line: be.line } : {}),
          ...(be.framework ? { framework: be.framework } : {}),
        },
        matchKind,
      });
    } else {
      frontendOnly.push({
        method: feMethod,
        normalizedPath: feNorm,
        frontend: {
          route: fe.route,
          filePath: fe.handler,
          ...(fe.fnName ? { fnName: fe.fnName } : {}),
          ...(fe.line ? { line: fe.line } : {}),
          callers: [],
        },
        matchKind: 'frontend_only',
      });
    }
  }

  const backendOnly: CrossEndRoutePair[] = [];
  for (let i = 0; i < backendRoutes.length; i += 1) {
    if (matchedBackendIndices.has(i)) continue;
    const be = backendRoutes[i];
    backendOnly.push({
      method: (be.method || 'GET').toUpperCase(),
      normalizedPath: be.normalizedPath || '/',
      backend: {
        route: be.route,
        filePath: be.handler,
        ...(be.fnName ? { fnName: be.fnName } : {}),
        ...(be.line ? { line: be.line } : {}),
        ...(be.framework ? { framework: be.framework } : {}),
      },
      matchKind: 'backend_only',
    });
  }

  return {
    paired,
    frontendOnly,
    backendOnly,
    frontendRoutes,
    backendRoutes,
  };
}
