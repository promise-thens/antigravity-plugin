import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { OpenWorkspaceResult } from '../shared/protocol.js';
import {
  listDir,
  mutateFs,
  readFileSafe,
  resolveRootDir,
  resolveSafePath,
  searchFiles,
  statFileSafe,
  writeFileSafe,
} from './fs-service.js';
import { StateStore } from './state-store.js';

const APP_URI = 'ui://lite-editor/app.html';
const APP_MIME_TYPE = 'text/html;profile=mcp-app';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** 解析 CLI 参数中的 `--data-dir=...` 或 `--data-dir ...`，否则回退环境变量或默认路径 */
function resolveDataDir(argv: string[]): string {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--data-dir=')) {
      const value = arg.slice('--data-dir='.length).trim();
      if (value) return value;
    } else if (arg === '--data-dir' && argv[i + 1]) {
      return argv[i + 1].trim();
    }
  }
  if (process.env.PLUGIN_DATA?.trim()) {
    return process.env.PLUGIN_DATA.trim();
  }
  return path.join(os.homedir(), '.gemini', 'antigravity', 'plugin-data', 'lite-editor');
}

/** 确定前端单文件 HTML 路径，支持 LITE_EDITOR_HTML 环境变量热加载 */
function resolveHtmlPath(): string {
  const custom = process.env.LITE_EDITOR_HTML?.trim();
  if (custom) return path.resolve(custom);
  return path.resolve(__dirname, 'app.html');
}

/** 从候选列表中挑选第一个真实存在且不属于插件自身目录的根目录 */
async function pickFallbackRoot(store: StateStore, candidates: string[]): Promise<string> {
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      const resolved = await resolveRootDir(candidate);
      if (store.isExcludedRoot(resolved)) continue;
      return resolved;
    } catch {
      continue;
    }
  }
  return os.homedir();
}

/** 从 MCP CallToolRequest._meta 中提取 Antigravity 对话 ID */
function extractConversationId(meta: Record<string, unknown> | undefined): string {
  if (!meta) return '';
  const direct = meta['antigravity.google/conversation_id'];
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  const root = meta['antigravity.google/root_conversation_id'];
  if (typeof root === 'string' && root.trim()) return root.trim();
  return '';
}

/**
 * 发现当前活跃的 Antigravity 项目工作区列表：
 * 1. 若请求携带 conversationId 且钩子记录了对应工作区，优先返回该对话所属项目；
 * 2. 若宿主客户端支持 MCP `roots/list`，读取实时工作区根目录；
 * 3. 叠加生命周期钩子（hooks.json -> track-workspace.sh）写入的最近与已知工作区；
 * 4. 自动剔除插件自身安装目录，避免误把插件目录当成用户项目。
 */
async function discoverActiveWorkspaces(
  server: Server,
  store: StateStore,
  conversationId = '',
): Promise<string[]> {
  const candidates: string[] = [];
  const snapshot = await store.loadActiveWorkspace();

  if (conversationId && snapshot?.byConversation?.[conversationId]) {
    candidates.push(snapshot.byConversation[conversationId]);
  }

  if (server.getClientCapabilities()?.roots) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        server.listRoots(),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), 1500);
        }),
      ]);
      if (result && Array.isArray(result.roots)) {
        for (const root of result.roots) {
          if (typeof root.uri === 'string' && root.uri.startsWith('file://')) {
            try {
              candidates.push(fileURLToPath(root.uri));
            } catch {
              continue;
            }
          }
        }
      }
    } catch {
      // 宿主暂未响应 roots/list 时静默回退到 hook 快照
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  if (snapshot) {
    if (snapshot.workspacePath) candidates.push(snapshot.workspacePath);
    for (const item of snapshot.workspacePaths) {
      candidates.push(item);
    }
    for (const item of snapshot.knownWorkspaces) {
      candidates.push(item);
    }
  }

  const uniqueValid: string[] = [];
  for (const raw of candidates) {
    if (!raw) continue;
    try {
      const resolved = await resolveRootDir(raw);
      if (store.isExcludedRoot(resolved)) continue;
      if (!uniqueValid.includes(resolved)) {
        uniqueValid.push(resolved);
      }
    } catch {
      continue;
    }
  }
  return uniqueValid;
}

