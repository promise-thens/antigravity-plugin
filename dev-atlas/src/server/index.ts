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
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { EngineService } from './engine-service.js';
import { FlowStore } from './flow-store.js';
import {
  DEFAULT_SHARED_DIR,
  migrateLegacySharedData,
  resolveSharedDir,
} from './shared-storage.js';
import { StateStore } from './state-store.js';
import { businessToolsDomain } from './tools/business-tools.js';
import { codeToolsDomain } from './tools/code-tools.js';
import { editorToolsDomain } from './tools/editor-tools.js';
import {
  APP_MIME_TYPE,
  APP_URI,
  type ToolContext,
  type ToolDomain,
} from './tools/tool-context.js';
import { workspaceToolsDomain } from './tools/workspace-tools.js';
import { isGroupRef, resolveGroupMembers } from './workspace-resolver.js';

/** 提前捕获原始 stdout.write，避免 GitNexus 并发查询期间 silenceStdout 吞掉 MCP JSON-RPC 响应 */
const realStdoutWrite = process.stdout.write.bind(process.stdout);

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** 注册所有按工具域拆分的 MCP 工具模块 */
const TOOL_DOMAINS: ToolDomain[] = [
  workspaceToolsDomain,
  codeToolsDomain,
  businessToolsDomain,
  editorToolsDomain,
];

/** 汇总所有 MCP 工具定义清单（open_dev_atlas / atlas_* 模型可见，其余 app_* 为 visibility: ["app"]） */
const TOOLS: Tool[] = TOOL_DOMAINS.flatMap((domain) => domain.tools);

/** 解析 CLI 参数中的 `--data-dir=...` 或环境变量，未传参的宿主默认回退至跨宿主目录 ~/.dev-atlas */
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
  return DEFAULT_SHARED_DIR;
}

/** 确定前端单文件 HTML 路径，支持 DEV_ATLAS_HTML 环境变量热加载 */
function resolveHtmlPath(): string {
  const custom = process.env.DEV_ATLAS_HTML?.trim();
  if (custom) return path.resolve(custom);
  return path.resolve(__dirname, 'app.html');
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

/** 初始化共享存储、引擎服务与 MCP Server，并挂接资源、工具列表与请求分发器 */
async function main() {
  const argv = process.argv.slice(2);
  const dataDir = resolveDataDir(argv);
  const { sharedDir, isCustom: isCustomSharedDir } = resolveSharedDir(argv);
  const rawPluginRoot = path.resolve(__dirname, '..');
  const realPluginRoot = await fs.realpath(rawPluginRoot).catch(() => rawPluginRoot);
  const excludedRoots = [rawPluginRoot, realPluginRoot];
  if (process.env.PLUGIN_ROOT?.trim()) {
    excludedRoots.push(process.env.PLUGIN_ROOT.trim());
  }

  // 启动时将历史宿主私有目录中的业务路线与组合项目一次性无损合并到跨宿主共享目录；
  // 显式指定自定义 sharedDir 时（如隔离测试），仅扫描当前 dataDir，绝不触碰用户真实宿主目录。
  const legacyDirs = [
    dataDir,
    ...(!isCustomSharedDir
      ? [
          path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'dev-atlas'),
          path.join(os.homedir(), '.gemini', 'antigravity', 'plugin-data', 'dev-atlas'),
          path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'dev-atlas', 'data'),
        ]
      : []),
  ];
  await migrateLegacySharedData(sharedDir, legacyDirs).catch((err) => {
    console.error('[dev-atlas] 迁移历史共享数据失败（已忽略，不影响启动）：', err);
  });

  const store = new StateStore(dataDir, excludedRoots, sharedDir);
  // 注入组合工作区解析回调，供 FlowStore 对 group:<id> 按成员目录做文件级哈希校验与可读名称导出
  const flowStore = new FlowStore(sharedDir, async (repoPath) => {
    if (!isGroupRef(repoPath)) return null;
    const grp = await store.getGroup(repoPath);
    if (!grp) return null;
    const members = await resolveGroupMembers(grp);
    return { name: grp.name, members };
  });
  const engine = new EngineService(flowStore, store);

  const server = new Server(
    // 同步声明 Dev Atlas v1.5.6 服务版本号
    { name: 'dev-atlas', version: '1.5.6' },
    { capabilities: { tools: {}, resources: {} } },
  );

  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: [
      {
        uri: APP_URI,
        name: 'Dev Atlas',
        description: '一体化目录树编辑、Markdown 预览与代码/业务路线工作台',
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
    const ctx: ToolContext = { server, store, flowStore, engine, convId };

    try {
      for (const domain of TOOL_DOMAINS) {
        const result = await domain.handleTool(name, rawArgs, ctx);
        if (result) return result;
      }
      return {
        isError: true,
        content: [{ type: 'text' as const, text: `未知工具：${name}` }],
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        isError: true,
        content: [{ type: 'text' as const, text: msg }],
      };
    }
  });

  const cleanup = async () => {
    await engine.disposeBackend();
  };
  process.on('SIGINT', () => {
    void cleanup().finally(() => process.exit(0));
  });
  process.on('SIGTERM', () => {
    void cleanup().finally(() => process.exit(0));
  });

  // 为 MCP 传输层隔离写通道，防止 GitNexus 临时静音 process.stdout.write 时吞掉并发响应帧
  const protectedStdout = new Proxy(process.stdout, {
    get(target, prop) {
      if (prop === 'write') return realStdoutWrite;
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  // 将 stdio 单帧接收缓冲区上限提升至 32 MiB，兼容最大 20 MiB PNG Base64 导出请求而不触发 10 MiB 默认断连
  const transport = new StdioServerTransport(process.stdin, protectedStdout, {
    maxBufferSize: 32 * 1024 * 1024,
  });
  await server.connect(transport);
}

main().catch((err) => {
  console.error('Dev Atlas MCP Server 启动失败:', err);
  process.exit(1);
});
