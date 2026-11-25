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

const MAX_BACKEND_FILES = 600;
const MAX_BACKEND_FILE_BYTES = 512 * 1024;
const DEFAULT_STRIP_PREFIXES = ['/api/v1', '/api', '/v1'];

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

/** 轻量读取目录的 package.json 依赖并识别前后端框架 */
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
    return { isFrontend, isBackend, frameworks };
  } catch {
    return { isFrontend: false, isBackend: false, frameworks: [] };
  }
}

/** 判断指定目录中是否存在 Spring 注解特征 */
async function hasSpringIndicators(dirPath: string): Promise<boolean> {
  const pom = await fs.readFile(path.join(dirPath, 'pom.xml'), 'utf8').catch(() => '');
  if (/spring-boot|springframework/i.test(pom)) return true;
  const gradle = await fs.readFile(path.join(dirPath, 'build.gradle'), 'utf8').catch(() => '');
  if (/springframework|org\.springframework\.boot/i.test(gradle)) return true;
  const gradleKts = await fs.readFile(path.join(dirPath, 'build.gradle.kts'), 'utf8').catch(() => '');
  if (/springframework|org\.springframework\.boot/i.test(gradleKts)) return true;

  // 若构建文件未显式写出或缺少构建文件，再浅查前 20 个 Java 文件内容
  const javaDir = path.join(dirPath, 'src', 'main', 'java');
  if (!(await isDir(javaDir))) return false;
  const queue = [javaDir];
  let checked = 0;
  while (queue.length > 0 && checked < 20) {
    const cur = queue.shift()!;
    const entries = await fs.readdir(cur, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      if (e.isDirectory()) {
        queue.push(path.join(cur, e.name));
      } else if (e.isFile() && e.name.endsWith('.java')) {
        checked += 1;
        const text = await fs.readFile(path.join(cur, e.name), 'utf8').catch(() => '');
        if (/@(?:RestController|Controller|SpringBootApplication|RequestMapping|Scheduled)/.test(text)) {
          return true;
        }
        if (checked >= 20) break;
      }
    }
  }
  return false;
}

/**
 * 扫描仓库根目录与 1~2 层子目录，自动识别前端、Java/Spring、Node/Express 等子模块与技术栈。
 */