/** 为模型入参或入口点击规范化 rootPath、活跃工作区列表与可选 filePath */
async function resolveOpenTarget(
  server: Server,
  store: StateStore,
  rawRoot?: string,
  rawFile?: string,
  conversationId = '',
): Promise<{ rootPath: string; filePath?: string; activeWorkspaces: string[] }> {
  const [state, activeWorkspaces] = await Promise.all([
    store.load(),
    discoverActiveWorkspaces(server, store, conversationId),
  ]);

  let targetRoot = rawRoot?.trim() || '';
  let targetFile = rawFile?.trim() || '';

  // 若只传入绝对文件路径而未传 rootPath，优先归属到活跃工作区或已有常用目录，否则取其父目录
  if (!targetRoot && targetFile && path.isAbsolute(targetFile)) {
    const absFile = path.resolve(targetFile);
    const knownRoots = [...activeWorkspaces, state.lastRoot, ...state.recentRoots].filter(Boolean);
    for (const candidate of knownRoots) {
      try {
        const realCandidate = await resolveRootDir(candidate);
        if (store.isExcludedRoot(realCandidate)) continue;
        const rel = path.relative(realCandidate, absFile);
        if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
          targetRoot = realCandidate;
          targetFile = rel.split(path.sep).join('/');
          break;
        }
      } catch {
        continue;
      }
    }
    if (!targetRoot) {
      targetRoot = path.dirname(absFile);
      targetFile = path.basename(absFile);
    }
  }

  const rootPath = targetRoot
    ? await resolveRootDir(targetRoot)
    : await pickFallbackRoot(store, [
        ...activeWorkspaces,
        state.lastRoot,
        ...state.recentRoots,
        process.cwd(),
        os.homedir(),
      ]);

  if (!targetFile) {
    return { rootPath, activeWorkspaces };
  }

  // 若 filePath 同时是绝对路径，转为相对 rootPath 的安全路径
  const maybeRel = path.isAbsolute(targetFile)
    ? path.relative(rootPath, path.resolve(targetFile))
    : targetFile;
  const safe = await resolveSafePath(rootPath, maybeRel);
  return { rootPath: safe.realRoot, filePath: safe.relPath || undefined, activeWorkspaces };
}

/** 工具 Zod 入参校验定义 */
const OpenSchema = z.object({
  rootPath: z.string().optional(),
  filePath: z.string().optional(),
});
const EmptySchema = z.object({});
const SetRootSchema = z.object({ rootPath: z.string().min(1) });
const UpdatePrefsSchema = z.object({
  mdViewMode: z.enum(['edit', 'split', 'preview']).optional(),
  showIgnored: z.boolean().optional(),
});
const ListDirSchema = z.object({
  rootPath: z.string().min(1),
  relPath: z.string().optional().default(''),
  showIgnored: z.boolean().optional().default(false),
});
const SearchFilesSchema = z.object({
  rootPath: z.string().min(1),
  query: z.string(),
  mode: z.enum(['path', 'content']).default('path'),
  showIgnored: z.boolean().optional().default(false),
});
const ReadFileSchema = z.object({
  rootPath: z.string().min(1),
  relPath: z.string().min(1),
});
const StatFileSchema = z.object({
  rootPath: z.string().min(1),
  relPath: z.string().min(1),
});
const WriteFileSchema = z.object({
  rootPath: z.string().min(1),
  relPath: z.string().min(1),
  content: z.string(),
  expectedHash: z.string().optional(),
  force: z.boolean().optional().default(false),
});
const MutateFsSchema = z.object({
  rootPath: z.string().min(1),
  action: z.enum(['create_file', 'create_dir', 'rename', 'delete']),
  targetRelPath: z.string().min(1),
  newRelPath: z.string().optional(),
});

const APP_ONLY_META = { ui: { visibility: ['app'] } };

