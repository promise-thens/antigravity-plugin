import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { GraphPayload } from '../../shared/protocol.js';
import type { EngineService } from '../engine-service.js';
import { analyzeGitImpact } from '../git-impact.js';
import { readCodeSnippet, readCodeSnippetInGroup } from '../snippet-service.js';
import type { StateStore } from '../state-store.js';
import {
  APP_ONLY_META,
  RepoPathRequiredSchema,
  appJsonResult,
  resolveGroupMembersIfNeeded,
  resolveOpenTarget,
  resolveRepoOrGroupRef,
  type ToolContext,
  type ToolDomain,
} from './tool-context.js';

// ============================================================================
// 代码知识图谱、调用链与源码片段工具入参 Zod 校验
// ============================================================================

const CatalogSchema = RepoPathRequiredSchema.extend({ routesOnly: z.boolean().optional() });
const ProcessGraphSchema = z.object({
  repoPath: z.string().min(1),
  processName: z.string().min(1),
  processId: z.string().optional(),
  includeTests: z.boolean().optional().default(true),
});
const RouteGraphSchema = z.object({
  repoPath: z.string().min(1),
  route: z.string().min(1),
});
const SearchSymbolsSchema = z.object({
  repoPath: z.string().optional(),
  query: z.string(),
  includeTests: z.boolean().optional().default(true),
});
/** 单个文件符号列表入参校验 */
const GetFileSymbolsSchema = z.object({
  repoPath: z.string().min(1),
  filePath: z.string().min(1),
  includeTests: z.boolean().optional().default(true),
});
const SymbolImpactSchema = z.object({
  repoPath: z.string().min(1),
  uid: z.string().min(1),
  name: z.string().min(1),
  includeTests: z.boolean().optional().default(false),
  maxDepth: z.number().int().min(1).max(8).optional(),
});
const SymbolGraphSchema = z.object({
  deferImpact: z.boolean().optional(),
  repoPath: z.string().min(1),
  uid: z.string().optional(),
  name: z.string().optional(),
  filePath: z.string().optional(),
  includeTests: z.boolean().optional().default(false),
  maxDepth: z.number().int().min(1).max(8).optional(),
  viewMode: z.enum(['trace', 'neighborhood']).optional().default('trace'),
});
const ReadSnippetSchema = z.object({
  repoPath: z.string().min(1),
  filePath: z.string().min(1),
  targetLine: z.number().int().positive().optional(),
  startLine: z.number().int().positive().optional(),
  endLine: z.number().int().positive().optional(),
});
const InspectRouteSchema = z.object({
  repoPath: z.string().optional(),
  sourceKind: z.enum(['process', 'route', 'symbol']),
  target: z.string().min(1),
  includeSnippets: z.boolean().optional().default(true),
});
/** Git 改动影响面雷达工具入参校验 */
const GitImpactSchema = z.object({
  repoPath: z.string().optional(),
  mode: z.enum(['working', 'last_commit', 'base_branch']).optional().default('working'),
  baseBranch: z.string().optional(),
});

// 对话与工作台共用符号搜索参数，模型侧支持省略 repoPath 自动识别当前工作区或组合项目。
const searchSymbolsInput: Tool['inputSchema'] = {
  type: 'object',
  properties: {
    repoPath: { type: 'string', description: '可选：单仓路径或组合标识 group:<id>' },
    query: { type: 'string' },
    includeTests: { type: 'boolean' },
  },
  required: ['query'],
  additionalProperties: false,
};

// ============================================================================
// 代码路线与图谱查询工具定义清单（后续 Git 影响面雷达工具也归口本模块扩展）
// ============================================================================