export async function detectSubprojects(repoPath: string): Promise<DetectedSubproject[]> {
  const realRoot = await fs.realpath(path.resolve(repoPath)).catch(() => path.resolve(repoPath));
  const candidateDirs: string[] = [realRoot];

  const level1 = (await fs.readdir(realRoot, { withFileTypes: true }).catch(() => []))
    .filter(
      (e) =>
        e.isDirectory() &&
        !SKIP_DIR_NAMES.has(e.name) &&
        !SUBPROJECT_SKIP_DIRS.has(e.name) &&
        !e.name.startsWith('.'),
    )
    .map((e) => path.join(realRoot, e.name));
  candidateDirs.push(...level1);

  for (const d1 of level1) {
    const level2 = (await fs.readdir(d1, { withFileTypes: true }).catch(() => []))
      .filter(
        (e) =>
          e.isDirectory() &&
          !SKIP_DIR_NAMES.has(e.name) &&
          !SUBPROJECT_SKIP_DIRS.has(e.name) &&
          !e.name.startsWith('.'),
      )
      .map((e) => path.join(d1, e.name));
    candidateDirs.push(...level2);
  }

  const results: DetectedSubproject[] = [];

  for (const dir of candidateDirs) {
    const rel = toPosix(path.relative(realRoot, dir)) || '.';
    const [hasPom, hasGradle, hasGradleKts, hasMainJava, nodePkg] = await Promise.all([
      isFile(path.join(dir, 'pom.xml')),
      isFile(path.join(dir, 'build.gradle')),
      isFile(path.join(dir, 'build.gradle.kts')),
      isDir(path.join(dir, 'src', 'main', 'java')),
      inspectNodePackage(dir),
    ]);

    const hasJava = hasPom || hasGradle || hasGradleKts || hasMainJava;
    const frameworks = [...nodePkg.frameworks];
    let isFrontend = nodePkg.isFrontend;
    let isBackend = nodePkg.isBackend;

    if (hasJava) {
      isBackend = true;
      const spring = await hasSpringIndicators(dir);
      frameworks.push(spring ? 'Java Spring' : 'Java');
    }

    // 兼容无 package.json 但存在 src/views 或 src/api 的前端目录
    if (!isFrontend && !hasJava && (await isDir(path.join(dir, 'src')))) {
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

/** 递归收集满足扩展名条件的源码文件 */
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

/** 从 Spring `@*Mapping(...)` 参数文本中解析首个路径字符串 */
function parseSpringMappingPath(rawArgs: string | undefined): string {
  if (!rawArgs) return '';
  const namedMatch = rawArgs.match(/\b(?:value|path)\s*=\s*(?:\{\s*)?(['"])([^'"]*)\1/);
  if (namedMatch) return namedMatch[2].trim();
  const directMatch = rawArgs.match(/^\s*(?:\{\s*)?(['"])([^'"]*)\1/);
  if (directMatch) return directMatch[2].trim();
  return '';
}

/** 从 `@RequestMapping` 参数中解析 HTTP 方法 */
function parseSpringRequestMethod(annotationType: string, rawArgs: string | undefined): string {
  const lower = annotationType.toLowerCase();
  if (lower === 'getmapping') return 'GET';
  if (lower === 'postmapping') return 'POST';
  if (lower === 'putmapping') return 'PUT';
  if (lower === 'deletemapping') return 'DELETE';
  if (lower === 'patchmapping') return 'PATCH';
  if (rawArgs) {
    const m = rawArgs.match(/RequestMethod\.(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)/i);
    if (m) return m[1].toUpperCase();
  }
  return 'GET';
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
 * 提取 Java Spring 项目的后端 REST 路由与后台暗线（`@Scheduled` 定时任务 / `@EventListener` / MQ 消费者）：
 * 1. 识别 `@RestController` / `@Controller` 类级别的 `@RequestMapping` 基础路径并拼接方法级映射；
 * 2. 同时扫描所有 `.java` 文件提取定时任务与事件/消息监听入口，避免业务分析漏掉无前端按钮的后端暗线。
 */
export async function extractJavaSpringEntries(
  repoPath: string,
): Promise<{ routes: RouteSummary[]; backgroundEntries: BackgroundEntry[] }> {
  const realRoot = await fs.realpath(path.resolve(repoPath)).catch(() => path.resolve(repoPath));
  const javaFiles = await collectFilesByExt(realRoot, new Set(['.java']), { skipJavaTest: true });

  const routes: RouteSummary[] = [];
  const backgroundEntries: BackgroundEntry[] = [];

  for (const absFile of javaFiles) {
    const content = await fs.readFile(absFile, 'utf8').catch(() => '');
    if (!content) continue;
    const relPosix = toPosix(path.relative(realRoot, absFile));
    const lines = content.split(/\r?\n/);

    // 1. 若当前类是 Spring Controller，则提取类级前缀与全部接口映射方法
    if (/@(?:RestController|Controller)\b/.test(content)) {
      const classDeclMatch = /\b(?:public\s+)?class\s+[A-Za-z_]\w*/.exec(content);
      const classDeclIdx = classDeclMatch ? classDeclMatch.index : content.length;

      let classBasePath = '';
      const beforeClass = content.slice(0, classDeclIdx);
      const classReqMatch = beforeClass.match(/@RequestMapping\s*(?:\(([\s\S]{0,260}?)\))?/);
      if (classReqMatch) {
        classBasePath = parseSpringMappingPath(classReqMatch[1]);
      }

      const methodSection = content.slice(classDeclIdx);
      const mappingRe = /@(GetMapping|PostMapping|PutMapping|DeleteMapping|PatchMapping|RequestMapping)\s*(?:\(([\s\S]{0,260}?)\))?/g;
      let m: RegExpExecArray | null;
      while ((m = mappingRe.exec(methodSection)) !== null) {
        const annType = m[1];
        const rawArgs = m[2];
        const method = parseSpringRequestMethod(annType, rawArgs);
        const subPath = parseSpringMappingPath(rawArgs);
        const fullPath = joinRoutePaths(classBasePath, subPath);
        const absOffset = classDeclIdx + m.index;
        const line = lineAt(content, absOffset);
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

    // 2. 扫描后台定时任务入口 (@Scheduled)
    const scheduledRe = /@Scheduled\s*\(([^)]{0,220})\)/g;
    let sm: RegExpExecArray | null;
    while ((sm = scheduledRe.exec(content)) !== null) {
      const line = lineAt(content, sm.index);
      const fnName = findNextJavaMethodName(lines, line - 1) || path.basename(relPosix, '.java');
      backgroundEntries.push({
        kind: 'cron',
        name: fnName,
        trigger: sm[1].trim() || '@Scheduled',
        filePath: relPosix,
        line,
        framework: 'spring',
      });
    }

    // 3. 扫描事件监听与消息队列消费入口
    const eventRe =
      /@(TransactionalEventListener|EventListener|KafkaListener|RabbitListener|RocketMQMessageListener|JmsListener)\s*(?:\(([^)]{0,220})\))?/g;
    let em: RegExpExecArray | null;
    while ((em = eventRe.exec(content)) !== null) {
      const line = lineAt(content, em.index);
      const fnName = findNextJavaMethodName(lines, line - 1) || path.basename(relPosix, '.java');
      const annName = em[1];
      const args = em[2]?.trim();
      backgroundEntries.push({
        kind: 'event',
        name: fnName,
        trigger: args ? `@${annName}(${args})` : `@${annName}`,
        filePath: relPosix,
        line,
        framework: 'spring',
      });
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

/**
 * 将前端 API 路由与后端路由按「HTTP 方法 + 归一化路径 + 代理前缀剥离」自动配对，
 * 并双向回写配对摘要到克隆后的 `RouteSummary` 中，方便目录树显示「全栈」标记和渲染跨端图谱。
 */
export function pairFrontendAndBackendRoutes(
  frontendRoutesInput: RouteSummary[],
  backendRoutesInput: RouteSummary[],
  proxyPrefixes: string[] = [],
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
    new Set([...proxyPrefixes, ...DEFAULT_STRIP_PREFIXES]),
  ).sort((a, b) => b.length - a.length);

  const matchedBackendIndices = new Set<number>();
  const paired: CrossEndRoutePair[] = [];
  const frontendOnly: CrossEndRoutePair[] = [];

  for (const fe of frontendRoutes) {
    const feMethod = (fe.method || 'GET').toUpperCase();
    const feNorm = fe.normalizedPath || '/';

    let matchedIdx = -1;
    let matchKind: CrossEndRoutePair['matchKind'] = 'exact';

    // 1. 优先精确匹配：METHOD + 归一化路径完全一致
    for (let i = 0; i < backendRoutes.length; i += 1) {
      const be = backendRoutes[i];
      const beMethod = (be.method || 'GET').toUpperCase();
      if (beMethod !== feMethod && beMethod !== 'ALL') continue;
      if (be.normalizedPath === feNorm) {
        matchedIdx = i;
        matchKind = 'exact';
        break;
      }
    }

    // 2. 次优匹配：剥离常见代理/网关前缀（如 vite proxy `/api` -> 后端 `/orders`）
    if (matchedIdx < 0) {
      outer: for (const prefix of stripCandidates) {
        const feStripped = stripCandidatePrefix(feNorm, prefix);
        for (let i = 0; i < backendRoutes.length; i += 1) {
          const be = backendRoutes[i];
          const beMethod = (be.method || 'GET').toUpperCase();
          if (beMethod !== feMethod && beMethod !== 'ALL') continue;
          const beNorm = be.normalizedPath || '/';
          const beStripped = stripCandidatePrefix(beNorm, prefix);
          if ((feStripped && feStripped === beNorm) || (beStripped && beStripped === feNorm)) {
            matchedIdx = i;
            matchKind = 'suffix_prefix_stripped';
            break outer;
          }
        }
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