/** 工具定义清单：仅 open_lite_editor 对模型可见，其余内部读写均设为 visibility: ["app"] */
const TOOLS = [
  {
    name: 'open_lite_editor',
    title: 'Lite Editor',
    description:
      '打开 Lite Editor 轻量目录树与 Markdown/代码编辑器界面；可传入项目根目录与目标文件路径以便用户直接浏览或修改。',
    inputSchema: {
      type: 'object',
      properties: {
        rootPath: { type: 'string', description: '可选：要打开的项目根目录绝对路径' },
        filePath: { type: 'string', description: '可选：要立即定位并打开的文件路径（相对或绝对路径）' },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: { resourceUri: APP_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Lite Editor' },
          { type: 'global', title: 'Lite Editor' },
        ],
      },
    },
  },
  {
    name: 'app_get_state',
    title: '获取编辑器持久化状态',
    description: '读取上次打开的项目根目录、历史记录和界面偏好（仅 UI 内部调用）',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_set_root',
    title: '切换项目根目录',
    description: '校验并切换当前项目根目录，同时持久化写入常用目录历史（仅 UI 内部调用）',
    inputSchema: {
      type: 'object',
      properties: { rootPath: { type: 'string' } },
      required: ['rootPath'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_remove_recent',
    title: '删除常用目录记录',
    description: '从常用项目目录历史中删除指定路径（仅 UI 内部调用）',
    inputSchema: {
      type: 'object',
      properties: { rootPath: { type: 'string' } },
      required: ['rootPath'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_update_prefs',
    title: '更新界面偏好',
    description: '持久化保存 Markdown 模式或忽略目录展示开关（仅 UI 内部调用）',
    inputSchema: {
      type: 'object',
      properties: {
        mdViewMode: { type: 'string', enum: ['edit', 'split', 'preview'] },
        showIgnored: { type: 'boolean' },
      },
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_list_dir',
    title: '列出目录内容',
    description: '按需读取指定目录下的子节点并过滤常见噪音目录（仅 UI 内部调用）',
    inputSchema: {
      type: 'object',
      properties: {
        rootPath: { type: 'string' },
        relPath: { type: 'string' },
        showIgnored: { type: 'boolean' },
      },
      required: ['rootPath'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_search_files',
    title: '搜索项目文件',
    description: '按路径或文本内容搜索项目文件（仅 UI 内部调用）',
    inputSchema: {
      type: 'object',
      properties: {
        rootPath: { type: 'string' },
        query: { type: 'string' },
        mode: { type: 'string', enum: ['path', 'content'] },
        showIgnored: { type: 'boolean' },
      },
      required: ['rootPath', 'query'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_read_file',
    title: '读取文件内容',
    description: '读取文件内容并计算 SHA-256 哈希与修改时间（仅 UI 内部调用）',
    inputSchema: {
      type: 'object',
      properties: {
        rootPath: { type: 'string' },
        relPath: { type: 'string' },
      },
      required: ['rootPath', 'relPath'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_write_file',
    title: '保存文件内容',
    description: '带哈希冲突检测地写入文件内容（仅 UI 内部调用）',
    inputSchema: {
      type: 'object',
      properties: {
        rootPath: { type: 'string' },
        relPath: { type: 'string' },
        content: { type: 'string' },
        expectedHash: { type: 'string' },
        force: { type: 'boolean' },
      },
      required: ['rootPath', 'relPath', 'content'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_stat_file',
    title: '检查文件状态',
    description: '轻量检查磁盘文件是否被外部修改（仅 UI 内部调用）',
    inputSchema: {
      type: 'object',
      properties: {
        rootPath: { type: 'string' },
        relPath: { type: 'string' },
      },
      required: ['rootPath', 'relPath'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_fs_mutate',
    title: '目录树变更',
    description: '新建文件、新建文件夹、重命名或删除（仅 UI 内部调用）',
    inputSchema: {
      type: 'object',
      properties: {
        rootPath: { type: 'string' },
        action: { type: 'string', enum: ['create_file', 'create_dir', 'rename', 'delete'] },
        targetRelPath: { type: 'string' },
        newRelPath: { type: 'string' },
      },
      required: ['rootPath', 'action', 'targetRelPath'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
];

function appJsonResult(payload: Record<string, unknown>) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

async function main() {
  const dataDir = resolveDataDir(process.argv.slice(2));
  const rawPluginRoot = path.resolve(__dirname, '..');
  const realPluginRoot = await fs.realpath(rawPluginRoot).catch(() => rawPluginRoot);
  const excludedRoots = [rawPluginRoot, realPluginRoot];
  if (process.env.PLUGIN_ROOT?.trim()) {
    excludedRoots.push(process.env.PLUGIN_ROOT.trim());
  }
  const store = new StateStore(dataDir, excludedRoots);

  const server = new Server(
    { name: 'lite-editor', version: '0.1.0' },
    { capabilities: { tools: {}, resources: {} } },
  );

  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: [
      {
        uri: APP_URI,
        name: 'Lite Editor',
        description: '轻量目录树与 Markdown/代码编辑器单文件界面',
        mimeType: APP_MIME_TYPE,
        _meta: { ui: { prefersBorder: false } },
      },
    ],
  }));

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    if (request.params.uri !== APP_URI) {
      throw new Error(`未知资源 URI：${request.params.uri}`);
    }
    const htmlPath = resolveHtmlPath();
    const html = await fs.readFile(htmlPath, 'utf8');
    if (!html.trim()) {
      throw new Error(`UI HTML 文件为空：${htmlPath}`);
    }
    return {
      contents: [
        {
          uri: APP_URI,
          mimeType: APP_MIME_TYPE,
          text: html,
          _meta: { ui: { prefersBorder: false } },
        },
      ],
    };
  });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOLS,
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name;
    const rawArgs = request.params.arguments ?? {};
    const convId = extractConversationId(request.params._meta as Record<string, unknown> | undefined);

    try {
      switch (name) {
        case 'open_lite_editor': {
          const args = OpenSchema.parse(rawArgs);
          const { rootPath, filePath, activeWorkspaces } = await resolveOpenTarget(
            server,
            store,
            args.rootPath,
            args.filePath,
            convId,
          );
          const shouldPersist = Boolean(args.rootPath) || activeWorkspaces.includes(rootPath) || rootPath !== os.homedir();
          const nextState = shouldPersist ? await store.recordRoot(rootPath) : await store.load();
          const payload: OpenWorkspaceResult = {
            rootPath,
            ...(filePath ? { filePath } : {}),
            activeWorkspaces,
            recentRoots: nextState.recentRoots,
            mdViewMode: nextState.mdViewMode,
            showIgnored: nextState.showIgnored,
          };
          const summary = filePath
            ? `已在 Lite Editor 中打开目录 ${rootPath} 并定位文件 ${filePath}`
            : `已在 Lite Editor 中打开目录 ${rootPath}`;
          return {
            content: [{ type: 'text' as const, text: summary }],
            structuredContent: payload as unknown as Record<string, unknown>,
          };
        }

        case 'app_get_state': {
          EmptySchema.parse(rawArgs);
          const { rootPath, activeWorkspaces } = await resolveOpenTarget(
            server,
            store,
            undefined,
            undefined,
            convId,
          );
          const state = await store.load();
          const shouldPersist =
            state.lastRoot !== rootPath &&
            (activeWorkspaces.includes(rootPath) || rootPath !== os.homedir());
          const nextState = shouldPersist ? await store.recordRoot(rootPath) : state;
          const payload: OpenWorkspaceResult = {
            rootPath,
            activeWorkspaces,
            recentRoots: nextState.recentRoots,
            mdViewMode: nextState.mdViewMode,
            showIgnored: nextState.showIgnored,
          };
          return appJsonResult(payload as unknown as Record<string, unknown>);
        }

        case 'app_set_root': {
          const args = SetRootSchema.parse(rawArgs);
          const rootPath = await resolveRootDir(args.rootPath);
          const [nextState, activeWorkspaces] = await Promise.all([
            store.recordRoot(rootPath),
            discoverActiveWorkspaces(server, store, convId),
          ]);
          const payload: OpenWorkspaceResult = {
            rootPath,
            activeWorkspaces,
            recentRoots: nextState.recentRoots,
            mdViewMode: nextState.mdViewMode,
            showIgnored: nextState.showIgnored,
          };
          return appJsonResult(payload as unknown as Record<string, unknown>);
        }

        case 'app_remove_recent': {
          const args = SetRootSchema.parse(rawArgs);
          const nextState = await store.removeRecent(args.rootPath);
          return appJsonResult({ recentRoots: nextState.recentRoots });
        }

        case 'app_update_prefs': {
          const args = UpdatePrefsSchema.parse(rawArgs);
          const nextState = await store.updatePrefs(args);
          return appJsonResult({
            mdViewMode: nextState.mdViewMode,
            showIgnored: nextState.showIgnored,
          });
        }

        case 'app_list_dir': {
          const args = ListDirSchema.parse(rawArgs);
          const entries = await listDir(args.rootPath, args.relPath, args.showIgnored);
          return appJsonResult({ relPath: args.relPath, entries });
        }

        case 'app_search_files': {
          const args = SearchFilesSchema.parse(rawArgs);
          const result = await searchFiles(args.rootPath, args.query, args.showIgnored, args.mode);
          return appJsonResult({ query: args.query, ...result });
        }

        case 'app_read_file': {
          const args = ReadFileSchema.parse(rawArgs);
          const file = await readFileSafe(args.rootPath, args.relPath);
          return appJsonResult(file as unknown as Record<string, unknown>);
        }

        case 'app_write_file': {
          const args = WriteFileSchema.parse(rawArgs);
          const result = await writeFileSafe(
            args.rootPath,
            args.relPath,
            args.content,
            args.expectedHash,
            args.force,
          );
          return appJsonResult(result as unknown as Record<string, unknown>);
        }

        case 'app_stat_file': {
          const args = StatFileSchema.parse(rawArgs);
          const result = await statFileSafe(args.rootPath, args.relPath);
          return appJsonResult(result as unknown as Record<string, unknown>);
        }

        case 'app_fs_mutate': {
          const args = MutateFsSchema.parse(rawArgs);
          const result = await mutateFs(
            args.rootPath,
            args.action,
            args.targetRelPath,
            args.newRelPath,
          );
          return appJsonResult(result as unknown as Record<string, unknown>);
        }

        default:
          return {
            isError: true,
            content: [{ type: 'text' as const, text: `未知工具：${name}` }],
          };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        isError: true,
        content: [{ type: 'text' as const, text: msg }],
      };
    }
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error('Lite Editor MCP Server 启动失败:', err);
  process.exit(1);
});