const CODE_TOOLS: Tool[] = [
  {
    name: 'atlas_search_symbols',
    title: '查找代码入口',
    description:
      '按符号名或文件路径片段搜索项目（或 group:<id> 组合项目）索引，返回候选名称、UID 与源码位置。用于定位实现，再用 atlas_inspect_route 查看调用关系。',
    inputSchema: searchSymbolsInput,
    annotations: { readOnlyHint: true },
  },
  {
    name: 'atlas_inspect_route',
    title: '读取代码调用路线骨架',
    description:
      '从 Dev Atlas 本地代码知识图谱读取指定执行流、接口路由或符号的精确调用链与核心源码片段，用于查找调用方、理解接口实现或反推业务路线。',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string', description: '可选：项目根目录，省略则自动识别当前项目' },
        sourceKind: {
          type: 'string',
          enum: ['process', 'route', 'symbol'],
          description: '调用路线来源类型：process（执行流）、route（接口路由）或 symbol（符号）',
        },
        target: { type: 'string', description: '执行流名称、路由路径或符号名称/UID' },
        includeSnippets: { type: 'boolean', description: '是否附带关键节点源码片段（默认 true）' },
      },
      required: ['sourceKind', 'target'],
      additionalProperties: false,
    },
  },
  {
    name: 'app_get_code_catalog',
    title: '获取代码路线目录',
    description: '获取项目的执行流、接口路由与模块聚类目录（仅 UI 内部调用）',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string' },
        routesOnly: { type: 'boolean', description: '仅取左栏需要的接口目录' },
      },
      required: ['repoPath'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_get_process_graph',
    title: '获取执行流调用图',
    description: '查询指定 Process 的完整步骤与调用边（仅 UI 内部调用）',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string' },
        processName: { type: 'string' },
        processId: { type: 'string' },
        includeTests: { type: 'boolean' },
      },
      required: ['repoPath', 'processName'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_get_route_graph',
    title: '获取接口路由调用图',
    description: '查询后端路由或前端 API 的完整调用图（仅 UI 内部调用）',
    inputSchema: {
      type: 'object',
      properties: { repoPath: { type: 'string' }, route: { type: 'string' } },
      required: ['repoPath', 'route'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_search_symbols',
    title: '搜索代码符号',
    description: '按名称或文件路径搜索函数/类/方法/路由（仅 UI 内部调用）',
    inputSchema: searchSymbolsInput,
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_get_file_symbols',
    title: '获取文件内符号列表',
    description: '按文件相对路径查询该文件内的所有函数/方法/类/接口/路由符号（仅 UI 内部调用）',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string' },
        filePath: { type: 'string' },
        includeTests: { type: 'boolean' },
      },
      required: ['repoPath', 'filePath'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_get_symbol_graph',
    title: '获取符号实时执行流或上下游影响图',
    description:
      '查询符号的按需实时多步执行流（trace）或 1 跳上下游影响面（neighborhood）（仅 UI 内部调用）',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string' },
        uid: { type: 'string' },
        name: { type: 'string' },
        filePath: { type: 'string' },
        includeTests: { type: 'boolean' },
        deferImpact: { type: 'boolean', description: '先返回图谱，稍后单独查询影响面' },
        maxDepth: { type: 'number' },
        viewMode: {
          type: 'string',
          enum: ['trace', 'neighborhood'],
          description: '视图范围：trace（多步执行流，默认）或 neighborhood（1 跳上下游影响）',
        },
      },
      required: ['repoPath'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_get_symbol_impact',
    title: '读取当前符号的上游影响面',
    description: '画布就绪后单独获取中心节点的风险和受影响节点数',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string' }, uid: { type: 'string' }, name: { type: 'string' },
        includeTests: { type: 'boolean' }, maxDepth: { type: 'integer', minimum: 1, maximum: 8 },
      },
      required: ['repoPath', 'uid', 'name'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_read_code_snippet',
    title: '读取节点源码片段',
    description: '安全读取项目内指定文件的局部源码用于抽屉预览（仅 UI 内部调用）',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string' },
        filePath: { type: 'string' },
        targetLine: { type: 'number' },
        startLine: { type: 'number' },
        endLine: { type: 'number' },
      },
      required: ['repoPath', 'filePath'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_get_git_impact',
    title: '分析 Git 改动影响面',
    description:
      '提取未提交改动、最近一次提交或对比主干分支的精确行级 Diff，联动代码图谱、功能路线与业务主线反查影响面（仅 UI 内部调用）',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: {
          type: 'string',
          description: '可选：单仓路径或组合标识 group:<id>，省略则自动解析当前工作区',
        },
        mode: {
          type: 'string',
          enum: ['working', 'last_commit', 'base_branch'],
          description: '对比模式：working（未提交改动，默认）、last_commit（最近一次提交）、base_branch（对比主干分支）',
        },
        baseBranch: {
          type: 'string',
          description: '可选：mode 为 base_branch 时指定的基准分支名，省略自动探测 main/master',
        },
      },
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
];

/** 构造用于模型阅读的精简路线骨架与关键源码片段 */
async function buildInspectPayload(
  engine: EngineService,
  store: StateStore,
  repoPath: string,
  sourceKind: 'process' | 'route' | 'symbol',
  target: string,
  includeSnippets: boolean,
) {
  let graph: GraphPayload;
  if (sourceKind === 'process') {
    graph = await engine.getProcessGraph(repoPath, target, false);
  } else if (sourceKind === 'route') {
    graph = await engine.getRouteGraph(repoPath, target);
  } else {
    // 搜索结果的 UID 带节点类型或组内成员 wsg:<alias>:: 前缀，可精确区分不同文件里的同名定义。
    const symbol = /^(?:wsg:|(?:Function|Method|Class|Interface|Route):)/.test(target)
      ? { uid: target }
      : { name: target };
    graph = await engine.getSymbolGraph(repoPath, symbol, { includeTests: false });
  }

  const snippets: Array<{
    symbolName: string;
    filePath: string;
    startLine: number;
    endLine: number;
    content: string;
  }> = [];

  const maxSnippets = sourceKind === 'route' ? 8 : 6;
  const groupMembers = await resolveGroupMembersIfNeeded(store, repoPath).catch(() => null);
  if (includeSnippets && graph.nodes.length > 0) {
    const seenFiles = new Set<string>();
    for (const node of graph.nodes) {
      if (snippets.length >= maxSnippets) break;
      if (!node.filePath) continue;
      const key = `${node.filePath}:${node.startLine ?? 0}`;
      if (seenFiles.has(key)) continue;
      seenFiles.add(key);
      try {
        const sn = groupMembers
          ? await readCodeSnippetInGroup(repoPath, groupMembers, node.filePath, {
              targetLine: node.startLine,
              contextLines: 22,
            })
          : await readCodeSnippet(repoPath, node.filePath, {
              targetLine: node.startLine,
              contextLines: 22,
            });
        snippets.push({
          symbolName: node.label,
          filePath: sn.relPath,
          startLine: sn.startLine,
          endLine: sn.endLine,
          content: sn.content,
        });
      } catch {
        continue;
      }
    }
  }

  return { repoPath, graph, snippets };
}

// ============================================================================
// 代码路线与图谱工具路由分发
// ============================================================================

/** 处理执行流/路由/符号图谱查询、影响面分析与代码片段读取类 MCP 工具调用 */
async function handleCodeTool(name: string, rawArgs: unknown, ctx: ToolContext) {
  const { server, store, flowStore, engine, convId } = ctx;

  switch (name) {
    case 'atlas_inspect_route': {
      const args = InspectRouteSchema.parse(rawArgs);
      const { rootPath } = await resolveOpenTarget(
        server,
        store,
        args.repoPath,
        undefined,
        convId,
      );
      const inspected = await buildInspectPayload(
        engine,
        store,
        rootPath,
        args.sourceKind,
        args.target,
        args.includeSnippets,
      );
      return appJsonResult(
        inspected as unknown as Record<string, unknown>,
        JSON.stringify(inspected, null, 2),
      );
    }

    case 'app_get_code_catalog': {
      const args = CatalogSchema.parse(rawArgs);
      const catalog = args.routesOnly
        ? await engine.getRouteCatalog(args.repoPath)
        : await engine.getCodeCatalog(args.repoPath);
      return appJsonResult(catalog as unknown as Record<string, unknown>);
    }

    case 'app_get_process_graph': {
      const args = ProcessGraphSchema.parse(rawArgs);
      const graph = await engine.getProcessGraph(
        args.repoPath,
        args.processName,
        args.includeTests,
        args.processId,
      );
      return appJsonResult(graph as unknown as Record<string, unknown>);
    }

    case 'app_get_route_graph': {
      const args = RouteGraphSchema.parse(rawArgs);
      const graph = await engine.getRouteGraph(args.repoPath, args.route);
      return appJsonResult(graph as unknown as Record<string, unknown>);
    }

    // 搜索只读索引，对话和界面使用同一查询实现；对话侧省略 repoPath 时自动识别当前工作区或组合项目。
    case 'atlas_search_symbols':
    case 'app_search_symbols': {
      const args = SearchSymbolsSchema.parse(rawArgs);
      const targetRepo = args.repoPath?.trim()
        ? await resolveRepoOrGroupRef(store, engine, args.repoPath)
        : (await resolveOpenTarget(server, store, undefined, undefined, convId)).rootPath;
      const hits = await engine.searchSymbols(targetRepo, args.query, args.includeTests);
      return appJsonResult({ hits });
    }

    // 查询单文件内的符号，用于「项目文件」完整目录树展开具体文件
    case 'app_get_file_symbols': {
      const args = GetFileSymbolsSchema.parse(rawArgs);
      const hits = await engine.getFileSymbols(args.repoPath, args.filePath, args.includeTests);
      return appJsonResult({ filePath: args.filePath, hits });
    }

    case 'app_get_symbol_graph': {
      const args = SymbolGraphSchema.parse(rawArgs);
      const graph = await engine.getSymbolGraph(
        args.repoPath,
        { uid: args.uid, name: args.name, filePath: args.filePath },
        {
          includeTests: args.includeTests,
          maxDepth: args.maxDepth,
          viewMode: args.viewMode,
          deferImpact: args.deferImpact,
        },
      );
      return appJsonResult(graph as unknown as Record<string, unknown>);
    }

    case 'app_get_symbol_impact': {
      const args = SymbolImpactSchema.parse(rawArgs);
      return appJsonResult(
        await engine.getSymbolImpact(
          args.repoPath,
          args.uid,
          args.name,
          args.includeTests,
          args.maxDepth,
        ),
      );
    }

    case 'app_read_code_snippet': {
      const args = ReadSnippetSchema.parse(rawArgs);
      const members = await resolveGroupMembersIfNeeded(store, args.repoPath);
      const snippet = members
        ? await readCodeSnippetInGroup(args.repoPath, members, args.filePath, {
            targetLine: args.targetLine,
            startLine: args.startLine,
            endLine: args.endLine,
          })
        : await readCodeSnippet(args.repoPath, args.filePath, {
            targetLine: args.targetLine,
            startLine: args.startLine,
            endLine: args.endLine,
          });
      return appJsonResult(snippet as unknown as Record<string, unknown>);
    }

    // 提取 Git 改动区间并三层联动反查受波及符号、调用链、接口路由、功能卡片与业务主线
    case 'app_get_git_impact': {
      const args = GitImpactSchema.parse(rawArgs);
      const targetRepo = args.repoPath?.trim()
        ? await resolveRepoOrGroupRef(store, engine, args.repoPath)
        : (await resolveOpenTarget(server, store, undefined, undefined, convId)).rootPath;
      const members = (await resolveGroupMembersIfNeeded(store, targetRepo)) ?? undefined;
      const impact = await analyzeGitImpact({
        repoPath: targetRepo,
        mode: args.mode,
        baseBranch: args.baseBranch,
        engine,
        flowStore,
        members,
      });
      return appJsonResult(impact as unknown as Record<string, unknown>);
    }

    default:
      return null;
  }
}

/** 导出代码知识图谱与调用链分析域模块 */
export const codeToolsDomain: ToolDomain = {
  tools: CODE_TOOLS,
  handleTool: handleCodeTool,
};
